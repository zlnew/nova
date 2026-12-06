/**
 * The pull request a task's branch belongs to: opened once, and kept in step after that.
 *
 * Before anything is created, the open pull requests from the source branch to the target are
 * asked for, because a crash or a retry between the push and the create would otherwise open a
 * second one for the same branch — GitHub refuses that with a 422, and a service that treats the
 * refusal as an error leaves the run unable to name its pull request at all. So the lookup comes
 * first, and a create that is refused because one appeared in the meantime is answered by
 * looking again.
 *
 * The body follows the same rule as the section it holds: a pull request Nova opened is written
 * from the task record on every run, and one Nova adopted only has its marked section replaced,
 * so what a person wrote is never rewritten.
 */
import type { DatabaseSync } from 'node:sqlite';
import { replaceNovaSection } from './body.ts';
import type { GitHubApi, GitHubFailure, PullPayload } from './client.ts';
import type { ManagedPrRow } from '../runner/queue.ts';

export interface EnsurePullRequest {
  readonly db: DatabaseSync;
  readonly api: GitHubApi;
  readonly pr: ManagedPrRow;
  /** The generated body, marked section included, for a pull request Nova writes. */
  readonly body: string;
  /** The marked section alone, which is all an adopted body ever gains. */
  readonly section: string;
  readonly title: string;
  /**
   * Asked again once the open pull requests are known.
   *
   * The owner's cancel does not wait for a lookup in flight, so the answer decides whether there
   * is anything left to open: a reason means nothing is opened, or written, for the task.
   */
  readonly stillLive?: (() => string | null) | undefined;
}

export type EnsurePullResult =
  | { readonly ok: true; readonly number: number; readonly created: boolean; readonly body: string }
  /** The step stopped being about anything while its lookup ran, and opened nothing. */
  | { readonly ok: false; readonly gone: string }
  | ({ readonly ok: false } & GitHubFailure);

/** Records the number GitHub gave the pull request this branch has now. */
function recordNumber(db: DatabaseSync, prId: string, number: number): void {
  db.prepare('UPDATE managed_prs SET number = ? WHERE id = ? AND (number IS NULL OR number != ?)').run(number, prId, number);
}

/**
 * The pull request this task's branch belongs to, opened if there is none.
 *
 * A pull request found by branch is the same one the row already names or the one a previous
 * attempt opened; either way it is not opened twice.
 */
export async function ensurePull(request: EnsurePullRequest): Promise<EnsurePullResult> {
  const listed = await request.api.listPulls({ head: request.pr.source, base: request.pr.target });
  if (!listed.ok) return listed;

  // A list is never asked for conditionally, so a 304 cannot come back here; the type says it
  // could, and an empty list is the honest reading of an answer with no body.
  let found: PullPayload | null = listed.notModified ? null : (listed.body[0] ?? null);
  let created = false;
  let held = found?.body ?? '';

  // The lookup took a while, and a cancel that arrived during it leaves this step nothing to do:
  // the pull request is not opened. One that was found is named by the row first, because the
  // cancel cycle closes the pull requests its rows name.
  const gone = request.stillLive?.() ?? null;
  if (gone !== null) {
    if (found !== null) recordNumber(request.db, request.pr.id, found.number);
    return { ok: false, gone };
  }

  if (found === null) {
    const opened = await request.api.createPull({
      title: request.title,
      body: request.body,
      head: request.pr.source,
      base: request.pr.target,
    });
    if (opened.ok && !opened.notModified) {
      found = opened.body;
      created = true;
      held = opened.body.body;
    } else if (!opened.ok) {
      // Another cycle, or the request that crashed, may have opened it between the lookup and
      // the create. One more lookup decides it, and only a second refusal is reported.
      const again = await request.api.listPulls({ head: request.pr.source, base: request.pr.target });
      const existing = again.ok && !again.notModified ? (again.body[0] ?? null) : null;
      if (existing === null) return opened;
      found = existing;
      held = existing.body;
    }
  }

  if (found === null) {
    return { ok: false, kind: 'refused', status: 0, cause: 'the pull request could not be opened or found' };
  }

  recordNumber(request.db, request.pr.id, found.number);

  // A pull request Nova adopted only ever has the marked section replaced; one Nova opened is
  // written from the task record, so a renamed objective or a new cited requirement shows up.
  const wanted = request.pr.adopted ? replaceNovaSection(held, request.section) : request.body;
  if (wanted !== held) {
    const patched = await request.api.patchPull(found.number, { body: wanted });
    if (!patched.ok) return patched;
    held = patched.notModified ? held : patched.body.body;
  }

  return { ok: true, number: found.number, created, body: held };
}

export type CloseResult = { readonly ok: true; readonly closed: boolean } | ({ readonly ok: false } & GitHubFailure);

/**
 * Closes a pull request without merging it, and answers whether GitHub had to be told.
 *
 * A pull request that is already closed, or one GitHub no longer has, is not an error: the point
 * of the call is that the pull request is closed, not that this call is the one that closed it.
 */
export async function closePull(api: GitHubApi, number: number): Promise<CloseResult> {
  const read = await api.getPull(number);
  if (!read.ok) {
    if (read.kind === 'not-found') return { ok: true, closed: false };
    return read;
  }
  if (read.notModified || read.body.state === 'closed') return { ok: true, closed: false };

  const patched = await api.patchPull(number, { state: 'closed' });
  if (!patched.ok) {
    if (patched.kind === 'not-found') return { ok: true, closed: false };
    return patched;
  }
  return { ok: true, closed: true };
}
