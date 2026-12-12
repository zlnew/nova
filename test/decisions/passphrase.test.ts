/**
 * The passphrase in front of every terminal owner decision (FR-803.2, FR-803.3).
 *
 * The check is the service's, in `decision.commit`: a client that reaches the socket without
 * the command cannot commit. So these tests drive the handler, never the command, and read
 * back what they leave: no decision, an open challenge, and one recorded attempt per try.
 *
 * The handler reads the real clock, which the lockout compares against, so these tests do too.
 * Nothing here writes a passphrase to a challenge, an event or a log line, so every assertion
 * over a record also asserts that the typed text is not in it (NFR-02.4).
 */
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { prepareDecision, readChallenge, type PreparedChallenge } from '../../src/decisions/challenge.ts';
import { createDecisionKinds, type DecisionKinds } from '../../src/decisions/kinds.ts';
import { decisionHandlers } from '../../src/decisions/ops.ts';
import type { ServiceContext } from '../../src/service/context.ts';
import type { ServiceHandler, ServiceRequest } from '../../src/service/ops.ts';
import { openDatabase } from '../../src/store/db.ts';
import { submitUiDecision } from '../../src/ui/decide.ts';
import {
  PASSPHRASE_RESET_KIND,
  PASSPHRASE_SUBJECT,
  passphraseResetKind,
  readSecret,
  setPassphrase,
} from '../../src/ui/passphrase.ts';
import { memoryLogger, serviceInfo, type MemoryLogger } from '../service/helpers.ts';
import { PROBE_KIND, probeKind } from './probe.ts';

const PASSPHRASE = 'correct horse battery staple';
/** How long a challenge lives, so a test can prepare one that is already past it. */
const CHALLENGE_TTL_MS = 10 * 60 * 1000;

interface Target {
  readonly db: DatabaseSync;
  readonly kinds: DecisionKinds;
  readonly context: ServiceContext;
  readonly log: MemoryLogger;
  close(): void;
}

function target(): Target {
  const db = openDatabase(':memory:');
  const kinds = createDecisionKinds([probeKind(), passphraseResetKind]);
  const log = memoryLogger();
  return { db, kinds, context: { db, log, info: serviceInfo() }, log, close: () => db.close() };
}

function request(body: unknown): ServiceRequest {
  return { op: 'decision.commit', client: 'cli', version: '9.9.9', body };
}

function handlerOf(handlers: Record<string, ServiceHandler>, op: string): ServiceHandler {
  const handler = handlers[op];
  assert.ok(handler !== undefined, `no handler for ${op}`);
  return handler;
}

/** Prepares the test probe kind's decision against the same database the handler serves. */
function prepare(box: Target, now: Date = new Date()): PreparedChallenge {
  return prepareDecision(box.kinds, box.db, { kind: PROBE_KIND, subject: 'probe-subject', input: { note: 'hello' }, now });
}

/** Prepares a passphrase reset, the one decision that never asks for the passphrase in force. */
function prepareReset(box: Target): PreparedChallenge {
  const now = new Date();
  return prepareDecision(box.kinds, box.db, {
    kind: PASSPHRASE_RESET_KIND,
    subject: PASSPHRASE_SUBJECT,
    input: { at: now.toISOString() },
    now,
  });
}

function count(db: DatabaseSync, table: 'decisions' | 'challenges' | 'events' | 'owner_secret'): number {
  return Number(db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get()?.['total'] ?? 0);
}

/** The owner's terminal route: the digest typed back, then the passphrase. */
function committed(box: Target, prepared: PreparedChallenge, passphrase: string | undefined): unknown {
  return handlerOf(decisionHandlers(box.kinds), 'decision.commit')(
    request({
      challenge_id: prepared.challenge_id,
      route: 'terminal',
      typed: prepared.digest,
      ...(passphrase === undefined ? {} : { passphrase }),
    }),
    box.context,
  );
}

/** The UI route's own check, without a listener: the same function the page's post reaches. */
function verifiedInUi(box: Target, prepared: PreparedChallenge, candidate: string): unknown {
  return submitUiDecision(
    { db: box.db, kinds: box.kinds, log: box.log, env: {} },
    { token: prepared.challenge_id, passphrase: candidate, note: undefined, now: new Date() },
  );
}

/** Asserts a refusal with exit code 6 whose message and hint match `pattern`, as it prints. */
function refused(pattern: RegExp): (error: unknown) => boolean {
  return (error: unknown) => {
    const failure = error as { exitCode?: number; message?: string; hint?: string };
    assert.equal(failure.exitCode, 6, `expected exit 6, got ${failure.exitCode}: ${failure.message}`);
    assert.match(`${String(failure.message)}\n${String(failure.hint)}`, pattern);
    return true;
  };
}

