import assert from 'node:assert/strict';
import { test } from 'node:test';
import { publishSubmission } from '../../src/publish/publish.ts';
import { publishBox } from './helpers.ts';

test('NFR-09.2 two content-creating requests are at least a second apart', async () => {
  const box = await publishBox();
  try {
    const work = await box.work();
    const requestsBefore = box.fake.requests.length;
    // Opening the pull request and posting the status are two content-creating calls in a row.
    assert.equal((await publishSubmission(box.deps(), work.claimed)).kind, 'published');
    assert.ok(box.fake.requests.length > requestsBefore);
    assert.ok(box.clock.sleeps.includes(1_000), `the two writes were a second apart: ${JSON.stringify(box.clock.sleeps)}`);
  } finally {
    await box.close();
  }
});

test('NFR-09.2 a retry-after is obeyed before the same request is made again', async () => {
  const box = await publishBox();
  try {
    const work = await box.work();
    box.fake.fail({ match: '/statuses/', status: 429, headers: { 'retry-after': '7' }, times: 1 });

    const published = await publishSubmission(box.deps(), work.claimed);
    assert.equal(published.kind, 'published', JSON.stringify(published));
    assert.ok(box.clock.sleeps.includes(7_000), `the header decided the wait: ${JSON.stringify(box.clock.sleeps)}`);

    const statuses = box.repo.statuses.get(work.commit) ?? [];
    assert.equal(statuses.length, 1, 'the status landed on the second attempt');
    assert.equal(statuses[0]?.state, 'pending');
    // One row for the one status: the refused attempt and the one that landed are the same row.
    const rows = box.db.prepare('SELECT outcome FROM statuses ORDER BY rowid').all() as Array<Record<string, unknown>>;
    assert.deepEqual(
      rows.map((row) => row['outcome']),
      ['posted'],
    );
  } finally {
    await box.close();
  }
});

test('NFR-09.2 a secondary limit without the header waits a minute, and a server error is retried', async () => {
  const box = await publishBox();
  try {
    const work = await box.work();
    // One 500 from GitHub's side, and one secondary-limit refusal with no header at all.
    box.fake.fail({ match: '/pulls', status: 500, times: 1 });
    box.fake.fail({ match: '/statuses/', status: 403, times: 1 });

    const published = await publishSubmission(box.deps(), work.claimed);
    assert.equal(published.kind, 'published', JSON.stringify(published));
    assert.ok(box.clock.sleeps.includes(2_000), `a 500 waited before the retry: ${JSON.stringify(box.clock.sleeps)}`);
    assert.ok(box.clock.sleeps.includes(60_000), `a secondary limit without a header waited a minute: ${JSON.stringify(box.clock.sleeps)}`);

    assert.equal(box.repo.pulls.length, 1, 'the pull request was opened once, on the second attempt');
    assert.equal((box.repo.statuses.get(work.commit) ?? []).length, 1);
  } finally {
    await box.close();
  }
});
