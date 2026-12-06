import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { CONFIG_APPROVE_KIND } from '../../src/config/names.ts';
import { commitDecision, prepareDecision } from '../../src/decisions/challenge.ts';
import { createRunPool, claimRun, type RunPool, type RunPoolOptions } from '../../src/runner/queue.ts';
import type { StateLayout } from '../../src/service/home.ts';
import { SPEC_APPROVE_KIND } from '../../src/specs/names.ts';
import { createBlobStore } from '../../src/store/blobs.ts';
import { createTask } from '../../src/tasks/create.ts';
import { claimTask } from '../../src/tasks/leases.ts';
import { loadTask } from '../../src/tasks/store.ts';
import { submitTask } from '../../src/tasks/submit.ts';
import { waitFor } from '../process/helpers.ts';
import { memoryLogger, type MemoryLogger } from '../service/helpers.ts';
import { commitIn, layoutOfBox, submitWork } from '../submit/helpers.ts';
import { SPEC_PATH, SPEC_TEXT, WORKSPACE_ID, configText, taskSandbox, type TaskSandbox } from '../tasks/helpers.ts';
import type { SubmittedTask } from '../submit/helpers.ts';

/** A connection whose statements matching `fail` throw, as a store that cannot write does. */
function damaged(db: DatabaseSync, fail: (sql: string) => boolean): DatabaseSync {
  return new Proxy(db, {
    get(target, property) {
      const value = Reflect.get(target, property, target) as unknown;
      if (typeof value !== 'function') return value;
      if (property === 'prepare') {
        return (sql: string): unknown => {
          if (fail(sql)) throw new Error('the store refused the statement');
          return target.prepare(sql);
        };
      }
      return (value as (...args: unknown[]) => unknown).bind(target);
    },
  }) as DatabaseSync;
}

function poolOf(box: TaskSandbox, log: MemoryLogger, options: { db?: DatabaseSync; layout?: StateLayout } = {}): RunPool {
  return createRunPool({
    db: options.db ?? box.db,
    log,
    layout: options.layout ?? layoutOfBox(box),
    blobs: createBlobStore(box.blobsRoot),
    env: box.git.env,
    parallel: 1,
    decisions: box.env,
  } satisfies RunPoolOptions);
}

/** The one run the submission queued. */
function onlyRun(box: TaskSandbox): Record<string, unknown> {
  const row = box.db.prepare('SELECT * FROM runs ORDER BY rowid DESC LIMIT 1').get();
  assert.ok(row !== undefined, 'a run was queued');
  return row as Record<string, unknown>;
}

function runState(box: TaskSandbox): unknown {
  return onlyRun(box)['state'];
}

/** Starts a pool, waits for the run to settle, and stops it again. */
async function settled(box: TaskSandbox, submitted: SubmittedTask, pool: RunPool): Promise<void> {
  pool.start();
  try {
    await waitFor(
      () => {
        const state = runState(box);
        return state !== 'queued' && state !== 'running';
      },
      30_000,
      `the run of ${submitted.task.key} to settle`,
    );
  } finally {
    await pool.stop();
  }
}

test('a run whose verification throws is settled, and its task is not left VERIFYING', async () => {
  const box = taskSandbox();
  try {
    const submitted = await submitWork(box);
    // The run folder cannot be made, so the run throws before it reaches a merge result.
    const blocked = join(box.root, 'not-a-directory');
    writeFileSync(blocked, 'x\n');
    const log = memoryLogger();

    await settled(box, submitted, poolOf(box, log, { layout: { ...layoutOfBox(box), runs: blocked } }));

    assert.equal(runState(box), 'interrupted');
    assert.equal(loadTask(box.db, submitted.task.key).state, 'SUBMITTED', 'the task is free for the next run');
    assert.equal(
      log.entries.filter((entry) => entry.event === 'run.failed').length,
      1,
      'the problem is still logged',
    );
  } finally {
    box.close();
  }
});

