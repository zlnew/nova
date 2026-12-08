/**
 * Putting a submitted commit on the task's own branch.
 *
 * The push goes through the bare clone's `origin` with the owner's own credentials — the clone's
 * SSH command, no prompt, no askpass — so nothing here needs an identity of its own (FR-702.4).
 * A plain push is what a fast-forward needs, and it is what Nova tries first.
 *
 * A force-push is the one thing that can lose somebody's work, so it is allowed only where the
 * head the branch holds now is one nova pushed there and no other live task has used the branch:
 * a `pushes` row records the commit, and a rewritten head replaces it only with a lease, so the
 * push lands only if the branch still holds what nova last pushed. A branch holding somebody
 * else's commit is reported instead, never forced — even when nova is the one that made that
 * branch once.
 *
 * A branch two live tasks work on is pushed forward only. The task that comes second may add to
 * what is there — a fast-forward of the head the branch holds — and may not replace it: a commit
 * that does not descend from that head is not pushed at all, and the refusal says to rebase onto
 * the branch. Nothing about it changes the run's verdict.
 *
 * Every attempt is a row: an `intent` before git runs, and `done` or `failed` after. That is how
 * a later reader knows which commits of a branch are Nova's own work and which are not (A§9), and
 * how a crash between the intent and the answer is told apart from a push that never happened.
 *
 * Nothing is pushed to a branch a task may not work on: not the repo's default branch, and not one
 * the approved config protects. The refusal is here as well as at create, because a task row can
 * be written another way, and a refusal never records an attempt and never moves a ref. What two
 * live tasks on one branch may do to each other is a separate question, answered below.
 *
 * Making a branch is the other half: a task may ask for a target the remote does not have yet, and
 * then the branch is created here, at the default branch's tip, by a push that only ever creates.
 * It never takes the lease path and never moves a branch that is there, not even by a
 * fast-forward: the push carries git's empty expected value, so a branch that appeared meanwhile
 * is left as somebody else's work and the task uses it.
 */
import type { DatabaseSync } from 'node:sqlite';
import { approvedConfig } from '../config/approved.ts';
import { faultPoint } from '../core/fault.ts';
import type { DecisionEnv } from '../decisions/kinds.ts';
import { branchTaken } from '../tasks/branches.ts';
import { remoteGitEnv } from '../github/access.ts';
import { runCommand } from '../process/command.ts';
import { GIT_HARDENED_ARGS, GIT_NO_SUBSTITUTES, GIT_TIMEOUT_MS, gitCause, localGitEnv } from '../runner/git.ts';
import type { CommandResult } from '../process/command.ts';
import { commitId } from '../runner/paths.ts';
import { ulid } from '../store/id.ts';

