import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { claimTask, releaseTask } from '../../src/tasks/leases.ts';
import { enqueueRun } from '../../src/runner/queue.ts';
import { submitTask } from '../../src/tasks/submit.ts';
import { loadTask } from '../../src/tasks/store.ts';
import { showTask } from '../../src/tasks/read.ts';
import { taskSandbox, type TaskSandbox } from '../tasks/helpers.ts';
import { annotatedTag, commitIn, detachedCommit, layoutOfBox, slowGit, submitWork, treeId } from './helpers.ts';
import { waitFor } from '../process/helpers.ts';

interface Rows {
  submissions(task: string): Array<Record<string, unknown>>;
  runs(): Array<Record<string, unknown>>;
  prs(): Array<Record<string, unknown>>;
  evidence(): Array<Record<string, unknown>>;
  events(): Array<Record<string, unknown>>;
}

function rowsOf(box: TaskSandbox): Rows {
  return {
    submissions: (task) =>
      box.db
        .prepare('SELECT * FROM submissions WHERE task_id = ?')
        .all(loadTask(box.db, task).id) as Array<Record<string, unknown>>,
    runs: () => box.db.prepare('SELECT * FROM runs ORDER BY created_at, rowid').all() as Array<Record<string, unknown>>,
    prs: () => box.db.prepare('SELECT * FROM managed_prs ORDER BY created_at, rowid').all() as Array<Record<string, unknown>>,
    evidence: () => box.db.prepare('SELECT * FROM evidence ORDER BY created_at, rowid').all() as Array<Record<string, unknown>>,
    events: () => box.db.prepare('SELECT * FROM events ORDER BY seq').all() as Array<Record<string, unknown>>,
  };
}

/** The clone a submission fetches into. */
function bareClone(box: TaskSandbox): string {
  return join(layoutOfBox(box).clones, `${box.repoId}.git`);
}

function cloneHolds(box: TaskSandbox, commit: string): boolean {
  try {
    execFileSync('git', ['cat-file', '-e', `${commit}^{commit}`], { cwd: bareClone(box), env: box.git.env });
    return true;
  } catch {
    return false;
  }
}

/** The approved config version's digest, as a queued run records it. */
function approvedDigest(box: TaskSandbox): string {
  const row = box.db.prepare("SELECT digest FROM config_versions WHERE status = 'approved'").get() as
    | { digest: string }
    | undefined;
  assert.ok(row !== undefined, 'the fixture approved a config');
  return row.digest;
}

async function claimedKey(box: TaskSandbox, agent = 'claude') {
  const task = await box.create();
  const claimed = claimTask(box.db, { key: task.key, agent, fallback_agent: 'nova', route: 'mcp', env: box.env });
  return { task, claimed };
}

test('FR-401.1 a submission fetches the commit into the clone from the owner copy and records it', async () => {
  const box = taskSandbox();
  try {
    const { task, commit, claimed } = await submitWork(box);
    const rows = rowsOf(box);

    // The commit is in the service's clone, not in the remote: nothing was pushed.
    assert.equal(cloneHolds(box, commit), true);

    const submissions = rows.submissions(task.key);
    assert.equal(submissions.length, 1);
    assert.equal(submissions[0]?.['commit_sha'], commit);
    assert.equal(submissions[0]?.['summary'], 'add the work');
    assert.equal(submissions[0]?.['agent'], 'claude');

    const runs = rows.runs();
    assert.equal(runs.length, 1);
    assert.equal(runs[0]?.['state'], 'queued');
    assert.equal(runs[0]?.['head'], commit);
    assert.equal(runs[0]?.['target_tip'], null, 'the run reads its target tip from the remote');
    assert.equal(runs[0]?.['config_digest'], approvedDigest(box));

    const prs = rows.prs();
    assert.equal(prs.length, 1);
    assert.equal(prs[0]?.['number'], null, 'no pull request number is invented');
    assert.equal(prs[0]?.['task_id'], task.id);
    assert.equal(prs[0]?.['head_sha'], commit);

    const after = loadTask(box.db, task.key);
    assert.equal(after.state, 'SUBMITTED');
    assert.equal(after.lease_id, null);
    assert.equal(after.lease_holder, null);
    assert.equal(after.lease_expires_at, null);
    assert.equal(showTask(box.db, task.key).pr, null);

    // The holder's proof is nowhere but in its own replies.
    const surfaces = JSON.stringify([rows.events(), rows.evidence(), submissions, runs, prs]);
    assert.ok(!surfaces.includes(claimed.lease_id), 'no stored row carries the lease id');
  } finally {
    box.close();
  }
});

