import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createBlobStore } from '../../src/store/blobs.ts';
import { openDatabase } from '../../src/store/db.ts';
import { claimTask, releaseTask } from '../../src/tasks/leases.ts';
import { loadTask } from '../../src/tasks/store.ts';
import { isRefused } from '../specs/helpers.ts';
import { taskSandbox } from '../tasks/helpers.ts';

test('FR-203.1 two connections claiming the same task give exactly one lease', async () => {
  const root = mkdtempSync(join(tmpdir(), `nova-leases-connections-${process.pid}-`));
  const databaseFile = join(root, 'nova.db');
  const box = taskSandbox({ databaseFile });
  // A second connection to the same rows: nothing is shared but the file.
  const other = openDatabase(databaseFile);
  const blobs = createBlobStore(box.blobsRoot);
  try {
    const task = await box.create();

    const first = claimTask(box.db, {
      key: task.key,
      agent: 'claude',
      fallback_agent: 'agent',
      route: 'mcp',
      now: box.now,
      env: box.env,
    });
    assert.throws(
      () =>
        claimTask(other, {
          key: task.key,
          agent: 'pi',
          fallback_agent: 'agent',
          route: 'mcp',
          now: box.now,
          env: { blobs },
        }),
      isRefused,
      'the task is IN_PROGRESS through the other connection too',
    );

    const seen = loadTask(other, task.key);
    assert.equal(seen.state, 'IN_PROGRESS');
    assert.equal(seen.lease_id, first.lease_id, 'the one lease is the first claim\'s');
    assert.equal(seen.lease_holder, 'claude');
    assert.equal(
      Number((other.prepare("SELECT COUNT(*) AS total FROM events WHERE subject = ? AND data_json LIKE '%\"to\":\"IN_PROGRESS\"%'").get(task.key) as { total?: number }).total ?? 0),
      1,
      'exactly one claim was recorded',
    );

    // And the other way round: released through the first connection, claimed through the second.
    releaseTask(box.db, { key: task.key, lease_id: first.lease_id, route: 'mcp', now: box.now, env: box.env });
    const second = claimTask(other, {
      key: task.key,
      agent: 'pi',
      fallback_agent: 'agent',
      route: 'mcp',
      now: box.now,
      env: { blobs },
    });
    assert.notEqual(second.lease_id, first.lease_id);
    assert.equal(loadTask(box.db, task.key).lease_id, second.lease_id, 'the claim through the second connection is the lease the first sees');
    assert.equal(loadTask(box.db, task.key).lease_holder, 'pi');
  } finally {
    other.close();
    box.close();
    rmSync(root, { recursive: true, force: true });
  }
});
