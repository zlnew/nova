import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { canonicalJson, sha256Hex } from '../../src/core/canonical.ts';
import {
  CHALLENGE_TTL_MS,
  commitDecision,
  prepareDecision,
  readChallenge,
  shownDigest,
  type CommitRequest,
  type PreparedChallenge,
} from '../../src/decisions/challenge.ts';
import { createDecisionKinds, type DecisionKinds } from '../../src/decisions/kinds.ts';
import { openDatabase } from '../../src/store/db.ts';
import { PROBE_KIND, clearProbe, disturbProbe, probeKind, type ProbeOptions } from './probe.ts';

const AT = Date.parse('2026-12-05T00:00:00.000Z');

function at(offsetMs = 0): Date {
  return new Date(AT + offsetMs);
}

interface Fixture {
  readonly db: DatabaseSync;
  readonly kinds: DecisionKinds;
  close(): void;
}

function fixture(options: ProbeOptions = {}): Fixture {
  const db = openDatabase(':memory:');
  return { db, kinds: createDecisionKinds([probeKind(options)]), close: () => db.close() };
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

function commitWith(target: Fixture, request: Omit<CommitRequest, 'challenge_id'> & { challenge_id: string }) {
  return commitDecision(target.kinds, target.db, request);
}

function count(db: DatabaseSync, table: 'decisions' | 'challenges' | 'events'): number {
  return Number(db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get()?.['total'] ?? 0);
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

test('NFR-03.1 a challenge is single-use', () => {
  const target = fixture();
  try {
    const prepared = prepare(target);
    const first = commit(target, prepared, prepared.digest);
    assert.equal(count(target.db, 'decisions'), 1);
    assert.equal(readChallenge(target.db, prepared.challenge_id)?.used_at, at().toISOString());

    assert.throws(() => commit(target, prepared, prepared.digest, at(60_000)), refused(/already used/));
    assert.equal(count(target.db, 'decisions'), 1);
    assert.equal(first.digest, prepared.digest);
  } finally {
    target.close();
  }
});

test('NFR-03.1 a challenge expires ten minutes after it is issued', () => {
  const target = fixture();
  try {
    const prepared = prepare(target);
    assert.equal(Date.parse(prepared.expires_at) - AT, CHALLENGE_TTL_MS);

    // The last millisecond it is still usable.
    commit(target, prepared, prepared.digest, new Date(Date.parse(prepared.expires_at)));

    const late = prepare(target);
    assert.throws(
      () => commit(target, late, late.digest, new Date(Date.parse(late.expires_at) + 1)),
      refused(/expired/),
    );
    // A refusal costs the challenge nothing.
    assert.equal(readChallenge(target.db, late.challenge_id)?.used_at, null);
    assert.equal(count(target.db, 'decisions'), 1);
  } finally {
    target.close();
  }
});

test('NFR-03.2 a decision is refused when what the challenge showed has changed', () => {
  const target = fixture();
  try {
    const prepared = prepare(target);
    assert.equal(prepared.shown.facts['recorded'], 0);

    disturbProbe(target.db);
    assert.throws(() => commit(target, prepared, prepared.digest), refused(/has changed/));
    assert.equal(count(target.db, 'decisions'), 0);
    assert.equal(readChallenge(target.db, prepared.challenge_id)?.used_at, null);

    // Back to the state that was shown, and the same challenge commits: the refusal did not
    // consume it.
    clearProbe(target.db);
    commit(target, prepared, prepared.digest);
    assert.equal(count(target.db, 'decisions'), 1);
  } finally {
    target.close();
  }
});

test('FR-803.1 a terminal decision needs the digest typed back', () => {
  const target = fixture();
  try {
    const prepared = prepare(target);
    assert.match(prepared.digest, /^[0-9a-f]{8}$/);

    assert.throws(() => commit(target, prepared, '00000000'), refused(/digest/));
    assert.throws(() => commit(target, prepared, ''), refused(/typed back/));
    assert.equal(count(target.db, 'decisions'), 0);
    assert.equal(readChallenge(target.db, prepared.challenge_id)?.used_at, null);

    // One typed digest, in any case.
    commit(target, prepared, prepared.digest.toUpperCase());
    assert.equal(count(target.db, 'decisions'), 1);
  } finally {
    target.close();
  }
});

test('the digest is the first eight hex of the hash of what was shown', () => {
  const target = fixture();
  try {
    const prepared = prepare(target);
    assert.equal(prepared.digest, sha256Hex(canonicalJson(prepared.shown)).slice(0, 8));
    assert.equal(shownDigest(prepared.shown), prepared.digest);
    assert.match(canonicalJson(prepared.shown), /"kind":"test\.probe"/);
  } finally {
    target.close();
  }
});

test('a kind that is not registered cannot be prepared', () => {
  const target = fixture();
  try {
    assert.throws(
      () => prepareDecision(target.kinds, target.db, { kind: 'nobody.knows', subject: 'x' }),
      (error: unknown) => {
        assert.equal((error as { exitCode?: number }).exitCode, 4);
        assert.match(String((error as { message?: string }).message), /does not serve the decision kind/);
        return true;
      },
    );
    assert.equal(count(target.db, 'challenges'), 0);
  } finally {
    target.close();
  }
});

test('a decision kind is <noun>.<verb> and is registered once', () => {
  const probe = probeKind();
  assert.throws(() => createDecisionKinds([{ ...probe, name: 'Probe' }]), /is not a decision kind/);
  assert.throws(() => createDecisionKinds([probe, probeKind()]), /registered twice/);
  assert.deepEqual(createDecisionKinds([probe]).names(), [PROBE_KIND]);
  assert.throws(() => createDecisionKinds([{ ...probe, facts: undefined as never }]), /must supply facts and effect/);
});

test('a kind marked terminal only is not committed on the web route', () => {
  const target = fixture({ terminalOnly: true });
  try {
    const prepared = prepare(target);
    assert.throws(
      () =>
        commitWith(target, {
          challenge_id: prepared.challenge_id,
          route: 'ui',
          typed: prepared.digest,
          now: at(),
        }),
      refused(/interactive terminal/),
    );
    assert.equal(count(target.db, 'decisions'), 0);
    commit(target, prepared, prepared.digest);
  } finally {
    target.close();
  }
});

test('an unknown challenge is not found, and a stray route is a usage error', () => {
  const target = fixture();
  try {
    assert.throws(
      () => commitWith(target, { challenge_id: 'NOSUCHCHALLENGE00000000000', route: 'terminal', typed: 'x' }),
      (error: unknown) => (error as { exitCode?: number }).exitCode === 3,
    );
    const prepared = prepare(target);
    assert.throws(
      () => commitDecision(target.kinds, target.db, { challenge_id: prepared.challenge_id, route: 'post' as never }),
      (error: unknown) => (error as { exitCode?: number }).exitCode === 2,
    );
  } finally {
    target.close();
  }
});
