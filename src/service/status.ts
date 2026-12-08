/**
 * What `nova status` shows.
 *
 * Counts come from the one database the service owns; repos and targets are empty until
 * registration exists, and the shape is fixed now so the CLI needs no change later.
 */
import type { DatabaseSync } from 'node:sqlite';
import { SENT_PREFIX } from '../notify/notify.ts';
import { readSchemaVersion } from '../store/db.ts';
import type { ServiceInfo } from './context.ts';
import type { ServiceSettings } from './settings.ts';

export interface StatusCounts {
  readonly workspaces: number;
  readonly projects: number;
  readonly repos: number;
  readonly managed_prs: number;
  readonly tasks: number;
  readonly runs_queued: number;
  /** State name to count, for the states that have rows. */
  readonly tasks_by_state: Record<string, number>;
  /** State name to count, for the states that have rows. */
  readonly runs_by_state: Record<string, number>;
}

export interface RepoStatus {
  readonly id: string;
  readonly path: string;
  readonly owner: string;
  readonly name: string;
  readonly account: string;
  readonly git_identity: string;
  readonly status: string;
  readonly access: string;
  readonly access_cause: string | null;
}

export interface TargetStatus {
  readonly repo_id: string;
  readonly branch: string;
  readonly paused: boolean;
  readonly trust: string | null;
  readonly reason: string | null;
  readonly checked_at: string | null;
}

/** Something Nova told the owner once, and recorded so it is not told again. */
export interface StatusNotice {
  readonly key: string;
  readonly sent_at: string;
}

export interface StatusPayload {
  readonly service: ServiceInfo & {
    readonly uptime_seconds: number;
    readonly schema_version: number;
    readonly settings: ServiceSettings;
  };
  readonly counts: StatusCounts;
  readonly repos: RepoStatus[];
  readonly targets: TargetStatus[];
  /** Notices written once: a report that could not be written, and whatever else is filed. */
  readonly notices: StatusNotice[];
}

export function buildStatus(db: DatabaseSync, info: ServiceInfo, now = new Date()): StatusPayload {
  const tasksByState = countBy(db, 'SELECT state, COUNT(*) AS count FROM tasks GROUP BY state ORDER BY state');
  const runsByState = countBy(db, 'SELECT state, COUNT(*) AS count FROM runs GROUP BY state ORDER BY state');

  return {
    service: {
      ...info,
      uptime_seconds: uptimeSeconds(info.started_at, now),
      schema_version: readSchemaVersion(db),
    },
    counts: {
      workspaces: countRows(db, 'workspaces'),
      projects: countRows(db, 'projects'),
      repos: countRows(db, 'repos'),
      managed_prs: countRows(db, 'managed_prs'),
      tasks: countRows(db, 'tasks'),
      runs_queued: runsByState.queued ?? 0,
      tasks_by_state: tasksByState,
      runs_by_state: runsByState,
    },
    repos: db
      .prepare(
        `SELECT id, local_path, gh_owner, gh_name, account, git_identity, status, access, access_cause
         FROM repos ORDER BY local_path`,
      )
      .all()
      .map((row) => {
        const record = row as Record<string, string | null>;
        return {
          id: String(record.id),
          path: String(record.local_path),
          owner: String(record.gh_owner),
          name: String(record.gh_name),
          account: String(record.account),
          git_identity: String(record.git_identity),
          status: String(record.status),
          access: String(record.access),
          access_cause: record.access_cause ?? null,
        };
      }),
    // A row this build wrote to remember an item it already told the owner about is not news:
    // it is the memory that keeps the next cycle quiet, and `nova status` lists what the owner
    // has to act on. A send that failed keeps its row, with the cause in its key (FR-805.3).
    notices: db
      .prepare(
        'SELECT key, sent_at FROM notices WHERE substr(key, 1, ?) <> ? ORDER BY created_at, key',
      )
      .all(SENT_PREFIX.length, SENT_PREFIX)
      .map((row) => {
        const record = row as Record<string, unknown>;
        return { key: String(record['key']), sent_at: String(record['sent_at']) };
      }),
    targets: db
      .prepare('SELECT repo_id, branch, paused, trust, reason, checked_at FROM targets ORDER BY repo_id, branch')
      .all()
      .map((row) => {
        const record = row as Record<string, string | number | null>;
        return {
          repo_id: String(record.repo_id),
          branch: String(record.branch),
          paused: Number(record.paused) === 1,
          trust: record.trust === null ? null : String(record.trust),
          reason: record.reason === null ? null : String(record.reason),
          checked_at: record.checked_at === null ? null : String(record.checked_at),
        };
      }),
  };
}

function countRows(db: DatabaseSync, table: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number | bigint };
  return Number(row.count);
}

function countBy(db: DatabaseSync, sql: string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const row of db.prepare(sql).all() as Array<{ count: number | bigint } & Record<string, unknown>>) {
    const name = String(row.state ?? row.name ?? '');
    if (name !== '') counts[name] = Number(row.count);
  }
  return counts;
}

function uptimeSeconds(startedAt: string, now: Date): number {
  const started = Date.parse(startedAt);
  if (Number.isNaN(started)) return 0;
  return Math.max(0, Math.floor((now.getTime() - started) / 1000));
}
