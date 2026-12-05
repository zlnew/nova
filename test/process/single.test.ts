import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { runNova, sandbox, startService } from './helpers.ts';

interface Status {
  data: { service: { pid: number; started_at: string } };
}

async function serviceStatus(home: string): Promise<Status> {
  const run = await runNova(home, ['status', '--json']);
  assert.equal(run.code, 0, run.stderr);
  return JSON.parse(run.stdout) as Status;
}

test('NFR-10.3 a second nova serve on the same state directory exits 5', async () => {
  const box = sandbox();
  const first = await startService(box.home);
  try {
    const before = await serviceStatus(box.home);

    const second = await runNova(box.home, ['serve']);
    assert.equal(second.code, 5, second.stderr);
    assert.match(second.stderr, /already running/);
    assert.equal(second.stdout, '');

    const after = await serviceStatus(box.home);
    assert.equal(after.data.service.pid, before.data.service.pid);
    assert.equal(after.data.service.pid, first.child.pid);
    assert.equal(after.data.service.started_at, before.data.service.started_at);
    assert.equal(first.child.exitCode, null, 'the first service is still running');
  } finally {
    await first.stop();
    box.dispose();
  }
});

test('NFR-10.3 a socket left by a killed service does not block the next start', async () => {
  const box = sandbox();
  const first = await startService(box.home);
  const firstStatus = await serviceStatus(box.home);

  await first.stop('SIGKILL');
  assert.ok(existsSync(join(box.home, 'nova.sock')), 'a killed service leaves its socket behind');

  const second = await startService(box.home);
  try {
    const status = await serviceStatus(box.home);
    assert.notEqual(status.data.service.pid, firstStatus.data.service.pid);
    assert.equal(status.data.service.pid, second.child.pid);
  } finally {
    await second.stop();
    box.dispose();
  }
});
