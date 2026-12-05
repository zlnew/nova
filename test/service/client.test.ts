import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { callService } from '../../src/cli/client.ts';
import { isNovaError } from '../../src/store/errors.ts';
import { sandbox } from '../store/helpers.ts';

/** Operations that write once their cards exist; the transport must fail before any of them. */
const WRITE_OPS = ['task.create', 'spec.approve', 'waiver.grant', 'task.claim'] as const;

function failsWithExit5(error: unknown, message: RegExp): boolean {
  assert.ok(isNovaError(error));
  assert.equal(error.exitCode, 5);
  assert.match(error.message, message);
  assert.match(error.hint ?? '', /nova serve/);
  return true;
}

test('FR-701.2 a write-style op with no service exits 5 and changes nothing', async () => {
  const box = sandbox();
  const state = box.path('state');
  const env = { NOVA_HOME: state };
  try {
    for (const op of [...WRITE_OPS, 'service.status']) {
      await assert.rejects(
        callService(op, { objective: 'write something' }, { env, cwd: box.root, timeoutMs: 5_000 }),
        (error: unknown) => failsWithExit5(error, /service is not running/i),
        op,
      );
    }
    assert.ok(!existsSync(state), 'no state directory is created by a call that cannot be served');
  } finally {
    box.dispose();
  }
});

test('a hung service fails the call instead of hanging the CLI', async () => {
  const box = sandbox();
  const state = box.path('state');
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const socketPath = join(state, 'nova.sock');

  const accepted: Socket[] = [];
  const server = createServer((socket) => {
    accepted.push(socket);
    // Accepts and never answers: the worst case for a client.
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ path: socketPath }, () => resolve());
  });

  try {
    const started = Date.now();
    await assert.rejects(
      callService('service.status', undefined, { env: { NOVA_HOME: state }, cwd: box.root, timeoutMs: 200 }),
      (error: unknown) => {
        assert.ok(isNovaError(error));
        assert.equal(error.exitCode, 5);
        assert.match(error.message, /did not answer within 200 ms/);
        return true;
      },
    );
    assert.ok(Date.now() - started < 5_000, 'the call fails instead of waiting for the socket');
  } finally {
    for (const socket of accepted) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    box.dispose();
  }
});
