import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { commitDecision, prepareDecision } from '../../src/decisions/challenge.ts';
import { createDecisionKinds } from '../../src/decisions/kinds.ts';
import { layoutOf } from '../../src/service/home.ts';
import { startService, type RunningService } from '../../src/service/server.ts';
import { openDatabase } from '../../src/store/db.ts';
import {
  KEY_BYTES,
  LOCKOUT_THRESHOLD,
  PASSPHRASE_RESET_KIND,
  SALT_BYTES,
  SCRYPT_N,
  SCRYPT_P,
  SCRYPT_R,
  constantTimeEquals,
  hashPassphrase,
  lockoutOf,
  passphraseResetKind,
  readSecret,
  recordFailedAttempt,
  setPassphrase,
  verifyPassphrase,
} from '../../src/ui/passphrase.ts';
import { childEnv } from '../process/helpers.ts';

/** The program that runs one passphrase command, as its own process. */
const FIXTURE = new URL('./passphrase-fixture.ts', import.meta.url).pathname;

const FIRST = 'a quiet harbour at dusk';
const SECOND = 'nine brass lanterns';

interface Running {
  readonly service: RunningService;
  readonly home: string;
  dispose(): Promise<void>;
}

async function runningService(): Promise<Running> {
  const home = mkdtempSync(join(tmpdir(), `nova-passphrase-${process.pid}-`));
  const service = await startService({ layout: layoutOf(home), version: '9.9.9' });
  return {
    service,
    home,
    dispose: async () => {
      await service.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

interface ChildRun {
  readonly code: number | null;
  readonly output: string;
}

/** One prompt to wait for and the line to type when it appears. */
interface Step {
  readonly wait: RegExp;
  readonly answer: string;
}

function collect(child: ReturnType<typeof spawn>, steps: readonly Step[]): Promise<ChildRun> {
  return new Promise((resolve, reject) => {
    let output = '';
    let cursor = 0;
    let index = 0;

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`the passphrase command did not finish:\n${output}`));
    }, 60_000);

    const read = (chunk: Buffer): void => {
      output += chunk.toString('utf8');
      while (index < steps.length) {
        const step = steps[index] as Step;
        if (!step.wait.test(output.slice(cursor))) break;
        index += 1;
        cursor = output.length;
        child.stdin?.write(`${step.answer}\n`);
      }
    };

    child.stdout?.on('data', read);
    child.stderr?.on('data', read);
    child.stdin?.on('error', () => {
      // The child may close its end first; its exit code is the observation.
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}

/** Runs the command under `script`, so stdin and stdout are both a terminal. */
function inTerminal(home: string, verb: 'set' | 'reset', steps: readonly Step[]): Promise<ChildRun> {
  const command = `${process.execPath} ${JSON.stringify(FIXTURE)}`;
  const child = spawn('script', ['-q', '-e', '-c', command, '/dev/null'], {
    cwd: dirname(home),
    env: childEnv(home, { NOVA_PASSPHRASE_PROBE: '1', NOVA_PASSPHRASE_VERB: verb }),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return collect(child, steps);
}

/** Runs the command with no terminal on either end. */
function withoutTerminal(home: string, verb: 'set' | 'reset'): Promise<ChildRun> {
  const child = spawn(process.execPath, [FIXTURE], {
    cwd: dirname(home),
    env: childEnv(home, { NOVA_PASSPHRASE_PROBE: '1', NOVA_PASSPHRASE_VERB: verb }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return collect(child, []);
}

const SET_STEPS = (current: string, next: string): readonly Step[] => [
  { wait: /current passphrase/i, answer: current },
  { wait: /new passphrase/i, answer: next },
  { wait: /type it again/i, answer: next },
];

function rows(service: RunningService, table: 'owner_secret' | 'decisions' | 'events'): number {
  return Number(service.db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get()?.['total'] ?? 0);
}

/** The state directory's files as text, for proving a secret was never written down. */
function stateFiles(home: string): string {
  const parts: string[] = [];
  for (const name of ['nova.db', 'nova.db-wal', 'log/service.log']) {
    try {
      parts.push(readFileSync(join(home, name), 'latin1'));
    } catch {
      // Not created yet.
    }
  }
  return parts.join('\n');
}

test('FR-801.1 the passphrase is set and changed only in a terminal, and changing needs the old one', async () => {
  const running = await runningService();
  try {
    assert.equal(rows(running.service, 'owner_secret'), 0, 'nothing is set before the owner sets it');

    for (const verb of ['set', 'reset'] as const) {
      const refused = await withoutTerminal(running.home, verb);
      assert.equal(refused.code, 6, refused.output);
      assert.match(refused.output, /interactive terminal/i);
      assert.doesNotMatch(refused.output, /passphrase:/i, 'no secret is asked for without a terminal');
    }
    assert.equal(rows(running.service, 'owner_secret'), 0, 'a refused command stores nothing');

    const first = await inTerminal(running.home, 'set', SET_STEPS('', FIRST));
    assert.equal(first.code, 0, first.output);
    assert.match(first.output, /passphrase/i);
    assert.doesNotMatch(first.output, new RegExp(FIRST), 'the typed passphrase is not echoed back');

    const set = readSecret(running.service.db);
    assert.ok(set !== undefined, 'the passphrase was stored');
    assert.equal(verifyPassphrase(set, FIRST), true);

    // Changing it asks for the old one: a wrong old passphrase changes nothing.
    const wrongOld = await inTerminal(running.home, 'set', SET_STEPS('not the old one', SECOND));
    assert.equal(wrongOld.code, 4, wrongOld.output);
    assert.match(wrongOld.output, /current passphrase/i);
    const unchanged = readSecret(running.service.db);
    assert.ok(unchanged !== undefined);
    assert.equal(unchanged.hash, set.hash, 'a refused change leaves the stored hash alone');
    assert.equal(verifyPassphrase(unchanged, FIRST), true);

    const changed = await inTerminal(running.home, 'set', SET_STEPS(FIRST, SECOND));
    assert.equal(changed.code, 0, changed.output);
    const next = readSecret(running.service.db);
    assert.ok(next !== undefined);
    assert.notEqual(next.hash, set.hash, 'the stored hash is the new one');
    assert.equal(verifyPassphrase(next, SECOND), true);
    assert.equal(verifyPassphrase(next, FIRST), false, 'the old passphrase no longer opens anything');
    assert.equal(rows(running.service, 'owner_secret'), 1, 'one secret row holds the current passphrase');
  } finally {
    await running.dispose();
  }
});

test('NFR-02.4 the stored passphrase is a salted scrypt hash, compared in constant time', async () => {
  const one = hashPassphrase(FIRST);
  const two = hashPassphrase(FIRST);
  assert.equal(one.n, SCRYPT_N);
  assert.equal(one.r, SCRYPT_R);
  assert.equal(one.p, SCRYPT_P);
  assert.equal(one.salt.length, SALT_BYTES * 2, 'the salt is SALT_BYTES of random bytes, hex');
  assert.equal(one.hash.length, KEY_BYTES * 2, 'the key is KEY_BYTES, hex');
  assert.notEqual(one.salt, two.salt, 'every hash gets a fresh salt');
  assert.notEqual(one.hash, two.hash, 'a fresh salt gives a different hash for the same passphrase');

  // Constant time is a property of how the keys are compared, so it is shown by what the
  // comparison does: equal keys answer true, one differing byte answers false, and two
  // lengths are refused outright. A comparison that returns false for different lengths (a
  // plain string or buffer equality) fails the third assertion, and the verification below
  // fails with it, because a stored hash of the wrong size must be refused, not compared.
  assert.equal(constantTimeEquals(Buffer.from([0, 1, 2]), Buffer.from([0, 1, 2])), true);
  assert.equal(constantTimeEquals(Buffer.from([0, 1, 2]), Buffer.from([0, 1, 9])), false);
  assert.throws(
    () => constantTimeEquals(Buffer.from([0, 1, 2]), Buffer.from([0, 1, 2, 3])),
    /byte length/,
  );

  const running = await runningService();
  try {
    const run = await inTerminal(running.home, 'set', SET_STEPS('', FIRST));
    assert.equal(run.code, 0, run.output);

    const row = running.service.db.prepare('SELECT * FROM owner_secret WHERE id = 1').get();
    assert.ok(row !== undefined);
    assert.equal(Number(row['n']), SCRYPT_N);
    assert.equal(Number(row['r']), SCRYPT_R);
    assert.equal(Number(row['p']), SCRYPT_P);
    assert.equal(String(row['salt']).length, SALT_BYTES * 2);
    assert.equal(String(row['hash']).length, KEY_BYTES * 2);
    assert.notEqual(String(row['hash']), FIRST, 'the passphrase itself is not the stored value');
    assert.equal(JSON.stringify(row).includes(FIRST), false, 'the stored row never holds the passphrase');

    const stored = readSecret(running.service.db);
    assert.ok(stored !== undefined);
    const shortHash = { ...stored, hash: stored.hash.slice(0, 40) };
    assert.throws(
      () => verifyPassphrase(shortHash, FIRST),
      (error: unknown) => (error as { code?: string }).code === 'INTERNAL',
      'a stored hash the comparison cannot compare byte for byte is refused, not answered false',
    );

    const events = JSON.stringify(running.service.db.prepare('SELECT data_json, subject FROM events').all());
    assert.equal(events.includes(FIRST), false, 'no event carries the passphrase');
    assert.equal(stateFiles(running.home).includes(FIRST), false, 'the state directory never holds the passphrase');
  } finally {
    await running.dispose();
  }
});

test('FR-801.2 a reset is decided in the terminal and then takes a new passphrase, clearing the lockout', async () => {
  const running = await runningService();
  try {
    const set = await inTerminal(running.home, 'set', SET_STEPS('', FIRST));
    assert.equal(set.code, 0, set.output);

    const now = new Date();
    for (let attempt = 1; attempt <= LOCKOUT_THRESHOLD; attempt += 1) recordFailedAttempt(running.service.db, now);
    const locked = readSecret(running.service.db);
    assert.ok(locked !== undefined);
    assert.equal(locked.failedAttempts.length, LOCKOUT_THRESHOLD);
    assert.equal(lockoutOf(locked, now).locked, true, 'the UI is locked out before the reset');

    const reset = await inTerminal(running.home, 'reset', [{ wait: /type the digest/i, answer: 'deadbeef' }]);
    assert.equal(reset.code, 6, reset.output);
    assert.match(reset.output, /digest/i);

    const digest = reset.output.match(/Digest:\s+([0-9a-f]{8})/)?.[1];
    assert.equal(typeof digest, 'string');
    const committed = await inTerminal(running.home, 'reset', [
      { wait: /type the digest/i, answer: String(digest) },
      { wait: /new passphrase/i, answer: SECOND },
      { wait: /type it again/i, answer: SECOND },
    ]);
    assert.equal(committed.code, 0, committed.output);
    assert.doesNotMatch(committed.output, /current passphrase/i, 'a reset never asks for the old passphrase');

    const decision = running.service.db.prepare('SELECT kind, route, subject FROM decisions').get();
    assert.ok(decision !== undefined);
    assert.equal(decision['kind'], PASSPHRASE_RESET_KIND);
    assert.equal(decision['route'], 'terminal');
    assert.equal(decision['subject'], 'passphrase');

    const after = readSecret(running.service.db);
    assert.ok(after !== undefined);
    assert.deepEqual(after.failedAttempts, [], 'the reset clears the UI lockout');
    assert.equal(verifyPassphrase(after, SECOND), true, 'the new passphrase is in force');
    assert.equal(verifyPassphrase(after, FIRST), false);
  } finally {
    await running.dispose();
  }
});

test('FR-801.2 a passphrase reset cannot be decided through the UI route', () => {
  const kinds = createDecisionKinds([passphraseResetKind]);
  assert.equal(kinds.get(PASSPHRASE_RESET_KIND)?.terminalOnly, true);

  const db = openDatabase(':memory:');
  try {
    const prepared = prepareDecision(kinds, db, {
      kind: PASSPHRASE_RESET_KIND,
      subject: 'passphrase',
      input: { at: new Date().toISOString() },
    });
    assert.throws(
      () => commitDecision(kinds, db, { challenge_id: prepared.challenge_id, route: 'ui' }),
      (error: unknown) => (error as { exitCode?: number }).exitCode === 6,
    );
    assert.equal(Number(db.prepare('SELECT COUNT(*) AS total FROM decisions').get()?.['total'] ?? 0), 0);
  } finally {
    db.close();
  }
});

/** A memory database with one passphrase set, for the arithmetic of the lockout. */
function secretDatabase(at: Date): { db: ReturnType<typeof openDatabase>; kinds: ReturnType<typeof createDecisionKinds> } {
  const db = openDatabase(':memory:');
  setPassphrase(db, { next: FIRST, now: at });
  return { db, kinds: createDecisionKinds([passphraseResetKind]) };
}

/** A committed `passphrase.reset` decision, made at `at`. */
function resetDecision(
  db: ReturnType<typeof openDatabase>,
  kinds: ReturnType<typeof createDecisionKinds>,
  at: Date,
): string {
  const prepared = prepareDecision(kinds, db, {
    kind: PASSPHRASE_RESET_KIND,
    subject: 'passphrase',
    input: { at: at.toISOString() },
    now: at,
  });
  return commitDecision(kinds, db, {
    challenge_id: prepared.challenge_id,
    route: 'terminal',
    typed: prepared.digest,
    now: at,
  }).decision_id;
}

const BASE = new Date('2026-12-05T09:00:00.000Z');
const minute = (n: number): Date => new Date(BASE.getTime() + n * 60 * 1000);

test('NFR-03.4 the lockout lasts ten minutes from the wrong passphrase that reaches the threshold', () => {
  const { db } = secretDatabase(BASE);
  try {
    // Four spread out, then the fifth almost ten minutes later: the threshold is only reached
    // by the last one, so the lock has to run from there.
    for (const attempt of [0, 1, 2, 3, 9.5]) recordFailedAttempt(db, minute(attempt));

    const secret = readSecret(db);
    assert.ok(secret !== undefined);
    assert.equal(secret.failedAttempts.length, 5);

    const at105 = lockoutOf(secret, minute(10.5));
    assert.equal(at105.locked, true, 'the oldest attempt leaving the window does not end the lock');
    assert.equal(at105.until, minute(19.5).toISOString());
    assert.equal(lockoutOf(secret, minute(19.4)).locked, true, 'still locked a moment before ten minutes');
    assert.equal(lockoutOf(secret, minute(19.5)).locked, false, 'open ten minutes after the fifth attempt');
    assert.equal(lockoutOf(secret, minute(19.51)).locked, false);
  } finally {
    db.close();
  }
});

test('FR-801.2 committing a reset changes nothing; setting the new passphrase is what clears the lockout', () => {
  const { db, kinds } = secretDatabase(BASE);
  try {
    for (let attempt = 0; attempt < LOCKOUT_THRESHOLD; attempt += 1) recordFailedAttempt(db, BASE);
    const decisionId = resetDecision(db, kinds, BASE);

    const afterCommit = readSecret(db);
    assert.ok(afterCommit !== undefined);
    assert.equal(afterCommit.failedAttempts.length, LOCKOUT_THRESHOLD, 'the decision alone clears nothing');
    assert.equal(lockoutOf(afterCommit, BASE).locked, true);

    const set = setPassphrase(db, { next: SECOND, resetDecision: decisionId, now: BASE });
    assert.equal(set.via, 'reset');
    const afterSet = readSecret(db);
    assert.ok(afterSet !== undefined);
    assert.deepEqual(afterSet.failedAttempts, [], 'setting the new passphrase clears the lockout');
    assert.equal(lockoutOf(afterSet, BASE).locked, false);
    assert.equal(verifyPassphrase(afterSet, SECOND), true);
  } finally {
    db.close();
  }
});

test('FR-801.2 a reset decision expires as soon as the challenge it came from would have', () => {
  const { db, kinds } = secretDatabase(BASE);
  try {
    const decisionId = resetDecision(db, kinds, BASE);

    assert.throws(
      () => setPassphrase(db, { next: SECOND, resetDecision: decisionId, now: minute(11) }),
      (error: unknown) => (error as { exitCode?: number }).exitCode === 4,
      'a reset decision older than a challenge lives no longer authorises anything',
    );
    const unchanged = readSecret(db);
    assert.ok(unchanged !== undefined);
    assert.equal(verifyPassphrase(unchanged, FIRST), true, 'the old passphrase is still the one in force');

    const freshId = resetDecision(db, kinds, minute(20));
    const set = setPassphrase(db, { next: SECOND, resetDecision: freshId, now: minute(29) });
    assert.equal(set.via, 'reset', 'a reset used inside its ten minutes works');
    assert.equal(verifyPassphrase(readSecret(db) as never, SECOND), true);
  } finally {
    db.close();
  }
});
