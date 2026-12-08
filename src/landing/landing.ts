/**
 * Recognising a landing: what a merged pull request put on its target, and what that leaves true.
 *
 * A managed pull request is seen merged by a conditional read of it, whether Nova's queue made the
 * merge or the owner did it on GitHub, and with the merge commit, the squashed commit or the
 * commit a rebase left (FR-608.1). The commit GitHub names is read here, and its tree is compared
 * with the tree a run judged: the merge result `M` of the newest passing run. Equal is **landed
 * verified**; anything else is **landed with unverified content** — a commit nobody judged, a
 * change that was sent back, no run at all. Either way the comparison is recorded, because it is
 * what a report and the coverage of every requirement are read from.
 *
 * A verdict is only as good as the evidence it compares with, so a run that no longer describes
 * the pull request is not one: a head that moved after the verdict, a spec or a config version
 * approved since, or a verdict that was not a pass leaves nothing to compare, and the landing is
 * unverified rather than verified on evidence nobody stands behind (FR-411.1).
 *
 * A pull request whose `merge_commit_sha` is its own head was not merged at all: the head was
 * pushed onto the target (FR-608.2). The verdict is the same comparison, and the push is also
 * recorded as outside work "landed by direct push", for the owner to decide on, because Nova never
 * pushed it there and no rule of theirs said it should land that way.
 *
 * Recognition writes once. The comparison is a row of `landings` keyed by the pull request, the
 * pull request is recorded as merged, the task completes with the verdict, and the direct push is
 * recorded beside them, all in one transaction; a second read of the same merge — after a restart,
 * or from a cycle that saw it and could not finish — finds the row and writes nothing. A pull
 * request GitHub closed without merging completes nothing: there is no landing to recognise.
 *
 * What the read could not decide is left to the next read, not answered on a guess: a merge commit
 * this clone cannot read leaves the observation unconsumed, so the next cycle reads it again
 * rather than storing an etag that would hide it behind a 304 for good. The commit is read in the
 * service's bare clone, made from the repository's own remote when no run has made it yet: the
 * owner's working copy is not where a read fetches, and the `origin` it holds is not necessarily
 * that remote.
 */
import type { DatabaseSync } from 'node:sqlite';
import { appendEvent } from '../core/events.ts';
import { faultPoint } from '../core/fault.ts';
import { currencyOf, latestDoneRun, runIsPassing } from '../runner/current.ts';
import type { RunRow } from '../runner/queue.ts';
import { findManagedPr, type ManagedPrRow } from '../runner/queue.ts';
import { findTaskById, type TaskRow } from '../tasks/store.ts';
import { COMPLETED, transition } from '../tasks/states.ts';
import {
  outsideRowsNaming,
  recordOutsideWork,
  requirementsTouchedBy,
  retireOutsideWork,
  withoutCommits,
  type OutsideCommit,
  type OutsideRetirement,
} from '../poller/outside.ts';
import { filesOfCommits, landedFilesOf, testPatternGlobs } from '../poller/cycle.ts';
import { approvedConfig } from '../config/approved.ts';
import type { Config } from '../config/model.ts';
import { branchReader, fetchHeads, type BranchReader, type PollGitDeps } from '../poller/git.ts';
import { serviceCloneOf } from '../poller/clone.ts';
import type { LandingSeam, LandingWiring } from '../poller/cycle.ts';
import type { PullObserver } from '../poller/reads.ts';
import type { PullPayload } from '../publish/client.ts';
import type { PublishDeps } from '../publish/publish.ts';
import { withTx } from '../store/db.ts';

/** What a landing came to, as the record and the report name it. */
export type LandingVerdict = 'verified' | 'unverified';

/** What the read of one pull request said about it. */
export interface PullObservation {
  readonly merged: boolean;
  readonly state: string;
  readonly merge_commit_sha: string | null;
  /** The head the pull request held when it was read. */
  readonly head_sha: string;
}

