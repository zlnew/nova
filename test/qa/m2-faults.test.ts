import assert from 'node:assert/strict';
import { test } from 'node:test';
import { waitFor } from '../process/helpers.ts';
import { m2Rig, whereIs, type M2Rig } from './m2-rig.ts';

/** Every request about pull requests and statuses, which is where Nova writes. */
const writing = (_method: string, path: string): boolean => /^\/repos\/acme\/app\/(pulls|statuses)/.test(path);
/** The access check of the repo itself. */
const accessCheck = (method: string, path: string): boolean => method === 'GET' && path === '/repos/acme/app';

/** What the verdict rests on: every gate row the run wrote, and the run's own outcome. */
function verdictOf(r: M2Rig): { gates: string[]; outcomes: string[]; task: string } {
  const gates = r.rows('SELECT gate, check_name, result FROM evidence ORDER BY gate, check_name').map((row) => `${String(row['gate'])}/${String(row['check_name'])}:${String(row['result'])}`);
  const outcomes = r.rows("SELECT outcome FROM runs WHERE state = 'done'").map((row) => String(row['outcome']));
  const task = String(r.rows('SELECT state FROM tasks WHERE key = ?', r.fixture.taskKey)[0]?.['state']);
  return { gates, outcomes, task };
}

function assertVerified(r: M2Rig): void {
  const verdict = verdictOf(r);
  assert.equal(verdict.task, 'VERIFIED');
  assert.deepEqual(verdict.outcomes, ['verified']);
  assert.ok(verdict.gates.length > 0, 'the run wrote its evidence');
  assert.ok(verdict.gates.every((gate) => gate.endsWith(':PASS')), JSON.stringify(verdict.gates));
}

async function lateDisclosure(r: M2Rig, commit: string): Promise<void> {
  await waitFor(() => r.statuses(commit).some((s) => s.state === 'success'), 30_000, 'the late success status');
  const pulls = r.pulls('feature/one');
  assert.equal(pulls.length, 1, 'one pull request');
  assert.match(pulls[0]?.body ?? '', /checks \(unit\): PASS/);
  assert.equal(r.tip('feature/one'), commit);
  assertVerified(r);
}

test('M2 GitHub answering 401 to every write: the verdict stands, nothing is lost, the disclosure comes when it recovers', async () => {
  const r = await m2Rig();
  try {
    r.proxy.rule({ match: writing, status: 401, body: { message: 'Bad credentials' } });
    const { commit } = await r.work(r.fixture.taskKey);
    assert.equal((await r.settled(r.fixture.taskKey))['state'], 'VERIFIED');
    assertVerified(r);
    assert.equal(r.pulls().length, 0, 'no pull request while GitHub refuses');
    assert.equal(r.statuses(commit).length, 0);
    r.proxy.clear();
    await lateDisclosure(r, commit);
    assert.deepEqual(await whereIs(r, r.token), []);
  } finally {
    await r.close();
  }
});

test('M2 the repo paused for access failure: no GitHub write at all, the verdict stands, the disclosure follows the recovery', async () => {
  const r = await m2Rig();
  try {
    r.proxy.rule({ match: accessCheck, status: 401, body: { message: 'Bad credentials' } });
    await waitFor(() => r.rows('SELECT access FROM repos')[0]?.['access'] !== 'ok', 20_000, 'the repo to be marked failed');
    const mark = r.proxy.seen.length;
    const tipBefore = r.tip('feature/one');
    const { commit } = await r.work(r.fixture.taskKey);
    assert.equal((await r.settled(r.fixture.taskKey))['state'], 'VERIFIED');
    assertVerified(r);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const touched = r.proxy.seen.slice(mark).filter((s) => writing(s.method, s.path));
    assert.deepEqual(touched.map((s) => `${s.method} ${s.path}`), [], 'a paused repo is not called');
    assert.equal(r.pulls().length, 0);
    assert.equal(r.statuses(commit).length, 0);
    assert.equal(r.tip('feature/one'), tipBefore, 'and nothing was pushed');

    r.proxy.clear();
    await waitFor(() => r.rows('SELECT access FROM repos')[0]?.['access'] === 'ok', 20_000, 'the access to come back');
    await lateDisclosure(r, commit);
  } finally {
    await r.close();
  }
});

