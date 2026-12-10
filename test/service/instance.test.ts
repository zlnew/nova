import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync, chmodSync } from 'node:fs';
import { test } from 'node:test';
import { isNovaError } from '../../src/store/errors.ts';
import { resolveStateLayout } from '../../src/service/home.ts';
import { claimInstance, inspectSocket, probeSocket } from '../../src/service/instance.ts';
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
    assert.deepEqual(await inspectSocket(layout.socket), { state: 'absent' });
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
    assert.deepEqual(await inspectSocket(layout.socket), { state: 'live' });
  } finally {
    stop();
    box.dispose();
  }
});

test('a path nobody listens on is stale debris, and its mode is read', async () => {
  const box = sandbox();
  try {
    const layout = layoutOf(box);
    writeFileSync(layout.socket, 'left behind');
    chmodSync(layout.socket, 0o666);
    assert.deepEqual(await probeSocket(layout.socket), { state: 'absent' });
    assert.deepEqual(await inspectSocket(layout.socket), { state: 'stale', mode: 0o666 });
  } finally {
    box.dispose();
  }
});

test('a directory on the socket path is blocked, not "in use by another process"', async () => {
  const box = sandbox();
  try {
    const layout = layoutOf(box);
    mkdirSync(layout.socket);
    const inspection = await inspectSocket(layout.socket);
    assert.equal(inspection.state, 'blocked');
    assert.match((inspection as { cause: string }).cause, /directory/);
  } finally {
    box.dispose();
  }
});

test('a second claim on the same state directory is refused with exit 5', () => {
  const box = sandbox();
  try {
    const layout = layoutOf(box);
    const first = claimInstance(layout);
    try {
      assert.throws(
        () => claimInstance(layout),
        (error: unknown) => {
          assert.ok(isNovaError(error));
          assert.equal(error.exitCode, 5);
          assert.match(error.message, /already running/);
          assert.ok(error.hint !== undefined);
          return true;
        },
      );
    } finally {
      first.release();
    }

    const second = claimInstance(layout);
    second.release();
    second.release();
  } finally {
    box.dispose();
  }
});

test('a leftover lock file from a dead process does not block the next start', () => {
  const box = sandbox();
  try {
    const layout = layoutOf(box);
    const first = claimInstance(layout);
    first.release();
    assert.ok(existsSync(layout.lock), 'the lock file stays on disk; only the lock dies with the process');

    const second = claimInstance(layout);
    second.release();
  } finally {
    box.dispose();
  }
});

test('a lock file holding rubbish is cleared instead of blocking a start', () => {
  const box = sandbox();
  try {
    const layout = layoutOf(box);
    writeFileSync(layout.lock, '1\n');
    const guard = claimInstance(layout);
    guard.release();
    assert.deepEqual(readdirSync(layout.home).includes('nova.lock'), true);
    assert.equal(statSync(layout.lock).size, 0);
  } finally {
    box.dispose();
  }
});
