import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commitDecision, prepareDecision } from '../../src/decisions/challenge.ts';
import { finishRun } from '../../src/runner/evidence.ts';
import type { ClaimedRun } from '../../src/runner/queue.ts';
import type { CheckEvidence, CheckResult, RunResult } from '../../src/runner/types.ts';
import { SPEC_APPROVE_KIND } from '../../src/specs/names.ts';
import { taskSandbox, type TaskSandbox } from '../tasks/helpers.ts';
import { checkEvidence, runResult, startedRun } from './helpers.ts';

const SPEC_PATH = 'docs/specs/requirements.md';

/**
 * A spec whose criteria split the ways a pointer can: every check, one named check, an exit
 * test, a test id, and one no report can prove.
 */
const SPEC = `---
id: app-v1
phase: 1
---

### FR-101 Read requirements from files · business-rule
Source: an owner note
- FR-101.1 WHEN Nova reads a spec folder, it SHALL list every requirement. Verify: auto
- FR-101.2 WHEN a check writes a report, Nova SHALL read it per test. Verify: check:unit
- FR-101.3 A pointer naming another check SHALL not link this one. Verify: check:lint
- FR-101.4 The exit test SHALL prove the rules. Verify: exit E1
- FR-101.5 The unit report SHALL cite its own test id. Verify: T-SPEC-7

### FR-102 Evidence · technical
- FR-102.1 Evidence SHALL hold per-test results, linked to criteria. Verify: auto
`;

/** One stored test, as the per-test JSON holds it. */
interface StoredTest {
  readonly name: string;
  readonly state: string;
  readonly acs: readonly string[];
}

/** One check's evidence, carrying the tests its report named. */
function checkWithTests(
  box: TaskSandbox,
  name: string,
  result: CheckResult,
  tests: readonly { readonly name: string; readonly outcome: 'passed' | 'failed' | 'skipped' }[],
  options: { readonly problem?: string | null; readonly failedPackages?: readonly string[] } = {},
): CheckEvidence {
  return {
    ...checkEvidence(box, name, result),
    tests: {
      format: 'junit',
      tests: [...tests],
      failed_packages: [...(options.failedPackages ?? [])],
      problem: options.problem ?? null,
    },
  };
}

/** Approves a spec file the way the owner approves one, through its own challenge. */
function approveSpecText(box: TaskSandbox, text: string): void {
  box.write(SPEC_PATH, text);
  const prepared = prepareDecision(
    box.kinds,
    box.db,
    { kind: SPEC_APPROVE_KIND, subject: box.repoId, input: { path: SPEC_PATH }, now: box.now },
    box.env,
  );
  commitDecision(
    box.kinds,
    box.db,
    { challenge_id: prepared.challenge_id, route: 'terminal', typed: prepared.digest, now: box.now },
    box.env,
  );
}

/** The two checks the spec's pointers name, before the spec that names them is approved. */
function approveChecks(box: TaskSandbox): void {
  box.approveConfig({
    checks: {
      unit: { run: 'true', timeout_seconds: 30, proves: 'the unit tests pass', report: 'junit' },
      lint: { run: 'true', timeout_seconds: 30, proves: 'the linter passes', report: 'none' },
    },
    profiles: {
      standard: { checks: ['unit'], allowed_paths: ['**'], owner_review: false },
      narrow: { checks: [], owner_review: false, allowed_paths: ['src/**'] },
      open: { checks: [], owner_review: false, allowed_paths: ['**'] },
    },
  });
}

function finish(box: TaskSandbox, claimed: ClaimedRun, result: RunResult) {
  const blobs = box.env.blobs;
  assert.ok(blobs !== undefined, 'the sandbox has a blob store');
  return finishRun(box.db, {
    run_id: claimed.run.id,
    result,
    config_digest: claimed.config_digest,
    spec_digests: claimed.spec_digests,
    owner_review: false,
    now: new Date(),
    aborted: false,
    blobs,
  });
}

/** The per-test JSON one check's evidence names, read back from the blob store by its digest. */
function storedTests(box: TaskSandbox, runId: string): StoredTest[] {
  const row = box.db
    .prepare("SELECT tests_blob FROM evidence WHERE run_id = ? AND check_name = 'unit'")
    .get(runId) as Record<string, unknown> | undefined;
  assert.ok(row !== undefined, 'the check has an evidence row');
  const digest = row['tests_blob'];
  assert.equal(typeof digest, 'string', 'the row names the per-test JSON by its digest');
  assert.match(String(digest), /^[0-9a-f]{64}$/, 'the column holds a sha256');
  const blobs = box.env.blobs;
  assert.ok(blobs !== undefined);
  const stored = JSON.parse(Buffer.from(blobs.get(String(digest))).toString('utf8')) as unknown;
  assert.ok(Array.isArray(stored), 'the blob holds the per-test list, and nothing around it');
  return stored as StoredTest[];
}

