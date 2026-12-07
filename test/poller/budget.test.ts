import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pollWatchedBranches } from '../../src/poller/cycle.ts';
import { readOpenPullRequests } from '../../src/poller/reads.ts';
import { addRepos, countedRequests, pollBox, publishedWork } from './helpers.ts';

/** The default poll interval the service runs at (FR-609), and the allowance for one hour. */
const POLL_MS = 60_000;
const HOURLY_BUDGET = 1_200;

test('NFR-09.3 polling a pull request and its head statuses uses conditional requests', async () => {
  const box = await pollBox();
  try {
    await publishedWork(box);

    const first = await readOpenPullRequests(box.deps());
    assert.equal(first.reads.length, 1);
    assert.deepEqual([first.reads[0]?.pull, first.reads[0]?.statuses], ['read', 'read']);

    const etags = box.db.prepare('SELECT pr_etag, status_etag FROM managed_prs').all() as Array<Record<string, unknown>>;
    assert.equal(etags.length, 1);
    assert.equal(typeof etags[0]?.['pr_etag'], 'string', 'the pull request ETag is kept');
    assert.equal(typeof etags[0]?.['status_etag'], 'string', 'the statuses ETag is kept');

    const before = await countedRequests(box);
    const second = await readOpenPullRequests(box.deps());
    const after = await countedRequests(box);
    assert.deepEqual([second.reads[0]?.pull, second.reads[0]?.statuses], ['not-modified', 'not-modified']);
    assert.equal(after - before - 1, 0, 'both conditional reads answered 304 and cost nothing');
  } finally {
    await box.close();
  }
});

test('NFR-09.1 ten repositories and twenty open pull requests stay inside the hourly allowance', async () => {
  const box = await pollBox();
  try {
    // Two open pull requests on the sandbox's own repository, and eighteen more across nine
    // others: twenty open managed pull requests, as the criterion counts them.
    await publishedWork(box);
    await publishedWork(box);
    addRepos(box, 9, 2);

    const open = box.db
      .prepare("SELECT COUNT(*) AS n FROM managed_prs WHERE state NOT IN ('closed', 'merged')")
      .get() as Record<string, unknown> | undefined;
    assert.equal(Number(open?.['n']), 20);
    const repos = box.db.prepare('SELECT COUNT(*) AS n FROM repos').get() as Record<string, unknown> | undefined;
    assert.equal(Number(repos?.['n']), 10);

    // Branch tips come from git: a whole cycle of the branch half spends nothing on GitHub.
    const beforeBranches = await countedRequests(box);
    await pollWatchedBranches(box.deps());
    const afterBranches = await countedRequests(box);
    assert.equal(afterBranches - beforeBranches - 1, 0, 'the tips came from git ls-remote, not from the API');

    const start = await countedRequests(box);
    const firstCycle = await readOpenPullRequests(box.deps());
    const afterFirst = await countedRequests(box);
    const secondCycle = await readOpenPullRequests(box.deps());
    const afterSecond = await countedRequests(box);

    assert.equal(firstCycle.reads.length, 20, 'every open pull request is read each cycle');
    assert.ok(
      [...firstCycle.reads, ...secondCycle.reads].every((read) => read.pull !== 'failed' && read.statuses !== 'failed'),
      JSON.stringify([...firstCycle.reads, ...secondCycle.reads].filter((read) => read.pull === 'failed' || read.statuses === 'failed')),
    );

    // One request for the pull request and one for its head's statuses, for each of the twenty.
    const firstCost = afterFirst - start - 1;
    assert.equal(firstCost, 40, 'the first cycle reads them all, and costs one request each');

    // The cycle after it changed nothing: every one of the forty reads was answered 304, which
    // GitHub does not count against the primary limit (C2).
    const steadyCost = afterSecond - afterFirst - 1;
    assert.equal(steadyCost, 0, 'a cycle in which nothing changed costs nothing');

    // An hour is one cycle a minute: the first one, then fifty-nine that cost nothing. A change
    // during the hour costs the same as the first cycle's change, which leaves ample room.
    const perHour = firstCost + (60_000 / POLL_MS - 1) * steadyCost;
    assert.ok(perHour <= HOURLY_BUDGET, `${String(perHour)} requests an hour is over the allowance`);
    assert.ok(firstCost * 2 <= HOURLY_BUDGET, 'even two full cycles inside the hour stay inside it');
  } finally {
    await box.close();
  }
});
