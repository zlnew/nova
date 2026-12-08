/**
 * Turning what a run observed into evidence, and an outcome the task can act on.
 *
 * Evidence is the record of a judgement: one row per gate and per check, holding the command
 * that ran, its exit code, what it found, the bytes it left, the tests a declared report named —
 * each linked to the criteria of the task's requirements — and the merges and digests it was
 * about. It is written once, by the service, and never changed: the schema refuses an update and
 * a delete, and the run columns that say what was judged are frozen as soon as a row of its
 * evidence exists. The state and the outcome stay writable, so a run whose evidence landed but
 * whose outcome did not can still be settled from its own rows.
 *
 * Everything a run's evidence is about commits together: the evidence, the outcome, the run's
 * verdict and the task's move. A settled run whose head, approved config or task moved while it
 * ran writes nothing at all — its outcome is dropped, the task returns to SUBMITTED, and the
 * head that is on the pull request now gets a run of its own. That is what keeps a run from
 * moving a task it no longer describes.
 *
 * The outcome follows the gates that exist: a check that failed, timed out or never ran fails
 * its gate, and so does a merge that could not be made. A `code` gate that fails sends the
 * change back to the agent; an `owner` gate that fails asks the owner to decide. The static
 * gates of the owner's config join that list with their own kind, and the outcome keeps
 * following them without another rule here.
 *
 * The order is fixed (FR-205, FR-205.2): a `code` gate that fails is a failed verification, and
 * a task that fails three of them is BLOCKED rather than sent back a third time. Only an `owner`
 * gate failing is NEEDS_APPROVAL, and that decision is not a failed verification, so it uses no
 * retry. A gate a live waiver names reads as WAIVED in the view the outcome judges — the
 * evidence row keeps the failure it recorded — so a run whose every gate passed or was waived
 * verifies, and the same rows say FAIL again once the waiver is revoked or has expired.
 */
import type { DatabaseSync } from 'node:sqlite';
import { approvedVersion } from '../config/approved.ts';
import { faultPoint } from '../core/fault.ts';
import { criteriaFor, linkTests, testsJson, testIdsOf, type ScopedCriterion } from '../reports/index.ts';
import type { BlobStore } from '../store/blobs.ts';
import { withTx } from '../store/db.ts';
import { ulid } from '../store/id.ts';
import { transition } from '../tasks/states.ts';
import { findTaskById, type TaskRow } from '../tasks/store.ts';
import { waivedGates } from '../waivers/live.ts';
import { contentHeadOf } from './content.ts';
import { findManagedPr, findRun, type ManagedPrRow, type RunRow } from './queue.ts';
import type { Artifact, CheckEvidence, MergeOutcome, RunResult } from './types.ts';

/** The four results evidence can hold. WAIVED is a view over live waivers, never a row. */
export type EvidenceResult = 'PASS' | 'FAIL' | 'NOT_RUN' | 'INCONCLUSIVE';

/** One finding of a gate: a path, the line it is about, and what was wrong with it. */
export interface EvidenceFinding {
  readonly file: string;
  /** The line in the judged content, when the finding is about one. */
  readonly line: number | null;
  readonly kind: string;
  readonly text: string;
}

/** One `evidence` row as this module writes it. */
export interface EvidenceRow {
  readonly gate: string;
  readonly check: string | null;
  readonly command: string | null;
  readonly exit_code: number | null;
  readonly result: EvidenceResult;
  readonly findings: readonly EvidenceFinding[];
  /** The per-test results of a check's report, when one was read and parsed. */
  readonly tests_blob: string | null;
  readonly artifacts: readonly Artifact[];
  readonly started_at: string;
  readonly ended_at: string;
}

/**
 * A gate's result as a reader sees it: the four it recorded, or WAIVED when a live waiver names
 * it. WAIVED is only ever a view (FR-404.3, FR-409.2): no evidence row holds it.
 */
export type ViewResult = EvidenceResult | 'WAIVED';

/**
 * One gate as the outcome reads it.
 *
 * `kind` says who can answer a failure: `code` sends the change back to the agent, `owner` asks
 * the owner to decide. A gate that did not run is not a pass.
 */
export interface GateVerdict {
  readonly gate: string;
  readonly kind: 'code' | 'owner';
  readonly result: ViewResult;
  readonly summary: string;
}

/**
 * The same gates with the ones a live waiver names shown as WAIVED.
 *
 * Only a gate that did not pass is shown that way: a waiver says what the owner accepted, so it
 * never turns a failing row into a pass, and it never rewrites a row that passed. The evidence
 * itself is not touched (FR-409.2).
 */
