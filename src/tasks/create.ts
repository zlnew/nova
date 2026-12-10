/**
 * Creating a task: what it must name, what is checked before it is written, and where it starts.
 *
 * A task names a repo (and so its project), an objective, requirement ids or a maintenance
 * reason, a source branch, a target branch, and optionally the tasks it depends on and the
 * paths it may touch. Everything is checked before the row exists: an unknown project, repo or
 * requirement id, a source branch no task may work on, a target branch the remote does not have
 * and the task did not ask to be made, and an allowed path outside the profile the repo's own
 * rule names are all refused with the field named, so a task that is written is one that can
 * later run.
 *
 * A task starts PROPOSED and moves to READY by itself when it cites only approved requirement
 * ids and every dependency has completed; a maintenance reason waits for the owner's approval.
 * Both are transitions of the state table, and both are recorded as events, because a task's
 * history is the sequence of those transitions and nothing else.
 *
 * Two reads reach outside the database: the source branch's tip, which is stored as
 * `source_base`, and the target's existence. Both come from one `git ls-remote` through the
 * clone's own credentials, so a task records what the remote held when it was created. That
 * read also names the branch the remote's own HEAD reads from, which is one of the branches a
 * task may not work on.
 *
 * A task may ask for a target the remote does not have yet, and then Nova makes that branch,
 * from the default branch's tip, as the last thing before the row is written: every other
 * answer has been given by then, so a refused task leaves no branch behind. The branch is made
 * by the push a task's own commits travel through, from the service's own bare clone, and that
 * push only ever creates: a branch that is there is left as it is and used. Once the branch is
 * there the task is written even if the caller's deadline has passed, because a branch with no
 * task is worse than a late answer; the reads and the fetch before it take only the time the
 * caller has left.
 */
import type { DatabaseSync } from 'node:sqlite';
import { approvedConfig } from '../config/approved.ts';
import { matchRule } from '../config/rules.ts';
import type { Config } from '../config/model.ts';
import { NOT_FOUND, NovaError, internalError, isNovaError, refusedError, serviceError, usageError } from '../core/errors.ts';
import type { DecisionEnv } from '../decisions/kinds.ts';
import { firstLine, runCommand } from '../process/command.ts';
import { GIT_NO_PROMPT_ARGS, remoteGitEnv } from '../github/access.ts';
import { createRemoteBranch } from '../publish/push.ts';
import { ensureBareClone } from '../runner/clone.ts';
import { cloneLocks } from '../runner/lock.ts';
import { bareClonePath } from '../runner/paths.ts';
import { GIT_HARDENED_ARGS, GIT_NO_SUBSTITUTES, gitCause } from '../runner/git.ts';
import { resolveRepo } from '../registry/store.ts';
import type { ProjectRow, RepoRow } from '../registry/types.ts';
import { approvedRequirementIds } from '../specs/approved.ts';
import { globBudget, pathGlobContains } from '../specs/paths.ts';
import { withTx } from '../store/db.ts';
import { branchTaken } from './branches.ts';
import { ulid } from '../store/id.ts';
import { appendTransitionEvent, settleReady, type TransitionBy } from './states.ts';
import { findTask, loadTask, type TaskRow } from './store.ts';

/** How a git call that reaches the remote runs: no prompt, the clone's own SSH command. */
export interface GitCall {
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface CreateTaskInput {
  /** The project's slug, when the client names one; the repo decides it otherwise. */
  readonly project?: string | undefined;
  /** The repo, by id, id prefix or path; the current folder's repo when omitted. */
  readonly repo?: string | undefined;
  readonly cwd: string;
  readonly objective: string;
  readonly req_ids?: readonly string[] | undefined;
  readonly maintenance_reason?: string | undefined;
  readonly source: string;
  readonly target: string;
  /** True when the task asks for its target branch to be made on the remote if it is absent. */
  readonly create_target?: boolean | undefined;
  /**
   * The directory the service keeps its bare clones in, which a create that must make the target
   * branch pushes from. The service always names it; the owner's working copy is never pushed to.
   */
  readonly clones?: string | undefined;
  readonly depends_on?: readonly string[] | undefined;
  readonly allowed_paths?: readonly string[] | undefined;
  /** `owner` or `agent:<label>`, as every event records it. */
  readonly actor: string;
  /** `terminal` or `mcp`, as every event records it. */
  readonly route: string;
  readonly now?: Date | undefined;
  /** Where the approved `nova.yaml` bytes come from. */
  readonly env: DecisionEnv;
  readonly git: GitCall;
  /** Epoch ms after which the caller has given up; absent when it named none. */
  readonly deadline?: number | undefined;
}

function text(value: string, field: string): string {
  const trimmed = value.trim();
  if (trimmed === '') {
    throw usageError(`--${field} needs a value.`, `Pass --${field} <value>.`);
  }
  return trimmed;
}

function optionalText(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/** The list as the row stores it: trimmed, without repeats, in the order it was named. */
function listed(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const items: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed === '' || seen.has(trimmed)) continue;
    seen.add(trimmed);
    items.push(trimmed);
  }
  return items;
}

