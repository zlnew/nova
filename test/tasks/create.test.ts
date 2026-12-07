import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { branchProblem } from '../../src/tasks/create.ts';
import { loadTask } from '../../src/tasks/store.ts';
import { transition } from '../../src/tasks/states.ts';
import { TASK_APPROVE_KIND } from '../../src/tasks/names.ts';
import { isRefused } from '../specs/helpers.ts';
import { taskSandbox, type TaskSandbox } from './helpers.ts';

function count(db: DatabaseSync, table: string): number {
  return Number((db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get() as { total?: number }).total ?? 0);
}

/** The tip one branch holds on the bare remote the sandbox pushes to. */
function remoteTip(box: TaskSandbox, branch: string): string {
  return execFileSync('git', ['-C', join(box.remotes, 'app.git'), 'rev-parse', `refs/heads/${branch}`], {
    encoding: 'utf8',
    env: box.git.env,
  }).trim();
}

function remoteHas(box: TaskSandbox, branch: string): boolean {
  try {
    return remoteTip(box, branch) !== '';
  } catch {
    return false;
  }
}

/**
 * A `git` first on PATH that leaves one branch out of the first `ls-remote` it is asked for.
 *
 * A branch that appears between the read a create makes and the push it then makes cannot be
 * timed from a test; this puts the branch on the remote before the create and hides it from
 * that one read, which is the same state the create would meet.
 */
function gitHidingOnce(root: string, branch: string): string {
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const bin = join(root, 'bin-git-once');
  mkdirSync(bin, { recursive: true });
  const mark = join(root, 'hidden-once');
  writeFileSync(
    join(bin, 'git'),
    `#!/bin/sh
REAL=${JSON.stringify(real)}
MARK=${JSON.stringify(mark)}
case " $* " in
  *" ls-remote "*)
    if [ ! -e "$MARK" ]; then
      : > "$MARK"
      "$REAL" "$@" | grep -v ${JSON.stringify(`refs/heads/${branch}$`)}
      exit 0
    fi
    ;;
esac
exec "$REAL" "$@"
`,
    { mode: 0o755 },
  );
  return bin;
}

test('FR-201.1 a task citing only approved requirement ids is READY at once, with its source tip recorded', async () => {
  const box = taskSandbox();
  try {
    const task = await box.create();
    assert.equal(task.state, 'READY');
    assert.equal(task.source_base, box.feature, 'the tip of the source branch when it existed');
    assert.deepEqual([...task.req_ids], ['FR-101']);
    assert.equal(task.maintenance_reason, null);
    assert.equal(task.target, 'main');

    // A source branch the remote does not have is not an error: it is a task starting from nothing.
    const fresh = await box.create({ source: 'feature/two' });
    assert.equal(fresh.state, 'READY');
    assert.equal(fresh.source_base, null);

    // Keys come from the project's prefix and sequence, one per task.
    assert.deepEqual([task.key, fresh.key], ['APP-1', 'APP-2']);
  } finally {
    box.close();
  }
});

