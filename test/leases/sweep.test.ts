import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveStateLayout } from '../../src/service/home.ts';
import { startService, type RunningService } from '../../src/service/server.ts';
import { openDatabase } from '../../src/store/db.ts';
import { loadTask } from '../../src/tasks/store.ts';
import { waitFor } from '../process/helpers.ts';
import { AT, sandbox, type Sandbox } from '../store/helpers.ts';

const HOUR = 3_600_000;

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

/** The rows a task hangs from; no clone, no config: a sweep restores a state and nothing else. */
function seedRepo(service: RunningService): void {
  service.db.prepare(INSERT_WORKSPACE).run('w1', 'main', '/work/main', AT);
  service.db.prepare(INSERT_PROJECT).run('p1', 'w1', 'app', 'TS', null, 1, AT);
  service.db
    .prepare(INSERT_REPO)
    .run('r1', 'p1', '/work/app', 'acme', 'app', 'git@github.com:acme/app.git', 'octocat', 'Owner <o@example.test>', '{}', 'ok', null, 'inactive', AT);
}

/** A claimed task whose lease runs out at `expiresAt`. */
function seedClaim(service: RunningService, key: string, priorState: string | null, expiresAt: string): void {
  service.db
    .prepare(INSERT_TASK)
    .run(
      `TK${key}`,
      key,
      'p1',
      'r1',
      'an objective',
      null,
      '[]',
      'feature/one',
      null,
      'main',
      '[]',
      'IN_PROGRESS',
      priorState,
      0,
      null,
      'a'.repeat(32),
      'claude',
      expiresAt,
      null,
      null,
      AT,
    );
}

function transitionEvents(service: RunningService, key: string): Array<Record<string, unknown>> {
  const rows = service.db
    .prepare("SELECT actor, route, data_json FROM events WHERE subject = ? AND type = 'task.transition' ORDER BY seq")
    .all(key) as Array<Record<string, unknown>>;
  return rows.map((row) => ({ actor: row['actor'], route: row['route'], ...(JSON.parse(String(row['data_json'])) as object) }));
}

test('FR-203.3 the service sweeps an expired lease on its own cycle, and stops sweeping when it stops', async () => {
  const box: Sandbox = sandbox();
  const layout = resolveStateLayout({ env: { NOVA_HOME: box.path('home') }, cwd: box.root });
  let clock = new Date('2026-12-05T00:00:00.000Z');
  const service = await startService({
    layout,
    version: '9.9.9',
    // No tool on PATH, so the access re-check of the cycle reaches nothing.
    env: { PATH: join(box.root, 'no-tools-here') },
    settings: { ui_port: 7477, parallel: 2, notify: false },
    pollIntervalMs: 200,
    now: () => clock,
  });

  try {
    seedRepo(service);
    seedClaim(service, 'TS-1', 'READY', new Date(clock.getTime() + 4 * HOUR).toISOString());

    // A live lease is left alone, cycle after cycle.
    await new Promise((resolve) => setTimeout(resolve, 450));
    assert.equal(loadTask(service.db, 'TS-1').state, 'IN_PROGRESS', 'a live lease is not swept');

    // Past its expiry the next cycle puts the task back where the claim took it from.
    clock = new Date(clock.getTime() + 5 * HOUR);
    await waitFor(() => loadTask(service.db, 'TS-1').state === 'READY', 5_000, 'the expired lease to be swept');

    const swept = loadTask(service.db, 'TS-1');
    assert.equal(swept.prior_state, null);
    assert.equal(swept.lease_id, null);
    assert.equal(swept.lease_holder, null);
    assert.equal(swept.lease_expires_at, null);
    assert.deepEqual(transitionEvents(service, 'TS-1').at(-1), {
      actor: 'service',
      route: 'service',
      reason: 'the lease expired',
      back_to: 'READY',
      from: 'IN_PROGRESS',
      to: 'READY',
      by: 'service',
    });

    // A lease that expires after the service stopped is left for the next start: the cycle
    // belongs to the service it was started with.
    seedClaim(service, 'TS-2', 'CHANGES_REQUESTED', new Date(clock.getTime() + HOUR).toISOString());
    await service.close();
    await new Promise((resolve) => setTimeout(resolve, 450));

    const after = openDatabase(layout.database);
    try {
      assert.equal(loadTask(after, 'TS-2').state, 'IN_PROGRESS', 'nothing swept after the service stopped');
      assert.equal(
        Number((after.prepare("SELECT COUNT(*) AS total FROM events WHERE subject = 'TS-2'").get() as { total?: number }).total ?? 0),
        0,
      );
    } finally {
      after.close();
    }
  } finally {
    await service.close().catch(() => undefined);
    box.dispose();
  }
});

test('FR-203.3 a task that cannot be put back is reported and the sweep goes on with the rest', async () => {
  const box: Sandbox = sandbox();
  const layout = resolveStateLayout({ env: { NOVA_HOME: box.path('home') }, cwd: box.root });
  let clock = new Date('2026-12-05T00:00:00.000Z');
  const service = await startService({
    layout,
    version: '9.9.9',
    env: { PATH: join(box.root, 'no-tools-here') },
    settings: { ui_port: 7477, parallel: 2, notify: false },
    pollIntervalMs: 100,
    now: () => clock,
  });

  try {
    seedRepo(service);
    // A claimed row with nothing recorded to go back to: it cannot be returned.
    seedClaim(service, 'TS-1', null, new Date(clock.getTime() + 4 * HOUR).toISOString());
    seedClaim(service, 'TS-2', 'CHANGES_REQUESTED', new Date(clock.getTime() + 4 * HOUR).toISOString());

    clock = new Date(clock.getTime() + 5 * HOUR);
    await waitFor(
      () => loadTask(service.db, 'TS-2').state === 'CHANGES_REQUESTED',
      5_000,
      'the task after the damaged one to be swept',
    );

    assert.equal(loadTask(service.db, 'TS-1').state, 'IN_PROGRESS', 'the damaged task is left as it is');
    assert.equal(loadTask(service.db, 'TS-1').lease_id, 'a'.repeat(32), 'with its lease row untouched');

    const log = readFileSync(layout.logFile, 'utf8');
    assert.match(log, /lease\.sweep_failed/, 'the service reports the sweep it could not finish');
    assert.match(log, /TS-1/, 'naming the task it left');
  } finally {
    await service.close().catch(() => undefined);
    box.dispose();
  }
});