/** A task names the few places it may touch; these bound what one request can ask for. */
const MAX_ALLOWED_GLOBS = 64;
const MAX_ALLOWED_GLOB_LENGTH = 256;

/** Characters git refuses anywhere in a reference name. */
const REFUSED_CHARACTERS = new Set([' ', '~', '^', ':', '?', '*', '[', '\\']);

/**
 * What is wrong with a branch name, or null when nothing is.
 *
 * These are the rules `git check-ref-format --branch` applies: no empty name, no name starting
 * with `-`, not `HEAD`, no control character and none of space, `~`, `^`, `:`, `?`, `*`, `[`
 * or a backslash, no `..`, no `@{`, no leading or trailing `/`, no empty path element, no
 * element starting with `.` or ending with `.lock`, and no trailing `.`. A source branch may
 * not exist yet, but it still has to be a name a branch can have.
 */
export function branchProblem(name: string): string | null {
  if (name === '') return 'it is empty';
  if (name.startsWith('-')) return 'it starts with "-"';
  if (name === 'HEAD') return 'HEAD is not a branch name';
  for (const character of name) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return 'it holds a control character';
    if (REFUSED_CHARACTERS.has(character)) return `it holds "${character}"`;
  }
  if (name.includes('..')) return 'it holds ".."';
  if (name.includes('@{')) return 'it holds "@{"';
  if (name.includes('//')) return 'it holds an empty path element';
  if (name.startsWith('/') || name.endsWith('/')) return 'it starts or ends with "/"';
  if (name.endsWith('.')) return 'it ends with "."';
  for (const component of name.split('/')) {
    if (component.startsWith('.')) return 'an element of it starts with "."';
    if (component.endsWith('.lock')) return 'an element of it ends with ".lock"';
  }
  return null;
}

/**
 * A branch name as the client wrote it, or a refusal naming the field.
 *
 * The source branch may not exist on the remote yet; the target must, unless the task asks for
 * it to be made (checked against the remote below), but neither has to be a name git could not
 * make a branch of.
 */
function branchName(value: string, field: 'source' | 'target'): string {
  const name = text(value, field);
  const problem = branchProblem(name);
  if (problem !== null) {
    throw refusedError(
      `--${field} ${name} is not a branch name: ${problem}.`,
      'Name the branch the way git does, such as "feature/parser" or "release/1.0".',
    );
  }
  return name;
}

/**
 * A repo-relative path glob as the client wrote it.
 *
 * A glob that is absolute, holds a backslash or climbs out with `..` names something outside
 * the repo, so it is refused rather than compared with a profile that could never allow it.
 */
function allowedPath(glob: string): string {
  const trimmed = glob.trim();
  if (trimmed === '') throw usageError('--allow needs a glob.', 'Pass a repo-relative glob such as "src/**".');
  if (trimmed.length > MAX_ALLOWED_GLOB_LENGTH || /\p{Cc}/u.test(trimmed)) {
    throw refusedError(
      `--allow takes a glob of at most ${MAX_ALLOWED_GLOB_LENGTH} characters, with no control characters.`,
      'Pass a repo-relative glob such as "src/**".',
    );
  }
  if (trimmed.startsWith('/') || trimmed.includes('\\') || trimmed.split('/').includes('..')) {
    throw refusedError(
      `--allow ${trimmed} is not a path inside the repo.`,
      'Pass a repo-relative glob such as "src/**": a task may not be allowed to reach outside its repo.',
    );
  }
  return trimmed;
}

/**
 * The branch tip of every head the remote has, and the branch its own HEAD reads from.
 *
 * Both come from one read. The symref line git prints for `HEAD` is the remote's default branch,
 * which is the one branch a task may never work on; a remote whose HEAD points at nothing has
 * none, and then only the store and the rules can say a branch is taken.
 */