test('FR-201.1 a task becomes READY as soon as its dependencies have COMPLETED', async () => {
  const box = taskSandbox();
  try {
    const first = await box.create();
    const second = await box.create({ objective: 'the dependent task', depends_on: [first.key] });

    assert.equal(first.state, 'READY');
    assert.equal(second.state, 'PROPOSED', 'a dependency that has not completed keeps it PROPOSED');
    assert.equal(Number(box.db.prepare('SELECT COUNT(*) AS total FROM task_deps').get()?.['total'] ?? 0), 1);

    const at = new Date('2026-12-05T01:00:00.000Z');
    const agent = { actor: 'agent:pi', route: 'mcp' as const };
    transition(box.db, { key: first.key, to: 'IN_PROGRESS', by: 'agent', now: at, ...agent });
    transition(box.db, { key: first.key, to: 'SUBMITTED', by: 'agent', now: at, ...agent });
    transition(box.db, { key: first.key, to: 'VERIFYING', by: 'service', actor: 'service', route: 'service', now: at });
    transition(box.db, { key: first.key, to: 'VERIFIED', by: 'service', actor: 'service', route: 'service', now: at });
    assert.equal(loadTask(box.db, second.key).state, 'PROPOSED', 'still waiting: nothing completed yet');

    transition(box.db, { key: first.key, to: 'COMPLETED', by: 'service', actor: 'service', route: 'service', now: at });
    assert.equal(loadTask(box.db, second.key).state, 'READY', 'the dependency completed, so it may start');

    // The settle is a transition of the table like any other, recorded as one.
    const events = box.db
      .prepare("SELECT data_json FROM events WHERE subject = ? AND type = 'task.transition' ORDER BY seq")
      .all(second.key) as Array<{ data_json: string }>;
    assert.deepEqual(
      events.map((event) => JSON.parse(event.data_json)),
      [
        { by: 'owner', from: null, to: 'PROPOSED' },
        { by: 'service', from: 'PROPOSED', to: 'READY', reason: `dependency ${first.key} completed` },
      ],
    );
  } finally {
    box.close();
  }
});

test('FR-201.2 a task with a maintenance reason stays PROPOSED until the owner approves it', async () => {
  const box = taskSandbox();
  try {
    const task = await box.create({ req_ids: [], maintenance_reason: 'upgrade the parser' });
    assert.equal(task.state, 'PROPOSED');
    assert.deepEqual([...task.req_ids], []);
    assert.equal(task.maintenance_reason, 'upgrade the parser');

    box.decide(TASK_APPROVE_KIND, task.key);

    const approved = loadTask(box.db, task.key);
    assert.equal(approved.state, 'READY');
    assert.notEqual(approved.approved_decision_id, null);

    // An approved maintenance task still waits for its dependencies.
    const dependent = await box.create({ req_ids: [], maintenance_reason: 'follow-up', depends_on: [task.key] });
    assert.equal(dependent.state, 'PROPOSED');
    box.decide(TASK_APPROVE_KIND, dependent.key);
    assert.equal(loadTask(box.db, dependent.key).state, 'PROPOSED', 'approval does not skip a dependency');
  } finally {
    box.close();
  }
});

test('FR-201.3 an unknown project, repo, requirement id or target branch is refused with the field named', async () => {
  const box = taskSandbox();
  try {
    const cases: Array<[string, Record<string, unknown>, RegExp]> = [
      ['project', { project: 'ghost' }, /--project ghost/],
      ['repo', { repo: `${box.root}/nowhere` }, /--repo /],
      ['requirement id', { req_ids: ['FR-999.9'] }, /--req FR-999\.9/],
      ['target', { target: 'release/9' }, /--target release\/9/],
    ];

    const eventsBefore = count(box.db, 'events');
    for (const [label, input, pattern] of cases) {
      await assert.rejects(box.create(input), (error: unknown) => {
        assert.ok(isRefused(error), `${label} must be refused with exit 4`);
        assert.match((error as Error).message, pattern, `${label} refusal names the field`);
        return true;
      });
      assert.equal(count(box.db, 'tasks'), 0, `${label}: nothing is written`);
      assert.equal(count(box.db, 'events'), eventsBefore, `${label}: no event is written`);
    }

    await assert.rejects(box.create({ depends_on: ['APP-404'] }), (error: unknown) => {
      assert.ok(isRefused(error));
      assert.match((error as Error).message, /--depends-on APP-404/);
      return true;
    });
  } finally {
    box.close();
  }
});

test('FR-201.3 a target branch the remote does not have is refused when the task does not ask for it', async () => {
  const box = taskSandbox();
  try {
    await assert.rejects(box.create({ target: 'release/9' }), (error: unknown) => {
      assert.ok(isRefused(error), 'an unknown target is refused with exit 4');
      assert.match((error as Error).message, /--target release\/9 is not a branch on the remote of acme\/app/);
      return true;
    });
    assert.equal(count(box.db, 'tasks'), 0, 'nothing is written');
    assert.equal(remoteHas(box, 'release/9'), false, 'a refused task leaves no branch behind');
    assert.equal(count(box.db, 'pushes'), 0);
  } finally {
    box.close();
  }
});

