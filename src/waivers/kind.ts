/**
 * Granting and revoking a waiver: the two owner decisions a failing gate can be answered with.
 *
 * A waiver is the owner accepting one gate's failure for one task or one pull request: the gate
 * a config approval could otherwise settle, or a test the change weakened. What the owner is
 * shown is the gate, the change it is about, the evidence rows that failed, why it is given, the
 * risk accepted, and how long it lasts — the config's `waiver_days`, or fourteen days.
 *
 * The expiry is counted from the commit, not from the moment the owner was shown the decision: a
 * document carrying an absolute time would change between the challenge and the commit, so a
 * slow owner would be refused for being slow. The stored row keeps `created_at` and the decision
 * id, which is what says when it was granted and by which route.
 *
 * A waiver names one gate and nothing else: approving a config version does not waive the
 * weakened test, and a path nobody allowed or a check that failed is the change's own to fix, so
 * those gates are refused here rather than waived into a pass.
 */
import type { DatabaseSync } from 'node:sqlite';
import { approvedConfig } from '../config/approved.ts';
import { DEFAULT_WAIVER_DAYS, MAX_WAIVER_DAYS, MIN_WAIVER_DAYS } from '../config/model.ts';
import { refusedError, usageError } from '../core/errors.ts';
import { appendEvent } from '../core/events.ts';
import type { CommittedDecision, DecisionEnv, DecisionKind, DecisionValues } from '../decisions/kinds.ts';
import { ulid } from '../store/id.ts';
import { findTaskById, loadTask, type TaskRow } from '../tasks/store.ts';
import { findWaiver, WAIVABLE_GATES, waiverStateOf } from './live.ts';
import { WAIVER_GRANT_KIND, WAIVER_REVOKE_KIND } from './names.ts';

const DAY_MS = 86_400_000;

/** One pull request of one repo, as a waiver names it. */
interface WaiverPr {
  readonly id: string;
  readonly number: number | null;
  readonly task: TaskRow | undefined;
}

function textOf(input: DecisionValues, key: string): string | undefined {
  const value = input[key];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function numberIn(input: DecisionValues, key: string): number | undefined {
  const value = input[key];
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'string' && /^[0-9]+$/.test(value.trim())) return Number(value.trim());
  return undefined;
}

function required(input: DecisionValues, key: string, why: string): string {
  const value = textOf(input, key);
  if (value === undefined) throw usageError(`A waiver needs its ${key}.`, why);
  return value;
}

/** The repo as a person writes it. */
function repoName(db: DatabaseSync, repoId: string): string {
  const row = db.prepare('SELECT gh_owner, gh_name FROM repos WHERE id = ?').get(repoId);
  if (row === undefined) {
    throw refusedError('That repo is not registered with nova.', 'Run "nova repo list" to see the repos there are.');
  }
  const record = row as Record<string, unknown>;
  return `${String(record['gh_owner'])}/${String(record['gh_name'])}`;
}

/** One stored pull request row as a waiver names it. */
function prRowOf(db: DatabaseSync, row: Record<string, unknown>): WaiverPr {
  const taskId = row['task_id'] === null || row['task_id'] === undefined ? undefined : String(row['task_id']);
  return {
    id: String(row['id']),
    number: row['number'] === null || row['number'] === undefined ? null : Number(row['number']),
    task: taskId === undefined ? undefined : findTaskById(db, taskId),
  };
}

/** One pull request by its number in one repo, or a refusal naming it. */
function pullOf(db: DatabaseSync, repoId: string, number: number): WaiverPr {
  const row = db.prepare('SELECT id, number, task_id FROM managed_prs WHERE repo_id = ? AND number = ?').get(repoId, number) as
    | Record<string, unknown>
    | undefined;
  if (row === undefined) {
    throw refusedError(
      `Pull request ${String(number)} of this repo is not one nova knows.`,
      'Run "nova pr list" to see the pull requests of this repo.',
    );
  }
  return prRowOf(db, row);
}

/** One pull request by its row id, or undefined when the row is gone. */
function pullById(db: DatabaseSync, prId: string): WaiverPr | undefined {
  const row = db.prepare('SELECT id, number, task_id FROM managed_prs WHERE id = ?').get(prId) as
    | Record<string, unknown>
    | undefined;
  return row === undefined ? undefined : prRowOf(db, row);
}

/** What one waiver is about: a task, a pull request, or the pull request a task was submitted to. */
interface WaiverTarget {
  readonly repo_id: string;
  readonly repo: string;
  readonly task: TaskRow | undefined;
  readonly pr: WaiverPr | undefined;
}

/**
 * The subject a waiver grant is about, read from the input the command shaped.
 *
 * A task is named by its key and brings the pull request it was submitted to, so a waiver of a
 * task applies to the run that judged it. A pull request that is no task is named by its number
 * and the repo it is on, the same way a config approval names one.
 */