test('FR-401.1 a commit on no branch is reachable, and an unreachable or malformed one is refused', async () => {
  const box = taskSandbox();
  try {
    const { task, claimed } = await claimedKey(box);
    const detached = detachedCommit(box, { 'src/detached.ts': 'export const detached = 1;\n' });

    const submitted = await submitTask(box.db, {
      key: task.key,
      lease_id: claimed.lease_id,
      commit: detached,
      route: 'mcp',
      env: box.env,
      layout: layoutOfBox(box),
      git: box.git,
    });
    assert.deepEqual(submitted, { state: 'SUBMITTED' });
    assert.equal(cloneHolds(box, detached), true);
  } finally {
    box.close();
  }
});

test('FR-401.1 a commit the owner copy does not hold, a short id, a ref name and a tree are refused and change nothing', async () => {
  const box = taskSandbox();
  try {
    const { task, claimed } = await claimedKey(box);
    const commit = commitIn(box, { 'src/x.ts': 'export const x = 1;\n' });
    const before = {
      submissions: box.db.prepare('SELECT COUNT(*) AS count FROM submissions').get()?.['count'],
      runs: box.db.prepare('SELECT COUNT(*) AS count FROM runs').get()?.['count'],
      prs: box.db.prepare('SELECT COUNT(*) AS count FROM managed_prs').get()?.['count'],
    };

    const cases: Array<[string, RegExp]> = [
      ['a'.repeat(40), /cannot be reached/i],
      [commit.slice(0, 12), /full commit id/i],
      ['feature/one', /full commit id/i],
      ['--upload-pack=touch /tmp/x', /full commit id/i],
      [treeId(box, commit), /cannot be reached|not a commit/i],
    ];

    for (const [commitArg, expected] of cases) {
      await assert.rejects(
        submitTask(box.db, {
          key: task.key,
          lease_id: claimed.lease_id,
          commit: commitArg,
          route: 'mcp',
          env: box.env,
          layout: layoutOfBox(box),
          git: box.git,
        }),
        expected,
        commitArg,
      );
      const after = loadTask(box.db, task.key);
      assert.equal(after.state, 'IN_PROGRESS', commitArg);
      assert.equal(after.lease_id, claimed.lease_id, 'the lease is kept');
    }

    assert.deepEqual(
      {
        submissions: box.db.prepare('SELECT COUNT(*) AS count FROM submissions').get()?.['count'],
        runs: box.db.prepare('SELECT COUNT(*) AS count FROM runs').get()?.['count'],
        prs: box.db.prepare('SELECT COUNT(*) AS count FROM managed_prs').get()?.['count'],
      },
      before,
    );
  } finally {
    box.close();
  }
});

test('FR-401.1 an annotated tag id is not a commit, so it is refused and nothing is recorded', async () => {
  const box = taskSandbox();
  try {
    const { task, claimed } = await claimedKey(box);
    const commit = commitIn(box, { 'src/x.ts': 'export const x = 1;\n' });
    const tag = annotatedTag(box, 'v1', commit);
    assert.notEqual(tag, commit, 'the tag object is an object of its own');

    await assert.rejects(
      submitTask(box.db, {
        key: task.key,
        lease_id: claimed.lease_id,
        commit: tag,
        route: 'mcp',
        env: box.env,
        layout: layoutOfBox(box),
        git: box.git,
      }),
      /not a commit/i,
    );

    const after = loadTask(box.db, task.key);
    assert.equal(after.state, 'IN_PROGRESS', 'the task is where the holder left it');
    assert.equal(after.lease_id, claimed.lease_id, 'the lease is still held');
    assert.equal(rowsOf(box).submissions(task.key).length, 0);
    assert.equal(rowsOf(box).runs().length, 0);
    assert.equal(rowsOf(box).prs().length, 0);

    // The commit the tag named is still the holder's to submit, and the tag changed nothing.
    assert.deepEqual(
      await submitTask(box.db, {
        key: task.key,
        lease_id: claimed.lease_id,
        commit,
        route: 'mcp',
        env: box.env,
        layout: layoutOfBox(box),
        git: box.git,
      }),
      { state: 'SUBMITTED' },
    );
    assert.equal(rowsOf(box).submissions(task.key)[0]?.['commit_sha'], commit);
  } finally {
    box.close();
  }
});