test('FR-403.3 a check that declares a report stores its tests with the criteria their names link', async () => {
  const box = taskSandbox();
  try {
    approveChecks(box);
    approveSpecText(box, SPEC);
    const started = await startedRun(box);
    assert.deepEqual(started.task.req_ids, ['FR-101']);

    const check = checkWithTests(box, 'unit', 'PASS', [
      { name: 'FR-101.1 the spec reader > reads a heading', outcome: 'passed' },
      { name: 'FR-101.2 the check > writes a report', outcome: 'passed' },
      { name: 'FR-101.3 the linter > warns about a pointer', outcome: 'passed' },
      { name: 'T-SPEC-7 proves it by test id', outcome: 'passed' },
      { name: 'FR-101.4 the exit test > runs by hand', outcome: 'skipped' },
      { name: 'FR-101.1 and FR-102.1 share one name', outcome: 'failed' },
      { name: 'FR-999.1 is not a criterion of this task', outcome: 'passed' },
      { name: 'nothing at all', outcome: 'passed' },
    ]);
    finish(box, started.claimed, runResult(started.claimed, { checks: [check] }));

    assert.deepEqual(storedTests(box, started.claimed.run.id), [
      { name: 'FR-101.1 the spec reader > reads a heading', state: 'passed', acs: ['FR-101.1'] },
      { name: 'FR-101.2 the check > writes a report', state: 'passed', acs: ['FR-101.2'] },
      // Its pointer names another check, so this check's result does not prove it.
      { name: 'FR-101.3 the linter > warns about a pointer', state: 'passed', acs: [] },
      { name: 'T-SPEC-7 proves it by test id', state: 'passed', acs: ['FR-101.5'] },
      // An `exit` pointer is proven by hand, never by a test result.
      { name: 'FR-101.4 the exit test > runs by hand', state: 'skipped', acs: [] },
      // The task cites FR-101 only, so the other requirement's criterion links nothing.
      { name: 'FR-101.1 and FR-102.1 share one name', state: 'failed', acs: ['FR-101.1'] },
      { name: 'FR-999.1 is not a criterion of this task', state: 'passed', acs: [] },
      { name: 'nothing at all', state: 'passed', acs: [] },
    ]);
  } finally {
    box.close();
  }
});

test('FR-404.2 per-test results are stored for a check that declares a report, and only for one', async () => {
  const box = taskSandbox();
  try {
    approveChecks(box);
    approveSpecText(box, SPEC);
    const started = await startedRun(box);

    const rows = box.db.prepare('SELECT tests_blob FROM evidence WHERE run_id = ?').all(started.claimed.run.id);
    assert.deepEqual(rows, [], 'a claimed run has written no evidence yet');

    finish(box, started.claimed, runResult(started.claimed, { checks: [checkEvidence(box, 'unit', 'PASS')] }));
    const stored = box.db
      .prepare("SELECT tests_blob FROM evidence WHERE run_id = ? AND check_name = 'unit'")
      .get(started.claimed.run.id) as Record<string, unknown>;
    assert.equal(stored['tests_blob'], null, 'a check that names no report has no per-test result');
  } finally {
    box.close();
  }
});

test('FR-403.3 a report is linked against the spec version the run was judged against', async () => {
  const box = taskSandbox();
  try {
    approveChecks(box);
    approveSpecText(box, SPEC);
    const started = await startedRun(box);

    // The owner edits the criterion away while the run is going; the run still judges its own
    // version, so the result it read is linked to the version it was queued for.
    approveSpecText(box, SPEC.replace('FR-101.1 WHEN', 'FR-101.9 WHEN'));
    const check = checkWithTests(box, 'unit', 'PASS', [
      { name: 'FR-101.1 the spec reader > reads a heading', outcome: 'passed' },
    ]);
    finish(box, started.claimed, runResult(started.claimed, { checks: [check] }));

    assert.deepEqual(
      storedTests(box, started.claimed.run.id).map((entry) => entry.acs),
      [['FR-101.1']],
    );
  } finally {
    box.close();
  }
});

