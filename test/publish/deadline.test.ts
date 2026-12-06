import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { LimiterClock } from '../../src/publish/limiter.ts';
import { closeCancelledPullRequests, PUBLISH_DEADLINE_MS, publishSubmission, resumePublishing } from '../../src/publish/publish.ts';
import { TASK_CANCEL_KIND } from '../../src/tasks/names.ts';
import { waitFor } from '../process/helpers.ts';
import { publishBox } from './helpers.ts';

/** A clock whose waits only end when somebody aborts them: what a minute-long pause looks like. */
function stalledClock(start: number): LimiterClock & { readonly waits: number[] } {
  const waits: number[] = [];
  return {
    now: () => start,
    waits,
    sleep: (ms: number, signal?: AbortSignal) => {
      waits.push(ms);
      return new Promise<void>((resolve) => {
        if (signal?.aborted === true) {
          resolve();
          return;
        }
        signal?.addEventListener('abort', () => resolve(), { once: true });
      });
    },
  };
}

test('NFR-09.2 a step that would wait past its deadline gives up at it, and the pause it owes stays owed', async () => {
  const box = await publishBox();
  try {
    const work = await box.work();
    // A secondary-limit refusal that names no wait: the limiter's own minute, which is longer
    // than the whole step may take.
    box.fake.fail({ match: '/pulls', status: 403, times: 1 });

    const startedAt = box.clock.now();
    const published = await publishSubmission({ ...box.deps(), deadlineMs: PUBLISH_DEADLINE_MS }, work.claimed);
    assert.equal(published.kind, 'failed', JSON.stringify(published));
    assert.match(published.kind === 'failed' ? published.cause : '', /outlast/);
    assert.deepEqual(box.clock.sleeps, [], 'the step gave up instead of spending the minute');
    assert.equal(box.clock.now(), startedAt, 'no time passed');

    // The pause is still owed: the disclosure is late, not lost, and the next write waits it out.
    const before = box.clock.sleeps.length;
    assert.equal(await box.limiter.beforeCreate(), true);
    assert.deepEqual(box.clock.sleeps.slice(before), [60_000], 'the limiter still holds the minute the refusal asked for');

    // The run's own push did land, so the cycle after it finds nothing left to push.
    assert.equal(
      box.git(['--git-dir', `${box.box.remotes}/app.git`, 'rev-parse', 'refs/heads/feature/one'], { cwd: box.box.remotes }),
      work.commit,
    );
  } finally {
    await box.close();
  }
});

test('NFR-09.2 a wait cut short by the run or the service stopping ends at once', async () => {
  const box = await publishBox();
  try {
    const work = await box.work();
    box.fake.fail({ match: '/pulls', status: 403, times: 1 });

    const clock = stalledClock(box.clock.now());
    const controller = new AbortController();
    const step = publishSubmission({ ...box.deps(), clock, signal: controller.signal }, work.claimed);
    await waitFor(() => clock.waits.length > 0, 10_000, 'the call to wait out the refusal');

    // The wait would never end on its own, so the promise settling at all is the proof.
    controller.abort();
    const published = await step;
    assert.equal(published.kind, 'failed', JSON.stringify(published));
    assert.match(published.kind === 'failed' ? published.cause : '', /stopped/);
  } finally {
    await box.close();
  }
});

test('NFR-09.2 the cycle that retries a disclosure does not hold the repo for a minute of limit either', async () => {
  const box = await publishBox();
  try {
    await box.work();
    // The cycle finds a pull request that was never opened; GitHub answers its create with a
    // secondary limit that names no wait. A cycle that slept the minute out would hold the
    // repo's request chain, and a run of another pull request would queue behind it.
    box.fake.fail({ match: '/pulls', status: 403, times: 1 });

    const outcomes = await resumePublishing(box.deps());
    assert.equal(outcomes.length, 1);
    assert.equal(outcomes[0]?.kind, 'failed', JSON.stringify(outcomes));
    assert.match(outcomes[0]?.kind === 'failed' ? outcomes[0].cause : '', /outlast/);
    assert.deepEqual(box.clock.sleeps, [], 'the cycle gave up instead of waiting');
  } finally {
    await box.close();
  }
});

test('NFR-09.2 the cycle that closes a cancelled pull request gives up on a limit instead of waiting it out', async () => {
  const box = await publishBox();
  try {
    const work = await box.work();
    assert.equal((await publishSubmission(box.deps(), work.claimed)).kind, 'published');
    box.box.decide(TASK_CANCEL_KIND, work.task.key);
    box.fake.fail({ match: '/pulls', status: 403, times: 1 });

    const closed = await closeCancelledPullRequests(box.deps());
    assert.deepEqual(
      closed.map((entry) => entry.kind),
      ['failed'],
    );
    assert.ok(
      box.clock.sleeps.every((ms) => ms < 60_000),
      `the cycle gave up instead of sitting out the minute: ${JSON.stringify(box.clock.sleeps)}`,
    );

    // Nothing was lost: a cycle after the pause has run out closes it.
    box.clock.advance(61_000);
    assert.deepEqual(
      (await closeCancelledPullRequests(box.deps())).map((entry) => entry.kind),
      ['closed'],
    );
  } finally {
    await box.close();
  }
});
