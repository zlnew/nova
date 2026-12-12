/**
 * Challenges and the commit of an owner decision.
 *
 * A challenge freezes what the owner was shown and the digest of it, and lives ten minutes.
 * Committing rebuilds the same document from the live database: when anything moved, the
 * decision is refused rather than written against a state the owner never saw. A successful
 * commit writes the decision row, the kind's effect and the event in one transaction, so the
 * record and what it changed are never observable apart.
 *
 * The input a kind was prepared with is stored beside the shown document, because it is what
 * the rebuild needs; the digest covers the shown document alone, so the owner and the service
 * always agree on what was confirmed.
 */
import type { DatabaseSync } from 'node:sqlite';
import { canonicalJson, sha256Hex } from '../core/canonical.ts';
import { decisionRefusedError, internalError, notFoundError, refusedError, usageError } from '../core/errors.ts';
import { appendEvent } from '../core/events.ts';
import { faultPoint } from '../core/fault.ts';
import { withTx } from '../store/db.ts';
import { ulid } from '../store/id.ts';
import type { DecisionEnv, DecisionKinds, DecisionRoute, DecisionValues, ShownDecision } from './kinds.ts';

/** How long a prepared challenge stays usable. */
export const CHALLENGE_TTL_MS = 10 * 60 * 1000;

/** Characters of the digest the owner types back. */
export const DIGEST_LENGTH = 8;

/** The digest of a shown document: the first eight hex of the hash of its canonical JSON. */
export function shownDigest(shown: ShownDecision): string {
  return sha256Hex(canonicalJson(shown)).slice(0, DIGEST_LENGTH);
}

/** Builds the document a challenge shows and a digest covers. */
export function buildShown(kind: string, subject: string, facts: DecisionValues): ShownDecision {
  return { kind, subject, facts };
}

/** What a challenge stores: the shown document plus the input that shaped it. */
interface StoredChallenge {
  readonly shown: ShownDecision;
  readonly input: DecisionValues;
}

export interface PrepareRequest {
  readonly kind: string;
  readonly subject: string;
  readonly input?: DecisionValues | undefined;
  /** Clock; defaults to now. Tests pass a fixed date. */
  readonly now?: Date | undefined;
}

export interface PreparedChallenge {
  readonly challenge_id: string;
  readonly shown: ShownDecision;
  readonly digest: string;
  readonly expires_at: string;
}

export interface CommitRequest {
  readonly challenge_id: string;
  readonly route: DecisionRoute;
  /** The digest typed in the terminal. Required on the terminal route. */
  readonly typed?: string | undefined;
  readonly note?: string | undefined;
  /** Clock; defaults to now. Tests pass a fixed date. */
  readonly now?: Date | undefined;
}

/** What a commit returns, and what the CLI prints afterwards. */
export interface CommittedPayload {
  readonly decision_id: string;
  readonly kind: string;
  readonly subject: string;
  readonly route: DecisionRoute;
  readonly digest: string;
  readonly at: string;
}

/** Narrowing helper for the values a request may carry. */
function objectOf(value: unknown, label: string): DecisionValues {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw usageError(`The decision ${label} must be a JSON object.`, 'Send strings, integers, booleans, null, arrays and objects.');
  }
  const record = value as DecisionValues;
  try {
    // Canonical JSON is the storage form; a value it cannot write must be refused here.
    canonicalJson(record);
  } catch (error) {
    throw usageError(`The decision ${label} cannot be stored: ${(error as Error).message}.`, 'Send integers rather than fractions.');
  }
  return record;
}

function subjectOf(subject: string): string {
  if (typeof subject !== 'string' || subject.trim() === '') {
    throw usageError('A decision needs a subject: what it is about.', 'Pass the record it decides, such as a spec path or a task key.');
  }
  return subject;
}

/**
 * Issues a challenge: what the owner will see, its digest, and when it stops being usable.
 * Nothing about the decision is written yet; only the challenge row is.
 */
