/**
 * A decision kind that only tests register.
 *
 * No normal start serves it, so nothing a user runs can reach it. It keeps its own table:
 * `facts` counts the rows, and the effect adds one keyed by the decision id, which is how a
 * test sees that the effect ran inside the decision's transaction and was discarded with it.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { DecisionKind, DecisionValues } from '../../src/decisions/kinds.ts';
import { ulid } from '../../src/store/id.ts';

export const PROBE_KIND = 'test.probe';

const TABLE = 'decision_probe';

export interface ProbeOptions {
  /** Makes the effect throw, so a failed commit can be observed. */
  readonly fail?: boolean | undefined;
  /** Registers a kind the web route may not commit. */
  readonly terminalOnly?: boolean | undefined;
}

function tableExists(db: DatabaseSync): boolean {
  return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(TABLE) !== undefined;
}

function createTable(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS ${TABLE} (id TEXT PRIMARY KEY, at TEXT NOT NULL)`);
}

function count(db: DatabaseSync): number {
  if (!tableExists(db)) return 0;
  return Number(db.prepare(`SELECT COUNT(*) AS total FROM ${TABLE}`).get()?.['total'] ?? 0);
}

/** Writes a probe row, so a challenge prepared before this no longer shows the same facts. */
export function disturbProbe(db: DatabaseSync): void {
  createTable(db);
  db.prepare(`INSERT INTO ${TABLE} (id, at) VALUES (?, ?)`).run(ulid(), new Date(0).toISOString());
}

/** Removes every probe row, so the facts are what they were before a disturbance. */
export function clearProbe(db: DatabaseSync): void {
  if (tableExists(db)) db.exec(`DELETE FROM ${TABLE}`);
}

/** Ids in the probe table, ascending. */
export function probeIds(db: DatabaseSync): string[] {
  if (!tableExists(db)) return [];
  return db
    .prepare(`SELECT id FROM ${TABLE} ORDER BY id`)
    .all()
    .map((row) => String(row['id']));
}

function noteOf(input: DecisionValues): string {
  const note = input['note'];
  return typeof note === 'string' ? note : '';
}

export function probeKind(options: ProbeOptions = {}): DecisionKind {
  return {
    name: PROBE_KIND,
    ...(options.terminalOnly === true ? { terminalOnly: true } : {}),
    facts: (db, subject, input) => ({ note: noteOf(input), recorded: count(db), subject }),
    effect: (db, decision) => {
      if (options.fail === true) throw new Error('the probe effect refused');
      createTable(db);
      db.prepare(`INSERT INTO ${TABLE} (id, at) VALUES (?, ?)`).run(decision.id, decision.at.toISOString());
    },
  };
}
