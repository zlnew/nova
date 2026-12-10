/**
 * Milestone 3, the parts of the full loop that hold today, run through `bin/nova.js` only.
 * What does not hold is in `m3-findings.test.ts`.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { bad, box, good, sleep, until, type Box } from './m3-rig.ts';

async function landedVerified(b: Box, key: string): Promise<void> {
  await b.waitState(key, 'COMPLETED', 60_000);
  assert.match(await b.show(key), /^landing: verified$/m);
}

async function noOutsideWork(b: Box): Promise<void> {
  await b.explainOutsideWork();
  assert.match(await b.ok(['outside', 'list']), /no outside work/);
}

// Every case has its own state directory, fake and service, so they run side by side.
describe('milestone 3 loop', { concurrency: true }, () => {
  test('Nova merges: two tasks into one target both complete verified, one pull request each', async () => {
    const b = await box({ config: { merger: 'nova', method: 'merge' } });
    try {
      const first = await b.create('feature/add');
      const second = await b.create('feature/mul');
      await b.work(first, good('add'));
      await b.work(second, good('mul'));
      await landedVerified(b, first);
      await landedVerified(b, second);
      await sleep(2000);
      assert.equal(b.pulls().length, 2);
      assert.ok(b.pulls().every((pull) => pull.merged));
      await noOutsideWork(b);
    } finally {
      await b.close();
    }
  });

  for (const method of ['merge', 'squash', 'rebase'] as const) {
    test(`the owner merges with ${method}: the task completes verified`, async () => {
      const b = await box({ config: { merger: 'owner', method } });
      try {
        const key = await b.create('feature/add');
        await b.work(key, good());
        await b.waitState(key, 'VERIFIED');
        assert.equal(b.pulls()[0]?.merged, false, 'the rule names the owner, so Nova does not merge');
        await b.ownerMerge(1, method);
        // Outside work is not asserted here: a merge that lands between the pull read and the
        // branch walk of one cycle is reported as a push (see F7).
        await landedVerified(b, key);
      } finally {
        await b.close();
      }
    });
  }

  test('a failing check sends the task back, nothing merges, and the fixed resubmit completes', async () => {
    const b = await box({ config: { merger: 'nova', method: 'merge' } });
    try {
      const key = await b.create('feature/add');
      await b.work(key, bad());
      await b.waitState(key, 'CHANGES_REQUESTED');
      await sleep(2000);
      assert.equal(b.pulls()[0]?.merged, false);
      const status = await b.tool('nova_status', { task: key });
      assert.equal(status['failures'], 1);
      assert.match(JSON.stringify(status['last_failure']), /unit failed/);
      await b.work(key, { 'src/add.js': 'export const add = (a, b) => a + b;\n' });
      await landedVerified(b, key);
      assert.equal(b.pulls().length, 1);
    } finally {
      await b.close();
    }
  });

  test('SIGKILL after GitHub merged and before the answer: the restart completes it, with one merge call', async () => {
    const b = await box({ config: { merger: 'nova', method: 'merge' } });
    try {
      const key = await b.create('feature/add');
      const hold = b.proxy.hold((method, path) => method === 'PUT' && path.endsWith('/merge'));
      await b.work(key, good());
      await hold.arrived;
      hold.release('forward-then-drop');
      await until(() => b.pulls()[0]?.merged === true, 'GitHub to merge');
      await b.stop('SIGKILL');
      await b.start();
      await landedVerified(b, key);
      await noOutsideWork(b);
      assert.equal(b.proxy.seen.filter((seen) => seen.method === 'PUT' && seen.path.endsWith('/merge')).length, 1);
    } finally {
      await b.close();
    }
  });
});
