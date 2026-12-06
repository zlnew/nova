/**
 * Putting a submitted commit on the task's own branch.
 *
 * The push goes through the bare clone's `origin` with the owner's own credentials — the clone's
 * SSH command, no prompt, no askpass — so nothing here needs an identity of its own (FR-702.4).
 * A plain push is what a fast-forward needs, and it is what Nova tries first.
 *
 * A force-push is the one thing that can lose somebody's work, so it is allowed only where Nova
 * is the one who made the branch: a `pushes` row records that the branch did not exist before
 * Nova's push, and only then is a rewritten head pushed again — and even then with a lease, so
 * the push lands only if the branch still holds what Nova last saw. A branch somebody else made
 * is reported instead, never forced.
 *
 * Every attempt is a row: an `intent` before git runs, and `done` or `failed` after. That is how
 * a later reader knows which commits of a branch are Nova's own work and which are not (A§9), and
 * how a crash between the intent and the answer is told apart from a push that never happened.
 */
import type { DatabaseSync } from 'node:sqlite';
import { remoteGitEnv } from '../github/access.ts';
import { runCommand } from '../process/command.ts';
import { GIT_HARDENED_ARGS, GIT_NO_SUBSTITUTES, GIT_TIMEOUT_MS, gitCause } from '../runner/git.ts';
import type { CommandResult } from '../process/command.ts';
import { commitId } from '../runner/paths.ts';
import { ulid } from '../store/id.ts';

/** The characters a branch name may not hold, and the shapes git refuses. */
const BAD_BRANCH = /[\u0000-\u0020\u007f~^:?*[\\]/;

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
}

export type PushOutcome =
  | { readonly kind: 'pushed'; readonly created: boolean; readonly forced: boolean }
  | { readonly kind: 'failed'; readonly cause: string };

/** What git answers for one attempt. */
interface Attempt {
  readonly ok: boolean;
  readonly cause: string;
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

/** True when a `pushes` row says Nova made this branch. */
function createdBefore(db: DatabaseSync, repoId: string, branch: string): boolean {
  const row = db
    .prepare(`SELECT MAX(created_branch) AS created FROM pushes WHERE repo_id = ? AND branch = ? AND state = 'done'`)
    .get(repoId, branch) as Record<string, unknown> | undefined;
  return Number(row?.['created'] ?? 0) === 1;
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
  if (result.failure !== null) return { ok: false, cause: `git could not run: ${result.failure}` };
  if (result.code !== 0) return { ok: false, cause: pushCause(result) };
  return { ok: true, cause: '' };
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
 * Pushes one commit to one branch, forcing only where Nova made that branch.
 *
 * A plain push that lands is the whole story for a branch that moved forward, or for one Nova is
 * creating. A rejected push is retried once with a lease when the branch is one Nova made, and
 * reported otherwise: a rewritten head on somebody else's branch is theirs to decide.
 */
export async function pushCommit(request: PushRequest): Promise<PushOutcome> {
  const branch = branchOf(request.branch);
  const commit = commitId(request.commit);

  const remote = await remoteBranchTip({ ...request, branch });
  if (!remote.ok) return { kind: 'failed', cause: remote.cause };
  const tip = remote.tip;
  const created = createdBefore(request.db, request.repoId, branch) || tip === null;
  const id = ulid(request.now.getTime());
  record(request.db, { id, repoId: request.repoId, branch, commit, created, now: request.now });

  const direct = await push({ ...request, branch, commit, lease: null });
  if (direct.ok) {
    settle(request.db, id, 'done');
    return { kind: 'pushed', created, forced: false };
  }

  if (!created) {
    settle(request.db, id, 'failed');
    return {
      kind: 'failed',
      cause: `${branch} was not created by nova and the push was refused: ${direct.cause}`,
    };
  }
  if (tip === null) {
    settle(request.db, id, 'failed');
    return { kind: 'failed', cause: `the push of ${commit} to ${branch} was refused: ${direct.cause}` };
  }

  // The branch is Nova's own, so a rewritten head may replace it — but only while it still holds
  // the commit Nova saw: the lease is what keeps somebody else's push from being lost.
  const forced = await push({ ...request, branch, commit, lease: tip });
  if (forced.ok) {
    settle(request.db, id, 'done');
    return { kind: 'pushed', created, forced: true };
  }
  settle(request.db, id, 'failed');
  return { kind: 'failed', cause: `the push of ${commit} to ${branch} was refused: ${forced.cause}` };
}