function targetOf(db: DatabaseSync, input: DecisionValues): WaiverTarget {
  const key = textOf(input, 'task');
  const number = numberIn(input, 'pr');
  if (key !== undefined && number !== undefined) {
    throw usageError('A waiver is about one task or one pull request, not both.', 'Pass --task <key> or --pr <n>.');
  }

  if (key !== undefined) {
    const task = loadTask(db, key);
    const pr = task.pr_id === null ? undefined : pullById(db, task.pr_id);
    return { repo_id: task.repo_id, repo: repoName(db, task.repo_id), task, pr };
  }

  if (number !== undefined) {
    const repoId = textOf(input, 'repo');
    if (repoId === undefined) {
      throw refusedError(
        'A waiver named by pull request needs the repo that pull request is on.',
        "Run it in the repo's own folder, or name the repo with --repo.",
      );
    }
    const pr = pullOf(db, repoId, number);
    return { repo_id: repoId, repo: repoName(db, repoId), task: pr.task, pr };
  }

  throw usageError(
    'A waiver names the task or the pull request it is about.',
    'Pass --task <key> or --pr <n> with the gate you are waiving.',
  );
}

/**
 * The gate a waiver names, or a refusal saying why this one cannot be waived.
 *
 * The two gates an owner can pass are the ones with no agent-side fix: a config version that is
 * not the approved one, and a test the change weakened. A path nobody allowed, a check that
 * failed and a merge that could not be made are the change's own to fix.
 */
function gateOf(input: DecisionValues): string {
  const gate = required(input, 'gate', 'Name the gate the waiver is about, such as config-change.');
  if (!WAIVABLE_GATES.includes(gate)) {
    throw refusedError(
      `The "${gate}" gate cannot be waived: ${WAIVABLE_GATES.join(' and ')} are the gates an owner decision passes.`,
      'Fix what that gate refused — an allowed path, a failing check, a conflicted merge — and submit again.',
    );
  }
  return gate;
}

/** How long a waiver lasts, and where that number came from. */
function daysOf(db: DatabaseSync, env: DecisionEnv, target: WaiverTarget, input: DecisionValues): { days: number; source: string } {
  const named = numberIn(input, 'days');
  if (named !== undefined) {
    if (named < MIN_WAIVER_DAYS || named > MAX_WAIVER_DAYS) {
      throw refusedError(
        `A waiver lasts from ${String(MIN_WAIVER_DAYS)} to ${String(MAX_WAIVER_DAYS)} days; ${String(named)} is outside that.`,
        'Pass --days with a whole number of days in that range.',
      );
    }
    return { days: named, source: 'named on the command' };
  }
  const approved = approvedConfig(db, env, target.repo_id);
  if (approved === undefined) {
    return { days: DEFAULT_WAIVER_DAYS, source: `the default, as no nova.yaml version is approved` };
  }
  return {
    days: approved.config.waiver_days,
    source: `nova.yaml waiver_days of the approved version (${String(approved.config.waiver_days)})`,
  };
}

/** The evidence rows the gate failed with, in the latest finished run of what this waiver is about. */
function failingEvidence(db: DatabaseSync, target: WaiverTarget, gate: string): string[] {
  if (target.pr === undefined) return [];
  const rows = db
    .prepare(
      `SELECT e.id AS id FROM evidence e
        WHERE e.gate = ? AND e.result != 'PASS'
          AND e.run_id = (SELECT r.id FROM runs r
                           WHERE r.pr_id = ? AND r.state = 'done'
                           ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1)
        ORDER BY e.rowid`,
    )
    .all(gate, target.pr.id) as Array<Record<string, unknown>>;
  return rows.map((row) => String(row['id']));
}

/** Everything the owner is shown before granting a waiver. */
export function grantFacts(db: DatabaseSync, _subject: string, input: DecisionValues | undefined, env: DecisionEnv): DecisionValues {
  const values = input ?? {};
  const target = targetOf(db, values);
  const gate = gateOf(values);
  const rationale = required(values, 'rationale', 'Say why this gate may fail for this change.');
  const risk = required(values, 'risk', 'Say what accepting that failure risks.');
  const days = daysOf(db, env, target, values);

  return {
    action: 'grant',
    repo: target.repo,
    repo_id: target.repo_id,
    gate,
    task: target.task?.key ?? null,
    task_id: target.task?.id ?? null,
    pr: target.pr?.number ?? null,
    pr_id: target.pr?.id ?? null,
    failing_evidence: failingEvidence(db, target, gate),
    rationale,
    risk,
    days: days.days,
    days_source: days.source,
    expiry: `${String(days.days)} days after this decision is committed`,
    effect:
      'the gate reads as WAIVED in reports and statuses, its evidence is unchanged, and the task is verified again with the waiver in place',
  };
}

