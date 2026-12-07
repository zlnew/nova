/**
 * The merges Nova makes, one at a time per target.
 *
 * A managed pull request whose verdict is `verified` and whose approved rule names Nova joins a
 * queue for its target, in the order the pull requests were opened. One entry is worked per
 * target each cycle, so a target never takes two merges at once and never takes one whose
 * evidence no longer describes it: the target tip, the head, the specs and the config are read
 * again before the call, and anything that moved leaves the entry waiting for the run that
 * judges the change as it stands now (FR-606.1, FR-606.2).
 *
 * The merge itself names the head the run published, so GitHub refuses a head that moved under
 * the call rather than merging something nobody verified (FR-606.3). What GitHub answers is
 * recorded: a refusal is kept with its message and listed for the owner, a merge keeps the commit
 * it made and waits for the landing to be recognised, which is a separate step.
 *
 * The call is written as intent then act then outcome — `attempt = calling` is committed before
 * GitHub is asked — so a service that dies with a call in flight looks at the pull request
 * instead of asking again. A restart therefore never merges the same change twice.
 *
 * Nothing here decides a verdict and nothing here reaches a target that is paused: a paused
 * target keeps being verified and is not merged into (FR-611.1).
 */
import type { DatabaseSync } from 'node:sqlite';
import { approvedConfig } from '../config/approved.ts';
import type { MergeMethod, Merger } from '../config/model.ts';
import { matchRule } from '../config/rules.ts';
import { appendEvent } from '../core/events.ts';
import type { DecisionEnv } from '../decisions/kinds.ts';
import { githubPaused } from '../github/access.ts';
import { firstLine } from '../process/command.ts';
import { createGitHubApi, type GitHubApi } from '../publish/client.ts';
import { systemClock } from '../publish/limiter.ts';
import { RETRY_DEADLINE_MS, type PublishDeps } from '../publish/publish.ts';
import { remoteBranchTip } from '../publish/push.ts';
import { refreshRepoTargets, type TargetRepo, type TargetRun } from '../registry/targets.ts';
import type { RepoRow } from '../registry/types.ts';
import { currencyOf, latestDoneRun } from '../runner/current.ts';
import { bareClonePath } from '../runner/paths.ts';
import { findManagedPr, type ManagedPrRow } from '../runner/queue.ts';
import { createBlobStore, type BlobStore } from '../store/blobs.ts';
import { withTx } from '../store/db.ts';
import { ulid } from '../store/id.ts';
import { findTaskById, type TaskRow } from '../tasks/store.ts';
import { WAIVABLE_GATES, waivedGates } from '../waivers/live.ts';

/** The rule that governs one pull request now, as the merge needs it. */
export interface MergeRule {
  readonly merger: Merger;
  /** Null only for a rule that names the owner, which no merge reads. */
  readonly method: MergeMethod | null;
}

/** What one queue entry came to in one cycle. */
export interface MergeEntry {
  readonly number: number | null;
  readonly target: string;
  /**
   * `queued` the merge joined the queue, `merged` GitHub made the commit, `refused` GitHub said
   * no, `waiting` the entry is still first in line and could not go yet, `paused` the target is
   * paused, `reconciled` a call left behind by a restart was settled by reading the pull request,
   * `dropped` the entry left the queue because nothing about it can be merged any more, `failed`
   * handling it threw and the target it belongs to was left for the cycle that follows.
   */
  readonly kind: 'queued' | 'merged' | 'refused' | 'waiting' | 'paused' | 'reconciled' | 'dropped' | 'failed';
  readonly cause: string;
  /** The commit GitHub made, for a merge it accepted. */
  readonly sha: string | null;
}

/** The repo columns a merge reads: where its clone is, and how to reach its API. */
interface MergeRepo extends TargetRepo {
  readonly id: string;
  readonly local_path: string;
  readonly gh_owner: string;
  readonly gh_name: string;
  readonly account: string;
  readonly access: RepoRow['access'];
  readonly access_cause: string | null;
}

function text(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}

