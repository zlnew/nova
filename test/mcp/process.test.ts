import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createNovaMcpServer } from '../../src/mcp/index.ts';
import { childEnv, runNova, sandbox } from '../process/helpers.ts';
import {
  CLI_ENTRY,
  connectMcp,
  dataOf,
  errorCodeOf,
  hangingSsh,
  slowSsh,
  mcpFixture,
  payloadOf,
  sshOf,
  startFixtureService,
} from './helpers.ts';

interface CliEnvelope<T> {
  readonly ok: boolean;
  readonly data: T;
}

/** The `data` half of a successful CLI `--json` envelope. */
function cliDataOf<T>(run: { stdout: string }): T {
  const envelope = JSON.parse(run.stdout) as CliEnvelope<T>;
  assert.equal(envelope.ok, true);
  return envelope.data;
}

const TOOL_NAMES = [
  'nova_ready',
  'nova_claim',
  'nova_context',
  'nova_note',
  'nova_submit',
  'nova_release',
  'nova_status',
  'nova_propose',
];

test('nova mcp owns stdout and exits cleanly when its client closes the stream', async () => {
  const box = sandbox();
  const child = spawn(process.execPath, [CLI_ENTRY, 'mcp'], {
    env: childEnv(box.home, { PATH: process.env['PATH'] ?? '' }),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  child.stdin.end();

  const code = await new Promise<number | null>((resolve) => child.once('close', resolve));
  try {
    assert.equal(code, 0, stderr);
    assert.equal(stdout, '', 'the transport owns stdout; a server with no call writes nothing');
    assert.equal(stderr, '');
  } finally {
    box.dispose();
  }
});

test('FR-703.2 NFR-06.2 the eight agent tools answer over stdio, each within ten seconds', async () => {
  const fixture = await mcpFixture();
  const service = await startFixtureService(fixture);
  const mcp = await connectMcp(fixture.home, fixture.env);
  const slowest: Array<[string, number]> = [];
  const timed = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
    const started = Date.now();
    const result = await run();
    slowest.push([name, Date.now() - started]);
    return result;
  };
  const task = fixture.taskKey;

  try {
    const listed = (await mcp.client.listTools()).tools.map((tool) => tool.name);
    assert.deepEqual(listed, TOOL_NAMES);

    const ready = dataOf(await timed('nova_ready', () => mcp.call('nova_ready', {})));
    assert.deepEqual(
      (ready['tasks'] as Array<Record<string, unknown>>).map((entry) => entry['key']),
      [task],
    );

    const claimed = dataOf(await timed('nova_claim', () => mcp.call('nova_claim', { task, agent: 'claude' })));
    const leaseId = String(claimed['lease_id']);
    assert.match(leaseId, /^[0-9a-f]{32}$/);
    assert.match(String(claimed['expires_at']), /^\d{4}-\d{2}-\d{2}T/);
    const core = claimed['package'] as Record<string, unknown>;
    const coreHash = String(core['core_hash']);
    assert.match(coreHash, /^[0-9a-f]{64}$/);
    assert.equal(((core['core'] as Record<string, unknown>)['task'] as Record<string, unknown>)['key'], task);
    assert.equal((core['lease'] as Record<string, unknown>)['lease_id'], leaseId);

    const context = dataOf(await timed('nova_context', () => mcp.call('nova_context', { task, lease_id: leaseId })));
    assert.equal(context['core_hash'], coreHash);
    assert.deepEqual(context['notes'], []);

    const noted = dataOf(
      await timed('nova_note', () => mcp.call('nova_note', { task, lease_id: leaseId, text: 'half done' })),
    );
    assert.match(String(noted['note_id']), /^[0-9A-Z]{26}$/);

    const afterNote = dataOf(await timed('nova_context', () => mcp.call('nova_context', { task, lease_id: leaseId })));
    assert.deepEqual(
      (afterNote['notes'] as Array<Record<string, unknown>>).map((note) => note['text']),
      ['half done'],
    );

    const status = dataOf(await timed('nova_status', () => mcp.call('nova_status', { task })));
    assert.equal(status['state'], 'IN_PROGRESS');
    assert.equal(status['pr'], null);
    assert.equal(status['failures'], 0);
    assert.equal(status['last_failure'], null);

    // The submission op does not exist yet: the tool is registered, its call is a clean
    // refusal, and the task keeps the state it had.
    const submit = await timed('nova_submit', () =>
      mcp.call('nova_submit', { task, lease_id: leaseId, commit: 'a'.repeat(40), summary: 'done' }),
    );
    assert.equal(submit.isError, true);
    assert.equal(errorCodeOf(submit), 'USAGE');
    const submitError = payloadOf(submit)['error'] as Record<string, unknown>;
    assert.equal(submitError['code'], 'USAGE');
    const hint = String(submitError['hint'] ?? '');
    assert.doesNotMatch(hint, /serves:/i, 'the hint names no operation of the service');
    assert.ok(!hint.includes('task.claim'), 'the hint lists no operations');
    const still = dataOf(await mcp.call('nova_status', { task }));
    assert.equal(still['state'], 'IN_PROGRESS');

    const released = dataOf(await timed('nova_release', () => mcp.call('nova_release', { task, lease_id: leaseId })));
    assert.equal(released['state'], 'READY');

    const proposed = dataOf(
      await timed('nova_propose', () =>
        mcp.call('nova_propose', {
          repo: fixture.repoId,
          objective: 'add a second widget',
          req_ids: ['FR-101'],
          source: 'feature/two',
          target: 'main',
          allowed_paths: ['src/**'],
        }),
      ),
    );
    assert.match(String(proposed['key']), /^APP-\d+$/);
    assert.equal(proposed['state'], 'READY');

    const readyAgain = dataOf(await mcp.call('nova_ready', { repo: fixture.repoId }));
    assert.equal((readyAgain['tasks'] as unknown[]).length, 2);

    for (const [name, elapsed] of slowest) {
      assert.ok(elapsed < 10_000, `${name} took ${elapsed} ms`);
    }
    assert.ok(!mcp.stderr().includes(leaseId), 'the lease id is not on the MCP process stderr');
    assert.doesNotMatch(mcp.stderr(), /Error|WARN/);
  } finally {
    await mcp.close();
    await service.stop();
    await fixture.dispose();
  }
});

test('FR-204.2 NFR-05.2 a claim through the CLI and a claim through MCP give the same core hash', async () => {
  const fixture = await mcpFixture();
  const service = await startFixtureService(fixture);
  const task = fixture.taskKey;
  const mcp = await connectMcp(fixture.home, fixture.env);

  try {
    const claimed = await runNova(fixture.home, ['task', 'claim', task, '--agent', 'cli-agent', '--json'], {
      env: fixture.env,
    });
    assert.equal(claimed.code, 0, claimed.stderr);
    const fromCli = cliDataOf<Record<string, unknown>>(claimed);
    const cliLease = String(fromCli['lease_id']);
    const cliHash = String((fromCli['package'] as Record<string, unknown>)['core_hash']);

    const context = await runNova(fixture.home, ['task', 'context', task, '--lease', cliLease, '--json'], {
      env: fixture.env,
    });
    assert.equal(context.code, 0, context.stderr);
    assert.equal(cliDataOf<Record<string, unknown>>(context)['core_hash'], cliHash);

    const noted = await runNova(fixture.home, ['task', 'note', task, '--lease', cliLease, 'from the cli', '--json'], {
      env: fixture.env,
    });
    assert.equal(noted.code, 0, noted.stderr);
    assert.match(String(cliDataOf<Record<string, unknown>>(noted)['note_id']), /^[0-9A-Z]{26}$/);

    const released = await runNova(fixture.home, ['task', 'release', task, '--lease', cliLease, '--json'], {
      env: fixture.env,
    });
    assert.equal(released.code, 0, released.stderr);
    assert.equal(cliDataOf<Record<string, unknown>>(released)['state'], 'READY');

    const fromMcpResult = await mcp.call('nova_claim', { task, agent: 'pi' });
    const fromMcp = dataOf(fromMcpResult);
    const mcpLease = String(fromMcp['lease_id']);
    const mcpHash = String((fromMcp['package'] as Record<string, unknown>)['core_hash']);

    assert.equal(mcpHash, cliHash);
    assert.notEqual(mcpLease, cliLease);
    assert.deepEqual(
      (fromMcp['package'] as Record<string, unknown>)['core'],
      (fromCli['package'] as Record<string, unknown>)['core'],
    );

    // The lease id is the holder's proof: it is in the claim and the context it asks for,
    // and in no view, error, log or stderr.
    const surfaces: string[] = [];
    surfaces.push(JSON.stringify(payloadOf(await mcp.call('nova_status', { task }))));
    surfaces.push(JSON.stringify(payloadOf(await mcp.call('nova_ready', {}))));
    surfaces.push(JSON.stringify(payloadOf(await mcp.call('nova_context', { task, lease_id: 'f'.repeat(32) }))));
    surfaces.push(JSON.stringify(payloadOf(await mcp.call('nova_release', { task, lease_id: 'f'.repeat(32) }))));
    for (const surface of surfaces) assert.ok(!surface.includes(mcpLease), 'a view leaked the lease id');
    const serviceLog = readFileSync(join(fixture.home, 'log', 'service.log'), 'utf8');
    assert.ok(!serviceLog.includes(mcpLease), 'the service log carries no lease id');
    assert.ok(!mcp.stderr().includes(mcpLease), 'the MCP process stderr carries no lease id');
  } finally {
    await mcp.close();
    await service.stop();
    await fixture.dispose();
  }
});

test('FR-701.2 without a service every tool and every write command fails and changes nothing', async () => {
  const box = sandbox();
  const mcp = await connectMcp(box.home, { PATH: process.env['PATH'] ?? '' });
  try {
    const writes: Array<[string, Record<string, unknown>]> = [
      ['nova_claim', { task: 'APP-1', agent: 'claude' }],
      ['nova_context', { task: 'APP-1', lease_id: 'a'.repeat(32) }],
      ['nova_note', { task: 'APP-1', lease_id: 'a'.repeat(32), text: 'x' }],
      ['nova_submit', { task: 'APP-1', lease_id: 'a'.repeat(32), commit: 'b'.repeat(40) }],
      ['nova_release', { task: 'APP-1', lease_id: 'a'.repeat(32) }],
      ['nova_propose', { repo: 'app', objective: 'x', req_ids: ['FR-101'], source: 'feature/x', target: 'main' }],
      ['nova_ready', {}],
      ['nova_status', { task: 'APP-1' }],
      // An owner decision named as a tool still needs the service to refuse and record it.
      ['task_approve', { subject: 'APP-1' }],
      ['decision_prepare', { subject: 'APP-1' }],
    ];
    for (const [name, args] of writes) {
      const result = await mcp.call(name, args);
      assert.equal(result.isError, true, name);
      assert.equal(errorCodeOf(result), 'SERVICE', name);
      assert.match(String((payloadOf(result)['error'] as Record<string, unknown>)['message']), /not running/i);
    }
    assert.equal(existsSync(box.home), false, 'no state directory is created');

    const claim = await runNova(box.home, ['task', 'claim', 'APP-1', '--json']);
    assert.equal(claim.code, 5, claim.stderr);
    assert.equal(claim.stdout, '');
    const note = await runNova(box.home, ['task', 'note', 'APP-1', '--lease', 'a'.repeat(32), 'x', '--json']);
    assert.equal(note.code, 5, note.stderr);
    assert.equal(note.stdout, '');
    assert.equal(existsSync(box.home), false, 'the refusals wrote nothing');
  } finally {
    await mcp.close();
    box.dispose();
  }
});

test('NFR-06.2 a propose whose remote hangs is refused under ten seconds and creates no task', async () => {
  const fixture = await mcpFixture();
  const hanging = hangingSsh(sshOf(fixture.env));
  const env = { ...fixture.env, PATH: `${hanging.bin}:${fixture.env['PATH'] ?? ''}` };
  const service = await startFixtureService(fixture, env);
  const mcp = await connectMcp(fixture.home, env);

  try {
    const before = dataOf(await mcp.call('nova_ready', {}));
    writeFileSync(hanging.marker, 'hang\n');

    const started = Date.now();
    const result = await mcp.call('nova_propose', {
      repo: fixture.repoId,
      objective: 'a task the remote never answers for',
      req_ids: ['FR-101'],
      source: 'feature/slow',
      target: 'main',
    });
    const elapsed = Date.now() - started;

    assert.equal(result.isError, true);
    assert.equal(errorCodeOf(result), 'REFUSED', JSON.stringify(payloadOf(result)));
    assert.ok(elapsed < 10_000, `the refusal took ${elapsed} ms`);

    const after = dataOf(await mcp.call('nova_ready', {}));
    assert.equal((after['tasks'] as unknown[]).length, (before['tasks'] as unknown[]).length);
    const list = await runNova(fixture.home, ['task', 'list', '--json'], { env });
    assert.equal(list.code, 0, list.stderr);
    assert.ok(!list.stdout.includes('a task the remote never answers for'));
  } finally {
    await mcp.close();
    await service.stop();
    await fixture.dispose();
  }
});

test('FR-104.1 an owner decision named through MCP is refused by the service and recorded once per attempt', async () => {
  const fixture = await mcpFixture();
  const service = await startFixtureService(fixture);
  const mcp = await connectMcp(fixture.home, fixture.env);
  const attempts: Array<[string, string]> = [
    ['task.approve', 'task.approve'],
    ['task_approve', 'task.approve'],
    ['nova_task_approve', 'task.approve'],
    ['nova.spec.approve', 'spec.approve'],
    ['decision_prepare', 'decision.prepare'],
    ['nova_decision_commit', 'decision.commit'],
    ['Task.Cancel', 'task.cancel'],
    ['task_approve', 'task.approve'],
  ];

  try {
    try {
      for (const [name] of attempts) {
        const result = await mcp.call(name, { subject: fixture.taskKey });
        assert.equal(result.isError, true, name);
        assert.equal(errorCodeOf(result), 'DECISION_REFUSED', name);
        assert.match(String((payloadOf(result)['error'] as Record<string, unknown>)['message']), /mcp/);
      }

      // A name that is not an owner operation is refused but records nothing.
      const notOwner = await mcp.call('repo_add', {});
      assert.equal(notOwner.isError, true);
      assert.notEqual(errorCodeOf(notOwner), 'DECISION_REFUSED');

      // A name that cannot be spelled as an operation never reaches the service.
      await assert.rejects(mcp.call('nova_cancel', {}), /not available/i);
      await assert.rejects(mcp.call('not an operation', {}), /not available/i);

      const status = dataOf(await mcp.call('nova_status', { task: fixture.taskKey }));
      assert.equal(status['state'], 'READY', 'no attempt changed the task');
    } finally {
      await mcp.close();
      await service.stop();
    }

    const db = new DatabaseSync(join(fixture.home, 'nova.db'), { readOnly: true });
    try {
      const rows = db
        .prepare("SELECT actor, route, subject, data_json FROM events WHERE type = 'decision.refused' ORDER BY seq")
        .all() as Array<Record<string, unknown>>;
      assert.equal(rows.length, attempts.length, 'one row per attempt');
      for (const [index, row] of rows.entries()) {
        assert.equal(row['actor'], 'agent:mcp');
        assert.equal(row['route'], 'mcp');
        assert.equal(row['subject'], fixture.taskKey);
        const data = JSON.parse(String(row['data_json'])) as Record<string, unknown>;
        assert.equal(data['client'], 'mcp');
        assert.equal(data['op'], 'decision.prepare');
        assert.equal(data['kind'], attempts[index]?.[1], `attempt ${String(index)} records its kind`);
      }
    } finally {
      db.close();
    }
  } finally {
    await fixture.dispose();
  }
});

test('NFR-06.2 a propose the caller gave up on is refused before it writes', async () => {
  const fixture = await mcpFixture();
  const hanging = hangingSsh(sshOf(fixture.env));
  const env = { ...fixture.env, PATH: `${hanging.bin}:${fixture.env['PATH'] ?? ''}` };
  const service = await startFixtureService(fixture, env);
  const server = createNovaMcpServer({ env: { NOVA_HOME: fixture.home }, cwd: fixture.box.root, timeoutMs: 1_200 });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'nova-test', version: '0.0.0' });
  await client.connect(clientSide);

  try {
    const before = await runNova(fixture.home, ['task', 'list', '--json'], { env });
    assert.equal(before.code, 0, before.stderr);
    writeFileSync(hanging.marker, 'hang\n');

    const started = Date.now();
    const result = (await client.callTool({
      name: 'nova_propose',
      arguments: {
        repo: fixture.repoId,
        objective: 'the caller gave up',
        req_ids: ['FR-101'],
        source: 'feature/slow',
        target: 'main',
      },
    })) as CallToolResult;
    const elapsed = Date.now() - started;
    assert.equal(result.isError, true);
    assert.equal(errorCodeOf(result), 'SERVICE', 'the client gave up waiting');
    assert.ok(elapsed < 6_000, `the client waited ${elapsed} ms`);

    // The service still had its remote read to finish; it must not write after the deadline.
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    const after = await runNova(fixture.home, ['task', 'list', '--json'], { env });
    assert.equal(after.code, 0, after.stderr);
    assert.equal(
      cliDataOf<{ tasks: unknown[] }>(after).tasks.length,
      cliDataOf<{ tasks: unknown[] }>(before).tasks.length,
      'no task was committed after the caller was told the call failed',
    );
    assert.ok(!after.stdout.includes('the caller gave up'));
  } finally {
    await client.close();
    await server.close();
    await service.stop();
    await fixture.dispose();
  }
});

