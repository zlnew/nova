import assert from 'node:assert/strict';
import { chmodSync } from 'node:fs';
import { test } from 'node:test';
import { VERSION } from '../../src/cli/version.ts';
import { reverifyStalePullRequests } from '../../src/publish/reverify.ts';
import { startService } from '../../src/service/server.ts';
import { waitFor } from '../process/helpers.ts';
import { disclosed, newestStatus, passingRun, targetCommit, verifyingBox, verifyStatuses } from './helpers.ts';

/** How often the service under test looks at the world. */
const POLL_MS = 150;

test('NFR-08.2 the poll cycle after a target moves is enough to set the status of an affected pull request pending', async () => {
  const box = await verifyingBox();
  try {
    const work = await passingRun(box);
    await disclosed(box, work);
    assert.equal(newestStatus(box, work.commit)?.state, 'success');

    // Two intervals are allowed; one cycle is what it takes.
    targetCommit(box);
    const entries = await reverifyStalePullRequests(box.deps());
    assert.equal(entries.find((item) => item.key === work.task.key)?.requeued, true);
    const pending = newestStatus(box, work.commit);
    assert.ok(pending !== undefined);
    assert.equal(pending.state, 'pending');
    assert.match(pending.description, /re-verifying: the target moved/);
  } finally {
    await box.close();
  }
});

test('the service\'s own cycle sets a stale pull request pending, with nothing asked of it', async () => {
  const box = await verifyingBox();
  let close: (() => Promise<void>) | undefined;
  try {
    const work = await passingRun(box);
    await disclosed(box, work);

    // The service reads the rows the run wrote, from a file copy of the same store, so its cycle
    // works the pull request this test settled.
    box.db.exec(`VACUUM INTO '${box.layout.database.replaceAll("'", "''")}'`);
    // The state directory the service refuses to run in unless only its owner may read it.
    chmodSync(box.layout.home, 0o700);
    const service = await startService({
      version: VERSION,
      layout: box.layout,
      env: box.env,
      pollIntervalMs: POLL_MS,
    });
    close = () => service.close();

    // The target moves; only the service's own poll cycle can notice.
    targetCommit(box);
    await waitFor(() => verifyStatuses(box, work.commit).length > 0 && newestStatus(box, work.commit)?.state === 'pending', 20_000, 'the service to set the status pending');
    assert.match(newestStatus(box, work.commit)?.description ?? '', /re-verifying: the target moved/);
  } finally {
    if (close !== undefined) await close();
    await box.close();
  }
});