function repoOf(db: DatabaseSync, repoId: string): MergeRepo | undefined {
  const row = db
    .prepare(
      `SELECT id, local_path, gh_owner, gh_name, account, rights_json, access, access_cause
         FROM repos WHERE id = ?`,
    )
    .get(repoId) as Record<string, unknown> | undefined;
  if (row === undefined) return undefined;
  return {
    id: text(row['id']),
    local_path: text(row['local_path']),
    gh_owner: text(row['gh_owner']),
    gh_name: text(row['gh_name']),
    account: text(row['account']),
    rights_json: text(row['rights_json']),
    access: text(row['access']) as RepoRow['access'],
    access_cause: row['access_cause'] === null || row['access_cause'] === undefined ? null : String(row['access_cause']),
  };
}

/** The blob store a rule is read out of, when the caller did not hand one over. */
function storeOf(deps: PublishDeps): BlobStore {
  return deps.blobs ?? createBlobStore(deps.layout.blobs);
}

/**
 * The rule that governs a pull request now, or undefined when no approved rule binds the repo.
 *
 * The rule is matched against the branches rather than read by the index the pull request was
 * opened with: an approved config binds every pull request of its repo from the moment it is
 * approved, so a rule that now names the owner takes the merge out of Nova's hands.
 */
export function mergeRuleOf(
  db: DatabaseSync,
  env: DecisionEnv,
  pull: { readonly repo_id: string; readonly source: string; readonly target: string },
): MergeRule | undefined {
  let rule: ReturnType<typeof matchRule>;
  try {
    const approved = approvedConfig(db, env, pull.repo_id);
    if (approved === undefined) return undefined;
    rule = matchRule(approved.config, pull.source, pull.target);
  } catch {
    // A config nothing can read binds nothing, and nothing is merged on a guess.
    return undefined;
  }
  return { merger: rule.merger, method: rule.method };
}