test('FR-201.3 a task that asks for its target to be created has it made from the default branch', async () => {
  const box = taskSandbox();
  try {
    const task = await box.create({ target: 'release/9', create_target: true });
    assert.equal(task.state, 'READY');
    assert.equal(task.target, 'release/9');
    assert.equal(task.source_base, box.feature, 'the source tip is still read as it was');
    assert.equal(remoteTip(box, 'release/9'), remoteTip(box, 'main'), 'made at the default branch tip');
    assert.equal(remoteTip(box, 'release/9'), box.main);

    // The push is recorded as the one that made the branch, so a later task on it is not
    // treated as working on somebody else's branch.
    const rows = box.db.prepare('SELECT branch, sha, created_branch, state FROM pushes ORDER BY rowid').all() as Array<
      Record<string, unknown>
    >;
    assert.deepEqual(
      rows.map((row) => [row['branch'], row['sha'], Number(row['created_branch']), row['state']]),
      [['release/9', box.main, 1, 'done']],
    );
  } finally {
    box.close();
  }
});

test('FR-201.3 a target the remote already has is used as it is, even when the task asks for it', async () => {
  const box = taskSandbox();
  try {
    const task = await box.create({ source: 'feature/two', target: 'feature/one', create_target: true });
    assert.equal(task.target, 'feature/one');
    assert.equal(remoteTip(box, 'feature/one'), box.feature, 'the branch is not overwritten');
    assert.equal(count(box.db, 'pushes'), 0, 'nothing is pushed when there is nothing to create');
  } finally {
    box.close();
  }
});

test('FR-201.3 a target branch that appears while the task is created is used, never overwritten', async () => {
  const box = taskSandbox();
  try {
    // Somebody else made the branch of their own work, and the read the create makes does not
    // see it; the create meets it when it pushes.
    execFileSync('git', ['-C', join(box.remotes, 'app.git'), 'update-ref', 'refs/heads/release/race', box.feature], {
      env: box.git.env,
    });
    const bin = gitHidingOnce(box.root, 'release/race');
    const task = await box.create({
      target: 'release/race',
      create_target: true,
      git: { env: { ...box.git.env, PATH: `${bin}:${String(box.git.env['PATH'])}` }, timeoutMs: 30_000 },
    });
    assert.equal(task.target, 'release/race');
    assert.equal(remoteTip(box, 'release/race'), box.feature, 'the branch somebody else made is left as it was');
    assert.equal(
      Number((box.db.prepare("SELECT COUNT(*) AS total FROM pushes WHERE state = 'done'").get() as { total?: number }).total ?? 0),
      0,
      'nothing attempted here is recorded as a push nova made',
    );
  } finally {
    box.close();
  }
});

test('FR-201.3 a target branch that cannot be created leaves no task behind and says why', async () => {
  const box = taskSandbox();
  try {
    // The remote refuses every push, which is what a repository that does not accept new
    // branches answers.
    const hooks = join(box.remotes, 'app.git', 'hooks');
    mkdirSync(hooks, { recursive: true });
    writeFileSync(join(hooks, 'pre-receive'), '#!/bin/sh\necho "this remote takes no new branch" >&2\nexit 1\n');
    chmodSync(join(hooks, 'pre-receive'), 0o755);

    await assert.rejects(box.create({ target: 'release/9', create_target: true }), (error: unknown) => {
      assert.ok(isRefused(error));
      assert.match((error as Error).message, /--target release\/9/);
      assert.match((error as Error).message, /this remote takes no new branch/);
      return true;
    });
    assert.equal(count(box.db, 'tasks'), 0, 'no task is created when the branch could not be');
    assert.equal(remoteHas(box, 'release/9'), false);
  } finally {
    box.close();
  }
});

