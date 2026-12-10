import assert from 'node:assert/strict';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { test } from 'node:test';
import { GitHubAccounts } from '../../src/github/accounts.ts';
import { createGitHubApi, type GitHubApi } from '../../src/publish/client.ts';
import { CONTENT_INTERVAL_MS, createLimiter, type LimiterClock } from '../../src/publish/limiter.ts';

const TOKEN = 'ghp_spacingTEST1';
const SHA = 'a'.repeat(40);
/** How long the first write of a pair is held back before it leaves the process. */
const SEND_DELAY_MS = 300;
/** What two writes must be apart as GitHub sees them: the interval, less a measurement's slack. */
const AT_LEAST_MS = 950;

/** A clock that moves only when the test moves it, so a second costs nothing. */
function testClock(start = 1_000_000): LimiterClock & { readonly sleeps: number[]; advance(ms: number): void } {
  let at = start;
  const sleeps: number[] = [];
  return {
    now: () => at,
    sleep: (ms: number) => {
      sleeps.push(ms);
      at += Math.max(0, ms);
      return Promise.resolve();
    },
    sleeps,
    advance: (ms: number) => {
      at += ms;
    },
  };
}

/** A loopback GitHub that records the instant each request reached it. */
interface Loopback {
  readonly url: string;
  /** When each content-creating request arrived. */
  readonly writes: number[];
  /** When each read arrived. */
  readonly reads: number[];
  close(): Promise<void>;
}

function answer(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) });
  response.end(text);
}

async function loopbackGitHub(): Promise<Loopback> {
  const writes: number[] = [];
  const reads: number[] = [];
  const server: Server = createServer((request, response) => {
    const at = Date.now();
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      if (request.method === 'GET') {
        reads.push(at);
        answer(response, 200, []);
        return;
      }
      writes.push(at);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      answer(response, 201, { id: writes.length, ...body });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object', 'the loopback took a port');
  return {
    url: `http://127.0.0.1:${String(address.port)}`,
    writes,
    reads,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** An api against the loopback, on the real clock and a budget of its own. */
function apiFor(url: string): GitHubApi {
  const env: NodeJS.ProcessEnv = { NOVA_TEST: '1', NOVA_GITHUB_API: url };
  const accounts = new GitHubAccounts({
    env,
    run: () => Promise.resolve({ command: 'gh', args: [], code: 0, stdout: `${TOKEN}\n`, stderr: '', failure: null }),
  });
  return createGitHubApi({ env, accounts, account: 'octocat', repo: { owner: 'acme', name: 'app' } });
}

const status = (description: string): { state: 'pending'; context: string; description: string } => ({
  state: 'pending',
  context: 'nova/verify',
  description,
});

test('NFR-09.2 the interval is counted from the end of the previous write, not from its start', async () => {
  const clock = testClock();
  const limiter = createLimiter(clock);

  // The first write takes its slot at once, and takes a while to leave the process.
  assert.equal(await limiter.beforeCreate(), true);
  clock.advance(SEND_DELAY_MS);
  limiter.noteCreated();

  // The next one waits the whole interval after the one before it landed, so the gap GitHub
  // sees cannot be shorter than the interval because the first write was slow to be sent.
  await limiter.beforeCreate();
  assert.deepEqual(clock.sleeps, [CONTENT_INTERVAL_MS]);
});

test('NFR-09.2 a write that is slow to leave the process leaves a second between the writes GitHub sees', async () => {
  const fake = await loopbackGitHub();
  const real = globalThis.fetch;
  let held = 0;
  // The first content-creating request is held back where a busy process or a cold connection
  // holds one: after it was granted its turn, before it reaches GitHub.
  globalThis.fetch = async (input, init) => {
    if (init?.method !== 'GET' && held === 0) {
      held += 1;
      await new Promise((resolve) => setTimeout(resolve, SEND_DELAY_MS));
    }
    return real(input, init);
  };
  try {
    const api = apiFor(fake.url);
    const first = await api.postStatus(SHA, status('L1 queued #1:0123456789ab'));
    assert.equal(first.ok, true, JSON.stringify(first));
    const second = await api.postStatus(SHA, status('L1 verifying #2:0123456789ab'));
    assert.equal(second.ok, true, JSON.stringify(second));

    assert.equal(held, 1, 'the first write was the one held back');
    const [landedFirst, landedSecond] = fake.writes;
    assert.ok(landedFirst !== undefined && landedSecond !== undefined, 'both writes reached GitHub');
    const gap = landedSecond - landedFirst;
    assert.ok(gap >= AT_LEAST_MS, `writes ${String(gap)} ms apart`);
  } finally {
    globalThis.fetch = real;
    await fake.close();
  }
});

test('NFR-09.2 a read is not held back by the interval a write owes', async () => {
  const fake = await loopbackGitHub();
  try {
    const api = apiFor(fake.url);
    const posted = await api.postStatus(SHA, status('L1 queued #1:0123456789ab'));
    assert.equal(posted.ok, true, JSON.stringify(posted));
    const read = await api.listStatuses(SHA);
    assert.equal(read.ok, true, JSON.stringify(read));

    const [wrote] = fake.writes;
    const [read_] = fake.reads;
    assert.ok(wrote !== undefined && read_ !== undefined, 'the write and the read reached GitHub');
    // A read spends none of the write budget, so it is not made to wait out a write's second.
    const gap = read_ - wrote;
    assert.ok(gap < AT_LEAST_MS, `the read came ${String(gap)} ms after the write`);
  } finally {
    await fake.close();
  }
});

/** A clock whose sleepers wake only when the test moves time past them, so writes can wait together. */
function sharedClock(start = 1_000_000): LimiterClock & { moveTo(ms: number): Promise<void> } {
  let at = start;
  let sleepers: { until: number; wake: () => void }[] = [];
  const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  return {
    now: () => at,
    sleep: (ms: number) => new Promise<void>((wake) => sleepers.push({ until: at + ms, wake })),
    moveTo: async (ms: number) => {
      at = start + ms;
      const due = sleepers.filter((sleeper) => sleeper.until <= at);
      sleepers = sleepers.filter((sleeper) => sleeper.until > at);
      for (const sleeper of due) sleeper.wake();
      await settle();
    },
  };
}

test('NFR-09.2 writes of two repositories that wait together are still a second apart, from the end of the one before', async () => {
  const clock = sharedClock();
  const limiter = createLimiter(clock);
  const granted: string[] = [];
  const wait = (name: string): void => void limiter.beforeCreate().then(() => granted.push(name));

  await limiter.beforeCreate();
  wait('second');
  wait('third');

  await clock.moveTo(600);
  limiter.noteCreated(); // the first write ends only now, so the next is due at 1600
  await clock.moveTo(1000);
  assert.deepEqual(granted, [], 'a write already waiting counts from the end of the first');
  await clock.moveTo(1600);
  assert.deepEqual(granted, ['second'], 'one write takes the turn, not every waiter');
  await clock.moveTo(2600);
  assert.deepEqual(granted, ['second', 'third']);
});
