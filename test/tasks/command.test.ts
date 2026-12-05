import assert from 'node:assert/strict';
import { test } from 'node:test';
import { main } from '../../src/cli/run.ts';
import { decisionHandlers } from '../../src/decisions/ops.ts';
import type { ServiceContext } from '../../src/service/context.ts';
import type { ServiceHandler, ServiceRequest } from '../../src/service/ops.ts';
import { TASK_APPROVE_KIND, TASK_CANCEL_KIND } from '../../src/tasks/names.ts';
import { taskOpHandlers } from '../../src/tasks/ops.ts';
import type { TaskList, TaskShow } from '../../src/tasks/read.ts';
import { memoryLogger, serviceInfo } from '../service/helpers.ts';
import { isRefused } from '../specs/helpers.ts';
import { taskSandbox, type TaskSandbox } from './helpers.ts';

function contextOf(box: TaskSandbox): ServiceContext {
  return { db: box.db, log: memoryLogger(), info: serviceInfo({ home: box.home }) };
}

function request(op: string, body: unknown, client: 'cli' | 'mcp' = 'cli'): ServiceRequest {
  return { op, client, version: '9.9.9', body };
}

async function call<T>(handlers: Record<string, ServiceHandler>, req: ServiceRequest, context: ServiceContext): Promise<T> {
  const handler = handlers[req.op];
  assert.ok(handler !== undefined, `no handler for ${req.op}`);
  return (await handler(req, context)) as T;
}

/**
 * The handlers run in this process, so the git they call has to find the sandbox's fake `ssh`
 * and its own `HOME`. The environment is put back afterwards.
 */