/** What one observation came to. */
export type LandingOutcome =
  /** A landing was recognised, and this is the verdict it came to. */
  | {
      readonly kind: 'landed';
      readonly pr_id: string;
      readonly task: string | null;
      readonly verdict: LandingVerdict;
      readonly merge_commit_sha: string;
      /** Why it is unverified, or empty when the trees were equal. */
      readonly cause: string;
      readonly direct_push: boolean;
    }
  /** GitHub closed the pull request without merging it: nothing landed. */
  | { readonly kind: 'closed'; readonly pr_id: string; readonly task: string | null }
  /** Nothing to recognise: still open, or already recognised by an earlier read. */
  | { readonly kind: 'none' }
  /** The read could not be acted on here, so it must not be consumed. */
  | { readonly kind: 'unreadable'; readonly cause: string };

/** The repo columns a landing reads: where its clone is made from, and how the owner calls it. */
interface LandingRepo {
  readonly id: string;
  readonly local_path: string;
  readonly remote_url: string;
  readonly gh_owner: string;
  readonly gh_name: string;
}

function text(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}

function repoOf(db: DatabaseSync, repoId: string): LandingRepo | undefined {
  const row = db.prepare('SELECT id, local_path, remote_url, gh_owner, gh_name FROM repos WHERE id = ?').get(repoId) as
    | Record<string, unknown>
    | undefined;
  if (row === undefined) return undefined;
  return {
    id: text(row['id']),
    local_path: text(row['local_path']),
    remote_url: text(row['remote_url']),
    gh_owner: text(row['gh_owner']),
    gh_name: text(row['gh_name']),
  };
}

/** How git is called for one landing: the service's environment, and when it must stop. */
function gitDeps(deps: PublishDeps): PollGitDeps {
  return {
    env: deps.env,
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
  };
}

/** The tree a landing is compared with, and why there is none when there is not. */
interface VerifiedTree {
  readonly tree: string | null;
  readonly cause: string;
}

/**
 * The tree the newest run judged, when that run still describes the pull request and judged it
 * before the merge.
 *
 * The merge result a passing run built is the content the target would hold, so its tree is the
 * answer to "did what landed get verified". It is only that run's answer while the run describes
 * what merged: a head the run never judged, a spec or a config version approved since, a verdict
 * that was not a pass, or a run whose target already held the merge leaves nothing to compare
 * with. The last one is the difference between a run that judged the work and a run that judged
 * the work after it was merged: with the head already on the target there is nothing left for a
 * gate to compare, so a gate that would have failed passes on its own absence.
 */
function verifiedTreeOf(
  db: DatabaseSync,
  pr: ManagedPrRow,
  run: RunRow | undefined,
  task: TaskRow | undefined,
  afterMerge: boolean,
): VerifiedTree {
  if (run === undefined) return { tree: null, cause: 'the pull request has no finished run' };
  if (afterMerge) return { tree: null, cause: 'the run judged the target after the merge, not the work' };
  // A run the owner accepted is a pass: the review stands for the gate it closed, and it is a
  // review of this content or the run is still waiting for one (FR-410.2, FR-411.1).
  if (!runIsPassing(db, run, pr)) return { tree: null, cause: `the newest run came to ${run.outcome ?? 'nothing'}` };
  if (run.merge_tree === null) return { tree: null, cause: 'the run recorded no merge result' };
  const currency = currencyOf(db, {
    pr: { id: pr.id, repo_id: pr.repo_id, head_sha: pr.head_sha },
    run,
    cited: task?.req_ids ?? [],
    // The target is the branch the landing moved, so its tip now is the landing itself; what the
    // run was judged against is its own `target_tip`, which the comparison already holds.
    target_tip: null,
  });
  if (!currency.current) return { tree: null, cause: `the evidence is stale: ${currency.cause}` };
  return { tree: run.merge_tree, cause: '' };
}

/** The pull request as the owner writes it, `owner/name#number`. */
function subjectOf(repo: LandingRepo | undefined, pr: ManagedPrRow): string {
  const name = repo === undefined ? pr.repo_id : `${repo.gh_owner}/${repo.gh_name}`;
  return `${name}#${pr.number === null ? '' : String(pr.number)}`;
}

