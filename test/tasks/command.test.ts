import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { main } from '../../src/cli/run.ts';
import { decisionHandlers } from '../../src/decisions/ops.ts';
import { ToolArgs } from '../../src/mcp/args.ts';
import { findTool } from '../../src/mcp/tools.ts';
import { resolveStateLayout } from '../../src/service/home.ts';
import { ensureStateDirectory } from '../../src/service/permissions.ts';
import type { ServiceContext } from '../../src/service/context.ts';
import type { ServiceHandler, ServiceRequest } from '../../src/service/ops.ts';
import { TASK_APPROVE_KIND, TASK_CANCEL_KIND } from '../../src/tasks/names.ts';
import { taskOpHandlers } from '../../src/tasks/ops.ts';
import type { TaskList, TaskShow } from '../../src/tasks/read.ts';
import { loadTask } from '../../src/tasks/store.ts';
import { memoryLogger, serviceInfo } from '../service/helpers.ts';
import { isRefused } from '../specs/helpers.ts';
import { PASSPHRASE, taskSandbox, type TaskSandbox } from './helpers.ts';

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

/** A service that answers every call the same way, recording what each one asked. */
async function fakeService(socketPath: string): Promise<{
  bodies: Array<{ op: string; body: Record<string, unknown> }>;
  stop(): Promise<void>;
}> {
  const bodies: Array<{ op: string; body: Record<string, unknown> }> = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const op = String(request.url).replace('/v1/', '');
      bodies.push({ op, body: raw === '' ? {} : (JSON.parse(raw) as Record<string, unknown>) });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: true, data: { key: 'APP-1', state: 'READY' } }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ path: socketPath }, resolve);
  });
  return { bodies, stop: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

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
            // A branch of its own: a second live task may not share one.
            source: 'feature/two',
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
        'allowed_paths',
        'depends_on',
        'failures',
        'key',
        'maintenance_reason',
        'objective',
        'project',
        'repo',
        'req_ids',
        'rule',
        'source',
        'source_base',
        'state',
        'target',
      ]);
      assert.deepEqual(
        {
          ...prepared.shown.facts,
          rule: undefined,
        },
        {
          key: created.key,
          state: 'PROPOSED',
          repo: 'acme/app',
          project: 'app',
          objective: 'upgrade the parser',
          maintenance_reason: 'a dependency moved',
          req_ids: [],
          source: 'feature/one',
          source_base: box.feature,
          target: 'main',
          allowed_paths: [],
          depends_on: [],
          failures: 0,
          rule: undefined,
        },
      );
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
        request('decision.commit', { challenge_id: prepared.challenge_id, route: 'terminal', typed: prepared.digest, passphrase: PASSPHRASE }),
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
        request('decision.commit', { challenge_id: prepared.challenge_id, route: 'terminal', typed: prepared.digest, passphrase: PASSPHRASE }),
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

test('FR-201.3 task.create takes the ask to create a missing target, and only a true flag asks', async () => {
  const box = taskSandbox();
  const context = contextOf(box);
  const body = {
    repo: box.clone,
    cwd: box.clone,
    objective: 'add a widget',
    req_ids: ['FR-101'],
    source: 'feature/one',
    target: 'release/9',
  };
  try {
    await inBoxEnvironment(box, async () => {
      // A route that does not ask for the branch keeps the refusal it always had.
      for (const ask of [undefined, false, 'yes']) {
        await assert.rejects(
          call(taskOpHandlers, request('task.create', { ...body, create_target: ask }, 'mcp'), context),
          (error: unknown) => {
            assert.ok(isRefused(error), `${String(ask)} does not ask for the branch`);
            assert.match((error as Error).message, /--target release\/9/);
            return true;
          },
        );
      }
      assert.equal(box.db.prepare('SELECT COUNT(*) AS total FROM tasks').get()?.['total'], 0);

      const created = await call<{ key: string; state: string }>(
        taskOpHandlers,
        request('task.create', { ...body, create_target: true }, 'mcp'),
        context,
      );
      assert.deepEqual(created, { key: 'APP-1', state: 'READY' });

      // The branch is made by the push a task's own commits travel through, and the row it
      // leaves says Nova made it, so a later push is not somebody else's work.
      const rows = box.db.prepare('SELECT branch, created_branch, state FROM pushes').all() as Array<Record<string, unknown>>;
      assert.deepEqual(
        rows.map((row) => [row['branch'], Number(row['created_branch']), row['state']]),
        [['release/9', 1, 'done']],
      );
    });
  } finally {
    box.close();
  }
});

test('FR-201.3 the propose tool carries the ask to create the target branch into the call', () => {
  const tool = findTool('nova_propose');
  assert.ok(tool !== undefined);
  const build = (args: Record<string, unknown>): Record<string, unknown> =>
    tool.request(new ToolArgs(args, tool.name, Object.keys(tool.inputSchema.properties)), { cwd: '/repo' }).body;

  const base = { repo: 'app', objective: 'one', source: 'feature/x', target: 'release/9' };
  assert.equal(build({ ...base, create_target: true })['create_target'], true);
  assert.equal(build(base)['create_target'], undefined, 'absent means the task does not ask for it');
  assert.equal(build({ ...base, create_target: false })['create_target'], false);
});

