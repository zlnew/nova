/**
 * The merge result on the task's own branch.
 *
 * A run that passes has two things to show: the verdict it wrote, and the commit it would merge
 * into the target. When that commit is not the head — the target moved, so the run merged it in —
 * the commit is what will land, so it is pushed to the task's branch and becomes what the owner
 * reads and what the merge call names (FR-601.2). The push happens before the status is posted,
 * so a person looking at the pull request sees the commit that will land rather than the one it
 * was built from.
 *
 * The push may only ever move the branch forward from the head the run judged: it never forces,
 * never touches a branch whose tip is something else, and never reaches the default branch or one
 * the approved config protects. A branch that moved under the run is reported, and the run's
 * evidence is left alone — the next run judges whatever the branch holds then.
 *
 * What a crash can leave behind is one intent row and nothing else. The step is written to be run
 * again: a branch that already holds the commit answers `already` and is not pushed twice, and the
 * run's verdict was written before this step began, so nothing it does can lose it.
 *
 * A refusal is answered by what a retry could change. One that no retry can (the branch is one no
 * task may push to, or it holds work nobody judged) settles at once: the run publishes the head it
 * judged, the verdict is posted there, and why is logged, so a pull request is never left on a
 * pending status that nothing will ever move. One the remote itself made is tried a few times and
 * settles the same way after that. One that decided nothing — a host that is not there, a git that
 * could not run — is not counted at all: those are the conditions that do change by themselves.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { DecisionEnv } from '../decisions/kinds.ts';
import { contentHeadOf } from '../runner/content.ts';
import type { ManagedPrRow, RunRow } from '../runner/queue.ts';
import { bareClonePath } from '../runner/paths.ts';
import type { StateLayout } from '../service/home.ts';
import type { ServiceLogger } from '../service/log.ts';
import type { BlobStore } from '../store/blobs.ts';
import { createBlobStore } from '../store/blobs.ts';
import { withTx } from '../store/db.ts';
import type { TaskRow } from '../tasks/store.ts';
import { pushFastForward } from './push.ts';

/** How many notifications of a refusal by the remote are tried before the head is published instead. */
export const MAX_MERGE_PUSH_ATTEMPTS = 3;

/** Everything the step reads: the store, the state directory, and the owner's own git access. */
export interface MergeStepDeps {
  readonly db: DatabaseSync;
  readonly layout: StateLayout;
  readonly env: NodeJS.ProcessEnv;
  readonly blobs?: BlobStore | undefined;
  readonly log?: ServiceLogger | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
  readonly now?: (() => Date) | undefined;
}

/** What the step came to. */
export type MergePublish =
  /** The run's evidence names a published commit, and the branch holds it. */
  | { readonly kind: 'settled'; readonly commit: string; readonly pushed: boolean }
  /**
   * The push was refused in a way no retry can change, or was refused by the remote once too
   * often, so the head the run judged is what the run publishes.
   */
  | { readonly kind: 'given-up'; readonly commit: string; readonly cause: string }
  /** There was nothing to do: nothing passed, or the pull request is gone. */
  | { readonly kind: 'skipped'; readonly cause: string }
  /** The push did not land and may land on the next try. */
  | { readonly kind: 'failed'; readonly cause: string };

/** The repo columns a push needs. */
interface PushRepo {
  readonly id: string;
  readonly local_path: string;
}

function repoOf(db: DatabaseSync, repoId: string): PushRepo | undefined {
  const row = db.prepare('SELECT id, local_path FROM repos WHERE id = ?').get(repoId) as Record<string, unknown> | undefined;
  if (row === undefined) return undefined;
  return { id: String(row['id']), local_path: String(row['local_path']) };
}

/** How many pushes of one commit to one branch were refused. */
function refusals(db: DatabaseSync, repoId: string, branch: string, sha: string): number {
  const row = db
    .prepare("SELECT COUNT(*) AS count FROM pushes WHERE repo_id = ? AND branch = ? AND sha = ? AND state = 'failed'")
    .get(repoId, branch, sha) as Record<string, unknown> | undefined;
  return Number(row?.['count'] ?? 0);
}

/**
 * Records what a run publishes, and moves the pull request row to the commit the branch holds.
 *
 * The two rows move in one transaction so no reader sees a head the run did not publish, or a
 * published commit the pull request does not hold. The pull request is only moved when it still
 * holds the head the run judged: a submission that arrived while the push was going is the newer
 * truth, and the run's evidence reads as stale against it, which is what gets it verified again.
 */
function markPublished(deps: MergeStepDeps, pr: ManagedPrRow, run: RunRow, commit: string): void {
  withTx(deps.db, (tx) => {
    tx.prepare('UPDATE runs SET published = ? WHERE id = ? AND published IS NULL').run(commit, run.id);
    const content = contentHeadOf(tx, pr.id, commit);
    tx.prepare('UPDATE managed_prs SET head_sha = ?, content_head = ? WHERE id = ? AND (head_sha = ? OR head_sha = ?)').run(
      commit,
      content,
      pr.id,
      run.head,
      commit,
    );
  });
}