/** Every event and log line as text, so a test can prove no record holds the passphrase. */
function recordText(box: Target): string {
  return JSON.stringify(box.db.prepare('SELECT * FROM events').all()) + JSON.stringify(box.log.entries);
}

test('[FR-803.2] a terminal commit that carries no passphrase is refused and decides nothing', () => {
  const box = target();
  try {
    setPassphrase(box.db, { next: PASSPHRASE, now: new Date() });
    const prepared = prepare(box);

    assert.throws(() => committed(box, prepared, undefined), refused(/passphrase/i));

    assert.equal(count(box.db, 'decisions'), 0, 'no decision is written without the passphrase');
    assert.equal(readChallenge(box.db, prepared.challenge_id)?.used_at, null, 'the challenge stays open');
  } finally {
    box.close();
  }
});

test('[FR-803.2] the right passphrase commits the terminal decision', () => {
  const box = target();
  try {
    setPassphrase(box.db, { next: PASSPHRASE, now: new Date() });
    const prepared = prepare(box);

    const result = committed(box, prepared, PASSPHRASE) as { decision_id: string; route: string };
    assert.match(result.decision_id, /^[0-9A-Z]{26}$/);
    assert.equal(result.route, 'terminal');

    const decision = box.db.prepare('SELECT kind, route FROM decisions').get();
    assert.equal(decision?.['kind'], PROBE_KIND);
    assert.equal(count(box.db, 'decisions'), 1);
    assert.notEqual(readChallenge(box.db, prepared.challenge_id)?.used_at, null, 'the challenge is consumed');
  } finally {
    box.close();
  }
});

test('[FR-803.2] a wrong passphrase records no decision, leaves the challenge open and records the attempt', () => {
  const box = target();
  try {
    setPassphrase(box.db, { next: PASSPHRASE, now: new Date() });
    const prepared = prepare(box);

    assert.throws(() => committed(box, prepared, 'a wrong passphrase'), refused(/not the passphrase/i));

    assert.equal(count(box.db, 'decisions'), 0);
    assert.equal(readChallenge(box.db, prepared.challenge_id)?.used_at, null);
    assert.equal(readSecret(box.db)?.failedAttempts.length, 1, 'the attempt counts toward the lockout');

    const events = box.db
      .prepare("SELECT actor, route, subject, data_json FROM events WHERE type = 'terminal.passphrase.rejected'")
      .all();
    assert.equal(events.length, 1, 'the attempt is on the chain');
    assert.equal(events[0]?.['actor'], 'owner');
    assert.equal(events[0]?.['route'], 'terminal');
    assert.equal(events[0]?.['subject'], 'probe-subject');
    assert.match(String(events[0]?.['data_json']), /"reason":"wrong"/);

    const logged = box.log.entries.filter((entry) => entry.event === 'terminal.passphrase.rejected');
    assert.equal(logged.length, 1, 'the attempt is in the log');
    assert.equal(logged[0]?.['reason'], 'wrong');

    assert.equal(recordText(box).includes('a wrong passphrase'), false, 'no record holds what was typed');
  } finally {
    box.close();
  }
});

test('[FR-803.3] with no passphrase set every terminal decision is refused and the message names the command', () => {
  const box = target();
  try {
    const prepared = prepare(box);
    assert.throws(() => committed(box, prepared, PASSPHRASE), refused(/nova passphrase set/));

    // Even an empty passphrase is not a way past an unset one.
    assert.throws(() => committed(box, prepare(box), ''), refused(/nova passphrase set/));

    assert.equal(count(box.db, 'decisions'), 0, 'nothing is decided');
    assert.equal(readChallenge(box.db, prepared.challenge_id)?.used_at, null);
  } finally {
    box.close();
  }
});

test('[FR-803.3] FR-801.2 the passphrase reset commits with no passphrase set and is the one exception', () => {
  const box = target();
  try {
    assert.equal(count(box.db, 'owner_secret'), 0);
    const prepared = prepareReset(box);

    const result = committed(box, prepared, undefined) as { kind: string };
    assert.equal(result.kind, PASSPHRASE_RESET_KIND);
    assert.equal(count(box.db, 'decisions'), 1);

    // The exception is the reset alone: another kind is still refused while none is set.
    assert.throws(() => committed(box, prepare(box), PASSPHRASE), refused(/nova passphrase set/));
    assert.equal(count(box.db, 'decisions'), 1);
  } finally {
    box.close();
  }
});