test('FR-201.3 the create command sends --create-target, and sends nothing when it is not passed', async () => {
  const box = taskSandbox();
  const captured = { out: '', err: '' };
  const streams = {
    stdout: (text: string) => {
      captured.out += text;
    },
    stderr: (text: string) => {
      captured.err += text;
    },
  };
  const layout = resolveStateLayout({ env: { NOVA_HOME: box.home }, cwd: box.root });
  ensureStateDirectory(layout.home);
  const service = await fakeService(layout.socket);
  const env = { ...process.env, NOVA_HOME: box.home };
  const argv = ['task', 'create', '--objective', 'add a widget', '--req', 'FR-101', '--source', 'feature/one', '--target', 'release/9'];
  try {
    assert.equal(await main([...argv, '--create-target'], streams, env), 0, captured.err);
    assert.equal(await main(argv, streams, env), 0, captured.err);

    assert.deepEqual(
      service.bodies.map((entry) => [entry.op, entry.body['target'], entry.body['create_target']]),
      [
        ['task.create', 'release/9', true],
        ['task.create', 'release/9', false],
      ],
    );
  } finally {
    await service.stop();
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

test('an approval covers every task value that has an effect, so changing one refuses the decision', async () => {
  const box = taskSandbox();
  const context = contextOf(box);
  const decisions = decisionHandlers(box.kinds);
  const otherRepo = 'RP1111111111111111111111';
  const run = (sql: string, ...params: Array<string | number>): void => {
    box.db.prepare(sql).run(...params);
  };
  try {
    run(
      `INSERT INTO repos (id, project_id, local_path, gh_owner, gh_name, remote_url, account, git_identity,
                          rights_json, access, access_cause, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ok', NULL, 'active', ?)`,
      otherRepo,
      box.projectId,
      `${box.root}/other`,
      'acme',
      'other',
      'git@github.com:acme/other.git',
      'octocat',
      'octocat <octocat@example.com>',
      '{}',
      box.now.toISOString(),
    );

    await inBoxEnvironment(box, async () => {
      const dependency = box.insertTask('READY', { reqIds: [], maintenance: 'the first task' });

      const mutations: Array<[string, (key: string) => void]> = [
        ['objective', (key) => run('UPDATE tasks SET objective = ? WHERE key = ?', 'another objective', key)],
        ['maintenance reason', (key) => run('UPDATE tasks SET maintenance_reason = ? WHERE key = ?', 'another reason', key)],
        ['requirement ids', (key) => run('UPDATE tasks SET req_ids_json = ? WHERE key = ?', '["FR-101"]', key)],
        ['allowed paths', (key) => run('UPDATE tasks SET allowed_paths_json = ? WHERE key = ?', '["src/**"]', key)],
        ['source branch', (key) => run('UPDATE tasks SET source = ? WHERE key = ?', 'feature/two', key)],
        ['source base', (key) => run('UPDATE tasks SET source_base = ? WHERE key = ?', '0'.repeat(40), key)],
        ['target branch', (key) => run('UPDATE tasks SET target = ? WHERE key = ?', 'develop', key)],
        ['repo', (key) => run('UPDATE tasks SET repo_id = ? WHERE key = ?', otherRepo, key)],
        ['failures', (key) => run('UPDATE tasks SET failures = 1 WHERE key = ?', key)],
        [
          'a dependency',
          (key) => {
            const task = loadTask(box.db, key);
            const found = loadTask(box.db, dependency);
            run('INSERT INTO task_deps (task_id, depends_on, created_at) VALUES (?, ?, ?)', task.id, found.id, box.now.toISOString());
          },
        ],
      ];

      for (const [label, mutate] of mutations) {
        const task = await box.create({ req_ids: [], maintenance_reason: 'a dependency moved' });
        const prepared = await call<{ challenge_id: string; digest: string }>(
          decisions,
          request('decision.prepare', { kind: TASK_APPROVE_KIND, subject: task.key }),
          context,
        );

        mutate(task.key);

        await assert.rejects(
          call(
            decisions,
            request('decision.commit', { challenge_id: prepared.challenge_id, route: 'terminal', typed: prepared.digest, passphrase: PASSPHRASE }),
            context,
          ),
          (error: unknown) => {
            assert.equal((error as { exitCode?: number }).exitCode, 6, `${label}: the decision is refused`);
            return true;
          },
          `${label} must not be approved after it changed`,
        );

        const after = loadTask(box.db, task.key);
        assert.equal(after.approved_decision_id, null, `${label}: nothing is recorded`);
        assert.equal(after.state, 'PROPOSED', `${label}: the state is unchanged`);
      }
    });
  } finally {
    box.close();
  }
});