test('FR-401.2 a submission moves the task to SUBMITTED, queues one run, and does not wait for the checks', async () => {
  const box = taskSandbox();
  try {
    const marker = join(box.root, 'check-ran');
    box.approveConfig({
      checks: {
        unit: {
          run: `touch ${JSON.stringify(marker)}`,
          timeout_seconds: 30,
          proves: 'the check runs',
          report: 'none',
        },
      },
      profiles: {
        standard: { checks: ['unit'], owner_review: false, allowed_paths: ['**'] },
        narrow: { checks: [], owner_review: false, allowed_paths: ['src/**'] },
        open: { checks: [], owner_review: false, allowed_paths: ['**'] },
      },
    });

    const { task, claimed } = await claimedKey(box);
    const commit = commitIn(box, { 'src/a.ts': 'export const a = 1;\n' });
    const started = Date.now();
    const submitted = await submitTask(box.db, {
      key: task.key,
      lease_id: claimed.lease_id,
      commit,
      route: 'mcp',
      env: box.env,
      layout: layoutOfBox(box),
      git: box.git,
    });
    assert.deepEqual(submitted, { state: 'SUBMITTED' });
    assert.ok(Date.now() - started < 10_000);

    // The commit is queued for verification, not verified: no check ran, no evidence exists.
    assert.equal(existsSync(marker), false, 'the submission did not run the checks');
    assert.equal(rowsOf(box).evidence().length, 0);

    // The same lease cannot submit twice: one submission, one run.
    await assert.rejects(
      submitTask(box.db, {
        key: task.key,
        lease_id: claimed.lease_id,
        commit,
        route: 'mcp',
        env: box.env,
        layout: layoutOfBox(box),
        git: box.git,
      }),
      /no agent holds a lease/i,
    );
    assert.equal(rowsOf(box).submissions(task.key).length, 1);
    assert.equal(rowsOf(box).runs().length, 1);
    assert.equal(loadTask(box.db, task.key).state, 'SUBMITTED');
  } finally {
    box.close();
  }
});

test('a lease released or re-claimed while the fetch runs submits nothing and keeps its holder', async () => {
  const box = taskSandbox();
  try {
    const slow = slowGit(box.root);
    const git = { ...box.git, env: { ...box.git.env, PATH: `${slow.bin}:${box.git.env['PATH'] ?? ''}` } };
    const { task, claimed } = await claimedKey(box);
    const commit = commitIn(box, { 'src/a.ts': 'export const a = 1;\n' });

    const pending = submitTask(box.db, {
      key: task.key,
      lease_id: claimed.lease_id,
      commit,
      route: 'mcp',
      env: box.env,
      layout: layoutOfBox(box),
      git,
    });
    await waitFor(() => existsSync(slow.marker), 5_000, 'the submission to reach git');

    // The holder gives the task back while the fetch is running.
    releaseTask(box.db, { key: task.key, lease_id: claimed.lease_id, route: 'mcp', env: box.env });
    await assert.rejects(pending, (error: unknown) => {
      assert.match(String((error as Error).message), /no agent holds a lease/i);
      assert.ok(!String((error as Error).message).includes(claimed.lease_id), 'the refusal names no lease id');
      return true;
    });

    assert.equal(rowsOf(box).submissions(task.key).length, 0);
    assert.equal(rowsOf(box).runs().length, 0);
    assert.equal(rowsOf(box).prs().length, 0);
    assert.equal(loadTask(box.db, task.key).state, 'READY');

    // A fresh claim gives another holder the task; the old lease is not that holder's.
    const second = claimTask(box.db, { key: task.key, agent: 'pi', fallback_agent: 'nova', route: 'mcp', env: box.env });
    assert.notEqual(second.lease_id, claimed.lease_id);
    await assert.rejects(
      submitTask(box.db, {
        key: task.key,
        lease_id: claimed.lease_id,
        commit,
        route: 'mcp',
        env: box.env,
        layout: layoutOfBox(box),
        git: box.git,
      }),
      /not the lease held/i,
    );
    assert.equal(rowsOf(box).submissions(task.key).length, 0);
    assert.equal(loadTask(box.db, task.key).state, 'IN_PROGRESS');
    assert.equal(loadTask(box.db, task.key).lease_id, second.lease_id);
  } finally {
    box.close();
  }
});

test('a lease that runs out while the fetch runs is refused by the clock the transaction reads', async () => {
  const box = taskSandbox();
  try {
    const { task, claimed } = await claimedKey(box);
    const commit = commitIn(box, { 'src/a.ts': 'export const a = 1;\n' });
    const expires = Date.parse(claimed.expires_at);

    // The lease is live when the call starts and gone by the time the fetch is over.
    const reads: Date[] = [new Date(expires - 3_600_000), new Date(expires + 1_000)];
    const clock = (): Date => reads.shift() ?? new Date(expires + 2_000);

    await assert.rejects(
      submitTask(box.db, {
        key: task.key,
        lease_id: claimed.lease_id,
        commit,
        route: 'mcp',
        env: box.env,
        layout: layoutOfBox(box),
        git: box.git,
        clock,
      }),
      /ran out/i,
    );

    assert.equal(rowsOf(box).submissions(task.key).length, 0);
    assert.equal(rowsOf(box).runs().length, 0);
    assert.equal(rowsOf(box).prs().length, 0);
    assert.equal(loadTask(box.db, task.key).state, 'IN_PROGRESS');
  } finally {
    box.close();
  }
});