/** The characters a branch name may not hold, and the shapes git refuses. */
const BAD_BRANCH = /[\u0000-\u0020\u007f~^:?*[\\]/;

/** The states a task is no longer live in: it is done, or the owner gave up on it. */
const DEAD_STATES = "('COMPLETED', 'CANCELLED')";

/** The environment a push runs with: the owner's SSH command, and nothing that can prompt. */
export interface PushDeps {
  readonly env: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface PushRequest extends PushDeps {
  readonly db: DatabaseSync;
  /** The bare clone the commit was fetched into; the push starts from here. */
  readonly clone: string;
  /** The owner's working copy, whose SSH command and keys the call uses. */
  readonly localPath: string;
  readonly repoId: string;
  readonly branch: string;
  readonly commit: string;
  readonly now: Date;
  /** The pull request's task, whose own open pull request is not another task's. */
  readonly taskId?: string | null | undefined;
  /** Where the approved config is read from, so the rules can say which branches are shared. */
  readonly decisions?: DecisionEnv | undefined;
}

export type PushOutcome =
  | { readonly kind: 'pushed'; readonly created: boolean; readonly forced: boolean }
  | { readonly kind: 'failed'; readonly cause: string };

/** Making a branch the remote does not have: the clone it runs from, and what it starts at. */
export interface CreateBranchRequest extends PushDeps {
  readonly db: DatabaseSync;
  readonly clone: string;
  readonly localPath: string;
  readonly repoId: string;
  readonly branch: string;
  readonly commit: string;
  readonly now: Date;
}

export type CreateBranchOutcome =
  /** The branch was made, and the row says nova made it. */
  | { readonly kind: 'created' }
  /** The branch is there already, whoever made it, and nothing was pushed. */
  | { readonly kind: 'exists' }
  | { readonly kind: 'failed'; readonly cause: string };

/** What git answers for one attempt. */
interface Attempt {
  readonly ok: boolean;
  readonly cause: string;
  /** True when git never got an answer: it could not run, timed out, or never reached a host. */
  readonly transient: boolean;
}

/**
 * What git said about a refused push, in the line that says why.
 *
 * git prints the destination (`To <url>`) and its own advice around the refusal, so the first
 * line that is neither is the one a reader needs — usually `! [rejected] … (non-fast-forward)`.
 */
function pushCause(result: CommandResult): string {
  for (const line of result.stderr.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '' || /^hint:/i.test(trimmed) || /^To \S/.test(trimmed)) continue;
    return trimmed;
  }
  return gitCause(result);
}

function branchOf(value: string): string {
  const branch = value.trim();
  const bad =
    branch === '' ||
    BAD_BRANCH.test(branch) ||
    branch.startsWith('-') ||
    branch.startsWith('/') ||
    branch.endsWith('/') ||
    branch.endsWith('.') ||
    branch.includes('..') ||
    branch.endsWith('.lock');
  if (bad) throw new Error(`${JSON.stringify(value)} is not a branch name`);
  return branch;
}

/**
 * The `owner/name` a GitHub url names, in lower case, or null when it names none.
 *
 * Both shapes git writes for GitHub read the same here: `git@github.com:owner/name.git` and an
 * `https://github.com/owner/name` clone.
 */
function githubRepoOf(url: string): string | null {
  const match = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^@/]+@)?github\.com[:/]+([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(url.trim());
  if (match === null) return null;
  return `${String(match[1]).toLowerCase()}/${String(match[2]).toLowerCase()}`;
}

/**
 * The url the clone's `origin` names, or the reason it could not be read.
 *
 * `notThere` says git never answered — it could not run, or the command did — which is not the
 * same thing as a clone whose `origin` reads as something else.
 */
async function originUrl(
  deps: PushDeps & { readonly clone: string },
): Promise<{ readonly ok: true; readonly url: string } | { readonly ok: false; readonly cause: string; readonly notThere: boolean }> {
  const result = await runCommand('git', [...GIT_HARDENED_ARGS, '-C', deps.clone, 'config', '--get', 'remote.origin.url'], {
    env: deps.env,
    timeoutMs: deps.timeoutMs ?? GIT_TIMEOUT_MS,
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
  });
  if (result.failure !== null) return { ok: false, cause: `git could not run: ${result.failure}`, notThere: true };
  if (result.code !== 0) return { ok: false, cause: `the clone at ${deps.clone} names no origin: ${gitCause(result)}`, notThere: false };
  return { ok: true, url: result.stdout.trim() };
}

/** The commit one branch holds on the remote, or null when the remote has no such branch. */
export async function remoteBranchTip(
  deps: PushDeps & { readonly clone: string; readonly localPath: string; readonly branch: string },
): Promise<{ readonly ok: true; readonly tip: string | null } | { readonly ok: false; readonly cause: string }> {
  const branch = branchOf(deps.branch);
  const env = await remoteGitEnv(deps.localPath, {
    env: deps.env,
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
  });
  const result = await runCommand('git', [...GIT_HARDENED_ARGS, '-C', deps.clone, 'ls-remote', 'origin', `refs/heads/${branch}`], {
    env: { ...env, ...GIT_NO_SUBSTITUTES },
    timeoutMs: deps.timeoutMs ?? GIT_TIMEOUT_MS,
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
  });
  if (result.failure !== null) return { ok: false, cause: `git could not run: ${result.failure}` };
  if (result.code !== 0) return { ok: false, cause: `git ls-remote failed: ${gitCause(result)}` };
  const line = result.stdout.split('\n').find((entry) => entry.trim() !== '');
  if (line === undefined) return { ok: true, tip: null };
  return { ok: true, tip: line.split(/\s+/)[0] ?? null };
}

/** The remote's default branch and one branch's tip, as git answers both in one read. */
export async function remoteRefs(
  deps: PushDeps & { readonly clone: string; readonly localPath: string; readonly branch: string },
): Promise<
  | { readonly ok: true; readonly defaultBranch: string | null; readonly tip: string | null }
  | { readonly ok: false; readonly cause: string }
> {
  const branch = branchOf(deps.branch);
  const env = await remoteGitEnv(deps.localPath, {
    env: deps.env,
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
  });
  const result = await runCommand('git', [...GIT_HARDENED_ARGS, '-C', deps.clone, 'ls-remote', '--symref', 'origin', 'HEAD', `refs/heads/${branch}`], {
    env: { ...env, ...GIT_NO_SUBSTITUTES },
    timeoutMs: deps.timeoutMs ?? GIT_TIMEOUT_MS,
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
  });
  if (result.failure !== null) return { ok: false, cause: `git could not run: ${result.failure}` };
  if (result.code !== 0) return { ok: false, cause: `git ls-remote failed: ${gitCause(result)}` };

  let defaultBranch: string | null = null;
  let tip: string | null = null;
  for (const line of result.stdout.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    // `ref: refs/heads/main\tHEAD` is the branch the remote's own HEAD reads from.
    if (trimmed.startsWith('ref:')) {
      const ref = trimmed.split(/\s+/)[1] ?? '';
      if (ref.startsWith('refs/heads/')) defaultBranch = ref.slice('refs/heads/'.length);
      continue;
    }
    const [sha, ref] = trimmed.split(/\s+/);
    if (ref === `refs/heads/${branch}` && sha !== undefined) tip = sha;
  }
  return { ok: true, defaultBranch, tip };
}

/** True when a `pushes` row says Nova made this branch. */
function createdBefore(db: DatabaseSync, repoId: string, branch: string): boolean {
  const row = db
    .prepare(`SELECT MAX(created_branch) AS created FROM pushes WHERE repo_id = ? AND branch = ? AND state = 'done'`)
    .get(repoId, branch) as Record<string, unknown> | undefined;
  return Number(row?.['created'] ?? 0) === 1;
}

/**
 * True when a done `pushes` row says Nova itself pushed this commit to this branch.
 *
 * This, and not the branch's history, is what allows a rewritten head: a branch Nova once made
 * can be deleted and made again by somebody else, and their commit is theirs to keep.
 */
function pushedBefore(db: DatabaseSync, repoId: string, branch: string, sha: string): boolean {
  const row = db
    .prepare(`SELECT 1 AS found FROM pushes WHERE repo_id = ? AND branch = ? AND sha = ? AND state = 'done' LIMIT 1`)
    .get(repoId, branch, sha) as Record<string, unknown> | undefined;
  return row !== undefined;
}

/**
 * Whether another live task has used this branch.
 *
 * A `pushes` row names the branch and the commit, never the task that pushed, so it cannot say
 * whose push it was. A pull request row can: it exists for a task from the moment its run is
 * claimed, whether or not GitHub ever answered for it, and no task pushes before that. A task
 * that only names the branch has not been there, and the task asking is never counted against
 * itself, so its own earlier push is what a lease is for.
 */
function otherLiveTaskUsed(db: DatabaseSync, repoId: string, branch: string, exceptTaskId: string | null): boolean {
  const row = db
    .prepare(
      `SELECT 1 AS found
         FROM tasks t
        WHERE t.repo_id = ? AND t.source = ? AND t.state NOT IN ${DEAD_STATES} AND t.id != ?
          AND EXISTS (SELECT 1 FROM managed_prs p WHERE p.task_id = t.id)
        LIMIT 1`,
    )
    .get(repoId, branch, exceptTaskId ?? '') as Record<string, unknown> | undefined;
  return row !== undefined;
}

/** True when the clone holds this commit, so git can answer questions about its history. */
async function holdsCommit(deps: PushDeps & { readonly clone: string }, sha: string): Promise<boolean> {
  const result = await runCommand('git', [...GIT_HARDENED_ARGS, '-C', deps.clone, 'cat-file', '-e', `${sha}^{commit}`], {
    env: localGitEnv(deps.env),
    timeoutMs: deps.timeoutMs ?? GIT_TIMEOUT_MS,
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
  });
  return result.failure === null && result.code === 0;
}

/**
 * Whether one commit is an ancestor of another, or equal to it.
 *
 * The clone holds the commit a submission fetched into it, and usually the head the remote holds
 * as well, because nova pushed it there. A clone that has never seen that head fetches the branch
 * once, so the answer is about the commits themselves and not about what a stale ref says. That
 * fetch reads the commits into the clone and writes no branch head of it — `--refmap=` keeps the
 * configured refspec out of it — so it takes no lane and cannot race a run's own fetch.
 */
async function tipIsAncestor(
  deps: PushDeps & { readonly clone: string; readonly localPath: string },
  branch: string,
  tip: string,
  commit: string,
): Promise<{ readonly ok: true; readonly answer: boolean } | { readonly ok: false; readonly cause: string }> {
  if (!(await holdsCommit(deps, tip))) {
    const env = await remoteGitEnv(deps.localPath, {
      env: deps.env,
      ...(deps.signal === undefined ? {} : { signal: deps.signal }),
      ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
    });
    const fetched = await runCommand(
      'git',
      [...GIT_HARDENED_ARGS, '-C', deps.clone, 'fetch', '--quiet', '--no-tags', '--refmap=', 'origin', `refs/heads/${branch}`],
      {
        env: { ...env, ...GIT_NO_SUBSTITUTES },
        timeoutMs: deps.timeoutMs ?? GIT_TIMEOUT_MS,
        ...(deps.signal === undefined ? {} : { signal: deps.signal }),
      },
    );
    if (fetched.failure !== null) return { ok: false, cause: `git could not run: ${fetched.failure}` };
    if (fetched.code !== 0) return { ok: false, cause: `git fetch of ${branch} failed: ${gitCause(fetched)}` };
    if (!(await holdsCommit(deps, tip))) {
      return { ok: false, cause: `the clone does not hold ${tip}, the head ${branch} has on the remote, so the push was not attempted` };
    }
  }

  const result = await runCommand('git', [...GIT_HARDENED_ARGS, '-C', deps.clone, 'merge-base', '--is-ancestor', tip, commit], {
    env: localGitEnv(deps.env),
    timeoutMs: deps.timeoutMs ?? GIT_TIMEOUT_MS,
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
  });
  if (result.failure !== null) return { ok: false, cause: `git could not run: ${result.failure}` };
  if (result.code === 0) return { ok: true, answer: true };
  if (result.code === 1) return { ok: true, answer: false };
  return { ok: false, cause: `git could not compare ${commit} with ${branch}: ${gitCause(result)}` };
}

async function push(
  deps: PushRequest & { readonly branch: string; readonly commit: string; readonly lease: string | null },
): Promise<Attempt> {
  const env = await remoteGitEnv(deps.localPath, {
    env: deps.env,
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
  });
  const pinned = [
    '-c',
    `core.sshCommand=${env['GIT_SSH_COMMAND'] ?? 'ssh -o BatchMode=yes -o ConnectTimeout=10'}`,
    '-c',
    'remote.origin.receivepack=git-receive-pack',
  ];
  const lease =
    deps.lease === null ? [] : [`--force-with-lease=refs/heads/${deps.branch}:${deps.lease}`];
  const result = await runCommand(
    'git',
    [...GIT_HARDENED_ARGS, ...pinned, '-C', deps.clone, 'push', '--quiet', ...lease, 'origin', `${deps.commit}:refs/heads/${deps.branch}`],
    {
      env: { ...env, ...GIT_NO_SUBSTITUTES },
      timeoutMs: deps.timeoutMs ?? GIT_TIMEOUT_MS,
      ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    },
  );
  if (result.failure !== null) return { ok: false, cause: `git could not run: ${result.failure}`, transient: true };
  if (result.code !== 0) {
    // A push the remote refused is an answer, and trying it again may go differently. Anything
    // else — a host that is not there, a key that is not accepted — decided nothing.
    const refused = /\[rejected\]|\[remote rejected\]|hook declined|^remote: (error|fatal)/im.test(result.stderr);
    return { ok: false, cause: pushCause(result), transient: !refused };
  }
  return { ok: true, cause: '', transient: false };
}

function record(
  db: DatabaseSync,
  input: { readonly id: string; readonly repoId: string; readonly branch: string; readonly commit: string; readonly created: boolean; readonly now: Date },
): void {
  db.prepare(
    `INSERT INTO pushes (id, repo_id, branch, sha, created_branch, state, created_at) VALUES (?, ?, ?, ?, ?, 'intent', ?)`,
  ).run(input.id, input.repoId, input.branch, input.commit, input.created ? 1 : 0, input.now.toISOString());
}

function settle(db: DatabaseSync, id: string, state: 'done' | 'failed'): void {
  db.prepare('UPDATE pushes SET state = ? WHERE id = ?').run(state, id);
}

/**
 * The refusal for a commit that does not descend from what a shared branch holds.
 *
 * It names the branch and the head the commit would have stood in front of, and what to do about
 * it: rebasing onto the branch keeps the other task's commit and puts this one after it.
 */
function sharedRefusal(branch: string, tip: string, commit: string): string {
  return `the push of ${commit} to ${branch} was refused: another live task has used ${branch}, whose head ${tip} is not an ancestor of the commit, so nothing was pushed; rebase onto ${branch} and submit again`;
}

/**
 * The clone reaches the repo the row names, or the reason nothing may be pushed from it.
 *
 * The clone is this repo's own copy, and its `origin` is the repo the work belongs in: a clone
 * pointed anywhere else is refused before git is asked to reach it.
 */
async function reachesRegisteredRepo(
  request: PushDeps & { readonly db: DatabaseSync; readonly clone: string; readonly repoId: string },
): Promise<{ readonly ok: true } | { readonly ok: false; readonly cause: string }> {
  const registered = request.db.prepare('SELECT gh_owner, gh_name, remote_url FROM repos WHERE id = ?').get(request.repoId) as
    | Record<string, unknown>
    | undefined;
  if (registered === undefined) {
    return { ok: false, cause: `the repo ${request.repoId} is not registered, so nothing was pushed` };
  }
  const wanted = `${String(registered['gh_owner']).toLowerCase()}/${String(registered['gh_name']).toLowerCase()}`;
  const origin = await originUrl(request);
  if (!origin.ok) return { ok: false, cause: origin.cause };
  // The remote the owner registered is the one the clone was made from, whatever shape it has: an
  // ssh alias that `ssh -G` resolved to GitHub, a port 443 host or a url with a port. Anything
  // else has to name the registered repo on github.com. The cause never carries the url itself,
  // which may hold a credential.
  const sameRemote = origin.url.trim() === String(registered['remote_url']).trim();
  const reached = githubRepoOf(origin.url);
  if (!sameRemote && reached !== wanted) {
    return {
      ok: false,
      cause: `the clone of ${wanted} reaches ${reached ?? 'a remote that is not a GitHub repository'}, which is not that repo, so nothing was pushed`,
    };
  }
  return { ok: true };
}

/**
 * Puts a commit on a branch only if the remote has no such branch, and never moves one.
 *
 * The read says whether the branch is there; if it is, nothing is pushed and the answer is
 * `exists`, because a branch somebody has is theirs to keep. Otherwise the push carries git's
 * empty expected value — "this ref must not exist" — so a branch that appeared between the read
 * and the push is not moved, not even by a fast-forward, and the answer is `exists` again. Only a
 * push that made the branch is recorded as done, and only that row says nova created it.
 */
export async function createRemoteBranch(request: CreateBranchRequest): Promise<CreateBranchOutcome> {
  const branch = branchOf(request.branch);
  const commit = commitId(request.commit);
  const reached = await reachesRegisteredRepo(request);
  if (!reached.ok) return { kind: 'failed', cause: reached.cause };

  const before = await remoteRefs({ ...request, branch });
  if (!before.ok) return { kind: 'failed', cause: before.cause };
  if (before.tip !== null) return { kind: 'exists' };

  const id = ulid(request.now.getTime());
  record(request.db, { id, repoId: request.repoId, branch, commit, created: true, now: request.now });
  const attempt = await push({ ...request, branch, commit, lease: '' });
  if (attempt.ok) {
    settle(request.db, id, 'done');
    return { kind: 'created' };
  }
  // Only an answer is a failure: a push nobody answered may have made the branch all the same,
  // and its row is what keeps the branch from reading as somebody else's work.
  if (!attempt.transient) settle(request.db, id, 'failed');
  const after = await remoteBranchTip({ ...request, branch });
  if (after.ok && after.tip !== null) return { kind: 'exists' };
  return { kind: 'failed', cause: attempt.cause };
}

/**
 * Pushes one commit to one branch, forcing only where Nova made that branch.
 *
 * A plain push that lands is the whole story for a branch that moved forward, or for one Nova is
 * creating. A rejected push is retried once with a lease when the branch is one Nova made, and
 * reported otherwise: a rewritten head on somebody else's branch is theirs to decide.
 */
export async function pushCommit(request: PushRequest): Promise<PushOutcome> {
  const branch = branchOf(request.branch);
  const commit = commitId(request.commit);

  const reached = await reachesRegisteredRepo(request);
  if (!reached.ok) return { kind: 'failed', cause: reached.cause };
  const remote = await remoteRefs({ ...request, branch });
  if (!remote.ok) return { kind: 'failed', cause: remote.cause };
  // The branches no task may work on are the default branch the remote itself reads from and the
  // ones the approved config protects; the row this task belongs to is not another task's, and
  // every other branch is the task's to push to.
  const binds = request.decisions === undefined ? undefined : approvedConfig(request.db, request.decisions, request.repoId);
  const taken = branchTaken(request.db, {
    repoId: request.repoId,
    branch,
    defaultBranch: remote.defaultBranch,
    ...(binds === undefined ? {} : { config: binds.config }),
  });
  if (taken !== null) {
    return { kind: 'failed', cause: `the push of ${commit} to ${branch} was refused: ${branch} ${taken.cause}, so nothing was pushed` };
  }
  const tip = remote.tip;
  // A branch another live task has used is pushed forward only: the task that comes second adds
  // to what is there or is refused, and never replaces it.
  const shared = otherLiveTaskUsed(request.db, request.repoId, branch, request.taskId ?? null);
  if (shared && tip !== null) {
    const reachable = await tipIsAncestor(request, branch, tip, commit);
    if (!reachable.ok) return { kind: 'failed', cause: reachable.cause };
    if (!reachable.answer) {
      // Nothing is attempted and nothing is recorded: the head the branch holds is somebody's
      // work, and a commit that would stand in front of it is refused before git is asked.
      return { kind: 'failed', cause: sharedRefusal(branch, tip, commit) };
    }
  }
  const created = createdBefore(request.db, request.repoId, branch) || tip === null;
  // The head the branch holds now has to be one nova put there: a rewrite replaces only what
  // nova wrote, whatever the branch's own history says.
  const own = tip !== null && pushedBefore(request.db, request.repoId, branch, tip);
  const id = ulid(request.now.getTime());
  record(request.db, { id, repoId: request.repoId, branch, commit, created, now: request.now });
  // The intent is committed and git has not been asked to send anything: a stop here is row 4 of
  // the recovery table, settled by what the branch holds at the next start.
  faultPoint('K04');

  const direct = await push({ ...request, branch, commit, lease: null });
  if (direct.ok) {
    settle(request.db, id, 'done');
    return { kind: 'pushed', created, forced: false };
  }

  // A push nobody answered decided nothing, and the remote may have moved the branch before the
  // answer was lost: the row stays an intent, so what the branch holds still reads as nova's own,
  // and nothing is forced on the strength of an answer that never came.
  if (direct.transient) {
    return { kind: 'failed', cause: `the push of ${commit} to ${branch} was not answered: ${direct.cause}` };
  }

  if (tip === null) {
    settle(request.db, id, 'failed');
    return { kind: 'failed', cause: `the push of ${commit} to ${branch} was refused: ${direct.cause}` };
  }
  if (shared) {
    settle(request.db, id, 'failed');
    return {
      kind: 'failed',
      cause: `the push of ${commit} to ${branch} was refused: another live task has used ${branch}, so it is only ever pushed forward: ${direct.cause}; rebase onto ${branch} and submit again`,
    };
  }
  if (!created || !own) {
    settle(request.db, id, 'failed');
    return {
      kind: 'failed',
      cause: created
        ? `${branch} holds a commit nova did not push and the push was refused: ${direct.cause}`
        : `${branch} was not created by nova and the push was refused: ${direct.cause}`,
    };
  }

  // The branch holds the commit nova last pushed to it, so a rewritten head may replace it — but
  // only while it still holds that commit: the lease is what keeps somebody else's push from
  // being lost.
  const forced = await push({ ...request, branch, commit, lease: tip });
  if (forced.ok) {
    settle(request.db, id, 'done');
    return { kind: 'pushed', created, forced: true };
  }
  if (!forced.transient) settle(request.db, id, 'failed');
  return { kind: 'failed', cause: `the push of ${commit} to ${branch} was refused: ${forced.cause}` };
}

/** Why a push was refused, as far as trying it again is concerned. */
export type RefusalKind =
  /** The clone is not the repo's own, or the repo is not registered: trying again cannot change it. */
  | 'repo'
  /** The branch is one no task may push to: trying again cannot change it. */
  | 'branch'
  /** The branch holds a commit other than the one the run judged: trying again cannot change it. */
  | 'tip'
  /** The commit does not descend from what the branch holds: trying again cannot change it. */
  | 'history'
  /** Git reached the remote and the remote refused the push itself: another try may land it. */
  | 'remote'
  /** Nothing was decided: git could not run, or the remote could not be reached. */
  | 'transient';

/** What a push that may only move a branch forward came to. */
export type FastForwardOutcome =
  /** The branch was moved to the commit. */
  | { readonly kind: 'pushed'; readonly tip: string }
  /** The branch already held the commit, so nothing was sent. */
  | { readonly kind: 'already'; readonly tip: string }
  | { readonly kind: 'failed'; readonly refusal: RefusalKind; readonly cause: string };

export interface FastForwardRequest extends PushDeps {
  readonly db: DatabaseSync;
  readonly clone: string;
  readonly localPath: string;
  readonly repoId: string;
  readonly branch: string;
  /** The commit to put on the branch. */
  readonly commit: string;
  /** The commit the branch has to hold first: the head the run judged. */
  readonly expected: string;
  readonly now: Date;
  readonly taskId?: string | null | undefined;
  readonly decisions?: DecisionEnv | undefined;
}

/**
 * Puts one commit on a branch it fast-forwards, and refuses anything else.
 *
 * This is the push of a merge result, and it is deliberately narrower than pushing a submission:
 * the branch has to hold the exact commit the run verified, the commit has to descend from it, and
 * nothing here ever asks git to force. A branch some other commit reached — somebody else's work,
 * or a second task's — is reported and left alone, so no verdict of Nova's can stand in front of
 * work nobody judged (FR-601.2). The branches no task may touch, the default one and the ones the
 * approved config protects, are refused here as well.
 *
 * A branch that already holds the commit is not pushed again: the step is retried after a restart,
 * and a merge result sent twice would be a second attempt recorded for a push that happened once.
 */
export async function pushFastForward(request: FastForwardRequest): Promise<FastForwardOutcome> {
  const branch = branchOf(request.branch);
  const commit = commitId(request.commit);
  const expected = commitId(request.expected);

  // The clone is this repo's own copy, and its `origin` is the repo the work belongs in.
  const registered = request.db.prepare('SELECT gh_owner, gh_name, remote_url FROM repos WHERE id = ?').get(request.repoId) as
    | Record<string, unknown>
    | undefined;
  if (registered === undefined) {
    return { kind: 'failed', refusal: 'repo', cause: `the repo ${request.repoId} is not registered, so nothing was pushed` };
  }
  const wanted = `${String(registered['gh_owner']).toLowerCase()}/${String(registered['gh_name']).toLowerCase()}`;
  const origin = await originUrl(request);
  if (!origin.ok) {
    // A clone whose `origin` cannot be read at all has not been shown to be the wrong repo.
    return { kind: 'failed', refusal: origin.notThere ? 'transient' : 'repo', cause: origin.cause };
  }
  const sameRemote = origin.url.trim() === String(registered['remote_url']).trim();
  const reached = githubRepoOf(origin.url);
  if (!sameRemote && reached !== wanted) {
    return {
      kind: 'failed',
      refusal: 'repo',
      cause: `the clone of ${wanted} reaches ${reached ?? 'a remote that is not a GitHub repository'}, which is not that repo, so nothing was pushed`,
    };
  }

  const remote = await remoteRefs({ ...request, branch });
  if (!remote.ok) return { kind: 'failed', refusal: 'transient', cause: remote.cause };

  const binds = request.decisions === undefined ? undefined : approvedConfig(request.db, request.decisions, request.repoId);
  const taken = branchTaken(request.db, {
    repoId: request.repoId,
    branch,
    defaultBranch: remote.defaultBranch,
    ...(binds === undefined ? {} : { config: binds.config }),
  });
  if (taken !== null) {
    return { kind: 'failed', refusal: 'branch', cause: `the push of ${commit} to ${branch} was refused: ${branch} ${taken.cause}, so nothing was pushed` };
  }

  const tip = remote.tip;
  if (tip === commit) {
    // An attempt a restart cut short is settled by what the branch holds: the push happened.
    request.db
      .prepare("UPDATE pushes SET state = 'done' WHERE repo_id = ? AND branch = ? AND sha = ? AND state = 'intent'")
      .run(request.repoId, branch, commit);
    return { kind: 'already', tip };
  }
  if (tip !== expected) {
    return {
      kind: 'failed',
      refusal: 'tip',
      cause: `the push of ${commit} to ${branch} was refused: the branch holds ${tip ?? 'no commit'}, not the head ${expected} the run judged, so nothing was pushed`,
    };
  }

  const forward = await tipIsAncestor(request, branch, expected, commit);
  if (!forward.ok) return { kind: 'failed', refusal: 'transient', cause: forward.cause };
  if (!forward.answer) {
    return {
      kind: 'failed',
      refusal: 'history',
      cause: `the push of ${commit} to ${branch} was refused: ${expected} is not an ancestor of it, so it is not a fast-forward and nothing was pushed`,
    };
  }

  const id = ulid(request.now.getTime());
  record(request.db, { id, repoId: request.repoId, branch, commit, created: false, now: request.now });
  // The push of a merge result, stopped between its intent and the send: the same row, from the
  // other half of what it covers.
  faultPoint('K04b');
  const pushed = await push({ ...request, branch, commit, lease: null });
  if (!pushed.ok) {
    // Only an answer is a failure. A push nobody answered stays an intent: it counts toward
    // nothing, and one that landed anyway is settled by what the branch holds next time.
    if (!pushed.transient) settle(request.db, id, 'failed');
    return {
      kind: 'failed',
      refusal: pushed.transient ? 'transient' : 'remote',
      cause: `the push of ${commit} to ${branch} was refused: ${pushed.cause}`,
    };
  }
  settle(request.db, id, 'done');
  return { kind: 'pushed', tip: commit };
}
