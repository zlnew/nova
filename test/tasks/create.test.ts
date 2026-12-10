import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { cloneLocks } from '../../src/runner/lock.ts';
import { bareClonePath } from '../../src/runner/paths.ts';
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
 * A `git` first on PATH that leaves one branch out of the first `calls` listings it is asked for.
 *
 * A branch that appears between the read a create makes and the push it then makes cannot be
 * timed from a test; this puts the branch on the remote before the create and hides it from the
 * reads up to the push, which is the same state the create would meet.
 */
function gitHiding(root: string, branch: string, calls: number): string {
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const bin = join(root, 'bin-git-hiding');
  mkdirSync(bin, { recursive: true });
  const mark = join(root, 'hidden-calls');
  writeFileSync(
    join(bin, 'git'),
    `#!/bin/sh
REAL=${JSON.stringify(real)}
MARK=${JSON.stringify(mark)}
LIMIT=${String(calls)}
case " $* " in
  *" ls-remote "*)
    seen=$(cat "$MARK" 2>/dev/null || echo 0)
    if [ "$seen" -lt "$LIMIT" ]; then
      echo $((seen + 1)) > "$MARK"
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

/** A `git` first on PATH that sleeps after a push has run, so a deadline can pass in it. */
function gitSlowAfterPush(root: string, seconds: string): string {
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const bin = join(root, 'bin-git-slow-push');
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, 'git'),
    `#!/bin/sh
REAL=${JSON.stringify(real)}
case " $* " in
  *" push "*)
    "$REAL" "$@"
    status=$?
    sleep ${seconds}
    exit $status
    ;;
esac
exec "$REAL" "$@"
`,
    { mode: 0o755 },
  );
  return bin;
}

/** A `git` first on PATH that sleeps before one subcommand runs, so its timeout can be seen. */
function gitSlowOn(root: string, subcommand: string, seconds: string): string {
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const bin = join(root, `bin-git-slow-${subcommand}`);
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, 'git'),
    `#!/bin/sh
REAL=${JSON.stringify(real)}
case " $* " in
  *" ${subcommand} "*) sleep ${seconds} ;;