export function waivedVerdicts(verdicts: readonly GateVerdict[], gates: ReadonlySet<string>): GateVerdict[] {
  return verdicts.map((verdict) =>
    verdict.result !== 'PASS' && gates.has(verdict.gate) ? { ...verdict, result: 'WAIVED' } : verdict,
  );
}

/**
 * Who can answer a static gate's failure.
 *
 * A path nobody allowed is the change's to fix, so it goes back to the agent. A config version
 * the owner has not approved, a file a check declares, or a test the change weakened is the
 * owner's to decide: approve the version from the run, waive the gate, or request changes.
 */
const STATIC_GATE_KINDS: Readonly<Record<string, 'code' | 'owner'>> = {
  'allowed-paths': 'code',
  'config-change': 'owner',
  'test-integrity': 'owner',
};

/** How many conflicting paths one summary names before it says how many are left. */
const SUMMARY_PATHS = 5;

/** The longest summary one gate reports. */
const SUMMARY_CHARS = 500;

function bounded(text: string): string {
  return text.length > SUMMARY_CHARS ? `${text.slice(0, SUMMARY_CHARS - 3)}...` : text;
}

/** `a, b and 3 more`, bounded. */
function pathsText(paths: readonly string[]): string {
  const shown = paths.slice(0, SUMMARY_PATHS);
  const rest = paths.length - shown.length;
  return rest > 0 ? `${shown.join(', ')} and ${String(rest)} more` : shown.join(', ');
}

/** What one check came to, in the words a failure summary uses. */
function resultWord(result: EvidenceResult): string {
  switch (result) {
    case 'PASS':
      return 'passed';
    case 'FAIL':
      return 'failed';
    case 'NOT_RUN':
      return 'did not run';
    case 'INCONCLUSIVE':
      return 'was inconclusive';
  }
}

/** What one check came to, in the words a failure summary uses. */
function checkSummary(check: CheckEvidence): string {
  const code = check.exit_code === null ? '' : ` (exit code ${String(check.exit_code)})`;
  const notes = check.notes.length === 0 ? '' : `: ${check.notes.join('; ')}`;
  return `${check.check} ${resultWord(check.result)}${code}${notes}`;
}

function worst(results: readonly EvidenceResult[]): EvidenceResult {
  if (results.includes('FAIL')) return 'FAIL';
  if (results.includes('INCONCLUSIVE')) return 'INCONCLUSIVE';
  if (results.includes('NOT_RUN')) return 'NOT_RUN';
  return 'PASS';
}

/**
 * The checks a criterion's Verify pointers allow, or null when any check may prove it.
 *
 * `auto` lets every check, and so does a pointer that names a test id: the check that reports
 * that test is the one that proves the criterion. A `check:<name>` narrows it to the checks it
 * names, and a criterion proven only by a manual step or an exit test is linked by no check. So
 * is one that writes no pointer at all: it names no test, so no result can be said to cover it.
 */
function checksOf(pointers: readonly string[]): readonly string[] | null {
  if (pointers.includes('auto')) return null;
  const checks: string[] = [];
  for (const pointer of pointers) {
    if (!pointer.startsWith('check:')) continue;
    const name = pointer.slice('check:'.length).trim();
    if (name !== '') checks.push(name);
  }
  if (checks.length > 0) return checks;
  return pointers.some((pointer) => testIdsOf(pointer).length > 0) ? null : [];
}

/** The Verify pointers stored with one acceptance criterion. */
function pointersOf(text: string): readonly string[] {
  try {
    const parsed: unknown = JSON.parse(text);
    if (Array.isArray(parsed)) return parsed.filter((pointer): pointer is string => typeof pointer === 'string');
  } catch {
    // A row that cannot be read declares no pointer; the approval that wrote it did check.
  }
  return [];
}

/**
 * The criteria the run's task cites, read from the spec versions the run was judged against.
 *
 * A criterion is only read when the version it belongs to holds the digest the run recorded for
 * its path, so a spec approved after the run was queued cannot decide what its results prove.
 * Only the requirements the task cites are read, and only a criterion whose pointers let a check
 * prove it can be linked from that check's results.
 */
