/**
 * Verifying again what no longer describes the pull request.
 *
 * A pull request whose evidence went stale is brought up to date by the poll cycle, not by a
 * submission: the target moved, the head moved, or a spec or config version was approved, and the
 * change in front of the owner is judged against what binds now (FR-408.2, FR-604.1). The status
 * turns pending in the same cycle, with the reason in it, so a person who was looking at a green
 * check can see that it is being judged again rather than trust a verdict about commits that are
 * no longer there.
 *
 * Only a pull request whose verdict a person or a merge could act on is verified again: one that
 * is verified, waiting for the owner, or waiting for an approval. Anything else — sent back,
 * blocked, still being worked on — keeps the status it has, and the next submission runs on
 * current inputs without a run nobody asked for (FR-408.2). And only one GitHub answers as open
 * is judged again: a merged or a closed pull request has nothing left to verify, and a read that
 * did not answer is not an answer to act on (FR-608.1).
 *
 * Nothing here loops. A pull request gets a run only when it has none queued or running, so a
 * cycle that finds one already waiting does nothing, and the run it starts is judged once. A
 * merge result the service pushed is what the next run judged, not a head that moved, so the push
 * cannot start another run (FR-601.2).
 *
 * The target tip is read from the remote with `git ls-remote`, which costs no API budget; a tip
 * that could not be read is not a moved target, so a host that is unreachable leaves the evidence
 * as it is. What an outside push to an open branch means is a separate question, answered by the
 * poller that walks what landed.
 */
import type { DatabaseSync } from 'node:sqlite';
import { approvedVersion } from '../config/approved.ts';
import { githubPaused } from '../github/access.ts';
import type { RepoRow } from '../registry/types.ts';
import { withTx } from '../store/db.ts';
import { bareClonePath } from '../runner/paths.ts';
import { currencyOf, latestDoneRun } from '../runner/current.ts';
import { enqueueRun } from '../runner/queue.ts';
import { createGitHubApi, type GitHubApi } from './client.ts';
import { pullStateOf } from './pr.ts';
import { systemClock } from './limiter.ts';
import { remoteBranchTip } from './push.ts';
import { RETRY_DEADLINE_MS, type PublishDeps } from './publish.ts';
import { postVerifyStatus } from './status.ts';

/** The task states whose stale evidence is verified again. */
const REVERIFY_STATES = "('VERIFIED', 'REVIEW', 'NEEDS_APPROVAL')";

/**
 * The pull requests a stale check is about: open, and waiting on nobody's run.
 *
 * A pull request a merge of Nova's has already landed is not one of them, whatever its row still
 * says: the merge queue's own record is the answer to "is this merged", and it is written before
 * GitHub is read back. Only the landing completes a task, so without this a merged pull request
 * with a moved target is verified again before its landing is recognised, and its status turns
 * pending on a head that is already on the target.
 *
 * A task's pull request is verified again only where a person or a merge could act on its verdict;
 * a pull request that belongs to no task has no submission to wait for, so it is verified again
 * on any head or target change, in any open state (FR-408.2, C§10).
 */
const TASK_CANDIDATES = `SELECT p.id AS id, p.repo_id AS repo_id, p.number AS number, p.target AS target,
              p.head_sha AS head_sha, p.pr_etag AS pr_etag, p.task_id AS task_id,
              t.key AS key, t.req_ids_json AS req_ids_json
         FROM managed_prs p JOIN tasks t ON t.id = p.task_id
        WHERE p.number IS NOT NULL
          AND p.state NOT IN ('closed', 'merged')
          AND p.head_sha IS NOT NULL
          AND t.state IN ${REVERIFY_STATES}
          AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.pr_id = p.id AND r.state IN ('queued', 'running'))
          AND NOT EXISTS (SELECT 1 FROM merge_queue q WHERE q.pr_id = p.id AND q.state = 'done')`;

const NON_TASK_CANDIDATES = `SELECT p.id AS id, p.repo_id AS repo_id, p.number AS number, p.target AS target,
              p.head_sha AS head_sha, p.pr_etag AS pr_etag, p.task_id AS task_id,
              NULL AS key, NULL AS req_ids_json
         FROM managed_prs p
        WHERE p.task_id IS NULL
          AND p.number IS NOT NULL
          AND p.state IN ('queued', 'failed', 'needs_approval', 'review', 'verified')
          AND p.head_sha IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.pr_id = p.id AND r.state IN ('queued', 'running'))
          AND NOT EXISTS (SELECT 1 FROM merge_queue q WHERE q.pr_id = p.id AND q.state = 'done')`;

