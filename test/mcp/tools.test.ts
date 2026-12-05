import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createNovaMcpServer } from '../../src/mcp/index.ts';
import { TOOL_NAMES, TOOLS, findTool } from '../../src/mcp/tools.ts';

/** Every call the injected service half received, in order. */
interface Recorded {
  readonly op: string;
  readonly body: Record<string, unknown>;
}

function recorder(answer: (op: string) => unknown = () => ({ ok: true })): {
  calls: Recorded[];
  call(op: string, body: Record<string, unknown>): Promise<unknown>;
} {
  const calls: Recorded[] = [];
  return {
    calls,
    call: async (op, body) => {
      calls.push({ op, body });
      return answer(op);
    },
  };
}

async function connected(answer?: (op: string) => unknown): Promise<{
  client: Client;
  calls: Recorded[];
  close(): Promise<void>;
}> {
  const recorded = recorder(answer);
  const server = createNovaMcpServer({ call: recorded.call, cwd: '/repo' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(clientSide);
  return {
    client,
    calls: recorded.calls,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

async function callTool(client: Client, name: string, args: Record<string, unknown>): Promise<CallToolResult> {
  return (await client.callTool({ name, arguments: args })) as CallToolResult;
}

/** The one text block of a tool result, parsed. */
function payloadOf(result: CallToolResult): Record<string, unknown> {
  const block = result.content[0];
  assert.equal(block?.type, 'text');
  return JSON.parse((block as { text: string }).text) as Record<string, unknown>;
}

const AGENT_OPS = [
  'task.list',
  'task.claim',
  'task.context',
  'task.note',
  'task.submit',
  'task.release',
  'task.status',
  'task.create',
];

test('FR-703.2 the server offers exactly the eight agent tools and no owner operation', async () => {
  assert.deepEqual([...TOOL_NAMES], [
    'nova_ready',
    'nova_claim',
    'nova_context',
    'nova_note',
    'nova_submit',
    'nova_release',
    'nova_status',
    'nova_propose',
  ]);

  for (const owner of [
    'task.approve',
    'task.cancel',
    'config.approve',
    'spec.approve',
    'waiver.grant',
    'pr.open',
    'repo.add',
    'decision.prepare',
    'decision.commit',
    'restore.record',
    'target.pause',
    'outside.ack',
  ]) {
    assert.equal(findTool(owner), undefined, `${owner} must not be a tool`);
  }

  const connected1 = await connected();
  try {
    const listed = await connected1.client.listTools();
    assert.deepEqual(
      listed.tools.map((tool) => tool.name),
      [...TOOL_NAMES],
    );
  } finally {
    await connected1.close();
  }
});

test('FR-703.2 no tool reaches an op by an argument: every tool sends its own single op', async () => {
  const box = await connected((op) => (op === 'task.list' ? { tasks: [] } : { ok: true }));
  const adversarial = {
    op: 'decision.prepare',
    kind: 'spec.approve',
    command: 'repo.add',
    tool: 'nova_claim',
    subject: 'app',
    client: 'cli',
  };
  try {
    await callTool(box.client, 'nova_ready', { ...adversarial });
    await callTool(box.client, 'nova_claim', { task: 'APP-1', agent: 'claude', ...adversarial });
    await callTool(box.client, 'nova_context', { task: 'APP-1', lease_id: 'a'.repeat(32), ...adversarial });
    await callTool(box.client, 'nova_note', { task: 'APP-1', lease_id: 'a'.repeat(32), text: 'x', ...adversarial });
    await callTool(box.client, 'nova_submit', { task: 'APP-1', lease_id: 'a'.repeat(32), commit: 'b'.repeat(40), ...adversarial });
    await callTool(box.client, 'nova_release', { task: 'APP-1', lease_id: 'a'.repeat(32), ...adversarial });
    await callTool(box.client, 'nova_status', { task: 'APP-1', ...adversarial });
    await callTool(box.client, 'nova_propose', {
      repo: 'app',
      objective: 'one',
      req_ids: ['FR-101'],
      source: 'feature/x',
      target: 'main',
      ...adversarial,
    });

    assert.deepEqual(box.calls.map((entry) => entry.op), AGENT_OPS);
  } finally {
    await box.close();
  }
});

test('FR-703.2 an unknown tool, such as an owner op, is not routed', async () => {
  const box = await connected();
  try {
    for (const name of ['task.approve', 'decision.prepare', 'repo.add', 'nova_cancel', 'nova_registry']) {
      await assert.rejects(callTool(box.client, name, {}), (error: Error) => /not available/i.test(error.message));
    }
    assert.deepEqual(box.calls, [], 'a tool the server does not offer reaches no op');
  } finally {
    await box.close();
  }
});

test('the eight schemas name their fields, and nova_note requires the lease it holds', () => {
  const byName = new Map(TOOLS.map((tool) => [tool.name, tool]));
  assert.deepEqual([...byName.get('nova_note')?.inputSchema.required ?? []], ['task', 'lease_id', 'text']);
  assert.deepEqual([...byName.get('nova_claim')?.inputSchema.required ?? []], ['task', 'agent']);
  assert.deepEqual([...byName.get('nova_context')?.inputSchema.required ?? []], ['task', 'lease_id']);
  assert.deepEqual([...byName.get('nova_submit')?.inputSchema.required ?? []], ['task', 'lease_id', 'commit']);
  assert.deepEqual([...byName.get('nova_release')?.inputSchema.required ?? []], ['task', 'lease_id']);
  assert.deepEqual([...byName.get('nova_status')?.inputSchema.required ?? []], ['task']);
  assert.deepEqual([...byName.get('nova_ready')?.inputSchema.required ?? []], []);
  assert.deepEqual([...byName.get('nova_propose')?.inputSchema.required ?? []], ['repo', 'objective', 'source', 'target']);
  for (const tool of TOOLS) {
    assert.equal(tool.inputSchema.additionalProperties, false);
  }
});

test('an agent argument of the wrong type or over a bound is refused and sends nothing', async () => {
  const box = await connected();
  try {
    const bad: Array<[string, Record<string, unknown>]> = [
      ['nova_claim', { task: 42, agent: 'claude' }],
      ['nova_claim', { task: 'APP-1', agent: 'x'.repeat(65) }],
      ['nova_note', { task: 'APP-1', lease_id: 'a'.repeat(32), text: 'x'.repeat(4001) }],
      ['nova_note', { task: 'APP-1', text: 'no lease' }],
      ['nova_context', { task: 'APP-1', lease_id: 7 }],
      ['nova_submit', { task: 'APP-1', lease_id: 'a'.repeat(32), commit: 'not a sha' }],
      ['nova_status', { task: '' }],
      ['nova_ready', { project: 5 }],
      ['nova_propose', { repo: 'app', objective: 'x', source: 'feature/x', target: 'main', req_ids: 'FR-101' }],
      ['nova_propose', { repo: 'app', objective: 'x', source: 'feature/x', target: 'main', req_ids: [1] }],
      ['nova_propose', { repo: 'app', objective: 'x', source: 'feature/x', target: 'main', allowed_paths: Array(65).fill('src/**') }],
      ['nova_propose', { repo: 'app', objective: 'x', source: 'feature/x', target: 'main', req_ids: Array(101).fill('FR-101') }],
    ];
    for (const [name, args] of bad) {
      const result = await callTool(box.client, name, args);
      assert.equal(result.isError, true, `${name} ${JSON.stringify(args)} must fail`);
      const payload = payloadOf(result);
      assert.equal(payload['ok'], false);
      assert.equal((payload['error'] as { code?: string }).code, 'USAGE', name);
    }
    assert.deepEqual(box.calls, [], 'an invalid call writes nothing');
  } finally {
    await box.close();
  }
});

test('a result is the service envelope as text and a failure sets isError', async () => {
  const ok = await connected(() => ({ key: 'APP-1', state: 'READY' }));
  try {
    const result = await callTool(ok.client, 'nova_propose', {
      repo: 'app',
      objective: 'one',
      req_ids: ['FR-101'],
      source: 'feature/x',
      target: 'main',
    });
    assert.equal(result.isError ?? false, false);
    assert.deepEqual(payloadOf(result), { ok: true, data: { key: 'APP-1', state: 'READY' } });
  } finally {
    await ok.close();
  }

  const failing = await connected(() => {
    throw new Error('the store said no');
  });
  try {
    const result = await callTool(failing.client, 'nova_status', { task: 'APP-1' });
    assert.equal(result.isError, true);
    const payload = payloadOf(result);
    assert.equal(payload['ok'], false);
    const error = payload['error'] as { code?: string; message?: string };
    assert.equal(error.code, 'INTERNAL');
    assert.match(String(error.message), /the store said no/);
  } finally {
    await failing.close();
  }
});

test('nova_ready asks for the startable tasks and answers only their offer', async () => {
  const box = await connected(() => ({
    tasks: [
      {
        key: 'APP-1',
        objective: 'one',
        requirements: ['FR-101'],
        target: 'main',
        state: 'READY',
        project: 'app',
        repo: 'acme/app',
        source: 'feature/x',
        maintenance_reason: null,
        relies_on: [],
        created_at: '2026-12-05T00:00:00.000Z',
      },
    ],
  }));
  try {
    const result = await callTool(box.client, 'nova_ready', { project: 'app', repo: 'app' });
    assert.deepEqual(payloadOf(result), {
      ok: true,
      data: { tasks: [{ key: 'APP-1', objective: 'one', requirements: ['FR-101'], target: 'main' }] },
    });
    assert.deepEqual(box.calls, [{ op: 'task.list', body: { ready: true, cwd: '/repo', project: 'app', repo: 'app' } }]);
  } finally {
    await box.close();
  }
});
