import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  MAX_AGENT_LABEL,
  MAX_NOTE_CHARS,
  MAX_NOTES_PER_TASK,
  addNote,
  claimTask,
  expireLease,
  releaseTask,
  sweepExpiredLeases,
  taskContext,
  type Claimed,
} from '../../src/tasks/leases.ts';
import { listTasks, showTask } from '../../src/tasks/read.ts';
import { loadTask } from '../../src/tasks/store.ts';
import { isRefused } from '../specs/helpers.ts';
import { taskSandbox, type TaskSandbox } from '../tasks/helpers.ts';

const HOUR = 3_600_000;

/** A time `hours` after the sandbox's fixed clock. */
function later(box: TaskSandbox, hours: number): Date {
  return new Date(box.now.getTime() + hours * HOUR);
}

/** The lease a caller asks for, with the sandbox's environment and clock. */
function claim(box: TaskSandbox, key: string, options: { agent?: string; now?: Date } = {}): Claimed {
  return claimTask(box.db, {
    key,
    fallback_agent: 'agent',
    route: 'mcp',
    now: options.now ?? box.now,
    env: box.env,
    ...(options.agent === undefined ? {} : { agent: options.agent }),
  });
}

/** Every transition one task went through, oldest first. */
function transitionsOf(db: DatabaseSync, key: string): Array<Record<string, unknown>> {
  const rows = db
    .prepare("SELECT actor, route, data_json FROM events WHERE subject = ? AND type = 'task.transition' ORDER BY seq")
    .all(key) as Array<Record<string, unknown>>;
  return rows.map((row) => {
    const data = JSON.parse(String(row['data_json'])) as Record<string, unknown>;
    return { actor: row['actor'], route: row['route'], ...data };
  });
}

function noteCount(db: DatabaseSync, taskId: string): number {
  const row = db.prepare('SELECT COUNT(*) AS total FROM notes WHERE task_id = ?').get(taskId);
  return Number(row?.['total'] ?? 0);
}

test('FR-203.1 a claim grants one four-hour lease and moves the task to IN_PROGRESS', async () => {
  const box = taskSandbox();
  try {
    const task = await box.create();
    const claimed = claim(box, task.key, { agent: 'claude' });

    assert.match(claimed.lease_id, /^[0-9a-f]{32}$/, 'a lease id is 128 random bits, as hex');
    assert.equal(claimed.expires_at, later(box, 4).toISOString(), 'the default lease lasts four hours');

    const held = loadTask(box.db, task.key);
    assert.equal(held.state, 'IN_PROGRESS');
    assert.equal(held.prior_state, 'READY', 'the state the claim came from is kept');
    assert.equal(held.lease_id, claimed.lease_id);
    assert.equal(held.lease_holder, 'claude');
    assert.equal(held.lease_expires_at, claimed.expires_at);

    assert.equal(claimed.package.lease.lease_id, claimed.lease_id);
    assert.equal(claimed.package.lease.expires_at, claimed.expires_at);

    const events = transitionsOf(box.db, task.key);
    assert.deepEqual(events.at(-1), {
      actor: 'agent:claude',
      route: 'mcp',
      agent: 'claude',
      expires_at: claimed.expires_at,
      prior_state: 'READY',
      from: 'READY',
      to: 'IN_PROGRESS',
      by: 'agent',
    });
  } finally {
    box.close();
  }
});

test('FR-203.1 the lease length is the one the repo approved, and a task in another state cannot be claimed', async () => {
  const box = taskSandbox();
  try {
    box.approveConfig({ lease_hours: 2 });
    const task = await box.create();
    const claimed = claim(box, task.key, { agent: 'claude' });
    assert.equal(claimed.expires_at, later(box, 2).toISOString());

    const proposed = box.insertTask('PROPOSED');
    assert.throws(() => claim(box, proposed, { agent: 'pi' }), isRefused, 'only READY or CHANGES_REQUESTED starts a claim');
    assert.equal(loadTask(box.db, proposed).state, 'PROPOSED', 'the refused claim changed nothing');

    const changes = box.insertTask('CHANGES_REQUESTED');
    claim(box, changes, { agent: 'pi' });
    assert.equal(loadTask(box.db, changes).prior_state, 'CHANGES_REQUESTED');
  } finally {
    box.close();
  }
});