/** The candidates of one kind, as the read and the transaction that re-queues it both ask. */
function candidatesOf(nonTask: boolean): string {
  return nonTask ? NON_TASK_CANDIDATES : TASK_CANDIDATES;
}

const CANDIDATES = `SELECT * FROM (${TASK_CANDIDATES} UNION ALL ${NON_TASK_CANDIDATES}) ORDER BY id`;

/** What one pull request's stale check came to. */
export interface ReverifyEntry {
  /** The task's key, or null for a pull request that belongs to no task. */
  readonly key: string | null;
  readonly number: number | null;
  /** Why the run the pull request last had no longer describes it. */
  readonly cause: string;
  /** True when a run is now waiting for it. */
  readonly requeued: boolean;
  /** What became of the pending status that says so. */
  readonly status: 'posted' | 'unchanged' | 'paused' | 'failed' | 'skipped';
  readonly status_cause?: string;
}

/** The repo columns a stale check reads. */
interface ReverifyRepo {
  readonly id: string;
  readonly local_path: string;
  readonly gh_owner: string;
  readonly gh_name: string;
  readonly account: string;
  readonly access: RepoRow['access'];
  readonly access_cause: string | null;
}

function repoOf(db: DatabaseSync, repoId: string): ReverifyRepo | undefined {
  const row = db
    .prepare('SELECT id, local_path, gh_owner, gh_name, account, access, access_cause FROM repos WHERE id = ?')
    .get(repoId) as Record<string, unknown> | undefined;
  if (row === undefined) return undefined;
  return {
    id: String(row['id']),
    local_path: String(row['local_path']),
    gh_owner: String(row['gh_owner']),
    gh_name: String(row['gh_name']),
    account: String(row['account']),
    access: String(row['access']) as RepoRow['access'],
    access_cause: row['access_cause'] === null || row['access_cause'] === undefined ? null : String(row['access_cause']),
  };
}

/** The requirement ids the task of one candidate cites, as its row stored them. */
function citedOf(row: Record<string, unknown>): readonly string[] {
  const raw = row['req_ids_json'];
  if (typeof raw !== 'string' || raw === '') return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((id): id is string => typeof id === 'string');
  } catch {
    // A row that cannot be read cites nothing new; the run's own digests still stand.
    return [];
  }
}

/** The tip one branch holds on the remote, or null when it could not be read. */
async function tipOf(deps: PublishDeps, repo: ReverifyRepo, branch: string): Promise<string | null> {
  const read = await remoteBranchTip({
    clone: bareClonePath(deps.layout.clones, repo.id),
    localPath: repo.local_path,
    branch,
    env: deps.env,
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
  });
  return read.ok ? read.tip : null;
}

/** The api one step uses, or the reason the repository's GitHub actions are paused. */
function apiFor(deps: PublishDeps, repo: ReverifyRepo): { readonly api: GitHubApi } | { readonly paused: string } {
  if (githubPaused({ access: repo.access })) {
    return { paused: repo.access_cause ?? `the repo's GitHub access is ${repo.access}` };
  }
  const clock = deps.clock ?? systemClock;
  return {
    api: createGitHubApi({
      env: deps.env,
      accounts: deps.accounts,
      account: repo.account,
      repo: { owner: repo.gh_owner, name: repo.gh_name },
      limiter: deps.limiter,
      clock,
      ...(deps.deadlineMs === undefined ? {} : { deadlineAt: clock.now() + deps.deadlineMs }),
      ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    }),
  };
}

/** The trust level stored for one target, as the status line names it. */
function trustOf(db: DatabaseSync, repoId: string, branch: string): 'L0' | 'L1' {
  const row = db.prepare('SELECT trust FROM targets WHERE repo_id = ? AND branch = ?').get(repoId, branch) as
    | Record<string, unknown>
    | undefined;
  return row !== undefined && String(row['trust']) === 'L1' ? 'L1' : 'L0';
}

/**
 * Posts the pending status of a pull request that is being verified again.
 *
 * A repository whose GitHub access is paused is not called: the run is queued either way, and the
 * status is posted by the cycle after the pause is lifted, which is what keeps a host that is down
 * from holding up the local work.
 */
