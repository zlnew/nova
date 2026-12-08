/**
 * The restore point: the last event of the chain a backup held, recorded by the owner.
 *
 * A backup is a copy of the state directory taken while the service was stopped, so restoring it
 * takes the database back to an instant. Everything the posts made after that instant are still
 * on GitHub, and without a record of where the restored chain ends, every one of them looks like
 * an anchor for an event somebody deleted. The record is what turns that look into an explanation
 * and nothing more: it says where the chain ends, never that a mismatch is fine.
 *
 * Recording it is an owner decision (the terminal, a typed digest) because it changes what the
 * next audit reports about the whole state directory. Its facts carry the point, the time of the
 * event, and how much of the chain is after it, so the owner confirms a document rather than a
 * number typed into a flag.
 */
import type { DatabaseSync } from 'node:sqlite';
import { refusedError } from '../core/errors.ts';
import { appendEvent, readChainHead } from '../core/events.ts';
import type { DecisionKind, DecisionValues } from '../decisions/kinds.ts';
import { ulid } from '../store/id.ts';
import { RESTORE_RECORD_KIND } from './names.ts';

/** The last event of a restored chain, and when the owner's decision recorded it. */
export interface RestorePoint {
  readonly id: string;
  readonly seq: number;
  readonly hash: string;
  /** When the event at `seq` happened. */
  readonly at: string;
  /** When the owner's decision was committed: what an anchor is dated against. */
  readonly decided_at: string;
}

/** One event row, as the restore record reads it. */
interface EventPoint {
  readonly seq: number;
  readonly hash: string;
  readonly at: string;
  readonly type: string;
  readonly subject: string;
}

/**
 * The decisions whose `restore.recorded` event is in the chain.
 *
 * A restore point is a decision: the row alone says nothing, because a row somebody wrote into
 * the file is not something the owner decided. What the chain holds is what says a decision
 * happened, so both have to be there before an anchor is explained by the point.
 */
function recordedDecisions(db: DatabaseSync): Set<string> {
  const decisions = new Set<string>();
  for (const row of db.prepare("SELECT data_json FROM events WHERE type = 'restore.recorded'").iterate()) {
    try {
      const data: unknown = JSON.parse(String(row['data_json']));
      const id = typeof data === 'object' && data !== null ? (data as Record<string, unknown>)['decision_id'] : undefined;
      if (typeof id === 'string' && id !== '') decisions.add(id);
    } catch {
      // An event detail this build cannot read records no decision.
    }
  }
  return decisions;
}

/**
 * The newest restore point the owner really recorded, or null when there is none.
 *
 * The row and the decision it names must both be there: a `restores` row without its decision is
 * a row somebody wrote, and it explains nothing (FR-411.3).
 */
export function restorePointOf(db: DatabaseSync): RestorePoint | null {
  const recorded = recordedDecisions(db);
  const rows = db
    .prepare(
      `SELECT r.id AS id, r.last_seq AS last_seq, r.last_hash AS last_hash, r.decision_id AS decision_id, d.created_at AS decided_at
         FROM restores r JOIN decisions d ON d.id = r.decision_id
        ORDER BY r.created_at DESC, r.rowid DESC`,
    )
    .all() as Array<Record<string, unknown>>;

  for (const row of rows) {
    if (!recorded.has(String(row['decision_id']))) continue;
    const event = eventAt(db, Number(row['last_seq']));
    return {
      id: String(row['id']),
      seq: Number(row['last_seq']),
      hash: String(row['last_hash']),
      at: event?.at ?? '',
      decided_at: String(row['decided_at']),
    };
  }
  return null;
}

/** One event by position, or null when the chain does not hold it. */
export function eventAt(db: DatabaseSync, seq: number): EventPoint | null {
  if (!Number.isSafeInteger(seq) || seq < 1) return null;
  const row = db
    .prepare('SELECT seq, hash, at, type, subject FROM events WHERE seq = ?')
    .get(seq) as Record<string, unknown> | undefined;
  if (row === undefined) return null;
  return {
    seq: Number(row['seq']),
    hash: String(row['hash']),
    at: String(row['at']),
    type: String(row['type']),
    subject: String(row['subject']),
  };
}

/** The newest event, which is where a restore ends when the copy lost nothing. */
function lastEvent(db: DatabaseSync): EventPoint | null {
  const row = db
    .prepare('SELECT seq, hash, at, type, subject FROM events ORDER BY seq DESC LIMIT 1')
    .get() as Record<string, unknown> | undefined;
  return row === undefined ? null : eventAt(db, Number(row['seq']));
}

/**
 * The last event before an instant: the newest event of the copy a backup held.
 *
 * The instant is the service's start, because the owner records the restore after starting the
 * service on the restored directory, and everything the service wrote after that start is not
 * part of the copy.
 */
function lastEventBefore(db: DatabaseSync, instant: string): EventPoint | null {
  const row = db
    .prepare('SELECT seq FROM events WHERE at < ? ORDER BY seq DESC LIMIT 1')
    .get(instant) as Record<string, unknown> | undefined;
  if (row === undefined) return null;
  return eventAt(db, Number(row['seq']));
}

