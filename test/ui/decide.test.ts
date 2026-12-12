import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { commitDecision } from '../../src/decisions/challenge.ts';
import type { DecisionEnv } from '../../src/decisions/kinds.ts';
import { probeKind } from '../decisions/probe.ts';
import { readSecret, setPassphrase } from '../../src/ui/passphrase.ts';
import { countRows, PASSPHRASE, RESET_SUBJECT, uiSandbox } from './helpers.ts';

/** The readable text of a page, for matching what the owner was told. */
function theText(html: string): string {
  return html.replace(/<[^>]+>/g, ' ');
}

test('NFR-03.3 a UI decision is refused unless Origin and Host are the UI itself and the fetch site is same-origin', async () => {
  const ui = await uiSandbox();
  try {
    const challenge = ui.prepare('test.probe', 'probe-subject');
    const path = `/decide/${challenge.challenge_id}`;
    const form = { challenge_id: challenge.challenge_id, passphrase: PASSPHRASE };

    const refused: ReadonlyArray<readonly [string, Record<string, string | undefined>]> = [
      ['an Origin naming another port', { origin: `http://127.0.0.1:${ui.port + 1}` }],
      ['an Origin naming localhost', { origin: `http://localhost:${ui.port}` }],
      ['no Origin at all', { origin: undefined }],
      ['a Host naming localhost', { host: `localhost:${ui.port}` }],
      ['a Host naming another port', { host: `127.0.0.1:${ui.port + 1}` }],
      ['a cross-site fetch', { 'sec-fetch-site': 'cross-site' }],
      ['a same-site fetch', { 'sec-fetch-site': 'same-site' }],
      ['a user-typed fetch', { 'sec-fetch-site': 'none' }],
    ];

    for (const [label, headers] of refused) {
      const answer = await ui.post(path, form, headers);
      assert.equal(answer.status, 403, `${label} is refused:\n${answer.text}`);
    }
    assert.equal(countRows(ui.db, 'decisions'), 0, 'a refused request decides nothing');

    const browser = await ui.post(path, form, { 'sec-fetch-site': 'same-origin' });
    assert.equal(browser.status, 200, browser.text);
    assert.equal(countRows(ui.db, 'decisions'), 1);
  } finally {
    await ui.dispose();
  }
});

test('NFR-03.4 five wrong passphrases in ten minutes refuse UI decisions for ten minutes, and each attempt is recorded', async () => {
  const ui = await uiSandbox();
  try {
    const challenge = ui.prepare('test.probe', 'probe-subject');
    const path = `/decide/${challenge.challenge_id}`;

    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const answer = await ui.post(path, { challenge_id: challenge.challenge_id, passphrase: `guess ${attempt}` });
      assert.equal(answer.status, 403, `attempt ${attempt} is refused`);
    }

    const secret = readSecret(ui.db);
    assert.ok(secret !== undefined);
    assert.equal(secret.failedAttempts.length, 5, 'every wrong passphrase is recorded');

    const recorded = ui.db
      .prepare("SELECT subject, data_json FROM events WHERE type = 'ui.passphrase.rejected' ORDER BY seq")
      .all();
    assert.equal(recorded.length, 5, 'each attempt is on the chain');
    for (const row of recorded) {
      assert.equal(row['subject'], 'probe-subject');
      assert.match(String(row['data_json']), /"reason":"wrong"/);
    }
    assert.equal(JSON.stringify(recorded).includes(PASSPHRASE), false, 'no attempt record holds a passphrase');

    // The right passphrase does not open a locked UI either.
    const locked = await ui.post(path, { challenge_id: challenge.challenge_id, passphrase: PASSPHRASE });
    assert.equal(locked.status, 403);
    assert.match(locked.text, /lock/i);
    assert.equal(readSecret(ui.db)?.failedAttempts.length, 5, 'a lockout refusal is not a wrong passphrase');

    const lockedEvents = ui.db
      .prepare("SELECT data_json FROM events WHERE type = 'ui.passphrase.rejected' AND data_json LIKE '%locked%'")
      .all();
    assert.equal(lockedEvents.length, 1, 'the locked attempt is recorded too');

    // Nine minutes on, still refused, because the lockout outlasts the challenge.
    ui.advance(9 * 60 * 1000);
    const nineMinutes = await ui.post(path, { challenge_id: challenge.challenge_id, passphrase: PASSPHRASE });
    assert.equal(nineMinutes.status, 403);
    assert.match(nineMinutes.text, /lock/i);

    // Ten minutes and one second after the fifth wrong passphrase, the UI decides again.
    ui.advance(60 * 1000 + 1000);
    const fresh = ui.prepare('test.probe', 'probe-subject');
    const open = await ui.post(`/decide/${fresh.challenge_id}`, {
      challenge_id: fresh.challenge_id,
      passphrase: PASSPHRASE,
    });
    assert.equal(open.status, 200, open.text);
    assert.equal(countRows(ui.db, 'decisions'), 1);
  } finally {
    await ui.dispose();
  }
});