/**
 * Records the waiver, and the event that says when and how it was granted.
 *
 * The expiry is counted from the commit, so the row keeps the time the decision was made beside
 * the decision id. Nothing else is written: the failing evidence keeps the failure it recorded,
 * and the gate reads as WAIVED only where live waivers are joined in.
 */
export function applyWaiverGrant(db: DatabaseSync, decision: CommittedDecision, _env: DecisionEnv): void {
  const id = ulid(decision.at.getTime());
  const days = Number(decision.facts['days'] ?? DEFAULT_WAIVER_DAYS);
  const expiresAt = new Date(decision.at.getTime() + days * DAY_MS).toISOString();
  const taskId = decision.facts['task_id'];
  const prId = decision.facts['pr_id'];

  db.prepare(
    `INSERT INTO waivers (id, gate, task_id, pr_id, rationale, risk, expires_at, decision_id, revoked_decision_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
  ).run(
    id,
    String(decision.facts['gate'] ?? ''),
    taskId === null || taskId === undefined ? null : String(taskId),
    prId === null || prId === undefined ? null : String(prId),
    String(decision.facts['rationale'] ?? ''),
    String(decision.facts['risk'] ?? ''),
    expiresAt,
    decision.id,
    decision.at.toISOString(),
  );

  appendEvent(db, {
    actor: 'owner',
    route: decision.route,
    type: 'waiver.granted',
    subject: decision.subject,
    data: {
      waiver: id,
      gate: decision.facts['gate'] ?? null,
      task: decision.facts['task'] ?? null,
      pr: decision.facts['pr'] ?? null,
      expires_at: expiresAt,
      decision_id: decision.id,
    },
    at: decision.at.toISOString(),
    now: decision.at,
  });
}

/** Everything the owner is shown before revoking one waiver. */
function revokeFacts(db: DatabaseSync, id: string): DecisionValues {
  const waiver = findWaiver(db, id);
  if (waiver === undefined) {
    throw refusedError(`No waiver has id ${id}.`, 'Run "nova waiver list" to see the waivers there are.');
  }
  if (waiver.revoked_decision_id !== null) {
    throw refusedError(
      `Waiver ${waiver.id} was already revoked.`,
      'A revoked waiver stays revoked; grant a new one if it is needed again.',
    );
  }
  const task = waiver.task_id === null ? undefined : findTaskById(db, waiver.task_id);
  const repoId = task?.repo_id ?? repoIdOfPr(db, waiver.pr_id);
  const pr =
    waiver.pr_id === null
      ? null
      : (db.prepare('SELECT number FROM managed_prs WHERE id = ?').get(waiver.pr_id) as Record<string, unknown> | undefined)?.['number'];

  return {
    action: 'revoke',
    waiver: waiver.id,
    gate: waiver.gate,
    repo: repoId === null ? '' : repoName(db, repoId),
    task: task?.key ?? null,
    pr: pr === null || pr === undefined ? null : Number(pr),
    rationale: waiver.rationale,
    risk: waiver.risk,
    expires_at: waiver.expires_at,
    state: waiverStateOf(waiver, new Date()),
    effect: 'the gate keeps failing in every report and status from now on, and the task is verified again without it',
  };
}

/** The repo of one pull request row, or null when the row is gone. */
function repoIdOfPr(db: DatabaseSync, prId: string | null): string | null {
  if (prId === null) return null;
  const row = db.prepare('SELECT repo_id FROM managed_prs WHERE id = ?').get(prId) as Record<string, unknown> | undefined;
  return row === undefined ? null : String(row['repo_id']);
}

/** Records the revocation, so the gate fails again wherever the waiver was counted. */
export function applyWaiverRevoke(db: DatabaseSync, decision: CommittedDecision, _env: DecisionEnv): void {
  const id = String(decision.facts['waiver'] ?? '');
  const written = db
    .prepare('UPDATE waivers SET revoked_decision_id = ? WHERE id = ? AND revoked_decision_id IS NULL')
    .run(decision.id, id);
  if (Number(written.changes) !== 1) {
    throw refusedError(`Waiver ${id} was already revoked.`, 'A revoked waiver stays revoked.');
  }
  appendEvent(db, {
    actor: 'owner',
    route: decision.route,
    type: 'waiver.revoked',
    subject: decision.subject,
    data: { waiver: id, gate: decision.facts['gate'] ?? null, decision_id: decision.id },
    at: decision.at.toISOString(),
    now: decision.at,
  });
}

export const waiverGrantKind: DecisionKind = {
  name: WAIVER_GRANT_KIND,
  facts: (db, subject, input, env) => grantFacts(db, subject, input, env),
  effect: (db, decision, env) => applyWaiverGrant(db, decision, env),
};

export const waiverRevokeKind: DecisionKind = {
  name: WAIVER_REVOKE_KIND,
  facts: (db, subject) => revokeFacts(db, subject),
  effect: (db, decision, env) => applyWaiverRevoke(db, decision, env),
};