async function remoteHeads(repo: RepoRow, git: GitCall): Promise<{ heads: Map<string, string>; defaultBranch: string | null }> {
  const name = `${repo.gh_owner}/${repo.gh_name}`;
  const env = await remoteGitEnv(repo.local_path, git);
  const result = await runCommand(
    'git',
    [...GIT_NO_PROMPT_ARGS, '-C', repo.local_path, 'ls-remote', '--symref', 'origin', 'refs/heads/*', 'HEAD'],
    {
    env,
    timeoutMs: git.timeoutMs ?? 20_000,
    ...(git.signal === undefined ? {} : { signal: git.signal }),
    // A repository with many branches answers a long line per branch; the ceiling is generous.
    maxBytes: 8 * 1024 * 1024,
  });
  if (result.failure !== null) {
    throw refusedError(
      `git could not reach the remote of ${name}: ${result.failure}.`,
      'Check that the clone can reach its origin with the credentials it already has, then try again.',
    );
  }
  if (result.code !== 0) {
    const cause = firstLine(result.stderr) || `git exited ${String(result.code)}`;
    throw refusedError(
      `git could not list the branches of ${name}: ${cause}.`,
      'Check the clone\'s origin and its credentials, then try again.',
    );
  }

  const heads = new Map<string, string>();
  let defaultBranch: string | null = null;
  for (const line of result.stdout.split('\n')) {
    const trimmed = line.trim();
    // `ref: refs/heads/main\tHEAD` is git's answer for the branch `HEAD` reads from.
    if (trimmed.startsWith('ref:')) {
      const ref = trimmed.split(/\s+/)[1] ?? '';
      if (ref.startsWith('refs/heads/')) defaultBranch = ref.slice('refs/heads/'.length);
      continue;
    }
    const [sha, ref] = trimmed.split(/\s+/);
    if (sha === undefined || ref === undefined) continue;
    if (!ref.startsWith('refs/heads/')) continue;
    heads.set(ref.slice('refs/heads/'.length), sha);
  }
  return { heads, defaultBranch };
}

/**
 * Refuses to go on once the caller's deadline has passed.
 *
 * The caller owns the clock it gave up on. A task written after that moment is one it was
 * told had failed, and nobody would ever see it, so the service stops rather than finish.
 */
function assertBeforeDeadline(deadline: number | undefined): void {
  if (deadline === undefined || Date.now() <= deadline) return;
  throw refusedError(
    'The request ran out of time before the task was written, so nothing was written.',
    'Call again; a slow remote leaves no half-made task behind.',
  );
}

/**
 * The answer a caller gets when its own deadline passed while a read was still running.
 *
 * The service stops rather than finish, and says so the way the caller's own timeout would have:
 * the call did not complete in the time it had, and nothing was written.
 */
function gaveUpError(): NovaError {
  return serviceError(
    'The caller gave up before the remote answered, so nothing was written.',
    'Call again; a slow remote leaves no half-made task behind.',
  );
}

/**
 * Runs the reads a create makes before the branch exists, bounded by the time the caller has left.
 *
 * A read cut short by that bound is not a judgement about the repository or the task: the caller
 * had already given up, so it is answered the way its own timeout would have answered.
 */
async function readsBeforePush<T>(deadline: number | undefined, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (deadline !== undefined && Date.now() > deadline) throw gaveUpError();
    throw error;
  }
}

/**
 * The git calls a create makes before the branch exists, bounded by the time the caller has left.
 *
 * A caller's deadline is the moment it stopped waiting; a read or a fetch that runs past it has
 * spent time nobody will use. The push itself is not bounded here: once it has run, the branch is
 * on the remote and the task is written, so cutting it short would leave the branch alone.
 */
function withinDeadline(git: GitCall, deadline: number | undefined): GitCall {
  if (deadline === undefined) return git;
  const left = Math.max(1, deadline - Date.now());
  return { ...git, timeoutMs: Math.min(git.timeoutMs ?? left, left) };
}

/**
 * A source branch the task may not have, refused with the field that is wrong.
 *
 * A task works on a branch of its own, and the branches it may not work on are the repo's default
 * branch and the ones the approved config protects. The default branch is read here rather than
 * stored, so the first call — before the remote is read — refuses what the approved rules already
 * say, and the second, once the branch list is in, refuses the branch the repo reads from as well.
 *
 * Nothing else is refused: a target is not compared with any source, so two tasks may work on one
 * branch and a task may merge into the branch another live task works on.
 */
