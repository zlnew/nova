/**
 * A refused UI passphrase writes its attempt and the event that explains it together (NFR-03.4).
 *
 * The terminal route already does this through `judgePassphrase`'s `alsoRecord` hook. The UI used
 * to commit the strike first and append its event in a second transaction, so a stop between the
 * two left a count the chain could not explain. The trigger below refuses an event insert: with
 * the fix, neither the strike nor the event survives; without it, the strike does.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readSecret } from '../../src/ui/passphrase.ts';
import { countRows, PASSPHRASE, uiSandbox } from './helpers.ts';

test('NFR-03.4 a refused UI attempt and its event commit or roll back together', async () => {
  const ui = await uiSandbox();
  try {
    const challenge = ui.prepare('test.probe', 'probe-subject');
    const before = readSecret(ui.db)?.failedAttempts.length ?? 0;
    const events = Number(ui.db.prepare('SELECT COUNT(*) AS total FROM events').get()?.['total'] ?? 0);

    ui.db.exec("CREATE TRIGGER refuse_event BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'event stopped'); END;");
    const answer = await ui.post(`/decide/${challenge.challenge_id}`, {
      challenge_id: challenge.challenge_id,
      passphrase: 'not the passphrase',
    });
    assert.equal(answer.status, 500, 'the refusal leaves as an error');

    assert.equal(readSecret(ui.db)?.failedAttempts.length, before, 'no strike was left without its event');
    assert.equal(
      Number(ui.db.prepare('SELECT COUNT(*) AS total FROM events').get()?.['total'] ?? 0),
      events,
      'and no event was left without a strike',
    );
    assert.equal(countRows(ui.db, 'decisions'), 0, 'nothing was decided');
  } finally {
    await ui.dispose();
  }
});

test('NFR-03.4 a wrong UI passphrase still records one strike and one event', async () => {
  const ui = await uiSandbox();
  try {
    const challenge = ui.prepare('test.probe', 'probe-subject');
    const answer = await ui.post(`/decide/${challenge.challenge_id}`, {
      challenge_id: challenge.challenge_id,
      passphrase: 'not the passphrase',
    });
    assert.equal(answer.status, 403, 'the wrong passphrase is refused');
    assert.equal(readSecret(ui.db)?.failedAttempts.length, 1, 'one strike was recorded');
    const events = ui.db
      .prepare("SELECT data_json FROM events WHERE type = 'ui.passphrase.rejected'")
      .all() as Array<Record<string, unknown>>;
    assert.equal(events.length, 1, 'one event explains it');
    assert.deepEqual(JSON.parse(String(events[0]?.['data_json'])), {
      reason: 'wrong',
      kind: 'test.probe',
      challenge_id: challenge.challenge_id,
      recorded: 1,
    });
    assert.equal(JSON.stringify(events).includes(PASSPHRASE), false, 'the passphrase never reaches the event');
  } finally {
    await ui.dispose();
  }
});
