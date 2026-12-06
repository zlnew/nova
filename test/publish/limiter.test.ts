import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_PAUSE_MS, MIN_PAUSE_MS, createLimiter, type LimiterClock } from '../../src/publish/limiter.ts';

/** A clock a test moves itself: a sleep advances it and is recorded, rather than waiting. */
function fakeClock(start = 1_000_000): LimiterClock & { readonly sleeps: number[]; advance(ms: number): void } {
  let at = start;
  const sleeps: number[] = [];
  return {
    now: () => at,
    sleep: (ms: number) => {
      sleeps.push(ms);
      at += ms;
      return Promise.resolve();
    },
    sleeps,
    advance: (ms: number) => {
      at += ms;
    },
  };
}

test('NFR-09.2 two content-creating requests are a second apart', async () => {
  const clock = fakeClock();
  const limiter = createLimiter(clock);

  await limiter.beforeCreate();
  assert.deepEqual(clock.sleeps, []);
  await limiter.beforeCreate();
  assert.deepEqual(clock.sleeps, [1000]);

  // The first request is a second old: the next one waits the rest of the interval only.
  clock.advance(400);
  await limiter.beforeCreate();
  assert.deepEqual(clock.sleeps, [1000, 600]);
});

test('NFR-09.2 a retry-after header decides how long a refused request waits', async () => {
  const clock = fakeClock();
  const limiter = createLimiter(clock);

  const wait = limiter.noteResponse(429, '7');
  assert.equal(wait, 7000);

  await limiter.beforeCreate();
  assert.deepEqual(clock.sleeps, [7000]);
});

test('NFR-09.2 without that header a secondary limit waits a minute and doubles from there', async () => {
  const clock = fakeClock();
  const limiter = createLimiter(clock);

  assert.equal(limiter.noteResponse(403, null), MIN_PAUSE_MS);
  assert.equal(limiter.noteResponse(403, null), MIN_PAUSE_MS * 2);
  assert.equal(limiter.noteResponse(403, null), MIN_PAUSE_MS * 4);
  for (let count = 0; count < 10; count += 1) limiter.noteResponse(403, null);
  assert.equal(limiter.noteResponse(403, null), MAX_PAUSE_MS, 'the backoff is capped');

  // A request that lands puts the ladder back at its first rung.
  limiter.noteResponse(201, null);
  assert.equal(limiter.noteResponse(403, null), MIN_PAUSE_MS);
});

test('NFR-09.2 a header that is not a number of seconds falls back to the minute', () => {
  const clock = fakeClock();
  const limiter = createLimiter(clock);
  assert.equal(limiter.noteResponse(429, 'later'), MIN_PAUSE_MS);
  assert.equal(limiter.noteResponse(429, ''), MIN_PAUSE_MS * 2);
});
