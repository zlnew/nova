/**
 * Reading tasks: what is waiting, what one task is, and how it got there.
 *
 * These are reads only. The timeline is the task's own events, so what `task show` prints is
 * the same record a report is built from: every transition, with who caused it, how it
 * arrived and when.
 */
import type { DatabaseSync } from 'node:sqlite';
import { refusedError } from '../core/errors.ts';
import { resolveRepo } from '../registry/store.ts';
import { lastFailureOf, type LastFailure } from '../runner/evidence.ts';
import { TASK_STATES, isTaskState, type TaskState } from './states.ts';
import { dependencyKeysOf, loadTask, taskOf, type TaskRow } from './store.ts';

/** The states a claim may start from, so the ones an agent is offered. */
export const STARTABLE_STATES: readonly TaskState[] = ['READY', 'CHANGES_REQUESTED'];

/** One task as a list answers it. */
export interface TaskSummary {
  readonly key: string;
  readonly project: string;
  readonly repo: string;
  readonly objective: string;
  readonly state: TaskState;
  readonly source: string;
  readonly target: string;
  readonly requirements: readonly string[];
  readonly maintenance_reason: string | null;
  readonly relies_on: readonly string[];
  readonly created_at: string;
}

/** Every task a list answers, oldest first. */
export interface TaskList {
  readonly tasks: readonly TaskSummary[];
}

export interface TaskListFilter {
  /** One state, or undefined for every state. */
  readonly state?: string | undefined;
  /** Only the tasks a claim may start on. */
  readonly ready?: boolean | undefined;
  /** One project's slug. */
  readonly project?: string | undefined;
  /** One repo, as its id, an id prefix or a clone path. */
  readonly repo?: string | undefined;
  /** Base for a relative repo path; defaults to the process folder. */
  readonly cwd?: string | undefined;
}

/** One row of a task's timeline: a transition as its event recorded it. */
export interface TaskTransitionView {
  readonly at: string;
  readonly actor: string;
  readonly route: string;
  readonly from: TaskState | null;
  readonly to: TaskState;
  readonly by: string;
  readonly reason: string | null;
}

/**
 * The lease a claim holds, or null while no agent holds one.
 *
 * The id is the holder's whole proof, so it is answered to the holder — in the claim and in the
 * context it asks for — and appears in no view: a reader here sees who holds the task and until
 * when, and cannot act as them.
 */
export interface TaskLeaseView {
  readonly holder: string;
  readonly expires_at: string;
}

/** One task in full, as `task show` answers it. */
export interface TaskShow extends TaskSummary {
  readonly source_base: string | null;
  readonly allowed_paths: readonly string[];
  readonly prior_state: TaskState | null;
  readonly failures: number;
  /** The gates the last failed run failed, read from its evidence, or null when none failed. */
  readonly last_failure: LastFailure | null;
  readonly approved: boolean;
  readonly lease: TaskLeaseView | null;
  /** The pull request URL, once one is open for the task. */
  readonly pr: string | null;
  readonly landing: 'verified' | 'unverified' | null;
  readonly timeline: readonly TaskTransitionView[];
}

function textOf(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}

function summaryOf(db: DatabaseSync, row: Record<string, unknown>): TaskSummary {
  const task = taskOf(row);
  return {
    key: task.key,
    project: textOf(row['project']),
    repo: `${textOf(row['gh_owner'])}/${textOf(row['gh_name'])}`,
    objective: task.objective,
    state: task.state,
    source: task.source,
    target: task.target,
    requirements: [...task.req_ids],
    maintenance_reason: task.maintenance_reason,
    relies_on: dependencyKeysOf(db, task.id),
    created_at: task.created_at,
  };
}

const SELECT_TASKS = `SELECT t.*, p.slug AS project, r.gh_owner AS gh_owner, r.gh_name AS gh_name
                        FROM tasks t
                        JOIN projects p ON p.id = t.project_id
                        JOIN repos r ON r.id = t.repo_id`;

