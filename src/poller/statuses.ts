/**
 * The `nova/verify` line a head carries, and whether Nova is the one who put it there.
 *
 * A status on a managed pull request's head is what a person reads and what GitHub's protection
 * reads, so a line this service did not post is not a detail: it claims a verdict nobody made. Each
 * cycle reads the statuses of every open head, and the newest `nova/verify` in that answer is
 * compared with the store — GitHub counts the newest status per context, so the newest one is the
 * only one that decides anything.
 *
 * A line the store has a posting for is Nova's own. A line nothing recorded is one of two things.
 * It may be an attempt whose answer was lost: GitHub took the status and the answer never reached
 * the row, so the store holds the very same line as an unanswered attempt and the read adopts it
 * instead of claiming somebody else wrote it. Anything else is foreign: it is recorded and listed
 * as work nobody in Nova did, and the status the pull request's own state stands for is posted
 * again (FR-609.3).
 *
 * Posting again is a write, so it happens once per foreign line and never in a loop. Nova's own
 * posting is then the newest `nova/verify` on the head, which is what keeps the next cycle — and
 * every cycle after a restart — from finding the same line foreign a second time.
 *
 * Nothing here judges a pull request or moves a task: a foreign status says nothing about the run
 * behind it, and what a merge may act on is the store's record of the verdict, not GitHub's line.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { StatusPayload } from '../publish/client.ts';
import { postVerifyStatus } from '../publish/status.ts';
import type { PublishDeps } from '../publish/publish.ts';
import { VERIFY_CONTEXT } from './names.ts';
import { recordOutsideWork, type OutsideEntry } from './outside.ts';
import type { StatusesOutcome, StatusesRead, StatusObserver } from './reads.ts';

/** What comparing the newest `nova/verify` on a head with the store came to. */
export type StatusReading =
  /** The head carries no `nova/verify` at all. */
  | { readonly kind: 'none' }
  /** The newest one is a line the store recorded as posted. */
  | { readonly kind: 'own' }
  /** The newest one is an attempt of Nova's whose answer never reached its row, now recorded. */
  | { readonly kind: 'adopted'; readonly githubId: string }
  /** The newest one is a line this service never posted. */
  | { readonly kind: 'foreign'; readonly status: StatusPayload };

/** One managed pull request, as the status check reads it. */
interface PullRow {
  readonly id: string;
  readonly repo_id: string;
  readonly source: string;
  readonly target: string;
  readonly state: string;
}

/** The managed pull request one read was about, or undefined when its row is gone. */
function pullOf(db: DatabaseSync, pullId: string): PullRow | undefined {
  const row = db
    .prepare('SELECT id, repo_id, source, target, state FROM managed_prs WHERE id = ?')
    .get(pullId) as Record<string, unknown> | undefined;
  if (row === undefined) return undefined;
  return {
    id: String(row['id']),
    repo_id: String(row['repo_id']),
    source: String(row['source']),
    target: String(row['target']),
    state: String(row['state']),
  };
}

/** The GitHub ids this repository recorded on one head: the lines Nova posted there. */
function postedIds(db: DatabaseSync, repoId: string, sha: string): Set<string> {
  const rows = db
    .prepare('SELECT github_id FROM statuses WHERE repo_id = ? AND sha = ? AND github_id IS NOT NULL')
    .all(repoId, sha) as Array<Record<string, unknown>>;
  const ids = new Set<string>();
  for (const row of rows) {
    const id = String(row['github_id'] ?? '');
    if (id !== '') ids.add(id);
  }
  return ids;
}

/**
 * The attempt of Nova's that this exact line belongs to, when the store holds one unanswered.
 *
 * A status is matched on what it says, anchor included, so only the line Nova tried to send on this
 * head can be adopted: the anchor names an event of this repository's chain, which a line written
 * by somebody else does not carry.
 */