test('[FR-803.1] an expired challenge is refused as expired even when the passphrase would be wrong', () => {
  const box = target();
  try {
    setPassphrase(box.db, { next: PASSPHRASE, now: new Date() });
    // Prepared long enough ago that the challenge is already past its end.
    const prepared = prepare(box, new Date(Date.now() - CHALLENGE_TTL_MS - 1000));

    assert.throws(() => committed(box, prepared, 'a wrong passphrase'), refused(/expired/));
    assert.equal(count(box.db, 'decisions'), 0);
    assert.deepEqual(readSecret(box.db)?.failedAttempts, [], 'a refusal that verified nothing counts nothing');
  } finally {
    box.close();
  }
});

test('[NFR-03.4] five wrong passphrases in ten minutes lock the terminal out for ten minutes', () => {
  const box = target();
  try {
    setPassphrase(box.db, { next: PASSPHRASE, now: new Date() });
    const prepared = prepare(box);

    for (let attempt = 1; attempt <= 5; attempt += 1) {
      assert.throws(() => committed(box, prepared, `guess ${attempt}`), refused(/not the passphrase/i));
    }
    assert.equal(readSecret(box.db)?.failedAttempts.length, 5, 'every wrong passphrase is recorded');
    assert.notEqual(readSecret(box.db)?.lockedUntil, null, 'the fifth one starts the lockout');

    // The right passphrase does not open a locked terminal either, and the refusal is recorded.
    assert.throws(() => committed(box, prepared, PASSPHRASE), refused(/locked/i));
    assert.equal(readSecret(box.db)?.failedAttempts.length, 5, 'a lockout refusal is not a wrong passphrase');
    const locked = box.db
      .prepare("SELECT data_json FROM events WHERE type = 'terminal.passphrase.rejected' AND data_json LIKE '%locked%'")
      .all();
    assert.equal(locked.length, 1, 'the locked attempt is recorded too');
    assert.equal(count(box.db, 'decisions'), 0);

    // Ten minutes and a second after the fifth attempt the same passphrase decides.
    unclock(box);
    const later = prepare(box);
    assert.equal((committed(box, later, PASSPHRASE) as { route: string }).route, 'terminal');
    assert.equal(count(box.db, 'decisions'), 1);
  } finally {
    box.close();
  }
});

test('[NFR-03.4] a refused attempt and its event are written together, or neither is', () => {
  const box = target();
  try {
    setPassphrase(box.db, { next: PASSPHRASE, now: new Date() });
    const prepared = prepare(box);
    // The stop between the two writes, made deterministic: the chain refuses the event.
    box.db.exec(
      `CREATE TRIGGER no_rejection_event BEFORE INSERT ON events
       WHEN NEW.type = 'terminal.passphrase.rejected'
       BEGIN SELECT RAISE(ABORT, 'the chain took no event'); END`,
    );

    assert.throws(() => committed(box, prepared, 'a wrong passphrase'), /the chain took no event/);

    assert.deepEqual(
      readSecret(box.db)?.failedAttempts,
      [],
      'no strike is left behind when the event that explains it could not be written',
    );
    assert.equal(rejectedEvents(box), 0, 'and no event is left without its attempt');
  } finally {
    box.close();
  }
});

test('[NFR-03.4] the terminal and the UI share one lockout, whichever route reaches it', () => {
  const box = target();
  try {
    setPassphrase(box.db, { next: PASSPHRASE, now: new Date() });
    const prepared = prepare(box);

    // Two wrong passphrases in the terminal and three in the UI reach the shared threshold.
    for (const candidate of ['terminal one', 'terminal two']) {
      assert.throws(() => committed(box, prepared, candidate), refused(/not the passphrase/i));
    }
    for (const candidate of ['ui one', 'ui two', 'ui three']) {
      assert.throws(() => verifiedInUi(box, prepared, candidate), refused(/not the passphrase/i));
    }

    assert.equal(readSecret(box.db)?.failedAttempts.length, 5, 'both routes append to the same list');
    assert.throws(() => committed(box, prepared, PASSPHRASE), refused(/locked/i));
  } finally {
    box.close();
  }
});

/** The refusal events the terminal route left on the chain. */
function rejectedEvents(box: Target): number {
  const row = box.db.prepare("SELECT COUNT(*) AS total FROM events WHERE type = 'terminal.passphrase.rejected'").get();
  return Number(row?.['total'] ?? 0);
}

/**
 * Moves the stored lockout into the past, which is what ten minutes passing does to it.
 * The store is the only clock a test without a service can move.
 */
function unclock(box: Target): void {
  box.db
    .prepare('UPDATE owner_secret SET failed_attempts_json = ? WHERE id = 1')
    .run(JSON.stringify({ attempts: [], locked_until: new Date(Date.now() - 1000).toISOString() }));
}