/** The api one merge step uses, or the reason the repository's GitHub actions are paused. */
function apiFor(deps: PublishDeps, repo: MergeRepo): { readonly api: GitHubApi } | { readonly paused: string } {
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

/** True while the owner has paused merges into one target. */
export function pausedTarget(db: DatabaseSync, repoId: string, target: string): boolean {
  const row = db.prepare('SELECT paused FROM targets WHERE repo_id = ? AND branch = ?').get(repoId, target) as
    | Record<string, unknown>
    | undefined;
  return row !== undefined && Number(row['paused']) === 1;
}

/** The target's tip as the remote holds it now, or null when it could not be read. */
async function tipOf(deps: PublishDeps, repo: MergeRepo, branch: string): Promise<string | null> {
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

/** The gates a run wrote as failing and no live waiver covers, as the merge reads them. */
function unwaivedFailures(
  db: DatabaseSync,
  scope: { readonly task_id: string; readonly pr_id: string },
  runId: string,
  now: Date,
): string[] {
  const waived = waivedGates(db, scope, now);
  const rows = db.prepare("SELECT DISTINCT gate FROM evidence WHERE run_id = ? AND result != 'PASS'").all(runId) as Array<
    Record<string, unknown>
  >;
  return rows
    .map((row) => text(row['gate']))
    .filter((gate) => !(WAIVABLE_GATES.includes(gate) && waived.has(gate)));
}

/** Records why one entry is still waiting; the queue keeps the newest reason and one event. */
function holdEntry(deps: PublishDeps, id: string, row: EntryRow, cause: string, now: Date): MergeEntry {
  const kept = row.reason ?? '';
  if (kept !== cause) {
    withTx(deps.db, (tx) => {
      tx.prepare('UPDATE merge_queue SET reason = ? WHERE id = ?').run(cause, id);
      appendEvent(tx, {
        actor: 'service',
        route: 'service',
        type: 'merge.waiting',
        subject: row.subject,
        data: { target: row.target, cause },
        now,
      });
    });
  }
  return { number: row.number, target: row.target, kind: 'waiting', cause, sha: null };
}

/** Takes one entry out of the queue: nothing about it can be merged, now or later. */
function dropEntry(deps: PublishDeps, id: string, row: EntryRow, cause: string, now: Date): MergeEntry {
  withTx(deps.db, (tx) => {
    tx.prepare('DELETE FROM merge_queue WHERE id = ?').run(id);
    appendEvent(tx, {
      actor: 'service',
      route: 'service',
      type: 'merge.dropped',
      subject: row.subject,
      data: { target: row.target, cause },
      now,
    });
  });
  return { number: row.number, target: row.target, kind: 'dropped', cause, sha: null };
}

/** One queued merge as the steps read it. */
interface EntryRow {
  readonly id: string;
  readonly repo_id: string;
  readonly target: string;
  readonly pr_id: string;
  readonly number: number | null;
  readonly subject: string;
  readonly reason: string | null;
}

function entryOf(row: Record<string, unknown>): EntryRow {
  return {
    id: text(row['id']),
    repo_id: text(row['repo_id']),
    target: text(row['target']),
    pr_id: text(row['pr_id']),
    number: row['number'] === null || row['number'] === undefined ? null : Number(row['number']),
    subject: text(row['subject']),
    reason: row['reason'] === null || row['reason'] === undefined ? null : String(row['reason']),
  };
}

const ENTRY_COLUMNS = `q.id AS id, q.repo_id AS repo_id, q.target AS target, q.pr_id AS pr_id,
       q.reason AS reason, p.number AS number,
       (r.gh_owner || '/' || r.gh_name || '#' || CAST(p.number AS TEXT)) AS subject`;

/**
 * Adds the verified pull requests whose rule names Nova to their target's queue.
 *
 * A pull request that already has a row is not added twice, whatever became of that row: a
 * refusal the owner has to read stays the one record of that pull request's attempt.
 */
function enqueueVerifiedMerges(deps: PublishDeps, now: Date): MergeEntry[] {
  const rows = deps.db
    .prepare(
      `SELECT p.id AS id, p.repo_id AS repo_id, p.number AS number, p.source AS source, p.target AS target,
              p.task_id AS task_id, r.gh_owner AS gh_owner, r.gh_name AS gh_name,
              (r.gh_owner || '/' || r.gh_name || '#' || CAST(p.number AS TEXT)) AS subject
         FROM managed_prs p
         JOIN tasks t ON t.id = p.task_id
         JOIN repos r ON r.id = p.repo_id
        WHERE p.state = 'verified' AND t.state = 'VERIFIED' AND p.number IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM merge_queue q WHERE q.pr_id = p.id)
        ORDER BY p.created_at, p.rowid`,
    )
    .all() as Array<Record<string, unknown>>;

  const queued: MergeEntry[] = [];
  for (const row of rows) {
    const rule = mergeRuleOf(deps.db, { blobs: storeOf(deps) }, {
      repo_id: text(row['repo_id']),
      source: text(row['source']),
      target: text(row['target']),
    });
    // Only an approved rule that names Nova, and names the method it merges with, queues a merge.
    if (rule === undefined || rule.merger !== 'nova' || rule.method === null) continue;

    const prId = text(row['id']);
    const target = text(row['target']);
    const subject = text(row['subject']);
    const added = withTx(deps.db, (tx) => {
      const exists = tx.prepare('SELECT 1 AS found FROM merge_queue WHERE pr_id = ?').get(prId);
      if (exists !== undefined) return false;
      tx.prepare(
        `INSERT INTO merge_queue (id, repo_id, target, pr_id, state, attempt, result_sha, reason, created_at)
         VALUES (?, ?, ?, ?, 'waiting', 'none', NULL, NULL, ?)`,
      ).run(ulid(now.getTime()), text(row['repo_id']), target, prId, now.toISOString());
      appendEvent(tx, {
        actor: 'service',
        route: 'service',
        type: 'merge.queued',
        subject,
        data: { repo: text(row['repo_id']), target, method: rule.method, merger: rule.merger },
        now,
      });
      return true;
    });
    if (added) {
      queued.push({
        number: row['number'] === null || row['number'] === undefined ? null : Number(row['number']),
        target,
        kind: 'queued',
        cause: 'the verdict is verified and the rule names Nova',
        sha: null,
      });
    }
  }
  return queued;
}

/** Every target that has an entry waiting, once each, in the order the entries were queued. */
function targetsWaiting(db: DatabaseSync): Array<{ repo_id: string; target: string }> {
  const rows = db
    .prepare(
      `SELECT repo_id, target FROM merge_queue WHERE state = 'waiting' AND attempt = 'none'
        GROUP BY repo_id, target ORDER BY MIN(created_at), MIN(rowid)`,
    )
    .all() as Array<Record<string, unknown>>;
  return rows.map((row) => ({ repo_id: text(row['repo_id']), target: text(row['target']) }));
}

/** True while this target already has a merge in flight. */
function inFlight(db: DatabaseSync, repoId: string, target: string): boolean {
  return (
    db
      .prepare("SELECT 1 AS found FROM merge_queue WHERE repo_id = ? AND target = ? AND (state = 'merging' OR attempt = 'calling')")
      .get(repoId, target) !== undefined
  );
}

/**
 * Settles a merge call a stop or a crash left behind, by reading what GitHub holds.
 *
 * The intent was committed before the call, so the only question is whether GitHub made the
 * commit: a merged pull request finishes the entry with the commit it made, and an open one puts
 * the entry back in line. Nothing is asked twice, which is what keeps a restart from merging the
 * same change again.
 */
async function reconcileMerges(deps: PublishDeps, now: Date): Promise<MergeEntry[]> {
  const rows = deps.db
    .prepare(
      `SELECT ${ENTRY_COLUMNS}
         FROM merge_queue q JOIN managed_prs p ON p.id = q.pr_id JOIN repos r ON r.id = q.repo_id
        WHERE q.attempt = 'calling' ORDER BY q.created_at, q.rowid`,
    )
    .all() as Array<Record<string, unknown>>;

  const entries: MergeEntry[] = [];
  for (const raw of rows) {
    if (deps.signal?.aborted === true) break;
    const row = entryOf(raw);
    if (row.number === null) {
      entries.push(dropEntry(deps, row.id, row, 'the pull request has no number', now));
      continue;
    }
    const repo = repoOf(deps.db, row.repo_id);
    if (repo === undefined) continue;
    const ready = apiFor(deps, repo);
    if ('paused' in ready) {
      entries.push({ number: row.number, target: row.target, kind: 'paused', cause: ready.paused, sha: null });
      continue;
    }

    const read = await ready.api.getPull(row.number);
    if (!read.ok) {
      if (read.kind !== 'not-found') {
        entries.push({ number: row.number, target: row.target, kind: 'waiting', cause: read.cause, sha: null });
        continue;
      }
      // A pull request GitHub no longer has tells nothing about the call: it is dropped rather
      // than retried, since nothing about it can be merged.
      entries.push(dropEntry(deps, row.id, row, read.cause, now));
      continue;
    }
    if (read.notModified) continue;

    const merged = read.body.merged;
    const sha = read.body.merge_commit_sha;
    withTx(deps.db, (tx) => {
      if (merged) {
        tx.prepare("UPDATE merge_queue SET state = 'done', attempt = 'done', result_sha = ?, reason = NULL WHERE id = ?").run(
          sha,
          row.id,
        );
      } else {
        tx.prepare("UPDATE merge_queue SET state = 'waiting', attempt = 'none', reason = ? WHERE id = ?").run(
          'the merge call was interrupted and GitHub holds no merge',
          row.id,
        );
      }
      appendEvent(tx, {
        actor: 'service',
        route: 'service',
        type: merged ? 'merge.reconciled' : 'merge.retried',
        subject: row.subject,
        data: { target: row.target, merged, sha },
        now,
      });
    });
    entries.push({
      number: row.number,
      target: row.target,
      kind: 'reconciled',
      cause: merged ? 'the merge call landed' : 'the merge call did not land; the entry waits again',
      sha,
    });
  }
  return entries;
}

/**
 * Puts an entry back in line after a call that settled nothing: it is waiting again, with what
 * happened kept as its reason.
 */
function releaseEntry(deps: PublishDeps, row: EntryRow, cause: string, now: Date): MergeEntry {
  withTx(deps.db, (tx) => {
    tx.prepare("UPDATE merge_queue SET state = 'waiting', attempt = 'none', reason = ? WHERE id = ?").run(cause, row.id);
    appendEvent(tx, {
      actor: 'service',
      route: 'service',
      type: 'merge.waiting',
      subject: row.subject,
      data: { target: row.target, cause },
      now,
    });
  });
  return { number: row.number, target: row.target, kind: 'waiting', cause, sha: null };
}

/** Cuts the merge call: the outcome of a call GitHub refused, recorded once. */
function refusedEntry(deps: PublishDeps, row: EntryRow, cause: string, now: Date): MergeEntry {
  withTx(deps.db, (tx) => {
    tx.prepare("UPDATE merge_queue SET state = 'failed', attempt = 'done', reason = ? WHERE id = ?").run(cause, row.id);
    appendEvent(tx, {
      actor: 'service',
      route: 'service',
      type: 'merge.refused',
      subject: row.subject,
      data: { target: row.target, cause },
      now,
    });
  });
  return { number: row.number, target: row.target, kind: 'refused', cause, sha: null };
}

/** Records the commit GitHub made, and leaves the entry waiting for the landing to be seen. */
function mergedEntry(deps: PublishDeps, row: EntryRow, sha: string, method: MergeMethod, now: Date): MergeEntry {
  withTx(deps.db, (tx) => {
    tx.prepare("UPDATE merge_queue SET state = 'done', attempt = 'done', result_sha = ?, reason = NULL WHERE id = ?").run(sha, row.id);
    appendEvent(tx, {
      actor: 'service',
      route: 'service',
      type: 'merge.merged',
      subject: row.subject,
      data: { target: row.target, sha, method },
      now,
    });
  });
  return { number: row.number, target: row.target, kind: 'merged', cause: '', sha };
}

/**
 * Works the first entry of one target: reads everything the merge must still hold, and merges
 * once GitHub has been asked with the head the run published.
 */
async function attemptMerge(deps: PublishDeps, target: { repo_id: string; target: string }, now: Date): Promise<MergeEntry | null> {
  if (inFlight(deps.db, target.repo_id, target.target)) return null;

  const raw = deps.db
    .prepare(
      `SELECT ${ENTRY_COLUMNS}
         FROM merge_queue q JOIN managed_prs p ON p.id = q.pr_id JOIN repos r ON r.id = q.repo_id
        WHERE q.repo_id = ? AND q.target = ? AND q.state = 'waiting' AND q.attempt = 'none'
        ORDER BY q.created_at, q.rowid LIMIT 1`,
    )
    .get(target.repo_id, target.target) as Record<string, unknown> | undefined;
  if (raw === undefined) return null;
  const row = entryOf(raw);
  if (row.number === null) return dropEntry(deps, row.id, row, 'the pull request has no number', now);

  const repo = repoOf(deps.db, row.repo_id);
  if (repo === undefined) return dropEntry(deps, row.id, row, 'the repo the pull request belongs to is gone', now);

  // The owner's pause is the first thing asked: a paused target keeps being verified, and no
  // entry of it is merged while the pause holds (FR-611.1).
  if (pausedTarget(deps.db, row.repo_id, row.target)) {
    return holdEntry(deps, row.id, row, 'the owner paused merges into this target', now);
  }

  const pr = findManagedPr(deps.db, row.pr_id);
  if (pr === undefined) return dropEntry(deps, row.id, row, 'the pull request is not there any more', now);
  if (pr.state === 'closed' || pr.state === 'merged') {
    return dropEntry(deps, row.id, row, `the pull request is ${pr.state}`, now);
  }
  const task = pr.task_id === null ? undefined : findTaskById(deps.db, pr.task_id);
  if (task === undefined) return dropEntry(deps, row.id, row, 'the task the pull request belongs to is gone', now);
  if (!mergeable(task, pr)) {
    if (task.state === 'CANCELLED' || task.state === 'COMPLETED') {
      return dropEntry(deps, row.id, row, `the task is ${task.state}`, now);
    }
    return holdEntry(deps, row.id, row, `the task is ${task.state} and the pull request is ${pr.state}`, now);
  }

  const rule = mergeRuleOf(deps.db, { blobs: storeOf(deps) }, pr);
  if (rule === undefined) return holdEntry(deps, row.id, row, 'no approved rule binds this repository', now);
  if (rule.merger !== 'nova') return dropEntry(deps, row.id, row, `the approved rule names the ${rule.merger} as the merger`, now);
  if (rule.method === null) return dropEntry(deps, row.id, row, 'the approved rule names no merge method', now);

  const run = latestDoneRun(deps.db, pr.id);
  if (run === undefined) return holdEntry(deps, row.id, row, 'the pull request has no finished run', now);
  if (run.outcome !== 'verified') return holdEntry(deps, row.id, row, `the newest run came to ${run.outcome ?? 'nothing'}`, now);

  // A verdict a live waiver held up stops holding the moment that waiver expires or is revoked:
  // the gate fails again, and a merge is not made on it (FR-409.3).
  const failed = unwaivedFailures(deps.db, { task_id: task.id, pr_id: pr.id }, run.id, now);
  if (failed.length > 0) {
    return holdEntry(deps, row.id, row, `a waiver no longer covers ${failed.join(', ')}`, now);
  }

  const tip = await tipOf(deps, repo, pr.target);
  if (tip === null) return holdEntry(deps, row.id, row, 'the target tip could not be read', now);
  const currency = currencyOf(deps.db, {
    pr: { id: pr.id, repo_id: pr.repo_id, head_sha: pr.head_sha },
    run,
    cited: task.req_ids,
    target_tip: tip,
  });
  if (!currency.current) {
    // What the run judged is not what the pull request is; the next run judges it as it stands
    // and this entry stays first in line until then (FR-606.2).
    return holdEntry(deps, row.id, row, `the evidence is stale: ${currency.cause}`, now);
  }

  // Protection is read again before every merge Nova makes, so the trust level a report carries
  // is the one GitHub enforces now. A level that is not L1 does not stop the merge: the rule does.
  await rereadProtection(deps, repo, now);

  const ready = apiFor(deps, repo);
  if ('paused' in ready) return holdEntry(deps, row.id, row, ready.paused, now);

  const verified = run.published ?? run.head;
  const calling = withTx(deps.db, (tx) => {
    const marked = tx
      .prepare("UPDATE merge_queue SET state = 'merging', attempt = 'calling', reason = NULL WHERE id = ? AND state = 'waiting' AND attempt = 'none'")
      .run(row.id);
    if (Number(marked.changes) !== 1) return false;
    appendEvent(tx, {
      actor: 'service',
      route: 'service',
      type: 'merge.calling',
      subject: row.subject,
      data: { target: row.target, sha: verified, method: rule.method },
      now,
    });
    return true;
  });
  if (!calling) return null;

  const answer = await ready.api.mergePull(row.number, { sha: verified, merge_method: rule.method });
  if (answer.ok && !answer.notModified) {
    deps.log?.write({
      level: 'info',
      event: 'merge.merged',
      target: row.target,
      number: row.number,
      sha: answer.body.sha,
    });
    return mergedEntry(deps, row, answer.body.sha, rule.method, now);
  }
  if (answer.ok) return releaseEntry(deps, row, 'GitHub answered a merge call with no merge', now);

  if (answer.kind === 'unreachable') {
    // The call may have landed: the intent stays `calling` and the next cycle reads the pull
    // request rather than asking again.
    deps.log?.write({ level: 'warn', event: 'merge.outcome_unknown', target: row.target, number: row.number, cause: answer.cause });
    return {
      number: row.number,
      target: row.target,
      kind: 'waiting',
      cause: `the merge call's outcome is unknown: ${answer.cause}`,
      sha: null,
    };
  }
  if (answer.kind === 'rate-limited' || answer.kind === 'unauthenticated') {
    // Neither is a refusal of the merge: a budget that ran out and a token that needs the access
    // path both leave the pull request mergeable, so the entry keeps its place and waits.
    deps.log?.write({ level: 'warn', event: 'merge.held', target: row.target, number: row.number, cause: answer.cause });
    return releaseEntry(deps, row, answer.cause, now);
  }
  if (answer.kind === 'not-found') {
    return dropEntry(deps, row.id, row, `GitHub no longer has the pull request: ${answer.cause}`, now);
  }
  deps.log?.write({ level: 'warn', event: 'merge.refused', target: row.target, number: row.number, cause: answer.cause });
  return refusedEntry(deps, row, answer.cause, now);
}

/**
 * True while the verdict allows a merge: the task is VERIFIED and its pull request is verified.
 *
 * A task waiting for the owner's review, waiting for an approval or sent back is not a verdict a
 * merge may act on, whatever its pull request row still says.
 */
function mergeable(task: TaskRow, pr: ManagedPrRow): boolean {
  return task.state === 'VERIFIED' && pr.state === 'verified';
}

/**
 * Reads the target's protection again, and lets a failure through.
 *
 * What GitHub enforces decides the trust level a report carries, never whether the rule merges:
 * a read that fails leaves the stored level for the cycle that follows and does not hold up a
 * merge the owner's rule asked for.
 */
async function rereadProtection(deps: PublishDeps, repo: MergeRepo, now: Date): Promise<void> {
  const run: TargetRun = {
    actor: 'service',
    route: 'service',
    now,
    report: (note) => deps.log?.write({ level: 'warn', event: note.event, repo: note.repo, cause: note.cause }),
  };
  try {
    await refreshRepoTargets(
      deps.db,
      { env: deps.env, accounts: deps.accounts, blobs: storeOf(deps), ...(deps.signal === undefined ? {} : { signal: deps.signal }) },
      repo,
      run,
    );
  } catch (error) {
    deps.log?.write({
      level: 'warn',
      event: 'merge.protection_unreadable',
      repo: repo.id,
      cause: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Records that the step handling one target threw, on the entry that was being worked.
 *
 * The row keeps the cause beside the place it holds, so the next cycle — and whoever reads the
 * queue — sees what happened rather than a silent stop. Whether the call it was making landed
 * is settled by the reconcile step, never by guessing here.
 */
function stepFailure(
  deps: PublishDeps,
  target: { repo_id: string; target: string },
  cause: string,
  now: Date,
): MergeEntry {
  const raw = deps.db
    .prepare(
      `SELECT ${ENTRY_COLUMNS}
         FROM merge_queue q JOIN managed_prs p ON p.id = q.pr_id JOIN repos r ON r.id = q.repo_id
        WHERE q.repo_id = ? AND q.target = ? AND q.state IN ('waiting', 'merging') AND q.attempt != 'done'
        ORDER BY q.created_at, q.rowid LIMIT 1`,
    )
    .get(target.repo_id, target.target) as Record<string, unknown> | undefined;
  if (raw === undefined) return { number: null, target: target.target, kind: 'failed', cause, sha: null };

  const row = entryOf(raw);
  withTx(deps.db, (tx) => {
    tx.prepare('UPDATE merge_queue SET reason = ? WHERE id = ?').run(cause, row.id);
    appendEvent(tx, {
      actor: 'service',
      route: 'service',
      type: 'merge.step_failed',
      subject: row.subject,
      data: { target: row.target, cause },
      now,
    });
  });
  return { number: row.number, target: row.target, kind: 'failed', cause, sha: null };
}

/**
 * One cycle of the merge queue: what a restart left, then what is ready to join the queue, then
 * one merge per target.
 *
 * The order is the order the specs give (A§10): a call in flight is settled first, so the entry
 * it belongs to is never worked twice; the queue is filled from the pull requests whose verdict
 * allows a merge; and each target takes its first entry, if everything that entry was verified
 * against still holds.
 */
export async function runMergeQueue(given: PublishDeps): Promise<MergeEntry[]> {
  const deps: PublishDeps = { ...given, deadlineMs: given.deadlineMs ?? RETRY_DEADLINE_MS };
  const now = deps.now?.() ?? new Date();
  const entries: MergeEntry[] = [];

  const stopped = (): boolean => deps.signal?.aborted === true;

  entries.push(...(await reconcileMerges(deps, now)));
  if (stopped()) return entries;
  entries.push(...enqueueVerifiedMerges(deps, now));

  for (const target of targetsWaiting(deps.db)) {
    if (stopped()) break;
    // One target's trouble is that target's: what failed is recorded on the entry it was working
    // and the others are still worked, so a target nobody can read does not stop the queue.
    try {
      const done = await attemptMerge(deps, target, now);
      if (done !== null) entries.push(done);
    } catch (error) {
      const cause = error instanceof Error ? firstLine(error.message) : firstLine(String(error));
      deps.log?.write({ level: 'warn', event: 'merge.step_failed', target: target.target, cause });
      entries.push(stepFailure(deps, target, cause, now));
    }
  }
  return entries;
}
