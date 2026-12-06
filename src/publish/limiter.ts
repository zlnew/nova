/**
 * The budget every GitHub call pays: one content-creating request a second, and a pause when
 * GitHub says the account went over a limit.
 *
 * The limiter is one per process and it remembers only what GitHub told it. A `retry-after`
 * header is a number of seconds and is obeyed exactly; a secondary-limit refusal without one
 * waits a minute and doubles on each further refusal, up to five minutes, because a shorter
 * guess is how a secondary limit becomes a longer one. A request that lands puts the ladder back
 * at its first rung.
 *
 * The clock is an argument, so a test proves the whole schedule without waiting for it.
 */

/** The least time between two content-creating requests. */
export const CONTENT_INTERVAL_MS = 1_000;

/** The first wait after a secondary-limit refusal that named no `retry-after`. */
export const MIN_PAUSE_MS = 60_000;

/** The longest wait the limiter ever asks for. */
export const MAX_PAUSE_MS = 300_000;

/** A clock the limiter reads and sleeps on. A test supplies one it controls. */
export interface LimiterClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

/** The real clock, for a service that spends its own time. */
export const systemClock: LimiterClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms))),
};

export interface GitHubLimiter {
  /** Waits until a content-creating request may start, and takes its slot. */
  beforeCreate(): Promise<void>;
  /**
   * Records one answer and answers how long a retry after it has to wait.
   *
   * A `retry-after` header wins whenever it names a number of seconds. Without one, a 403 or 429
   * is read as a secondary limit and the wait doubles from the minute.
   */
  noteResponse(status: number, retryAfter: string | null): number;
}

/** The whole seconds a `retry-after` header names, or null when it does not name any. */
function secondsOf(retryAfter: string | null): number | null {
  if (retryAfter === null) return null;
  const text = retryAfter.trim();
  if (text === '' || !/^\d+$/.test(text)) return null;
  const seconds = Number(text);
  return Number.isSafeInteger(seconds) ? seconds : null;
}

export function createLimiter(clock: LimiterClock = systemClock): GitHubLimiter {
  let nextCreateAt = 0;
  let pausedUntil = 0;
  let refusals = 0;

  return {
    beforeCreate: async () => {
      const wait = Math.max(nextCreateAt - clock.now(), pausedUntil - clock.now());
      if (wait > 0) await clock.sleep(wait);
      nextCreateAt = clock.now() + CONTENT_INTERVAL_MS;
    },
    noteResponse: (status, retryAfter) => {
      if (status >= 200 && status < 300) {
        refusals = 0;
        return 0;
      }
      if (status !== 403 && status !== 429) return 0;

      const seconds = secondsOf(retryAfter);
      let wait: number;
      if (seconds !== null) {
        // A header is GitHub's own answer, so it replaces the ladder rather than adding to it.
        refusals = 0;
        wait = seconds * 1_000;
      } else {
        refusals += 1;
        wait = Math.min(MIN_PAUSE_MS * 2 ** (refusals - 1), MAX_PAUSE_MS);
      }
      pausedUntil = Math.max(pausedUntil, clock.now() + wait);
      return wait;
    },
  };
}
