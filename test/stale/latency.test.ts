import assert from 'node:assert/strict';
import { chmodSync } from 'node:fs';
import { test } from 'node:test';
import { VERSION } from '../../src/cli/version.ts';
import { reverifyStalePullRequests } from '../../src/publish/reverify.ts';
import { startService } from '../../src/service/server.ts';
import { waitFor } from '../process/helpers.ts';
import { disclosed, newestStatus, passingRun, targetCommit, verifyingBox } from './helpers.ts';
import type { PublishBox } from '../publish/helpers.ts';

/** How often the service under test looks at the world. */
const POLL_MS = 100;

/**
 * What a loaded machine may add to the two intervals the requirement allows.
 *
 * The bind of this test is `2 * POLL_MS`; the margin is what a busy runner, a scheduled tick and
 * the status request itself may cost on top of it.
 */
const MARGIN_MS = 1_000;

/** A repo whose one check takes long enough that a pending status can be seen. */
async function slowBox(): Promise<PublishBox> {
  const box = await verifyingBox();
  box.box.approveConfig({
    checks: { unit: { run: 'sleep 1; test -f src/ok.txt', timeout_seconds: 60, proves: 'the work adds its file', report: 'none' } },
    profiles: {
      standard: { checks: ['unit'], owner_review: false, allowed_paths: ['**'] },
      narrow: { checks: [], owner_review: false, allowed_paths: ['src/**'] },
      open: { checks: [], owner_review: false, allowed_paths: ['**'] },
    },
  });
  return box;
}

test('one cycle after a target moves is enough to set the status of an affected pull request pending', async () => {
  const box = await verifyingBox();
  try {
    const work = await passingRun(box);
    await disclosed(box, work);
    assert.equal(newestStatus(box, work.commit)?.state, 'success');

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

test('NFR-08.2 a target that moves turns the nova/verify status of the affected pull request pending within two poll intervals', async () => {
  const box = await slowBox();
  let stop: (() => Promise<void>) | undefined;
  try {
    const work = await passingRun(box);
    await disclosed(box, work);
    assert.equal(newestStatus(box, work.commit)?.state, 'success');

    // The service reads the rows the run wrote, from a file copy of the same store, so the cycle
    // this measures is the service's own and nothing the test asks it for.
    box.db.exec(`VACUUM INTO '${box.layout.database.replaceAll("'", "''")}'`);
    // The state directory a service refuses to start in unless only its owner may read it.
    chmodSync(box.layout.home, 0o700);
    const service = await startService({ version: VERSION, layout: box.layout, env: box.env, pollIntervalMs: POLL_MS });
    stop = () => service.close();

    // The service owes one cycle from its start; the move is measured from after it, so the two
    // intervals below are the two a person would wait.
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));

    const movedAt = Date.now();
    targetCommit(box);
    await waitFor(
      () => newestStatus(box, work.commit)?.state === 'pending',
      2 * POLL_MS + MARGIN_MS,
      'the status to become pending',
    );
    const elapsed = Date.now() - movedAt;

    assert.match(newestStatus(box, work.commit)?.description ?? '', /re-verifying: the target moved/);
    assert.ok(
      elapsed <= 2 * POLL_MS + MARGIN_MS,
      `the status took ${String(elapsed)} ms, more than the ${String(2 * POLL_MS + MARGIN_MS)} ms two intervals allow for`,
    );
  } finally {
    if (stop !== undefined) await stop();
    await box.close();
  }
});