test('FR-203.1 a second claim is refused while the lease lives, and the lease it holds does not move', async () => {
  const box = taskSandbox();
  try {
    const task = await box.create();
    const first = claim(box, task.key, { agent: 'claude' });

    assert.throws(() => claim(box, task.key, { agent: 'pi', now: later(box, 1) }), isRefused);
    const still = loadTask(box.db, task.key);
    assert.equal(still.lease_id, first.lease_id, 'the lease is the one the first claim took');
    assert.equal(still.lease_holder, 'claude');
    assert.equal(still.lease_expires_at, first.expires_at, 'the refused claim did not renew it');
    assert.equal(
      transitionsOf(box.db, task.key).filter((event) => event['to'] === 'IN_PROGRESS').length,
      1,
      'exactly one claim was granted',
    );

    // Once the lease is given back the task can be claimed again, with a new lease.
    releaseTask(box.db, { key: task.key, lease_id: first.lease_id, route: 'mcp', now: later(box, 1), env: box.env });
    const second = claim(box, task.key, { agent: 'pi', now: later(box, 1) });
    assert.notEqual(second.lease_id, first.lease_id);
    assert.equal(loadTask(box.db, task.key).lease_holder, 'pi');
  } finally {
    box.close();
  }
});

test('FR-203.2 a holder call renews the lease', async () => {
  const box = taskSandbox();
  try {
    const task = await box.create();
    const claimed = claim(box, task.key, { agent: 'claude' });

    const packageNow = taskContext(box.db, {
      key: task.key,
      lease_id: claimed.lease_id,
      now: later(box, 1),
      env: box.env,
    });
    assert.equal(packageNow.lease.expires_at, later(box, 5).toISOString(), 'context renews from the call');
    assert.equal(loadTask(box.db, task.key).lease_expires_at, later(box, 5).toISOString());

    addNote(box.db, {
      key: task.key,
      lease_id: claimed.lease_id,
      text: 'the parser is half done',
      now: later(box, 2),
      env: box.env,
    });
    assert.equal(loadTask(box.db, task.key).lease_expires_at, later(box, 6).toISOString(), 'a note renews too');
  } finally {
    box.close();
  }
});

test('FR-203.1 a lease id that is foreign, stale or expired is refused for context, a note and a release', async () => {
  const box = taskSandbox();
  try {
    const task = await box.create();
    const claimed = claim(box, task.key, { agent: 'claude' });
    const foreign = 'f'.repeat(32);

    assert.throws(
      () => taskContext(box.db, { key: task.key, lease_id: foreign, env: box.env, now: later(box, 1) }),
      isRefused,
    );
    assert.throws(
      () => addNote(box.db, { key: task.key, lease_id: foreign, text: 'x', env: box.env, now: later(box, 1) }),
      isRefused,
    );
    assert.throws(
      () => releaseTask(box.db, { key: task.key, lease_id: foreign, route: 'mcp', env: box.env, now: later(box, 1) }),
      isRefused,
    );
    assert.equal(loadTask(box.db, task.key).state, 'IN_PROGRESS', 'a refused call changes nothing');
    assert.equal(noteCount(box.db, task.id), 0);

    // A lease that has run out is no longer a lease, even before the sweep has run.
    assert.throws(
      () => taskContext(box.db, { key: task.key, lease_id: claimed.lease_id, env: box.env, now: later(box, 5) }),
      isRefused,
    );

    // After a release the id it held is stale.
    releaseTask(box.db, { key: task.key, lease_id: claimed.lease_id, route: 'mcp', now: later(box, 1), env: box.env });
    assert.throws(
      () => taskContext(box.db, { key: task.key, lease_id: claimed.lease_id, env: box.env, now: later(box, 2) }),
      isRefused,
    );
  } finally {
    box.close();
  }
});

