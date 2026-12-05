import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ServiceContext } from '../../src/service/context.ts';
import type { ServiceHandler, ServiceRequest } from '../../src/service/ops.ts';
import { taskOpHandlers } from '../../src/tasks/ops.ts';
import type { ContextPackage } from '../../src/tasks/package.ts';
import { loadTask } from '../../src/tasks/store.ts';
import { memoryLogger, serviceInfo } from '../service/helpers.ts';
import { isRefused } from '../specs/helpers.ts';
import { taskSandbox, type TaskSandbox } from '../tasks/helpers.ts';

interface ClaimedBody {
  readonly lease_id: string;
  readonly expires_at: string;
  readonly package: ContextPackage;
}

function contextOf(box: TaskSandbox): ServiceContext {
  return { db: box.db, log: memoryLogger(), info: serviceInfo({ home: box.home }) };
}

function request(op: string, body: unknown, client: 'cli' | 'mcp' = 'mcp'): ServiceRequest {
  return { op, client, version: '9.9.9', body };
}

async function call<T>(req: ServiceRequest, context: ServiceContext): Promise<T> {
  const handler = taskOpHandlers[req.op] as ServiceHandler | undefined;
  assert.ok(handler !== undefined, `no handler for ${req.op}`);
  return (await handler(req, context)) as T;
}

test('the lease ops answer what the tools of the contract name', async () => {
  const box = taskSandbox();
  const context = contextOf(box);
  try {
    const task = await box.create();

    const claimed = await call<ClaimedBody>(request('task.claim', { key: task.key, agent: 'claude' }), context);
    assert.match(claimed.lease_id, /^[0-9a-f]{32}$/);
    assert.equal(claimed.package.format, 'nova.package/1');
    assert.equal(claimed.package.lease.lease_id, claimed.lease_id);
    assert.equal(loadTask(box.db, task.key).lease_holder, 'claude');

    const events = box.db
      .prepare("SELECT actor, route FROM events WHERE subject = ? AND type = 'task.transition' ORDER BY seq")
      .all(task.key) as Array<Record<string, unknown>>;
    assert.deepEqual(
      events.map((event) => [event['actor'], event['route']]),
      [
        ['owner', 'terminal'],
        ['service', 'service'],
        ['agent:claude', 'mcp'],
      ],
    );

    const pkg = await call<ContextPackage>(request('task.context', { key: task.key, lease_id: claimed.lease_id }), context);
    assert.equal(pkg.core_hash, claimed.package.core_hash);

    const noted = await call<{ note_id: string }>(
      request('task.note', { key: task.key, lease_id: claimed.lease_id, text: 'half done' }),
      context,
    );
    assert.match(noted.note_id, /^[0-9A-HJKMNP-TV-Z]{26}$/);
    const owner = await call<{ note_id: string }>(
      request('task.note', { key: task.key, text: 'from the owner' }, 'cli'),
      context,
    );
    assert.notEqual(owner.note_id, noted.note_id);

    const authors = box.db.prepare('SELECT author, text FROM notes ORDER BY created_at, rowid').all() as Array<
      Record<string, unknown>
    >;
    assert.deepEqual(
      authors.map((row) => [row['author'], row['text']]),
      [
        ['agent:claude', 'half done'],
        ['owner', 'from the owner'],
      ],
    );

    const released = await call<{ state: string }>(
      request('task.release', { key: task.key, lease_id: claimed.lease_id }),
      context,
    );
    assert.equal(released.state, 'READY');

    // A claim that names no agent is recorded as the calling client.
    const second = await call<ClaimedBody>(request('task.claim', { key: task.key }), context);
    assert.equal(loadTask(box.db, task.key).lease_holder, 'nova');
    assert.equal(second.package.core_hash, claimed.package.core_hash, 'the same inputs, the same core hash');
  } finally {
    box.close();
  }
});

test('a lease op without the lease it needs is a usage error, and the lease one it may not use is refused', async () => {
  const box = taskSandbox();
  const context = contextOf(box);
  try {
    const task = await box.create();

    for (const op of ['task.context', 'task.release']) {
      await assert.rejects(call(request(op, { key: task.key }), context), (error: unknown) => {
        assert.equal((error as { exitCode?: number }).exitCode, 2, `${op} needs a lease id`);
        return true;
      });
    }
    await assert.rejects(call(request('task.note', { key: task.key, lease_id: 'f'.repeat(32), text: 'x' }), context), isRefused);
    await assert.rejects(call(request('task.context', { key: task.key, lease_id: 'f'.repeat(32) }), context), isRefused);

    // A second claim through the same op is refused while the first lease lives.
    const first = await call<ClaimedBody>(request('task.claim', { key: task.key, agent: 'claude' }), context);
    await assert.rejects(call(request('task.claim', { key: task.key, agent: 'pi' }), context), isRefused);
    assert.equal(loadTask(box.db, task.key).lease_id, first.lease_id);
  } finally {
    box.close();
  }
});

test('a note from an agent needs the lease it holds; only the terminal writes without one', async () => {
  const box = taskSandbox();
  const context = contextOf(box);
  try {
    const task = await box.create();

    await assert.rejects(
      call(request('task.note', { key: task.key, text: 'a note with no lease' }), context),
      isRefused,
      'the MCP tool carries a lease id, so a note without one is refused',
    );
    assert.equal(
      Number((box.db.prepare('SELECT COUNT(*) AS total FROM notes').get() as { total?: number }).total ?? 0),
      0,
      'the refused note was not written',
    );

    const owner = await call<{ note_id: string }>(request('task.note', { key: task.key, text: 'the owner notes it' }, 'cli'), context);
    assert.match(owner.note_id, /^[0-9A-HJKMNP-TV-Z]{26}$/);
    const notes = box.db.prepare('SELECT author, text FROM notes').all() as Array<Record<string, unknown>>;
    assert.deepEqual(
      notes.map((row) => [row['author'], row['text']]),
      [['owner', 'the owner notes it']],
    );

    // The same text through the terminal is not refused, and a holder's note still needs its own lease.
    const claimed = await call<ClaimedBody>(request('task.claim', { key: task.key, agent: 'claude' }), context);
    const held = await call<{ note_id: string }>(
      request('task.note', { key: task.key, lease_id: claimed.lease_id, text: 'from the holder' }),
      context,
    );
    assert.notEqual(held.note_id, owner.note_id);
  } finally {
    box.close();
  }
});
