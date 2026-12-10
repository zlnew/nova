/**
 * The run queue: what is waiting to be verified, who is verifying it, and what a restart does
 * with the rows an interrupted service left behind.
 *
 * A run is one row in `runs`, tied to the pull request whose head and target it is about. A
 * submission queues one, in the same transaction that records the submission, and the service
 * then returns: nothing waits for the checks here. The workers of this module take the queue in
 * turn — as many as the service was started with — and take one run at a time per pull request,
 * so two runs never judge the same head side by side. A newer head cancels a run that has not
 * started yet; a run already going is left to finish and drops its own outcome when the head it
 * judged is no longer the one on the pull request.
 *
 * Taking a run is one transaction with the task's move to VERIFYING and the approved config the
 * run will use, so a claim either happens whole or not at all. The checks are read from the
 * approved bytes, never from the working copy, and their digest is recorded before anything
 * runs.
 *
 * A restart finds what a stop or a crash left: a run still marked running was cut short, so it
 * becomes interrupted and its task returns to SUBMITTED; a task sitting in SUBMITTED with no
 * run waiting for it gets one. Neither is done twice, and neither is done for a task that moved
 * on by itself.
 */
import type { DatabaseSync } from 'node:sqlite';
import { approvedConfig, approvedVersion } from '../config/approved.ts';
import type { Config, ConfigCheck, ConfigProfile } from '../config/model.ts';
import { matchRule, type RuleSelection } from '../config/rules.ts';
import { internalError } from '../core/errors.ts';
import { faultPoint } from '../core/fault.ts';
import type { DecisionEnv } from '../decisions/kinds.ts';
import type { BlobStore } from '../store/blobs.ts';
import { withTx } from '../store/db.ts';
import { ulid } from '../store/id.ts';
import type { StateLayout } from '../service/home.ts';
import type { ServiceLogger } from '../service/log.ts';
import { transition } from '../tasks/states.ts';
import { findTaskById, type TaskRow } from '../tasks/store.ts';
import { runVerification, type GateInputs, type RunResult, type RunnerRepo } from './run.ts';
import { abandonRun, finishRun, type FinishResult } from './evidence.ts';
import type { CheckLimits } from './check.ts';
import { WAIVABLE_GATES, waiverOf, waiverStateOf } from '../waivers/live.ts';
import { publishOutcome, publishSubmission, publishVerifying, PUBLISH_DEADLINE_MS, type PublishDeps, type RunSubject } from '../publish/publish.ts';

/** Every state a run row can hold. */
export type RunState = 'queued' | 'running' | 'done' | 'interrupted' | 'cancelled';

/** One `runs` row, with the JSON column parsed. */
export interface RunRow {
  readonly id: string;
  readonly pr_id: string;
  readonly head: string;
  readonly published: string | null;
  /** The target tip the run judged; null until the run read it. */
  readonly target_tip: string | null;
  readonly merge_result: string | null;
  readonly merge_tree: string | null;
  readonly spec_digests: Readonly<Record<string, string>>;
  readonly config_digest: string;
  readonly state: RunState;
  readonly outcome: string | null;
  readonly created_at: string;
}

/** One `managed_prs` row. `number` is null until GitHub has given the pull request one. */
export interface ManagedPrRow {
  readonly id: string;
  readonly repo_id: string;
  readonly number: number | null;
  readonly source: string;
  readonly target: string;
  readonly task_id: string | null;
  readonly rule_index: number;
  readonly merger: string;
  readonly profile: string;
  readonly method: string;
  readonly state: string;
  readonly head_sha: string | null;
  readonly content_head: string | null;
  readonly review_head: string | null;
  readonly adopted: boolean;
  readonly decision_id: string | null;
  /** The etag the last read of this pull request answered with, so a step may ask it for free. */
  readonly pr_etag: string | null;
  readonly created_at: string;
}

function text(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}