function unanswered(db: DatabaseSync, repoId: string, sha: string, status: StatusPayload): string | undefined {
  const row = db
    .prepare(
      `SELECT id FROM statuses
        WHERE repo_id = ? AND sha = ? AND (github_id IS NULL OR github_id = '')
          AND state = ? AND description = ?
        ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(repoId, sha, status.state, status.description) as Record<string, unknown> | undefined;
  return row === undefined ? undefined : String(row['id']);
}

/**
 * Whether the newest `nova/verify` on one head is Nova's, and what to do about it when it is not.
 *
 * An adopted line is written into the attempt it belongs to, so from then on the same status is
 * recognised by its id: the store learns what GitHub really holds, which is also what makes a
 * verdict whose answer was lost count as posted for the merge queue.
 */
export function statusReading(
  db: DatabaseSync,
  repoId: string,
  sha: string,
  statuses: readonly StatusPayload[],
): StatusReading {
  const newest = statuses.find((status) => status.context === VERIFY_CONTEXT);
  if (newest === undefined) return { kind: 'none' };
  if (postedIds(db, repoId, sha).has(String(newest.id))) return { kind: 'own' };

  const attempt = unanswered(db, repoId, sha, newest);
  if (attempt === undefined) return { kind: 'foreign', status: newest };
  db.prepare("UPDATE statuses SET github_id = ?, outcome = 'posted' WHERE id = ?").run(String(newest.id), attempt);
  return { kind: 'adopted', githubId: String(newest.id) };
}

/** The trust level stored for one target, as the status line names it. */
function trustOf(db: DatabaseSync, repoId: string, branch: string): 'L0' | 'L1' {
  const row = db.prepare('SELECT trust FROM targets WHERE repo_id = ? AND branch = ?').get(repoId, branch) as
    | Record<string, unknown>
    | undefined;
  return row !== undefined && String(row['trust']) === 'L1' ? 'L1' : 'L0';
}

/** True when this head's foreign status is already a row, so one line is recorded once. */
function recordedAt(db: DatabaseSync, repoId: string, branch: string, sha: string): boolean {
  const row = db
    .prepare(
      `SELECT 1 AS found FROM outside_work
        WHERE repo_id = ? AND branch = ? AND to_sha = ? AND kind = 'foreign_status' LIMIT 1`,
    )
    .get(repoId, branch, sha);
  return row !== undefined;
}

/**
 * Records one foreign status and posts the status the pull request's own state stands for again.
 *
 * The row is written before the post, so a status that could not be posted this cycle is still
 * reported and is not recorded twice by the cycle that tries again. The line is posted by force:
 * the store may well hold the same text as its last posting, and the point of posting it is that
 * GitHub holds it under somebody else's id.
 */
async function overwrite(
  deps: PublishDeps,
  read: StatusesRead,
  found: OutsideEntry[],
  reading: Extract<StatusReading, { kind: 'foreign' }>,
): Promise<StatusesOutcome> {
  const now = deps.now?.() ?? new Date();
  const pull = pullOf(deps.db, read.pullId);
  if (pull === undefined) return { outcome: 'consumed' };

  if (!recordedAt(deps.db, pull.repo_id, pull.source, read.sha)) {
    found.push(
      recordOutsideWork(
        deps.db,
        {
          repo_id: pull.repo_id,
          branch: pull.source,
          // A status is not a commit: the row names the head it was posted to at both ends, and the
          // branch a reader looks at is the one whose tip carries it.
          from_sha: read.sha,
          to_sha: read.sha,
          commits: [],
          files: [],
          touched: [],
          kind: 'foreign_status',
        },
        now,
      ),
    );
  }

  const result = await postVerifyStatus({
    db: deps.db,
    api: read.api,
    repoId: pull.repo_id,
    sha: read.sha,
    state: pull.state,
    trust: trustOf(deps.db, pull.repo_id, pull.target),
    force: true,
    now,
  });
  if (result.kind !== 'failed') return { outcome: 'consumed' };
  return {
    outcome: 'retry',
    cause: `the status somebody else posted as "${reading.status.description}" could not be answered: ${result.cause}`,
  };
}

/** The statuses a cycle reads hand their answer here, and a foreign one is reported in `found`. */
export function statusObserver(deps: PublishDeps, found: OutsideEntry[]): StatusObserver {
  return {
    observe: async (read: StatusesRead): Promise<StatusesOutcome> => {
      const reading = statusReading(deps.db, read.repoId, read.sha, read.statuses);
      if (reading.kind !== 'foreign') return { outcome: 'consumed' };
      return overwrite(deps, read, found, reading);
    },
  };
}