/**
 * True when a run judged the work after it was merged, so its verdict is about nothing.
 *
 * A run whose target tip already holds the landing — the merge commit itself, a commit made on
 * top of it, or a target the head's own commits are in — judged the work against a target that
 * already had it. Nothing is left in such a run for a gate to compare, and the merge result it
 * built is the merge's own content rather than a judgement of the change.
 *
 * An ancestry read that did not answer says nothing either way, and an unknown answer is not the
 * pass that decides a landing: only a read that answers that the run judged before the merge lets
 * it decide.
 */
export async function judgedAfterMerge(
  reader: Pick<BranchReader, 'ancestor'>,
  run: RunRow | undefined,
  mergeCommit: string,
): Promise<boolean> {
  const tip = run?.target_tip ?? null;
  if (tip === null) return false;
  if (tip === mergeCommit) return true;
  // `true` is the merge already in what the run judged; `null` is git not saying, which is the
  // same answer for this question: the run has not been shown to have judged before the merge.
  if ((await reader.ancestor(mergeCommit, tip)) !== false) return true;
  const head = run?.head ?? null;
  if (head === null) return false;
  return (await reader.ancestor(head, tip)) !== false;
}

/** The commit a direct push started from: the tip the run judged, or the head's own parent. */
async function pushedFrom(reader: BranchReader, head: string, run: RunRow | undefined): Promise<string | null> {
  const tip = run?.target_tip ?? null;
  if (tip !== null && (await reader.ancestor(tip, head)) === true) return tip;
  const parents = await reader.parentsOf(head);
  return parents === null || parents.length === 0 ? null : (parents[0] ?? null);
}

/** What a head pushed onto its target carried, as the outside-work row records it. */
interface DirectPush {
  readonly from_sha: string;
  readonly commits: readonly OutsideCommit[];
  readonly files: readonly string[];
  readonly touched: readonly string[];
}

/** The approved config, when one binds and its bytes can be read. */
function configOf(deps: PublishDeps, repoId: string): Config | undefined {
  try {
    return approvedConfig(deps.db, deps.blobs === undefined ? {} : { blobs: deps.blobs }, repoId)?.config;
  } catch {
    // A config version that cannot be read says nothing about which files are test patterns: the
    // change is still recorded, and a later landing is what makes it readable again.
    return undefined;
  }
}

/**
 * Reads the range a direct push put on the target (FR-608.2).
 *
 * The change reported is the one the push carried: its commits with their authors, and the files
 * they touch, exactly as the branch watch reports a push nobody in Nova made (FR-609.2). Nothing
 * here decides whether it was verified: that is the tree comparison.
 */
async function directPushOf(
  deps: PublishDeps,
  repoId: string,
  reader: BranchReader,
  head: string,
  run: RunRow | undefined,
): Promise<DirectPush | null> {
  const from = await pushedFrom(reader, head, run);
  if (from === null) return null;
  const files = (await reader.filesBetween(from, head)) ?? [];
  return {
    from_sha: from,
    commits: (await reader.commitsBetween(from, head)) ?? [],
    files,
    touched: requirementsTouchedBy(deps.db, repoId, files, {
      landedFiles: await landedFilesOf(deps.db, repoId, reader),
      testPatterns: testPatternGlobs(configOf(deps, repoId)),
      checkFiles: [],
    }),
  };
}

/**
 * What recognising one landing leaves of the outside rows it is part of.
 *
 * A target the watch walked before this read could know what moved there records the landing's
 * commit as somebody else's push, alone or beside commits that really are somebody else's. Only
 * the landing's own commits are retired, which for a rebase is the whole chain: the rest stays, with the files and requirements of what is
 * left, and a rewrite row stays even when nothing is left to report (FR-609.1, FR-609.2).
 */
