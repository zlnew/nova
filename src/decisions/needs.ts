/**
 * What is waiting for the owner's decision.
 *
 * Each kind of work that can stall adds its own source here; the list is one read, so
 * `nova decisions` and the UI show the same items without asking the repos anything.
 *
 * A repo whose access check fails is one of them: its GitHub actions are paused until the
 * git credentials or the account's token work, and the item carries the failing half and
 * the cause so the owner knows what to fix.
 */
import type { DatabaseSync } from 'node:sqlite';
import { githubPaused } from '../github/access.ts';
import type { RepoRow } from '../registry/types.ts';

/** One item the owner has to settle before the work can move. */
export interface NeededDecision {
  /** The kind of item, as the decision machinery names it. */
  readonly kind: string;
  /** The row the item hangs from; a repo id here. */
  readonly subject: string;
  /** The repository as a person writes it, `owner/name`. */
  readonly repo: string;
  /** The local clone, so the owner knows which folder to fix. */
  readonly path: string;
  /** The GitHub account the API half uses. */
  readonly account: string;
  /** Which half failed: `git_failed`, `api_failed`, or `ok` for a check that never ran. */
  readonly access: string;
  /** The failing half and its cause, in one line. */
  readonly cause: string;
}

/** How many items one read returns; a list this long is already more than a person reads. */
const LIMIT = 200;

/** Every item now waiting for the owner, oldest first. */
export function needsDecisions(db: DatabaseSync): NeededDecision[] {
  const repos = db
    .prepare(
      `SELECT id, local_path, gh_owner, gh_name, account, access, access_cause
       FROM repos ORDER BY created_at, id`,
    )
    .all() as Array<Record<string, unknown>>;

  const items: NeededDecision[] = [];
  for (const row of repos) {
    const access = textOf(row['access']);
    // One rule for the pause, shared with whatever pushes, posts statuses or merges.
    if (!githubPaused({ access: access as RepoRow['access'] })) continue;
    const cause = textOf(row['access_cause']);
    items.push({
      kind: 'repo.access',
      subject: textOf(row['id']),
      repo: `${textOf(row['gh_owner'])}/${textOf(row['gh_name'])}`,
      path: textOf(row['local_path']),
      account: textOf(row['account']),
      access,
      cause: cause === '' ? access : cause,
    });
    if (items.length >= LIMIT) break;
  }
  return items;
}

function textOf(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}