test('FR-201.3 asking for the target to be created does not make an invalid branch name acceptable', async () => {
  const box = taskSandbox();
  try {
    for (const target of ['release/../9', 'x.lock', 'a b', 'HEAD']) {
      await assert.rejects(box.create({ target, create_target: true }), (error: unknown) => {
        assert.ok(isRefused(error), `${target} must be refused`);
        assert.match((error as Error).message, /--target /);
        return true;
      });
    }
    assert.equal(count(box.db, 'tasks'), 0);
    assert.equal(count(box.db, 'pushes'), 0);
  } finally {
    box.close();
  }
});

test('FR-201.4 allowed paths outside the profile its rule names are refused', async () => {
  const box = taskSandbox();
  try {
    // The first matching rule sends narrow/* to the narrow profile, which allows src/core/** only.
    const refused = await box.create({ source: 'narrow/one', allowed_paths: ['src/**'] }).then(
      (task) => task,
      (error: unknown) => error,
    );
    assert.ok(isRefused(refused), 'a path the profile does not allow is refused');
    assert.match((refused as Error).message, /--allow src\/\*\*/);
    assert.match((refused as Error).message, /narrow/);

    const inside = await box.create({ source: 'narrow/one', allowed_paths: ['src/core/**', 'src/core/db.ts'] });
    assert.deepEqual([...inside.allowed_paths], ['src/core/**', 'src/core/db.ts']);

    // feature/* gets the standard profile, which allows src/** and docs/**.
    await assert.rejects(box.create({ allowed_paths: ['lib/**'] }), isRefused);
    assert.deepEqual([...(await box.create({ allowed_paths: ['docs/**'] })).allowed_paths], ['docs/**']);

    // A profile that restricts nothing admits any repo-relative path.
    const free = await box.create({ source: 'free/one', allowed_paths: ['tools/**'] });
    assert.deepEqual([...free.allowed_paths], ['tools/**']);
  } finally {
    box.close();
  }
});

test('FR-201.4 a path that climbs out of the repo is refused before any profile is asked', async () => {
  const box = taskSandbox();
  try {
    await assert.rejects(box.create({ allowed_paths: ['../etc/**'] }), isRefused);
    await assert.rejects(box.create({ allowed_paths: ['/etc/**'] }), isRefused);
    assert.equal(count(box.db, 'tasks'), 0);
  } finally {
    box.close();
  }
});

test('FR-202.2 creating a task records the transition from no state with its actor and route', async () => {
  const box = taskSandbox();
  try {
    const task = await box.create({ actor: 'agent:nova', route: 'mcp', req_ids: [], maintenance_reason: 'a reason' });
    const row = box.db
      .prepare("SELECT actor, route, type, subject, at, data_json FROM events WHERE type = 'task.transition'")
      .get() as Record<string, string>;
    assert.deepEqual(
      { actor: row['actor'], route: row['route'], type: row['type'], subject: row['subject'], data: JSON.parse(String(row['data_json'])) },
      {
        actor: 'agent:nova',
        route: 'mcp',
        type: 'task.transition',
        subject: task.key,
        data: { by: 'agent', from: null, to: 'PROPOSED' },
      },
    );
    assert.equal(row['at'], box.now.toISOString());
  } finally {
    box.close();
  }
});

/** The three profiles the sandbox config declares, with the standard one's paths replaced. */
function profilesWith(standard: readonly string[]): Record<string, unknown> {
  return {
    standard: { checks: [], owner_review: false, allowed_paths: [...standard] },
    narrow: { checks: [], owner_review: false, allowed_paths: ['src/core/**'] },
    open: { checks: [], owner_review: false },
  };
}

