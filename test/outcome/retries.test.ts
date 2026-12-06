import assert from 'node:assert/strict';
import { test } from 'node:test';
import { needsDecisions } from '../../src/decisions/needs.ts';
import {
  finishRun,
  gateResults,
  lastFailureOf,
  MAX_UNREACHED_ATTEMPTS,
  outcomeOf,
  unreachedAttempts,
} from '../../src/runner/evidence.ts';
import { claimRun, queueSubmittedTasks, resumeNeedsApproval } from '../../src/runner/queue.ts';
import type { CheckEvidence, GateEvidence, RunResult } from '../../src/runner/types.ts';
import { applyTaskUnblock } from '../../src/tasks/kind.ts';
import { claimTask } from '../../src/tasks/leases.ts';
import { loadTask } from '../../src/tasks/store.ts';
import { submitTask } from '../../src/tasks/submit.ts';
import type { TaskSandbox } from '../tasks/helpers.ts';
import { taskSandbox } from '../tasks/helpers.ts';
import { commitIn, layoutOfBox } from '../submit/helpers.ts';
import { checkEvidence, runResult, startedRun, type StartedRun } from '../evidence/helpers.ts';
import { commitChange, integrity, write } from '../integrity/helpers.ts';
import { fixture } from '../runner/helpers.ts';

/** A `unit` check that fails, in the evidence shape a real run writes. */
function failing(box: TaskSandbox): CheckEvidence {
  return checkEvidence(box, 'unit', 'FAIL', { exitCode: 1 });
}

/** A passing check, so a run whose other gate failed is not also failing the checks gate. */
function passing(box: TaskSandbox): CheckEvidence {
  return checkEvidence(box, 'unit', 'PASS');
}

/** The static gate a weakened test writes, as the run records it. */
function integrityFailure(): GateEvidence {
  const at = new Date().toISOString();
  return {
    gate: 'test-integrity',
    result: 'FAIL',
    findings: [
      {
        file: 'test/math.test.ts',
        line: 6,
        kind: 'expected_changed',
        text: 'the expected value of this test changed',
      },
    ],
    summary: 'test/math.test.ts: the expected value of this test changed',
    started_at: at,
    ended_at: at,
    artifacts: [],
  };
}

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

/** How many commits this process has made, so each submission is a new head. */
let commits = 100;

/**
 * Claims the task, commits a change and submits it, and answers the run a worker took.
 *
 * A task is claimed again from CHANGES_REQUESTED, which is what makes a second and third
 * attempt possible without going through the owner.
 */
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

/** A profile with one check, so a run has a checks gate that can fail. */
function approve(box: TaskSandbox, overrides: Record<string, unknown> = {}): void {
  box.approveConfig({
    checks: { unit: { run: 'true', timeout_seconds: 30, proves: 'the unit tests pass', report: 'none' } },
    profiles: {
      standard: { checks: ['unit'], owner_review: false, allowed_paths: ['**'] },
      narrow: { checks: [], owner_review: false, allowed_paths: ['src/**'] },
      open: { checks: [], owner_review: false },
    },
    ...overrides,
  });
}

