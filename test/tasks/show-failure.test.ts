/**
 * Why a task was sent back, in the two reads the owner uses.
 *
 * A failure writes evidence, and `nova task show` and `nova decisions` both say which gates
 * failed on the last run, one line each, out of the same stored evidence `nova_status` reads
 * (FR-205.1). A count alone tells the owner nothing about what to fix.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { needsDecisions } from '../../src/decisions/needs.ts';
import { renderFailureGates } from '../../src/cli/commands/task.ts';
import { finishRun, lastFailureOf } from '../../src/runner/evidence.ts';
import { claimRun } from '../../src/runner/queue.ts';
import type { RunResult } from '../../src/runner/types.ts';
import { claimTask } from '../../src/tasks/leases.ts';
import { showTask } from '../../src/tasks/read.ts';
import { submitTask } from '../../src/tasks/submit.ts';
import { checkEvidence, runResult, startedRun, type StartedRun } from '../evidence/helpers.ts';
import { commitIn, layoutOfBox } from '../submit/helpers.ts';
import { taskSandbox, type TaskSandbox } from '../tasks/helpers.ts';

/** Settles one run the way the pool's worker does. */
function finish(box: TaskSandbox, claimed: StartedRun['claimed'], result: RunResult) {
  const blobs = box.env.blobs;
  assert.ok(blobs !== undefined, 'the sandbox has a blob store');
  return finishRun(box.db, {
    run_id: claimed.run.id,
    result,
    config_digest: claimed.config_digest,
    spec_digests: claimed.spec_digests,
    blobs,
    owner_review: claimed.profile.owner_review,
    now: new Date(),
    aborted: false,
  });
}

/** One failed run: the `unit` check does not pass, and the task goes where its attempts leave it. */
function failedRun(box: TaskSandbox, claimed: StartedRun['claimed'], outcome = 'changes_requested') {
  const settled = finish(box, claimed, runResult(claimed, { checks: [checkEvidence(box, 'unit', 'FAIL', { exitCode: 1 })] }));
  assert.equal(settled.kind === 'done' ? settled.outcome : settled.kind, outcome, JSON.stringify(settled));
}

/** How many commits this process has made, so each submission is a new head. */
let commits = 0;

/** Claims a task that was sent back, commits another change and submits it. */
async function submitAgain(box: TaskSandbox, key: string): Promise<StartedRun['claimed']> {
  commits += 1;
  const lease = claimTask(box.db, { key, agent: 'claude', fallback_agent: 'nova', route: 'mcp', env: box.env });
  const commit = commitIn(box, { [`src/attempt-${String(commits)}.ts`]: `export const attempt = ${String(commits)};\n` });
  await submitTask(box.db, {
    key,
    lease_id: lease.lease_id,
    commit,
    route: 'mcp',
    env: box.env,
    layout: layoutOfBox(box),
    git: box.git,
  });
  const claimed = claimRun(box.db, { now: new Date(), env: box.env });
  if (claimed === null) throw new Error('the submission was not taken by a worker');
  return claimed;
}

test('FR-205.1 task show says which gates of the last run failed, one line each', async () => {
  const box = taskSandbox();
  try {
    box.approveConfig({
      checks: { unit: { run: 'true', timeout_seconds: 30, proves: 'the unit tests pass', report: 'none' } },
      profiles: {
        standard: { checks: ['unit'], owner_review: false, allowed_paths: ['**'] },
        narrow: { checks: [], owner_review: false, allowed_paths: ['src/**'] },
        open: { checks: [], owner_review: false },
      },
    });
    const started = await startedRun(box);
    failedRun(box, started.claimed);

    const shown = showTask(box.db, started.task.key);
    assert.equal(shown.state, 'CHANGES_REQUESTED');
    assert.equal(shown.failures, 1);
    assert.deepEqual(shown.last_failure, lastFailureOf(box.db, started.task.id), 'the same evidence nova_status reads');
    assert.equal(shown.last_failure?.gates.length, 1);
    assert.equal(shown.last_failure?.gates[0]?.gate, 'checks');
    assert.equal(shown.last_failure?.gates[0]?.result, 'FAIL');
    assert.match(shown.last_failure?.gates[0]?.summary ?? '', /unit/);

    const printed = renderFailureGates(shown.last_failure);
    const lines = printed.trimEnd().split('\n');
    assert.equal(lines.length, 2, printed);
    assert.match(lines[0] ?? '', /run /);
    assert.match(lines[1] ?? '', /unit failed \(exit code 1\)/);
    assert.equal(renderFailureGates(null), '', 'a task that never failed prints nothing about it');
  } finally {
    box.close();
  }
});

test('FR-205.2 the item a blocked task is listed under says which gate failed', async () => {
  const box = taskSandbox();
  try {
    box.approveConfig({
      checks: { unit: { run: 'true', timeout_seconds: 30, proves: 'the unit tests pass', report: 'none' } },
      profiles: {
        standard: { checks: ['unit'], owner_review: false, allowed_paths: ['**'] },
        narrow: { checks: [], owner_review: false, allowed_paths: ['src/**'] },
        open: { checks: [], owner_review: false },
      },
    });
    const started = await startedRun(box);
    failedRun(box, started.claimed);
    failedRun(box, await submitAgain(box, started.task.key));
    failedRun(box, await submitAgain(box, started.task.key), 'blocked');
    assert.equal(showTask(box.db, started.task.key).state, 'BLOCKED');

    const item = needsDecisions(box.db).find((entry) => entry.subject === started.task.key);
    assert.ok(item !== undefined, JSON.stringify(needsDecisions(box.db)));
    assert.match(item.cause, /3 failed verifications/);
    assert.match(item.cause, /unit failed \(exit code 1\)/, 'the gate that failed is named');
    assert.match(item.cause, /nova task unblock/, 'and what to do about it is still there');
  } finally {
    box.close();
  }
});
