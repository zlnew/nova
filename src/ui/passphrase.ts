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
import { CHALLENGE_TTL_MS } from '../decisions/challenge.ts';
import type { DecisionKind, DecisionValues } from '../decisions/kinds.ts';
import { PASSPHRASE_RESET_KIND } from '../decisions/names.ts';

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

/**
 * The decision kind that resets a forgotten passphrase; terminal only.
 *
 * Declared in `decisions/names.ts`, which the command line can import; re-exported here so the
 * service side reads it beside the secret it guards, and there is one string either way.
 */
export { PASSPHRASE_RESET_KIND };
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
  /** When the persisted lockout lifts, or null when there is none. */
  readonly lockedUntil: string | null;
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

/**
 * The attempt list and the lock end, as one stored document.
 *
 * The lock end is stored beside the attempts because it cannot be derived from them: attempts
 * spread over the window reach the threshold late, and a lock recomputed from the window would
 * end when the oldest attempt leaves it, seconds after it began.
 */
interface AttemptState {
  readonly attempts: readonly string[];
  readonly lockedUntil: string | null;
}

/** The stored state, reading a bare array as "attempts only, no lock". */
function attemptStateOf(text: string): AttemptState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { attempts: [], lockedUntil: null };
  }
  if (Array.isArray(parsed)) {
    return { attempts: instantsOf(parsed), lockedUntil: null };
  }
  if (typeof parsed !== 'object' || parsed === null) return { attempts: [], lockedUntil: null };
  const record = parsed as { attempts?: unknown; locked_until?: unknown };
  return {
    attempts: instantsOf(record.attempts),
    lockedUntil: typeof record.locked_until === 'string' ? record.locked_until : null,
  };
}

/** The instants of a stored list, oldest first, ignoring damaged members. */
function instantsOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === 'string').sort();
}

function attemptStateJson(attempts: readonly string[], lockedUntil: string | null): string {
  return JSON.stringify({ attempts, locked_until: lockedUntil });
}

/** The stored secret, or undefined when the owner has not set one. */
export function readSecret(db: DatabaseSync): SecretRecord | undefined {
  const row = db.prepare('SELECT * FROM owner_secret WHERE id = 1').get();
  if (row === undefined) return undefined;
  const state = attemptStateOf(String(row['failed_attempts_json'] ?? '[]'));
  return {
    salt: String(row['salt']),
    hash: String(row['hash']),
    n: Number(row['n']),
    r: Number(row['r']),
    p: Number(row['p']),
    failedAttempts: state.attempts,
    lockedUntil: state.lockedUntil,
    createdAt: String(row['created_at']),
  };
}

/** Writes the secret row, replacing whatever it held. */
function writeSecret(
  db: DatabaseSync,
  material: SecretMaterial,
  state: AttemptState,
  at: string,
): void {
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
  ).run(
    material.salt,
    material.hash,
    material.n,
    material.r,
    material.p,
    attemptStateJson(state.attempts, state.lockedUntil),
    at,
  );
}

/** Attempts inside the lockout window ending at `now`. */
function recentAttempts(attempts: readonly string[], now: Date): string[] {
  const from = now.getTime() - LOCKOUT_WINDOW_MS;
  return attempts.filter((at) => {
    const parsed = Date.parse(at);
    return Number.isFinite(parsed) && parsed > from && parsed <= now.getTime();
  });
}

/** The lockout `now` sees: the persisted end, and how many attempts the window holds. */
export function lockoutOf(secret: SecretRecord | undefined, now: Date): Lockout {
  if (secret === undefined) return { locked: false, until: null, recent: 0 };
  const recent = recentAttempts(secret.failedAttempts, now).length;
  const until = secret.lockedUntil;
  if (until === null) return { locked: false, until: null, recent };
  const end = Date.parse(until);
  if (!Number.isFinite(end) || now.getTime() >= end) return { locked: false, until: null, recent };
  return { locked: true, until, recent };
}

/** What one recorded attempt leaves behind. */
export interface RecordedAttempt {
  /** Wrong passphrases inside the window, this one included. */
  readonly recent: number;
  /** When the lockout now lifts, or null when it did not start. */
  readonly lockedUntil: string | null;
}

/**
 * Records one wrong passphrase against the lockout, and writes the lock end when this attempt
 * is the one that reaches the threshold.
 *
 * Attempts older than the window are dropped, so the list never grows without bound. An
 * attempt refused *because* of the lockout never reaches here: it verified nothing, so it
 * cannot extend the lock, which always lasts the full ten minutes from the attempt that set it.
 */