test('FR-201.4 a task glob is accepted only when a profile glob matches every path it can match', async () => {
  const box = taskSandbox();
  try {
    const cases: ReadonlyArray<readonly [allowed: readonly string[], task: string, accepted: boolean]> = [
      // A `**` in the task glob needs one in the profile.
      [['src/*'], 'src/**', false],
      // A `*` needs `*` or `**`: one character is not one run of them.
      [['src/?'], 'src/*', false],
      // A `**` in the task glob crosses a folder the profile glob cannot.
      [['docs/*.md'], 'docs/**.md', false],
      [['docs/*.md'], 'docs/a/b.md', false],
      [['src/core/*'], 'src/core/**', false],
      // Equal globs, and a task that only narrows.
      [['src/*'], 'src/*', true],
      [['src/**'], 'src/core/db.ts', true],
      [['src/**'], 'src/*.ts', true],
      [['src/**'], 'src/core/**', true],
      [['src/?'], 'src/a', true],
      [['docs/*.md'], 'docs/a.md', true],
    ];

    for (const [allowed, task, accepted] of cases) {
      box.approveConfig({ profiles: profilesWith(allowed) });
      const created = await box
        .create({ allowed_paths: [task] })
        .then((result) => result)
        .catch((error: unknown) => error);
      if (accepted) {
        assert.deepEqual([...(created as { allowed_paths: readonly string[] }).allowed_paths], [task], `${allowed} allows ${task}`);
      } else {
        assert.ok(isRefused(created), `${allowed} must not allow ${task}`);
        assert.match((created as Error).message, /--allow /);
      }
    }
  } finally {
    box.close();
  }
});

test('a source or target that is not a branch name is refused, and the field is named', async () => {
  const box = taskSandbox();
  try {
    for (const [field, input] of [
      ['source', { source: '-x' }],
      ['source', { source: 'bad name' }],
      ['source', { source: 'x.lock' }],
      ['target', { target: 'a..b' }],
      ['target', { target: 'HEAD' }],
      ['target', { target: 'x@{y}' }],
    ] as Array<[string, Record<string, unknown>]>) {
      await assert.rejects(box.create(input), (error: unknown) => {
        assert.ok(isRefused(error), `${field} ${String(input[field])} must be refused`);
        assert.match((error as Error).message, new RegExp(`--${field} `));
        return true;
      });
      assert.equal(count(box.db, 'tasks'), 0);
    }
  } finally {
    box.close();
  }
});

test('branch names are validated the way git validates them', () => {
  const names = [
    'main',
    'develop',
    'feature/x',
    'release/1.0',
    'x/y/z',
    'x-',
    'x/-y',
    'x@',
    'x@}y',
    '@',
    'refs/heads/x',
    'x/lock',
    'é/x',
    '-x',
    '.x',
    'x.lock',
    'x/y.lock',
    'x..y',
    'x.',
    'x/',
    '/x',
    'a//b',
    'x/.hidden',
    'x@{y}',
    'x@{',
    'x y',
    'x~y',
    'x^y',
    'x:y',
    'x?y',
    'x*y',
    'x[y',
    'x\\y',
    'HEAD',
    '',
  ];

  for (const name of names) {
    assert.equal(branchProblem(name) === null, gitAcceptsBranch(name), `branch name ${JSON.stringify(name)}`);
  }
});

/** What `git check-ref-format --branch` says, which is the rule a branch name has to meet. */
function gitAcceptsBranch(name: string): boolean {
  try {
    execFileSync('git', ['check-ref-format', '--branch', name], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

test('FR-201.4 more allowed globs, longer ones or ones with control characters than a path needs are refused', async () => {
  const box = taskSandbox();
  try {
    const many = Array.from({ length: 65 }, (_, index) => `src/file-${index}.ts`);
    for (const allowed_paths of [many, [`src/${'a'.repeat(253)}`], ['src/a\u0000b'], ['src/a\nb']]) {
      await assert.rejects(box.create({ allowed_paths }), isRefused);
    }
    assert.equal(count(box.db, 'tasks'), 0);
    const edge = await box.create({ allowed_paths: [`src/${'a'.repeat(252)}`] });
    assert.equal(edge.allowed_paths.length, 1);
  } finally {
    box.close();
  }
});
