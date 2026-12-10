import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { listen } from '../../src/service/server.ts';
import { runNova, sandbox, startService } from './helpers.ts';

function modeOf(path: string): number {
  return statSync(path).mode & 0o777;
}

test('NFR-01.2 the state directory is created 0700 and the API socket is 0600', async () => {
  const box = sandbox();
  const service = await startService(box.home);
  try {
    assert.equal(modeOf(box.home), 0o700);
    assert.equal(modeOf(join(box.home, 'nova.sock')), 0o600);
    assert.equal(modeOf(join(box.home, 'log')), 0o700);
  } finally {
    await service.stop();
    box.dispose();
  }
});

test('NFR-01.2 a stale socket path carrying the socket mode is replaced by a 0600 socket', async () => {
  const box = sandbox();
  mkdirSync(box.home, { recursive: true, mode: 0o700 });
  chmodSync(box.home, 0o700);
  const socket = join(box.home, 'nova.sock');
  // A killed process leaves its socket path behind; a plain file stands in for one here.
  writeFileSync(socket, 'stale', { mode: 0o600 });
  chmodSync(socket, 0o600);

  const service = await startService(box.home);
  try {
    assert.equal(modeOf(socket), 0o600);
  } finally {
    await service.stop();
    box.dispose();
  }
});

test('NFR-01.3 a state directory looser than 0700 refuses the start and says why', async () => {
  const box = sandbox();
  mkdirSync(box.home, { recursive: true, mode: 0o755 });
  chmodSync(box.home, 0o755);
  try {
    const run = await runNova(box.home, ['serve']);
    assert.equal(run.code, 4, run.stderr);
    assert.match(run.stderr, new RegExp(box.home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(run.stderr, /0755/);
    assert.match(run.stderr, /0700/);
    assert.match(run.stderr, /chmod 700/);
    assert.ok(!existsSync(join(box.home, 'nova.sock')), 'no socket is bound');
    assert.ok(!existsSync(join(box.home, 'nova.db')), 'no database is opened');
    assert.ok(!existsSync(join(box.home, 'log')), 'no log file is written');
  } finally {
    box.dispose();
  }
});

test('NFR-01.3 a state directory open to the group refuses the start', async () => {
  const box = sandbox();
  mkdirSync(box.home, { recursive: true, mode: 0o770 });
  chmodSync(box.home, 0o770);
  try {
    const run = await runNova(box.home, ['serve']);
    assert.equal(run.code, 4, run.stderr);
    assert.match(run.stderr, /0770/);
  } finally {
    box.dispose();
  }
});

test('NFR-01.3 a stale socket path looser than 0600 refuses the start and changes nothing', async () => {
  const box = sandbox();
  mkdirSync(box.home, { recursive: true, mode: 0o700 });
  chmodSync(box.home, 0o700);
  const socket = join(box.home, 'nova.sock');
  writeFileSync(socket, 'stale', { mode: 0o666 });
  chmodSync(socket, 0o666);
  try {
    const run = await runNova(box.home, ['serve']);
    assert.equal(run.code, 4, run.stderr);
    assert.match(run.stderr, /nova\.sock/);
    assert.match(run.stderr, /0666/);
    assert.match(run.stderr, /0600/);
    assert.match(run.stderr, /chmod 600/);
    assert.equal(modeOf(socket), 0o666, 'the loose path is left exactly as it was');
    assert.ok(!existsSync(join(box.home, 'nova.db')), 'no database is opened');
    assert.ok(!existsSync(join(box.home, 'log')), 'no log file is written');
  } finally {
    box.dispose();
  }
});

test('NFR-01.3 a directory on the socket path refuses the start and names it', async () => {
  const box = sandbox();
  mkdirSync(box.home, { recursive: true, mode: 0o700 });
  chmodSync(box.home, 0o700);
  mkdirSync(join(box.home, 'nova.sock'));
  try {
    const run = await runNova(box.home, ['serve']);
    assert.equal(run.code, 4, run.stderr);
    assert.match(run.stderr, /nova\.sock/);
    assert.match(run.stderr, /directory/);
    assert.ok(!existsSync(join(box.home, 'nova.db')), 'no database is opened');
  } finally {
    box.dispose();
  }
});

test('NFR-01.2 the API socket is 0600 from the moment it exists, so no start sees a looser one', async () => {
  const box = sandbox();
  mkdirSync(box.home, { recursive: true, mode: 0o700 });
  const socket = join(box.home, 'nova.sock');
  const server = createServer();
  const umask = process.umask(0o022);
  try {
    // The path is bound before listen() returns; read its mode before anything can tighten it.
    const listening = listen(server, socket);
    const born = modeOf(socket);
    await listening;
    assert.equal(born, 0o600);
    assert.equal(process.umask(0o022), 0o022, 'the process umask is put back');
  } finally {
    process.umask(umask);
    await new Promise((resolve) => server.close(resolve));
    box.dispose();
  }
});
