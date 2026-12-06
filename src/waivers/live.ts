/**
 * Waivers, and the live ones a report or an outcome is read against.
 *
 * A waiver is a row the owner's decision wrote: one gate, the task or the pull request it is
 * about, why it was given, the risk accepted, and when it stops counting. The row is the whole
 * record; nothing here changes evidence, because a waived gate keeps the failing row it wrote.
 * A gate reads as WAIVED only in a view computed by joining the waivers that are live now — not
 * revoked, not expired — so the same rows say FAIL again once the waiver is gone (FR-409.3).
 *
 * Only the gates an agent cannot fix are waivable: a config version the owner has not approved,
 * or a test the change weakened. A path nobody allowed and a check that failed are the change's
 * own to fix, so a waiver may not name them.
 */
import type { DatabaseSync } from 'node:sqlite';

/**
 * The gates an owner decision can pass.
 *
 * These are the gates whose failure has no agent-side fix: the owner approves the config
 * version, or accepts the weakened test. Everything else goes back to the agent.
 */
export const WAIVABLE_GATES: readonly string[] = ['config-change', 'test-integrity'];

/** One `waivers` row. */
export interface WaiverRow {
  readonly id: string;
  readonly gate: string;
  readonly task_id: string | null;
  readonly pr_id: string | null;
  /** Why the owner granted it. */
  readonly rationale: string;
  /** The risk the owner accepted. */
  readonly risk: string;
  readonly expires_at: string;
  readonly decision_id: string;
  /** The revoking decision, or null while nobody revoked it. */
  readonly revoked_decision_id: string | null;
  readonly created_at: string;
}

/** Whether a waiver still counts, and if not, why. */
export type WaiverState = 'live' | 'expired' | 'revoked';

/** One waiver as `nova waiver list` answers it. */
export interface WaiverView extends WaiverRow {
  readonly state: WaiverState;
  /** The task's key, when the waiver names one. */
  readonly task: string | null;
  /** The pull request's number, when the waiver names one. */
  readonly pr: number | null;
  /** How the decision was made: `terminal` or `ui`. */
  readonly route: string;
}

/** What a waiver is about: one task, one pull request, or one of each. */
export interface WaiverScope {
  readonly task_id?: string | null | undefined;
  readonly pr_id?: string | null | undefined;
}

function text(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}

function optionalText(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

/** One stored waiver row. */
export function waiverOf(row: Record<string, unknown>): WaiverRow {
  return {
    id: text(row['id']),
    gate: text(row['gate']),
    task_id: optionalText(row['task_id']),
    pr_id: optionalText(row['pr_id']),
    rationale: text(row['rationale']),
    risk: text(row['risk']),
    expires_at: text(row['expires_at']),
    decision_id: text(row['decision_id']),
    revoked_decision_id: optionalText(row['revoked_decision_id']),
    created_at: text(row['created_at']),
  };
}

/** Whether a waiver counts at `now`: not revoked, and not past its expiry. */
export function waiverStateOf(waiver: WaiverRow, now: Date): WaiverState {
  if (waiver.revoked_decision_id !== null) return 'revoked';
  const expires = Date.parse(waiver.expires_at);
  return Number.isFinite(expires) && expires > now.getTime() ? 'live' : 'expired';
}

/** One waiver by id, or undefined when there is none. */
export function findWaiver(db: DatabaseSync, id: string): WaiverRow | undefined {
  const row = db.prepare('SELECT * FROM waivers WHERE id = ?').get(id.trim());
  return row === undefined ? undefined : waiverOf(row as Record<string, unknown>);
}

/**
 * Every waiver, newest expiry first, or only the ones that count now.
 *
 * The list is a read: it names the task by key and the pull request by number, so the owner
 * reads the same subject the decision showed.
 */
export function listWaivers(db: DatabaseSync, options: { readonly live?: boolean | undefined; readonly now: Date }): WaiverView[] {
  const rows = db
    .prepare(
      `SELECT w.*, t.key AS task_key, p.number AS pr_number, d.route AS route
         FROM waivers w
         LEFT JOIN tasks t ON t.id = w.task_id
         LEFT JOIN managed_prs p ON p.id = w.pr_id
         LEFT JOIN decisions d ON d.id = w.decision_id
        ORDER BY w.created_at, w.rowid`,
    )
    .all() as Array<Record<string, unknown>>;

  const waivers: WaiverView[] = [];
  for (const row of rows) {
    const waiver = waiverOf(row);
    const state = waiverStateOf(waiver, options.now);
    if (options.live === true && state !== 'live') continue;
    waivers.push({
      ...waiver,
      state,
      task: optionalText(row['task_key']),
      pr: row['pr_number'] === null || row['pr_number'] === undefined ? null : Number(row['pr_number']),
      route: text(row['route']),
    });
  }
  return waivers;
}

/**
 * The gates a live waiver names for what a run judged.
 *
 * A run is about a task and the pull request that carries it, so a waiver naming either one
 * applies. A waiver of any other gate, or one that is revoked or expired, names nothing: the
 * gate keeps the result its evidence row recorded.
 */
export function waivedGates(db: DatabaseSync, scope: WaiverScope, now: Date): Set<string> {
  const wanted: string[] = [];
  const params: string[] = [];
  if (scope.task_id !== null && scope.task_id !== undefined) {
    wanted.push('task_id = ?');
    params.push(scope.task_id);
  }
  if (scope.pr_id !== null && scope.pr_id !== undefined) {
    wanted.push('pr_id = ?');
    params.push(scope.pr_id);
  }
  if (wanted.length === 0) return new Set();

  const rows = db
    .prepare(`SELECT * FROM waivers WHERE (${wanted.join(' OR ')})`)
    .all(...params) as Array<Record<string, unknown>>;

  const gates = new Set<string>();
  for (const row of rows) {
    const waiver = waiverOf(row);
    if (!WAIVABLE_GATES.includes(waiver.gate)) continue;
    if (waiverStateOf(waiver, now) !== 'live') continue;
    gates.add(waiver.gate);
  }
  return gates;
}