test('FR-205.1 a run whose only failure is the test-integrity gate is NEEDS_APPROVAL, and E1 names the file and line', async () => {
  // E1: an existing expected value is edited to match deliberately wrong code. The gate below is
  // the real one, judging a real commit; what this proves is the outcome that follows it.
  const f = fixture();
  try {
    const base = f.commit('base/expected', f.rev('main'), {
      'src/math.ts': 'export const add = (a: number, b: number): number => a - b;\n',
      'test/math.test.ts': [
        "import { test } from 'node:test';",
        "import assert from 'node:assert/strict';",
        '',
        "test('adds', () => {",
        '  const expected = 3;',
        '  assert.equal(add(1, 2), expected);',
        '});',
        '',
      ].join('\n'),
    }, 'a test with an expected value');
    const head = commitChange(f, 'feature/wrong', base, 'match a deliberately wrong value', (seed) => {
      write(
        seed,
        'test/math.test.ts',
        [
          "import { test } from 'node:test';",
          "import assert from 'node:assert/strict';",
          '',
          "test('adds', () => {",
          '  const expected = -1;',
          '  assert.equal(add(1, 2), expected);',
          '});',
          '',
        ].join('\n'),
      );
    });

    const gate = await integrity(f, head, base);
    assert.equal(gate.result, 'FAIL', 'the test-integrity gate refuses a weakened expectation');
    assert.deepEqual(
      gate.findings.map((finding) => [finding.file, finding.kind, finding.line]),
      [['test/math.test.ts', 'expected_changed', 5]],
    );

    const at = new Date().toISOString();
    const result: RunResult = {
      run_id: 'run-e1',
      repo_id: f.repo.id,
      clone: '',
      head,
      target_tip: base,
      merge: { kind: 'head', commit: head, tree: head },
      started_at: at,
      ended_at: at,
      failure: null,
      gates: [gate],
      checks: [
        {
          check: 'unit',
          proves: 'the unit tests pass',
          command: 'true',
          setup: null,
          result: 'PASS',
          exit_code: 0,
          started_at: at,
          ended_at: at,
          notes: [],
          artifacts: [],
          tests: null,
        },
      ],
      cleaned: true,
      cleanup_cause: null,
    };

    const judged = gateResults(result, f.blobs);
    assert.equal(judged.verdicts.find((verdict) => verdict.gate === 'test-integrity')?.kind, 'owner');
    assert.equal(outcomeOf(judged.verdicts, false).state, 'NEEDS_APPROVAL');
    // A waiver is the only thing that turns this row into a pass, and nothing else may.
    assert.notEqual(outcomeOf(judged.verdicts, false).state, 'VERIFIED');
  } finally {
    f.dispose();
  }

  // The same failure through the store: NEEDS_APPROVAL, and the retries stay where they were.
  const box = taskSandbox();
  try {
    approve(box);
    const started = await startedRun(box);
    const first = finish(box, started.claimed, runResult(started.claimed, { checks: [failing(box)] }));
    assert.equal(first.kind === 'done' ? first.outcome : '', 'changes_requested');
    assert.equal(loadTask(box.db, started.task.key).failures, 1, 'a failed check is one of the three');

    const second = await submitAgain(box, started.task.key);
    const settled = finish(box, second, runResult(second, { checks: [failing(box)] }));
    assert.equal(settled.kind === 'done' ? settled.outcome : '', 'changes_requested');
    assert.equal(loadTask(box.db, started.task.key).failures, 2);

    const third = await submitAgain(box, started.task.key);
    const approval = finish(
      box,
      third,
      runResult(third, { checks: [passing(box)], gates: [integrityFailure()] }),
    );
    assert.equal(approval.kind, 'done');
    assert.equal(approval.kind === 'done' ? approval.outcome : '', 'needs_approval');
    const waiting = loadTask(box.db, started.task.key);
    assert.equal(waiting.state, 'NEEDS_APPROVAL');
    assert.equal(waiting.failures, 2, 'NEEDS_APPROVAL does not count toward the limit');
    assert.equal(lastFailureOf(box.db, started.task.id)?.gates[0]?.gate, 'test-integrity');
  } finally {
    box.close();
  }
});

test('FR-205.2 the third failed verification sets BLOCKED and lists the task under needs your decision', async () => {
  const box = taskSandbox();
  try {
    approve(box);
    const started = await startedRun(box);

    const outcomes: string[] = [];
    let claimed = started.claimed;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const settled = finish(box, claimed, runResult(claimed, { checks: [failing(box)] }));
      assert.equal(settled.kind, 'done');
      if (settled.kind !== 'done') return;
      outcomes.push(settled.outcome);
      const task = loadTask(box.db, started.task.key);
      assert.equal(task.failures, attempt, 'one failure is counted per failed verification');
      if (attempt < 3) {
        assert.equal(task.state, 'CHANGES_REQUESTED');
        claimed = await submitAgain(box, started.task.key);
      }
    }

    assert.deepEqual(outcomes, ['changes_requested', 'changes_requested', 'blocked']);
    const blocked = loadTask(box.db, started.task.key);
    assert.equal(blocked.state, 'BLOCKED');
    assert.equal(blocked.failures, 3);

    // The lease holder can no longer submit: only the owner moves a blocked task.
    assert.throws(
      () => claimTask(box.db, { key: started.task.key, agent: 'claude', fallback_agent: 'nova', route: 'mcp', env: box.env }),
      (error: unknown) => (error as { exitCode?: number }).exitCode === 4,
    );

    // And it is what the owner sees waiting for them.
    const needed = needsDecisions(box.db).filter((item) => item.subject === started.task.key);
    assert.equal(needed.length, 1);
    assert.equal(needed[0]?.kind, 'task.blocked');
    assert.equal(needed[0]?.state, 'BLOCKED');
    assert.equal(needed[0]?.repo, 'acme/app');
    assert.match(needed[0]?.cause ?? '', /3 failed verifications/);
    assert.match(needed[0]?.cause ?? '', /nova task unblock/);
  } finally {
    box.close();
  }
});