async function postStale(
  deps: PublishDeps,
  repo: ReverifyRepo | undefined,
  input: { readonly repo_id: string; readonly target: string; readonly head: string; readonly cause: string },
  now: Date,
): Promise<Pick<ReverifyEntry, 'status'> & { readonly status_cause?: string }> {
  if (repo === undefined) return { status: 'skipped', status_cause: 'the repo is gone' };
  const ready = apiFor(deps, repo);
  if ('paused' in ready) return { status: 'paused', status_cause: ready.paused };

  const result = await postVerifyStatus({
    db: deps.db,
    api: ready.api,
    repoId: input.repo_id,
    sha: input.head,
    state: 'stale',
    trust: trustOf(deps.db, input.repo_id, input.target),
    reason: input.cause,
    now,
  });
  switch (result.kind) {
    case 'posted':
      return { status: 'posted' };
    case 'unchanged':
      return { status: 'unchanged' };
    case 'failed':
      return { status: 'failed', status_cause: result.cause };
    case 'skipped':
      return { status: 'skipped', status_cause: result.cause };
  }
}

/**
 * Verifies again every pull request whose evidence no longer describes it, and says pending on the
 * ones a person or a merge could act on.
 *
 * One cycle of the service runs this, after the local work and before the checks that reach the
 * host: a target tip is read with one `ls-remote` per pull request that may need it, and nothing
 * is read at all for a pull request that has no finished run to compare with.
 */
export async function reverifyStalePullRequests(given: PublishDeps): Promise<ReverifyEntry[]> {
  const deps: PublishDeps = { ...given, deadlineMs: given.deadlineMs ?? RETRY_DEADLINE_MS };
  const now = deps.now?.() ?? new Date();
  const rows = deps.db.prepare(CANDIDATES).all() as Array<Record<string, unknown>>;

  const entries: ReverifyEntry[] = [];
  for (const row of rows) {
    const prId = String(row['id']);
    const repoId = String(row['repo_id']);
    const head = String(row['head_sha']);
    const target = String(row['target']);
    const nonTask = row['task_id'] === null;

    const run = latestDoneRun(deps.db, prId);
    if (run === undefined) continue;
    const approved = approvedVersion(deps.db, repoId);
    // Nothing binds, so there is nothing to judge the change against: the row waits for the
    // approval that would give it a run.
    if (approved === undefined) continue;

    const repo = repoOf(deps.db, repoId);
    const targetTip = repo === undefined ? null : await tipOf(deps, repo, target);
    const currency = currencyOf(deps.db, {
      pr: { id: prId, repo_id: repoId, head_sha: head },
      run,
      cited: nonTask ? [] : citedOf(row),
      target_tip: targetTip,
    });
    if (currency.current) continue;

    // A pull request GitHub answers as open is the only one judged again. A merge or a close is
    // known from GitHub alone, and a read that did not answer says nothing: judging on a guess
    // verifies a pull request that is already merged and turns the status of its head pending
    // again (FR-608.1). A repository whose access is paused cannot answer either, and what it owes
    // is judged by the cycle that reads it again.
    const number = row['number'] === null || row['number'] === undefined ? null : Number(row['number']);
    if (number === null) continue;
    const ready = repo === undefined ? { paused: 'the repo is gone' } : apiFor(deps, repo);
    if ('paused' in ready) continue;
    const etag = row['pr_etag'];
    const state = await pullStateOf(ready.api, { number, pr_etag: etag === null || etag === undefined ? null : String(etag) });
    if (state.kind !== 'open') continue;

    // The run is queued in the same transaction that re-reads the row, so a submission or a
    // decision that landed in between is not queued over.
    const requeued = withTx(deps.db, (tx) => {
      const still = tx.prepare(`${candidatesOf(nonTask)} AND p.id = ?`).get(prId);
      if (still === undefined) return false;
      enqueueRun(tx, { pr_id: prId, head, config_digest: approved.digest, now });
      tx.prepare("UPDATE managed_prs SET state = 'queued' WHERE id = ?").run(prId);
      return true;
    });
    if (!requeued) continue;

    const status = await postStale(deps, repo, { repo_id: repoId, target, head, cause: currency.cause }, now);
    entries.push({
      key: nonTask ? null : String(row['key']),
      number,
      cause: currency.cause,
      requeued: true,
      status: status.status,
      ...(status.status_cause === undefined ? {} : { status_cause: status.status_cause }),
    });
  }
  return entries;
}
