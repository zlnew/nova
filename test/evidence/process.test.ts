import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { connectMcp, dataOf, payloadOf } from '../mcp/helpers.ts';
import { startService, waitFor } from '../process/helpers.ts';
import { submitFixture, type SubmitFixture } from '../submit/fixture.ts';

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
      // One row per gate and per check, in the order they ran (C§11).
      assert.deepEqual(
        evidence.map((row) => [row['gate'], row['check_name'], row['result']]),
        [
          ['allowed-paths', null, 'PASS'],
          ['config-change', null, 'PASS'],
          ['test-integrity', null, 'PASS'],
          ['checks', 'unit', 'PASS'],
        ],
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
        ['PASS', 'PASS', 'PASS', 'PASS'],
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

/** A commit in the owner's copy that shares no history with anything on the target. */
function orphanCommit(fixture: SubmitFixture): string {
  const git = (args: readonly string[]): string =>
    execFileSync('git', ['-C', fixture.clone, ...args], { env: fixture.env, encoding: 'utf8' }).trim();
  const tree = git(['rev-parse', 'HEAD^{tree}']);
  return git(['-c', 'user.name=Agent', '-c', 'user.email=agent@example.test', 'commit-tree', tree, '-m', 'work from nowhere']);
}

test('a commit that shares no history with the target is judged once, and no later poll queues it again', async () => {
  const fixture = await submitFixture();
  const env = { ...fixture.env, NOVA_POLL_MS: '100' };
  const service = await startService(fixture.home, { env });
  const mcp = await connectMcp(fixture.home, env);

  try {
    const claimed = dataOf(await mcp.call('nova_claim', { task: fixture.taskKey, agent: 'claude' }));
    const commit = orphanCommit(fixture);
    dataOf(
      await mcp.call('nova_submit', {
        task: fixture.taskKey,
        lease_id: String(claimed['lease_id']),
        commit,
        summary: 'work from nowhere',
      }),
    );

    // The run reaches a verdict rather than failing: the task is sent back for a change.
    const status = await waitForState(mcp, fixture.taskKey, ['CHANGES_REQUESTED']);
    const failure = status['last_failure'] as
      | { run_id?: unknown; gates?: Array<{ gate?: unknown; result?: unknown; summary?: unknown }> }
      | null;
    assert.ok(failure !== null && typeof failure === 'object', 'the status carries the failure');
    assert.deepEqual(failure.gates?.map((gate) => [gate.gate, gate.result]), [['merge', 'FAIL']]);
    assert.match(String(failure.gates?.[0]?.summary), /shares no history with the target/);

    const runId = String(failure.run_id);
    const db = fixture.readOnly();
    try {
      const run = db.prepare('SELECT * FROM runs WHERE id = ?').get(runId) as Record<string, unknown>;
      assert.equal(run['state'], 'done');
      assert.equal(run['outcome'], 'changes_requested');
      const evidence = db.prepare('SELECT * FROM evidence WHERE run_id = ? ORDER BY rowid').all(runId) as Array<
        Record<string, unknown>
      >;
      assert.deepEqual(
        evidence.map((row) => [row['gate'], row['result']]),
        [['merge', 'FAIL']],
        'the evidence was written once',
      );
      assert.match(String(evidence[0]?.['findings_json']), /shares no history with the target/);
    } finally {
      db.close();
    }

    // Poll cycles come and go; the verdict stands and nothing is queued for that commit again.
    await new Promise((resolve) => setTimeout(resolve, 500));
    const after = fixture.readOnly();
    try {
      const rows = after.prepare('SELECT state FROM runs WHERE head = ?').all(commit) as Array<Record<string, unknown>>;
      assert.deepEqual(rows.map((row) => row['state']), ['done'], 'no further run was queued');
      assert.equal(after.prepare("SELECT COUNT(*) AS count FROM runs WHERE state IN ('queued', 'running')").get()?.['count'], 0);
    } finally {
      after.close();
    }
  } finally {
    await mcp.close().catch(() => undefined);
    await service.stop().catch(() => undefined);
    await fixture.dispose();
  }
});

/** Gives `main` a history and replaces the owner's copy with a shallow clone of the remote. */
function makeOwnerShallow(fixture: SubmitFixture): void {
  const git = (cwd: string, args: readonly string[]): string =>
    execFileSync('git', ['-C', cwd, ...args], { env: fixture.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const remote = join(fixture.box.root, 'remotes', 'app.git');
  const seed = join(fixture.box.root, 'seed');
  git(seed, ['checkout', '--quiet', 'main']);
  git(seed, ['-c', 'user.name=Owner', '-c', 'user.email=owner@example.test', 'commit', '--quiet', '--allow-empty', '-m', 'later']);
  git(seed, ['push', '--quiet', remote, 'main']);

  rmSync(fixture.clone, { recursive: true, force: true });
  git(fixture.box.root, ['clone', '--quiet', '--depth', '1', '--no-single-branch', `file://${remote}`, fixture.clone]);
  git(fixture.clone, ['remote', 'set-url', 'origin', 'git@github.com:acme/app.git']);
  assert.equal(git(fixture.clone, ['rev-parse', '--is-shallow-repository']), 'true');
}

test("a shallow owner's copy is refused at submit, and accepted once its history is complete", async () => {
  const fixture = await submitFixture();
  makeOwnerShallow(fixture);
  const service = await startService(fixture.home, { env: fixture.env });
  const mcp = await connectMcp(fixture.home, fixture.env);

  try {
    const claimed = dataOf(await mcp.call('nova_claim', { task: fixture.taskKey, agent: 'claude' }));
    const commit = fixture.commit({ add: { 'src/ok.txt': 'ok\n' } });
    const submission = {
      task: fixture.taskKey,
      lease_id: String(claimed['lease_id']),
      commit,
      summary: 'work from a shallow copy',
    };

    const refused = await mcp.call('nova_submit', submission);
    assert.equal(refused.isError, true);
    const error = payloadOf(refused)['error'] as Record<string, unknown>;
    assert.equal(error['code'], 'REFUSED');
    assert.match(String(error['message']), /shallow/);
    assert.match(String(error['hint']), /git fetch --unshallow/);

    assert.equal(dataOf(await mcp.call('nova_status', { task: fixture.taskKey }))['state'], 'IN_PROGRESS');
    const db = fixture.readOnly();
    try {
      assert.equal(db.prepare('SELECT COUNT(*) AS count FROM runs').get()?.['count'], 0, 'nothing was queued');
    } finally {
      db.close();
    }
    // The branch watch may have made the clone from the remote by now; none may hold the shallow
    // history. A folder still being built carries another name and is not read.
    const clones = join(fixture.home, 'clones');
    const named = existsSync(clones) ? readdirSync(clones).filter((name) => name.endsWith('.git')) : [];
    for (const name of named) {
      const shallow = execFileSync('git', ['-C', join(clones, name), 'rev-parse', '--is-shallow-repository'], {
        env: fixture.env,
        encoding: 'utf8',
      });
      assert.equal(shallow.trim(), 'false', 'no clone was seeded from the shallow copy');
    }

    const remote = join(fixture.box.root, 'remotes', 'app.git');
    execFileSync('git', ['-C', fixture.clone, 'fetch', '--quiet', '--unshallow', `file://${remote}`], {
      env: fixture.env,
      stdio: 'ignore',
    });
    dataOf(await mcp.call('nova_submit', submission));
    await waitForState(mcp, fixture.taskKey, ['VERIFIED']);
  } finally {
    await mcp.close().catch(() => undefined);
    await service.stop().catch(() => undefined);
    await fixture.dispose();
  }
});