export function criteriaOf(db: DatabaseSync, repoId: string, run: RunRow, task: TaskRow | null): ScopedCriterion[] {
  // A pull request that belongs to no task cites nothing, so no criterion is read for it: what
  // its checks prove is about the change, and there is no requirement it was opened for.
  if (task === null) return [];
  const digests = [...new Set(Object.values(run.spec_digests))];
  const wanted = new Set(task.req_ids);
  if (digests.length === 0 || wanted.size === 0) return [];

  const rows = db
    .prepare(
      `SELECT s.path AS path, s.digest AS digest, a.ac_id AS ac_id, a.req_id AS req_id, a.verify_json AS verify_json
         FROM acs a JOIN spec_versions s ON s.id = a.spec_version_id
        WHERE s.repo_id = ? AND s.digest IN (${digests.map(() => '?').join(', ')})
        ORDER BY s.path, a.rowid`,
    )
    .all(repoId, ...digests) as Array<Record<string, unknown>>;

  const criteria: ScopedCriterion[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    // The digest has to be the one this run recorded for its own path, not merely one it knew.
    if (run.spec_digests[String(row['path'])] !== String(row['digest'])) continue;
    if (!wanted.has(String(row['req_id']))) continue;
    const id = String(row['ac_id']);
    if (seen.has(id)) continue;
    seen.add(id);
    const pointers = pointersOf(String(row['verify_json'] ?? '[]'));
    criteria.push({ id, test_ids: pointers.flatMap((pointer) => testIdsOf(pointer)), checks: checksOf(pointers) });
  }
  return criteria;
}

/**
 * The digest of one check's per-test JSON, or null when the check declared no report.
 *
 * The tests are linked here because this is the only place both the results and the spec version
 * the run was judged against are at hand; the bytes go to the blob store, and the row holds only
 * the sha256 of them.
 *
 * A report that was not read whole — cut by a bound, malformed, ended between two lines, or
 * holding a package that did not build — says nothing about what it did not reach. A test it did
 * name as passed is therefore stored without criteria, because a criterion proven only by a test
 * the cut hid would otherwise read as covered. A failure and a skip are about the test that was
 * read, so they keep theirs.
 */
function testsBlobOf(
  check: CheckEvidence,
  criteria: readonly ScopedCriterion[],
  blobs: BlobStore,
): string | null {
  if (check.tests === null) return null;
  const incomplete = check.tests.problem !== null || check.tests.failed_packages.length > 0;
  const linked = linkTests(check.tests.tests, criteriaFor(criteria, check.check));
  const kept = incomplete ? linked.map((test) => (test.outcome === 'passed' ? { ...test, acs: [] } : test)) : linked;
  return blobs.put(Buffer.from(testsJson(kept), 'utf8'));
}

/**
 * The gate rows and the verdicts of one run.
 *
 * The merge is the first thing that can stop a run; when it conflicts there is no merge result
 * to check, so the only row is the conflict, with the paths git could not decide. A profile
 * with no checks cannot verify anything: its one row says the gate did not run, which is not a
 * pass. Otherwise one row per check, in the order they ran.
 */
export function gateResults(
  result: RunResult,
  blobs: BlobStore,
  criteria: readonly ScopedCriterion[] = [],
): { rows: EvidenceRow[]; verdicts: GateVerdict[] } {
  const staticRows: EvidenceRow[] = (result.gates ?? []).map((gate) => ({
    gate: gate.gate,
    check: null,
    command: null,
    exit_code: null,
    result: gate.result,
    findings: gate.findings,
    tests_blob: null,
    artifacts: [...gate.artifacts],
    started_at: gate.started_at,
    ended_at: gate.ended_at,
  }));
  const staticVerdicts: GateVerdict[] = (result.gates ?? []).map((gate) => ({
    gate: gate.gate,
    kind: STATIC_GATE_KINDS[gate.gate] ?? 'code',
    result: gate.result,
    summary: bounded(gate.summary),
  }));

  if (result.merge !== null && result.merge.kind === 'unrelated') {
    // No path is involved: the finding is about the two histories, so its file is empty.
    const summary = 'the commit shares no history with the target, so nothing it holds would land';
    return {
      rows: [
        ...staticRows,
        {
          gate: 'merge',
          check: null,
          command: null,
          exit_code: null,
          result: 'FAIL',
          findings: [{ file: '', line: null, kind: 'unrelated', text: summary }],
          tests_blob: null,
          artifacts: [],
          started_at: result.started_at,
          ended_at: result.ended_at,
        },
      ],
      verdicts: [...staticVerdicts, { gate: 'merge', kind: 'code', result: 'FAIL', summary }],
    };
  }

  if (result.merge !== null && result.merge.kind === 'conflict') {
    const findings = result.merge.paths.map(
      (path): EvidenceFinding => ({
        file: path,
        line: null,
        kind: 'conflict',
        text: 'the merge could not decide this path',
      }),
    );
    const summary = `the merge conflicts in ${pathsText(result.merge.paths)}`;
    return {
      rows: [
        ...staticRows,
        {
          gate: 'merge',
          check: null,
          command: null,
          exit_code: null,
          result: 'FAIL',
          findings,
          tests_blob: null,
          artifacts: [],
          started_at: result.started_at,
          ended_at: result.ended_at,
        },
      ],
      verdicts: [...staticVerdicts, { gate: 'merge', kind: 'code', result: 'FAIL', summary: bounded(summary) }],
    };
  }

  if (result.checks.length === 0) {
    return {
      rows: [
        ...staticRows,
        {
          gate: 'checks',
          check: null,
          command: null,
          exit_code: null,
          result: 'NOT_RUN',
          findings: [],
          tests_blob: null,
          artifacts: [],
          started_at: result.started_at,
          ended_at: result.ended_at,
        },
      ],
      verdicts: [
        ...staticVerdicts,
        {
          gate: 'checks',
          kind: 'code',
          result: 'NOT_RUN',
          summary: 'no check ran: the profile declares none, so nothing verified this change',
        },
      ],
    };
  }

  const rows: EvidenceRow[] = result.checks.map((check) => ({
    gate: 'checks',
    check: check.check,
    command: check.command,
    exit_code: check.exit_code,
    result: check.result,
    findings: [],
    tests_blob: testsBlobOf(check, criteria, blobs),
    artifacts: [...check.artifacts],
    started_at: check.started_at,
    ended_at: check.ended_at,
  }));
  const failed = result.checks.filter((check) => check.result !== 'PASS');
  const summary =
    failed.length === 0
      ? result.checks.map((check) => check.check).join(', ')
      : failed.map((check) => checkSummary(check)).join('; ');

  return {
    rows: [...staticRows, ...rows],
    verdicts: [
      ...staticVerdicts,
      {
        gate: 'checks',
        kind: 'code',
        result: worst(result.checks.map((check) => check.result)),
        summary: bounded(summary),
      },
    ],
  };
}