/** Every task, or the ones one filter names, oldest first. */
export function listTasks(db: DatabaseSync, filter: TaskListFilter = {}): TaskList['tasks'] {
  const where: string[] = [];
  const params: string[] = [];

  if (filter.state !== undefined) {
    const state = filter.state.trim();
    if (!isTaskState(state)) {
      throw refusedError(
        `--state ${filter.state} is not a task state.`,
        `A task is in one of: ${TASK_STATES.join(', ')}.`,
      );
    }
    where.push('t.state = ?');
    params.push(state);
  }
  if (filter.ready === true) {
    where.push(`t.state IN (${STARTABLE_STATES.map(() => '?').join(', ')})`);
    params.push(...STARTABLE_STATES);
  }
  if (filter.project !== undefined) {
    where.push('p.slug = ?');
    params.push(filter.project.trim());
  }
  if (filter.repo !== undefined) {
    const detail = resolveRepo(db, { ref: filter.repo.trim(), cwd: filter.cwd ?? process.cwd() });
    where.push('r.id = ?');
    params.push(detail.repo.id);
  }

  const rows = db
    .prepare(`${SELECT_TASKS} ${where.length === 0 ? '' : `WHERE ${where.join(' AND ')}`} ORDER BY t.created_at, t.rowid`)
    .all(...params);
  return (rows as Array<Record<string, unknown>>).map((row) => summaryOf(db, row));
}

/** The URL of one pull request on GitHub, as every view and report links to it. */
export function pullRequestUrl(owner: string, name: string, number: number): string {
  return `https://github.com/${owner}/${name}/pull/${String(number)}`;
}

/** The pull request a task is on, as its URL, or null while it has none. */
export function prUrlOf(db: DatabaseSync, task: TaskRow): string | null {
  if (task.pr_id === null) return null;
  const row = db
    .prepare(
      `SELECT p.number AS number, r.gh_owner AS gh_owner, r.gh_name AS gh_name
         FROM managed_prs p JOIN repos r ON r.id = p.repo_id WHERE p.id = ?`,
    )
    .get(task.pr_id);
  if (row === undefined) return null;
  // A task's pull request row exists from the first submission, before GitHub has given it a
  // number and before the branch has been pushed; there is no URL to show until it has one.
  if (row['number'] === null || row['number'] === undefined) return null;
  return pullRequestUrl(textOf(row['gh_owner']), textOf(row['gh_name']), Number(row['number']));
}

/** What one task's events say about how it moved. */
function timelineOf(db: DatabaseSync, key: string): TaskTransitionView[] {
  const rows = db
    .prepare("SELECT at, actor, route, data_json FROM events WHERE subject = ? AND type = 'task.transition' ORDER BY seq ASC")
    .all(key) as Array<Record<string, unknown>>;

  return rows.map((row) => {
    let data: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(textOf(row['data_json']));
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed as Record<string, unknown>;
    } catch {
      // A row the chain would already report; the transition is still worth showing.
    }
    const from = data['from'];
    const reason = data['reason'];
    return {
      at: textOf(row['at']),
      actor: textOf(row['actor']),
      route: textOf(row['route']),
      from: from === null || from === undefined ? null : (String(from) as TaskState),
      to: textOf(data['to']) as TaskState,
      by: textOf(data['by']),
      reason: reason === undefined || reason === null ? null : String(reason),
    };
  });
}

/** One task in full, or a refusal naming the key. */
export function showTask(db: DatabaseSync, key: string): TaskShow {
  const task = loadTask(db, key);
  const row = db
    .prepare(`${SELECT_TASKS} WHERE t.id = ?`)
    .get(task.id) as Record<string, unknown>;
  const summary = summaryOf(db, row);
  return {
    ...summary,
    source_base: task.source_base,
    allowed_paths: [...task.allowed_paths],
    prior_state: task.prior_state,
    failures: task.failures,
    last_failure: lastFailureOf(db, task.id),
    approved: task.approved_decision_id !== null,
    lease:
      task.lease_id === null
        ? null
        : {
            holder: task.lease_holder ?? '',
            expires_at: task.lease_expires_at ?? '',
          },
    pr: prUrlOf(db, task),
    landing: task.landing,
    timeline: timelineOf(db, task.key),
  };
}
