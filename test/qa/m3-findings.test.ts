/**
 * What milestone 3 QA found broken, each case stated as what must happen.
 */
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { box, good, sleep, type Box, type BoxOptions } from './m3-rig.ts';

async function using(options: BoxOptions, body: (b: Box) => Promise<void>): Promise<void> {
  const b = await box(options);
  try {
    await body(b);
  } finally {
    await b.close();
  }
}

const openPulls = (b: Box): number[] => b.pulls().filter((pull) => pull.state === 'open').map((pull) => pull.number);
const runsFinished = (b: Box): number => b.log().filter((line) => line['event'] === 'run.finished').length;
const reverified = (b: Box): number => b.log().filter((line) => line['event'] === 'pr.reverify').length;
const pullRead = (method: string, path: string): boolean => method === 'GET' && /\/pulls\/1$/.test(path);
const rateLimited = {
  match: pullRead,
  times: 1,
  status: 403,
  headers: { 'retry-after': '25', 'x-ratelimit-remaining': '0' },
  body: { message: 'You have exceeded a secondary rate limit.' },
};

/** Commits the work on a branch cut now, moves the target, then submits: the target is ahead. */
async function submitBehindTarget(b: Box, key: string): Promise<string> {
  const claim = await b.tool('nova_claim', { task: key, agent: 'claude' });
  b.git('checkout', '--quiet', '-B', 'feature/add', 'origin/main');
  for (const [path, text] of Object.entries(good())) writeFileSync(join(b.clone, path), text);
  b.git('add', 'src', 'test');
  b.git('commit', '--quiet', '-m', 'feat: add');
  const commit = b.git('rev-parse', 'HEAD');
  b.push('main', { 'README.md': 'another change\n' });
  await b.tool('nova_submit', { task: key, lease_id: claim['lease_id'], commit });
  return commit;
}

test('F1 a squash landing leaves no second pull request', () =>
  using({ config: { merger: 'nova', method: 'squash' } }, async (b) => {
    const key = await b.create('feature/add');
    await b.work(key, good());
    await b.waitState(key, 'COMPLETED');
    await sleep(5000);
    assert.deepEqual(openPulls(b), [], 'an open pull request is left for merged work');
    assert.match(await b.show(key), /pull\/1$/m);
  }));

test('F2 a merged task completes after pull reads failed for a while', () =>
  using({ config: { merger: 'owner', method: 'squash' } }, async (b) => {
    const key = await b.create('feature/add');
    await b.work(key, good());
    await b.waitState(key, 'VERIFIED');
    await sleep(1500);
    b.proxy.rule({ match: pullRead, status: 502, body: { message: 'Server Error' } });
    await b.ownerMerge(1, 'squash');
    await sleep(5000);
    assert.equal(runsFinished(b), 1, 'nothing is verified again while the pull request cannot be read');
    assert.equal(reverified(b), 0, 'and nothing is queued to be');
    b.proxy.clear();
    await b.waitState(key, 'COMPLETED', 30_000);
  }));

test('F3 a weakened test merged by hand is never recorded as landed verified', () =>
  using({ config: { merger: 'owner', method: 'merge' } }, async (b) => {
    const key = await b.create('feature/add');
    await b.work(key, { ...good(), 'test/zero.test.js': "import { test } from 'node:test';\ntest('zero', () => {});\n" });
    await b.waitState(key, 'NEEDS_APPROVAL');
    await sleep(1500);
    b.proxy.rule({ match: pullRead, status: 502, body: { message: 'Server Error' } });
    await b.ownerMerge(1, 'merge');
    await sleep(5000);
    assert.equal(runsFinished(b), 1, 'nothing is verified again while the pull request cannot be read');
    assert.equal(reverified(b), 0, 'and nothing is queued to be');
    b.proxy.clear();
    await b.waitState(key, 'COMPLETED', 60_000);
    assert.match(await b.show(key), /^landing: unverified$/m);
  }));

test('F4 under L1, a task whose target moved ahead is still merged by Nova', () =>
  using({ config: { merger: 'nova', method: 'squash' } }, async (b) => {
    b.repo.protect('main', { required_contexts: ['nova/verify'], strict: true, enforce_admins: true });
    const key = await b.create('feature/add');
    await submitBehindTarget(b, key);
    await b.waitState(key, 'COMPLETED', 30_000).catch((error: unknown) => {
      assert.fail(`${String(error)}\n${b.logText('pr.settle_failed', 'merge.refused')}`);
    });
  }));

test('F5 an accepted owner review is merged by Nova when the rule names it', () =>
  using({ config: { merger: 'nova', ownerReview: true, method: 'merge' } }, async (b) => {
    const key = await b.create('feature/add');
    await b.work(key, good());
    await b.waitState(key, 'REVIEW');
    assert.equal((await b.owner(['task', 'review', key, '--accept'])).code, 0);
    await b.waitState(key, 'COMPLETED', 20_000);
  }));

test('F6 an accepted owner review merged by hand lands verified', () =>
  using({ config: { merger: 'owner', ownerReview: true, method: 'merge' } }, async (b) => {
    const key = await b.create('feature/add');
    await b.work(key, good());
    await b.waitState(key, 'REVIEW');
    assert.equal((await b.owner(['task', 'review', key, '--accept'])).code, 0);
    await sleep(1500);
    await b.ownerMerge(1, 'merge');
    await b.waitState(key, 'COMPLETED');
    assert.match(await b.show(key), /^landing: verified$/m);
  }));

test("F7 Nova's own merge is not outside work when one pull read is rate limited", () =>
  using({ config: { merger: 'nova', method: 'merge' } }, async (b) => {
    const key = await b.create('feature/add');
    const hold = b.proxy.hold((method, path) => method === 'PUT' && path.endsWith('/merge'));
    await b.work(key, good());
    await hold.arrived;
    b.proxy.rule({ ...rateLimited });
    hold.release('forward');
    await b.waitState(key, 'COMPLETED', 60_000);
    await b.explainOutsideWork();
    assert.match(await b.ok(['outside', 'list']), /no outside work/);
  }));

test('F8 a direct push to the target is reported even when a landing sits on top of it', () =>
  using({ config: { merger: 'owner', method: 'squash' } }, async (b) => {
    const key = await b.create('feature/add');
    await b.work(key, good());
    await b.waitState(key, 'VERIFIED');
    await sleep(1500);
    await b.stop();
    b.push('main', { 'src/extra.js': 'export const x = 1;\n' });
    await b.ownerMerge(1, 'squash');
    await b.start();
    await b.waitState(key, 'COMPLETED');
    await sleep(2000);
    assert.match(await b.ok(['outside', 'list']), /main\s+push/, 'the pushed commit is not listed');
  }));

test('F9 a verified pull request does not end pending after it is merged', () =>
  using({ config: { merger: 'nova', method: 'merge' } }, async (b) => {
    const key = await b.create('feature/add');
    const commit = await b.work(key, good());
    await b.waitState(key, 'COMPLETED');
    await sleep(3000);
    assert.match(b.statuses(commit).at(-1) ?? '', /^success: /);
  }));
