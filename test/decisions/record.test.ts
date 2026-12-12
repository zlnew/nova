import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { commitDecision, prepareDecision, readChallenge, type PreparedChallenge } from '../../src/decisions/challenge.ts';
import { createDecisionKinds, type DecisionKinds } from '../../src/decisions/kinds.ts';
import { decisionHandlers } from '../../src/decisions/ops.ts';
import type { ServiceContext } from '../../src/service/context.ts';
import type { ServiceHandler, ServiceRequest } from '../../src/service/ops.ts';
import { openDatabase } from '../../src/store/db.ts';
import { setPassphrase } from '../../src/ui/passphrase.ts';
import { memoryLogger, serviceInfo } from '../service/helpers.ts';
import { PROBE_KIND, probeIds, probeKind, type ProbeOptions } from './probe.ts';

const AT = Date.parse('2026-12-05T00:00:00.000Z');

/** The passphrase these fixtures are set up with. */
const PASSPHRASE = 'correct horse battery staple';

function at(offsetMs = 0): Date {
  return new Date(AT + offsetMs);
}

interface Fixture {
  readonly db: DatabaseSync;
  readonly kinds: DecisionKinds;
  readonly context: ServiceContext;
  close(): void;
}

function fixture(options: ProbeOptions = {}): Fixture {
  const db = openDatabase(':memory:');
  const kinds = createDecisionKinds([probeKind(options)]);
  return { db, kinds, context: { db, log: memoryLogger(), info: serviceInfo() }, close: () => db.close() };
}

function prepare(target: Fixture, now: Date = at()): PreparedChallenge {
  return prepareDecision(target.kinds, target.db, {
    kind: PROBE_KIND,
    subject: 'probe-subject',
    input: { note: 'probe note' },
    now,
  });
}

function commit(target: Fixture, challenge: PreparedChallenge, typed: string, now: Date = at()) {
  return commitDecision(target.kinds, target.db, {
    challenge_id: challenge.challenge_id,
    route: 'terminal',
    typed,
    now,
  });
}

function count(db: DatabaseSync, table: 'decisions' | 'challenges' | 'events' | 'decision_probe'): number {
  const exists = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  if (exists === undefined) return 0;
  return Number(db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get()?.['total'] ?? 0);
}

function handlerFor(handlers: Record<string, ServiceHandler>, op: string): ServiceHandler {
  const handler = handlers[op];
  assert.ok(handler !== undefined, `no handler for ${op}`);
  return handler;
}

function request(op: string, client: 'cli' | 'mcp', body: unknown): ServiceRequest {
  return { op, client, version: '9.9.9', body };
}

/** Asserts a refusal with exit code 6 and a message matching `pattern`. */
function refused(pattern: RegExp): (error: unknown) => boolean {
  return (error: unknown) => {
    const failure = error as { exitCode?: number; message?: string };
    assert.equal(failure.exitCode, 6, `expected exit 6, got ${failure.exitCode}: ${failure.message}`);
    assert.match(String(failure.message), pattern);
    return true;
  };
}

test('FR-802.1 a decision records its route, its time and the digest of what was shown', () => {
  const target = fixture();
  try {
    const prepared = prepare(target);
    const committedAt = at(30_000);
    const committed = commitDecision(target.kinds, target.db, {
      challenge_id: prepared.challenge_id,
      route: 'terminal',
      typed: prepared.digest,
      note: 'agreed',
      now: committedAt,
    });

    const row = target.db.prepare('SELECT * FROM decisions WHERE id = ?').get(committed.decision_id);
    assert.ok(row !== undefined);
    assert.equal(row['id'], committed.decision_id);
    assert.equal(row['kind'], PROBE_KIND);
    assert.equal(row['subject'], 'probe-subject');
    assert.equal(row['route'], 'terminal');
    assert.equal(row['shown_digest'], prepared.digest);
    assert.equal(row['note'], 'agreed');
    assert.equal(row['created_at'], committedAt.toISOString());

    // The effect ran inside the same commit.
    assert.deepEqual(probeIds(target.db), [committed.decision_id]);

    // And so did the event that says the decision was made.
    const events = target.db.prepare("SELECT * FROM events WHERE type = 'decision.committed'").all();
    assert.equal(events.length, 1);
    const event = events[0];
    assert.ok(event !== undefined);
    assert.equal(event['actor'], 'owner');
    assert.equal(event['route'], 'terminal');
    assert.equal(event['subject'], 'probe-subject');
    assert.equal(event['at'], committedAt.toISOString());
    assert.match(String(event['data_json']), new RegExp(`"decision_id":"${committed.decision_id}"`));
    assert.match(String(event['data_json']), new RegExp(`"digest":"${prepared.digest}"`));
  } finally {
    target.close();
  }
});

test('FR-802.1 a decision whose effect fails leaves no decision, no effect and no event', () => {
  const target = fixture({ fail: true });
  try {
    const prepared = prepare(target);
    assert.throws(() => commit(target, prepared, prepared.digest), /probe effect refused/);

    assert.equal(count(target.db, 'decisions'), 0);
    assert.equal(count(target.db, 'events'), 0);
    assert.deepEqual(probeIds(target.db), []);
    assert.equal(readChallenge(target.db, prepared.challenge_id)?.used_at, null);

    // The kind can still be committed once its effect works, so nothing was half-written.
    assert.equal(count(target.db, 'challenges'), 1);
  } finally {
    target.close();
  }
});

