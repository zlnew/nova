/**
 * What Nova does on GitHub while a task is verified: push the submission, keep its pull request,
 * and post `nova/verify` there.
 *
 * The steps are the lifecycle the specs fix, in order. Before a run judges anything the
 * submission is pushed to the task's branch (FR-601.1) and the pull request is opened or found
 * (FR-602.1), with a body from the task record. As the run moves, the status on its head follows:
 * `queued`, then `verifying`, then whatever the gates came to (FR-603.1). After every run the
 * marked section of the body carries the gate results. When the owner cancels a task its pull
 * request is closed and never merged (FR-202.3).
 *
 * Nothing here can change a verdict. A repository whose GitHub access has failed is not called at
 * all — its actions are paused and it is listed for the owner (FR-702.5) — and a call that fails
 * leaves the run's outcome alone, to be tried again on the next cycle. Local work always goes on.
 */
import type { DatabaseSync } from 'node:sqlite';
import { approvedConfig } from '../config/approved.ts';
import { createBlobStore, type BlobStore } from '../store/blobs.ts';
import type { DecisionEnv } from '../decisions/kinds.ts';
import { githubPaused } from '../github/access.ts';
import type { GitHubAccounts } from '../github/accounts.ts';
import type { TrustLevel } from '../github/protection.ts';
import type { RepoRow } from '../registry/types.ts';
import type { StateLayout } from '../service/home.ts';
import type { ServiceLogger } from '../service/log.ts';
import { bareClonePath } from '../runner/paths.ts';
import { findManagedPr, findRun, type ManagedPrRow, type RunRow } from '../runner/queue.ts';
import { findTaskById, type TaskRow } from '../tasks/store.ts';
import { approvedRequirements } from '../specs/approved.ts';
import { WAIVABLE_GATES, waivedGates } from '../waivers/live.ts';
import { composeBody, composePrBody, novaSection, type BodyFacts, type BodyGate, type BodyRule } from './body.ts';
import { createGitHubApi, serialize, type GitHubApi, type GitHubFailure } from './client.ts';
import { statusOf } from './description.ts';
import { systemClock, type GitHubLimiter, type LimiterClock } from './limiter.ts';
import { publishMergeResult } from './merged.ts';
import { ensurePull, closePull, pullStateOf, type EnsurePullResult } from './pr.ts';
import { verdictStillHolds } from '../poller/statuses.ts';
import { pushCommit } from './push.ts';
import { postedStatusOn, postVerifyStatus, type StatusResult } from './status.ts';
import { pullTitle, titled } from './title.ts';

/**
 * The longest a publishing step — the one before a run in particular — may spend waiting on
 * GitHub, so a minute-long pause is never longer than the run waiting behind it (NFR-09.2).
 */
export const PUBLISH_DEADLINE_MS = 20_000;

/**
 * How long one retry of a disclosure may wait on GitHub's limits before it leaves the rest to the
 * next cycle. The retry holds the repo's request chain while it waits, so a minute-long pause it
 * sat out would keep every other pull request of the repo, and the run that is about to start,
 * waiting behind it.
 */
export const RETRY_DEADLINE_MS = 20_000;

/** Everything publishing needs: the store, the fakes or the real world, and the clock. */
export interface PublishDeps {
  readonly db: DatabaseSync;
  readonly layout: StateLayout;
  readonly env: NodeJS.ProcessEnv;
  readonly accounts: GitHubAccounts;
  /** The process-wide limiter; one limiter is one budget (NFR-09.2). */
  readonly limiter: GitHubLimiter;
  readonly clock?: LimiterClock | undefined;
  readonly blobs?: BlobStore | undefined;
  readonly log?: ServiceLogger | undefined;
  readonly signal?: AbortSignal | undefined;
  /**
   * The longest one publishing step may spend waiting on GitHub before it gives up on it.
   *
   * The step before a run sets it, so a pause GitHub asked for is never longer than the run that
   * is waiting behind it: the verification goes on and the next cycle finishes the disclosure.
   */
  readonly deadlineMs?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly now?: (() => Date) | undefined;
}

/** What one publish step came to. */
export type PublishOutcome =
  | { readonly kind: 'published'; readonly number: number; readonly created: boolean; readonly head: string }
  | { readonly kind: 'status'; readonly result: StatusResult }
  /** The repo's GitHub actions are paused: nothing was pushed, opened or posted. */
  | { readonly kind: 'paused'; readonly cause: string }
  /** No token could be read for the repo's account: the same pause, from the other half. */
  | { readonly kind: 'unauthenticated'; readonly cause: string }
  | { readonly kind: 'push-failed'; readonly cause: string }
  | { readonly kind: 'failed'; readonly cause: string }
  | { readonly kind: 'skipped'; readonly cause: string };

