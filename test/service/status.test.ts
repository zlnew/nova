import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { callService } from '../../src/cli/client.ts';
import { resolveStateLayout } from '../../src/service/home.ts';
import { startService, type RunningService } from '../../src/service/server.ts';
import type { StatusPayload } from '../../src/service/status.ts';
import { LATEST_SCHEMA_VERSION } from '../../src/store/migrations.ts';
import { AT, sandbox, type Sandbox } from '../store/helpers.ts';

const INSERT_WORKSPACE = 'INSERT INTO workspaces (id, name, path, created_at) VALUES (?, ?, ?, ?)';
const INSERT_PROJECT =
  'INSERT INTO projects (id, workspace_id, slug, prefix, title, next_seq, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)';
const INSERT_REPO = `INSERT INTO repos (id, project_id, local_path, gh_owner, gh_name, remote_url, account,
  git_identity, rights_json, access, access_cause, status, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
const INSERT_TASK = `INSERT INTO tasks (id, key, project_id, repo_id, objective, maintenance_reason,
  req_ids_json, source, source_base, target, allowed_paths_json, state, prior_state, failures,
  approved_decision_id, lease_id, lease_holder, lease_expires_at, pr_id, landing, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

describe('service/status', () => {
  let box: Sandbox;
  let service: RunningService;

  before(async () => {
    box = sandbox();
    const layout = resolveStateLayout({ env: { NOVA_HOME: box.path('home') }, cwd: box.root });
    service = await startService({ layout, version: '9.9.9', settings: { ui_port: 7478, parallel: 3, notify: false } });

    service.db.prepare(INSERT_WORKSPACE).run('w1', 'main', '/work/main', AT);
    service.db.prepare(INSERT_PROJECT).run('p1', 'w1', 'alpha', 'AL', 'Alpha', 1, AT);
    service.db
      .prepare(INSERT_REPO)
      .run(
        'r1',
        'p1',
        '/work/alpha',
        'acme',
        'alpha',
        'git@github.com:acme/alpha.git',
        'acme-user',
        'Owner <owner@example.test>',
        '{}',
        'ok',
        null,
        'active',
        AT,
      );
    service.db
      .prepare(INSERT_TASK)
      .run(
        't1',
        'AL-1',
        'p1',
        'r1',
        'Do the thing',
        null,
        '[]',
        'feature/x',
        null,
        'develop',
        '[]',
        'PROPOSED',
        null,
        0,
        null,
        null,
        null,
        null,
        null,
        null,
        AT,
      );
  });

  after(async () => {
    await service.close();
    box.dispose();
  });

  test('status answers over the socket with the service identity', async () => {
    const status = await callService<StatusPayload>('service.status', undefined, {
      env: { NOVA_HOME: box.path('home') },
      cwd: box.root,
    });
    assert.equal(status.service.version, '9.9.9');
    assert.equal(status.service.pid, process.pid);
    assert.equal(status.service.home, box.path('home'));
    assert.equal(status.service.socket, box.path('home', 'nova.sock'));
    assert.equal(status.service.database, box.path('home', 'nova.db'));
    assert.equal(status.service.log, box.path('home', 'log', 'service.log'));
    assert.equal(status.service.schema_version, LATEST_SCHEMA_VERSION);
    assert.deepEqual(status.service.settings, { ui_port: 7478, parallel: 3, notify: false });
    assert.ok(status.service.uptime_seconds >= 0);
  });

  test('status counts every stored record', async () => {
    const status = await callService<StatusPayload>('service.status', undefined, {
      env: { NOVA_HOME: box.path('home') },
      cwd: box.root,
    });
    assert.equal(status.counts.workspaces, 1);
    assert.equal(status.counts.projects, 1);
    assert.equal(status.counts.repos, 1);
    assert.equal(status.counts.tasks, 1);
    assert.equal(status.counts.tasks_by_state.PROPOSED, 1);
    assert.equal(status.counts.runs_queued, 0);
  });

  test('status carries each repo with its account and access result', async () => {
    const status = await callService<StatusPayload>('service.status', undefined, {
      env: { NOVA_HOME: box.path('home') },
      cwd: box.root,
    });
    assert.deepEqual(status.repos, [
      {
        id: 'r1',
        path: '/work/alpha',
        owner: 'acme',
        name: 'alpha',
        account: 'acme-user',
        git_identity: 'Owner <owner@example.test>',
        status: 'active',
        access: 'ok',
        access_cause: null,
      },
    ]);
    assert.deepEqual(status.targets, []);
  });

  test('an unknown op is refused instead of guessed', async () => {
    await assert.rejects(
      callService('service.nothing', undefined, { env: { NOVA_HOME: box.path('home') }, cwd: box.root }),
      (error: unknown) => {
        assert.equal((error as { exitCode: number }).exitCode, 2);
        return true;
      },
    );
  });
});
