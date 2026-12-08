import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { finishRun, lastFailureOf } from '../../src/runner/evidence.ts';
import { claimRun, recoverRuns, type ClaimedRun } from '../../src/runner/queue.ts';
import type { RunResult } from '../../src/runner/types.ts';
import { transition } from '../../src/tasks/states.ts';
import { claimTask } from '../../src/tasks/leases.ts';
import { loadTask } from '../../src/tasks/store.ts';
import { taskOpHandlers } from '../../src/tasks/ops.ts';
import type { ServiceHandler, ServiceRequest } from '../../src/service/ops.ts';
import type { ContextPackage } from '../../src/tasks/package.ts';
import { memoryLogger, serviceInfo } from '../service/helpers.ts';
import { taskSandbox, type TaskSandbox } from '../tasks/helpers.ts';
import { checkEvidence, runResult, startedRun } from './helpers.ts';

const SRC = fileURLToPath(new URL('../../src/', import.meta.url));

/** The approved config with a different profile, approved the way the owner approves one. */
function approveProfile(box: TaskSandbox, profile: Record<string, unknown>): void {
  box.approveConfig({
    checks: {
      unit: { run: 'true', timeout_seconds: 30, proves: 'the unit tests pass', report: 'none' },
    },
    profiles: {
      standard: { checks: ['unit'], allowed_paths: ['**'], ...profile },
      narrow: { checks: [], owner_review: false, allowed_paths: ['src/**'] },
      open: { checks: [], owner_review: false, allowed_paths: ['**'] },
    },
  });
}

function evidenceOf(box: TaskSandbox, runId: string): Array<Record<string, unknown>> {
  return box.db.prepare('SELECT * FROM evidence WHERE run_id = ? ORDER BY rowid').all(runId) as Array<
    Record<string, unknown>
  >;
}

function runOf(box: TaskSandbox, runId: string): Record<string, unknown> {
  const row = box.db.prepare('SELECT * FROM runs WHERE id = ?').get(runId);
  assert.ok(row !== undefined, 'the run exists');
  return row as Record<string, unknown>;
}

function finish(box: TaskSandbox, claimed: ClaimedRun, result: RunResult, options: { ownerReview?: boolean; aborted?: boolean } = {}) {
  const blobs = box.env.blobs;
  assert.ok(blobs !== undefined, 'the sandbox has a blob store');
  return finishRun(box.db, {
    run_id: claimed.run.id,
    result,
    config_digest: claimed.config_digest,
    spec_digests: claimed.spec_digests,
    blobs,
    owner_review: options.ownerReview ?? claimed.profile.owner_review,
    now: new Date(),
    aborted: options.aborted ?? false,
  });
}

/** Every source file under `src/`. */
function sourceFiles(directory: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) found.push(...sourceFiles(path));
    else if (entry.name.endsWith('.ts')) found.push(path);
  }
  return found;
}