test('a run whose evidence cannot be written is settled, and its task is not left VERIFYING', async () => {
  const box = taskSandbox();
  try {
    const submitted = await submitWork(box);
    const log = memoryLogger();
    const db = damaged(box.db, (sql) => sql.includes('INSERT INTO evidence'));

    await settled(box, submitted, poolOf(box, log, { db }));

    assert.equal(runState(box), 'interrupted');
    assert.equal(loadTask(box.db, submitted.task.key).state, 'SUBMITTED');
    assert.equal(
      log.entries.filter((entry) => entry.event === 'run.settle_failed').length,
      1,
      'the problem is still logged',
    );
    assert.equal(
      box.db.prepare('SELECT COUNT(*) AS count FROM evidence').get()?.['count'],
      0,
      'a run whose evidence did not land records no verdict',
    );
  } finally {
    box.close();
  }
});

test('a fallback that fails too is logged, and the pool keeps working', async () => {
  const box = taskSandbox();
  try {
    const submitted = await submitWork(box);
    const log = memoryLogger();
    const db = damaged(
      box.db,
      (sql) => sql.includes('INSERT INTO evidence') || sql.includes("SET state = 'interrupted'"),
    );

    const pool = poolOf(box, log, { db });
    pool.start();
    try {
      await waitFor(
        () => log.entries.some((entry) => entry.event === 'run.settle_failed'),
        30_000,
        'the run to fail to settle',
      );
      await waitFor(
        () => log.entries.some((entry) => entry.event === 'run.abandon_failed'),
        30_000,
        'the fallback to be logged',
      );
      // The worker is still taking work: the pool was not taken down by the failing write.
      assert.equal(runState(box), 'running', 'the run a broken store could not settle is left for a restart');
    } finally {
      await pool.stop();
    }
    assert.equal(loadTask(box.db, submitted.task.key).state, 'VERIFYING');
  } finally {
    box.close();
  }
});

const OTHER_REPO = 'RP000000000000000000000B';
const OTHER_PROJECT = 'PJ000000000000000000000B';
const OTHER_PREFIX = 'OTH';

/** The second repo's own owner copy: a local clone of the first, with a config of its own. */
function otherClone(box: TaskSandbox): string {
  return join(box.root, 'clones', 'other');
}

