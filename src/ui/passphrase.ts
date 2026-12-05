/**
 * The passphrase that guards UI decisions.
 *
 * Only a salted scrypt hash is ever stored (NFR-02.4): the passphrase itself never reaches the
 * database, an event, a challenge or the log. Setting or changing it is confined to an
 * interactive terminal (FR-801.1), and a forgotten passphrase is recovered by a terminal-only
 * decision that then takes a new one without the old (FR-801.2).
 *
 * The row also carries the attempts the UI lockout counts (NFR-03.4). A wrong passphrase
 * appends the instant of the attempt; five of them inside ten minutes refuse UI decisions for
 * ten minutes, and a reset empties the list.
 */
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { internalError, refusedError, usageError } from '../core/errors.ts';
import { appendEvent } from '../core/events.ts';
import { withTx } from '../store/db.ts';
import type { DecisionKind, DecisionValues } from '../decisions/kinds.ts';

/** scrypt cost parameters; NFR-02.4 fixes all three. */
export const SCRYPT_N = 2 ** 15;
export const SCRYPT_R = 8;
export const SCRYPT_P = 1;
/** Bytes of random salt per stored hash. */
export const SALT_BYTES = 16;
/** Bytes of derived key per stored hash. */
export const KEY_BYTES = 32;

/**
 * Memory scrypt may use. These parameters need 128 * N * r = 32 MiB, which is the whole of
 * Node's default budget, so the ceiling is raised above it.
 */
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

/** How many wrong passphrases inside the window refuse UI decisions. */
export const LOCKOUT_THRESHOLD = 5;
/** How far back a wrong passphrase still counts. */
export const LOCKOUT_WINDOW_MS = 10 * 60 * 1000;
/** How long UI decisions are refused once the threshold is reached. */
export const LOCKOUT_MS = 10 * 60 * 1000;

/** The decision kind that resets a forgotten passphrase; terminal only. */
export const PASSPHRASE_RESET_KIND = 'passphrase.reset';
/** What that decision is about. */
export const PASSPHRASE_SUBJECT = 'passphrase';

/** One stored secret, as the row holds it. */
export interface SecretRecord {
  readonly salt: string;
  readonly hash: string;
  readonly n: number;
  readonly r: number;
  readonly p: number;
  /** Instants of the wrong passphrases the lockout counts, oldest first. */
  readonly failedAttempts: readonly string[];
  /** When the stored hash was written. */
  readonly createdAt: string;
}

/** A freshly derived hash, before it is stored. */
export interface SecretMaterial {
  readonly salt: string;
  readonly hash: string;
  readonly n: number;
  readonly r: number;
  readonly p: number;
}

/** The lockout as one instant sees it. */
export interface Lockout {
  readonly locked: boolean;
  /** When the lockout lifts, or null when there is none. */
  readonly until: string | null;
  /** Wrong passphrases inside the window. */
  readonly recent: number;
}

/** Refuses a passphrase that cannot be used, before any work is done. */
function assertPassphrase(value: unknown): string {
  if (typeof value !== 'string' || value === '') {
    throw usageError('A passphrase needs at least one character.', 'Type a passphrase and press enter.');
  }
  return value;
}

/** Memory scrypt needs for one call at these parameters. */
function maxmemFor(n: number, r: number): number {
  return Math.max(SCRYPT_MAXMEM, 128 * n * r * 2);
}

/** Derives the key for one passphrase and salt. */
function derive(passphrase: string, salt: Buffer, params: { n: number; r: number; p: number }, keyBytes: number): Buffer {
  return scryptSync(passphrase, salt, keyBytes, {
    N: params.n,
    r: params.r,
    p: params.p,
    maxmem: maxmemFor(params.n, params.r),
  });
}

/** Derives a new hash with a random salt. */
export function hashPassphrase(passphrase: string): SecretMaterial {
  const salt = randomBytes(SALT_BYTES);
  const key = derive(assertPassphrase(passphrase), salt, { n: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P }, KEY_BYTES);
  return {
    salt: salt.toString('hex'),
    hash: key.toString('hex'),
    n: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  };
}

/**
 * Compares two derived keys byte by byte without stopping at the first difference, so how long
 * the comparison runs does not depend on how much of the key matched (NFR-02.4). Two keys of
 * different lengths cannot be compared this way, and that is a refusal rather than a false.
 */
export function constantTimeEquals(left: Buffer, right: Buffer): boolean {
  return timingSafeEqual(left, right);
}

