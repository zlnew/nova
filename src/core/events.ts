/**
 * Append-only event log and the hash chain over it.
 *
 * Every state change appends exactly one event inside the caller's transaction, so
 * an event and the change it describes are never observable apart. Events are
 * chained: `hash = sha256(prev_hash + "\n" + canonical(event))`, and the first
 * event of a database chains from `GENESIS_PREV_HASH`. Triggers refuse UPDATE and
 * DELETE, so rewriting or removing an event takes the database file itself;
 * `verifyChain` recomputes the chain and reports every position that disagrees.
 *
 * The chain proves a database is internally consistent. It cannot see a tail that
 * was cut off after the fact, and it cannot tell a forged event that was chained
 * in properly from a real one. That is what recording a head outside the database
 * is for, so `verifyChain` takes recorded heads and reports the chain as damaged
 * when it ends before one of them.
 */
import type { DatabaseSync } from 'node:sqlite';
import { isInTransaction } from '../store/db.ts';
import { GENESIS_PREV_HASH, canonicalJson, eventHash } from './canonical.ts';
import { NovaError } from './errors.ts';

/** An event as the chain hashes it: the fields of the canonical form, in order. */
export interface ChainEvent {
  seq: number;
  at: string;
  actor: string;
  route: string;
  type: string;
  subject: string;
  data: Record<string, unknown>;
}

/** One `events` row, with `data` parsed and the chain columns alongside it. */
export interface EventRow extends ChainEvent {
  /** Hash of the preceding event; 64 zeros for the first event of a database. */
  prev_hash: string;
  /** `sha256(prev_hash + "\n" + canonical(event))`. */
  hash: string;
  /** When the row was written. `at` is when the event happened. */
  created_at: string;
}

export interface AppendEventInput {
  /** When the event happened, as an ISO-8601 instant. Defaults to `now`. */
  at?: string;
  /** Who caused it: `owner`, `service`, `agent:<name>`. */
  actor: string;
  /** How it happened: `ui`, `terminal`, `mcp`, `service`. */
  route: string;
  /** Dotted event name, `<subject>.<action>`, such as `service.started`. */
  type: string;
  /** What the event is about: a task key, a pull request, a branch, or empty. */
  subject: string;
  /** Structured detail. Canonical JSON only: integers and strings, no floats. */
  data?: Record<string, unknown>;
  /** Clock for `at` and `created_at`. Tests pass a fixed date. */
  now?: Date;
}

/** The last event of a chain, as an anchor or a restore point records it. */
export interface ChainHead {
  seq: number;
  hash: string;
}

/** What `verifyChain` found at one position, or at the end. */
export type ChainProblemKind =
  /** A seq is missing: the walk jumped forward. */
  | 'gap'
  /** The row does not chain from the row before it. */
  | 'prev_hash'
  /** The recomputed hash is not the stored one. */
  | 'hash'
  /** `data_json` is not the canonical JSON object the chain stores. */
  | 'data'
  /** The row at this seq does not carry the hash recorded for it. */
  | 'anchor'
  /** The chain ends before a recorded head: events are missing from the tail. */
  | 'truncated';

export interface ChainProblem {
  kind: ChainProblemKind;
  /** Position of the offending row; null when the tail itself is missing. */
  seq: number | null;
  /** What the chain requires there. */
  expected: string;
  /** What the database holds there; null when nothing does. */
  actual: string | null;
}

export interface ChainStatus {
  /** True when the whole chain, up to every recorded head, is intact. */
  ok: boolean;
  /** Event rows walked. */
  checked: number;
  /** Last event of the local chain; null when it holds none. */
  head: ChainHead | null;
  /** Every problem found, ascending by `seq`. Empty exactly when `ok`. */
  problems: ChainProblem[];
}

export interface ChainCheckOptions {
  /** Heads recorded outside the chain: posted anchors, restore points. */
  heads?: readonly ChainHead[];
}

/** The stored columns of one row. */
interface StoredEvent {
  seq: number;
  at: string;
  actor: string;
  route: string;
  type: string;
  subject: string;
  data_json: string;
  prev_hash: string;
  hash: string;
}

function stored(row: Record<string, unknown>): StoredEvent {
  return {
    seq: Number(row['seq']),
    at: String(row['at']),
    actor: String(row['actor']),
    route: String(row['route']),
    type: String(row['type']),
    subject: String(row['subject']),
    data_json: String(row['data_json']),
    prev_hash: String(row['prev_hash']),
    hash: String(row['hash']),
  };
}

/**
 * `data_json` parsed back into an object. Null unless the stored text is exactly
 * the canonical form of a JSON object, which is the only thing an append writes.
 */