test('FR-203.3 a release and an expiry each return the task to the state the claim came from, never the other one', async () => {
  const box = taskSandbox();
  try {
    for (const started of ['READY', 'CHANGES_REQUESTED'] as const) {
      const byRelease = started === 'READY' ? (await box.create()).key : box.insertTask(started);
      const released = claim(box, byRelease, { agent: 'claude' });
      assert.equal(loadTask(box.db, byRelease).prior_state, started);
      assert.equal(
        releaseTask(box.db, { key: byRelease, lease_id: released.lease_id, route: 'mcp', now: later(box, 1), env: box.env }).state,
        started,
        `a release of a task claimed from ${started} lands back in ${started}`,
      );
      assert.equal(transitionsOf(box.db, byRelease).at(-1)?.['to'], started);

      const byExpiry = started === 'READY' ? (await box.create()).key : box.insertTask(started);
      claim(box, byExpiry, { agent: 'pi' });
      assert.ok(sweepExpiredLeases(box.db, { now: later(box, 5) }).includes(byExpiry), 'the sweep found the expired lease');
      assert.equal(loadTask(box.db, byExpiry).state, started, `an expiry of a task claimed from ${started} lands back in ${started}`);
      assert.equal(transitionsOf(box.db, byExpiry).at(-1)?.['to'], started);
      assert.equal(loadTask(box.db, byExpiry).lease_id, null, 'the expired lease is gone');
      assert.equal(
        transitionsOf(box.db, byExpiry).at(-1)?.['lease_id'],
        undefined,
        'the event names no lease id: it is the holder\'s proof and appears in no record',
      );
      assert.equal(transitionsOf(box.db, byExpiry).at(-1)?.['back_to'], started);
      assert.equal(loadTask(box.db, byExpiry).lease_holder, null);
    }
  } finally {
    box.close();
  }
});

test('FR-203.3 a release and an expiry keep the notes the holder wrote', async () => {
  const box = taskSandbox();
  try {
    const released = await box.create();
    const expired = await box.create({ objective: 'another objective' });

    const first = claim(box, released.key, { agent: 'claude' });
    addNote(box.db, { key: released.key, lease_id: first.lease_id, text: 'half way', now: later(box, 1), env: box.env });

    const second = claim(box, expired.key, { agent: 'pi' });
    addNote(box.db, { key: expired.key, lease_id: second.lease_id, text: 'not yet', now: later(box, 1), env: box.env });

    releaseTask(box.db, { key: released.key, lease_id: first.lease_id, route: 'mcp', now: later(box, 2), env: box.env });
    sweepExpiredLeases(box.db, { now: later(box, 5) });

    assert.equal(noteCount(box.db, loadTask(box.db, released.key).id), 1);
    assert.equal(noteCount(box.db, loadTask(box.db, expired.key).id), 1);

    // The notes come back with the next claim, so the next holder reads them.
    const again = claim(box, released.key, { agent: 'nova', now: later(box, 6) });
    assert.deepEqual(
      again.package.notes.map((note) => [note.author, note.text]),
      [['agent:claude', 'half way']],
    );
  } finally {
    box.close();
  }
});

test('FR-203.3 the sweep leaves a live lease and a task that moved on alone', async () => {
  const box = taskSandbox();
  try {
    const live = await box.create();
    claim(box, live.key, { agent: 'claude' });

    const submitted = box.insertTask('IN_PROGRESS');
    box.db
      .prepare('UPDATE tasks SET prior_state = ?, lease_id = ?, lease_holder = ?, lease_expires_at = ? WHERE key = ?')
      .run('READY', 'a'.repeat(32), 'pi', later(box, 1).toISOString(), submitted);
    box.db
      .prepare("UPDATE tasks SET state = 'SUBMITTED' WHERE key = ?")
      .run(submitted);

    assert.deepEqual(sweepExpiredLeases(box.db, { now: later(box, 2) }), [], 'nothing was due');
    assert.equal(loadTask(box.db, live.key).state, 'IN_PROGRESS', 'a live lease is not swept');
    assert.equal(loadTask(box.db, submitted).state, 'SUBMITTED', 'a task that moved on is not swept');
  } finally {
    box.close();
  }
});