/** The outcome word the run and its pull request record. */
export type RunOutcome = 'changes_requested' | 'blocked' | 'failed' | 'needs_approval' | 'review' | 'verified';

export interface Outcome {
  readonly state: 'CHANGES_REQUESTED' | 'BLOCKED' | 'NEEDS_APPROVAL' | 'REVIEW' | 'VERIFIED';
  readonly word: RunOutcome;
  readonly gates: readonly GateVerdict[];
  /** True when this outcome used up one of the task's three retries. */
  readonly counted: boolean;
}

/** How many failed verifications a task gets before it is blocked for the owner (FR-205.2). */
export const MAX_FAILURES = 3;

/**
 * The state a run's gates bring the task to, in the order the run prescribes.
 *
 * Every gate passed or was waived: the run passes, and the profile decides whether the owner
 * still reviews it. Any other gate failed: a `code` gate sends the change back to the agent, and
 * only an `owner` gate asks the owner to decide. A gate that did not run counts as a failure, so
 * an unverifiable change is never reported as verified.
 *
 * A failure a `code` gate caused is one of the task's retries: the third one blocks the task for
 * the owner instead of sending it back (FR-205.2). NEEDS_APPROVAL is the owner's decision to
 * take, not a failed attempt, so it uses no retry (FR-205.1) and leaves the count as it was.
 */
export function outcomeOf(verdicts: readonly GateVerdict[], ownerReview: boolean, failures = 0, noTask = false): Outcome {
  const failed = verdicts.filter((verdict) => verdict.result !== 'PASS' && verdict.result !== 'WAIVED');
  if (failed.length === 0) {
    return ownerReview
      ? { state: 'REVIEW', word: 'review', gates: verdicts, counted: false }
      : { state: 'VERIFIED', word: 'verified', gates: verdicts, counted: false };
  }
  if (failed.some((verdict) => verdict.kind === 'code')) {
    // A pull request that belongs to no task has no retries and no BLOCKED: a failing change is
    // `failed`, and the next head or the next target tip judges it again (C§10, FR-408.2).
    if (noTask) return { state: 'CHANGES_REQUESTED', word: 'failed', gates: verdicts, counted: false };
    return failures + 1 >= MAX_FAILURES
      ? { state: 'BLOCKED', word: 'blocked', gates: verdicts, counted: true }
      : { state: 'CHANGES_REQUESTED', word: 'changes_requested', gates: verdicts, counted: true };
  }
  return { state: 'NEEDS_APPROVAL', word: 'needs_approval', gates: verdicts, counted: false };
}

/**
 * The outcome a passing run comes to once an accepted review of the same content is honoured.
 *
 * The owner gate is about content, not about a commit: an acceptance stays valid while the
 * content the pull request holds is the content they accepted, so a run repeated after the target
 * moved verifies rather than asking again (FR-410.3). Anything but a review is left as it is, so
 * this cannot turn a failure into a pass.
 */
export function outcomeWithReview(outcome: Outcome, covered: boolean): Outcome {
  return outcome.state === 'REVIEW' && covered ? { ...outcome, state: 'VERIFIED', word: 'verified' } : outcome;
}