test('an owner decision asked for by an agent is refused and the attempt is recorded', () => {
  const target = fixture();
  try {
    const handlers = decisionHandlers(target.kinds);
    const prepareHandler = handlerFor(handlers, 'decision.prepare');
    const commitHandler = handlerFor(handlers, 'decision.commit');

    assert.throws(
      () => prepareHandler(request('decision.prepare', 'mcp', { kind: PROBE_KIND, subject: 'probe-subject' }), target.context),
      refused(/cannot be prepared through mcp/),
    );
    assert.equal(count(target.db, 'challenges'), 0);

    const prepared = prepare(target);
    assert.throws(
      () =>
        commitHandler(
          request('decision.commit', 'mcp', {
            challenge_id: prepared.challenge_id,
            route: 'terminal',
            typed: prepared.digest,
          }),
          target.context,
        ),
      refused(/cannot be committed through mcp/),
    );

    assert.equal(count(target.db, 'decisions'), 0);
    assert.equal(readChallenge(target.db, prepared.challenge_id)?.used_at, null);

    const events = target.db
      .prepare("SELECT * FROM events WHERE type = 'decision.refused' ORDER BY seq")
      .all();
    assert.equal(events.length, 2);
    for (const event of events) {
      assert.equal(event['actor'], 'agent:mcp');
      assert.equal(event['route'], 'mcp');
      assert.match(String(event['data_json']), /"client":"mcp"/);
    }
    const [first, second] = events;
    assert.ok(first !== undefined && second !== undefined);
    assert.match(String(first['data_json']), /"op":"decision\.prepare"/);
    assert.equal(first['subject'], 'probe-subject');
    assert.match(String(second['data_json']), /"op":"decision\.commit"/);
    assert.equal(second['subject'], 'probe-subject');
    assert.match(String(second['data_json']), new RegExp(`"kind":"${PROBE_KIND}"`));
  } finally {
    target.close();
  }
});

test('a decision for the web route is not committed through the API', () => {
  const target = fixture();
  try {
    const prepared = prepare(target);
    const commitHandler = handlerFor(decisionHandlers(target.kinds), 'decision.commit');

    assert.throws(
      () =>
        commitHandler(
          request('decision.commit', 'cli', { challenge_id: prepared.challenge_id, route: 'ui', typed: prepared.digest }),
          target.context,
        ),
      refused(/not committed through the API/),
    );

    assert.equal(count(target.db, 'decisions'), 0);
    assert.equal(readChallenge(target.db, prepared.challenge_id)?.used_at, null);
    const event = target.db.prepare("SELECT * FROM events WHERE type = 'decision.refused'").get();
    assert.ok(event !== undefined);
    assert.equal(event['route'], 'ui');
    assert.equal(event['actor'], 'agent:cli');
  } finally {
    target.close();
  }
});

test('a terminal decision goes through prepare and commit with the digest and the passphrase', () => {
  const target = fixture();
  try {
    // A terminal commit carries the passphrase set here; without one it refuses (FR-803.2).
    setPassphrase(target.db, { next: PASSPHRASE, now: at() });
    const handlers = decisionHandlers(target.kinds);
    const prepared = handlerFor(handlers, 'decision.prepare')(
      request('decision.prepare', 'cli', { kind: PROBE_KIND, subject: 'probe-subject', input: { note: 'hello' } }),
      target.context,
    ) as PreparedChallenge;

    assert.equal(prepared.shown.subject, 'probe-subject');
    assert.equal(prepared.shown.facts['note'], 'hello');

    const committed = handlerFor(handlers, 'decision.commit')(
      request('decision.commit', 'cli', {
        challenge_id: prepared.challenge_id,
        route: 'terminal',
        typed: prepared.digest,
        passphrase: PASSPHRASE,
      }),
      target.context,
    ) as { decision_id: string };

    assert.match(committed.decision_id, /^[0-9A-Z]{26}$/);
    assert.equal(count(target.db, 'decisions'), 1);
    // Two events in all: `passphrase.set` before the challenge, then `decision.committed`,
    // which is the only one this commit writes.
    assert.equal(count(target.db, 'events'), 2);
    const committedEvents = target.db.prepare("SELECT * FROM events WHERE type = 'decision.committed'").all();
    assert.equal(committedEvents.length, 1);
  } finally {
    target.close();
  }
});

test('a request without its fields is a usage error, not a refusal', () => {
  const target = fixture();
  try {
    const prepareHandler = handlerFor(decisionHandlers(target.kinds), 'decision.prepare');
    for (const body of [null, {}, { kind: PROBE_KIND, subject: '' }, { kind: PROBE_KIND, subject: 'x', input: [1] }]) {
      assert.throws(
        () => prepareHandler(request('decision.prepare', 'cli', body), target.context),
        (error: unknown) => (error as { exitCode?: number }).exitCode === 2,
      );
    }
    assert.equal(count(target.db, 'challenges'), 0);
  } finally {
    target.close();
  }
});

test('FR-802.1 an effect receives what was shown and nothing the owner did not see', () => {
  const seen: Array<Record<string, unknown>> = [];
  const db = openDatabase(':memory:');
  try {
    const kinds = createDecisionKinds([
      {
        name: PROBE_KIND,
        facts: (_db, subject) => ({ subject }),
        effect: (_db, decision) => void seen.push({ ...decision }),
      },
    ]);
    const challenge = prepareDecision(kinds, db, {
      kind: PROBE_KIND,
      subject: 'probe-subject',
      input: { unshown: 'not in the facts' },
      now: at(),
    });
    commitDecision(kinds, db, { challenge_id: challenge.challenge_id, route: 'terminal', typed: challenge.digest, now: at() });

    assert.deepEqual(Object.keys(seen[0] ?? {}).sort(), ['at', 'digest', 'facts', 'id', 'kind', 'note', 'route', 'subject']);
    assert.doesNotMatch(JSON.stringify(seen[0]), /not in the facts/);
  } finally {
    db.close();
  }
});