test('FR-404.1 only the service writes evidence, and evidence is never updated or deleted', async () => {
  // The one place that files evidence is the runner; no operation and no client can write one.
  const writers = sourceFiles(SRC)
    .filter((file) => readFileSync(file, 'utf8').includes('INSERT INTO evidence'))
    .map((file) => file.slice(SRC.length));
  assert.deepEqual(writers, [join('runner', 'evidence.ts')]);

  const box = taskSandbox();
  try {
    const started = await startedRun(box);
    assert.equal(evidenceOf(box, started.claimed.run.id).length, 0, 'a submission and its claim write no evidence');

    const finished = finish(box, started.claimed, runResult(started.claimed, { checks: [checkEvidence(box, 'unit', 'PASS')] }));
    assert.equal(finished.kind, 'done');
    const rows = evidenceOf(box, started.claimed.run.id);
    assert.equal(rows.length, 1);

    assert.throws(
      () => box.db.prepare('UPDATE evidence SET result = ? WHERE id = ?').run('FAIL', String(rows[0]?.['id'])),
      /append-only/i,
    );
    assert.throws(() => box.db.prepare('DELETE FROM evidence WHERE id = ?').run(String(rows[0]?.['id'])), /append-only/i);
    assert.throws(
      () =>
        box.db
          .prepare(
            `INSERT OR REPLACE INTO evidence (id, run_id, gate, result, started_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(String(rows[0]?.['id']), started.claimed.run.id, 'checks', 'FAIL', 'now', 'now'),
      /append-only/i,
    );
    assert.deepEqual(evidenceOf(box, started.claimed.run.id), rows);
  } finally {
    box.close();
  }
});

test('FR-404.2 the evidence record holds the claim, check, command, exit code, per-test results, commits, digests, times and artifacts', async () => {
  const box = taskSandbox();
  try {
    const started = await startedRun(box);
    const check = checkEvidence(box, 'unit', 'PASS');
    finish(box, started.claimed, runResult(started.claimed, { checks: [check] }));

    const run = runOf(box, started.claimed.run.id);
    const pr = box.db.prepare('SELECT * FROM managed_prs WHERE id = ?').get(String(run['pr_id'])) as Record<string, unknown>;
    const task = box.db.prepare('SELECT * FROM tasks WHERE id = ?').get(String(pr['task_id'])) as Record<string, unknown>;
    const [row] = evidenceOf(box, started.claimed.run.id);
    assert.ok(row !== undefined);

    // The claim the record answers.
    assert.equal(task['key'], started.task.key);
    assert.equal(pr['number'], null, 'a pull request without a number is still the claim');
    assert.deepEqual(JSON.parse(String(task['req_ids_json'])), ['FR-101']);

    // What ran.
    assert.equal(row['gate'], 'checks');
    assert.equal(row['check_name'], 'unit');
    assert.equal(row['command'], 'run-unit');
    assert.equal(Number(row['exit_code']), 0);
    // Per-test results have their own field; no report was declared, so nothing was parsed.
    assert.equal(row['tests_blob'], null);

    // What it was judged on.
    assert.equal(run['head'], started.commit);
    assert.match(String(run['target_tip']), /^[0-9a-f]{40}$/);
    assert.equal(run['merge_result'], started.commit);
    assert.match(String(run['merge_tree']), /^[0-9a-f]{40}$/);
    assert.match(String(run['config_digest']), /^[0-9a-f]{64}$/);
    const digests = JSON.parse(String(run['spec_digests_json'])) as Record<string, string>;
    assert.deepEqual(Object.keys(digests), ['docs/specs/requirements.md']);
    assert.match(digests['docs/specs/requirements.md'] ?? '', /^[0-9a-f]{64}$/);

    // When, and what was kept of it.
    for (const field of ['started_at', 'ended_at'] as const) {
      const stamp: string = String(row[field]);
      assert.equal(new Date(stamp).toISOString(), stamp, field);
    }
    const artifacts = JSON.parse(String(row['artifacts_json'])) as Array<Record<string, unknown>>;
    assert.equal(artifacts.length, 1);
    assert.equal(artifacts[0]?.['name'], 'log');
    assert.match(String(artifacts[0]?.['sha256']), /^[0-9a-f]{64}$/);
    assert.equal(Number(artifacts[0]?.['bytes']), 'unit printed something\n'.length);
    assert.ok(!JSON.stringify(row).includes('WAIVED'));
  } finally {
    box.close();
  }
});

test('FR-404.3 a result is PASS, FAIL, NOT_RUN or INCONCLUSIVE, and WAIVED is never stored', async () => {
  const box = taskSandbox();
  try {
    const started = await startedRun(box);
    finish(
      box,
      started.claimed,
      runResult(started.claimed, {
        checks: [
          checkEvidence(box, 'unit', 'PASS'),
          checkEvidence(box, 'lint', 'FAIL', { exitCode: 2 }),
          checkEvidence(box, 'slow', 'INCONCLUSIVE', { exitCode: null, notes: ['the check timed out'] }),
        ],
      }),
    );

    const results = evidenceOf(box, started.claimed.run.id).map((row) => String(row['result']));
    assert.deepEqual(results, ['PASS', 'FAIL', 'INCONCLUSIVE']);

    // A profile with no checks writes the fourth result the contract allows.
    const unchecked = await startedRun(box, { 'src/unchecked.ts': 'export const unchecked = 1;\n' });
    finish(box, unchecked.claimed, runResult(unchecked.claimed, { checks: [] }));

    const stored = box.db.prepare('SELECT result FROM evidence ORDER BY rowid').all() as Array<Record<string, unknown>>;
    const values = stored.map((row) => String(row['result']));
    assert.deepEqual([...new Set(values)].sort(), ['FAIL', 'INCONCLUSIVE', 'NOT_RUN', 'PASS']);
    for (const result of values) {
      assert.ok(['PASS', 'FAIL', 'NOT_RUN', 'INCONCLUSIVE'].includes(result), result);
      assert.notEqual(result, 'WAIVED');
    }
  } finally {
    box.close();
  }
});

test('a merge conflict is FAIL with its paths, and returns the task to CHANGES_REQUESTED', async () => {
  const box = taskSandbox();
  try {
    const started = await startedRun(box);
    const finished = finish(
      box,
      started.claimed,
      runResult(started.claimed, { merge: { kind: 'conflict', paths: ['src/a.ts', 'src/b.ts'] } }),
    );
    assert.equal(finished.kind, 'done');

    const [row] = evidenceOf(box, started.claimed.run.id);
    assert.equal(row?.['gate'], 'merge');
    assert.equal(row?.['result'], 'FAIL');
    const findings = JSON.parse(String(row?.['findings_json'])) as Array<Record<string, unknown>>;
    assert.deepEqual(
      findings.map((finding) => finding['file']),
      ['src/a.ts', 'src/b.ts'],
    );

    assert.equal(loadTask(box.db, started.task.key).state, 'CHANGES_REQUESTED');
    assert.equal(runOf(box, started.claimed.run.id)['outcome'], 'changes_requested');
    assert.equal(runOf(box, started.claimed.run.id)['merge_result'], null);
  } finally {
    box.close();
  }
});

test('a profile with no checks is NOT_RUN, never verified', async () => {
  const box = taskSandbox();
  try {
    // The fixture's own config declares no checks at all.
    const started = await startedRun(box);
    assert.deepEqual(started.claimed.checks, []);
    const finished = finish(box, started.claimed, runResult(started.claimed, { checks: [] }));
    assert.equal(finished.kind, 'done');

    const [row] = evidenceOf(box, started.claimed.run.id);
    assert.equal(row?.['result'], 'NOT_RUN');
    assert.equal(row?.['check_name'], null);
    const task = loadTask(box.db, started.task.key);
    assert.equal(task.state, 'CHANGES_REQUESTED');
    assert.notEqual(runOf(box, started.claimed.run.id)['outcome'], 'verified');
  } finally {
    box.close();
  }
});

test('a passing run is VERIFIED, or REVIEW when the profile asks for one, and a non-pass is never verified', async () => {
  const box = taskSandbox();
  try {
    const started = await startedRun(box);
    const inconclusive = finish(
      box,
      started.claimed,
      runResult(started.claimed, { checks: [checkEvidence(box, 'unit', 'INCONCLUSIVE', { exitCode: null })] }),
    );
    assert.equal(inconclusive.kind, 'done');
    assert.equal(loadTask(box.db, started.task.key).state, 'CHANGES_REQUESTED');
    assert.equal(runOf(box, started.claimed.run.id)['outcome'], 'changes_requested');
  } finally {
    box.close();
  }

  const reviewed = taskSandbox();
  try {
    approveProfile(reviewed, { owner_review: true });
    const started = await startedRun(reviewed);
    const finished = finish(reviewed, started.claimed, runResult(started.claimed, { checks: [checkEvidence(reviewed, 'unit', 'PASS')] }));
    assert.equal(finished.kind, 'done');
    assert.equal(loadTask(reviewed.db, started.task.key).state, 'REVIEW');
    assert.equal(runOf(reviewed, started.claimed.run.id)['outcome'], 'review');
  } finally {
    reviewed.close();
  }

  const verified = taskSandbox();
  try {
    approveProfile(verified, { owner_review: false });
    const started = await startedRun(verified);
    finish(verified, started.claimed, runResult(started.claimed, { checks: [checkEvidence(verified, 'unit', 'PASS')] }));
    assert.equal(loadTask(verified.db, started.task.key).state, 'VERIFIED');
    assert.equal(runOf(verified, started.claimed.run.id)['outcome'], 'verified');
  } finally {
    verified.close();
  }
});

test('the columns a run was judged on are frozen once evidence exists, and the run is not deleted', async () => {
  const box = taskSandbox();
  try {
    const started = await startedRun(box);
    finish(box, started.claimed, runResult(started.claimed, { checks: [checkEvidence(box, 'unit', 'PASS')] }));
    const run = runOf(box, started.claimed.run.id);

    for (const [column, value] of [
      ['head', 'b'.repeat(40)],
      ['target_tip', 'b'.repeat(40)],
      ['merge_result', 'b'.repeat(40)],
      ['merge_tree', 'b'.repeat(40)],
      ['config_digest', 'b'.repeat(64)],
      ['spec_digests_json', '{}'],
    ] as const) {
      assert.throws(
        () => box.db.prepare(`UPDATE runs SET ${column} = ? WHERE id = ?`).run(value, String(run['id'])),
        /frozen/i,
        column,
      );
    }
    assert.throws(() => box.db.prepare('DELETE FROM runs WHERE id = ?').run(String(run['id'])), /not deleted/i);

    // The outcome stays writable, so a run whose evidence landed but whose outcome did not can
    // still be settled from its own rows.
    box.db.prepare('UPDATE runs SET state = ?, outcome = ? WHERE id = ?').run('done', 'changes_requested', String(run['id']));
    assert.equal(runOf(box, started.claimed.run.id)['outcome'], 'changes_requested');
  } finally {
    box.close();
  }
});

test('all evidence of a run commits with its outcome, or none of it does', async () => {
  const box = taskSandbox();
  try {
    const started = await startedRun(box);
    box.db.exec(
      `CREATE TRIGGER test_blocks_evidence BEFORE INSERT ON evidence
       BEGIN SELECT RAISE(ABORT, 'the evidence write failed'); END;`,
    );

    assert.throws(
      () => finish(box, started.claimed, runResult(started.claimed, { checks: [checkEvidence(box, 'unit', 'PASS')] })),
      /evidence write failed/,
    );
    assert.equal(evidenceOf(box, started.claimed.run.id).length, 0);
    assert.equal(runOf(box, started.claimed.run.id)['state'], 'running');
    assert.equal(loadTask(box.db, started.task.key).state, 'VERIFYING');
    const pr = box.db.prepare('SELECT state FROM managed_prs WHERE id = ?').get(started.claimed.pr.id) as Record<string, unknown>;
    assert.equal(pr['state'], 'verifying');

    box.db.exec('DROP TRIGGER test_blocks_evidence;');
    const finished = finish(box, started.claimed, runResult(started.claimed, { checks: [checkEvidence(box, 'unit', 'PASS')] }));
    assert.equal(finished.kind, 'done');
    assert.equal(evidenceOf(box, started.claimed.run.id).length, 1);
  } finally {
    box.close();
  }
});

test('a run whose head, task or approved config moved drops its outcome and writes no evidence', async () => {
  const moved = [
    {
      name: 'the head moved',
      change: (box: TaskSandbox, claimed: ClaimedRun) => {
        box.db.prepare('UPDATE managed_prs SET head_sha = ? WHERE id = ?').run('c'.repeat(40), claimed.run.pr_id);
      },
    },
    {
      name: 'the task was cancelled',
      change: (box: TaskSandbox, claimed: ClaimedRun) => {
        transition(box.db, {
          key: claimed.task!.key,
          to: 'CANCELLED',
          by: 'owner',
          actor: 'owner',
          route: 'terminal',
        });
      },
    },
    {
      name: 'the approved config changed',
      change: (box: TaskSandbox) => {
        box.approveConfig({ lease_hours: 9 });
      },
    },
  ];

  for (const scenario of moved) {
    const box = taskSandbox();
    try {
      const started = await startedRun(box);
      scenario.change(box, started.claimed);
      const finished = finish(
        box,
        started.claimed,
        runResult(started.claimed, { checks: [checkEvidence(box, 'unit', 'PASS')] }),
      );
      assert.equal(finished.kind, 'dropped', scenario.name);
      assert.equal(evidenceOf(box, started.claimed.run.id).length, 0, scenario.name);
      assert.equal(runOf(box, started.claimed.run.id)['state'], 'interrupted', scenario.name);
      const task = loadTask(box.db, started.task.key);
      assert.notEqual(task.state, 'VERIFIED', scenario.name);
    } finally {
      box.close();
    }
  }
});

test('a runner failure leaves the task recoverable, without evidence, and a restart queues the run again', async () => {
  const box = taskSandbox();
  try {
    const started = await startedRun(box);
    const finished = finish(box, started.claimed, runResult(started.claimed, { merge: null, failure: 'the clone could not be read' }));
    assert.deepEqual(finished.kind, 'interrupted');
    assert.equal(evidenceOf(box, started.claimed.run.id).length, 0);
    assert.equal(runOf(box, started.claimed.run.id)['state'], 'interrupted');
    const after = loadTask(box.db, started.task.key);
    assert.equal(after.state, 'SUBMITTED', 'the task is not left in VERIFYING');

    const recovered = recoverRuns(box.db, { env: box.env, now: new Date() });
    assert.deepEqual([...recovered.queued], [started.task.key]);
    const queued = box.db.prepare("SELECT * FROM runs WHERE state = 'queued'").all() as Array<Record<string, unknown>>;
    assert.equal(queued.length, 1);
    assert.equal(queued[0]?.['head'], started.commit);

    // A start that finds a run still marked running settles it the same way, and queues the run
    // its task will need.
    const claimed = claimRun(box.db, { now: new Date(), env: box.env });
    assert.ok(claimed !== null);
    const restarted = recoverRuns(box.db, { env: box.env, now: new Date() });
    assert.deepEqual([...restarted.interrupted], [claimed.run.id]);
    assert.equal(runOf(box, claimed.run.id)['state'], 'interrupted');
    assert.equal(loadTask(box.db, started.task.key).state, 'SUBMITTED');
    assert.equal((box.db.prepare("SELECT COUNT(*) AS count FROM runs WHERE state = 'queued'").get() as Record<string, unknown>)['count'], 1);
  } finally {
    box.close();
  }
});

test('the task status and the next package carry the last failure summary from the evidence', async () => {
  const box = taskSandbox();
  try {
    const started = await startedRun(box);
    finish(
      box,
      started.claimed,
      runResult(started.claimed, {
        checks: [checkEvidence(box, 'unit', 'FAIL', { exitCode: 1 }), checkEvidence(box, 'lint', 'PASS')],
      }),
    );

    const failure = lastFailureOf(box.db, started.task.id);
    assert.ok(failure !== null);
    assert.equal(failure.run_id, started.claimed.run.id);
    assert.deepEqual(
      failure.gates.map((gate) => [gate.gate, gate.result]),
      [['checks', 'FAIL']],
    );
    assert.match(failure.gates[0]?.summary ?? '', /unit failed \(exit code 1\)/);

    const context = { db: box.db, log: memoryLogger(), info: serviceInfo({ home: box.home }) };
    const handler = taskOpHandlers['task.status'] as ServiceHandler | undefined;
    assert.ok(handler !== undefined);
    const request: ServiceRequest = { op: 'task.status', client: 'mcp', version: '9.9.9', body: { key: started.task.key } };
    const status = (await handler(request, context)) as Record<string, unknown>;
    assert.equal(status['state'], 'CHANGES_REQUESTED');
    assert.deepEqual(status['last_failure'], failure);

    const claimed = claimTask(box.db, { key: started.task.key, agent: 'claude', fallback_agent: 'nova', route: 'mcp', env: box.env });
    const pkg = claimed.package as ContextPackage;
    assert.deepEqual(pkg.core.last_failure, failure);
  } finally {
    box.close();
  }
});
