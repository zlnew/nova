/**
 * Reading and writing the `tasks` rows.
 *
 * A task is one row plus its dependencies, and everything that moves a task reads it through
 * here, so a key means the same thing everywhere: the project's prefix, a dash, and the next
 * number that project hands out. Values a caller wrote as JSON lists (requirement ids, allowed
 * paths) are stored as JSON and read back as arrays, never reinterpreted.
 */
import type { DatabaseSync } from 'node:sqlite';
import { internalError, notFoundError } from '../core/errors.ts';
import type { TaskState } from './states.ts';

/** One `tasks` row, with the JSON columns parsed. */
export interface TaskRow {
  readonly id: string;
  /** `<PREFIX>-<n>`, the name every command and event uses. */
  readonly key: string;
  readonly project_id: string;
  readonly repo_id: string;
  readonly objective: string;
  readonly maintenance_reason: string | null;
  readonly req_ids: readonly string[];
  readonly source: string;
  /** The source branch's tip when the task was created; null when the branch did not exist. */
  readonly source_base: string | null;
  readonly target: string;
  readonly allowed_paths: readonly string[];
  readonly state: TaskState;
  /** The state a claim came from; null while nothing claimed the task. */
  readonly prior_state: TaskState | null;
  readonly failures: number;
  readonly approved_decision_id: string | null;
  readonly lease_id: string | null;
  readonly lease_holder: string | null;
  readonly lease_expires_at: string | null;
  readonly pr_id: string | null;
  readonly landing: 'verified' | 'unverified' | null;
  readonly created_at: string;
}

function text(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}

function optionalText(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

/** A JSON column of strings. A row that does not hold one is damaged, not empty. */
function textsOf(value: unknown, column: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text(value));
  } catch {
    throw internalError(`a task row holds a ${column} that is not JSON`);
  }
  if (!Array.isArray(parsed)) throw internalError(`a task row holds a ${column} that is not a JSON list`);
  return parsed.filter((entry): entry is string => typeof entry === 'string');
}

/** One stored row as the shape every reader uses. */
export function taskOf(row: Record<string, unknown>): TaskRow {
  return {
    id: text(row['id']),
    key: text(row['key']),
    project_id: text(row['project_id']),
    repo_id: text(row['repo_id']),
    objective: text(row['objective']),
    maintenance_reason: optionalText(row['maintenance_reason']),
    req_ids: textsOf(row['req_ids_json'], 'req_ids_json'),
    source: text(row['source']),
    source_base: optionalText(row['source_base']),
    target: text(row['target']),
    allowed_paths: textsOf(row['allowed_paths_json'], 'allowed_paths_json'),
    state: text(row['state']) as TaskState,
    prior_state: optionalText(row['prior_state']) as TaskState | null,
    failures: Number(row['failures']),
    approved_decision_id: optionalText(row['approved_decision_id']),
    lease_id: optionalText(row['lease_id']),
    lease_holder: optionalText(row['lease_holder']),
    lease_expires_at: optionalText(row['lease_expires_at']),
    pr_id: optionalText(row['pr_id']),
    landing: optionalText(row['landing']) as TaskRow['landing'],
    created_at: text(row['created_at']),
  };
}

/** A key as a client gave it: trimmed and upper-cased, since keys are written that way. */
export function keyOf(value: string): string {
  return value.trim().toUpperCase();
}

/** One task by key, or undefined when no task has it. */
export function findTask(db: DatabaseSync, key: string): TaskRow | undefined {
  const row = db.prepare('SELECT * FROM tasks WHERE key = ?').get(keyOf(key));
  return row === undefined ? undefined : taskOf(row as Record<string, unknown>);
}

/** One task by its row id, or undefined when no task has it. */
export function findTaskById(db: DatabaseSync, id: string): TaskRow | undefined {
  const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
  return row === undefined ? undefined : taskOf(row as Record<string, unknown>);
}

/** One task by key, or a refusal naming it. */
export function loadTask(db: DatabaseSync, key: string): TaskRow {
  const task = findTask(db, key);
  if (task === undefined) {
    throw notFoundError(`No task has the key "${keyOf(key)}".`, 'Run "nova task list" to see the tasks there are.');
  }
  return task;
}

/** The tasks one task depends on, in the order it named them. */
export function dependenciesOf(db: DatabaseSync, taskId: string): TaskRow[] {
  const rows = db
    .prepare(
      `SELECT t.* FROM task_deps d JOIN tasks t ON t.id = d.depends_on
        WHERE d.task_id = ? ORDER BY d.rowid`,
    )
    .all(taskId);
  return (rows as Array<Record<string, unknown>>).map(taskOf);
}

/** The keys one task depends on, in the order it named them. */
export function dependencyKeysOf(db: DatabaseSync, taskId: string): string[] {
  return dependenciesOf(db, taskId).map((task) => task.key);
}

/** The tasks that depend on one task. */
export function dependentsOf(db: DatabaseSync, taskId: string): TaskRow[] {
  const rows = db
    .prepare(
      `SELECT t.* FROM task_deps d JOIN tasks t ON t.id = d.task_id
        WHERE d.depends_on = ? ORDER BY t.key`,
    )
    .all(taskId);
  return (rows as Array<Record<string, unknown>>).map(taskOf);
}

/** Whether every task this one depends on has COMPLETED. */
export function dependenciesCompleted(db: DatabaseSync, taskId: string): boolean {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS total FROM task_deps d JOIN tasks t ON t.id = d.depends_on
        WHERE d.task_id = ? AND t.state <> 'COMPLETED'`,
    )
    .get(taskId);
  return Number(row?.['total'] ?? 0) === 0;
}
