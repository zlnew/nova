/**
 * The access result a repo carries, and the pause it implies.
 *
 * A repo whose git or API half cannot authenticate keeps its local work — claims, notes,
 * runs — and pauses every GitHub action: no push, status, pull request or merge. The row
 * says which half failed and why, `nova status` and the decision list show it, and the check
 * runs again at every service start, so a fixed token lifts the pause on its own. A pause also
 * marks the repo's stored targets unreadable: a protection GitHub will not answer for is not
 * a level the last good read may keep claiming.
 *
 * Every write here lands in one transaction with the event that records it.
 */
import type { DatabaseSync } from 'node:sqlite';
import { appendEvent } from '../core/events.ts';
import { withTx } from '../store/db.ts';
import type { GitHubAccounts } from '../github/accounts.ts';
import {
  accessCauseOf,
  checkAccess,
  type AccessResult,
} from '../github/access.ts';
import { markTargetsUnreadable, pausedCause } from './targets.ts';
import type { RepoRow } from './types.ts';

/** Who caused a recorded change, how, and when. */
export interface AccessContext {
  /** `owner` or `service`. */
  readonly actor: string;
  /** `terminal` or `service`. */
  readonly route: string;
  readonly now?: Date | undefined;
}

/** What a check needs: the environment, and the one place tokens are held. */
export interface AccessGate {
  readonly env: NodeJS.ProcessEnv;
  readonly accounts: GitHubAccounts;
  /** Set when the caller stops: a cancelled check records nothing. */
  readonly signal?: AbortSignal | undefined;
}

/** The stored state a result maps to; the git half is reported first. */
function accessStateOf(result: AccessResult): RepoRow['access'] {
  if (result.gitCause !== null) return 'git_failed';
  if (result.apiCause !== null) return 'api_failed';
  return 'ok';
}

/** `permissions` as the row keeps it; empty when the API half never answered. */
function rightsJsonOf(result: AccessResult): string {
  const rights = result.rights;
  if (rights === null) return '{}';
  return JSON.stringify({ admin: rights.admin, push: rights.push });
}

/** Reads one repo's halves. It never throws for a failing half; that comes back as a cause. */
function checkRepo(repo: RepoRow, gate: AccessGate): Promise<AccessResult> {
  return checkAccess(
    {
      localPath: repo.local_path,
      remoteUrl: repo.remote_url,
      owner: repo.gh_owner,
      name: repo.gh_name,
      account: repo.account,
    },
    {
      env: gate.env,
      accounts: gate.accounts,
      ...(gate.signal === undefined ? {} : { signal: gate.signal }),
    },
  );
}

/** The values a repo row takes from a result. */
export interface AccessRecord {
  readonly access: RepoRow['access'];
  readonly access_cause: string | null;
  readonly git_identity: string;
  readonly rights_json: string;
}

export function accessRecordOf(result: AccessResult): AccessRecord {
  return {
    access: accessStateOf(result),
    access_cause: accessCauseOf(result),
    git_identity: result.gitIdentity,
    rights_json: rightsJsonOf(result),
  };
}

/**
 * The write is conditional on the row still being what was checked.
 *
 * A check takes time, and the owner may name another account or change the remote while it
 * runs. The row carries the account, the remote and the result that were checked; when any
 * of them moved, no row changes, nothing is recorded, and the newer state stands.
 */
const SET_ACCESS = `UPDATE repos SET access = ?, access_cause = ?, git_identity = ?, rights_json = ?
  WHERE id = ? AND account = ? AND remote_url = ?
    AND access = ? AND access_cause IS ? AND git_identity = ? AND rights_json = ?`;

/**
 * Applies a result to a row in its own transaction, event included.
 *
 * Returns false when the row moved on while the check ran, or when the repo is gone: a
 * skipped write leaves no event behind.
 */