function refuseTakenSource(
  db: DatabaseSync,
  check: { readonly repoId: string; readonly source: string; readonly config?: Config | undefined; readonly defaultBranch?: string | null },
): void {
  const source = branchTaken(db, {
    repoId: check.repoId,
    branch: check.source,
    ...(check.config === undefined ? {} : { config: check.config }),
    defaultBranch: check.defaultBranch ?? null,
  });
  if (source !== null) throw refusedError(`--source ${check.source} ${source.cause}.`, source.hint);
}

/** A branch the remote did not have, which the task asked to be made, and the commit it starts at. */
interface TargetCreation {
  readonly db: DatabaseSync;
  readonly repo: RepoRow;
  readonly target: string;
  /** The default branch, whose tip the new branch is made at. */
  readonly defaultBranch: string;
  readonly base: string;
  readonly now: Date;
  readonly env: DecisionEnv;
  /** The directory the service keeps its bare clones in; the branch is pushed from there. */
  readonly clones: string;
  /** The reads before the branch exists, bounded by the time the caller has left. */
  readonly git: GitCall;
  /** Making the service's clone, which is kept and so is not cut short for one caller. */
  readonly cloneGit: GitCall;
  /** The push itself: once it has run, the branch is there and the task is written. */
  readonly pushGit: GitCall;
}

/**
 * Reads the default branch into the service's clone, so the commit its tip names is here.
 *
 * The clone a create pushes from is the bare clone the runs and the publish step work in, not
 * the owner's working copy: that copy is only ever read from, and a pushurl or a stale ref in it
 * never decides where a branch is made. The clone may be behind the remote, so one fetch of the
 * default branch puts the commit the remote holds in it, through the owner's credentials. The
 * fetch writes no branch head of the clone — `--refmap=` keeps the configured refspec out of it —
 * so it cannot race the fetch a run makes there; what it brings is readable as an object.
 */
async function fetchDefaultBranch(creation: TargetCreation, clone: string): Promise<void> {
  const { repo, target, defaultBranch: branch, git } = creation;
  const name = `${repo.gh_owner}/${repo.gh_name}`;
  const env = await remoteGitEnv(repo.local_path, git);
  // The two keys that decide which program a fetch runs are pinned to what the owner's own
  // setup says, so a value written into the clone's config is not what this call uses.
  const pinned = [
    '-c',
    `core.sshCommand=${env['GIT_SSH_COMMAND'] ?? 'ssh -o BatchMode=yes -o ConnectTimeout=10'}`,
    '-c',
    'remote.origin.uploadpack=git-upload-pack',
  ];
  const result = await runCommand(
    'git',
    [...GIT_HARDENED_ARGS, ...pinned, '-C', clone, 'fetch', '--quiet', '--no-tags', '--refmap=', 'origin', `refs/heads/${branch}`],
    {
      env: { ...env, ...GIT_NO_SUBSTITUTES },
      timeoutMs: git.timeoutMs ?? 20_000,
      ...(git.signal === undefined ? {} : { signal: git.signal }),
    },
  );
  if (result.failure !== null || result.code !== 0) {
    const cause = result.failure ?? gitCause(result);
    throw refusedError(
      `--target ${target} is not a branch on the remote of ${name}, and it could not be created: the default branch ${branch} could not be read: ${cause}.`,
      'Nothing was written. Check that the clone can reach its origin with the credentials it already has, then try again.',
    );
  }
}

/**
 * Gets the service's clone ready to make the branch: the clone itself, holding the tip.
 *
 * The branch is made by the push a task's own commits travel through, from that clone, so the
 * row it leaves says Nova created this branch: a later push to it is not somebody else's work,
 * and the same credentials that push a task's commits are the ones asked here. Nothing here
 * reaches the remote's refs: the clone is made or put back, and the default branch is read.
 */