export interface FinishInput {
  readonly run_id: string;
  readonly result: RunResult;
  /** The approved config version's digest the run used. */
  readonly config_digest: string;
  readonly spec_digests: Readonly<Record<string, string>>;
  /** The blob store the per-test JSON is filed in, under the digest the row records. */
  readonly blobs: BlobStore;
  readonly owner_review: boolean;
  readonly now: Date;
  /** True when the service is stopping: the run goes back to the queue instead of being judged. */
  readonly aborted: boolean;
}

/** What settling a run did. */
export type FinishResult =
  | { readonly kind: 'done'; readonly task: string; readonly outcome: RunOutcome }
  | { readonly kind: 'requeued'; readonly task: string }
  | { readonly kind: 'interrupted'; readonly task: string; readonly cause: string }
  /** The run could not reach a merge result once too often; the task waits for the owner. */
  | { readonly kind: 'blocked'; readonly task: string; readonly cause: string; readonly attempts: number }
  | { readonly kind: 'dropped'; readonly reason: string };

/**
 * How many times a run of one head may end without reaching a merge result.
 *
 * A failure to fetch, check out or merge is not a verdict about the change, so the run is tried
 * again — but the same head failing the same way forever is a folder the owner has to look at,
 * not something to retry on every poll cycle. Past this many the run ends undecided and its task
 * is blocked for the owner instead of being queued once more.
 */
export const MAX_UNREACHED_ATTEMPTS = 5;

/**
 * Settles one running run: evidence, outcome, run row and task state, in one transaction.
 *
 * A stop re-queues the run untouched; a run that never reached a merge result is interrupted
 * and its cause is logged, never stored as a verdict. Before anything is written, the run is
 * compared with what it was about: a task that moved, a head that moved and an approved config
 * that moved all drop the outcome, so nothing is recorded that no longer describes the pull
 * request.
 */
export function finishRun(db: DatabaseSync, input: FinishInput): FinishResult {
  return withTx(db, (tx) => settle(tx, input));
}