test('FR-403.3 an incomplete report links no passing test, so nothing reads as covered', async () => {
  const box = taskSandbox();
  try {
    approveChecks(box);
    approveSpecText(box, SPEC);
    const started = await startedRun(box);
    const check = checkWithTests(
      box,
      'unit',
      'PASS',
      [
        { name: 'FR-101.1 a passing test', outcome: 'passed' },
        { name: 'FR-101.2 a failing test', outcome: 'failed' },
        { name: 'FR-101.5 a skipped test', outcome: 'skipped' },
      ],
      { problem: 'the report ends in the middle of a tag, so it was cut short' },
    );
    finish(box, started.claimed, runResult(started.claimed, { checks: [check] }));

    assert.deepEqual(storedTests(box, started.claimed.run.id), [
      // What might have passed after the cut could have failed, so no pass is trusted.
      { name: 'FR-101.1 a passing test', state: 'passed', acs: [] },
      // A failure and a skip are about the test that was read, so they still link.
      { name: 'FR-101.2 a failing test', state: 'failed', acs: ['FR-101.2'] },
      { name: 'FR-101.5 a skipped test', state: 'skipped', acs: ['FR-101.5'] },
    ]);
  } finally {
    box.close();
  }
});

test('FR-403.3 a package that did not build makes the report incomplete for its passing tests', async () => {
  const box = taskSandbox();
  try {
    approveChecks(box);
    approveSpecText(box, SPEC);
    const started = await startedRun(box);
    const check = {
      ...checkWithTests(box, 'unit', 'PASS', [{ name: 'FR-101.1 a passing test', outcome: 'passed' }]),
      tests: {
        format: 'go-test-json' as const,
        tests: [{ name: 'FR-101.1 a passing test', outcome: 'passed' as const }],
        failed_packages: ['example/broken'],
        problem: null,
      },
    };
    finish(box, started.claimed, runResult(started.claimed, { checks: [check] }));

    assert.deepEqual(storedTests(box, started.claimed.run.id), [
      { name: 'FR-101.1 a passing test', state: 'passed', acs: [] },
    ]);
  } finally {
    box.close();
  }
});

test('FR-404.1 per-test results are written once, with the evidence they belong to', async () => {
  const box = taskSandbox();
  try {
    approveChecks(box);
    approveSpecText(box, SPEC);
    const started = await startedRun(box);
    const check = checkWithTests(box, 'unit', 'PASS', [
      { name: 'FR-101.1 the spec reader > reads a heading', outcome: 'passed' },
    ]);
    const result = runResult(started.claimed, { checks: [check] });
    assert.equal(finish(box, started.claimed, result).kind, 'done');

    const rows = box.db.prepare('SELECT * FROM evidence WHERE run_id = ?').all(started.claimed.run.id);
    assert.equal(rows.length, 1);
    // Settling the same run again writes nothing: the run is no longer running.
    assert.deepEqual(finish(box, started.claimed, result), { kind: 'dropped', reason: 'the run is done' });
    assert.deepEqual(box.db.prepare('SELECT * FROM evidence WHERE run_id = ?').all(started.claimed.run.id), rows);
  } finally {
    box.close();
  }
});

test('FR-101.3 a criterion with no Verify pointer links no test, so it is shown as no test and fails no gate', async () => {
  const box = taskSandbox();
  try {
    approveChecks(box);
    // FR-101.6 writes no pointer at all; the criteria beside it still say how they are proven.
    approveSpecText(box, SPEC.replace('- FR-101.5 The unit report SHALL cite its own test id. Verify: T-SPEC-7', '- FR-101.5 The unit report SHALL cite its own test id. Verify: T-SPEC-7\n- FR-101.6 A criterion with no pointer needs no test.'));
    const started = await startedRun(box);
    const check = checkWithTests(box, 'unit', 'PASS', [
      { name: 'FR-101.6 a test that names it', outcome: 'passed' },
      { name: 'FR-101.1 a test that links', outcome: 'passed' },
    ]);
    finish(box, started.claimed, runResult(started.claimed, { checks: [check] }));

    assert.deepEqual(storedTests(box, started.claimed.run.id), [
      // Its name is the criterion's id, but a criterion with no pointer is proven by no check,
      // so nothing is said to cover it: coverage shows it as no test.
      { name: 'FR-101.6 a test that names it', state: 'passed', acs: [] },
      { name: 'FR-101.1 a test that links', state: 'passed', acs: ['FR-101.1'] },
    ]);

    const run = box.db.prepare('SELECT state, outcome FROM runs WHERE id = ?').get(started.claimed.run.id) as Record<string, unknown>;
    assert.equal(run['outcome'], 'verified', 'a criterion no test proves is not a gate failure by itself');
    const evidence = box.db.prepare('SELECT result FROM evidence WHERE run_id = ?').all(started.claimed.run.id);
    assert.deepEqual(
      evidence.map((entry) => entry['result']),
      ['PASS'],
    );
  } finally {
    box.close();
  }
});