test('NFR-06.2 a remote that answers after the caller gave up does not get a task written', async () => {
  const fixture = await mcpFixture();
  // Later than the client's wait, sooner than the service's own bound on the remote, so only
  // the deadline the call carries stands between the answer and a write.
  const slow = slowSsh(sshOf(fixture.env), 2);
  const env = { ...fixture.env, PATH: `${slow.bin}:${fixture.env['PATH'] ?? ''}` };
  const service = await startFixtureService(fixture, env);
  const server = createNovaMcpServer({ env: { NOVA_HOME: fixture.home }, cwd: fixture.box.root, timeoutMs: 1_200 });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'nova-test', version: '0.0.0' });
  await client.connect(clientSide);

  try {
    const before = await runNova(fixture.home, ['task', 'list', '--json'], { env });
    assert.equal(before.code, 0, before.stderr);
    writeFileSync(slow.marker, 'slow\n');

    const result = (await client.callTool({
      name: 'nova_propose',
      arguments: {
        repo: fixture.repoId,
        objective: 'the remote answered too late',
        req_ids: ['FR-101'],
        source: 'feature/late',
        target: 'main',
      },
    })) as CallToolResult;
    assert.equal(errorCodeOf(result), 'SERVICE', 'the client gave up waiting');

    await new Promise((resolve) => setTimeout(resolve, 4_000));
    const after = await runNova(fixture.home, ['task', 'list', '--json'], { env });
    assert.equal(after.code, 0, after.stderr);
    assert.equal(
      cliDataOf<{ tasks: unknown[] }>(after).tasks.length,
      cliDataOf<{ tasks: unknown[] }>(before).tasks.length,
      'no task was committed after the caller was told the call failed',
    );
  } finally {
    await client.close();
    await server.close();
    await service.stop();
    await fixture.dispose();
  }
});