function settle(db: DatabaseSync, input: FinishInput): FinishResult {
  const run = findRun(db, input.run_id);
  if (run === undefined) return { kind: 'dropped', reason: 'the run is gone' };
  if (run.state !== 'running') return { kind: 'dropped', reason: `the run is ${run.state}` };

  const pr = findManagedPr(db, run.pr_id);
  if (pr === undefined) {
    db.prepare("UPDATE runs SET state = 'interrupted' WHERE id = ? AND state = 'running'").run(run.id);
    return { kind: 'dropped', reason: 'its pull request is gone' };
  }
  const task = pr.task_id === null ? null : (findTaskById(db, pr.task_id) ?? null);
  const key = task?.key ?? '';

  if (input.aborted) {
    requeue(db, run, task, pr);
    return { kind: 'requeued', task: key };
  }

  if (input.result.failure !== null) {
    // A run that never reached a merge result decided nothing, so its task goes back to where it
    // came from — until the same head has failed that way too often to be worth another try.
    const attempts = unreachedAttempts(db, run) + 1;
    if (attempts >= MAX_UNREACHED_ATTEMPTS) {
      block(db, run, task, pr, input.result.failure, attempts, input.now);
      return { kind: 'blocked', task: key, cause: input.result.failure, attempts };
    }
    interrupt(db, run, task, pr, input.result.failure, input.now);
    return { kind: 'interrupted', task: key, cause: input.result.failure };
  }

  const moved = movedSince(db, run, pr, task, input);
  if (moved !== null) {
    interrupt(db, run, task, pr, moved, input.now);
    return { kind: 'dropped', reason: moved };
  }
  // `movedSince` answered null only where the pull request still waits for this run.
  const waiting = task;

  // What the gates came to, as the reader sees it: a gate a live waiver names reads as WAIVED,
  // and its evidence row keeps the failure it recorded.
  const judged = gateResults(input.result, input.blobs, criteriaOf(db, pr.repo_id, run, waiting));
  const waived = waivedGates(db, { task_id: waiting?.id ?? null, pr_id: pr.id }, input.now);
  const verdicts = waivedVerdicts(judged.verdicts, waived);
  const rows = judged.rows;
  // A review is bound to the content of the pull request, so a run of content the owner already
  // accepted passes the owner gate without asking them again.
  const content = contentHeadOf(db, pr.id, run.head);
  const covered = pr.review_head !== null && contentHeadOf(db, pr.id, pr.review_head) === content;
  const outcome = outcomeWithReview(outcomeOf(verdicts, input.owner_review, waiting?.failures ?? 0, waiting === null), covered);

  // The judged columns are written before the evidence that freezes them, and the state and
  // outcome after it, so the row never holds a verdict its own evidence cannot explain.
  const judgedRun = db
    .prepare(
      "UPDATE runs SET target_tip = ?, merge_result = ?, merge_tree = ? WHERE id = ? AND state = 'running'",
    )
    .run(
      input.result.target_tip,
      mergeCommitOf(input.result.merge),
      mergeTreeOf(input.result.merge),
      run.id,
    );
  if (Number(judgedRun.changes) !== 1) return { kind: 'dropped', reason: 'the run moved while it was being settled' };

  const insert = db.prepare(
    `INSERT INTO evidence (id, run_id, gate, check_name, command, exit_code, result, findings_json,
                           tests_blob, artifacts_json, started_at, ended_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const row of rows) {
    insert.run(
      ulid(input.now.getTime()),
      run.id,
      row.gate,
      row.check,
      row.command,
      row.exit_code,
      row.result,
      JSON.stringify(row.findings),
      row.tests_blob,
      JSON.stringify(row.artifacts.map((artifact) => ({ name: artifact.name, sha256: artifact.digest, bytes: artifact.bytes }))),
      row.started_at,
      row.ended_at,
      input.now.toISOString(),
    );
  }

  // The evidence rows are written and the outcome is not: a stop here is row 9 of the recovery
  // table. Nothing of it is kept — the rows and the outcome are one transaction — so the run is
  // settled again from a full state rather than from half of one.
  faultPoint('K09');

  db.prepare("UPDATE runs SET state = 'done', outcome = ? WHERE id = ?").run(outcome.word, run.id);
  db.prepare('UPDATE managed_prs SET state = ?, content_head = ? WHERE id = ?').run(outcome.word, content, pr.id);

  if (waiting === null) return { kind: 'done', task: '', outcome: outcome.word };

  transition(db, {
    key: waiting.key,
    to: outcome.state,
    by: 'service',
    actor: 'service',
    route: 'service',
    now: input.now,
    data: {
      run: run.id,
      outcome: outcome.word,
      failures: outcome.counted ? waiting.failures + 1 : waiting.failures,
      gates: verdicts.map((verdict) => ({ gate: verdict.gate, result: verdict.result })),
    },
    // A failed verification is one of the task's three; NEEDS_APPROVAL is the owner's to answer
    // and uses none of them (FR-205.1).
    apply: outcome.counted
      ? (inner, current) => {
          inner.prepare('UPDATE tasks SET failures = ? WHERE id = ?').run(current.failures + 1, current.id);
        }
      : undefined,
  });

  return { kind: 'done', task: waiting.key, outcome: outcome.word };
}

/**
 * The merge result a run records, and its tree: null when what the run judged is no merge
 * result at all — a conflict, or a history the target does not share.
 */
function mergeCommitOf(merge: MergeOutcome | null): string | null {
  return merge === null || merge.kind === 'conflict' || merge.kind === 'unrelated' ? null : merge.commit;
}

function mergeTreeOf(merge: MergeOutcome | null): string | null {
  return merge === null || merge.kind === 'conflict' || merge.kind === 'unrelated' ? null : merge.tree;
}

/**
 * What moved under a run that is being settled, or null when it still describes what it judged.
 *
 * The head is the one the pull request holds now, the config is the version that binds now and
 * the task must still be VERIFYING for this run.
 */
function movedSince(
  db: DatabaseSync,
  run: RunRow,
  pr: ManagedPrRow,
  task: TaskRow | null,
  input: FinishInput,
): string | null {
  // A pull request that belongs to no task waits for its run while it is verifying; one that was
  // moved on — merged or closed while the run went — says so and the outcome is dropped.
  if (task === null) {
    if (pr.task_id !== null) return 'its task is gone';
    if (pr.state !== 'verifying') return `the pull request is ${pr.state}`;
  } else {
    if (task.state !== 'VERIFYING') return `its task is ${task.state}`;
  }
  if (pr.head_sha !== run.head) return 'the pull request holds another head';
  const approved = approvedVersion(db, pr.repo_id);
  if (approved === undefined) return 'no config version is approved any more';
  if (approved.digest !== input.config_digest) return 'the approved config changed';
  return null;
}

/** Puts a run and its task back where a stop found them, with nothing judged. */
function requeue(db: DatabaseSync, run: RunRow, task: TaskRow | null, pr: ManagedPrRow): void {
  db.prepare("UPDATE runs SET state = 'queued' WHERE id = ? AND state = 'running'").run(run.id);
  db.prepare("UPDATE managed_prs SET state = 'queued' WHERE id = ? AND state = 'verifying'").run(pr.id);
  if (task === null || task.state !== 'VERIFYING') return;
  transition(db, {
    key: task.key,
    to: 'SUBMITTED',
    by: 'service',
    actor: 'service',
    route: 'service',
    data: { reason: 'the service stopped during the run', run: run.id },
  });
}

/** Ends a run that judged nothing, and returns its task to SUBMITTED when it still waits. */
function interrupt(
  db: DatabaseSync,
  run: RunRow,
  task: TaskRow | null,
  pr: ManagedPrRow,
  cause: string,
  now: Date,
): void {
  db.prepare("UPDATE runs SET state = 'interrupted' WHERE id = ? AND state = 'running'").run(run.id);
  db.prepare("UPDATE managed_prs SET state = 'queued' WHERE id = ? AND state = 'verifying'").run(pr.id);
  if (task === null || task.state !== 'VERIFYING') return;
  transition(db, {
    key: task.key,
    to: 'SUBMITTED',
    by: 'service',
    actor: 'service',
    route: 'service',
    now,
    data: { reason: cause, run: run.id },
  });
}

/**
 * How many runs of this pull request at this head already ended without a merge result, since
 * the owner last unblocked its task.
 *
 * A run that reached nothing wrote no evidence, so a head whose interrupted runs hold none is a
 * head that has never been judged: that is what the retry cap counts, and a new head starts over.
 * An unblock is the owner's answer to the cap, so the runs before it are not counted again.
 */
export function unreachedAttempts(db: DatabaseSync, run: RunRow): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count FROM runs r
        WHERE r.pr_id = ? AND r.head = ? AND r.state = 'interrupted'
          AND NOT EXISTS (SELECT 1 FROM evidence e WHERE e.run_id = r.id)
          AND r.created_at > COALESCE(
            (SELECT MAX(v.at) FROM events v
              WHERE v.type = 'task.transition'
                AND v.subject = (SELECT t.key FROM managed_prs p JOIN tasks t ON t.id = p.task_id WHERE p.id = r.pr_id)
                AND json_extract(v.data_json, '$.from') = 'BLOCKED'
                AND json_extract(v.data_json, '$.to') = 'READY'),
            '')`,
    )
    .get(run.pr_id, run.head) as Record<string, unknown> | undefined;
  return Number(row?.['count'] ?? 0);
}

