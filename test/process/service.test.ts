import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { runNova, sandbox, startService, type Sandbox } from './helpers.ts';

interface StatusEnvelope {
  ok: boolean;
  data: { service: { pid: number; home: string; database: string } };
}

function statusOf(run: { stdout: string }): StatusEnvelope {
  return JSON.parse(run.stdout) as StatusEnvelope;
}

test('FR-701.1 one service answers every client and the CLI opens no state of its own', async () => {
  const box: Sandbox = sandbox();
  const service = await startService(box.home);
  try {
    const [first, second] = await Promise.all([
      runNova(box.home, ['status', '--json']),
      runNova(box.home, ['status', '--json']),
    ]);
    assert.equal(first.code, 0, first.stderr);
    assert.equal(second.code, 0, second.stderr);
    assert.equal(statusOf(first).data.service.pid, service.child.pid);
    assert.equal(statusOf(second).data.service.pid, service.child.pid);
    assert.equal(statusOf(first).data.service.home, box.home);

    // A NOVA_HOME holding only the socket answers the CLI: the client reads no database.
    const socketOnly = box.path('socket-only');
    mkdirSync(socketOnly, { recursive: true, mode: 0o700 });
    symlinkSync(join(box.home, 'nova.sock'), join(socketOnly, 'nova.sock'));

    const through = await runNova(socketOnly, ['status', '--json']);
    assert.equal(through.code, 0, through.stderr);
    assert.equal(statusOf(through).data.service.pid, service.child.pid);
    assert.deepEqual(readdirSync(socketOnly).sort(), ['nova.sock']);

    const plain = await runNova(box.home, ['status']);
    assert.equal(plain.code, 0, plain.stderr);
    assert.match(plain.stdout, /running/);
    assert.match(plain.stdout, new RegExp(`pid ${service.child.pid}`));
  } finally {
    await service.stop();
    box.dispose();
  }
});

test('FR-701.2 without a service every command exits 5 and changes nothing', async () => {
  const box: Sandbox = sandbox();
  try {
    const missing = await runNova(box.home, ['status']);
    assert.equal(missing.code, 5);
    assert.equal(missing.stdout, '');
    assert.match(missing.stderr, /service is not running/i);
    assert.match(missing.stderr, /nova serve/);
    assert.ok(!existsSync(box.home), 'no state directory is created while no service runs');

    const missingJson = await runNova(box.home, ['status', '--json']);
    assert.equal(missingJson.code, 5);
    assert.equal(missingJson.stdout, '');
    const envelope = JSON.parse(missingJson.stderr) as { ok: boolean; error: { code: string; message: string } };
    assert.equal(envelope.ok, false);
    assert.equal(envelope.error.code, 'SERVICE');

    mkdirSync(box.home, { recursive: true, mode: 0o700 });
    const before = readdirSync(box.home);
    const existing = await runNova(box.home, ['status']);
    assert.equal(existing.code, 5);
    assert.deepEqual(readdirSync(box.home), before, 'an existing state directory is left untouched');
  } finally {
    box.dispose();
  }
});

test('a command this build does not serve is a usage error, not a stub', async () => {
  const box: Sandbox = sandbox();
  try {
    const unknown = await runNova(box.home, ['waiver', 'list']);
    assert.equal(unknown.code, 2);
    assert.match(unknown.stderr, /waiver/);
    assert.match(unknown.stderr, /nova --help/);
  } finally {
    box.dispose();
  }
});

test('--version and --help answer without a service', async () => {
  const box: Sandbox = sandbox();
  try {
    const version = await runNova(box.home, ['--version']);
    assert.equal(version.code, 0);
    assert.match(version.stdout, /^nova \d+\.\d+\.\d+\n$/);

    const help = await runNova(box.home, ['--help']);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /Usage: nova/);
    assert.match(help.stdout, /serve/);
    assert.match(help.stdout, /status/);
  } finally {
    box.dispose();
  }
});
