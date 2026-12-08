/**
 * The service half of `nova audit`.
 *
 * The audit is a read, and every read is answered by the service (a command line that reached the
 * database itself would be a second reader of what one process writes). What the service adds is
 * the two things a client cannot have: the database, and the account tokens it holds in memory.
 *
 * A repository whose GitHub access is paused is not called at all, and a call that fails is
 * handed on as `unchecked`: the audit is allowed to say it could not look, and is never allowed
 * to say it looked when it did not.
 */
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { githubPaused } from '../github/access.ts';
import type { GitHubAccounts } from '../github/accounts.ts';
import { RETRY_DEADLINE_MS } from '../publish/publish.ts';
import { createGitHubApi, type StatusPayload } from '../publish/client.ts';
import { systemClock, type GitHubLimiter } from '../publish/limiter.ts';
import { usageError } from '../core/errors.ts';
import type { DecisionValues } from '../decisions/kinds.ts';
import type { ServiceHandler } from '../service/ops.ts';
import type { AuditHead, AuditRead, AuditReader } from './audit.ts';
import { runAudit } from './audit.ts';
import { AUDIT_OP, RESTORE_PREVIEW } from './names.ts';
import { previewRestorePoint } from './restore.ts';

/** What the audit needs from the service that a database does not hold. */
export interface AuditGitHubDeps {
  readonly env: NodeJS.ProcessEnv;
  readonly accounts: GitHubAccounts;
  readonly limiter: GitHubLimiter;
  /** Cancels reads that are still running, as a service stopping needs. */
  readonly signal?: AbortSignal | undefined;
}

/** One repository row, as a read needs it. */
interface RepoRef {
  readonly owner: string;
  readonly name: string;
  readonly account: string;
  readonly access: 'ok' | 'git_failed' | 'api_failed';
  readonly cause: string | null;
}

function repoOf(db: DatabaseSync, repoId: string): RepoRef | null {
  const row = db.prepare('SELECT gh_owner, gh_name, account, access, access_cause FROM repos WHERE id = ?').get(repoId) as
    | Record<string, unknown>
    | undefined;
  if (row === undefined) return null;
  return {
    owner: String(row['gh_owner']),
    name: String(row['gh_name']),
    account: String(row['account']),
    access: String(row['access']) as RepoRef['access'],
    cause: row['access_cause'] === null || row['access_cause'] === undefined ? null : String(row['access_cause']),
  };
}

/** One status as the audit reads it: the anchor, who posted it, and when GitHub dated it. */
function statusOf(status: StatusPayload): {
  id: string;
  state: string;
  context: string;
  description: string;
  creator: string;
  createdAt: string;
} {
  return {
    id: String(status.id),
    state: status.state,
    context: status.context,
    description: status.description,
    creator: status.creator ?? '',
    // A restore point is compared with the date GitHub gives the status. An answer that carries
    // none leaves the date unknown, and every comparison treats it as such.
    createdAt: status.created_at ?? '',
  };
}

/** The reader the audit is handed: one conditional-free statuses read per head. */
export function auditReader(deps: AuditGitHubDeps, db: DatabaseSync): AuditReader {
  return async (head: AuditHead): Promise<AuditRead> => {
    const repo = repoOf(db, head.repoId);
    if (repo === null) {
      return { ok: false, cause: 'the head belongs to a repository the store no longer holds' };
    }
    if (githubPaused({ access: repo.access })) {
      return { ok: false, cause: repo.cause ?? `the repository's GitHub access is ${repo.access}` };
    }

    const clock = systemClock;
    const api = createGitHubApi({
      env: deps.env,
      accounts: deps.accounts,
      account: repo.account,
      repo: { owner: repo.owner, name: repo.name },
      limiter: deps.limiter,
      clock,
      deadlineAt: clock.now() + RETRY_DEADLINE_MS,
      ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    });

    // Every page: the oldest anchor on a long-lived head is not on the first one, and a read that
    // stopped at the first page would report a status Nova recorded as one GitHub lost.
    const answer = await api.listAllStatuses(head.sha);
    if (!answer.ok) return { ok: false, cause: answer.cause };
    if (answer.notModified) {
      // A read with no etag is never answered conditionally; if it were, nothing was read.
      return { ok: false, cause: 'GitHub answered that the statuses had not changed, and none were read' };
    }
    return { ok: true, statuses: answer.body.map(statusOf) };
  };
}

/**
 * The one operation: the whole report, and nothing written while it is built.
 *
 * The GitHub half comes from the service's publishing dependencies, so an audit spends the one
 * token store and the one limiter this process has rather than making a second of either. A
 * service started without them reads nothing and says so, which is reported as not checked.
 */
export const auditOpHandlers: Record<string, ServiceHandler> = {
  [AUDIT_OP]: async (_request, context) => {
    const publish = context.publish;
    const read: AuditReader =
      publish === undefined
        ? async () => ({ ok: false, cause: 'this service holds no GitHub client, so no status was read' })
        : auditReader(
            {
              env: publish.env,
              accounts: publish.accounts,
              limiter: publish.limiter,
              ...(publish.signal === undefined ? {} : { signal: publish.signal }),
            },
            context.db,
          );
    return runAudit({ db: context.db, blobsRoot: join(context.info.home, 'blobs'), read });
  },
};

/** The members of a preview request this build reads. */
function previewInput(body: unknown): DecisionValues {
  if (body === undefined || body === null) return {};
  if (typeof body !== 'object' || Array.isArray(body)) {
    throw usageError(
      `${RESTORE_PREVIEW} expects one JSON object.`,
      `Send {"seq": <n>} to name the event a backup ends at, or {"before": "<instant>"} to take the last one before it.`,
    );
  }
  const given = body as Record<string, unknown>;
  const input: DecisionValues = {};
  if (given['seq'] !== undefined) input['seq'] = given['seq'];
  if (given['before'] !== undefined) input['before'] = given['before'];
  return input;
}

/**
 * The read a restore record is prepared from: the point, and the position it counts to.
 *
 * It answers any client, because it changes nothing; what it is for is to fix the document a
 * decision is confirmed against before the service writes another event.
 */
export const restoreOpHandlers: Record<string, ServiceHandler> = {
  [RESTORE_PREVIEW]: (request, context) => previewRestorePoint(context.db, previewInput(request.body)),
};