test('a newer head cancels the run that had not started', async () => {
  const box = taskSandbox();
  try {
    const { commit } = await submitWork(box);
    const pr = rowsOf(box).prs()[0];
    assert.ok(pr !== undefined);

    const newer = commitIn(box, { 'src/newer.ts': 'export const newer = 1;\n' }, 'newer work');
    enqueueRun(box.db, {
      pr_id: String(pr['id']),
      head: newer,
      config_digest: approvedDigest(box),
      now: new Date(),
    });

    const states = new Map(rowsOf(box).runs().map((run) => [String(run['head']), String(run['state'])]));
    assert.equal(states.size, 2);
    assert.equal(states.get(commit), 'cancelled', 'the head nobody wants any more is not verified');
    assert.equal(states.get(newer), 'queued');
  } finally {
    box.close();
  }
});

test('a lease that ran out while the task waited submits nothing', async () => {
  const box = taskSandbox();
  try {
    const { task, claimed } = await claimedKey(box);
    const commit = commitIn(box, { 'src/a.ts': 'export const a = 1;\n' });
    box.db
      .prepare('UPDATE tasks SET lease_expires_at = ? WHERE key = ?')
      .run(new Date(Date.now() - 60_000).toISOString(), task.key);

    await assert.rejects(
      submitTask(box.db, {
        key: task.key,
        lease_id: claimed.lease_id,
        commit,
        route: 'mcp',
        env: box.env,
        layout: layoutOfBox(box),
        git: box.git,
      }),
      /ran out/i,
    );
    assert.equal(rowsOf(box).submissions(task.key).length, 0);
    assert.equal(rowsOf(box).runs().length, 0);
    assert.equal(rowsOf(box).prs().length, 0);
    assert.equal(existsSync(bareClone(box)), false, 'nothing was fetched for a lease that ran out');
  } finally {
    box.close();
  }
});

test('a submission the caller gave up on writes nothing, before and after the fetch', async () => {
  const box = taskSandbox();
  try {
    const { task, claimed } = await claimedKey(box);
    const commit = commitIn(box, { 'src/a.ts': 'export const a = 1;\n' });

    // Given up before it started: no clone is made and no row is written.
    await assert.rejects(
      submitTask(box.db, {
        key: task.key,
        lease_id: claimed.lease_id,
        commit,
        route: 'mcp',
        env: box.env,
        layout: layoutOfBox(box),
        git: box.git,
        deadline: Date.now() - 1,
      }),
      /out of time/i,
    );
    assert.equal(existsSync(bareClone(box)), false);
    assert.equal(rowsOf(box).submissions(task.key).length, 0);

    // Given up while the fetch runs: the fetch finishes, the write does not happen.
    const slow = slowGit(box.root);
    const git = { ...box.git, env: { ...box.git.env, PATH: `${slow.bin}:${box.git.env['PATH'] ?? ''}` } };
    await assert.rejects(
      submitTask(box.db, {
        key: task.key,
        lease_id: claimed.lease_id,
        commit,
        route: 'mcp',
        env: box.env,
        layout: layoutOfBox(box),
        git,
        deadline: Date.now() + 250,
      }),
      /out of time/i,
    );
    assert.equal(rowsOf(box).submissions(task.key).length, 0);
    assert.equal(rowsOf(box).runs().length, 0);
    const after = loadTask(box.db, task.key);
    assert.equal(after.state, 'IN_PROGRESS');
    assert.equal(after.lease_id, claimed.lease_id);
  } finally {
    box.close();
  }
});

test('a submission summary is bounded, free of control characters, and recorded trimmed', async () => {
  const box = taskSandbox();
  try {
    const { task, claimed } = await claimedKey(box);
    const commit = commitIn(box, { 'src/a.ts': 'export const a = 1;\n' });
    const base = {
      key: task.key,
      lease_id: claimed.lease_id,
      commit,
      route: 'mcp' as const,
      env: box.env,
      layout: layoutOfBox(box),
      git: box.git,
    };

    await assert.rejects(submitTask(box.db, { ...base, summary: 'x'.repeat(4001) }), /at most 4000/i);
    await assert.rejects(submitTask(box.db, { ...base, summary: 'a\u0000b' }), /control characters/i);
    assert.equal(rowsOf(box).submissions(task.key).length, 0);

    const submitted = await submitTask(box.db, { ...base, summary: '  first line\nsecond\tline  ' });
    assert.deepEqual(submitted, { state: 'SUBMITTED' });
    assert.equal(rowsOf(box).submissions(task.key)[0]?.['summary'], 'first line\nsecond\tline');
  } finally {
    box.close();
  }
});