async function inBoxEnvironment<T>(box: TaskSandbox, run: () => Promise<T>): Promise<T> {
  const keys = ['PATH', 'HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_TERMINAL_PROMPT'];
  const saved = new Map(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) {
    const value = box.git.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await run();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const CREATE = {
  objective: 'add a widget',
  req_ids: ['FR-101'],
  source: 'feature/one',
  target: 'main',
};

test('task create, list and show answer one record, and the actor that made it', async () => {
  const box = taskSandbox();
  const context = contextOf(box);
  try {
    await inBoxEnvironment(box, async () => {
      const created = await call<{ key: string; state: string }>(
        taskOpHandlers,
        request('task.create', { repo: box.clone, cwd: box.clone, ...CREATE }),
        context,
      );
      assert.deepEqual(created, { key: 'APP-1', state: 'READY' });

      const proposed = await call<{ key: string; state: string }>(
        taskOpHandlers,
        request(
          'task.create',
          {
            repo: box.clone,
            cwd: box.clone,
            objective: 'upgrade the parser',
            maintenance_reason: 'a dependency moved',
            source: 'feature/one',
            target: 'main',
          },
          'mcp',
        ),
        context,
      );
      assert.equal(proposed.state, 'PROPOSED', 'a maintenance reason waits for the owner');

      const events = box.db
        .prepare("SELECT actor, route, subject FROM events WHERE type = 'task.transition' ORDER BY seq")
        .all() as Array<Record<string, unknown>>;
      assert.deepEqual(
        events.map((event) => [String(event['subject']), String(event['actor']), String(event['route'])]),
        [
          ['APP-1', 'owner', 'terminal'],
          ['APP-1', 'service', 'service'],
          ['APP-2', 'agent:nova', 'mcp'],
        ],
      );

      const all = await call<TaskList>(taskOpHandlers, request('task.list', {}), context);
      assert.deepEqual(
        all.tasks.map((task) => [task.key, task.state, task.repo, task.project]),
        [
          ['APP-1', 'READY', 'acme/app', 'app'],
          ['APP-2', 'PROPOSED', 'acme/app', 'app'],
        ],
      );

      const ready = await call<TaskList>(taskOpHandlers, request('task.list', { ready: true }), context);
      assert.deepEqual(ready.tasks.map((task) => task.key), ['APP-1']);
      const proposedOnly = await call<TaskList>(taskOpHandlers, request('task.list', { state: 'PROPOSED' }), context);
      assert.deepEqual(proposedOnly.tasks.map((task) => task.key), ['APP-2']);
      assert.deepEqual((await call<TaskList>(taskOpHandlers, request('task.list', { project: 'app' }), context)).tasks.length, 2);
      assert.deepEqual((await call<TaskList>(taskOpHandlers, request('task.list', { project: 'other' }), context)).tasks, []);
      await assert.rejects(call(taskOpHandlers, request('task.list', { state: 'NOPE' }), context), isRefused);

      const shown = await call<TaskShow>(taskOpHandlers, request('task.show', { key: 'APP-1' }), context);
      assert.equal(shown.source_base, box.feature);
      assert.deepEqual(
        shown.timeline.map((entry) => [entry.from, entry.to, entry.actor, entry.route, entry.by]),
        [
          [null, 'PROPOSED', 'owner', 'terminal', 'owner'],
          ['PROPOSED', 'READY', 'service', 'service', 'service'],
        ],
      );
      assert.equal(shown.lease, null);
      assert.equal(shown.pr, null);
      assert.deepEqual([...shown.requirements], ['FR-101']);

      await assert.rejects(call(taskOpHandlers, request('task.show', { key: 'APP-404' }), context), (error: unknown) => {
        assert.equal((error as { exitCode?: number }).exitCode, 3);
        return true;
      });
    });
  } finally {
    box.close();
  }
});

test('FR-201.2 approving a proposed task is an owner decision that moves it to READY', async () => {
  const box = taskSandbox();
  const context = contextOf(box);
  const decisions = decisionHandlers(box.kinds);
  try {
    await inBoxEnvironment(box, async () => {
      const created = await call<{ key: string }>(
        taskOpHandlers,
        request('task.create', {
          repo: box.clone,
          cwd: box.clone,
          objective: 'upgrade the parser',
          maintenance_reason: 'a dependency moved',
          source: 'feature/one',
          target: 'main',
        }),
        context,
      );

      const prepared = await call<{ challenge_id: string; shown: { facts: Record<string, unknown> }; digest: string }>(
        decisions,
        request('decision.prepare', { kind: TASK_APPROVE_KIND, subject: created.key }),
        context,
      );
      assert.deepEqual(Object.keys(prepared.shown.facts).sort(), [
        'key',
        'maintenance_reason',
        'objective',
        'rule',
        'source',
        'target',
      ]);
      assert.deepEqual(prepared.shown.facts['rule'], {
        index: 3,
        source: ['feature/*'],
        target: ['main'],
        merger: 'owner',
        profile: 'standard',
        method: 'squash',
      });

      await call(
        decisions,
        request('decision.commit', { challenge_id: prepared.challenge_id, route: 'terminal', typed: prepared.digest }),
        context,
      );

      const shown = await call<TaskShow>(taskOpHandlers, request('task.show', { key: created.key }), context);
      assert.equal(shown.state, 'READY');
      assert.equal(shown.approved, true);
      assert.deepEqual(
        shown.timeline.map((entry) => [entry.from, entry.to, entry.actor, entry.reason]),
        [
          [null, 'PROPOSED', 'owner', null],
          ['PROPOSED', 'READY', 'owner', 'the owner approved it'],
        ],
      );

      // A task that is already READY has nothing to approve.
      await assert.rejects(
        call(decisions, request('decision.prepare', { kind: TASK_APPROVE_KIND, subject: created.key }), context),
        isRefused,
      );
    });
  } finally {
    box.close();
  }
});

test('FR-202.1 cancelling is an owner decision the state table governs, and COMPLETED is final', async () => {
  const box = taskSandbox();
  const context = contextOf(box);
  const decisions = decisionHandlers(box.kinds);
  try {
    await inBoxEnvironment(box, async () => {
      const created = await call<{ key: string }>(
        taskOpHandlers,
        request('task.create', { repo: box.clone, cwd: box.clone, ...CREATE }),
        context,
      );

      const prepared = await call<{ challenge_id: string; shown: { facts: Record<string, unknown> }; digest: string }>(
        decisions,
        request('decision.prepare', { kind: TASK_CANCEL_KIND, subject: created.key }),
        context,
      );
      assert.deepEqual(prepared.shown.facts, { key: created.key, state: 'READY', failures: 0, pr: null });

      await call(
        decisions,
        request('decision.commit', { challenge_id: prepared.challenge_id, route: 'terminal', typed: prepared.digest }),
        context,
      );
      assert.equal((await call<TaskShow>(taskOpHandlers, request('task.show', { key: created.key }), context)).state, 'CANCELLED');

      // A cancelled task cannot be cancelled again, and the refusal comes before any change.
      await assert.rejects(
        call(decisions, request('decision.prepare', { kind: TASK_CANCEL_KIND, subject: created.key }), context),
        isRefused,
      );

      const completed = box.insertTask('COMPLETED');
      await assert.rejects(
        call(decisions, request('decision.prepare', { kind: TASK_CANCEL_KIND, subject: completed }), context),
        isRefused,
      );
    });
  } finally {
    box.close();
  }
});

test('the task commands refuse a missing flag with exit 2 and an owner decision under --json with exit 6', async () => {
  const captured = { out: '', err: '' };
  const streams = {
    stdout: (text: string) => {
      captured.out += text;
    },
    stderr: (text: string) => {
      captured.err += text;
    },
  };

  assert.equal(await main(['task', 'create', '--objective', 'x', '--target', 'main'], streams, process.env), 2);
  assert.match(captured.err, /--source/);

  captured.err = '';
  assert.equal(await main(['task', 'approve', 'APP-1', '--json'], streams, process.env), 6);
  assert.match(captured.err, /owner decision/);

  captured.err = '';
  assert.equal(await main(['task', 'cancel', 'APP-1', '--json'], streams, process.env), 6);
  assert.match(captured.err, /owner decision/);

  captured.err = '';
  assert.equal(await main(['task', 'show'], streams, process.env), 2);
  assert.match(captured.err, /required argument key/);
});