test('an agent label and a note are bounded, and the refusal names the limit', async () => {
  const box = taskSandbox();
  try {
    const task = await box.create();

    assert.throws(() => claim(box, task.key, { agent: 'a'.repeat(MAX_AGENT_LABEL + 1) }), isRefused);
    assert.throws(() => claim(box, task.key, { agent: 'claude code/../x' }), isRefused);
    const claimed = claim(box, task.key, { agent: 'a'.repeat(MAX_AGENT_LABEL) });
    assert.equal(loadTask(box.db, task.key).lease_holder, 'a'.repeat(MAX_AGENT_LABEL), 'the limit itself is allowed');

    assert.throws(
      () =>
        addNote(box.db, {
          key: task.key,
          lease_id: claimed.lease_id,
          text: 'x'.repeat(MAX_NOTE_CHARS + 1),
          now: later(box, 1),
          env: box.env,
        }),
      isRefused,
    );
    assert.throws(
      () => addNote(box.db, { key: task.key, lease_id: claimed.lease_id, text: '   ', env: box.env, now: later(box, 1) }),
      isRefused,
    );
    assert.throws(
      () => addNote(box.db, { key: task.key, lease_id: claimed.lease_id, text: 'a\u0000b', env: box.env, now: later(box, 1) }),
      isRefused,
    );

    const kept = addNote(box.db, {
      key: task.key,
      lease_id: claimed.lease_id,
      text: `${'x'.repeat(MAX_NOTE_CHARS - 1)}\n`,
      now: later(box, 1),
      env: box.env,
    });
    assert.match(kept.note_id, /^[0-9A-HJKMNP-TV-Z]{26}$/);
    assert.equal(noteCount(box.db, task.id), 1);
  } finally {
    box.close();
  }
});

test('FR-203.3 the sweep re-reads the lease inside its transaction, so a renewed or re-claimed lease is left alone', async () => {
  const box = taskSandbox();
  try {
    const renewed = await box.create();
    const first = claim(box, renewed.key, { agent: 'claude' });

    // The sweep read its keys before the holder renewed; the row it read says the lease was
    // out at 04:00, while the lease now runs to 07:00.
    taskContext(box.db, { key: renewed.key, lease_id: first.lease_id, now: later(box, 3), env: box.env });
    assert.deepEqual(sweepExpiredLeases(box.db, { now: later(box, 5) }), [], 'nothing is due any more');
    assert.equal(expireLease(box.db, renewed.key, later(box, 5)), false, 'the per-task expiry re-checks the lease');
    const stillHeld = loadTask(box.db, renewed.key);
    assert.equal(stillHeld.state, 'IN_PROGRESS');
    assert.equal(stillHeld.lease_id, first.lease_id, 'the live lease is not revoked');
    assert.equal(stillHeld.lease_holder, 'claude');
    assert.equal(stillHeld.lease_expires_at, later(box, 7).toISOString());
    assert.equal(transitionsOf(box.db, renewed.key).at(-1)?.['to'], 'IN_PROGRESS', 'no transition was recorded');

    // Released and claimed again: the second lease runs past the time the first was due, and
    // the key the sweep read under the first lease must not revoke it.
    const reclaimed = await box.create({ objective: 'another objective' });
    const earlier = claim(box, reclaimed.key, { agent: 'claude' });
    releaseTask(box.db, { key: reclaimed.key, lease_id: earlier.lease_id, route: 'mcp', now: later(box, 1), env: box.env });
    const second = claim(box, reclaimed.key, { agent: 'pi', now: later(box, 1) });
    assert.equal(loadTask(box.db, reclaimed.key).lease_expires_at, later(box, 5).toISOString());

    const between = new Date(box.now.getTime() + 4.5 * HOUR);
    assert.equal(expireLease(box.db, reclaimed.key, between), false, 'the earlier lease being due does not end this one');
    assert.equal(loadTask(box.db, reclaimed.key).lease_id, second.lease_id);

    // Once the lease it holds is due, the expiry is the one that ends it.
    assert.equal(expireLease(box.db, reclaimed.key, later(box, 5)), true);
    assert.equal(loadTask(box.db, reclaimed.key).state, 'READY');
    assert.equal(loadTask(box.db, reclaimed.key).lease_id, null);
  } finally {
    box.close();
  }
});

