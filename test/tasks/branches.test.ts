import assert from 'node:assert/strict';
import { test } from 'node:test';
import { taskSandbox } from './helpers.ts';

/**
 * A task's source branch is its own: the branches a change reaches through a pull request are not
 * a task's to work on, and a branch another live task has published belongs to that task until it
 * is done. These are the refusals at create; the push step asks again.
 */

/** The rows a source branch may not be, read from what the store and the approved rules say. */
function taskCount(box: ReturnType<typeof taskSandbox>): number {
  const row = box.db.prepare('SELECT COUNT(*) AS n FROM tasks').get() as Record<string, unknown> | undefined;
  return Number(row?.['n'] ?? 0);
}

function managedPr(box: ReturnType<typeof taskSandbox>, taskId: string, source: string, state: string, number: number | null): void {
  box.db
    .prepare(
      `INSERT INTO managed_prs (id, repo_id, number, source, target, task_id, rule_index, merger, profile, method, state, head_sha, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    )
    .run(`PR${String(number ?? 0)}${taskId.slice(-6)}`, box.repoId, number, source, 'main', taskId, 2, 'owner', 'standard', 'squash', state, box.now.toISOString());
}

test('a source branch that is the branch the remote reads from is refused at create', async () => {
  const box = taskSandbox();
  try {
    // Rules that merge somewhere else, so only the remote's own HEAD can refuse this source.
    box.approveConfig({ rules: [{ source: ['feature/*'], target: ['develop'], merger: 'owner', profile: 'standard' }] });
    await assert.rejects(box.create({ source: 'main', target: 'develop' }), (error: Error) => {
      assert.match(error.message, /--source main is the default branch of acme\/app\./);
      return true;
    });
    assert.equal(taskCount(box), 0, 'no task row was written for it');
  } finally {
    box.close();
  }
});

test('a source branch that a rule merges into is refused at create', async () => {
  const box = taskSandbox();
  try {
    box.approveConfig({ rules: [{ source: ['feature/*'], target: ['release/1'], merger: 'owner', profile: 'standard' }] });
    await assert.rejects(box.create({ source: 'release/1', target: 'main' }), (error: Error) => {
      assert.match(error.message, /--source release\/1 matches the target of rule 1 of the approved nova\.yaml\./);
      return true;
    });
    assert.equal(taskCount(box), 0, 'no task row was written for it');
  } finally {
    box.close();
  }
});

test('a source branch that a live task merges into is refused, and free once that task is done', async () => {
  const box = taskSandbox();
  try {
    const first = await box.create({ source: 'feature/two', target: 'feature/one' });
    await assert.rejects(box.create({ source: 'feature/one', target: 'main' }), (error: Error) => {
      assert.match(error.message, new RegExp(`--source feature/one is the target of the live task ${first.key}\\.`));
      return true;
    });
    assert.equal(taskCount(box), 1, 'only the first task exists');

    // The same branch is nobody's once the task that merged into it is done.
    box.db.prepare("UPDATE tasks SET state = 'COMPLETED' WHERE key = ?").run(first.key);
    const second = await box.create({ source: 'feature/one', target: 'main' });
    assert.equal(second.source, 'feature/one');
  } finally {
    box.close();
  }
});

test('a source branch a live task has published is refused at create, and free once it is cancelled', async () => {
  const box = taskSandbox();
  try {
    const first = await box.create({ source: 'feature/three', target: 'main' });
    managedPr(box, first.id, 'feature/three', 'verifying', 1);
    await assert.rejects(box.create({ source: 'feature/three', target: 'main' }), (error: Error) => {
      assert.match(error.message, /carries the open pull request 1 of the live task APP-1\./);
      return true;
    });
    assert.equal(taskCount(box), 1, 'only the first task exists');

    box.db.prepare("UPDATE tasks SET state = 'CANCELLED' WHERE key = ?").run(first.key);
    const second = await box.create({ source: 'feature/three', target: 'main' });
    assert.equal(second.source, 'feature/three');
  } finally {
    box.close();
  }
});