async function prepareTargetBranch(creation: TargetCreation): Promise<string> {
  const path = bareClonePath(creation.clones, creation.repo.id);
  // The same turns a run and a submission take: making or repairing the clone in the clone
  // lane, and the fetch in the remote lane. Neither is held while the other is.
  await cloneLocks.withClone(path, () =>
    ensureBareClone({
      clonesDir: creation.clones,
      repoId: creation.repo.id,
      remoteUrl: creation.repo.remote_url,
      localPath: creation.repo.local_path,
      seed: 'local',
      env: creation.cloneGit.env,
      ...(creation.cloneGit.timeoutMs === undefined ? {} : { timeoutMs: creation.cloneGit.timeoutMs }),
      ...(creation.cloneGit.signal === undefined ? {} : { signal: creation.cloneGit.signal }),
    }),
  );
  await cloneLocks.withRemote(path, () => fetchDefaultBranch(creation, path));
  return path;
}

/**
 * Pushes the new branch, and refuses the create when the remote did not take it.
 *
 * A push that fails refuses the create, naming what git said, because a task whose target does
 * not exist is one that could never merge.
 */
async function pushTargetBranch(creation: TargetCreation, clone: string): Promise<void> {
  const name = `${creation.repo.gh_owner}/${creation.repo.gh_name}`;
  const made = await createRemoteBranch({
    db: creation.db,
    clone,
    localPath: creation.repo.local_path,
    repoId: creation.repo.id,
    branch: creation.target,
    commit: creation.base,
    now: creation.now,
    env: creation.pushGit.env,
    ...(creation.pushGit.timeoutMs === undefined ? {} : { timeoutMs: creation.pushGit.timeoutMs }),
    ...(creation.pushGit.signal === undefined ? {} : { signal: creation.pushGit.signal }),
  });
  if (made.kind !== 'failed') return;
  throw refusedError(
    `--target ${creation.target} is not a branch on the remote of ${name}, and it could not be created: ${made.cause}.`,
    'Nothing was written. Check that the clone may create branches on the remote, then try again.',
  );
}

/** The repo and project the task hangs from, with the field named when either is unknown. */
function resolveTarget(db: DatabaseSync, input: CreateTaskInput): { repo: RepoRow; project: ProjectRow } {
  const wanted = optionalText(input.project);
  if (wanted !== undefined && db.prepare('SELECT 1 FROM projects WHERE slug = ?').get(wanted) === undefined) {
    throw refusedError(`--project ${wanted} names no project.`, 'Run "nova project list" to see the projects there are.');
  }

  let resolved;
  try {
    resolved = resolveRepo(db, { ref: optionalText(input.repo), cwd: input.cwd });
  } catch (error) {
    if (isNovaError(error) && error.code === NOT_FOUND) {
      throw refusedError(
        `--repo ${optionalText(input.repo) ?? input.cwd} names no registered repo.`,
        'Run "nova repo list" to see the repos there are, and pass its id or the clone\'s path.',
      );
    }
    throw error;
  }

  if (wanted !== undefined && resolved.project.slug !== wanted) {
    throw refusedError(
      `--project ${wanted} does not hold the repo ${resolved.repo.gh_owner}/${resolved.repo.gh_name}.`,
      `That repo belongs to project "${resolved.project.slug}".`,
    );
  }
  return { repo: resolved.repo, project: resolved.project };
}

/**
 * The allowed paths against the profile the repo's first matching rule names.
 *
 * A task may narrow what it touches, never widen it: each of its globs must name only paths
 * that one glob of that profile also names, so `src/**` is refused under a profile glob of
 * `src/*`, and `src/?` is refused under `src/*`. Containment that cannot be shown is refused
 * rather than assumed. A profile that allows every path restricts nothing.
 */
function checkAllowedPaths(
  binds: { readonly config: Config } | undefined,
  repo: RepoRow,
  project: ProjectRow,
  source: string,
  target: string,
  allowedPaths: readonly string[],
): void {
  if (allowedPaths.length === 0) return;
  const name = `${repo.gh_owner}/${repo.gh_name}`;
  if (binds === undefined) {
    throw refusedError(
      `No nova.yaml version is approved for ${name}.`,
      'Approve one in your terminal with "nova config approve": it says which paths each profile allows.',
    );
  }

  const rule = matchRule(binds.config, source, target);
  const profile = binds.config.profiles[rule.profile];
  if (profile === undefined) {
    throw refusedError(
      `The rule that matches ${source} -> ${target} names the profile "${rule.profile}", which the approved nova.yaml does not declare.`,
      'Approve a nova.yaml version that declares every profile its rules name.',
    );
  }
  const restriction = profile.allowed_paths;
  if (restriction === null) return;

  // One budget for the whole request, however many globs it and the profile bring.
  const budget = globBudget();
  for (const glob of allowedPaths) {
    if (restriction.some((pattern) => pathGlobContains(pattern, glob, budget))) continue;
    throw refusedError(
      `--allow ${glob} is not inside the allowed paths of profile "${rule.profile}" (${project.slug}).`,
      restriction.length === 0
        ? `That profile allows no path at all, so a task may not name one.`
        : `That profile allows ${restriction.join(', ')}.`,
    );
  }
}

