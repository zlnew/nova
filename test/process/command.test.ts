import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runCommand } from '../../src/process/command.ts';

const ENV: NodeJS.ProcessEnv = { PATH: process.env['PATH'] ?? '' };

test('a timeout ends the call even when a grandchild keeps the pipes open', async () => {
  const started = Date.now();
  const result = await runCommand('sh', ['-c', 'sleep 6; true'], { env: ENV, timeoutMs: 500 });
  const took = Date.now() - started;

  assert.ok(took < 4_000, `the call settled after ${String(took)} ms, not with its timeout`);
  assert.match(result.failure ?? '', /timed out/);
  assert.equal(result.code, null);
});

test('a cancellation ends the call even when a grandchild keeps the pipes open', async () => {
  const control = new AbortController();
  const started = Date.now();
  const pending = runCommand('sh', ['-c', 'sleep 6; true'], {
    env: ENV,
    timeoutMs: 60_000,
    signal: control.signal,
  });
  setTimeout(() => control.abort(), 50);
  const result = await pending;
  const took = Date.now() - started;

  assert.ok(took < 4_000, `the call settled after ${String(took)} ms, not when it was cancelled`);
  assert.match(result.failure ?? '', /cancelled/);
});

test('a command that ends on its own is reported with its output and exit code', async () => {
  const result = await runCommand('sh', ['-c', 'echo out; echo err >&2; exit 3'], { env: ENV, timeoutMs: 5_000 });

  assert.equal(result.code, 3);
  assert.equal(result.stdout.trim(), 'out');
  assert.equal(result.stderr.trim(), 'err');
  assert.equal(result.failure, null);
});