async function retirementsOf(
  deps: PublishDeps,
  reader: BranchReader,
  pr: ManagedPrRow,
  mergeCommit: string,
): Promise<OutsideRetirement[]> {
  const copies = pr.head_sha === null ? [] : await reader.rebaseCopies(mergeCommit, pr.head_sha);
  const own = new Set([mergeCommit, ...copies]);
  const named = [...own].flatMap((sha) => outsideRowsNaming(deps.db, pr.repo_id, pr.target, sha));
  const rows = new Map(named.map((row) => [row.id, row])).values();
  const retirements: OutsideRetirement[] = [];
  for (const row of rows) {
    const plan = withoutCommits(row, own);
    if (plan.remove) {
      retirements.push({
        id: row.id,
        kind: row.kind,
        from_sha: row.from_sha,
        to_sha: row.to_sha,
        commits: [],
        files: [],
        touched: [],
        remove: true,
      });
      continue;
    }
    // The row keeps reporting the commits that are not the landing's, so what it says it changed
    // is theirs and not the landing's.
    const files = await filesOfCommits(reader, plan.commits.map((commit) => commit.sha));
    const touched = requirementsTouchedBy(deps.db, pr.repo_id, files, {
      landedFiles: await landedFilesOf(deps.db, pr.repo_id, reader),
      testPatterns: testPatternGlobs(configOf(deps, pr.repo_id)),
      checkFiles: [],
    });
    const newest = plan.commits[0]?.sha ?? row.to_sha;
    retirements.push({
      id: row.id,
      kind: row.kind,
      from_sha: row.from_sha,
      to_sha: own.has(row.to_sha) ? newest : row.to_sha,
      commits: plan.commits,
      files,
      touched,
      remove: false,
    });
  }
  return retirements;
}

/** What recognising one pull request came to, before anything is written. */
interface LandingPlan {
  readonly repo: LandingRepo;
  readonly pr: ManagedPrRow;
  readonly task: TaskRow | undefined;
  readonly merge_commit_sha: string;
  readonly landed_tree: string;
  readonly verified: VerifiedTree;
  readonly verdict: LandingVerdict;
  readonly direct_push: DirectPush | null;
  /** What is left of the outside rows the landing's own commit was recorded in. */
  readonly retirements: readonly OutsideRetirement[];
}