function optionalText(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function digestsOf(value: unknown): Record<string, string> {
  if (typeof value !== 'string' || value === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw internalError('a run row holds spec digests that are not JSON', 'The store is damaged; restore it from a backup.');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw internalError('a run row holds spec digests that are not an object', 'The store is damaged; restore it from a backup.');
  }
  const digests: Record<string, string> = {};
  for (const [path, digest] of Object.entries(parsed as Record<string, unknown>)) digests[path] = String(digest);
  return digests;
}

/** One stored run row as the shape every reader uses. */
export function runOf(row: Record<string, unknown>): RunRow {
  return {
    id: text(row['id']),
    pr_id: text(row['pr_id']),
    head: text(row['head']),
    published: optionalText(row['published']),
    target_tip: optionalText(row['target_tip']),
    merge_result: optionalText(row['merge_result']),
    merge_tree: optionalText(row['merge_tree']),
    spec_digests: digestsOf(row['spec_digests_json']),
    config_digest: text(row['config_digest']),
    state: text(row['state']) as RunState,
    outcome: optionalText(row['outcome']),
    created_at: text(row['created_at']),
  };
}

/** One stored pull request row. */
export function prOf(row: Record<string, unknown>): ManagedPrRow {
  return {
    id: text(row['id']),
    repo_id: text(row['repo_id']),
    number: row['number'] === null || row['number'] === undefined ? null : Number(row['number']),
    source: text(row['source']),
    target: text(row['target']),
    task_id: optionalText(row['task_id']),
    rule_index: Number(row['rule_index']),
    merger: text(row['merger']),
    profile: text(row['profile']),
    method: text(row['method']),
    state: text(row['state']),
    head_sha: optionalText(row['head_sha']),
    content_head: optionalText(row['content_head']),
    review_head: optionalText(row['review_head']),
    adopted: Number(row['adopted']) === 1,
    decision_id: optionalText(row['decision_id']),
    pr_etag: optionalText(row['pr_etag']),
    created_at: text(row['created_at']),
  };
}

/** One run by id, or undefined. */
export function findRun(db: DatabaseSync, id: string): RunRow | undefined {
  const row = db.prepare('SELECT * FROM runs WHERE id = ?').get(id);
  return row === undefined ? undefined : runOf(row as Record<string, unknown>);
}

/** One pull request by id, or undefined. */
export function findManagedPr(db: DatabaseSync, id: string): ManagedPrRow | undefined {
  const row = db.prepare('SELECT * FROM managed_prs WHERE id = ?').get(id);
  return row === undefined ? undefined : prOf(row as Record<string, unknown>);
}

/** One repository as a run needs it, or a refusal when the row is gone. */
function runnerRepo(db: DatabaseSync, repoId: string): RunnerRepo {
  const row = db.prepare('SELECT id, local_path, remote_url FROM repos WHERE id = ?').get(repoId);
  if (row === undefined) {
    throw internalError(`a pull request points at repo ${repoId}, which does not exist`, 'The store is damaged.');
  }
  const record = row as Record<string, unknown>;
  return { id: String(record['id']), clone_path: String(record['local_path']), remote_url: String(record['remote_url']) };
}

/** The digests of the spec versions approved for one repo, as a run records them. */
export function specDigests(db: DatabaseSync, repoId: string): Record<string, string> {
  const rows = db
    .prepare("SELECT path, digest FROM spec_versions WHERE repo_id = ? AND status = 'approved' ORDER BY path")
    .all(repoId) as Array<Record<string, unknown>>;
  const digests: Record<string, string> = {};
  for (const row of rows) digests[String(row['path'])] = String(row['digest']);
  return digests;
}

export interface EnqueueInput {
  readonly pr_id: string;
  readonly head: string;
  readonly config_digest: string;
  readonly now: Date;
}

/**
 * Queues one run for one pull request, and cancels the one that had not started yet.
 *
 * A pull request holds at most one waiting run: the newest head is the one worth verifying, so
 * an older queued run is cancelled rather than left to run against a head nobody submitted any
 * more. A run already running is not cancelled here; it drops its own outcome when it finds the
 * head it judged is no longer the one on the pull request.
 */
export function enqueueRun(db: DatabaseSync, input: EnqueueInput): RunRow {
  return withTx(db, (tx) => {
    tx.prepare("UPDATE runs SET state = 'cancelled' WHERE pr_id = ? AND state = 'queued'").run(input.pr_id);
    const id = ulid(input.now.getTime());
    tx.prepare(
      `INSERT INTO runs (id, pr_id, head, target_tip, spec_digests_json, config_digest, state, created_at)
       VALUES (?, ?, ?, NULL, '{}', ?, 'queued', ?)`,
    ).run(id, input.pr_id, input.head, input.config_digest, input.now.toISOString());
    return findRun(tx, id) as RunRow;
  });
}

/** Everything one claimed run needs, read inside the transaction that took it. */
export interface ClaimedRun {
  readonly run: RunRow;
  readonly pr: ManagedPrRow;
  /** The task the pull request belongs to, or null for one that belongs to no task. */
  readonly task: TaskRow | null;
  readonly repo: RunnerRepo;
  readonly config: Config;
  /** The approved config version whose digest the run records. */
  readonly config_digest: string;
  readonly rule: RuleSelection;
  readonly profile: ConfigProfile;
  readonly checks: readonly ConfigCheck[];
  /** What the run's static gates judge: the profile's paths, the task's, and the declared files. */
  readonly gates: GateInputs;
  readonly spec_digests: Readonly<Record<string, string>>;
}

export interface ClaimOptions {
  readonly now: Date;
  readonly env: DecisionEnv;
  /** Called for a queued run that cannot be read at all, and is settled instead of claimed. */
  readonly onProblem?: ((message: string) => void) | undefined;
}

function cancelQueued(db: DatabaseSync, runId: string): void {
  db.prepare("UPDATE runs SET state = 'cancelled' WHERE id = ? AND state = 'queued'").run(runId);
}

/**
 * Takes the next run that may start, or answers null when nothing may.
 *
 * A run is taken only when no other run of the same pull request is running, its task is
 * SUBMITTED, and the pull request still holds the head it was queued for. A queued run that no
 * longer describes its pull request is cancelled and the next one is looked at, rather than
 * judged against something it was not queued for. The task moves to VERIFYING, the approved
 * config that binds now is recorded, and the run becomes running, all in one transaction.
 *
 * A run whose own rows cannot be read — a damaged approved config, a repo row that is gone —
 * is cancelled rather than thrown out of here: it is the row every worker would pick first,
 * so letting that one error escape would keep every other pull request from being judged.
 */
export function claimRun(db: DatabaseSync, options: ClaimOptions): ClaimedRun | null {
  return withTx(db, (tx) => {
    for (;;) {
      const row = tx
        .prepare(
          `SELECT * FROM runs r
            WHERE r.state = 'queued'
              AND NOT EXISTS (SELECT 1 FROM runs o WHERE o.pr_id = r.pr_id AND o.state = 'running')
            ORDER BY r.created_at, r.rowid LIMIT 1`,
        )
        .get();
      if (row === undefined) return null;

      const run = runOf(row as Record<string, unknown>);
      let claimed: ClaimedRun | null;
      try {
        // One savepoint per run, so a run that throws half way leaves nothing behind.
        claimed = withTx(tx, (inner) => claimOne(inner, run, options));
      } catch (error) {
        cancelQueued(tx, run.id);
        options.onProblem?.(`run ${run.id} cannot be read: ${causeOf(error)}`);
        claimed = null;
      }
      if (claimed !== null) return claimed;
    }
  });
}

/** Takes one queued run, or cancels it when there is nothing to judge. */
function claimOne(db: DatabaseSync, run: RunRow, options: ClaimOptions): ClaimedRun | null {
  const pr = findManagedPr(db, run.pr_id);
  if (pr === undefined) {
    cancelQueued(db, run.id);
    return null;
  }
  const task = pr.task_id === null ? null : (findTaskById(db, pr.task_id) ?? null);
  // A task in SUBMITTED waits for its first run of this head; one in NEEDS_APPROVAL waits for the
  // run an owner decision asked for — a waiver, or an approved config version; and one in
  // VERIFIED or REVIEW waits for the run a stale check queued, which judges the same change
  // against the inputs that bind now. A pull request that belongs to no task has no submission:
  // it waits for a run while it is queued, and the stale check re-queues it from any open state.
  // Anything else has moved past what the run was queued for, so the run is cancelled rather
  // than judged against it.
  const waitsForRun =
    task === null
      ? pr.state === 'queued'
      : task.state === 'SUBMITTED' ||
        task.state === 'NEEDS_APPROVAL' ||
        task.state === 'VERIFIED' ||
        task.state === 'REVIEW';
  if ((pr.task_id !== null && task === null) || !waitsForRun || pr.head_sha !== run.head) {
    cancelQueued(db, run.id);
    return null;
  }
  const approved = approvedConfig(db, options.env, pr.repo_id);
  if (approved === undefined) {
    cancelQueued(db, run.id);
    return null;
  }
  const rule = matchRule(approved.config, pr.source, pr.target);
  const profile = approved.config.profiles[rule.profile];
  if (profile === undefined) {
    cancelQueued(db, run.id);
    return null;
  }
  const checks: ConfigCheck[] = [];
  for (const name of profile.checks) {
    const check = approved.config.checks[name];
    if (check !== undefined) checks.push(check);
  }
  // The gates of this run are read from the approved config the run records, so a config
  // approved after it was queued cannot change what it judges.
  const files: string[] = [];
  for (const check of checks) {
    for (const file of check.files) if (!files.includes(file)) files.push(file);
  }
  const gates: GateInputs = {
    config_digest: approved.version.digest,
    allowed_paths: profile.allowed_paths === null ? [] : [...profile.allowed_paths],
    task_allowed_paths: task === null ? [] : [...task.allowed_paths],
    check_files: files,
    test_patterns: { ...profile.test_patterns },
  };
  const digests = specDigests(db, pr.repo_id);
  const repo = runnerRepo(db, pr.repo_id);

  const written = db
    .prepare("UPDATE runs SET state = 'running', config_digest = ?, spec_digests_json = ? WHERE id = ? AND state = 'queued'")
    .run(approved.version.digest, JSON.stringify(digests), run.id);
  if (Number(written.changes) !== 1) return null;

  db.prepare("UPDATE managed_prs SET state = 'verifying', profile = ? WHERE id = ?").run(rule.profile, pr.id);
  if (task !== null) {
    transition(db, {
      key: task.key,
      to: 'VERIFYING',
      by: 'service',
      actor: 'service',
      route: 'service',
      now: options.now,
      data: { run: run.id },
    });
  }

  return {
    run: { ...(findRun(db, run.id) as RunRow) },
    pr,
    task,
    repo,
    config: approved.config,
    config_digest: approved.version.digest,
    rule,
    profile,
    checks,
    gates,
    spec_digests: digests,
  };
}

export interface RunRecoveryOptions {
  readonly env: DecisionEnv;
  readonly now: Date;
  /** Called for a run or task recovery could not settle; the rest is still recovered. */
  readonly onProblem?: ((message: string) => void) | undefined;
}

export interface RunRecovery {
  /** Runs that were running and are now interrupted. */
  readonly interrupted: readonly string[];
  /** Tasks that were SUBMITTED with nothing queued, and now have a run. */
  readonly queued: readonly string[];
}

/**
 * Settles what a stop or a crash left in the run rows.
 *
 * A run still marked running is one no process is working on any more: it becomes interrupted
 * and its task goes back to SUBMITTED, because the outcome it would have had was never written.
 * A task in SUBMITTED with no run waiting for it then gets one, which is also how an
 * interrupted run is tried again — at the next start, or at the next poll cycle, never in a
 * tight loop.
 */
export function recoverRuns(db: DatabaseSync, options: RunRecoveryOptions): RunRecovery {
  const interrupted: string[] = [];
  for (const row of db.prepare("SELECT * FROM runs WHERE state = 'running' ORDER BY created_at, rowid").all()) {
    const run = runOf(row as Record<string, unknown>);
    try {
      withTx(db, (tx) => {
        const written = tx.prepare("UPDATE runs SET state = 'interrupted' WHERE id = ? AND state = 'running'").run(run.id);
        if (Number(written.changes) !== 1) return;
        const pr = findManagedPr(tx, run.pr_id);
        const task = pr?.task_id === null || pr?.task_id === undefined ? undefined : findTaskById(tx, pr.task_id);
        if (task !== undefined && task.state === 'VERIFYING') {
          transition(tx, {
            key: task.key,
            to: 'SUBMITTED',
            by: 'service',
            actor: 'service',
            route: 'service',
            now: options.now,
            data: { reason: 'the run was cut short', run: run.id },
          });
        }
        interrupted.push(run.id);
      });
    } catch (error) {
      options.onProblem?.(`run ${run.id} could not be interrupted: ${causeOf(error)}`);
    }
  }

  return { interrupted, queued: queueSubmittedTasks(db, options) };
}

/**
 * Queues a run for every task that waits in SUBMITTED with nothing waiting for it.
 *
 * A task whose pull request has no head, or whose repo has no approved config, is left where
 * it is: there is nothing to judge and nothing to judge it with, and a run that would fail the
 * same way every cycle is worse than none.
 */
export function queueSubmittedTasks(db: DatabaseSync, options: RunRecoveryOptions): string[] {
  const rows = db
    .prepare(
      `SELECT t.id AS id, t.key AS key, t.pr_id AS pr_id
         FROM tasks t
        WHERE t.state = 'SUBMITTED' AND t.pr_id IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM runs r JOIN managed_prs p ON p.id = r.pr_id
             WHERE p.task_id = t.id AND r.state IN ('queued', 'running'))
        ORDER BY t.key`,
    )
    .all() as Array<Record<string, unknown>>;

  const queued: string[] = [];
  for (const row of rows) {
    const key = String(row['key']);
    try {
      const pr = findManagedPr(db, String(row['pr_id']));
      if (pr === undefined || pr.head_sha === null) continue;
      const approved = approvedVersion(db, pr.repo_id);
      if (approved === undefined) continue;
      withTx(db, (tx) => {
        enqueueRun(tx, { pr_id: pr.id, head: pr.head_sha as string, config_digest: approved.digest, now: options.now });
      });
      queued.push(key);
    } catch (error) {
      options.onProblem?.(`task ${key} could not be queued: ${causeOf(error)}`);
    }
  }
  return queued;
}

/** What one resume pass found worth verifying again. */
export interface ResumeResult {
  /** The task keys whose run was queued again. */
  readonly resumed: readonly string[];
}

/**
 * Queues a run for every task that waits in NEEDS_APPROVAL for something that has now happened.
 *
 * A task stands in NEEDS_APPROVAL because only `config-change` or `test-integrity` failed, and
 * the two owner decisions that answer that are a waiver and a config approval (FR-205.1). Once
 * either one lands, the same content is worth verifying again: the waiver makes the gate read
 * WAIVED, and the approved version makes the config gate pass. Nothing else moves a task out of
 * NEEDS_APPROVAL, so without this it would wait for a submission that will never come.
 *
 * Only a decision that changed the answer resumes a run: a config version other than the one the
 * run used, and a waiver that names a gate the run failed and that was not already waived when it
 * was settled. A task whose decision changed nothing stays where it is, so a gate that keeps
 * failing cannot be re-run on every poll cycle.
 */
export function resumeNeedsApproval(db: DatabaseSync, options: RunRecoveryOptions): ResumeResult {
  const rows = db
    .prepare(
      `SELECT t.id AS id, t.key AS key, t.state AS state
         FROM tasks t
        WHERE t.state = 'NEEDS_APPROVAL' AND t.pr_id IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM runs r JOIN managed_prs p ON p.id = r.pr_id
             WHERE p.task_id = t.id AND r.state IN ('queued', 'running'))
        ORDER BY t.key`,
    )
    .all() as Array<Record<string, unknown>>;

  const resumed: string[] = [];
  for (const row of rows) {
    const key = String(row['key']);
    try {
      const resumedKey = withTx(db, (tx) => resumeOne(tx, String(row['id']), key, options));
      if (resumedKey !== null) resumed.push(resumedKey);
    } catch (error) {
      options.onProblem?.(`task ${key} could not be queued again: ${causeOf(error)}`);
    }
  }
  return { resumed };
}

/** Queues the run one task in NEEDS_APPROVAL now needs, or answers null when it needs none. */
function resumeOne(db: DatabaseSync, taskId: string, key: string, options: RunRecoveryOptions): string | null {
  const task = findTaskById(db, taskId);
  if (task === undefined || task.pr_id === null) return null;
  const pr = findManagedPr(db, task.pr_id);
  if (pr === undefined || pr.head_sha === null) return null;

  const last = findLastDoneRun(db, pr.id);
  if (last === undefined) return null;
  const approved = approvedVersion(db, pr.repo_id);
  if (approved === undefined) return null;

  if (!answeredSince(db, { key, task_id: task.id, pr_id: pr.id }, last, approved, options.now)) return null;

  enqueueRun(db, { pr_id: pr.id, head: pr.head_sha, config_digest: approved.digest, now: options.now });
  db.prepare("UPDATE managed_prs SET state = 'queued' WHERE id = ?").run(pr.id);
  return key;
}

/** The run of one pull request that last judged it, or undefined when none has finished. */
function findLastDoneRun(db: DatabaseSync, prId: string): RunRow | undefined {
  const row = db
    .prepare(
      `SELECT * FROM runs WHERE pr_id = ? AND state = 'done'
        ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(prId);
  return row === undefined ? undefined : runOf(row as Record<string, unknown>);
}

/**
 * Whether an owner decision answered the failure this run recorded.
 *
 * A config version counts when it is not the one the run used: the run is stale by definition,
 * so the same content is judged against the version that binds now. A live waiver counts when it
 * names a gate this run failed and that gate was not already waived when the run was settled —
 * which is what keeps a task waiting on a second gate from being re-run on every cycle, and what
 * makes the re-run after the first waiver ask the same question once instead of forever.
 */
function answeredSince(
  db: DatabaseSync,
  scope: { readonly key: string; readonly task_id: string; readonly pr_id: string },
  run: RunRow,
  approved: { readonly digest: string },
  now: Date,
): boolean {
  if (approved.digest !== run.config_digest) return true;

  const rows = db
    .prepare(`SELECT * FROM waivers WHERE (task_id = ? OR pr_id = ?) AND revoked_decision_id IS NULL`)
    .all(scope.task_id, scope.pr_id) as Array<Record<string, unknown>>;
  if (rows.length === 0) return false;

  const failed = new Set(
    (
      db.prepare("SELECT DISTINCT gate FROM evidence WHERE run_id = ? AND result != 'PASS'").all(run.id) as Array<
        Record<string, unknown>
      >
    ).map((entry) => String(entry['gate'])),
  );
  const alreadyWaived = settledWaivedGates(db, scope.key, run.id);
  for (const row of rows) {
    const waiver = waiverOf(row);
    if (!WAIVABLE_GATES.includes(waiver.gate)) continue;
    if (waiverStateOf(waiver, now) !== 'live') continue;
    if (!failed.has(waiver.gate) || alreadyWaived.has(waiver.gate)) continue;
    return true;
  }
  return false;
}

/**
 * The gates a run already showed as WAIVED when it was settled.
 *
 * The transition that put the task where it stands records what each gate came to, so a gate the
 * waiver already answered then is not an answer to anything now. A task whose last transition is
 * not this run's names nothing, and is left alone.
 */
function settledWaivedGates(db: DatabaseSync, key: string, runId: string): Set<string> {
  const waived = new Set<string>();
  const row = db
    .prepare("SELECT data_json FROM events WHERE subject = ? AND type = 'task.transition' ORDER BY seq DESC LIMIT 1")
    .get(key) as Record<string, unknown> | undefined;
  if (row === undefined) return waived;
  let data: unknown;
  try {
    data = JSON.parse(String(row['data_json']));
  } catch {
    return waived;
  }
  if (data === null || typeof data !== 'object') return waived;
  const record = data as Record<string, unknown>;
  if (record['run'] !== runId || !Array.isArray(record['gates'])) return waived;
  for (const entry of record['gates']) {
    if (entry === null || typeof entry !== 'object') continue;
    const gate = entry as Record<string, unknown>;
    if (gate['result'] === 'WAIVED') waived.add(String(gate['gate']));
  }
  return waived;
}

function causeOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A promise the workers of the pool wait on, released when work arrives or the pool stops. */
export interface RunSignal {
  /** Releases every worker that is waiting now. */
  wake(): void;
  /** Waits until `timeoutMs` passes or someone wakes the signal. */
  wait(timeoutMs: number): Promise<void>;
}

function createRunSignal(): RunSignal {
  const waiting = new Set<() => void>();
  return {
    wake: () => {
      for (const release of [...waiting]) release();
      waiting.clear();
    },
    wait: (timeoutMs: number) =>
      new Promise<void>((resolve) => {
        let timer: NodeJS.Timeout | null = null;
        const release = (): void => {
          if (timer !== null) clearTimeout(timer);
          waiting.delete(release);
          resolve();
        };
        waiting.add(release);
        timer = setTimeout(release, Math.max(1, timeoutMs));
      }),
  };
}

/** What a run pool reads and where its runs are kept. */
export interface RunPoolOptions {
  readonly db: DatabaseSync;
  readonly log: ServiceLogger;
  readonly layout: StateLayout;
  readonly blobs: BlobStore;
  readonly env: NodeJS.ProcessEnv;
  /** How many runs may go at once. */
  readonly parallel: number;
  /** The approved bytes a run reads its config from. */
  readonly decisions: DecisionEnv;
  readonly now?: (() => Date) | undefined;
  readonly graceMs?: number | undefined;
  readonly limits?: CheckLimits | undefined;
  readonly timeoutMs?: number | undefined;
  /**
   * Where the pull request steps go: the push, the pull request and its status. Absent in a
   * service that was started without them, and the run then judges the change and nothing else.
   */
  readonly publish?: PublishDeps | undefined;
}

export interface RunPool {
  /** Wakes a worker: a run was queued. */
  wake(): void;
  start(): void;
  /** Stops taking work, cancels what is running, and waits for it to settle. */
  stop(): Promise<void>;
}

/** How long a worker waits for work before looking at the queue once more. */
const IDLE_WAIT_MS = 1_000;

/**
 * The longest the disclosure after a run may spend waiting on GitHub.
 *
 * Its verdict is already written when it starts, so a step that gives up here loses nothing: the
 * next cycle discloses what this one did not, every step being idempotent. The bound is what keeps
 * a pause GitHub asked for from holding a worker slot for the length of the pause.
 */
export const AFTER_RUN_DEADLINE_MS = 20_000;

/**
 * The workers that judge the queue.
 *
 * One worker per `--parallel`, each taking one run at a time and none of them blocking the
 * service: the database work happens in short transactions and the long work — git, checks —
 * runs outside them, so an API call is answered while a run is going. Nothing a run does
 * throws out of a worker; a queue that cannot be read is logged and tried again, and the
 * service keeps serving.
 */
export function createRunPool(options: RunPoolOptions): RunPool {
  const signal = createRunSignal();
  const controller = new AbortController();
  const workers: Promise<void>[] = [];
  let started = false;

  const readNow = (): Date => options.now?.() ?? new Date();

  async function worker(): Promise<void> {
    while (!controller.signal.aborted) {
      let claimed: ClaimedRun | null = null;
      try {
        claimed = claimRun(options.db, {
          now: readNow(),
          env: options.decisions,
          onProblem: (cause) => options.log.write({ level: 'error', event: 'run.claim_failed', cause }),
        });
      } catch (error) {
        options.log.write({ level: 'error', event: 'run.claim_failed', cause: causeOf(error) });
        await signal.wait(IDLE_WAIT_MS);
        continue;
      }
      if (claimed === null) {
        await signal.wait(IDLE_WAIT_MS);
        continue;
      }
      // The run row is committed and running, and no check has started: a stop here leaves the
      // state row 1 of the recovery table describes.
      faultPoint('K01');
      await executeRun(options, signal, controller.signal, claimed);
    }
  }

  return {
    wake: () => signal.wake(),
    start: () => {
      if (started) return;
      started = true;
      for (let index = 0; index < Math.max(1, options.parallel); index += 1) workers.push(worker());
    },
    stop: async () => {
      controller.abort();
      // A worker waiting for work has to see the stop; a busy one ends its run first.
      signal.wake();
      await Promise.all(workers);
      workers.length = 0;
      started = false;
    },
  };
}

/** The pull request a run is about, as the publish steps name it. */
function subjectOf(claimed: ClaimedRun): RunSubject {
  return { run: claimed.run, pr: claimed.pr, task: claimed.task };
}

/**
 * Step 0 of a run: the push, the pull request and the status that says the run is queued.
 *
 * Nothing here may fail the run. A repository whose GitHub access is paused is not called at all,
 * a call that cannot land is logged, and the verification goes ahead on what is already in the
 * clone: a GitHub action that could not happen says nothing about the change (FR-702.5).
 */
async function publishBeforeRun(options: RunPoolOptions, claimed: ClaimedRun, abort: AbortSignal): Promise<RunSubject | null> {
  const publish = options.publish;
  if (publish === undefined) return null;
  // The step before a run has a deadline of its own, and it ends when the pool does: a pause
  // GitHub asked for must not hold a worker slot, and a shutdown must not wait it out. What it
  // did not get to is disclosed by the next cycle instead, which is why every step is idempotent.
  const deps = {
    ...publish,
    deadlineMs: PUBLISH_DEADLINE_MS,
    signal: publish.signal === undefined ? abort : AbortSignal.any([publish.signal, abort]),
  } satisfies PublishDeps;
  const subject = subjectOf(claimed);
  try {
    const published = await publishSubmission(deps, subject);
    if (published.kind !== 'published') {
      options.log.write({
        level: published.kind === 'paused' || published.kind === 'unauthenticated' ? 'info' : 'warn',
        event: 'pr.publish_skipped',
        run: claimed.run.id,
        kind: published.kind,
        cause: 'cause' in published ? published.cause : 'result' in published && published.result.kind === 'failed' ? published.result.cause : '',
      });
      return null;
    }
    options.log.write({ level: 'info', event: 'pr.published', run: claimed.run.id, number: published.number });
    const verifying = await publishVerifying(deps, subject);
    if (verifying.kind === 'status' && verifying.result.kind === 'failed') {
      options.log.write({ level: 'warn', event: 'pr.status_failed', run: claimed.run.id, cause: verifying.result.cause });
    }
    return subject;
  } catch (error) {
    options.log.write({ level: 'error', event: 'pr.publish_failed', run: claimed.run.id, cause: causeOf(error) });
    return null;
  }
}

/**
 * The run is settled: the marked section and the status say what its gates came to.
 *
 * A status that could not be posted is logged and never thrown: the run's verdict is already
 * written, and the next cycle tries the status again.
 */
async function publishAfterRun(options: RunPoolOptions, subject: RunSubject, claimed: ClaimedRun, abort: AbortSignal): Promise<void> {
  const publish = options.publish;
  if (publish === undefined) return;
  // The step after a run is bounded like the one before it, and it ends when the pool does: a
  // stop that arrives while GitHub is refusing must not wait out the refusals, and what this
  // step did not get to is disclosed by the next cycle instead.
  const deps = {
    ...publish,
    deadlineMs: AFTER_RUN_DEADLINE_MS,
    signal: publish.signal === undefined ? abort : AbortSignal.any([publish.signal, abort]),
  } satisfies PublishDeps;
  try {
    const settled = await publishOutcome(deps, subject);
    if (settled.kind === 'status' && settled.result.kind === 'failed') {
      options.log.write({ level: 'warn', event: 'pr.status_failed', run: claimed.run.id, cause: settled.result.cause });
    }
  } catch (error) {
    options.log.write({ level: 'error', event: 'pr.settle_failed', run: claimed.run.id, cause: causeOf(error) });
  }
}

/**
 * Settles a run the service could not finish: logged first, then put back in its own
 * transaction.
 *
 * A run that threw before its verdict was written would otherwise stay marked running, and its
 * task with it: the task would sit in VERIFYING and no later run of that pull request could be
 * claimed until a restart. The fallback is deliberately separate, and it is not allowed to
 * throw in turn — a store that cannot even record that gets one more log line and the
 * restart's recovery settles the row.
 */
function abandon(options: RunPoolOptions, claimed: ClaimedRun, event: string, cause: string): void {
  options.log.write({ level: 'error', event, run: claimed.run.id, cause });
  try {
    abandonRun(options.db, { run_id: claimed.run.id, cause, now: readNowOf(options) });
  } catch (error) {
    options.log.write({ level: 'error', event: 'run.abandon_failed', run: claimed.run.id, cause: causeOf(error) });
  }
}

/** The pool's clock, without the pool's state. */
function readNowOf(options: RunPoolOptions): Date {
  return options.now?.() ?? new Date();
}

/**
 * Runs one claimed run and settles it.
 *
 * The verdict is written by `finishRun` in one transaction; nothing before it writes evidence,
 * so a run that a stop cancels, or that cannot reach a merge result, leaves no evidence behind.
 */
async function executeRun(
  options: RunPoolOptions,
  signal: RunSignal,
  abort: AbortSignal,
  claimed: ClaimedRun,
): Promise<void> {
  const published = options.publish === undefined ? null : await publishBeforeRun(options, claimed, abort);
  let result: RunResult | null = null;
  try {
    result = await runVerification(
      {
        run_id: claimed.run.id,
        repo: claimed.repo,
        head: claimed.run.head,
        target: claimed.pr.target,
        checks: claimed.checks,
        gates: claimed.gates,
      },
      {
        layout: options.layout,
        blobs: options.blobs,
        env: options.env,
        signal: abort,
        // The evidence is settled below, in one transaction with the outcome, so the run has
        // nothing to store itself.
        store: () => undefined,
        ...(options.graceMs === undefined ? {} : { graceMs: options.graceMs }),
        ...(options.limits === undefined ? {} : { limits: options.limits }),
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      },
    );
  } catch (error) {
    abandon(options, claimed, 'run.failed', causeOf(error));
    signal.wake();
    return;
  }

  let finished: FinishResult;
  try {
    finished = finishRun(options.db, {
      run_id: claimed.run.id,
      result,
      config_digest: claimed.config_digest,
      spec_digests: claimed.spec_digests,
      blobs: options.blobs,
      owner_review: claimed.profile.owner_review,
      now: options.now?.() ?? new Date(),
      aborted: abort.aborted,
    });
  } catch (error) {
    abandon(options, claimed, 'run.settle_failed', causeOf(error));
    signal.wake();
    return;
  }

  if (published !== null && (finished.kind === 'done' || finished.kind === 'blocked')) {
    await publishAfterRun(options, published, claimed, abort);
  }

  if (result.cleaned === false) {
    options.log.write({
      level: 'warn',
      event: 'run.checkout_left',
      run: claimed.run.id,
      cause: result.cleanup_cause ?? 'the checkout is still there',
    });
  }

  switch (finished.kind) {
    case 'done':
      options.log.write({ level: 'info', event: 'run.finished', run: claimed.run.id, task: finished.task, outcome: finished.outcome });
      break;
    case 'requeued':
      options.log.write({ level: 'info', event: 'run.requeued', run: claimed.run.id, task: finished.task });
      break;
    case 'interrupted':
      options.log.write({ level: 'warn', event: 'run.interrupted', run: claimed.run.id, task: finished.task, cause: finished.cause });
      break;
    case 'blocked':
      options.log.write({
        level: 'warn',
        event: 'run.blocked',
        run: claimed.run.id,
        task: finished.task,
        attempts: finished.attempts,
        cause: finished.cause,
      });
      break;
    case 'dropped':
      options.log.write({ level: 'info', event: 'run.dropped', run: claimed.run.id, reason: finished.reason });
      break;
  }
  // A run that settles may have freed its pull request for the next one queued for it.
  signal.wake();
}
