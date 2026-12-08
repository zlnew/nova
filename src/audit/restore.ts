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
import { appendEvent } from '../core/events.ts';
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

/** The newest restore point, or null when the owner never recorded one. */
export function restorePointOf(db: DatabaseSync): RestorePoint | null {
  const row = db
    .prepare(
      `SELECT r.id AS id, r.last_seq AS last_seq, r.last_hash AS last_hash, COALESCE(d.created_at, r.created_at) AS decided_at
         FROM restores r LEFT JOIN decisions d ON d.id = r.decision_id
        ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1`,
    )
    .get() as Record<string, unknown> | undefined;
  if (row === undefined) return null;

  const event = eventAt(db, Number(row['last_seq']));
  return {
    id: String(row['id']),
    seq: Number(row['last_seq']),
    hash: String(row['last_hash']),
    at: event?.at ?? '',
    decided_at: String(row['decided_at']),
  };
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

/**
 * The restore record as an owner decision.
 *
 * The facts name the point and the event it lands on, which is what makes the document worth a
 * digest: the same command run over another chain would show another point, so the owner cannot
 * confirm one document and record another. How much of the chain lies after the point is not a
 * fact, because it moves whenever the service writes an event, and a document that changes while
 * the owner is reading it can never be confirmed.
 */
export const restoreRecordKind: DecisionKind = {
  name: RESTORE_RECORD_KIND,

  facts: (db, subject, input) => {
    const event = pointOf(db, input);
    return {
      subject,
      seq: event.seq,
      hash: event.hash,
      at: event.at,
      type: event.type,
      event_subject: event.subject,
      rule: 'an unmatched anchor beyond this point, dated before this decision, is reported as lost in restore',
    };
  },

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