export function prepareDecision(
  kinds: DecisionKinds,
  db: DatabaseSync,
  request: PrepareRequest,
  env: DecisionEnv = {},
): PreparedChallenge {
  const now = request.now ?? new Date();
  const kind = kinds.get(request.kind);
  if (kind === undefined) {
    const known = kinds.names();
    throw refusedError(
      `This service does not serve the decision kind "${request.kind}".`,
      known.length === 0 ? 'No decision kind is registered in this build.' : `Known kinds: ${known.join(', ')}.`,
    );
  }

  const subject = subjectOf(request.subject);
  const input = objectOf(request.input ?? {}, 'input');
  const shown = buildShown(kind.name, subject, kind.facts(db, subject, input, env));
  const digest = shownDigest(shown);
  const expiresAt = new Date(now.getTime() + CHALLENGE_TTL_MS).toISOString();
  const id = ulid(now.getTime());
  const stored: StoredChallenge = { shown, input };

  db.prepare(
    `INSERT INTO challenges (id, kind, subject, shown_blob, digest, expires_at, used_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
  ).run(id, kind.name, subject, canonicalJson(stored), digest, expiresAt, now.toISOString());
  // The challenge is open and no decision was committed with it: a stop here is row 12 of the
  // recovery table, and the next start expires what it finds open.
  faultPoint('K12');

  return { challenge_id: id, shown, digest, expires_at: expiresAt };
}

/** One challenge row, read back with its stored document parsed. */
export interface Challenge {
  readonly id: string;
  readonly kind: string;
  readonly subject: string;
  readonly shown: ShownDecision;
  readonly input: DecisionValues;
  readonly digest: string;
  readonly expires_at: string;
  readonly used_at: string | null;
}

function storedOf(text: string, id: string): StoredChallenge {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw internalError(`The stored challenge ${id} is not JSON.`, 'The challenge row is damaged; prepare the decision again.');
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw internalError(`The stored challenge ${id} is not a document.`, 'The challenge row is damaged; prepare the decision again.');
  }
  const record = parsed as { shown?: unknown; input?: unknown };
  const shown = record.shown;
  if (
    typeof shown !== 'object' ||
    shown === null ||
    typeof (shown as ShownDecision).kind !== 'string' ||
    typeof (shown as ShownDecision).subject !== 'string' ||
    typeof (shown as ShownDecision).facts !== 'object' ||
    (shown as ShownDecision).facts === null
  ) {
    throw internalError(`The stored challenge ${id} has no shown document.`, 'The challenge row is damaged; prepare the decision again.');
  }
  const input = typeof record.input === 'object' && record.input !== null ? (record.input as DecisionValues) : {};
  return { shown: shown as ShownDecision, input };
}

/**
 * Expires every challenge a previous process left open.
 *
 * A challenge belongs to the process that issued it: what the owner was shown may have moved
 * since, and the decision it would have committed never committed. So a start gives each open
 * challenge the moment it stopped being usable — the start itself — and a commit against one is
 * refused as expired rather than rebuilt against a state nobody looked at (row 12 of the
 * recovery table). Nothing is deleted: the owner's attempt stays readable.
 */
export function expireOpenChallenges(db: DatabaseSync, now: Date): number {
  // A millisecond before the start, so that a commit in the same millisecond as the start is
  // refused too: expiry is compared with `now > expires_at`.
  const past = new Date(now.getTime() - 1).toISOString();
  const written = db
    .prepare('UPDATE challenges SET expires_at = ? WHERE used_at IS NULL AND expires_at > ?')
    .run(past, past);
  return Number(written.changes);
}

/** Reads one challenge, or undefined when no such row exists. */
export function readChallenge(db: DatabaseSync, id: string): Challenge | undefined {
  const row = db.prepare('SELECT * FROM challenges WHERE id = ?').get(id);
  if (row === undefined) return undefined;
  const stored = storedOf(String(row['shown_blob']), id);
  const usedAt = row['used_at'];
  return {
    id: String(row['id']),
    kind: String(row['kind']),
    subject: String(row['subject']),
    shown: stored.shown,
    input: stored.input,
    digest: String(row['digest']),
    expires_at: String(row['expires_at']),
    used_at: usedAt === null || usedAt === undefined ? null : String(usedAt),
  };
}

/** What a challenge was issued for, for recording a refused attempt on it. */
export function challengeTarget(db: DatabaseSync, id: string): { kind: string; subject: string } | undefined {
  const row = db.prepare('SELECT kind, subject FROM challenges WHERE id = ?').get(id);
  if (row === undefined) return undefined;
  return { kind: String(row['kind']), subject: String(row['subject']) };
}

/**
 * Reads the challenge a commit names, refusing one that is missing, spent or expired.
 *
 * A commit and the check in front of it read the challenge this way, in this order, so a
 * challenge that can no longer be used refuses as itself rather than as whatever was typed
 * against it (FR-803.1, FR-803.2).
 */
export function openChallenge(db: DatabaseSync, id: string, now: Date): Challenge {
  const challenge = readChallenge(db, id);
  if (challenge === undefined) {
    throw notFoundError(
      `No challenge ${id}.`,
      'Prepare the decision first; the challenge id is the one just issued.',
    );
  }
  if (challenge.used_at !== null) {
    throw decisionRefusedError('This challenge was already used.', 'Prepare the decision again to get a new challenge.');
  }
  if (now.getTime() > Date.parse(challenge.expires_at)) {
    throw decisionRefusedError(
      `This challenge expired at ${challenge.expires_at}.`,
      'Prepare the decision again; a challenge lasts ten minutes.',
    );
  }
  return challenge;
}

function routeOf(route: string): DecisionRoute {
  if (route === 'ui' || route === 'terminal') return route;
  throw usageError(`"${route}" is not a decision route.`, 'A decision is made in the UI or in an interactive terminal.');
}

function assertTypedDigest(challenge: Challenge, request: CommitRequest): void {
  const typed = (request.typed ?? '').trim().toLowerCase();
  if (typed === '') {
    throw decisionRefusedError('A terminal decision needs the digest typed back.', 'Type the eight characters printed with the decision.');
  }
  if (typed !== challenge.digest) {
    throw decisionRefusedError('The typed digest is not the one this decision showed.', 'Prepare the decision again and type the digest it prints.');
  }
}

/**
 * Commits a challenge: the decision row, the kind's effect and the event, in one transaction.
 *
 * Refusals all leave the challenge as it was, except a successful commit, which consumes it.
 * A refusal therefore costs the owner nothing but the attempt.
 */
export function commitDecision(
  kinds: DecisionKinds,
  db: DatabaseSync,
  request: CommitRequest,
  env: DecisionEnv = {},
): CommittedPayload {
  const now = request.now ?? new Date();
  const route = routeOf(request.route);

  return withTx(db, (tx) => {
    const challenge = openChallenge(tx, request.challenge_id, now);

    const kind = kinds.get(challenge.kind);
    if (kind === undefined) {
      throw decisionRefusedError(
        `This service no longer serves the decision kind "${challenge.kind}".`,
        'Prepare the decision again once the kind is available.',
      );
    }
    if (kind.terminalOnly === true && route !== 'terminal') {
      throw decisionRefusedError(
        `"${kind.name}" can only be decided in an interactive terminal.`,
        'Run the command in your terminal.',
      );
    }
    if (route === 'terminal') assertTypedDigest(challenge, request);

    const rebuilt = buildShown(kind.name, challenge.subject, kind.facts(tx, challenge.subject, challenge.input, env));
    if (canonicalJson(rebuilt) !== canonicalJson(challenge.shown)) {
      throw decisionRefusedError(
        'What this decision showed has changed since the challenge was issued.',
        'Review the current state and prepare the decision again.',
      );
    }
    if (shownDigest(rebuilt) !== challenge.digest) {
      throw internalError(
        `The stored digest of challenge ${challenge.id} does not describe the document it showed.`,
        'The challenge row is damaged; prepare the decision again.',
      );
    }

    const at = now.toISOString();
    const consumed = tx
      .prepare('UPDATE challenges SET used_at = ? WHERE id = ? AND used_at IS NULL')
      .run(at, challenge.id);
    if (Number(consumed.changes) !== 1) {
      throw decisionRefusedError('This challenge was already used.', 'Prepare the decision again to get a new challenge.');
    }

    const decisionId = ulid(now.getTime());
    tx.prepare(
      `INSERT INTO decisions (id, kind, subject, route, shown_digest, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(decisionId, kind.name, challenge.subject, route, challenge.digest, request.note ?? null, at);

    kind.effect(
      tx,
      {
        id: decisionId,
        kind: kind.name,
        subject: challenge.subject,
        route,
        digest: challenge.digest,
        note: request.note,
        facts: rebuilt.facts,
        at: now,
      },
      env,
    );

    appendEvent(tx, {
      actor: 'owner',
      route,
      type: 'decision.committed',
      subject: challenge.subject,
      data: { decision_id: decisionId, kind: kind.name, digest: challenge.digest },
      at,
      now,
    });

    return {
      decision_id: decisionId,
      kind: kind.name,
      subject: challenge.subject,
      route,
      digest: challenge.digest,
      at,
    };
  });
}