function writeAccess(
  db: DatabaseSync,
  repo: RepoRow,
  result: AccessResult,
  context: AccessContext,
): boolean {
  const record = accessRecordOf(result);
  const at = context.now ?? new Date();
  return withTx(db, (tx) => {
    const outcome = tx.prepare(SET_ACCESS).run(
      record.access,
      record.access_cause,
      record.git_identity,
      record.rights_json,
      repo.id,
      repo.account,
      repo.remote_url,
      repo.access,
      repo.access_cause,
      repo.git_identity,
      repo.rights_json,
    );
    if (Number(outcome.changes) === 0) return false;
    appendEvent(tx, {
      actor: context.actor,
      route: context.route,
      type: 'repo.access_changed',
      subject: repo.local_path,
      data: {
        repo: repo.id,
        account: repo.account,
        access: record.access,
        cause: record.access_cause,
        identity: record.git_identity,
        rights: record.rights_json,
      },
      now: at,
    });
    return true;
  });
}

/**
 * Records a result, and reports whether anything moved.
 *
 * A start that finds every repo unchanged writes nothing, so a service restart does not
 * grow the event chain.
 */
export function recordAccess(
  db: DatabaseSync,
  repo: RepoRow,
  result: AccessResult,
  context: AccessContext,
): RepoRow | null {
  const record = accessRecordOf(result);
  const same =
    repo.access === record.access &&
    repo.access_cause === record.access_cause &&
    repo.git_identity === record.git_identity &&
    repo.rights_json === record.rights_json;
  if (same) return null;
  if (!writeAccess(db, repo, result, context)) return null;
  const updated: RepoRow = {
    ...repo,
    access: record.access,
    access_cause: record.access_cause,
    git_identity: record.git_identity,
    rights_json: record.rights_json,
  };
  // A repo that just stopped answering has targets nothing can be read about any more. The
  // pause is when their rows stop claiming a level, so `nova status` never repeats one a
  // failed check made obsolete, and no target read has to run for it.
  if (record.access !== 'ok') {
    markTargetsUnreadable(db, repo.id, pausedCause(record.access_cause), {
      actor: context.actor,
      route: context.route,
      ...(context.now === undefined ? {} : { now: context.now }),
    });
  }
  return updated;
}

/** A stored repo row, as the access code reads it. */
function accessRowOf(row: Record<string, unknown>): RepoRow {
  const text = (value: unknown): string => (value === null || value === undefined ? '' : String(value));
  return {
    id: text(row['id']),
    project_id: text(row['project_id']),
    local_path: text(row['local_path']),
    gh_owner: text(row['gh_owner']),
    gh_name: text(row['gh_name']),
    remote_url: text(row['remote_url']),
    account: text(row['account']),
    git_identity: text(row['git_identity']),
    rights_json: text(row['rights_json']),
    access: text(row['access']) as RepoRow['access'],
    access_cause: row['access_cause'] === null || row['access_cause'] === undefined ? null : String(row['access_cause']),
    status: text(row['status']) as RepoRow['status'],
    created_at: text(row['created_at']),
  };
}

/**
 * Checks every registered repo, one at a time, and records what changed.
 *
 * Runs at service start: a repo registered before this check existed, an account renamed
 * outside Nova, or a token that stopped working is found and listed without the owner
 * asking. Returns the rows whose result changed.
 */
export async function sweepAccess(
  db: DatabaseSync,
  gate: AccessGate,
  context: AccessContext,
): Promise<RepoRow[]> {
  const repos = db
    .prepare('SELECT * FROM repos ORDER BY local_path')
    .all()
    .map((row) => accessRowOf(row as Record<string, unknown>));

  // A signal read through a call, so a cancellation that lands during a check is seen.
  const cancelled = (): boolean => gate.signal?.aborted === true;

  const changed: RepoRow[] = [];
  for (const repo of repos) {
    if (cancelled()) break;
    const result = await checkRepo(repo, gate);
    // A cancelled check says nothing about the repo, and the store may already be closing.
    if (cancelled()) break;
    const updated = recordAccess(db, repo, result, context);
    if (updated !== null) changed.push(updated);
  }
  return changed;
}
