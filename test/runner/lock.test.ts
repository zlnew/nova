import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCloneLocks } from '../../src/runner/lock.ts';
import { check, fixture, pathsUnder } from './helpers.ts';

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

test('one call at a time goes through one clone', async () => {
  const locks = createCloneLocks();
  const events: string[] = [];

  const first = locks.withClone('/clone', async () => {
    events.push('first-start');
    await delay(60);
    events.push('first-end');
  });
  const second = locks.withClone('/clone', async () => {
    events.push('second-start');
    await delay(5);
    events.push('second-end');
  });

  await Promise.all([first, second]);
  assert.deepEqual(events, ['first-start', 'first-end', 'second-start', 'second-end']);
});

test('two clones do not wait for each other', async () => {
  const locks = createCloneLocks();
  const events: string[] = [];

  const first = locks.withClone('/one', async () => {
    events.push('one-start');
    await delay(50);
    events.push('one-end');
  });
  const second = locks.withClone('/two', async () => {
    events.push('two-start');
    await delay(10);
    events.push('two-end');
  });

  await Promise.all([first, second]);
  assert.deepEqual(events.slice(0, 2).sort(), ['one-start', 'two-start']);
});

test('a call that fails still lets the next one through', async () => {
  const locks = createCloneLocks();
  const failed = locks.withClone('/clone', () => Promise.reject(new Error('the clone is damaged')));
  await assert.rejects(failed, /damaged/);
  assert.equal(await locks.withClone('/clone', () => Promise.resolve('next')), 'next');
});

test('a call in the clone lane runs while a remote fetch of the same clone is under way', async () => {
  const locks = createCloneLocks();
  const events: string[] = [];
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });

  const fetching = locks.withRemote('/clone', async () => {
    events.push('fetch-start');
    await held;
    events.push('fetch-end');
  });
  // What a submission takes the clone for: it does not wait on the fetch, and the fetch does
  // not wait on it.
  await locks.withClone('/clone', async () => {
    events.push('clone-lane-end');
  });
  assert.deepEqual(events, ['fetch-start', 'clone-lane-end']);

  // A second fetch of the same clone still takes its turn behind the first.
  const second = locks.withRemote('/clone', () => {
    events.push('second-fetch-end');
    return Promise.resolve();
  });
  release();
  await Promise.all([fetching, second]);
  assert.deepEqual(events, ['fetch-start', 'clone-lane-end', 'fetch-end', 'second-fetch-end']);
});

test('two runs of the same repository make their own checkouts and both finish', async () => {
  const f = fixture();
  try {
    const first = f.commit('feature/a', 'main', { 'a.txt': 'a\n' }, 'branch a');
    const second = f.commit('feature/b', 'main', { 'b.txt': 'b\n' }, 'branch b');
    const tip = f.commit('main', 'main', { 'target.txt': 'target\n' }, 'target work');

    const worktrees: string[] = [];
    const store = (evidence: { readonly run_id: string }): void => {
      worktrees.push(`${evidence.run_id}/wt`);
    };
    const [left, right] = await Promise.all([
      f.run({ head: first, targetTip: tip, checks: [check('unit', 'sleep 0.2; echo a')], deps: { store } }),
      f.run({ head: second, targetTip: tip, checks: [check('unit', 'sleep 0.2; echo b')], deps: { store } }),
    ]);

    assert.equal(left.failure, null);
    assert.equal(right.failure, null);
    assert.equal(left.merge?.kind, 'merged');
    assert.equal(right.merge?.kind, 'merged');
    assert.deepEqual(
      [left.checks[0]?.result, right.checks[0]?.result],
      ['PASS', 'PASS'],
    );
    assert.notEqual(left.run_id, right.run_id);
    assert.deepEqual(worktrees.sort(), [`${left.run_id}/wt`, `${right.run_id}/wt`].sort());
    assert.deepEqual(pathsUnder(f.layout.runs), []);
  } finally {
    f.dispose();
  }
});