function dataField(dataJson: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(dataJson);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    // Throws on values the chain cannot hash; a tampered row must be reported, not raised.
    return canonicalJson(parsed) === dataJson ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The event the chain hashes, built from one stored row. */
function eventOf(row: StoredEvent, data: Record<string, unknown>): ChainEvent {
  return {
    seq: row.seq,
    at: row.at,
    actor: row.actor,
    route: row.route,
    type: row.type,
    subject: row.subject,
    data,
  };
}

/** Last event of the chain, or null when the database holds no event yet. */
export function readChainHead(db: DatabaseSync): ChainHead | null {
  const row = db.prepare('SELECT seq, hash FROM events ORDER BY seq DESC LIMIT 1').get();
  if (row === undefined) return null;
  return { seq: Number(row['seq']), hash: String(row['hash']) };
}

/**
 * Appends one event to the chain and returns the row as stored.
 *
 * Must run inside the caller's transaction: the event and the state change it
 * records commit together, or neither does. The new `seq` is one past the current
 * head and the hash chains from the head, so two appends in one transaction build
 * on each other.
 */
export function appendEvent(db: DatabaseSync, input: AppendEventInput): EventRow {
  if (!isInTransaction(db)) {
    throw new NovaError('INTERNAL', 'an event must be written inside a transaction', {
      hint: 'Call appendEvent inside withTx(), so the event and its change commit together.',
    });
  }

  const now = input.now ?? new Date();
  const head = readChainHead(db);
  const event: ChainEvent = {
    seq: head === null ? 1 : head.seq + 1,
    at: input.at ?? now.toISOString(),
    actor: input.actor,
    route: input.route,
    type: input.type,
    subject: input.subject,
    data: input.data ?? {},
  };

  // Both values are computed before the insert, so a value canonical JSON refuses
  // throws with nothing written.
  const prevHash = head === null ? GENESIS_PREV_HASH : head.hash;
  const hash = eventHash(prevHash, event);
  const dataJson = canonicalJson(event.data);
  const createdAt = now.toISOString();

  db.prepare(
    `INSERT INTO events (seq, at, actor, route, type, subject, data_json, prev_hash, hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(event.seq, event.at, event.actor, event.route, event.type, event.subject, dataJson, prevHash, hash, createdAt);

  return { ...event, prev_hash: prevHash, hash, created_at: createdAt };
}

/**
 * Recomputes the chain from the first event to the last and reports what
 * disagrees: a missing `seq`, a broken link, a hash that is not the event's, a
 * `data_json` that is not canonical JSON, and any recorded head the chain does not
 * reach or does not carry.
 */
export function verifyChain(db: DatabaseSync, options: ChainCheckOptions = {}): ChainStatus {
  // Two records can name one seq with different hashes; each is checked.
  const heads = options.heads ?? [];

  const problems: ChainProblem[] = [];
  let previous: ChainHead | null = null;
  let checked = 0;

  for (const row of db.prepare('SELECT * FROM events ORDER BY seq ASC').iterate()) {
    const event = stored(row);
    const expectedSeq: number = previous === null ? 1 : previous.seq + 1;
    if (event.seq !== expectedSeq) {
      problems.push({ kind: 'gap', seq: event.seq, expected: String(expectedSeq), actual: String(event.seq) });
    }

    const expectedPrev = previous === null ? GENESIS_PREV_HASH : previous.hash;
    if (event.prev_hash !== expectedPrev) {
      problems.push({ kind: 'prev_hash', seq: event.seq, expected: expectedPrev, actual: event.prev_hash });
    }

    const data = dataField(event.data_json);
    if (data === null) {
      problems.push({ kind: 'data', seq: event.seq, expected: 'canonical JSON of an object', actual: event.data_json });
    } else {
      const recomputed = eventHash(event.prev_hash, eventOf(event, data));
      if (recomputed !== event.hash) {
        problems.push({ kind: 'hash', seq: event.seq, expected: recomputed, actual: event.hash });
      }
    }

    for (const head of heads) {
      if (head.seq === event.seq && head.hash !== event.hash) {
        problems.push({ kind: 'anchor', seq: event.seq, expected: head.hash, actual: event.hash });
      }
    }

    previous = { seq: event.seq, hash: event.hash };
    checked += 1;
  }

  for (const { seq, hash } of heads) {
    if (previous !== null && seq <= previous.seq) continue;
    const actual = previous === null ? null : `${previous.seq}:${previous.hash}`;
    problems.push({ kind: 'truncated', seq: null, expected: `${seq}:${hash}`, actual });
  }

  return { ok: problems.length === 0, checked, head: previous, problems };
}