test('FR-203.1 the lease id is answered to its holder and appears in no other view', async () => {
  const box = taskSandbox();
  try {
    const task = await box.create();
    const claimed = claim(box, task.key, { agent: 'claude' });
    const id = claimed.lease_id;

    assert.equal(claimed.package.lease.lease_id, id, 'the claim answers its holder with it');
    assert.equal(
      taskContext(box.db, { key: task.key, lease_id: id, now: box.now, env: box.env }).lease.lease_id,
      id,
      'and so does the context it asks for',
    );

    const shown = showTask(box.db, task.key);
    assert.deepEqual(shown.lease, { holder: 'claude', expires_at: claimed.expires_at });
    assert.equal(JSON.stringify(shown).includes(id), false, 'task show does not carry the lease id');
    assert.equal(JSON.stringify(listTasks(box.db)).includes(id), false, 'a task list does not carry it either');
    assert.equal(JSON.stringify(box.db.prepare('SELECT * FROM events').all()).includes(id), false, 'no event carries it');
    assert.equal(JSON.stringify(box.db.prepare('SELECT * FROM notes').all()).includes(id), false, 'no note carries it');
    assert.equal(JSON.stringify(box.db.prepare('SELECT * FROM packages').all()).includes(id), false, 'no package row carries it');
  } finally {
    box.close();
  }
});

test('notes are bounded per task for the holder, and an owner note is not refused by the count', async () => {
  const box = taskSandbox();
  try {
    const task = await box.create();
    const claimed = claim(box, task.key, { agent: 'claude' });
    for (let index = 0; index < MAX_NOTES_PER_TASK; index += 1) {
      addNote(box.db, { key: task.key, lease_id: claimed.lease_id, text: `note ${String(index)}`, now: later(box, 1), env: box.env });
    }
    assert.equal(noteCount(box.db, task.id), MAX_NOTES_PER_TASK);

    assert.throws(
      () => addNote(box.db, { key: task.key, lease_id: claimed.lease_id, text: 'one more', now: later(box, 1), env: box.env }),
      (error: unknown) => {
        const failure = error as { exitCode?: number; message?: string };
        assert.equal(failure.exitCode, 4);
        assert.match(failure.message ?? '', new RegExp(String(MAX_NOTES_PER_TASK)), 'the refusal names the limit');
        return true;
      },
    );
    assert.equal(noteCount(box.db, task.id), MAX_NOTES_PER_TASK, 'the refused note was not written');

    const owner = addNote(box.db, { key: task.key, text: 'the owner still has something to say', now: later(box, 1), env: box.env });
    assert.match(owner.note_id, /^[0-9A-HJKMNP-TV-Z]{26}$/);
    assert.equal(noteCount(box.db, task.id), MAX_NOTES_PER_TASK + 1);
  } finally {
    box.close();
  }
});

test('FR-204.1 notes the owner writes do not use up the count the holder has', async () => {
  const box = taskSandbox();
  try {
    const task = await box.create();
    for (let index = 0; index < MAX_NOTES_PER_TASK; index += 1) {
      addNote(box.db, { key: task.key, text: `owner note ${String(index)}`, now: box.now, env: box.env });
    }
    const claimed = claim(box, task.key, { agent: 'claude' });
    const held = addNote(box.db, {
      key: task.key,
      lease_id: claimed.lease_id,
      text: 'the holder still has its own notes',
      now: later(box, 1),
      env: box.env,
    });
    assert.match(held.note_id, /^[0-9A-HJKMNP-TV-Z]{26}$/);
  } finally {
    box.close();
  }
});