/**
 * Ends a run that could not reach a merge result once too often, and blocks its task.
 *
 * Nothing was decided about the change, so no evidence is written and no retry is used; the task
 * waits for the owner to look, which is where a folder that cannot be checked out belongs. The
 * cause is kept on the event, so the owner sees what failed rather than that something did.
 */
function block(
  db: DatabaseSync,
  run: RunRow,
  task: TaskRow | null,
  pr: ManagedPrRow,
  cause: string,
  attempts: number,
  now: Date,
): void {
  db.prepare("UPDATE runs SET state = 'interrupted' WHERE id = ? AND state = 'running'").run(run.id);
  // A pull request that belongs to no task has no BLOCKED to wait for: the repeated failure is
  // reported on the row, and the next cycle that finds the head moved judges it again.
  if (task === null) return;
  if (task.state !== 'VERIFYING') return;
  db.prepare("UPDATE managed_prs SET state = 'failed' WHERE id = ?").run(pr.id);
  transition(db, {
    key: task.key,
    to: 'BLOCKED',
    by: 'service',
    actor: 'service',
    route: 'service',
    now,
    data: { reason: `the run reached no merge result in ${String(attempts)} attempts: ${cause}`, run: run.id, attempts },
  });
}

export interface AbandonInput {
  readonly run_id: string;
  /** Why the service could not finish the run, kept as one line. */
  readonly cause: string;
  readonly now: Date;
}

/**
 * Settles a running run the service could not finish, as a last resort.
 *
 * A run that threw before its verdict was written judged nothing, so it becomes interrupted and
 * its task goes back to SUBMITTED: nothing was decided, and the next cycle may try again. It
 * stands alone in its own transaction, because the reason it is called is that the caller's own
 * transaction did not commit. It answers whether the run was still running and is now settled.
 */
export function abandonRun(db: DatabaseSync, input: AbandonInput): boolean {
  return withTx(db, (tx) => {
    const run = findRun(tx, input.run_id);
    if (run === undefined || run.state !== 'running') return false;
    const pr = findManagedPr(tx, run.pr_id);
    if (pr === undefined) {
      tx.prepare("UPDATE runs SET state = 'interrupted' WHERE id = ? AND state = 'running'").run(run.id);
      return true;
    }
    const task = pr.task_id === null ? null : (findTaskById(tx, pr.task_id) ?? null);
    interrupt(tx, run, task, pr, input.cause, input.now);
    return true;
  });
}