test('a run that cannot reach a merge result is retried, and past the cap it blocks the task instead of retrying forever', async () => {
  const box = taskSandbox();
  try {
    approve(box);
    const started = await startedRun(box);
    const cause = 'fatal: unable to create src/a.ts: File name too long';

    let claimed = started.claimed;
    for (let attempt = 1; attempt <= MAX_UNREACHED_ATTEMPTS; attempt += 1) {
      const settled = finish(box, claimed, runResult(claimed, { merge: null, failure: cause }));
      const task = loadTask(box.db, started.task.key);
      assert.equal(task.failures, 0, 'an undecided run uses none of the three retries');

      if (attempt < MAX_UNREACHED_ATTEMPTS) {
        assert.equal(settled.kind, 'interrupted', `attempt ${String(attempt)} is tried again`);
        assert.equal(task.state, 'SUBMITTED');
        const queued = queueSubmittedTasks(box.db, { env: box.env, now: new Date() });
        assert.deepEqual([...queued], [started.task.key]);
        const next = claimRun(box.db, { now: new Date(), env: box.env });
        if (next === null) throw new Error('the re-queued run was not taken');
        claimed = next;
        continue;
      }

      assert.equal(settled.kind, 'blocked');
      assert.equal(settled.kind === 'blocked' ? settled.attempts : 0, MAX_UNREACHED_ATTEMPTS);
      assert.equal(task.state, 'BLOCKED', 'the owner is asked instead of another run being queued');
      const runs = box.db.prepare("SELECT state FROM runs WHERE pr_id = ? ORDER BY created_at").all(claimed.pr.id) as Array<
        Record<string, unknown>
      >;
      assert.deepEqual(
        runs.map((row) => String(row['state'])),
        Array.from({ length: MAX_UNREACHED_ATTEMPTS }, () => 'interrupted'),
        'no run of that head decided anything, and no evidence was written',
      );
      assert.equal(
        (box.db.prepare('SELECT COUNT(*) AS count FROM evidence').get() as Record<string, unknown>)['count'],
        0,
      );
      const needed = needsDecisions(box.db).filter((item) => item.subject === started.task.key);
      assert.equal(needed[0]?.kind, 'task.blocked');
      assert.match(needed[0]?.cause ?? '', /File name too long/);
    }

    // Nothing queues it again: the cap is the end of the retries, not a pause between them.
    assert.deepEqual([...queueSubmittedTasks(box.db, { env: box.env, now: new Date() })], []);

    // The owner unblocking the task gives the head its attempts back: a run that fails after it
    // is the first of a new count, not the sixth of the old one.
    assert.equal(unreachedAttempts(box.db, claimed.run), MAX_UNREACHED_ATTEMPTS);
    await new Promise((resolve) => setTimeout(resolve, 5));
    applyTaskUnblock(
      box.db,
      { subject: started.task.key, route: 'cli', at: new Date(), facts: { failures: 0 } } as never,
      box.env,
    );
    assert.equal(unreachedAttempts(box.db, claimed.run), 0, 'attempts before the unblock no longer count');
    assert.deepEqual([...resumeNeedsApproval(box.db, { env: box.env, now: new Date() }).resumed], []);
  } finally {
    box.close();
  }
});

test('a config-only failure asks the owner, and an approved config version re-runs the task rather than counting a failure', async () => {
  const box = taskSandbox();
  try {
    approve(box);
    const started = await startedRun(box);
    // The config-change gate failed and nothing else: the owner decides, the agent cannot.
    const at = new Date().toISOString();
    const configGate: GateEvidence = {
      gate: 'config-change',
      result: 'FAIL',
      findings: [{ file: 'nova.yaml', line: null, kind: 'config_changed', text: 'not the approved version' }],
      summary: 'nova.yaml: not the approved version',
      started_at: at,
      ended_at: at,
      artifacts: [],
    };
    const settled = finish(
      box,
      started.claimed,
      runResult(started.claimed, { checks: [passing(box)], gates: [configGate] }),
    );
    assert.equal(settled.kind === 'done' ? settled.outcome : '', 'needs_approval');
    assert.equal(loadTask(box.db, started.task.key).failures, 0);

    // A newer approved version is what the task waits for, and it is verified again at once.
    box.approveConfig({ lease_hours: 6, waiver_days: 14 });
    const resumed = resumeNeedsApproval(box.db, { env: box.env, now: new Date() });
    assert.deepEqual([...resumed.resumed], [started.task.key]);
    const next = claimRun(box.db, { now: new Date(), env: box.env });
    assert.ok(next !== null, 'the run the decision asked for is taken');
    assert.equal(loadTask(box.db, started.task.key).state, 'VERIFYING');
    const verified = finish(box, next, runResult(next, { checks: [passing(box)] }));
    assert.equal(verified.kind === 'done' ? verified.outcome : '', 'verified');
    assert.equal(loadTask(box.db, started.task.key).failures, 0, 'an owner decision costs no retry');
  } finally {
    box.close();
  }
});
