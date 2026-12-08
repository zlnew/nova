import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { main } from '../../src/cli/run.ts';
import { reportOpHandlers, type ReportAnswer } from '../../src/reports/ops.ts';
import { resolveStateLayout } from '../../src/service/home.ts';
import { ensureStateDirectory } from '../../src/service/permissions.ts';
import type { ServiceContext } from '../../src/service/context.ts';
import type { ServiceHandler, ServiceRequest } from '../../src/service/ops.ts';
import { loadTask } from '../../src/tasks/store.ts';
import { memoryLogger, serviceInfo } from '../service/helpers.ts';
import { landedVerified, reportBox, reportDeps } from './helpers.ts';
import { writeTaskReports } from '../../src/reports/task.ts';

function contextOf(box: ReturnType<typeof reportBox>): ServiceContext {
  return { db: box.db, log: memoryLogger(), info: serviceInfo({ home: box.root }) };
}

function request(op: string, body: unknown): ServiceRequest {
  return { op, client: 'cli', version: '9.9.9', body };
}

async function call<T>(op: string, body: unknown, context: ServiceContext): Promise<T> {
  const handler = reportOpHandlers[op] as ServiceHandler | undefined;
  assert.ok(handler !== undefined, `there is a handler for ${op}`);
  return (await handler(request(op, body), context)) as T;
}

test('FR-501.1 the report command prints the Markdown and the HTML the service stored for a task', async () => {
  const box = reportBox();
  const context = contextOf(box);
  try {
    const landed = await landedVerified(box, { tests: [{ name: 'FR-101.1 reads a heading', outcome: 'passed' }] });
    await writeTaskReports(reportDeps(box));

    const answer = await call<ReportAnswer>('report.show', { subject: landed.task.key }, context);
    assert.equal(answer.subject, landed.task.key);
    assert.match(answer.markdown, /^# APP-1 add a widget$/m);
    assert.match(answer.markdown, /## Requirements/);
    assert.match(answer.html, /^<!doctype html>/);
    assert.ok(answer.created_at !== '');

    // A pull request that belongs to no task has no report of its own here: the row is the task's.
    const none = box.db.prepare('SELECT COUNT(*) AS count FROM reports WHERE task_id = ?').get(loadTask(box.db, landed.task.key).id) as
      | Record<string, unknown>
      | undefined;
    assert.equal(Number(none?.['count']), 1);
  } finally {
    box.close();
  }
});

test('FR-501.1 a task with no report yet, and a key nobody holds, are both answered as not found', async () => {
  const box = reportBox();
  const context = contextOf(box);
  try {
    const key = box.insertTask('READY', { reqIds: ['FR-101'] });
    await assert.rejects(call('report.show', { subject: key }, context), (error: unknown) => {
      assert.equal((error as { exitCode?: number }).exitCode, 3);
      return true;
    });
    await assert.rejects(call('report.show', { subject: 'APP-404' }, context), (error: unknown) => {
      assert.equal((error as { exitCode?: number }).exitCode, 3);
      return true;
    });
  } finally {
    box.close();
  }
});

test('FR-502.1 the coverage command answers a state per requirement, for the repo or for a whole project', async () => {
  const box = reportBox();
  const context = contextOf(box);
  try {
    await landedVerified(box, { tests: [{ name: 'FR-101.1 reads a heading', outcome: 'passed' }] });

    const repo = await call<{
      repos: Array<{ repo: string; targets: Array<{ target: string | null; domains: Array<{ domain: string }> }> }>;
    }>('coverage.list', { repo: box.repoId }, context);
    assert.deepEqual(
      repo.repos.map((entry) => [
        entry.repo,
        entry.targets.map((section) => [section.target, section.domains.map((domain) => domain.domain)]),
      ]),
      [['acme/app', [['main', ['business-rule']], [null, ['technical']]]]],
    );

    const project = await call<{ project: string | null; repos: unknown[] }>('coverage.list', { project: 'app' }, context);
    assert.equal(project.project, 'app');
    assert.equal(project.repos.length, 1);
  } finally {
    box.close();
  }
});

/** A service that answers every call with one fixed payload, recording what each one asked. */
async function fakeService(
  socketPath: string,
  report: unknown,
  view: unknown,
): Promise<{ bodies: Array<{ op: string; body: Record<string, unknown> }>; stop(): Promise<void> }> {
  const bodies: Array<{ op: string; body: Record<string, unknown> }> = [];
  const server = createServer((incoming, outgoing) => {
    const chunks: Buffer[] = [];
    incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
    incoming.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const op = String(incoming.url).replace('/v1/', '');
      bodies.push({ op, body: raw === '' ? {} : (JSON.parse(raw) as Record<string, unknown>) });
      outgoing.writeHead(200, { 'content-type': 'application/json' });
      outgoing.end(JSON.stringify({ ok: true, data: op === 'coverage.list' ? view : report }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ path: socketPath }, resolve);
  });
  return { bodies, stop: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

test('FR-501.1 the report and coverage commands ask the service for the record and print what it answers', async () => {
  const box = reportBox();
  const captured = { out: '', err: '' };
  const streams = {
    stdout: (text: string) => {
      captured.out += text;
    },
    stderr: (text: string) => {
      captured.err += text;
    },
  };
  const layout = resolveStateLayout({ env: { NOVA_HOME: box.root }, cwd: box.root });
  ensureStateDirectory(layout.home);
  const answer = { subject: 'APP-1', markdown: '# APP-1 stored\n', html: '<!doctype html><p>APP-1</p>\n', created_at: '' };
  const view = { project: 'app', repos: [{ repo: 'acme/app', targets: [{ target: 'main', trust: null, domains: [] }] }] };
  const service = await fakeService(layout.socket, answer, view);
  const env = { ...process.env, NOVA_HOME: box.root };
  try {
    captured.out = '';
    assert.equal(await main(['report', 'APP-1'], streams, env), 0, captured.err);
    assert.equal(captured.out, '# APP-1 stored\n');

    captured.out = '';
    assert.equal(await main(['report', 'APP-1', '--html'], streams, env), 0, captured.err);
    assert.equal(captured.out, '<!doctype html><p>APP-1</p>\n');

    captured.out = '';
    assert.equal(await main(['coverage', '--project', 'app'], streams, env), 0, captured.err);
    assert.match(captured.out, /no single figure/);
    assert.deepEqual(
      service.bodies.map((entry) => entry.op),
      ['report.show', 'report.show', 'coverage.list'],
    );
    assert.deepEqual(service.bodies[0]?.body['subject'], 'APP-1');
    assert.deepEqual(service.bodies[2]?.body['project'], 'app');
  } finally {
    await service.stop();
    box.close();
  }
});

test('FR-501.1 the report command says a failed report is listed in the status rather than pretending it is late', async () => {
  const box = reportBox();
  const context = contextOf(box);
  try {
    const key = box.insertTask('COMPLETED', { reqIds: ['FR-101'] });
    box.db
      .prepare('INSERT INTO notices (key, sent_at, created_at) VALUES (?, ?, ?)')
      .run(`report.failed:${loadTask(box.db, key).id}`, box.now.toISOString(), box.now.toISOString());

    await assert.rejects(call('report.show', { subject: key }, context), (error: unknown) => {
      const nova = error as { exitCode?: number; hint?: string };
      assert.equal(nova.exitCode, 3);
      assert.match(String(nova.hint), /nova status/);
      return true;
    });
  } finally {
    box.close();
  }
});