esac
exec "$REAL" "$@"
`,
    { mode: 0o755 },
  );
  return bin;
}

/** Every ref one repository holds, as `name object`. */
function refsOf(box: TaskSandbox, path: string): string[] {
  return execFileSync('git', ['-C', path, 'for-each-ref', '--format=%(refname) %(objectname)'], {
    encoding: 'utf8',
    env: box.git.env,
  })
    .split('\n')
    .filter((line) => line !== '')
    .sort();
}

/** The refs and the fetch record of the owner's working copy, which nothing here may write. */
function workingCopyState(box: TaskSandbox): { refs: string[]; fetchHead: string } {
  const fetchHead = join(box.clone, '.git', 'FETCH_HEAD');
  return {
    refs: refsOf(box, box.clone),
    fetchHead: existsSync(fetchHead) ? readFileSync(fetchHead, 'utf8') : 'absent',
  };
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
    const bin = gitHiding(box.root, 'release/race', 2);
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

test('FR-201.3 making a branch never moves one that is already there, not even one Nova made', async () => {
  const box = taskSandbox();
  try {
    // A first create made the branch at the default branch's tip, and a later push of nova's
    // moved it on to a commit the default branch does not hold.
    await box.create({ target: 'release/9', create_target: true });
    assert.equal(remoteTip(box, 'release/9'), box.main);
    execFileSync('git', ['-C', join(box.remotes, 'app.git'), 'update-ref', 'refs/heads/release/9', box.feature], {
      env: box.git.env,
    });
    box.db
      .prepare(
        "INSERT INTO pushes (id, repo_id, branch, sha, created_branch, state, created_at) VALUES (?, ?, 'release/9', ?, 1, 'done', ?)",
      )
      .run('PU0000000000000000000000', box.repoId, box.feature, box.now.toISOString());

    // The read this create makes does not see the branch, so it meets it at the push, where a
    // branch that is behind the default branch's tip would be a rewind.
    const bin = gitHiding(box.root, 'release/9', 1);
    const task = await box.create({
      source: 'feature/two',
      target: 'release/9',
      create_target: true,
      git: { env: { ...box.git.env, PATH: `${bin}:${String(box.git.env['PATH'])}` }, timeoutMs: 30_000 },
    });
    assert.equal(task.target, 'release/9');
    assert.equal(remoteTip(box, 'release/9'), box.feature, 'the branch stays where the work put it');

    // Only the first create is recorded as a push nova made of that branch.
    const done = box.db
      .prepare("SELECT COUNT(*) AS total FROM pushes WHERE branch = 'release/9' AND state = 'done' AND created_branch = 1")
      .get() as { total?: number };
    assert.equal(Number(done.total ?? 0), 2, 'the create added no row of its own');
  } finally {
    box.close();
  }
});

test('FR-201.3 a branch somebody else made that is older than the default tip is not moved by a create', async () => {
  const box = taskSandbox();
  try {
    // The default branch moved on, so a branch made from it earlier is behind the tip a create
    // would start at.
    execFileSync(
      'git',
      ['-C', box.clone, '-c', 'user.name=Owner', '-c', 'user.email=owner@example.com', 'commit', '--quiet', '--allow-empty', '-m', 'the default branch moved'],
      { env: box.git.env },
    );
    execFileSync('git', ['-C', box.clone, 'push', '--quiet', join(box.remotes, 'app.git'), 'main:main'], {
      env: box.git.env,
    });
    const older = box.main;
    execFileSync('git', ['-C', join(box.remotes, 'app.git'), 'update-ref', 'refs/heads/release/old', older], {
      env: box.git.env,
    });

    const bin = gitHiding(box.root, 'release/old', 2);
    const task = await box.create({
      source: 'feature/two',
      target: 'release/old',
      create_target: true,
      git: { env: { ...box.git.env, PATH: `${bin}:${String(box.git.env['PATH'])}` }, timeoutMs: 30_000 },
    });
    assert.equal(task.target, 'release/old');
    assert.equal(remoteTip(box, 'release/old'), older, 'a branch that is behind is not moved forward either');
  } finally {
    box.close();
  }
});

test('FR-201.3 a target the approved config protects is still a branch a task may merge into', async () => {
  const box = taskSandbox();
  try {
    box.approveConfig({ protected_sources: ['release/*'] });

    // The list closes a branch as a task's own source, and only as that.
    await assert.rejects(box.create({ source: 'release/9', target: 'main' }), isRefused);

    const task = await box.create({ target: 'release/9', create_target: true });
    assert.equal(task.target, 'release/9');
    assert.equal(remoteTip(box, 'release/9'), box.main, 'the protected name is made like any other target');
  } finally {
    box.close();
  }
});

test('FR-201.3 a branch is made from the service clone, so a pushurl in the working copy changes nothing', async () => {
  const box = taskSandbox();
  try {
    // The owner's working copy would push to this one, if a create pushed from that copy.
    const decoy = join(box.root, 'decoy.git');
    execFileSync('git', ['init', '--quiet', '--bare', decoy], { env: box.git.env });
    execFileSync('git', ['-C', box.clone, 'remote', 'set-url', '--push', 'origin', decoy], { env: box.git.env });
    const before = workingCopyState(box);

    await box.create({ target: 'release/9', create_target: true });

    assert.equal(remoteTip(box, 'release/9'), box.main, 'the branch is on the remote the repo names');
    assert.deepEqual(refsOf(box, decoy), [], 'nothing reached the url the working copy pushes to');
    assert.deepEqual(workingCopyState(box), before, 'the working copy is only ever read');
  } finally {
    box.close();
  }
});

test('FR-201.3 a deadline that passes while the branch is pushed still leaves the task written', async () => {
  const box = taskSandbox();
  try {
    const bin = gitSlowAfterPush(box.root, '2');
    const deadline = Date.now() + 1_500;
    const task = await box.create({
      target: 'release/9',
      create_target: true,
      deadline,
      git: { env: { ...box.git.env, PATH: `${bin}:${String(box.git.env['PATH'])}` }, timeoutMs: 30_000 },
    });
    assert.ok(Date.now() > deadline, 'the deadline passed before the task was written');
    assert.equal(task.target, 'release/9');
    assert.equal(task.state, 'READY');
    assert.equal(remoteTip(box, 'release/9'), box.main, 'the branch is there, so the task is too');
  } finally {
    box.close();
  }
});

test('FR-201.3 the reads before a branch is made take only the time the caller has left', async () => {
  const box = taskSandbox();
  try {
    // The remote takes 2 s to answer, and the caller has 120 ms left: the read is cut at the
    // deadline rather than run to its end and thrown away.
    const bin = gitSlowOn(box.root, 'ls-remote', '2');
    const deadline = Date.now() + 120;
    const started = Date.now();
    await assert.rejects(
      box.create({
        target: 'release/9',
        create_target: true,
        deadline,
        git: { env: { ...box.git.env, PATH: `${bin}:${String(box.git.env['PATH'])}` }, timeoutMs: 30_000 },
      }),
      (error: unknown) => {
        assert.equal((error as { exitCode?: number }).exitCode, 5, 'the caller gave up, and is answered as it would answer itself');
        assert.match((error as Error).message, /gave up before the remote answered/);
        return true;
      },
    );
    assert.ok(Date.now() - started < 1500, `the read was not run to its end (${String(Date.now() - started)} ms)`);
    assert.equal(remoteHas(box, 'release/9'), false, 'no branch is left behind');
    assert.equal(count(box.db, 'tasks'), 0);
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

/** Where the service keeps its clone of the sandbox's one repository. */
function serviceClone(box: TaskSandbox): string {
  const repo = box.db.prepare('SELECT id FROM repos').get() as { id: string };
  return bareClonePath(box.clones, repo.id);
}

test('FR-201.3 making a branch takes its turn on the service clone, as a run and a submission do', async () => {
  const box = taskSandbox();
  try {
    const clone = serviceClone(box);
    let release = (): void => {};
    const holding = cloneLocks.withClone(clone, () => new Promise<void>((resolve) => (release = resolve)));
    const creating = box.create({ target: 'release/9', create_target: true });
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(existsSync(clone), false, 'the clone is not touched while another call holds it');
    release();
    await Promise.all([holding, creating]);
    assert.equal(remoteTip(box, 'release/9'), box.main);
  } finally {
    box.close();
  }
});

test('FR-201.3 creates that arrive together on a repository with no service clone yet all make their branch', async () => {
  const box = taskSandbox();
  try {
    const targets = ['release/1', 'release/2', 'release/3'];
    await Promise.all(targets.map((target, index) => box.create({ target, source: `feature/n${String(index)}`, create_target: true })));
    for (const target of targets) assert.equal(remoteTip(box, target), box.main);
  } finally {
    box.close();
  }
});

test('FR-201.3 the first service clone is finished even when the caller gives up, so asking again works', async () => {
  const box = taskSandbox();
  try {
    const bin = gitSlowOn(box.root, 'clone', '1');
    const env = { ...box.git.env, PATH: `${bin}:${String(box.git.env['PATH'])}` };
    await assert.rejects(
      box.create({ target: 'release/9', create_target: true, deadline: Date.now() + 700, git: { env, timeoutMs: 30_000 } }),
    );
    assert.equal(existsSync(join(serviceClone(box), 'HEAD')), true, 'the clone was not cut short');
    assert.equal(remoteHas(box, 'release/9'), false, 'a caller that gave up gets no branch');
    await box.create({ target: 'release/9', create_target: true });
    assert.equal(remoteTip(box, 'release/9'), box.main);
  } finally {
    box.close();
  }
});
