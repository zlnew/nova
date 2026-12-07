/**
 * The content of a pull request: its head with Nova's own merge results peeled off it.
 *
 * A passing run that merges the target into the head publishes that merge result on the branch
 * (FR-601.2), so the head a person sees afterwards is a commit Nova made rather than the one the
 * agent submitted. The content a person is judging is still the submission, and it is that
 * content a review is bound to: a review accepted before Nova's push, or before a re-run after
 * the target moved, is about the same bytes and must not be asked for again (FR-410.3).
 *
 * The peel is read from the store, never from git: a run records the head it judged and the
 * commit it published, so when a commit is a merge result of one pull request its first parent is
 * exactly the head that run judged. A commit is only peeled when it was published by a run of
 * this pull request, which is what keeps a change whose own commit happens to be a merge (an
 * agent merging the target into its branch) from being mistaken for Nova's own work.
 *
 * A clean update of the source branch from its target is the other commit the walk follows. It is
 * not a run's merge result, so no run row names it: the branch watch recognises its shape (a merge
 * of the previous tip and a target commit whose tree is git's own automatic merge, FR-609.1) and
 * records the move in the event chain, from the head it replaced to the head it made. The walk
 * reads that edge like any other, so an update from the target brings the target in without
 * changing what the owner is judging, and their review still covers it (FR-410.3).
 */
import type { DatabaseSync } from 'node:sqlite';

/**
 * How many merge results are peeled from one head before the walk stops.
 *
 * Every peeled commit is a run of the pull request, so the bound is only a guard against a store
 * whose rows name a cycle: a real pull request has one published run per submission.
 */
export const MAX_CONTENT_DEPTH = 32;

/** The event that says a clean update replaced one head of a pull request with another. */
export const CLEAN_UPDATE_EVENT = 'pull.clean_update';

/**
 * The head a clean update replaced this one with, or null when no update made it.
 *
 * The branch watch writes one event per pull request whose source moved this way, because no run
 * row names such a commit; reading the edge back here is what lets the content walk follow it.
 */
function cleanUpdateFrom(db: DatabaseSync, prId: string, head: string): string | null {
  const rows = db
    .prepare(`SELECT data_json FROM events WHERE type = ? AND subject = ? ORDER BY seq DESC`)
    .all(CLEAN_UPDATE_EVENT, prId) as Array<Record<string, unknown>>;
  for (const row of rows) {
    if (typeof row['data_json'] !== 'string') continue;
    let data: unknown;
    try {
      data = JSON.parse(String(row['data_json']));
    } catch {
      continue;
    }
    if (data === null || typeof data !== 'object' || Array.isArray(data)) continue;
    const fields = data as Record<string, unknown>;
    if (String(fields['to'] ?? '') !== head) continue;
    const from = String(fields['from'] ?? '');
    return from === '' ? null : from;
  }
  return null;
}

/**
 * The commit whose content a head holds: the head itself, or the first commit under Nova's own
 * merge results and the clean updates the branch watch recorded.
 */
export function contentHeadOf(db: DatabaseSync, prId: string, head: string): string {
  let sha = head;
  const seen = new Set<string>([sha]);
  for (let step = 0; step < MAX_CONTENT_DEPTH; step += 1) {
    let previous = cleanUpdateFrom(db, prId, sha);
    if (previous === null) {
      const row = db
        .prepare(
          `SELECT head FROM runs
            WHERE pr_id = ? AND published = ? AND merge_result IS NOT NULL AND state = 'done'
            ORDER BY rowid DESC LIMIT 1`,
        )
        .get(prId, sha) as Record<string, unknown> | undefined;
      if (row === undefined) return sha;
      const judged = row['head'] === null || row['head'] === undefined ? '' : String(row['head']);
      previous = judged === '' ? null : judged;
      if (previous === null) return sha;
    }
    if (previous === sha || seen.has(previous)) return sha;
    seen.add(previous);
    sha = previous;
  }
  return sha;
}

/** The pull request columns a review binding reads. */
export interface ReviewedPull {
  readonly id: string;
  /** The head the owner accepted, or null when no review was accepted. */
  readonly review_head: string | null;
}

/**
 * Whether an accepted review is about the content a head holds.
 *
 * It is answered on the content, so it survives the service's own push of a merge result and a
 * run repeated after the target moved, and it lapses as soon as a commit somebody else made
 * changes what the pull request holds (FR-410.3).
 */
export function reviewCovers(db: DatabaseSync, pr: ReviewedPull, head: string): boolean {
  if (pr.review_head === null) return false;
  return contentHeadOf(db, pr.id, pr.review_head) === contentHeadOf(db, pr.id, head);
}