/** Writes the landing, the merged row, the completed task and the direct push, once. */
function writeLanding(deps: PublishDeps, plan: LandingPlan, now: Date): LandingOutcome {
  const { pr, task, verdict } = plan;
  // The merge is read from GitHub and the trees are compared; nothing is written yet: a stop
  // here is row 10 of the recovery table, and the read that recognises the landing again is the
  // one that completes the task, once.
  faultPoint('K10');
  const subject = subjectOf(plan.repo, pr);
  const written = withTx(deps.db, (tx) => {
    const row = tx
      .prepare(
        `INSERT INTO landings (pr_id, merge_commit_sha, landed_tree, verified_tree, verdict, created_at)
         VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (pr_id) DO NOTHING`,
      )
      .run(pr.id, plan.merge_commit_sha, plan.landed_tree, plan.verified.tree, verdict, now.toISOString());
    // A landing another read already recognised is not written twice: no second event, no second
    // transition, and nothing a restart could turn into a duplicate.
    if (Number(row.changes) !== 1) return false;

    tx.prepare("UPDATE managed_prs SET state = 'merged' WHERE id = ? AND state != 'merged'").run(pr.id);
    // A cycle that walked the target before this read could know what moved there recorded the
    // landing's commit as somebody else's push: this is the read that says it was a landing, and
    // the rows keep what they reported that the landing is not.
    retireOutsideWork(tx, plan.retirements, now);
    appendEvent(tx, {
      actor: 'service',
      route: 'service',
      type: 'landing.recognised',
      subject,
      data: {
        repo: pr.repo_id,
        target: pr.target,
        merge_commit_sha: plan.merge_commit_sha,
        landed_tree: plan.landed_tree,
        verified_tree: plan.verified.tree,
        verdict,
        direct_push: plan.direct_push !== null,
        ...(verdict === 'verified' ? {} : { cause: plan.verified.cause }),
      },
      now,
    });

    // A head pushed onto the target is somebody else's work to the owner, whatever its verdict:
    // Nova never pushed it there, and no rule of theirs made landing it a merge.
    if (plan.direct_push !== null) {
      recordOutsideWork(
        tx,
        {
          repo_id: pr.repo_id,
          branch: pr.target,
          from_sha: plan.direct_push.from_sha,
          to_sha: plan.merge_commit_sha,
          commits: plan.direct_push.commits,
          files: plan.direct_push.files,
          touched: plan.direct_push.touched,
          kind: 'direct_push',
        },
        now,
      );
    }

    // The task completes on the verdict, and only here: a landing is what makes it history.
    if (task !== undefined && task.state !== COMPLETED) {
      try {
        transition(tx, {
          key: task.key,
          to: COMPLETED,
          by: 'service',
          actor: 'service',
          route: 'service',
          now,
          data: { landing: verdict, merge_commit_sha: plan.merge_commit_sha, target: pr.target },
          apply: (inner, current) => {
            inner.prepare('UPDATE tasks SET landing = ? WHERE id = ?').run(verdict, current.id);
          },
        });
      } catch (error) {
        // A task the state table does not let complete (it was cancelled while the merge was in
        // flight, say) keeps what the transition left it; the landing itself stands.
        deps.log?.write({
          level: 'warn',
          event: 'landing.not_completed',
          task: task.key,
          sha: plan.merge_commit_sha,
          cause: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return true;
  });

  if (!written) return { kind: 'none' };
  return {
    kind: 'landed',
    pr_id: pr.id,
    task: task?.key ?? null,
    verdict,
    merge_commit_sha: plan.merge_commit_sha,
    cause: plan.verified.cause,
    direct_push: plan.direct_push !== null,
  };
}

/**
 * Recognises what one merged pull request put on its target, and completes its task.
 *
 * The tree comparison is the whole verdict: the commit GitHub names is read here, and it is
 * compared with the tree the newest passing run built. A run that no longer describes the pull
 * request compares with nothing, so the landing is unverified rather than verified on evidence
 * that has moved.
 */
export async function recogniseLanding(
  deps: PublishDeps,
  pullId: string,
  observed: PullObservation,
): Promise<LandingOutcome> {
  const pr = findManagedPr(deps.db, pullId);
  if (pr === undefined) return { kind: 'none' };
  if (pr.state === 'merged') return { kind: 'none' };
  const task = pr.task_id === null ? undefined : findTaskById(deps.db, pr.task_id);

  if (!observed.merged) {
    if (observed.state !== 'closed') return { kind: 'none' };
    return closePull(deps, pr.id, task?.key ?? null);
  }

  const mergeCommit = observed.merge_commit_sha;
  if (mergeCommit === null) {
    return { kind: 'unreadable', cause: 'GitHub reports the pull request merged with no merge commit' };
  }
  const repo = repoOf(deps.db, pr.repo_id);
  if (repo === undefined) return { kind: 'unreadable', cause: 'the repo the pull request belongs to is gone' };

  const made = await serviceCloneOf(deps, repo);
  // Nothing is read in the owner's working copy instead: a merge nobody could read is not a
  // landing, so the observation is left unconsumed and the next cycle reads it again.
  if (!made.ok) return { kind: 'unreadable', cause: made.cause };
  const git = made.repo;
  const reader = branchReader(git, gitDeps(deps));
  let landedTree = await reader.treeOf(mergeCommit);
  if (landedTree === null) {
    // A merge commit is often newer than the last fetch, and this step may run before the branch
    // watch in the same cycle: one fetch here, then the same read again.
    const fetched = await fetchHeads(git, gitDeps(deps));
    if (fetched.ok) landedTree = await reader.treeOf(mergeCommit);
  }
  // A commit this clone still cannot read is not a tree difference: it is a read that did not
  // happen, so the observation is left unconsumed rather than recorded as unverified.
  if (landedTree === null) {
    return { kind: 'unreadable', cause: `the commit ${mergeCommit} of the merge could not be read here` };
  }

  const run = latestDoneRun(deps.db, pr.id);
  const verified = verifiedTreeOf(deps.db, pr, run, task, await judgedAfterMerge(reader, run, mergeCommit));
  const direct =
    observed.head_sha === mergeCommit ? await directPushOf(deps, pr.repo_id, reader, mergeCommit, run) : null;
  const retirements = await retirementsOf(deps, reader, pr, mergeCommit);
  return writeLanding(
    deps,
    {
      repo,
      pr,
      task,
      merge_commit_sha: mergeCommit,
      landed_tree: landedTree,
      verified,
      verdict: verified.tree !== null && verified.tree === landedTree ? 'verified' : 'unverified',
      direct_push: direct,
      retirements,
    },
    deps.now?.() ?? new Date(),
  );
}

/**
 * Records a pull request GitHub closed without merging it.
 *
 * Nothing landed, so nothing completes: the row records what GitHub holds, so no merge is made for
 * it and no cycle reads it again, and the task stays where its own verdict left it (FR-411.1).
 */
export function closePull(deps: PublishDeps, pullId: string, task: string | null): LandingOutcome {
  const now = deps.now?.() ?? new Date();
  const written = withTx(deps.db, (tx) => {
    const row = tx
      .prepare("UPDATE managed_prs SET state = 'closed' WHERE id = ? AND state != 'closed' AND state != 'merged'")
      .run(pullId);
    if (Number(row.changes) !== 1) return false;
    const pr = findManagedPr(tx, pullId);
    if (pr !== undefined) {
      appendEvent(tx, {
        actor: 'service',
        route: 'service',
        type: 'pull.closed',
        subject: subjectOf(repoOf(tx, pr.repo_id), pr),
        data: { repo: pr.repo_id, target: pr.target, merged: false },
        now,
      });
    }
    return true;
  });
  return written ? { kind: 'closed', pr_id: pullId, task } : { kind: 'none' };
}

/** The seam the branch watch asks: is this commit the landing of a managed pull request? */
export function landingSeam(db: DatabaseSync): LandingSeam {
  return {
    isLanding(repoId, branch, sha) {
      const row = db
        .prepare(
          `SELECT 1 AS found FROM landings l JOIN managed_prs p ON p.id = l.pr_id
            WHERE p.repo_id = ? AND p.target = ? AND l.merge_commit_sha = ? LIMIT 1`,
        )
        .get(repoId, branch, sha) as Record<string, unknown> | undefined;
      return row !== undefined;
    },
    headOf(repoId, branch, sha) {
      const row = db
        .prepare(
          `SELECT p.head_sha AS head FROM landings l JOIN managed_prs p ON p.id = l.pr_id
            WHERE p.repo_id = ? AND p.target = ? AND l.merge_commit_sha = ? LIMIT 1`,
        )
        .get(repoId, branch, sha) as Record<string, unknown> | undefined;
      return typeof row?.['head'] === 'string' ? row['head'] : null;
    },
  };
}

/** What the poll cycle consumes a read of a pull request with: the recognition above. */
export function landingObserver(deps: PublishDeps): PullObserver {
  return {
    observe: async (pullId: string, body: PullPayload): Promise<'consumed' | 'retry'> => {
      let outcome: LandingOutcome;
      try {
        outcome = await recogniseLanding(deps, pullId, {
          merged: body.merged,
          state: body.state,
          merge_commit_sha: body.merge_commit_sha,
          head_sha: body.head.sha,
        });
      } catch (error) {
        // Nothing was consumed and nothing was written: the next read of the pull request makes
        // the same comparison again rather than hiding it behind a 304.
        deps.log?.write({
          level: 'warn',
          event: 'landing.failed',
          pr: pullId,
          cause: error instanceof Error ? error.message : String(error),
        });
        return 'retry';
      }
      if (outcome.kind === 'unreadable') {
        deps.log?.write({ level: 'warn', event: 'landing.unreadable', pr: pullId, cause: outcome.cause });
        return 'retry';
      }
      if (outcome.kind === 'closed') {
        deps.log?.write({
          level: 'info',
          event: 'pull.closed',
          task: outcome.task ?? '',
          cause: 'GitHub closed the pull request without merging it',
        });
      }
      if (outcome.kind === 'landed') {
        deps.log?.write({
          level: outcome.verdict === 'verified' ? 'info' : 'warn',
          event: 'landing.recognised',
          task: outcome.task ?? '',
          sha: outcome.merge_commit_sha,
          cause:
            outcome.verdict === 'verified'
              ? 'landed verified'
              : `landed with unverified content: ${outcome.cause}`,
        });
      }
      return 'consumed';
    },
  };
}

/** The landing work the poll cycle runs, as the service hands it over. */
export function landingWiringOf(deps: PublishDeps): LandingWiring {
  return { seam: landingSeam(deps.db), observe: landingObserver(deps) };
}