/** One run as the publish steps need it. A pull request that belongs to no task has no task. */
export interface RunSubject {
  readonly run: RunRow;
  readonly pr: ManagedPrRow;
  readonly task: TaskRow | null;
}

interface RepoRowForPublish {
  readonly id: string;
  readonly local_path: string;
  readonly gh_owner: string;
  readonly gh_name: string;
  readonly account: string;
  readonly access: RepoRow['access'];
  readonly access_cause: string | null;
}

function repoOf(db: DatabaseSync, repoId: string): RepoRowForPublish | undefined {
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

/** The trust level stored for one target; a target nothing was read about is L0. */
export function trustOf(db: DatabaseSync, repoId: string, branch: string): { readonly level: TrustLevel; readonly reason: string } {
  const row = db.prepare('SELECT trust, reason FROM targets WHERE repo_id = ? AND branch = ?').get(repoId, branch) as
    | Record<string, unknown>
    | undefined;
  if (row === undefined) return { level: 'L0', reason: 'the target has not been read' };
  return {
    level: String(row['trust']) === 'L1' ? 'L1' : 'L0',
    reason: row['reason'] === null || row['reason'] === undefined ? 'not protected' : String(row['reason']),
  };
}

/** The rule that governs one pull request, as the body states it. */
function ruleOf(db: DatabaseSync, deps: PublishDeps, pr: ManagedPrRow): BodyRule {
  const approved = approvedConfig(db, { blobs: deps.blobs ?? createBlobStore(deps.layout.blobs) } satisfies DecisionEnv, pr.repo_id);
  const rule = approved?.config.rules[pr.rule_index];
  return {
    index: pr.rule_index,
    source: rule === undefined ? [] : [...rule.source],
    target: rule === undefined ? [] : [...rule.target],
    merger: rule?.merger ?? pr.merger,
    profile: rule?.profile ?? pr.profile,
    method: rule?.method ?? (pr.method === '' ? null : pr.method),
  };
}

/** Everything the generated half of a pull request body is built from. */
function factsOf(db: DatabaseSync, deps: PublishDeps, pr: ManagedPrRow, task: TaskRow): BodyFacts {
  const requirements = approvedRequirements(db, pr.repo_id, task.req_ids).map((requirement) => ({
    id: requirement.id,
    title: requirement.title,
  }));
  return {
    key: task.key,
    objective: task.objective,
    maintenance_reason: task.maintenance_reason,
    requirements,
    rule: ruleOf(db, deps, pr),
    profile: pr.profile,
    target: pr.target,
    trust: trustOf(db, pr.repo_id, pr.target),
  };
}

/**
 * The body and title a pull request step writes, for a task's pull request or one that has none.
 *
 * A task's pull request is generated from the task record; one that belongs to no task says what
 * it is — the branches, the rule, the profile and the trust level — because there is no task to
 * describe it. Both keep the gate results in the marked section, and an adopted body is only ever
 * given that section.
 */
function bodyFor(
  db: DatabaseSync,
  deps: PublishDeps,
  pr: ManagedPrRow,
  task: TaskRow | null,
  section: string,
  wantedTitle?: string | undefined,
): { readonly body: string; readonly title: string } {
  if (task !== null) {
    return { body: composeBody(factsOf(db, deps, pr, task), section), title: pullTitle(task.key, task.objective) };
  }
  const rule = ruleOf(db, deps, pr);
  return {
    body: composePrBody(
      {
        source: pr.source,
        target: pr.target,
        rule,
        profile: pr.profile,
        trust: trustOf(db, pr.repo_id, pr.target),
      },
      section,
    ),
    title: wantedTitle === undefined || wantedTitle.trim() === '' ? titled(`${pr.source} -> ${pr.target}`) : titled(wantedTitle),
  };
}

/** How many gates a live waiver showed as WAIVED when a run was settled, for `(N waived)`. */
function waivedCount(db: DatabaseSync, scope: { readonly task_id: string | null; readonly pr_id: string }, runId: string, now: Date): number {
  const row = db
    .prepare("SELECT data_json FROM events WHERE type = 'task.transition' AND json_extract(data_json, '$.run') = ? ORDER BY seq DESC LIMIT 1")
    .get(runId) as Record<string, unknown> | undefined;
  let settled: number | null = null;
  if (row !== undefined) {
    try {
      const data: unknown = JSON.parse(String(row['data_json']));
      const gates = typeof data === 'object' && data !== null ? (data as Record<string, unknown>)['gates'] : undefined;
      if (Array.isArray(gates)) settled = gates.filter((gate) => gate !== null && typeof gate === 'object' && (gate as Record<string, unknown>)['result'] === 'WAIVED').length;
    } catch {
      settled = null;
    }
  }

  // A waiver granted after the run is still a waiver this pull request passed on, so the live
  // view is what the status shows; the settled count keeps a revoked one from being recounted.
  const live = waivedGates(db, scope, now);
  const failing = new Set(
    (db.prepare("SELECT DISTINCT gate FROM evidence WHERE run_id = ? AND result != 'PASS'").all(runId) as Array<Record<string, unknown>>).map(
      (entry) => String(entry['gate']),
    ),
  );
  const counted = [...live].filter((gate) => WAIVABLE_GATES.includes(gate) && failing.has(gate)).length;
  return Math.max(settled ?? 0, counted);
}

/** The gate rows a run wrote, with the live waivers shown as WAIVED (FR-409.2). */
function gatesOf(db: DatabaseSync, scope: { readonly task_id: string | null; readonly pr_id: string }, runId: string, now: Date): BodyGate[] {
  const waived = waivedGates(db, scope, now);
  const rows = db.prepare('SELECT gate, check_name, result FROM evidence WHERE run_id = ? ORDER BY rowid').all(runId) as Array<
    Record<string, unknown>
  >;
  return rows.map((row) => {
    const gate = String(row['gate']);
    const result = String(row['result']);
    return {
      gate,
      check: row['check_name'] === null || row['check_name'] === undefined ? null : String(row['check_name']),
      result: result !== 'PASS' && waived.has(gate) ? 'WAIVED' : result,
    };
  });
}

/** The api one publish step uses, or the reason the repository's actions are paused. */
function apiFor(deps: PublishDeps, repo: RepoRowForPublish): { readonly api: GitHubApi } | { readonly paused: string } {
  if (githubPaused({ access: repo.access })) return { paused: repo.access_cause ?? `the repo's GitHub access is ${repo.access}` };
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

function failureOf(failure: GitHubFailure): PublishOutcome {
  return failure.kind === 'unauthenticated'
    ? { kind: 'unauthenticated', cause: failure.cause }
    : { kind: 'failed', cause: failure.cause };
}

/** What a step answers when the pull request could not be ensured, and why. */
function notEnsured(failure: Extract<EnsurePullResult, { ok: false }>): PublishOutcome {
  return 'gone' in failure ? { kind: 'skipped', cause: failure.gone } : failureOf(failure);
}

function note(deps: PublishDeps, event: string, detail: Record<string, unknown>): void {
  deps.log?.write({ level: 'info', event, ...detail });
}

/**
 * The line a step writes when the pull request it found belongs to another live task as well.
 *
 * The number is recorded and the status is posted on this task's own head; the title and the text
 * of the pull request are the other task's, and are left as they are.
 */
function noteShared(deps: PublishDeps, repoId: string, number: number, branch: string, key: string): void {
  note(deps, 'pr.shared', { repo: repoId, number, branch, task: key });
}

/**
 * The pull request a step is about as the store holds it now, or why the step has nothing to do.
 *
 * The owner's cancel moves a task and its pull request without waiting for a step already in
 * flight, so every step asks again, inside its turn, whether there is still anything to disclose.
 * A task in CANCELLED is never pushed, opened or posted for again, and a pull request the cancel
 * already closed is left as it is.
 */
function liveRow(
  deps: PublishDeps,
  subject: RunSubject,
): { readonly pr: ManagedPrRow; readonly task: TaskRow | null } | { readonly skipped: string } {
  const pr = findManagedPr(deps.db, subject.pr.id);
  if (pr === undefined) return { skipped: 'the pull request is not there any more' };
  const task = pr.task_id === null ? null : (findTaskById(deps.db, pr.task_id) ?? null);
  if (pr.task_id !== null && task === null) return { skipped: 'the task the pull request belongs to is not there any more' };
  if (task !== null && task.state === 'CANCELLED') return { skipped: 'the task was cancelled' };
  if (pr.state === 'closed') return { skipped: 'the pull request is closed' };
  return { pr, task };
}

/** The reason a step has nothing left to do, or null while the task it is about is still live. */
function gone(deps: PublishDeps, subject: RunSubject): string | null {
  const row = liveRow(deps, subject);
  return 'skipped' in row ? row.skipped : null;
}

/**
 * Why a pull request that already exists may not be acted on yet, or null when it may.
 *
 * A step that would push for a pull request, write to it or open one for its branch asks GitHub
 * about the pull request the task already has, in the turn it acts: a merge is known only from a
 * read, and neither a row nor a memory of a pass can say whether one happened since. A merged pull
 * request is left to the landing that decides it, one closed without merging is left to the cycle
 * that records the close, and a read that did not answer leaves the step for the next cycle — a guess there opens a second pull request for the same branch and pushes a
 * branch a merge deleted back into place (FR-608.1).
 */
async function notOpen(api: GitHubApi, pr: ManagedPrRow): Promise<string | null> {
  if (pr.number === null) return null;
  const state = await pullStateOf(api, { number: pr.number, pr_etag: pr.pr_etag });
  if (state.kind === 'open') return null;
  if (state.kind === 'closed') return `pull request ${String(pr.number)} is closed on GitHub`;
  if (state.kind === 'merged') {
    return `pull request ${String(pr.number)} is merged, and the landing is what decides its task`;
  }
  return `pull request ${String(pr.number)} could not be read: ${state.cause}`;
}

/**
 * Step 0 of a run: push the submission, open or find the pull request, and say it is queued.
 *
 * A repository whose access is paused is not called at all, and neither is one whose token could
 * not be read: a GitHub action that cannot authenticate waits for the next cycle rather than
 * guessing, and the run goes on locally either way.
 */
export function publishSubmission(deps: PublishDeps, subject: RunSubject): Promise<PublishOutcome> {
  return exclusively(subject.pr.id, () => submission(deps, subject));
}

async function submission(deps: PublishDeps, subject: RunSubject): Promise<PublishOutcome> {
  const now = deps.now?.() ?? new Date();
  const repo = repoOf(deps.db, subject.pr.repo_id);
  if (repo === undefined) return { kind: 'failed', cause: 'the pull request points at a repo that does not exist' };
  const live = liveRow(deps, subject);
  if ('skipped' in live) return { kind: 'skipped', cause: live.skipped };

  const ready = apiFor(deps, repo);
  if ('paused' in ready) return { kind: 'paused', cause: ready.paused };

  // Nothing is pushed for a pull request GitHub does not answer as open: a merge that
  // deleted the branch would otherwise have it pushed back, and a second pull request opened.
  const notNow = await notOpen(ready.api, live.pr);
  if (notNow !== null) return { kind: 'skipped', cause: notNow };

  // The owner's cancel does not wait for this step either: a task cancelled between the read
  // above and the push has no branch pushed for it.
  const beforePush = gone(deps, subject);
  if (beforePush !== null) return { kind: 'skipped', cause: beforePush };

  // A pull request that belongs to no task is never pushed for: the branch is the owner's, and
  // opening or adopting a pull request wrote nothing to it (FR-602.2). A task's submission is
  // pushed to its own branch before anything is said about it (FR-601.1).
  if (live.pr.task_id !== null) {
    const pushed = await pushCommit({
      db: deps.db,
      clone: bareClonePath(deps.layout.clones, repo.id),
      localPath: repo.local_path,
      repoId: repo.id,
      branch: live.pr.source,
      commit: subject.run.head,
      now,
      taskId: live.pr.task_id,
      // The approved config says which branches no task may work on, so the push step reads it: a
      // branch the owner protected is never a branch a task pushes its own commit to.
      decisions: { blobs: deps.blobs ?? createBlobStore(deps.layout.blobs) } satisfies DecisionEnv,
      env: deps.env,
      ...(deps.signal === undefined ? {} : { signal: deps.signal }),
      ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
    });
    if (pushed.kind === 'failed') {
      note(deps, 'pr.push_failed', { branch: live.pr.source, cause: pushed.cause });
      return { kind: 'push-failed', cause: pushed.cause };
    }
  }

  // The row is read again: a submission or an adoption may have moved the pull request since the
  // run was claimed, and what is written has to describe the row as it stands.
  const again = liveRow(deps, subject);
  if ('skipped' in again) return { kind: 'skipped', cause: again.skipped };
  const pr = again.pr;
  const task = again.task;
  const section = novaSection({
    outcome: 'queued',
    run: subject.run.id,
    head: subject.run.head,
    target_tip: subject.run.target_tip ?? '',
    gates: [],
  });
  const written = bodyFor(deps.db, deps, pr, task, section);
  const ensured = await ensurePull({
    db: deps.db,
    api: ready.api,
    pr,
    body: written.body,
    section,
    title: written.title,
    stillLive: () => gone(deps, subject),
  });
  if (!ensured.ok) return notEnsured(ensured);
  if (ensured.shared) noteShared(deps, repo.id, ensured.number, pr.source, task?.key ?? `#${String(ensured.number)}`);

  // A cancel that landed while the pull request was being opened leaves it opened: it is closed
  // by the same step the cancel cycle uses, and no status is posted for it.
  const afterPull = gone(deps, subject);
  if (afterPull !== null) {
    await closeCancelled(deps, pr.id, ensured.number, now);
    return { kind: 'skipped', cause: afterPull };
  }

  const status = await postVerifyStatus({
    db: deps.db,
    api: ready.api,
    repoId: repo.id,
    sha: subject.run.head,
    state: 'queued',
    trust: trustOf(deps.db, repo.id, pr.target).level,
    now,
  });
  note(deps, 'pr.published', { repo: repo.id, number: ensured.number, created: ensured.created, branch: pr.source });

  // And the same question once more after the status: a cancel that arrived while it was being
  // posted closes the pull request rather than leaving it open behind a pending status.
  const afterStatus = gone(deps, subject);
  if (afterStatus !== null) {
    await closeCancelled(deps, pr.id, ensured.number, now);
    return { kind: 'skipped', cause: afterStatus };
  }

  if (status.kind === 'failed') return { kind: 'status', result: status };
  return { kind: 'published', number: ensured.number, created: ensured.created, head: subject.run.head };
}

/** The run has started: the status on the head says so. */
export function publishVerifying(deps: PublishDeps, subject: RunSubject): Promise<PublishOutcome> {
  return exclusively(subject.pr.id, () => verifying(deps, subject));
}

async function verifying(deps: PublishDeps, subject: RunSubject): Promise<PublishOutcome> {
  const now = deps.now?.() ?? new Date();
  const repo = repoOf(deps.db, subject.pr.repo_id);
  if (repo === undefined) return { kind: 'failed', cause: 'the pull request points at a repo that does not exist' };
  const ready = apiFor(deps, repo);
  if ('paused' in ready) return { kind: 'paused', cause: ready.paused };

  const live = liveRow(deps, subject);
  if ('skipped' in live) return { kind: 'skipped', cause: live.skipped };
  const pr = live.pr;
  if (pr.number === null) return { kind: 'skipped', cause: 'the pull request has no number yet' };

  const status = await postVerifyStatus({
    db: deps.db,
    api: ready.api,
    repoId: repo.id,
    sha: subject.run.head,
    state: 'verifying',
    trust: trustOf(deps.db, repo.id, pr.target).level,
    now,
  });
  return { kind: 'status', result: status };
}

/**
 * The run is settled: the marked section carries its gates, and the status says what it came to.
 *
 * The gates are read from the evidence rows the run wrote, so a waived gate reads WAIVED and
 * never PASS. A run that was interrupted or dropped left its pull request where it was, and
 * nothing is rewritten for it beyond what its own state already says.
 */
export function publishOutcome(deps: PublishDeps, subject: RunSubject): Promise<PublishOutcome> {
  return exclusively(subject.pr.id, () => settled(deps, subject));
}

async function settled(deps: PublishDeps, subject: RunSubject): Promise<PublishOutcome> {
  const now = deps.now?.() ?? new Date();
  const repo = repoOf(deps.db, subject.pr.repo_id);
  if (repo === undefined) return { kind: 'failed', cause: 'the pull request points at a repo that does not exist' };
  const live = liveRow(deps, subject);
  if ('skipped' in live) return { kind: 'skipped', cause: live.skipped };
  const ready = apiFor(deps, repo);
  if ('paused' in ready) return { kind: 'paused', cause: ready.paused };

  if (live.pr.number === null) return { kind: 'skipped', cause: 'the pull request has no number yet' };

  // A merged pull request is not written to at all: its merge result is not pushed to a branch a
  // merge may have deleted, and no second pull request is opened for it.
  const notNow = await notOpen(ready.api, live.pr);
  if (notNow !== null) return { kind: 'skipped', cause: notNow };

  // What the run would land goes on the branch before anything is said about it: the owner reads,
  // and a merge names, the commit the run published rather than the head it was built from
  // (FR-601.2). A pull request that belongs to no task is never pushed to — the run publishes the
  // head it judged, and one that is not up to date is the branch's owner's to update (A§7).
  if (live.task !== null) {
    const merged = await publishMergeResult(deps, live.pr, live.task, findRun(deps.db, subject.run.id) ?? subject.run);
    if (merged.kind === 'failed') return { kind: 'push-failed', cause: merged.cause };
  }

  // The owner can cancel a task while its merge result is on its way: what the row says after the
  // push is what counts, so a cancelled task is never told its change is verified.
  const afterPush = liveRow(deps, subject);
  if ('skipped' in afterPush) return { kind: 'skipped', cause: afterPush.skipped };
  const pr = afterPush.pr;
  const task = afterPush.task;

  const run = findRun(deps.db, subject.run.id) ?? subject.run;
  const scope = { task_id: task?.id ?? null, pr_id: pr.id };
  const outcome = run.outcome ?? pr.state;
  const section = novaSection({
    outcome,
    run: run.id,
    head: run.head,
    target_tip: run.target_tip ?? '',
    gates: gatesOf(deps.db, scope, run.id, now),
  });

  const written = bodyFor(deps.db, deps, pr, task, section);
  const ensured = await ensurePull({
    db: deps.db,
    api: ready.api,
    pr,
    body: written.body,
    section,
    title: written.title,
  });
  if (!ensured.ok) return notEnsured(ensured);
  if (ensured.shared) noteShared(deps, repo.id, ensured.number, pr.source, task?.key ?? `#${String(ensured.number)}`);

  const status = await postVerifyStatus({
    db: deps.db,
    api: ready.api,
    repoId: repo.id,
    sha: run.published ?? run.head,
    state: run.outcome ?? pr.state,
    trust: trustOf(deps.db, repo.id, pr.target).level,
    waived: waivedCount(deps.db, scope, run.id, now),
    now,
  });
  note(deps, 'pr.settled', { repo: repo.id, number: ensured.number, outcome });
  return { kind: 'status', result: status };
}

/**
 * The states an owner's review decides on the pull request row, and the status each one stands for.
 *
 * Accepting moves the task without a run, so no run publishes the line the pull request carries
 * afterwards: this is the step that does, once per cycle. A review that is asked for another
 * change turns the line red for the same reason (C§8). A pull request with no task has no run
 * coming for a verified line that was answered with a pending one, so this step looks at it too.
 */
const REVIEW_DECIDED = `SELECT p.id AS id
         FROM managed_prs p LEFT JOIN tasks t ON t.id = p.task_id
        WHERE p.number IS NOT NULL AND p.head_sha IS NOT NULL
          AND ((p.state IN ('verified', 'changes_requested') AND t.state IN ('VERIFIED', 'CHANGES_REQUESTED'))
               OR (p.task_id IS NULL AND p.state = 'verified'))`;

/**
 * Posts the status of every pull request an owner's review decided, and says what it came to.
 *
 * Posting is deduplicated by the state and the text before the anchor, so a cycle that finds the
 * status it wanted already there makes no request; only a row whose task was accepted or sent back
 * without a run behind it is looked at. A repository whose access is paused waits for the cycle
 * after the pause is lifted, and the decision itself stands either way.
 */
export async function publishReviewOutcomes(given: PublishDeps): Promise<PublishOutcome[]> {
  const deps: PublishDeps = { ...given, deadlineMs: given.deadlineMs ?? RETRY_DEADLINE_MS };
  const now = deps.now?.() ?? new Date();
  const rows = deps.db.prepare(`${REVIEW_DECIDED} ORDER BY p.created_at, p.rowid`).all() as Array<Record<string, unknown>>;

  const outcomes: PublishOutcome[] = [];
  for (const row of rows) {
    const done = await exclusively(String(row['id']), () => reviewStatus(deps, String(row['id']), now));
    if (done !== null) outcomes.push(done);
  }
  return outcomes;
}

/** The status one owner-decided pull request stands for, inside its turn. */
async function reviewStatus(deps: PublishDeps, prId: string, now: Date): Promise<PublishOutcome | null> {
  const pr = findManagedPr(deps.db, prId);
  if (pr === undefined || pr.number === null || pr.head_sha === null) return null;
  if (statusOf(pr.state) === null) return null;
  const task = pr.task_id === null ? null : (findTaskById(deps.db, pr.task_id) ?? null);
  if (pr.task_id !== null && task === null) return null;

  const repo = repoOf(deps.db, pr.repo_id);
  if (repo === undefined) return { kind: 'failed', cause: 'the pull request points at a repo that does not exist' };
  const ready = apiFor(deps, repo);
  if ('paused' in ready) return { kind: 'paused', cause: ready.paused };

  // No review stands behind a pull request with no task: success is claimed only for a verdict that
  // still covers its head and target, and the target is read only when the line does not say so.
  if (task === null) {
    if (postedStatusOn(deps.db, repo.id, pr.head_sha)?.state === 'success') return null;
    if (!(await verdictStillHolds(deps, pr, pr.head_sha))) return null;
  }

  const run = newestRun(deps.db, pr.id);
  const status = await postVerifyStatus({
    db: deps.db,
    api: ready.api,
    repoId: repo.id,
    sha: pr.head_sha,
    state: pr.state,
    trust: trustOf(deps.db, repo.id, pr.target).level,
    waived: run === undefined ? 0 : waivedCount(deps.db, { task_id: task?.id ?? null, pr_id: pr.id }, run.id, now),
    now,
  });
  if (status.kind === 'posted') note(deps, 'pr.reviewed', { repo: repo.id, number: pr.number, state: pr.state, task: task?.key ?? '' });
  return { kind: 'status', result: status };
}

/**
 * What a cycle retries: the pull requests whose GitHub side never happened.
 *
 * A push, a pull request or a status that could not land — a paused repository, a rate limit, a
 * host that was down — is tried again on the next cycle, so a GitHub action that failed is late
 * rather than lost. The condition is local and cheap: a pull request with no number yet, or one
 * whose current head carries no posted status. Posting is deduplicated by `postVerifyStatus`, so
 * a cycle that runs this and finds nothing to do makes no request at all.
 */
export async function resumePublishing(given: PublishDeps): Promise<PublishOutcome[]> {
  const deps: PublishDeps = { ...given, deadlineMs: given.deadlineMs ?? RETRY_DEADLINE_MS };
  const rows = deps.db.prepare(`${PENDING_PUBLISH} ORDER BY p.created_at, p.rowid`).all() as Array<Record<string, unknown>>;

  const outcomes: PublishOutcome[] = [];
  for (const row of rows) {
    // The worker may be publishing this very pull request, and what it has done by the time the
    // turn comes is what counts: the question is asked again inside it.
    try {
      const done = await exclusively(String(row['id']), async (): Promise<PublishOutcome[]> => {
        const still = deps.db.prepare(`${PENDING_PUBLISH} AND p.id = ?`).get(String(row['id']));
        if (still === undefined) return [];
        const pr = findManagedPr(deps.db, String(row['id']));
        if (pr === undefined) return [];
        const task = pr.task_id === null ? null : (findTaskById(deps.db, pr.task_id) ?? null);
        if (pr.task_id !== null && task === null) return [];
        const run = newestRun(deps.db, pr.id);
        if (run === undefined) return [];

        const subject: RunSubject = { run, pr, task };
        if (pr.number !== null) {
          // The body's marked section and the status travel together, so a cycle that restores one
          // never leaves the other behind.
          return [await settled(deps, subject)];
        }
        // The pull request never got opened: the whole step is done again, and the status that
        // follows it says what the run it belongs to came to.
        const published = await submission(deps, subject);
        return published.kind === 'published' ? [published, await settled(deps, subject)] : [published];
      });
      outcomes.push(...done);
    } catch (error) {
      // One pull request that could not be published is that pull request's problem: the entries
      // after it are still retried in this pass, and the one that failed keeps its place for the
      // cycle that follows.
      outcomes.push({ kind: 'failed', cause: error instanceof Error ? error.message : String(error) });
    }
  }
  return outcomes;
}

/** The pull requests whose GitHub side has not happened yet, as one query that more can be added to. */
const PENDING_PUBLISH = `SELECT p.id AS id, p.repo_id AS repo_id, p.number AS number, p.head_sha AS head_sha, p.state AS state,
              t.id AS task_id
         FROM managed_prs p LEFT JOIN tasks t ON t.id = p.task_id
        WHERE p.head_sha IS NOT NULL AND p.state NOT IN ('closed', 'merged')
          AND (p.task_id IS NULL OR t.state NOT IN ('PROPOSED', 'READY', 'IN_PROGRESS', 'CANCELLED', 'COMPLETED'))
          AND (p.number IS NULL
               OR NOT EXISTS (SELECT 1 FROM statuses s
                               WHERE s.repo_id = p.repo_id AND s.sha = p.head_sha AND s.outcome = 'posted')
               OR (p.task_id IS NOT NULL AND EXISTS (SELECT 1 FROM runs r
                           WHERE r.id = (SELECT n.id FROM runs n WHERE n.pr_id = p.id AND n.state = 'done'
                                          ORDER BY n.rowid DESC LIMIT 1)
                             AND r.published IS NULL
                             AND r.outcome IN ('verified', 'review'))))`;

/**
 * Runs one step of publishing a pull request while no other step of it runs.
 *
 * The worker that verifies a task and the poll cycle that retries what GitHub did not get both
 * publish the same pull request; without turns, a cycle that found it half done could post the
 * queued status again after the run had started.
 */
function exclusively<T>(prId: string, work: () => Promise<T>): Promise<T> {
  return serialize(`publish:${prId}`, work);
}

/** The newest run of one pull request, whatever state it came to. */
function newestRun(db: DatabaseSync, prId: string): RunRow | undefined {
  // The order runs were queued in, which `rowid` records: a clock two runs share must not decide
  // which of them is the newest, because only the newest one is ever published.
  const row = db
    .prepare('SELECT id FROM runs WHERE pr_id = ? ORDER BY rowid DESC LIMIT 1')
    .get(prId) as Record<string, unknown> | undefined;
  return row === undefined ? undefined : findRun(db, String(row['id']));
}

/** One pull request the owner's cancel has to close. */
export interface CancelledClose {
  readonly key: string;
  readonly number: number | null;
  readonly kind: 'closed' | 'already-closed' | 'paused' | 'failed' | 'unauthenticated';
  readonly cause?: string;
}

/**
 * Closes the pull request of every cancelled task, and merges none of them (FR-202.3, O8).
 *
 * A task can be cancelled in any state, including one whose run is going: the run drops its own
 * outcome because the task moved, and this closes what the push opened. The step is idempotent —
 * a pull request already closed, or one GitHub no longer has, is left as it is — so every cycle
 * may run it and a restart may run it again.
 */
export async function closeCancelledPullRequests(given: PublishDeps): Promise<CancelledClose[]> {
  const deps: PublishDeps = { ...given, deadlineMs: given.deadlineMs ?? RETRY_DEADLINE_MS };
  const now = deps.now?.() ?? new Date();
  const rows = deps.db
    .prepare(
      `SELECT p.id AS id, p.repo_id AS repo_id, p.number AS number, p.state AS state, t.key AS key
         FROM managed_prs p JOIN tasks t ON t.id = p.task_id
        WHERE t.state = 'CANCELLED' AND p.number IS NOT NULL AND p.state != 'closed'
        ORDER BY p.created_at, p.rowid`,
    )
    .all() as Array<Record<string, unknown>>;

  const closed: CancelledClose[] = [];
  for (const row of rows) {
    const id = String(row['id']);
    const number = row['number'] === null || row['number'] === undefined ? null : Number(row['number']);
    if (number === null) continue;
    // The close is one step of this pull request like any other: the worker that is disclosing
    // the run this cancel interrupted waits for it, and finds the row closed when its turn comes.
    const done = await exclusively(id, () => closeCancelled(deps, id, number, now));
    if (done !== null) closed.push(done);
  }
  return closed;
}

/** Closes the pull request of one cancelled task, as its row stands inside the turn. */
async function closeCancelled(
  deps: PublishDeps,
  id: string,
  number: number,
  now: Date,
): Promise<CancelledClose | null> {
  const row = deps.db
    .prepare(
      `SELECT p.repo_id AS repo_id, p.state AS state, t.key AS key, t.state AS task_state
         FROM managed_prs p JOIN tasks t ON t.id = p.task_id
        WHERE p.id = ?`,
    )
    .get(id) as Record<string, unknown> | undefined;
  // Nothing is left to do for a row another step has already moved: a pull request the cycle
  // closed is not closed twice, and one whose task came back is not closed at all.
  if (row === undefined) return null;
  const key = String(row['key']);
  if (String(row['task_state']) !== 'CANCELLED' || String(row['state']) === 'closed') return null;

  // A pull request that another live task's row holds is that task's too: cancelling one task
  // lets go of its row and leaves the pull request open for the other.
  const shared = deps.db
    .prepare(
      `SELECT 1 AS found
         FROM managed_prs p JOIN tasks t ON t.id = p.task_id
        WHERE p.repo_id = ? AND p.number = ? AND p.id != ? AND t.state NOT IN ('COMPLETED', 'CANCELLED')
        LIMIT 1`,
    )
    .get(String(row['repo_id']), number, id) as Record<string, unknown> | undefined;
  if (shared !== undefined) {
    deps.db.prepare("UPDATE managed_prs SET state = 'closed' WHERE id = ?").run(id);
    return { key, number, kind: 'already-closed', cause: 'the pull request is used by another live task and stays open' };
  }

  const repo = repoOf(deps.db, String(row['repo_id']));
  if (repo === undefined) {
    return { key, number, kind: 'failed', cause: 'the repo the pull request belongs to is gone' };
  }
  const ready = apiFor(deps, repo);
  if ('paused' in ready) return { key, number, kind: 'paused', cause: ready.paused };

  const result = await closePull(ready.api, number);
  if (!result.ok) {
    return {
      key,
      number,
      kind: result.kind === 'unauthenticated' ? 'unauthenticated' : 'failed',
      cause: result.cause,
    };
  }
  deps.db.prepare("UPDATE managed_prs SET state = 'closed' WHERE id = ?").run(id);
  note(deps, 'pr.closed', { repo: repo.id, number, task: key, now: now.toISOString() });
  return { key, number, kind: result.closed ? 'closed' : 'already-closed' };
}