/**
 * Settles a run on the head it judged, because its merge result is not going on the branch.
 *
 * The verdict is what the pull request carries from here: posting it on the head the run judged is
 * the honest answer to a branch Nova may not move, and it is what stops the disclosure from being
 * retried every cycle for a push that will never land. The refusal is logged once, here, so a
 * person looking at a green check can find out that the target's commits are not in it.
 */
function giveUp(deps: MergeStepDeps, pr: ManagedPrRow, run: RunRow, commit: string, cause: string, attempts: number): MergePublish {
  markPublished(deps, pr, run, run.head);
  deps.log?.write({
    level: 'warn',
    event: 'pr.merge_not_published',
    repo: pr.repo_id,
    branch: pr.source,
    sha: commit,
    attempts,
    cause,
  });
  return { kind: 'given-up', commit: run.head, cause };
}

/**
 * Pushes a passing run's merge result to the task branch, and records it as the run's published
 * commit.
 *
 * The caller posts the status on what this step published, so a merge result that could not be
 * pushed is reported rather than hidden: the pull request keeps the head it holds, and the next
 * cycle tries the push again.
 */
export async function publishMergeResult(
  deps: MergeStepDeps,
  pr: ManagedPrRow,
  task: TaskRow,
  run: RunRow,
): Promise<MergePublish> {
  // Only a run that passed has a merge result worth putting on a branch: a verdict that sends the
  // change back leaves the branch exactly as the agent left it.
  if (run.outcome !== 'verified' && run.outcome !== 'review') {
    return { kind: 'skipped', cause: `the run is ${run.outcome ?? 'undecided'}` };
  }
  if (task.state === 'CANCELLED') return { kind: 'skipped', cause: 'the task was cancelled' };
  if (pr.state === 'closed' || pr.state === 'merged') return { kind: 'skipped', cause: `the pull request is ${pr.state}` };
  if (run.published !== null) return { kind: 'settled', commit: run.published, pushed: false };

  const commit = run.merge_result ?? run.head;
  if (pr.source === pr.target) {
    return { kind: 'failed', cause: `the pull request's own branch is its target, so nothing is pushed to it` };
  }
  if (commit === run.head) {
    // The head already holds the target, so it is what the run publishes: there is nothing to push.
    markPublished(deps, pr, run, commit);
    return { kind: 'settled', commit, pushed: false };
  }

  const repo = repoOf(deps.db, pr.repo_id);
  if (repo === undefined) return { kind: 'skipped', cause: 'the repo the pull request belongs to is gone' };

  const refused = refusals(deps.db, repo.id, pr.source, commit);
  if (refused >= MAX_MERGE_PUSH_ATTEMPTS) {
    // A branch nobody may move is not a reason to verify the same change forever: the run keeps
    // the head it judged as what it published, and the refusal stays in the log and in `pushes`.
    return giveUp(deps, pr, run, commit, `the remote refused the push of ${commit} to ${pr.source} ${String(refused)} times`, refused);
  }

  const pushed = await pushFastForward({
    db: deps.db,
    clone: bareClonePath(deps.layout.clones, repo.id),
    localPath: repo.local_path,
    repoId: repo.id,
    branch: pr.source,
    commit,
    expected: run.head,
    now: deps.now?.() ?? new Date(),
    taskId: pr.task_id,
    decisions: { blobs: deps.blobs ?? createBlobStore(deps.layout.blobs) } satisfies DecisionEnv,
    env: deps.env,
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
  });
  if (pushed.kind === 'failed') {
    deps.log?.write({
      level: 'warn',
      event: 'pr.merge_push_failed',
      repo: repo.id,
      branch: pr.source,
      sha: commit,
      refusal: pushed.refusal,
      cause: pushed.cause,
    });
    // Nothing was decided, so nothing counts: a host that is not there, or a git that could not
    // run, is tried again on the next cycle and is not a refusal anything has to give up on.
    if (pushed.refusal === 'transient') return { kind: 'failed', cause: pushed.cause };
    // No retry can change the answer, so waiting for one would leave the pull request pending
    // forever: the run settles on the head it judged, and the refusal says why.
    if (pushed.refusal !== 'remote') return giveUp(deps, pr, run, commit, pushed.cause, 0);
    // The remote answered, and another try may land it: this one is retried, up to the maximum.
    return { kind: 'failed', cause: pushed.cause };
  }

  markPublished(deps, pr, run, commit);
  if (pushed.kind === 'pushed') {
    deps.log?.write({ level: 'info', event: 'pr.merge_pushed', repo: repo.id, branch: pr.source, sha: commit });
  }
  return { kind: 'settled', commit, pushed: pushed.kind === 'pushed' };
}