/** The tasks a new task depends on, or a refusal naming the key that does not exist. */
function dependenciesOf(db: DatabaseSync, keys: readonly string[]): TaskRow[] {
  return keys.map((key) => {
    const task = findTask(db, key);
    if (task === undefined) {
      throw refusedError(`--depends-on ${key} names no task.`, 'Run "nova task list" to see the tasks there are.');
    }
    return task;
  });
}

/** Who a create starts the task as: the person in the terminal, or an agent through the service. */
function initiatorOf(actor: string): TransitionBy {
  if (actor === 'owner') return 'owner';
  if (actor === 'service') return 'service';
  return 'agent';
}

/** The next key one project hands out, and the sequence it leaves behind. */
function nextKey(db: DatabaseSync, project: ProjectRow): string {
  const row = db.prepare('SELECT next_seq, prefix FROM projects WHERE id = ?').get(project.id);
  if (row === undefined) throw refusedError(`--project ${project.slug} is no longer registered.`, 'Run "nova project list".');
  const seq = Number(row['next_seq']);
  db.prepare('UPDATE projects SET next_seq = ? WHERE id = ?').run(seq + 1, project.id);
  return `${String(row['prefix'])}-${String(seq)}`;
}

/**
 * Creates one task, or refuses naming the field that is wrong.
 *
 * The remote is read before the transaction opens, so a slow or unreachable host cannot hold
 * the database while it answers; everything after that is one transaction with the create's
 * event, and the task is only there if both are.
 */
