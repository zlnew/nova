import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { isNovaError } from '../../src/store/errors.ts';
import { resolveStateLayout } from '../../src/service/home.ts';
import { claimInstance, probeSocket } from '../../src/service/instance.ts';
import { ensureStateDirectory } from '../../src/service/permissions.ts';
import { sandbox, type Sandbox } from '../store/helpers.ts';

function layoutOf(box: Sandbox) {
  const layout = resolveStateLayout({ env: { NOVA_HOME: box.path('home') }, cwd: box.root });
  ensureStateDirectory(layout.home);
  return layout;
}

async function listenOn(path: string): Promise<() => void> {
  const server = createServer((socket) => socket.end());
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ path }, () => resolve());
  });
  return () => {
    server.close();
  };
}

test('an absent socket is not a running service', async () => {
  const box = sandbox();
  try {
    const layout = layoutOf(box);
    assert.deepEqual(await probeSocket(layout.socket), { state: 'absent' });
  } finally {
    box.dispose();
  }
});

test('a listening socket is a running service', async () => {
  const box = sandbox();
  const stop = await listenOn(layoutOf(box).socket);
  try {
    const layout = resolveStateLayout({ env: { NOVA_HOME: box.path('home') }, cwd: box.root });
    assert.deepEqual(await probeSocket(layout.socket), { state: 'live' });
  } finally {
    stop();
    box.dispose();
  }
});

test('a path nobody listens on is stale debris, not a service', async () => {
  const box = sandbox();
  try {
    const layout = layoutOf(box);
    writeFileSync(layout.socket, 'left behind');
    assert.deepEqual(await probeSocket(layout.socket), { state: 'absent' });
  } finally {
    box.dispose();
  }
});

test('a second claim on the same state directory is refused with exit 5', async () => {
  const box = sandbox();
  try {
    const layout = layoutOf(box);
    const first = await claimInstance(layout);
    try {
      await assert.rejects(claimInstance(layout), (error: unknown) => {
        assert.ok(isNovaError(error));
        assert.equal(error.exitCode, 5);
        assert.match(error.message, /already running/);
        assert.ok(error.hint !== undefined);
        return true;
      });
    } finally {
      first.release();
    }

    const second = await claimInstance(layout);
    second.release();
    second.release();
    assert.ok(!existsSync(layout.lock), 'releasing twice still removes the lock once');
  } finally {
    box.dispose();
  }
});

test('a lock left by a dead process is taken over after a crash', async () => {
  const box = sandbox();
  try {
    const layout = layoutOf(box);
    writeFileSync(layout.lock, '999999\n');
    const guard = await claimInstance(layout);
    assert.equal(readFileSync(layout.lock, 'utf8').trim(), String(process.pid));
    guard.release();
  } finally {
    box.dispose();
  }
});

test('a live socket left by another process is refused even without a lock file', async () => {
  const box = sandbox();
  const layout = layoutOf(box);
  const stop = await listenOn(layout.socket);
  try {
    await assert.rejects(claimInstance(layout), (error: unknown) => {
      assert.ok(isNovaError(error));
      assert.equal(error.exitCode, 5);
      return true;
    });
    assert.ok(!existsSync(layout.lock), 'a refused start leaves no lock behind');
  } finally {
    stop();
    box.dispose();
  }
});