/** One gate of a task's last failed run, as the task status and the package report it. */
export interface FailureGate {
  readonly gate: string;
  readonly result: ViewResult;
  readonly summary: string;
}

/** The latest failed verification of a task. */
export interface LastFailure {
  readonly run_id: string;
  readonly gates: readonly FailureGate[];
}

interface EvidenceStored {
  readonly gate: string;
  readonly check: string | null;
  readonly exit_code: number | null;
  readonly result: EvidenceResult;
  readonly findings: readonly EvidenceFinding[];
}

const FAILURE_OUTCOMES = new Set(['changes_requested', 'blocked', 'needs_approval', 'failed']);

/**
 * The last run of one task that failed, with one entry per failing gate.
 *
 * It is read from the stored evidence, never from a package or a claim: the summary an agent
 * sees is the one the service recorded when it judged the commit.
 */
export function lastFailureOf(db: DatabaseSync, taskId: string, now: Date = new Date()): LastFailure | null {
  const rows = db
    .prepare(
      `SELECT r.id AS id, r.outcome AS outcome, r.pr_id AS pr_id FROM runs r JOIN managed_prs p ON p.id = r.pr_id
        WHERE p.task_id = ? AND r.state = 'done' AND r.outcome IS NOT NULL
        ORDER BY r.created_at DESC, r.rowid DESC`,
    )
    .all(taskId) as Array<Record<string, unknown>>;

  for (const candidate of rows) {
    if (!FAILURE_OUTCOMES.has(String(candidate['outcome'] ?? ''))) continue;
    const runId = String(candidate['id']);
    const stored = db.prepare('SELECT * FROM evidence WHERE run_id = ? ORDER BY gate, check_name').all(runId) as Array<
      Record<string, unknown>
    >;
    const failing = stored
      .map((entry) => evidenceOf(entry))
      .filter((entry): entry is EvidenceStored => entry !== null && entry.result !== 'PASS');
    if (failing.length === 0) continue;
    // A gate a live waiver names reads as WAIVED here too, without touching the rows: the
    // status an agent reads says the owner accepted it, not that it passed (FR-409.2).
    const prId = candidate['pr_id'] === null || candidate['pr_id'] === undefined ? null : String(candidate['pr_id']);
    const waived = waivedGates(db, { task_id: taskId, pr_id: prId }, now);
    return { run_id: runId, gates: gatesOf(failing, waived) };
  }
  return null;
}

function evidenceOf(row: Record<string, unknown>): EvidenceStored | null {
  const result = String(row['result']);
  if (result !== 'PASS' && result !== 'FAIL' && result !== 'NOT_RUN' && result !== 'INCONCLUSIVE') return null;
  let findings: EvidenceFinding[] = [];
  try {
    const parsed: unknown = JSON.parse(String(row['findings_json'] ?? '[]'));
    if (Array.isArray(parsed)) findings = parsed as EvidenceFinding[];
  } catch {
    findings = [];
  }
  return {
    gate: String(row['gate']),
    check: row['check_name'] === null || row['check_name'] === undefined ? null : String(row['check_name']),
    exit_code: row['exit_code'] === null || row['exit_code'] === undefined ? null : Number(row['exit_code']),
    result,
    findings,
  };
}

/** One summary per failing gate, in the order the gates ran. */
function gatesOf(failing: readonly EvidenceStored[], waived: ReadonlySet<string> = new Set()): FailureGate[] {
  const byGate = new Map<string, EvidenceStored[]>();
  for (const entry of failing) {
    const group = byGate.get(entry.gate) ?? [];
    group.push(entry);
    byGate.set(entry.gate, group);
  }

  const gates: FailureGate[] = [];
  for (const [gate, entries] of byGate) {
    const parts = entries.map((entry) => {
      if (entry.gate === 'merge') {
        const conflicts = entry.findings.filter((finding) => finding.kind === 'conflict').map((finding) => finding.file);
        if (conflicts.length > 0) return `the merge conflicts in ${pathsText(conflicts)}`;
        const said = entry.findings.map((finding) => finding.text).filter((text) => text !== '');
        return said.length > 0 ? said.join('; ') : 'the merge could not be made';
      }
      // A check is named by itself; a gate that is not the checks gate names itself.
      const name = entry.check ?? entry.gate;
      const code = entry.exit_code === null ? '' : ` (exit code ${String(entry.exit_code)})`;
      return `${name} ${resultWord(entry.result)}${code}`;
    });
    gates.push({
      gate,
      result: waived.has(gate) ? 'WAIVED' : worst(entries.map((entry) => entry.result)),
      summary: bounded(parts.join('; ')),
    });
  }
  return gates;
}
