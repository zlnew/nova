/**
 * The repository rows a poll cycle reads.
 *
 * One shape for both halves of the cycle, so the branch watch and the GitHub reads see the same
 * columns, and a repository missing from one of them is missing from both.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { RepoRow } from '../registry/types.ts';

/** The repo columns a cycle reads. */
export interface PollRepo {
  readonly id: string;
  readonly local_path: string;
  /** The URL the service's bare clone keeps as `origin`, which is the repository's own remote. */
  readonly remote_url: string;
  readonly gh_owner: string;
  readonly gh_name: string;
  readonly account: string;
  readonly access: RepoRow['access'];
  readonly access_cause: string | null;
}

/** Every registered repository, ordered so two cycles read them in the same order. */
export function reposOf(db: DatabaseSync): PollRepo[] {
  const rows = db
    .prepare(
      'SELECT id, local_path, remote_url, gh_owner, gh_name, account, access, access_cause FROM repos ORDER BY local_path, id',
    )
    .all() as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    id: String(row['id']),
    local_path: String(row['local_path']),
    remote_url: String(row['remote_url']),
    gh_owner: String(row['gh_owner']),
    gh_name: String(row['gh_name']),
    account: String(row['account']),
    access: String(row['access']) as RepoRow['access'],
    access_cause: row['access_cause'] === null || row['access_cause'] === undefined ? null : String(row['access_cause']),
  }));
}