/** True when the candidate derives the stored key. */
export function verifyPassphrase(secret: SecretRecord, candidate: string): boolean {
  if (typeof candidate !== 'string' || candidate === '') return false;
  const stored = Buffer.from(secret.hash, 'hex');
  const derived = derive(candidate, Buffer.from(secret.salt, 'hex'), secret, KEY_BYTES);
  try {
    return constantTimeEquals(stored, derived);
  } catch (error) {
    throw internalError(
      `The stored passphrase hash cannot be compared with the one derived: ${(error as Error).message}`,
      'The stored row is damaged; set a new passphrase in your terminal.',
    );
  }
}

/** Every instant of the stored list, oldest first, ignoring damaged members. */
function attemptsOf(text: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((entry): entry is string => typeof entry === 'string').sort();
}

/** The stored secret, or undefined when the owner has not set one. */
export function readSecret(db: DatabaseSync): SecretRecord | undefined {
  const row = db.prepare('SELECT * FROM owner_secret WHERE id = 1').get();
  if (row === undefined) return undefined;
  return {
    salt: String(row['salt']),
    hash: String(row['hash']),
    n: Number(row['n']),
    r: Number(row['r']),
    p: Number(row['p']),
    failedAttempts: attemptsOf(String(row['failed_attempts_json'] ?? '[]')),
    createdAt: String(row['created_at']),
  };
}

/** Writes the secret row, replacing whatever it held. */
function writeSecret(db: DatabaseSync, material: SecretMaterial, failures: readonly string[], at: string): void {
  db.prepare(
    `INSERT INTO owner_secret (id, salt, hash, n, r, p, failed_attempts_json, created_at)
     VALUES (1, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       salt = excluded.salt,
       hash = excluded.hash,
       n = excluded.n,
       r = excluded.r,
       p = excluded.p,
       failed_attempts_json = excluded.failed_attempts_json,
       created_at = excluded.created_at`,
  ).run(material.salt, material.hash, material.n, material.r, material.p, JSON.stringify(failures), at);
}

/** Attempts inside the lockout window ending at `now`. */
function recentAttempts(attempts: readonly string[], now: Date): string[] {
  const from = now.getTime() - LOCKOUT_WINDOW_MS;
  return attempts.filter((at) => {
    const parsed = Date.parse(at);
    return Number.isFinite(parsed) && parsed > from && parsed <= now.getTime();
  });
}

/** The lockout `now` sees: the threshold reached inside the window refuses for ten minutes. */
export function lockoutOf(secret: SecretRecord | undefined, now: Date): Lockout {
  if (secret === undefined) return { locked: false, until: null, recent: 0 };
  const recent = recentAttempts(secret.failedAttempts, now);
  if (recent.length < LOCKOUT_THRESHOLD) return { locked: false, until: null, recent: recent.length };
  const reached = Date.parse(recent[LOCKOUT_THRESHOLD - 1] as string);
  const until = new Date(reached + LOCKOUT_MS);
  return { locked: now.getTime() < until.getTime(), until: until.toISOString(), recent: recent.length };
}

/**
 * Records one wrong passphrase against the lockout and returns the count now inside the
 * window. Attempts older than the window are dropped, so the list never grows without bound.
 */
export function recordFailedAttempt(db: DatabaseSync, now: Date): number {
  const secret = readSecret(db);
  if (secret === undefined) {
    throw internalError('A passphrase attempt was recorded before any passphrase was set.');
  }
  const kept = [...recentAttempts(secret.failedAttempts, now), now.toISOString()];
  db.prepare('UPDATE owner_secret SET failed_attempts_json = ? WHERE id = 1').run(JSON.stringify(kept));
  return kept.length;
}

/** Empties the lockout without touching the stored hash. */
export function clearFailedAttempts(db: DatabaseSync): void {
  db.prepare('UPDATE owner_secret SET failed_attempts_json = ? WHERE id = 1').run('[]');
}

/** How a passphrase came to be set. */
export type SetVia = 'first' | 'current' | 'reset';

export interface SetPassphraseRequest {
  /** The passphrase in force, required to change it. */
  readonly current?: string | undefined;
  readonly next: string;
  /** A committed `passphrase.reset` decision, the way back from a forgotten passphrase. */
  readonly resetDecision?: string | undefined;
  readonly now: Date;
}

export interface SetPassphraseResult {
  readonly via: SetVia;
  readonly created: boolean;
  readonly at: string;
}

