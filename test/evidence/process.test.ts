import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { connectMcp, dataOf } from '../mcp/helpers.ts';
import { startService, waitFor } from '../process/helpers.ts';
import { submitFixture } from '../submit/fixture.ts';

interface ToolClient {
  call(name: string, args?: Record<string, unknown>): Promise<CallToolResult>;
}

async function waitForState(mcp: ToolClient, key: string, states: readonly string[], timeoutMs = 30_000): Promise<Record<string, unknown>> {
  let last: Record<string, unknown> = {};
  await waitFor(
    async () => {
      last = dataOf(await mcp.call('nova_status', { task: key }));
      return states.includes(String(last['state']));
    },
    timeoutMs,
    `task ${key} in ${states.join(' or ')}`,
  );
  return last;
}

test('a stop aborts a running run, which re-queues with no evidence and finishes on the next start', async () => {
  const fixture = await submitFixture();
  let service = await startService(fixture.home, { env: fixture.env });
  let mcp = await connectMcp(fixture.home, fixture.env);

  try {
    const claimed = dataOf(await mcp.call('nova_claim', { task: fixture.taskKey, agent: 'claude' }));
    const commit = fixture.commit({ add: { 'src/ok.txt': 'ok\n' }, message: 'the work' });
    dataOf(
      await mcp.call('nova_submit', {
        task: fixture.taskKey,
        lease_id: String(claimed['lease_id']),
        commit,
        summary: 'the work',
      }),
    );

    // Wait until a worker is inside the check, then stop the service under it.
    let runId = '';
    await waitFor(
      () => {
        const db = fixture.readOnly();
        try {
          const row = db.prepare("SELECT id FROM runs WHERE state = 'running'").get() as { id?: string } | undefined;
          runId = row?.id ?? '';
          return runId !== '';
        } finally {
          db.close();
        }
      },
      20_000,
      'a run to start',
    );

    await service.stop();
    await mcp.close();

    const afterStop = fixture.readOnly();
    try {
      const run = afterStop.prepare('SELECT * FROM runs WHERE id = ?').get(runId) as Record<string, unknown>;
      assert.equal(run['state'], 'queued', 'the run is waiting again, not judged');
      assert.equal(afterStop.prepare('SELECT COUNT(*) AS count FROM evidence').get()?.['count'], 0);
      const task = afterStop.prepare('SELECT * FROM tasks WHERE key = ?').get(fixture.taskKey) as Record<string, unknown>;
      assert.equal(task['state'], 'SUBMITTED');
      assert.equal(existsSync(join(fixture.home, 'runs', runId)), false, 'the checkout was taken away');
    } finally {
      afterStop.close();
    }

    // A new start takes the queued run and verifies it, so a stop loses no work.
    service = await startService(fixture.home, { env: fixture.env });
    mcp = await connectMcp(fixture.home, fixture.env);
    const status = await waitForState(mcp, fixture.taskKey, ['VERIFIED']);
    assert.equal(status['state'], 'VERIFIED');

    const settled = fixture.readOnly();
    try {
      const run = settled.prepare('SELECT * FROM runs WHERE id = ?').get(runId) as Record<string, unknown>;
      assert.equal(run['state'], 'done');
      assert.equal(run['outcome'], 'verified');
      const evidence = settled.prepare('SELECT * FROM evidence WHERE run_id = ?').all(runId) as Array<Record<string, unknown>>;
      assert.deepEqual(
        evidence.map((row) => [row['gate'], row['check_name'], row['result']]),
        [['checks', 'unit', 'PASS']],
      );
    } finally {
      settled.close();
    }
  } finally {
    await mcp.close().catch(() => undefined);
    await service.stop().catch(() => undefined);
    await fixture.dispose();
  }
});

test('a checkout a check will not let go is logged, and the run still settles', async () => {
  const pidFile = join(tmpdir(), `nova-escaped-${String(process.pid)}-${String(Date.now())}.pid`);
  const escape = [
    'echo report > "$NOVA_REPORT"',
    'r="$(dirname "$(dirname "$(dirname "$NOVA_REPORT")")")"',
    `printf '#!/bin/sh\\nchmod 500 "%s"\\necho $$ > "%s"\\nwhile :; do sleep 1; done\\n' "$r" '${pidFile}' > escape.sh`,
    'chmod +x escape.sh',
    'setsid ./escape.sh &',
    'while [ -w "$r" ]; do sleep 0.01; done',
    'test -f src/ok.txt',
  ].join('\n');

  const fixture = await submitFixture({ checkRun: escape });
  const service = await startService(fixture.home, { env: fixture.env });
  const mcp = await connectMcp(fixture.home, fixture.env);
  let pid = 0;

  try {
    const claimed = dataOf(await mcp.call('nova_claim', { task: fixture.taskKey, agent: 'claude' }));
    const commit = fixture.commit({ add: { 'src/ok.txt': 'ok\n' }, message: 'the work' });
    dataOf(
      await mcp.call('nova_submit', {
        task: fixture.taskKey,
        lease_id: String(claimed['lease_id']),
        commit,
        summary: 'the work',
      }),
    );

    await waitForState(mcp, fixture.taskKey, ['VERIFIED']);
    const log = readFileSync(join(fixture.home, 'log', 'service.log'), 'utf8');
    assert.match(log, /run\.checkout_left/, 'a folder that would not go is reported');

    const settled = fixture.readOnly();
    try {
      const run = settled.prepare('SELECT * FROM runs ORDER BY created_at DESC LIMIT 1').get() as Record<string, unknown>;
      assert.equal(run['outcome'], 'verified', 'the check itself passed');
      const evidence = settled.prepare('SELECT * FROM evidence WHERE run_id = ?').all(String(run['id'])) as Array<
        Record<string, unknown>
      >;
      assert.deepEqual(
        evidence.map((row) => row['result']),
        ['PASS'],
      );
    } finally {
      settled.close();
    }

    if (existsSync(pidFile)) pid = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10);
    assert.ok(pid > 0, 'the check left the process that holds the folder');
  } finally {
    if (pid > 0) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // It is already gone.
      }
    }
    chmodSync(join(fixture.home, 'runs'), 0o700);
    rmSync(pidFile, { force: true });
    await mcp.close().catch(() => undefined);
    await service.stop().catch(() => undefined);
    await fixture.dispose();
  }
});