test('an untrusted tool call is validated and an invalid one writes nothing', async () => {
  const fixture = await mcpFixture();
  const service = await startFixtureService(fixture);
  const mcp = await connectMcp(fixture.home, fixture.env);
  const task = fixture.taskKey;

  try {
    const claimed = dataOf(await mcp.call('nova_claim', { task, agent: 'claude' }));
    const leaseId = String(claimed['lease_id']);
    const coreHash = String((claimed['package'] as Record<string, unknown>)['core_hash']);

    const tooLong = await mcp.call('nova_note', { task, lease_id: leaseId, text: 'x'.repeat(4001) });
    assert.equal(tooLong.isError, true);
    assert.equal(errorCodeOf(tooLong), 'USAGE');
    const context = dataOf(await mcp.call('nova_context', { task, lease_id: leaseId }));
    assert.deepEqual(context['notes'], []);

    const badList = await mcp.call('nova_propose', {
      repo: fixture.repoId,
      objective: 'x',
      req_ids: [1, 2],
      source: 'feature/bad',
      target: 'main',
    });
    assert.equal(badList.isError, true);
    assert.equal(errorCodeOf(badList), 'USAGE');

    const tooMany = await mcp.call('nova_propose', {
      repo: fixture.repoId,
      objective: 'x',
      req_ids: Array(101).fill('FR-101'),
      source: 'feature/bad',
      target: 'main',
    });
    assert.equal(tooMany.isError, true);
    assert.equal(errorCodeOf(tooMany), 'USAGE');

    const listed = await runNova(fixture.home, ['task', 'list', '--json'], { env: fixture.env });
    assert.equal(listed.code, 0, listed.stderr);
    assert.equal(cliDataOf<{ tasks: unknown[] }>(listed).tasks.length, 1, 'no task was written');

    const badLabel = await mcp.call('nova_claim', { task, agent: 'x'.repeat(65) });
    assert.equal(badLabel.isError, true);
    assert.equal(errorCodeOf(badLabel), 'USAGE');
    const status = dataOf(await mcp.call('nova_status', { task }));
    assert.equal(status['state'], 'IN_PROGRESS');
    const stillHeld = dataOf(await mcp.call('nova_context', { task, lease_id: leaseId }));
    assert.equal(stillHeld['core_hash'], coreHash);
  } finally {
    await mcp.close();
    await service.stop();
    await fixture.dispose();
  }
});