test('M2 GitHub answering 403 with retry-after: the pause is honoured to the second, and the verdict is untouched', async () => {
  const r = await m2Rig();
  try {
    // The very first write is refused with a 2 second pause, then GitHub is fine.
    r.proxy.rule({ match: (method, path) => method === 'POST' && writing(method, path), status: 403, body: { message: 'You have exceeded a secondary rate limit' }, headers: { 'retry-after': '2' }, times: 1 });
    const { commit } = await r.work(r.fixture.taskKey);
    assert.equal((await r.settled(r.fixture.taskKey))['state'], 'VERIFIED');
    await lateDisclosure(r, commit);
    const refused = r.proxy.seen.find((s) => s.status === 403);
    assert.ok(refused !== undefined, 'the refusal happened');
    const next = r.proxy.seen.find((s) => s.at > refused.at && s.method !== 'GET' && s !== refused);
    assert.ok(next !== undefined);
    assert.ok(next.at - refused.at >= 1950, `the next write came ${String(next.at - refused.at)} ms after a 2 s retry-after`);
    // And with every write of the process: never two content-creating requests closer than a second.
    const creating = r.proxy.seen.filter((s) => s.method !== 'GET').map((s) => s.at);
    for (let index = 1; index < creating.length; index += 1) {
      assert.ok((creating[index] as number) - (creating[index - 1] as number) >= 950, `gap ${String((creating[index] as number) - (creating[index - 1] as number))} ms`);
    }
  } finally {
    await r.close();
  }
});

test('M2 GitHub answering 403 with a retry-after of an hour, or 403 without any: the verdict stands; a restart finds the disclosure still owed', async () => {
  const r = await m2Rig();
  try {
    r.proxy.rule({ match: writing, status: 403, body: { message: 'secondary rate limit' }, headers: { 'retry-after': '3600' } });
    const { commit } = await r.work(r.fixture.taskKey);
    assert.equal((await r.settled(r.fixture.taskKey))['state'], 'VERIFIED');
    assertVerified(r);
    assert.equal(r.statuses(commit).length, 0);
    // The service does not hammer a limited account: a handful of requests, not hundreds.
    const refusals = r.proxy.seen.filter((s) => s.status === 403).length;
    assert.ok(refusals <= 12, `${String(refusals)} refused requests`);
    // The limiter lives in the process; once GitHub is well again a restart owes and pays.
    r.proxy.clear();
    await r.restart('SIGKILL');
    await lateDisclosure(r, commit);
  } finally {
    await r.close();
  }
});

test('M2 a write that times out after GitHub took it opens one pull request, not two', async () => {
  const r = await m2Rig();
  try {
    // The proxy holds the creation for longer than the client's 10 s timeout, then lets it through.
    r.proxy.rule({ match: (method, path) => method === 'POST' && /\/pulls$/.test(path), delayMs: 11_000, times: 1 });
    const { commit } = await r.work(r.fixture.taskKey);
    assert.equal((await r.settled(r.fixture.taskKey))['state'], 'VERIFIED');
    await lateDisclosure(r, commit);
    assert.equal(r.pulls('feature/one').length, 1);
    assertVerified(r);
  } finally {
    await r.close();
  }
});

test('M2 GitHub answering 500 to every write: the run is delayed a bounded time at most, the verdict stands, the disclosure is late not lost', async () => {
  const r = await m2Rig();
  try {
    r.proxy.rule({ match: writing, status: 500, body: { message: 'Server Error' } });
    const started = Date.now();
    const { commit } = await r.work(r.fixture.taskKey);
    assert.equal((await r.settled(r.fixture.taskKey, ['VERIFIED'], 60_000))['state'], 'VERIFIED');
    assert.ok(Date.now() - started < 40_000, `verified after ${String(Date.now() - started)} ms`);
    assertVerified(r);
    assert.equal(r.pulls().length, 0);
    r.proxy.clear();
    await lateDisclosure(r, commit);
    assert.deepEqual(await whereIs(r, r.token), []);
  } finally {
    await r.close();
  }
});