export function recordFailedAttempt(db: DatabaseSync, now: Date): RecordedAttempt {
  const secret = readSecret(db);
  if (secret === undefined) {
    throw internalError('A passphrase attempt was recorded before any passphrase was set.');
  }

  const attempts = [...recentAttempts(secret.failedAttempts, now), now.toISOString()];
  const existing = secret.lockedUntil === null ? null : Date.parse(secret.lockedUntil);
  const reached = attempts.length >= LOCKOUT_THRESHOLD;
  const expired = existing === null || !Number.isFinite(existing) || existing <= now.getTime();
  const lockedUntil = reached && expired ? new Date(now.getTime() + LOCKOUT_MS).toISOString() : secret.lockedUntil;

  db.prepare('UPDATE owner_secret SET failed_attempts_json = ? WHERE id = 1').run(
    attemptStateJson(attempts, lockedUntil),
  );
  return { recent: attempts.length, lockedUntil };
}

/** Why a typed passphrase was not accepted. */
export type PassphraseRefusal = 'unset' | 'locked' | 'wrong';

/** What checking one typed passphrase answered. */
export type PassphraseVerdict =
  | { readonly accepted: true }
  | {
      readonly accepted: false;
      readonly reason: PassphraseRefusal;
      /** Wrong passphrases inside the window, this one included. */
      readonly recorded: number;
      /** When the lockout lifts, or null when none is in force. */
      readonly until: string | null;
    };

/**
 * Work to write in the same transaction as the attempt itself.
 *
 * The terminal route appends its refusal event here, so a recorded strike and the record that
 * explains it are never observable apart (NFR-03.4). It is not called for a refusal that
 * records nothing: an unset or a locked passphrase verified nothing, so there is no attempt to
 * pair with.
 */
export type AttemptRecorder = (tx: DatabaseSync, attempt: RecordedAttempt) => void;

/**
 * Checks one typed passphrase against the stored secret.
 *
 * Both routes check in this order, so the one lockout covers the terminal and the web UI
 * (NFR-03.4): a route with no passphrase set says so before asking anyone to type one
 * (FR-803.3), a locked route costs no hashing, and only then is the hash compared. A wrong
 * passphrase is counted before the refusal leaves, so the attempt survives the error it
 * causes. The typed text reaches nothing but the hash (NFR-02.4), and `alsoRecord` writes
 * beside the attempt in its transaction, so what a route records about it commits or rolls
 * back with it.
 */
export function judgePassphrase(
  db: DatabaseSync,
  candidate: string,
  now: Date,
  alsoRecord?: AttemptRecorder,
): PassphraseVerdict {
  const secret = readSecret(db);
  if (secret === undefined) return { accepted: false, reason: 'unset', recorded: 0, until: null };

  const lockout = lockoutOf(secret, now);
  if (lockout.locked) {
    return { accepted: false, reason: 'locked', recorded: lockout.recent, until: lockout.until };
  }

  if (verifyPassphrase(secret, candidate)) return { accepted: true };

  const recorded = withTx(db, (tx) => {
    const attempt = recordFailedAttempt(tx, now);
    alsoRecord?.(tx, attempt);
    return attempt;
  });
  return { accepted: false, reason: 'wrong', recorded: recorded.recent, until: recorded.lockedUntil };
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

/**
 * Refuses a reset decision that does not authorise setting a passphrase.
 *
 * A reset is a way past a forgotten passphrase, so it authorises one set and no more, and only
 * for as long as the challenge behind it could have lived: a decision left unused expires with
 * the challenge it came from.
 */
function assertResetDecision(db: DatabaseSync, decisionId: string, now: Date): void {
  const row = db.prepare('SELECT kind, route, created_at FROM decisions WHERE id = ?').get(decisionId);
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
  const committed = Date.parse(String(row['created_at']));
  if (!Number.isFinite(committed) || now.getTime() - committed > CHALLENGE_TTL_MS) {
    throw refusedError(
      `Reset decision ${decisionId} was made more than ten minutes ago.`,
      'Run "nova passphrase reset" again and type the new passphrase straight away.',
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
      assertResetDecision(tx, request.resetDecision, request.now);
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

    writeSecret(tx, hashPassphrase(next), { attempts: [], lockedUntil: null }, at);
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
 * The facts hold the state of the lockout and when the passphrase was set, never a secret.
 * Committing records the decision and nothing else: the new passphrase is typed immediately
 * afterwards and comes back through `setPassphrase`, which is where the lockout is cleared.
 * A commit that is never followed by a new passphrase therefore changes nothing.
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
      clears: 'nothing yet: a new passphrase is typed next, and setting it clears the lockout',
    };
  },
  // The decision authorises one set; the lockout is cleared when that set happens.
  effect: () => {},
};
