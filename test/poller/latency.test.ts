import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pollWatchedBranches } from '../../src/poller/cycle.ts';
import { listOutsideWork } from '../../src/poller/outside.ts';
import { outsiderCommit, pollBox, publishedWork } from './helpers.ts';

/** The default poll interval the service runs at (FR-609). */
const POLL_MS = 60_000;

test('NFR-08.1 outside work is recorded within two poll intervals of the push', async () => {
  const box = await pollBox();
  try {
    const work = await publishedWork(box);
    // The watch has seen the branch at the head Nova pushed, so the next cycle compares from it.
    await pollWatchedBranches(box.deps());
    assert.equal(listOutsideWork(box.db).length, 0);

    const pushedAt = box.clock.now();
    const pushed = outsiderCommit(box, work.task.source, { 'src/ok.txt': 'outside\n' }, 'work by somebody else');

    // One interval later the service runs its cycle, which is the first one after the push.
    box.clock.advance(POLL_MS);
    const report = await pollWatchedBranches(box.deps());
    assert.deepEqual(report.outside.map((entry) => entry.branch), [work.task.source]);

    const rows = listOutsideWork(box.db);
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.ok(row !== undefined);
    assert.equal(row.to_sha, pushed);
    assert.equal(row.commits[0]?.author, 'Somebody Else');

    const recordedAt = Date.parse(row.created_at);
    assert.ok(recordedAt >= pushedAt, 'the recording is not stamped before the push');
    assert.ok(
      recordedAt - pushedAt <= 2 * POLL_MS,
      `recorded ${String(recordedAt - pushedAt)} ms after the push, outside the two intervals of ${String(2 * POLL_MS)} ms`,
    );
  } finally {
    await box.close();
  }
});