/** Commits `files` in one owner copy and answers the commit id. */
function commitAt(box: TaskSandbox, clone: string, files: Record<string, string>): string {
  for (const [path, text] of Object.entries(files)) {
    const full = join(clone, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
  const git = (args: readonly string[]): string =>
    execFileSync('git', [...args], { cwd: clone, env: box.git.env, encoding: 'utf8' });
  git(['add', '-A']);
  git(['-c', 'user.name=Agent', '-c', 'user.email=agent@example.test', 'commit', '--quiet', '--message', 'work']);
  return git(['rev-parse', 'HEAD']).trim();
}

/** Registers a second repo with its own owner copy, and a config of its own approved. */
function registerOtherRepo(box: TaskSandbox): void {
  const clone = otherClone(box);
  execFileSync('git', ['clone', '--quiet', box.clone, clone], { env: box.git.env, stdio: 'ignore' });
  const at = box.now.toISOString();
  // A project of its own: requirement ids are unique per project, and the first project's
  // approved spec already declares the one the first task cites.
  box.db
    .prepare('INSERT INTO projects (id, workspace_id, slug, prefix, title, next_seq, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(OTHER_PROJECT, WORKSPACE_ID, 'other', OTHER_PREFIX, null, 1, at);
  box.db
    .prepare(
      `INSERT INTO repos (id, project_id, local_path, gh_owner, gh_name, remote_url, account, git_identity,
                          rights_json, access, access_cause, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      OTHER_REPO,
      OTHER_PROJECT,
      clone,
      'acme',
      'other',
      'git@github.com:acme/other.git',
      'octocat',
      'octocat <octocat@example.com>',
      JSON.stringify({ admin: false, push: true, pull: true }),
      'ok',
      null,
      'inactive',
      at,
    );

  // A different text, so its approved bytes are a different blob from the first repo's.
  writeFileSync(join(clone, 'nova.yaml'), configText({ lease_hours: 5 }));
  const prepared = prepareDecision(
    box.kinds,
    box.db,
    { kind: CONFIG_APPROVE_KIND, subject: OTHER_REPO, now: box.now },
    box.env,
  );
  commitDecision(
    box.kinds,
    box.db,
    { challenge_id: prepared.challenge_id, route: 'terminal', typed: prepared.digest, now: box.now },
    box.env,
  );

  // The task cites FR-101, which the second project needs declared in a spec of its own.
  const specFile = join(clone, SPEC_PATH);
  mkdirSync(dirname(specFile), { recursive: true });
  writeFileSync(specFile, SPEC_TEXT);
  const spec = prepareDecision(
    box.kinds,
    box.db,
    { kind: SPEC_APPROVE_KIND, subject: OTHER_REPO, input: { path: SPEC_PATH }, now: box.now },
    box.env,
  );
  commitDecision(
    box.kinds,
    box.db,
    { challenge_id: spec.challenge_id, route: 'terminal', typed: spec.digest, now: box.now },
    box.env,
  );
}

/** Claims a task of `repo`, commits `files` in that repo's owner copy, and submits the commit. */
async function submitFor(
  box: TaskSandbox,
  repo: string,
  clone: string,
  files: Record<string, string>,
  reqIds: readonly string[] = ['FR-101'],
): Promise<{ commit: string }> {
  const task = await createTask(box.db, {
    repo,
    cwd: clone,
    objective: 'add a widget',
    req_ids: [...reqIds],
    source: 'feature/one',
    target: 'main',
    actor: 'owner',
    route: 'terminal',
    now: box.now,
    env: box.env,
    git: box.git,
  });
  const claimed = claimTask(box.db, { key: task.key, agent: 'claude', fallback_agent: 'nova', route: 'mcp', env: box.env });
  const commit = clone === box.clone ? commitIn(box, files) : commitAt(box, clone, files);
  await submitTask(box.db, {
    key: task.key,
    lease_id: claimed.lease_id,
    commit,
    route: 'mcp',
    env: box.env,
    layout: layoutOfBox(box),
    git: box.git,
  });
  return { commit };
}

test('a run whose approved config cannot be read does not block the rest of the queue', async () => {
  const box = taskSandbox();
  try {
    registerOtherRepo(box);
    await submitFor(box, box.repoId, box.clone, { 'src/first.ts': 'export const first = 1;\n' });
    const second = await submitFor(box, OTHER_REPO, otherClone(box), { 'src/second.ts': 'export const second = 1;\n' });

    // The bytes of the first repo's approved config are gone from the store.
    const approved = box.db
      .prepare("SELECT digest FROM config_versions WHERE repo_id = ? AND status = 'approved'")
      .get(box.repoId) as { digest: string };
    rmSync(createBlobStore(box.blobsRoot).path(approved.digest), { force: true });

    const problems: string[] = [];
    const claimed = claimRun(box.db, {
      now: new Date(),
      env: box.env,
      onProblem: (cause) => problems.push(cause),
    });
    assert.ok(claimed !== null, 'the healthy run behind the damaged one is still claimed');
    assert.equal(claimed.run.head, second.commit);
    assert.equal(problems.length, 1, 'the damaged run is reported');
    assert.match(String(problems[0]), /cannot be read/);

    const queued = box.db.prepare("SELECT COUNT(*) AS count FROM runs WHERE state = 'queued'").get()?.['count'];
    assert.equal(queued, 0, 'the run that cannot be read was settled rather than left in front of the queue');
  } finally {
    box.close();
  }
});
