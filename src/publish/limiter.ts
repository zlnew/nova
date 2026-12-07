/**
 * The budget every GitHub call pays: one content-creating request a second, and a pause when
 * GitHub says the account went over a limit.
 *
 * The second is counted to the moment a write is over, not to the moment it was given its turn:
 * a write that is slow to leave the process would otherwise eat into the gap GitHub sees between
 * two writes, and GitHub is the one counting. A read still pays nothing and waits for nothing.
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

/**
 * A clock the limiter reads and sleeps on. A test supplies one it controls.
 *
 * A sleep ends early when the signal it is given ends, because a wait this build asked for is
 * never longer than the service that is waiting: a shutdown or a finished run must not sit out a
 * minute that nothing is left to spend.
 */
export interface LimiterClock {
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

/** The real clock, for a service that spends its own time. */
export const systemClock: LimiterClock = {
  now: () => Date.now(),
  sleep: (ms, signal) => {
    const wait = Math.max(0, ms);
    if (signal === undefined) return new Promise((resolve) => setTimeout(resolve, wait));
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, wait);
      signal.addEventListener('abort', done, { once: true });
    });
  },
};

export interface GitHubLimiter {
  /**
   * Waits until a content-creating request may start, and takes its slot.
   *
   * The answer is false when the wait was not spent — the signal ended, or the wait would outlast
   * the deadline the step has — and then no slot is taken and no request may be made: a request
   * made without its slot is the one that makes a secondary limit longer.
   */
  beforeCreate(signal?: AbortSignal, deadlineAt?: number): Promise<boolean>;
  /**
   * Records that the content-creating request which took a slot is over, whatever it answered.
   *
   * The next write counts its second from here, so a slot granted early and spent late shortens
   * nothing of what GitHub measures. A call that is not a write never reports this, and so never
   * moves the budget.
   */
  noteCreated(): void;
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

/** Whether the wait is over: a signal that ended ends the waiting with it. */
function aborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

export function createLimiter(clock: LimiterClock = systemClock): GitHubLimiter {
  let nextCreateAt = 0;
  let pausedUntil = 0;
  let refusals = 0;

  return {
    beforeCreate: async (signal, deadlineAt) => {
      // Looked at again after every sleep: while this write waited, the one before it may have
      // ended later than expected, a refusal may have paused everything, or another waiter may
      // have taken the turn. Each of those moves the turn past the instant waited for, and only
      // then is there more to wait. Taking the turn and leaving the loop happen together.
      let waitedFor = Number.NEGATIVE_INFINITY;
      for (;;) {
        if (aborted(signal)) return false;
        const due = Math.max(nextCreateAt, pausedUntil);
        const wait = due - clock.now();
        if (deadlineAt !== undefined && clock.now() + wait > deadlineAt) return false;
        if (wait <= 0 || due <= waitedFor) break;
        waitedFor = due;
        await clock.sleep(wait, signal);
      }
      nextCreateAt = clock.now() + CONTENT_INTERVAL_MS;
      return true;
    },
    noteCreated: () => {
      // Never earlier than the slot already promised: a write that ended at once still owes the
      // interval it took its turn for.
      nextCreateAt = Math.max(nextCreateAt, clock.now() + CONTENT_INTERVAL_MS);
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
