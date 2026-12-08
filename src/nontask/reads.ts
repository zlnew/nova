/**
 * The two reads over the pull requests Nova manages (C§2: `pr list`, `pr show`).
 *
 * A managed pull request is one Nova verifies and, when the rule names it, merges: the ones a
 * task opened, and the ones opened or adopted between branches that belong to no task. Both
 * reads answer the summary `pr open` and `pr adopt` return, plus the task key when a task owns
 * the row, so a script reads one shape whatever asked for the pull request.
 *
 * Neither read writes: no run is queued, no status is posted, and nothing is asked of GitHub.
 */
import type { DatabaseSync } from 'node:sqlite';
import { notFoundError, refusedError, usageError } from '../core/errors.ts';
import { resolveRepo } from '../registry/store.ts';
import type { ManagedPrRow } from '../runner/queue.ts';
import { prOf } from '../runner/queue.ts';
import type { ServiceHandler, ServiceRequest } from '../service/ops.ts';
import { NON_TASK_STATES, summaryOf, type PrSummary } from './manage.ts';

/**
 * Every state one managed row holds, in the words C§10 uses: the states a pull request that
 * belongs to no task takes, and the two only a task's pull request reaches.
 */
export const MANAGED_PR_STATES: readonly string[] = [...NON_TASK_STATES, 'changes_requested', 'blocked'];

/** One row as a read answers it: what the pull request is, and the task it belongs to. */
export interface ManagedPrRead extends PrSummary {
  readonly task: string | null;
}

/** The answer `pr list` gives: the repo it read, and its pull requests newest first. */
export interface ManagedPrList {
  readonly repo: string;
  readonly pull_requests: readonly ManagedPrRead[];
}

export interface ManagedPrFilter {
  /** A repo id or path; without one the repo holding `cwd` is read. */
  readonly repo?: string | undefined;
  readonly cwd?: string | undefined;
  /** One state, in any capitalisation; every state when absent. */
  readonly state?: string | undefined;
}

type Body = Record<string, unknown>;

function bodyOf(request: ServiceRequest): Body {
  const value = request.body;
  if (value === null || value === undefined) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw usageError(`The ${request.op} body must be a JSON object.`, 'Send one JSON object, or no body.');
  }
  return value as Body;
}

function text(body: Body, name: string): string | undefined {
  const value = body[name];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/** One state, lowercased, or a refusal that names every word a row can hold. */
function stateOf(wanted: string | undefined): string | undefined {
  if (wanted === undefined) return undefined;
  const state = wanted.toLowerCase();
  if (!MANAGED_PR_STATES.includes(state)) {
    throw refusedError(
      `--state ${wanted} is not a state a managed pull request holds.`,
      `A managed pull request is in one of: ${MANAGED_PR_STATES.join(', ')}.`,
    );
  }
  return state;
}

/** The task key of one row, or null when no task owns it. */
function taskKeyOf(db: DatabaseSync, taskId: string | null): string | null {
  if (taskId === null) return null;
  const row = db.prepare('SELECT key FROM tasks WHERE id = ?').get(taskId) as Record<string, unknown> | undefined;
  return row === undefined ? null : String(row['key']);
}

function readOf(db: DatabaseSync, row: ManagedPrRow): ManagedPrRead {
  return { ...summaryOf(db, row), task: taskKeyOf(db, row.task_id) };
}

/** Every managed pull request of one repo, newest first, or only those in one state. */
export function listManagedPrs(db: DatabaseSync, filter: ManagedPrFilter = {}): ManagedPrList {
  const repo = resolveRepo(db, { ref: filter.repo, cwd: filter.cwd ?? process.cwd() }).repo;
  const state = stateOf(filter.state);
  const rows = db
    .prepare(
      `SELECT * FROM managed_prs
        WHERE repo_id = ?${state === undefined ? '' : ' AND state = ?'}
        ORDER BY created_at DESC, rowid DESC`,
    )
    .all(...(state === undefined ? [repo.id] : [repo.id, state])) as Array<Record<string, unknown>>;
  return {
    repo: `${repo.gh_owner}/${repo.gh_name}`,
    pull_requests: rows.map((row) => readOf(db, prOf(row))),
  };
}

/** One managed pull request of a repo, by the number GitHub gave it. */
export function showManagedPr(db: DatabaseSync, filter: ManagedPrFilter & { readonly number: number }): ManagedPrRead {
  const repo = resolveRepo(db, { ref: filter.repo, cwd: filter.cwd ?? process.cwd() }).repo;
  const row = db
    .prepare('SELECT * FROM managed_prs WHERE repo_id = ? AND number = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
    .get(repo.id, filter.number) as Record<string, unknown> | undefined;
  if (row === undefined) {
    throw notFoundError(
      `${repo.gh_owner}/${repo.gh_name} has no managed pull request numbered ${String(filter.number)}.`,
      'Run "nova pr list" to see the pull requests Nova manages in this repo.',
    );
  }
  return readOf(db, prOf(row));
}

export function prReadHandlers(): Record<string, ServiceHandler> {
  return {
    'pr.list': (request, context) => {
      const body = bodyOf(request);
      return listManagedPrs(context.db, {
        repo: text(body, 'repo'),
        cwd: text(body, 'cwd') ?? process.cwd(),
        state: text(body, 'state'),
      });
    },
    'pr.show': (request, context) => {
      const body = bodyOf(request);
      const number = body['number'];
      if (typeof number !== 'number' || !Number.isInteger(number) || number < 1) {
        throw usageError(
          `nova pr show needs the pull request number, got ${JSON.stringify(body['number'])}.`,
          'Pass the number GitHub gives the pull request, such as 34; "nova pr list" shows the ones Nova manages.',
        );
      }
      return showManagedPr(context.db, { repo: text(body, 'repo'), cwd: text(body, 'cwd') ?? process.cwd(), number });
    },
  };
}
