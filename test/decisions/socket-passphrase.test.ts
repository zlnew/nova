/**
 * The passphrase check as the service serves it on its own socket (FR-803.2, FR-803.3, NFR-02.4).
 *
 * The terminal command asks for the passphrase, but the command is not the check: a client
 * that reaches the socket directly has to be refused the same way (FR-803.2). So nothing here
 * runs `nova` — each case posts `decision.prepare` and `decision.commit` to a real listener and
 * reads the refusal the service answered, then looks at what the refusal left behind.
 *
 * The attempts are counted on both routes against one database, because NFR-03.4 makes the
 * lockout one: what the terminal recorded and what the UI recorded add up.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createDecisionKinds } from '../../src/decisions/kinds.ts';
import { layoutOf } from '../../src/service/home.ts';
import { startService, type RunningService } from '../../src/service/server.ts';
import { submitUiDecision } from '../../src/ui/decide.ts';
import { readSecret } from '../../src/ui/passphrase.ts';
import { CLIENT_HEADERS, memoryLogger, rawRequest } from '../service/helpers.ts';
import { PROBE_KIND, probeKind } from './probe.ts';

const PASSPHRASE = 'correct horse battery staple';

interface Box {
  readonly service: RunningService;
  readonly home: string;
  readonly socket: string;
  close(): Promise<void>;
}

/** A service that serves the probe kind over a real socket, in its own state directory. */
async function serve(): Promise<Box> {
  const home = mkdtempSync(join(tmpdir(), `nova-socket-passphrase-${process.pid}-`));
  const service = await startService({ layout: layoutOf(home), version: '9.9.9', decisionKinds: [probeKind()] });
  return {
    service,
    home,
    socket: join(home, 'nova.sock'),
    close: async () => {
      await service.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

interface Envelope {
  readonly ok?: unknown;
  readonly data?: unknown;
  readonly error?: { readonly code?: string; readonly message?: string; readonly hint?: string };
}

/** One call to the API, as any client of the socket makes it. */
async function post(box: Box, op: string, body: unknown): Promise<Envelope> {
  const answer = await rawRequest(box.socket, `/v1/${op}`, { headers: CLIENT_HEADERS, body: JSON.stringify(body) });
  assert.equal(answer.status, 200, answer.raw);
  return answer.json as Envelope;
}

/** Sets the passphrase over the socket, the way `nova passphrase set` does. */
async function setPassphraseOverSocket(box: Box, next: string): Promise<void> {
  const answer = await post(box, 'passphrase.set', { new: next });
  assert.equal(answer.ok, true, JSON.stringify(answer.error));
}

/** Prepares one terminal decision over the socket and returns what the owner would type. */
async function prepareOverSocket(box: Box): Promise<{ challenge_id: string; digest: string }> {
  const answer = await post(box, 'decision.prepare', {
    kind: PROBE_KIND,
    subject: 'probe-subject',
    input: { note: 'sent to the socket' },
  });
  assert.equal(answer.ok, true, JSON.stringify(answer.error));
  const data = answer.data as { challenge_id: string; digest: string };
  assert.match(data.challenge_id, /^[0-9A-Z]{26}$/);
  assert.match(data.digest, /^[0-9a-f]{8}$/);
  return data;
}

/** One commit as a client that did not run the command would send it. */
function commitOverSocket(
  box: Box,
  challenge: { challenge_id: string; digest: string },
  body: Record<string, unknown>,
): Promise<Envelope> {
  return post(box, 'decision.commit', {
    challenge_id: challenge.challenge_id,
    route: 'terminal',
    typed: challenge.digest,
    ...body,
  });
}

function count(box: Box, table: 'decisions' | 'challenges'): number {
  return Number(box.service.db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get()?.['total'] ?? 0);
}

/** The attempts the chain holds of one type, oldest first. */
function attemptsOf(box: Box, type: string): Array<Record<string, unknown>> {
  return box.service.db.prepare('SELECT actor, route, subject, data_json FROM events WHERE type = ? ORDER BY seq').all(type) as Array<
    Record<string, unknown>
  >;
}

function usedAt(box: Box, challengeId: string): unknown {
  return box.service.db.prepare('SELECT used_at FROM challenges WHERE id = ?').get(challengeId)?.['used_at'];
}

test('[FR-803.2] the service refuses a terminal commit that carries no passphrase, so a client that skips the command cannot commit', async () => {
  const box = await serve();
  try {
    await setPassphraseOverSocket(box, PASSPHRASE);
    const challenge = await prepareOverSocket(box);

    // No `passphrase` field at all: exactly what a client that never ran the command sends.
    const skipped = await commitOverSocket(box, challenge, {});
    assert.equal(skipped.ok, false, 'the commit is refused');
    assert.equal(skipped.error?.code, 'DECISION_REFUSED');
    assert.match(String(skipped.error?.message), /passphrase/i);
    assert.equal(count(box, 'decisions'), 0, 'nothing is decided');
    assert.equal(usedAt(box, challenge.challenge_id), null, 'the challenge is left open');

    // A passphrase that is not the one set is refused too, and costs one attempt.
    const wrong = await commitOverSocket(box, challenge, { passphrase: 'not the passphrase' });
    assert.equal(wrong.ok, false);
    assert.equal(wrong.error?.code, 'DECISION_REFUSED');
    assert.match(String(wrong.error?.message), /not the passphrase/i);
    assert.equal(count(box, 'decisions'), 0);
    assert.equal(usedAt(box, challenge.challenge_id), null);
    assert.equal(readSecret(box.service.db)?.failedAttempts.length, 1, 'the wrong passphrase is counted');

    // The passphrase the owner set, sent by the same client, commits.
    const committed = await commitOverSocket(box, challenge, { passphrase: PASSPHRASE });
    assert.equal(committed.ok, true, JSON.stringify(committed.error));
    assert.equal((committed.data as { route: string }).route, 'terminal');
    assert.equal(count(box, 'decisions'), 1);
    assert.notEqual(usedAt(box, challenge.challenge_id), null, 'the challenge is consumed');
  } finally {
    await box.close();
  }
});

test('[NFR-03.4] every refused attempt on either route is recorded, and both routes share the lockout', async () => {
  const box = await serve();
  try {
    await setPassphraseOverSocket(box, PASSPHRASE);
    const challenge = await prepareOverSocket(box);

    // Two wrong passphrases sent to the terminal route over the socket.
    for (const guess of ['terminal one', 'terminal two']) {
      const answer = await commitOverSocket(box, challenge, { passphrase: guess });
      assert.equal(answer.ok, false, `"${guess}" is refused`);
    }
    // Three more posted by the web route's own check, against the same database and challenge.
    const kinds = createDecisionKinds([probeKind()]);
    const uiLog = memoryLogger();
    for (const guess of ['ui one', 'ui two', 'ui three']) {
      assert.throws(
        () =>
          submitUiDecision(
            { db: box.service.db, kinds, log: uiLog, env: {} },
            { token: challenge.challenge_id, passphrase: guess, note: undefined, now: new Date() },
          ),
        (error: unknown) => (error as { exitCode?: number }).exitCode === 6,
      );
    }

    const terminal = attemptsOf(box, 'terminal.passphrase.rejected');
    assert.equal(terminal.length, 2, 'each terminal attempt is on the chain');
    for (const attempt of terminal) {
      assert.equal(attempt['route'], 'terminal');
      assert.equal(attempt['actor'], 'owner');
      assert.match(String(attempt['data_json']), /"reason":"wrong"/);
    }
    const ui = attemptsOf(box, 'ui.passphrase.rejected');
    assert.equal(ui.length, 3, 'each UI attempt is on the chain');
    for (const attempt of ui) assert.match(String(attempt['data_json']), /"reason":"wrong"/);

    assert.equal(readSecret(box.service.db)?.failedAttempts.length, 5, 'the two routes reach one threshold');

    // The right passphrase does not open a locked terminal, and that refusal is recorded too.
    const locked = await commitOverSocket(box, challenge, { passphrase: PASSPHRASE });
    assert.equal(locked.ok, false);
    assert.match(String(locked.error?.message), /locked/i);
    assert.equal(count(box, 'decisions'), 0);
    const afterLock = attemptsOf(box, 'terminal.passphrase.rejected');
    assert.equal(afterLock.length, 3, 'the locked attempt is recorded');
    assert.match(String(afterLock[2]?.['data_json']), /"reason":"locked"/);
    assert.equal(readSecret(box.service.db)?.failedAttempts.length, 5, 'a lockout refusal is not a wrong passphrase');

    // The log lines the service wrote, and the events, are what a refused attempt could leak into.
    const recorded = JSON.stringify([terminal, ui, uiLog.entries, readFileSync(box.service.layout.logFile, 'utf8')]);
    for (const guess of ['terminal one', 'terminal two', 'ui one', 'ui two', 'ui three']) {
      assert.equal(recorded.includes(guess), false, `no record holds "${guess}"`);
    }
  } finally {
    await box.close();
  }
});

test('[NFR-02.4] no passphrase reaches a challenge, a refusal or any record of the attempt', async () => {
  const box = await serve();
  try {
    await setPassphraseOverSocket(box, PASSPHRASE);
    const challenge = await prepareOverSocket(box);

    const guess = 'guess-that-must-not-be-stored';
    const wrong = await commitOverSocket(box, challenge, { passphrase: guess });
    assert.equal(wrong.ok, false);
    // What the owner is told is what a client, a log or a screenshot could carry.
    assert.equal(JSON.stringify(wrong).includes(guess), false, 'the refusal does not echo what was typed');

    const challengeRow = JSON.stringify(box.service.db.prepare('SELECT * FROM challenges').all());
    assert.equal(challengeRow.includes(guess), false, 'the challenge holds no typed passphrase');
    assert.equal(challengeRow.includes(PASSPHRASE), false, 'the challenge holds no set passphrase');
    const events = JSON.stringify(box.service.db.prepare('SELECT * FROM events').all());
    assert.equal(events.includes(guess), false, 'no event holds what was typed');
    assert.equal(events.includes(PASSPHRASE), false, 'no event holds the passphrase in force');

    // The same, after the decision is actually taken.
    const committed = await commitOverSocket(box, challenge, { passphrase: PASSPHRASE });
    assert.equal(committed.ok, true, JSON.stringify(committed.error));
    assert.equal(JSON.stringify(committed).includes(PASSPHRASE), false, 'the answer does not echo it');
    const all = JSON.stringify([
      box.service.db.prepare('SELECT * FROM decisions').all(),
      box.service.db.prepare('SELECT * FROM challenges').all(),
      box.service.db.prepare('SELECT * FROM events').all(),
      box.service.db.prepare('SELECT * FROM owner_secret').all(),
    ]);
    assert.equal(all.includes(PASSPHRASE), false, 'no row holds the passphrase itself');
    assert.equal(all.includes(guess), false, 'no row holds what was typed');
  } finally {
    await box.close();
  }
});