test('NFR-03.4 FR-801.2 the UI cannot make a passphrase reset, and only a new passphrase from the terminal clears the lockout', async () => {
  const ui = await uiSandbox();
  try {
    // The reset is a terminal decision, so the UI refuses it even with the right passphrase.
    const early = ui.prepare('passphrase.reset', RESET_SUBJECT, { at: ui.now().toISOString() });
    assert.equal(early.shown.facts['configured'], true, 'the reset shows when the passphrase was set');
    const fromTheUi = await ui.post(`/decide/${early.challenge_id}`, {
      challenge_id: early.challenge_id,
      passphrase: PASSPHRASE,
    });
    assert.equal(fromTheUi.status, 403);
    assert.match(theText(fromTheUi.text), /interactive terminal/i);
    assert.equal(countRows(ui.db, 'decisions'), 0);

    // Five wrong passphrases lock the UI.
    const challenge = ui.prepare('test.probe', 'probe-subject');
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      await ui.post(`/decide/${challenge.challenge_id}`, {
        challenge_id: challenge.challenge_id,
        passphrase: `guess ${attempt}`,
      });
    }
    assert.equal(readSecret(ui.db)?.failedAttempts.length, 5);

    // The reset the owner runs now shows the lockout; committing it with the typed digest
    // records the decision and changes nothing else.
    const reset = ui.prepare('passphrase.reset', RESET_SUBJECT, { at: ui.now().toISOString() });
    const lockout = reset.shown.facts['lockout'] as { locked: boolean; until: string | null; recorded: number };
    assert.equal(lockout.locked, true, 'the owner is shown that the UI is locked');
    assert.equal(lockout.recorded, 5);
    assert.equal(lockout.until, '2026-12-05T09:10:00.000Z', 'and for how long');
    const committed = commitDecision(ui.kinds, ui.db, {
      challenge_id: reset.challenge_id,
      route: 'terminal',
      typed: reset.digest,
      now: ui.now(),
    });
    assert.equal(committed.route, 'terminal');
    assert.equal(readSecret(ui.db)?.failedAttempts.length, 5, 'the decision alone clears nothing');

    const fresh = ui.prepare('test.probe', 'probe-subject');
    const stillLocked = await ui.post(`/decide/${fresh.challenge_id}`, {
      challenge_id: fresh.challenge_id,
      passphrase: PASSPHRASE,
    });
    assert.equal(stillLocked.status, 403, 'the UI is still locked after the commit');
    assert.match(theText(stillLocked.text), /lock/i);

    // The new passphrase is what the reset is for, and setting it is what clears the lockout.
    const applied = setPassphrase(ui.db, {
      next: PASSPHRASE,
      resetDecision: committed.decision_id,
      now: ui.now(),
    });
    assert.equal(applied.via, 'reset');
    assert.deepEqual(readSecret(ui.db)?.failedAttempts, [], 'setting the new passphrase clears the lockout');

    const after = ui.prepare('test.probe', 'probe-subject');
    const open = await ui.post(`/decide/${after.challenge_id}`, {
      challenge_id: after.challenge_id,
      passphrase: PASSPHRASE,
    });
    assert.equal(open.status, 200, theText(open.text));
    const decided = ui.db
      .prepare('SELECT kind, route FROM decisions')
      .all()
      .map((row) => `${String(row['kind'])}:${String(row['route'])}`)
      .sort();
    assert.deepEqual(decided, ['passphrase.reset:terminal', 'test.probe:ui']);
  } finally {
    await ui.dispose();
  }
});

