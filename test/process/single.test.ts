import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveStateLayout } from '../../src/service/home.ts';
import { claimInstance } from '../../src/service/instance.ts';
import { ensureStateDirectory } from '../../src/service/permissions.ts';
import { launchServe, runNova, sandbox, startService, waitFor } from './helpers.ts';

interface Status {
  data: { service: { pid: number; started_at: string } };
}

async function serviceStatus(home: string) {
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
  assert.ok(existsSync(join(box.home, 'nova.lock')), 'a killed service leaves its lock file behind');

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

test('NFR-10.3 a lock file holding a live pid does not block the next start', async () => {
  const box = sandbox();
  mkdirSync(box.home, { recursive: true, mode: 0o700 });
  // The old lock was a pid file; whatever an old build, an agent or a crash left here must
  // not keep the service down.
  writeFileSync(join(box.home, 'nova.lock'), '1\n');

  const service = await startService(box.home);
  try {
    const status = await serviceStatus(box.home);
    assert.equal(status.data.service.pid, service.child.pid);
  } finally {
    await service.stop();
    box.dispose();
  }
});

test('NFR-10.3 two starts at once leave exactly one service', async () => {
  const box = sandbox();
  const first = launchServe(box.home);
  const second = launchServe(box.home);

  let winner: typeof first | undefined;
  let loser: typeof first | undefined;

  try {
    await waitFor(
      async () => {
        const ended = [first, second].filter((candidate) => candidate.exited() !== undefined);
        if (ended.length !== 1) return false;
        const status = await runNova(box.home, ['status', '--json'], { timeoutMs: 5_000 });
        if (status.code !== 0) return false;
        loser = ended[0];
        winner = ended[0] === first ? second : first;
        return true;
      },
      20_000,
      'one of two starts to win the state directory',
    );

    const lost = await (loser as typeof first).exit;
    assert.equal(lost.code, 5, lost.stderr);
    assert.match(lost.stderr, /already running/);
    assert.equal((winner as typeof first).exited(), undefined, 'the winner is still running');

    const status = await serviceStatus(box.home);
    assert.equal(status.data.service.pid, (winner as typeof first).child.pid);

    const third = await runNova(box.home, ['serve']);
    assert.equal(third.code, 5, 'a later start is still refused');
  } finally {
    (winner as typeof first | undefined)?.child.kill('SIGTERM');
    (loser as typeof first | undefined)?.child.kill('SIGKILL');
    await Promise.all([first.exit, second.exit]);
    box.dispose();
  }
});

test('NFR-10.3 a start still holding the lock blocks a second start before any socket exists', async () => {
  const box = sandbox();
  const layout = resolveStateLayout({ env: { NOVA_HOME: box.home }, cwd: box.root });
  ensureStateDirectory(layout.home);
  const held = claimInstance(layout);
  try {
    assert.ok(!existsSync(join(box.home, 'nova.sock')), 'the holder has bound nothing yet');

    const second = await runNova(box.home, ['serve']);
    assert.equal(second.code, 5, second.stderr);
    assert.match(second.stderr, /already running/);
    assert.ok(!existsSync(join(box.home, 'nova.sock')), 'the refused start bound nothing');
    assert.ok(!existsSync(join(box.home, 'nova.db')), 'the refused start opened no database');
  } finally {
    held.release();
    box.dispose();
  }
});
