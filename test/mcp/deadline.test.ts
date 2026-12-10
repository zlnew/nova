import assert from 'node:assert/strict';
import { test } from 'node:test';
import { taskSandbox } from '../tasks/helpers.ts';

test('a create whose deadline passed before its write is refused and writes no task', async () => {
  const box = taskSandbox();
  try {
    const created = await box.create();
    assert.equal(created.state, 'READY');
    const count = (table: string): number => {
      const row = box.db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get();
      return Number(row?.['total'] ?? 0);
    };
    assert.equal(count('tasks'), 1);
    const events = count('events');

    await assert.rejects(box.create({ deadline: Date.now() - 1, objective: 'too late' }), /out of time/i);
    assert.equal(count('tasks'), 1, 'the late create wrote no task');
    assert.equal(count('events'), events, 'the late create wrote no event');

    // A deadline still in the future does not hold a create back.
    const onTime = await box.create({ deadline: Date.now() + 60_000, objective: 'on time' });
    assert.match(onTime.key, /^APP-\d+$/);
    assert.equal(count('tasks'), 2);
  } finally {
    box.close();
  }
});
