import assert from 'node:assert/strict';
import { test } from 'node:test';
import { taskSandbox } from './helpers.ts';

/**
 * A task may work on any branch but the one the repo reads from or one the approved config
 * protects. Nothing else closes a source: a branch a rule merges into, the branch of another live
 * task, and the branch a live task merges into are all branches a task may name, and several live
 * tasks may share one source branch. These are the refusals at create; the push step asks again.
 */

/** The rows a source branch may not be, read from what the store and the approved rules say. */
function taskCount(box: ReturnType<typeof taskSandbox>): number {
  const row = box.db.prepare('SELECT COUNT(*) AS n FROM tasks').get() as Record<string, unknown> | undefined;
  return Number(row?.['n'] ?? 0);
}

test('a source branch that is the branch the remote reads from is refused at create', async () => {
  const box = taskSandbox();
  try {
    // Rules that merge somewhere else, so only the remote's own HEAD can refuse this source.
    box.approveConfig({ rules: [{ source: ['feature/*'], target: ['develop'], merger: 'owner', profile: 'standard' }] });
    await assert.rejects(box.create({ source: 'main', target: 'develop' }), (error: Error) => {
      assert.match(error.message, /--source main is the default branch of acme\/app\./);
      return true;
    });
    assert.equal(taskCount(box), 0, 'no task row was written for it');
  } finally {
    box.close();
  }
});

test('a source branch the approved nova.yaml protects is refused at create, naming the glob and the file', async () => {
  const box = taskSandbox();
  try {
    box.approveConfig({ protected_sources: ['release/*'] });
    await assert.rejects(box.create({ source: 'release/1', target: 'main' }), (error: Error) => {
      assert.match(error.message, /--source release\/1 matches the protected source "release\/\*" of the approved nova\.yaml\./);
      assert.match(String((error as { hint?: string }).hint), /protected_sources in nova\.yaml/);
      return true;
    });
    assert.equal(taskCount(box), 0, 'no task row was written for it');
  } finally {
    box.close();
  }
});

test('a config that protects no source beyond the default branch refuses nothing else', async () => {
  const box = taskSandbox();
  try {
    const made = await box.create({ source: 'release/1', target: 'main' });
    assert.equal(made.source, 'release/1');
  } finally {
    box.close();
  }
});

test('a source branch that a rule merges into is a branch a task may work on', async () => {
  const box = taskSandbox();
  try {
    box.approveConfig({ rules: [{ source: ['feature/*'], target: ['release/1'], merger: 'owner', profile: 'standard' }] });
    const made = await box.create({ source: 'release/1', target: 'main' });
    assert.equal(made.source, 'release/1');
  } finally {
    box.close();
  }
});

test('a target that is the branch a live task works on is a target a task may name', async () => {
  const box = taskSandbox();
  try {
    const live = await box.create({ source: 'feature/one', target: 'main' });
    const second = await box.create({ source: 'feature/two', target: 'feature/one' });
    assert.equal(second.target, 'feature/one');
    assert.equal(live.source, 'feature/one', 'the live task still works where it did');
  } finally {
    box.close();
  }
});

test('two tasks on one source branch are both created', async () => {
  const box = taskSandbox();
  try {
    const first = await box.create({ source: 'feature/shared', target: 'main' });
    const second = await box.create({ source: 'feature/shared', target: 'main' });
    assert.notEqual(first.key, second.key);
    assert.equal(second.source, 'feature/shared');
    assert.equal(taskCount(box), 2, 'both tasks are there');
  } finally {
    box.close();
  }
});

test('two creates of one source branch at once both succeed', async () => {
  const box = taskSandbox();
  try {
    const at = { source: 'feature/two', target: 'main' };
    const settled = await Promise.allSettled([box.create(at), box.create(at)]);
    assert.deepEqual(
      settled.map((result) => result.status),
      ['fulfilled', 'fulfilled'],
      `refused: ${JSON.stringify(settled.map((result) => (result.status === 'fulfilled' ? result.value.key : String(result.reason))))}`,
    );
    assert.equal(taskCount(box), 2, 'one task row each');
  } finally {
    box.close();
  }
});