test('FR-804.3 a decision taken in the UI reaches the blob store, as one taken in the terminal does', async () => {
  let root: string | undefined;
  const storing = {
    ...probeKind(),
    name: 'test.storing',
    effect: (_db: unknown, _decision: unknown, env: DecisionEnv) => {
      root = env.blobs?.root;
    },
  };
  const ui = await uiSandbox({ kinds: [storing] });
  try {
    const challenge = ui.prepare('test.storing', 'probe-subject');
    const answer = await ui.post(`/decide/${challenge.challenge_id}`, {
      challenge_id: challenge.challenge_id,
      passphrase: PASSPHRASE,
    });
    assert.equal(answer.status, 200, answer.text);
    assert.equal(root, join(ui.context.info.home, 'blobs'));
  } finally {
    await ui.dispose();
  }
});

test('FR-804.3 every refused UI verdict writes an event and a log line, including unset and locked', async () => {
  const ui = await uiSandbox();
  try {
    const log = ui.context.log as unknown as { readonly entries: ReadonlyArray<Record<string, unknown>> };
    const challenge = ui.prepare('test.probe', 'probe-subject');
    const path = `/decide/${challenge.challenge_id}`;

    // An unset passphrase writes a record, still with no strike.
    const unsetDb = ui.db;
    unsetDb.prepare('DELETE FROM owner_secret').run();
    const unset = await ui.post(path, { challenge_id: challenge.challenge_id, passphrase: PASSPHRASE });
    assert.equal(unset.status, 403);
    assert.match(theText(unset.text), /no passphrase/i);
    assert.equal(readSecret(ui.db)?.failedAttempts.length ?? 0, 0, 'an unset refusal records no strike');
    const unsetEvents = ui.db
      .prepare("SELECT data_json FROM events WHERE type = 'ui.passphrase.rejected' AND data_json LIKE '%unset%'")
      .all();
    assert.equal(unsetEvents.length, 1, 'the unset refusal is on the chain');
    const unsetLines = log.entries.filter((entry) => entry['event'] === 'ui.passphrase.rejected' && entry['reason'] === 'unset');
    assert.equal(unsetLines.length, 1, 'and it has a log line');

    // Set it again, then lock it with five wrong attempts and confirm the locked line too.
    setPassphrase(ui.db, { next: PASSPHRASE, now: ui.now() });
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      await ui.post(path, { challenge_id: challenge.challenge_id, passphrase: `guess ${attempt}` });
    }
    const locked = await ui.post(path, { challenge_id: challenge.challenge_id, passphrase: PASSPHRASE });
    assert.equal(locked.status, 403);
    assert.match(theText(locked.text), /lock/i);
    const lockedLines = log.entries.filter((entry) => entry['event'] === 'ui.passphrase.rejected' && entry['reason'] === 'locked');
    assert.equal(lockedLines.length, 1, 'a lockout writes its log line as well as its event');
    const wrongLines = log.entries.filter((entry) => entry['event'] === 'ui.passphrase.rejected' && entry['reason'] === 'wrong');
    assert.equal(wrongLines.length, 5, 'every wrong passphrase is logged');
  } finally {
    await ui.dispose();
  }
});

test('FR-804.3 an unset refusal about no challenge leaves nothing on the chain', async () => {
  const ui = await uiSandbox();
  try {
    ui.db.prepare('DELETE FROM owner_secret').run();
    const events = () =>
      Number(
        ui.db.prepare("SELECT COUNT(*) AS total FROM events WHERE type = 'ui.passphrase.rejected'").get()?.['total'] ?? 0,
      );
    const before = events();

    const answer = await ui.post('/decide/no-such-challenge', {
      challenge_id: 'no-such-challenge',
      passphrase: PASSPHRASE,
    });
    assert.equal(answer.status, 403, theText(answer.text));
    assert.match(theText(answer.text), /no passphrase/i, 'the refusal is the same one');
    assert.equal(events(), before, 'a refusal about nothing leaves nothing on the chain');

    const challenge = ui.prepare('test.probe', 'probe-subject');
    const real = await ui.post(`/decide/${challenge.challenge_id}`, {
      challenge_id: challenge.challenge_id,
      passphrase: PASSPHRASE,
    });
    assert.equal(real.status, 403);
    assert.equal(events(), before + 1, 'an unset refusal for a real challenge is still recorded');
  } finally {
    await ui.dispose();
  }
});