export async function createTask(db: DatabaseSync, input: CreateTaskInput): Promise<TaskRow> {
  const now = input.now ?? new Date();
  const objective = text(input.objective, 'objective');
  const source = branchName(input.source, 'source');
  const target = branchName(input.target, 'target');
  if (source === target) {
    throw refusedError(
      `--source and --target name the same branch (${source}).`,
      'A task compares one branch with the branch it merges into; name two different branches.',
    );
  }

  const reqIds = listed(input.req_ids ?? []);
  const maintenance = optionalText(input.maintenance_reason);
  if (reqIds.length > 0 && maintenance !== undefined) {
    throw usageError(
      'A task cites requirement ids or a maintenance reason, not both.',
      'Pass --req for the requirements the task serves, or --maintenance for the reason it exists; not both.',
    );
  }
  if (reqIds.length === 0 && maintenance === undefined) {
    throw usageError(
      'A task needs requirement ids or a maintenance reason.',
      'Pass --req <id> for each requirement it serves, or --maintenance <reason>.',
    );
  }

  const allowedPaths = listed(input.allowed_paths ?? []).map(allowedPath);
  if (allowedPaths.length > MAX_ALLOWED_GLOBS) {
    throw refusedError(
      `--allow was given ${allowedPaths.length} globs; a task takes at most ${MAX_ALLOWED_GLOBS}.`,
      'Pass wider globs, such as "src/**".',
    );
  }
  const dependencyKeys = listed(input.depends_on ?? []).map((key) => key.toUpperCase());

  const { repo, project } = resolveTarget(db, input);

  const approved = new Set(approvedRequirementIds(db, project.id));
  const unknown = reqIds.filter((id) => !approved.has(id));
  if (unknown.length > 0) {
    throw refusedError(
      `--req ${unknown.join(', ')} ${unknown.length === 1 ? 'is' : 'are'} not an approved requirement id of project ${project.slug}.`,
      'Run "nova spec list" to see the ids an approved spec version declares, and approve the file that declares this one.',
    );
  }

  // The version of the config that binds, read once: the allowed paths, the rules and the
  // branches they merge into all come from it.
  const binds = approvedConfig(db, input.env, repo.id);
  checkAllowedPaths(binds, repo, project, source, target, allowedPaths);

  // A source branch that is the repo's default branch or one the approved config protects is
  // never a task's own. The approved rules answer without the remote, so what can never be a
  // task's own is refused before anything is fetched.
  const wanted = { repoId: repo.id, source, ...(binds === undefined ? {} : { config: binds.config }) };
  refuseTakenSource(db, wanted);

  // A caller that has already given up is answered before anything is read, and the reads that
  // follow take only the time it has left.
  assertBeforeDeadline(input.deadline);
  const git = withinDeadline(input.git, input.deadline);

  const heads = await readsBeforePush(input.deadline, () => remoteHeads(repo, git));
  refuseTakenSource(db, { ...wanted, defaultBranch: heads.defaultBranch });
  // The read that reaches the remote is the only wait before the write; a caller that has
  // given up by now must not see a task appear behind its back.
  assertBeforeDeadline(input.deadline);
  const missingTarget = !heads.heads.has(target);
  if (missingTarget && input.create_target !== true) {
    throw refusedError(
      `--target ${target} is not a branch on the remote of ${repo.gh_owner}/${repo.gh_name}.`,
      'Push the branch the task merges into, or name one the remote already has.',
    );
  }

  const dependencies = dependenciesOf(db, dependencyKeys);

  // The branch is made only once every other answer is given, so a task that is refused for
  // any reason leaves no branch behind.
  if (missingTarget) {
    const defaultBranch = heads.defaultBranch;
    const base = defaultBranch === null ? undefined : heads.heads.get(defaultBranch);
    if (defaultBranch === null || base === undefined) {
      throw refusedError(
        `--target ${target} is not a branch on the remote of ${repo.gh_owner}/${repo.gh_name}, and it cannot be created: the remote names no default branch to create it from.`,
        'Push the branch the task merges into, or name one the remote already has.',
      );
    }
    const clones = input.clones;
    if (clones === undefined) {
      throw internalError(
        'The service named no clone directory, so a target branch cannot be created.',
        'This is a bug in the caller: a create that may make a branch passes the directory the service keeps its bare clones in.',
      );
    }
    if (input.deadline !== undefined && Date.now() > input.deadline) throw gaveUpError();
    const creation: TargetCreation = {
      db,
      repo,
      target,
      defaultBranch,
      base,
      now,
      env: input.env,
      clones,
      git,
      cloneGit: input.git,
      pushGit: input.git,
    };
    const clone = await readsBeforePush(input.deadline, () => prepareTargetBranch(creation));
    // The branch is made only once every read is done, and a caller that gave up during them
    // leaves no branch behind.
    if (input.deadline !== undefined && Date.now() > input.deadline) throw gaveUpError();
    await pushTargetBranch(creation, clone);
  }

  const sourceBase = heads.heads.get(source) ?? null;
  // The branch is there once it has been made: the task is written even if the caller's
  // deadline passed while it was pushed, because a branch with no task is worse than a late
  // answer. Without a branch to show for the wait, the deadline still answers.
  const madeBranch = missingTarget;

  return withTx(db, (tx) => {
    if (!madeBranch) assertBeforeDeadline(input.deadline);
    const key = nextKey(tx, project);
    const at = now.toISOString();
    const id = ulid(now.getTime());
    tx.prepare(
      `INSERT INTO tasks (id, key, project_id, repo_id, objective, maintenance_reason, req_ids_json, source,
                          source_base, target, allowed_paths_json, state, prior_state, failures,
                          approved_decision_id, lease_id, lease_holder, lease_expires_at, pr_id, landing, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PROPOSED', NULL, 0, NULL, NULL, NULL, NULL, NULL, NULL, ?)`,
    ).run(
      id,
      key,
      project.id,
      repo.id,
      objective,
      maintenance ?? null,
      JSON.stringify(reqIds),
      source,
      sourceBase,
      target,
      JSON.stringify(allowedPaths),
      at,
    );

    const insertDependency = tx.prepare('INSERT INTO task_deps (task_id, depends_on, created_at) VALUES (?, ?, ?)');
    for (const dependency of dependencies) insertDependency.run(id, dependency.id, at);

    const created = loadTask(tx, key);
    appendTransitionEvent(tx, {
      task: created,
      from: null,
      to: 'PROPOSED',
      by: initiatorOf(input.actor),
      actor: input.actor,
      route: input.route,
      now,
    });

    const started = settleReady(tx, key, {
      actor: 'service',
      route: 'service',
      reason: 'it cites only approved requirement ids',
      now,
    });
    return started?.task ?? loadTask(tx, key);
  });
}