/** True when a passphrase-set event already used this reset decision. */
function resetDecisionUsed(db: DatabaseSync, decisionId: string): boolean {
  for (const row of db.prepare("SELECT data_json FROM events WHERE type = 'passphrase.set'").all()) {
    try {
      const data = JSON.parse(String(row['data_json'])) as Record<string, unknown>;
      if (data['decision_id'] === decisionId) return true;
    } catch {
      // A row the chain cannot read cannot name this decision.
    }
  }
  return false;
}

/** Refuses a reset decision that does not authorise setting a passphrase. */
function assertResetDecision(db: DatabaseSync, decisionId: string): void {
  const row = db.prepare('SELECT kind, route FROM decisions WHERE id = ?').get(decisionId);
  if (row === undefined) {
    throw refusedError(
      `No decision ${decisionId} is recorded.`,
      'Run "nova passphrase reset" in an interactive terminal to record one.',
    );
  }
  if (String(row['kind']) !== PASSPHRASE_RESET_KIND) {
    throw refusedError(
      `Decision ${decisionId} is a "${String(row['kind'])}, not a passphrase reset.`,
      'Only a passphrase reset opens the way past a forgotten passphrase.',
    );
  }
  if (String(row['route']) !== 'terminal') {
    throw refusedError(
      'A passphrase reset is decided in an interactive terminal only.',
      'Run "nova passphrase reset" in your terminal.',
    );
  }
  if (resetDecisionUsed(db, decisionId)) {
    throw refusedError(
      `Reset decision ${decisionId} has already been used to set a passphrase.`,
      'A reset is used once; record another one with "nova passphrase reset".',
    );
  }
}

/**
 * Sets the passphrase: the first one needs nothing, a change needs the one in force, and a
 * forgotten one needs a committed reset decision. The new hash is written with an empty
 * lockout, and the event that records it carries no secret.
 */
export function setPassphrase(db: DatabaseSync, request: SetPassphraseRequest): SetPassphraseResult {
  const next = assertPassphrase(request.next);
  const at = request.now.toISOString();

  return withTx(db, (tx) => {
    const secret = readSecret(tx);
    let via: SetVia;

    if (secret === undefined) {
      via = 'first';
    } else if (request.resetDecision !== undefined) {
      assertResetDecision(tx, request.resetDecision);
      via = 'reset';
    } else if (request.current === undefined) {
      throw refusedError(
        'Changing the passphrase needs the current one.',
        'Run "nova passphrase set" and type the current passphrase; a forgotten one is reset with "nova passphrase reset".',
      );
    } else if (!verifyPassphrase(secret, request.current)) {
      throw refusedError(
        'That is not the current passphrase.',
        'Type the passphrase in force, or reset it with "nova passphrase reset" in your terminal.',
      );
    } else {
      via = 'current';
    }

    writeSecret(tx, hashPassphrase(next), [], at);
    appendEvent(tx, {
      actor: 'owner',
      route: 'terminal',
      type: 'passphrase.set',
      subject: PASSPHRASE_SUBJECT,
      data: {
        via,
        decision_id: request.resetDecision ?? '',
        replaced: secret !== undefined,
      },
      at,
      now: request.now,
    });

    return { via, created: secret === undefined, at };
  });
}

/** The instant a `passphrase.reset` decision is prepared for, as its input carries it. */
function instantOf(input: DecisionValues): Date {
  const at = input['at'];
  if (typeof at !== 'string') {
    throw usageError(
      'A passphrase reset needs the instant it is prepared for.',
      'Prepare it with input {"at": "<ISO-8601>"}.',
    );
  }
  const parsed = new Date(at);
  if (Number.isNaN(parsed.getTime())) {
    throw usageError(`"${at}" is not an instant.`, 'Send the time as an ISO-8601 string.');
  }
  return parsed;
}

/**
 * Resetting a forgotten passphrase: what the owner is shown, and what committing it changes.
 *
 * The facts hold the state of the lockout and when the passphrase was set, never a secret;
 * committing clears the lockout, and the new passphrase is supplied afterwards by the command
 * that ran the decision.
 */
export const passphraseResetKind: DecisionKind = {
  name: PASSPHRASE_RESET_KIND,
  terminalOnly: true,
  facts: (db, _subject, input) => {
    const now = instantOf(input);
    const secret = readSecret(db);
    const lockout = lockoutOf(secret, now);
    return {
      configured: secret !== undefined,
      set_at: secret?.createdAt ?? null,
      lockout: { locked: lockout.locked, until: lockout.until, recorded: lockout.recent },
      clears: 'the UI lockout, and then a new passphrase is typed',
    };
  },
  effect: (db) => {
    clearFailedAttempts(db);
  },
};