function pointOf(db: DatabaseSync, input: DecisionValues): EventPoint {
  const seq = input['seq'];
  if (seq !== undefined) {
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) {
      throw refusedError('A restore point is an event position: a whole number from 1 up.');
    }
    const event = eventAt(db, seq);
    if (event === null) {
      throw refusedError(`The chain holds no event at ${String(seq)}, so there is nothing to record as where it ends.`);
    }
    return event;
  }

  const before = input['before'];
  const event = typeof before === 'string' && before !== '' ? lastEventBefore(db, before) : lastEvent(db);
  if (event === null) {
    throw refusedError(
      'The chain is empty, or holds no event before the service started, so there is no restore point.',
      'Pass the position of the event the backup ends at: nova restore record --seq <n>',
    );
  }
  return event;
}

/** The most events one document counts; a chain longer than this is not a restore to confirm. */
function eventsBetween(db: DatabaseSync, point: number, head: number): number {
  const row = db
    .prepare('SELECT COUNT(*) AS total FROM events WHERE seq > ? AND seq <= ?')
    .get(point, head) as Record<string, unknown>;
  return Number(row['total'] ?? 0);
}

/**
 * How far the document counts, as the caller fixed it when it was prepared.
 *
 * The upper bound travels in the decision's input, because the commit rebuilds the facts and
 * anything read live would have moved by then: the service writes events while the owner reads.
 * It may not end before the point it counts from, and it may not run past the chain the store
 * still holds, because either one would count something that is not there.
 */
function boundOf(db: DatabaseSync, input: DecisionValues, point: EventPoint): number {
  const head = input['head'];
  if (head === undefined) {
    throw refusedError(
      'A restore record counts the events after the point up to a fixed position, and none was given.',
      'Read the preview first: it answers the point and the "head" to count from, and a document that read the chain live would change while it is being confirmed.',
    );
  }
  if (typeof head !== 'number' || !Number.isSafeInteger(head) || head < 1) {
    throw refusedError('The position a restore record counts to is a whole number from 1 up.');
  }
  if (head < point.seq) {
    throw refusedError(
      `A restore record cannot count to ${String(head)}, which is before the point it records at ${String(point.seq)}.`,
    );
  }
  const chain = readChainHead(db);
  if (chain === null || head > chain.seq) {
    throw refusedError(
      `The chain ends at ${chain === null ? 'no event' : String(chain.seq)}, so a restore record cannot count to ${String(head)}.`,
    );
  }
  return head;
}

/**
 * What the owner is shown, and what the preview answers: the point, and the chain after it.
 *
 * The document names the point and the event it lands on, which is what makes it worth a digest —
 * the same command run over another chain would show another point — and how much of the chain
 * lies after it, counted to the position the caller fixed. That count is what tells the owner how
 * much work the copy does not hold (FR-411.3).
 */
export function restoreFacts(db: DatabaseSync, subject: string, input: DecisionValues): DecisionValues {
  const event = pointOf(db, input);
  const head = boundOf(db, input, event);
  return {
    subject,
    seq: event.seq,
    hash: event.hash,
    at: event.at,
    type: event.type,
    event_subject: event.subject,
    head,
    events_after: eventsBetween(db, event.seq, head),
    rule: 'an unmatched anchor beyond this point, dated before this decision, is reported as lost in restore',
  };
}

/** What a preview answers: the same document, narrowed to the numbers a caller needs. */
export interface RestorePointPreview {
  readonly seq: number;
  readonly hash: string;
  readonly at: string;
  /** The position the document counts to: the chain's head when the preview was read. */
  readonly head: number;
  readonly events_after: number;
}

/**
 * The point a record would name now, and the position it would count to.
 *
 * A caller that prepares a restore record asks for this first, so the document it confirms and
 * the one the commit rebuilds are counted over the same part of the chain.
 */
export function previewRestorePoint(db: DatabaseSync, input: DecisionValues): RestorePointPreview {
  const chain = readChainHead(db);
  if (chain === null) {
    throw refusedError(
      'The chain holds no event, so there is no restore point.',
      'A restore records where a backup left the chain; an empty chain has nothing to record.',
    );
  }
  const facts = restoreFacts(db, '', { ...input, head: chain.seq });
  return {
    seq: Number(facts['seq']),
    hash: String(facts['hash']),
    at: String(facts['at']),
    head: Number(facts['head']),
    events_after: Number(facts['events_after']),
  };
}

/** The restore record as an owner decision. */
export const restoreRecordKind: DecisionKind = {
  name: RESTORE_RECORD_KIND,

  facts: (db, subject, input) => restoreFacts(db, subject, input),

  effect: (db, decision) => {
    const seq = decision.facts['seq'];
    const hash = decision.facts['hash'];
    if (typeof seq !== 'number' || typeof hash !== 'string') {
      // The facts are the document the owner confirmed; a document without a point names none.
      throw refusedError('The confirmed document carries no restore point.');
    }
    db.prepare('INSERT INTO restores (id, last_seq, last_hash, decision_id, created_at) VALUES (?, ?, ?, ?, ?)').run(
      ulid(decision.at.getTime()),
      seq,
      hash,
      decision.id,
      decision.at.toISOString(),
    );

    appendEvent(db, {
      actor: 'owner',
      route: decision.route,
      type: 'restore.recorded',
      subject: decision.subject,
      data: { seq, hash, decision_id: decision.id },
      at: decision.at.toISOString(),
      now: decision.at,
    });
  },
};
