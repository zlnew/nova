import assert from 'node:assert/strict';
import { test } from 'node:test';
import { main } from '../../src/cli/run.ts';
import { commitDecision, prepareDecision, type PreparedChallenge } from '../../src/decisions/challenge.ts';
import { needsDecisions } from '../../src/decisions/needs.ts';
import { decisionHandlers } from '../../src/decisions/ops.ts';
import {
  outcomeOf,
  finishRun,
  lastFailureOf,
  waivedVerdicts,
  type GateVerdict,
} from '../../src/runner/evidence.ts';
import { claimRun, resumeNeedsApproval } from '../../src/runner/queue.ts';
import type { GateEvidence, RunResult } from '../../src/runner/types.ts';
import type { ServiceRequest } from '../../src/service/ops.ts';
import { TASK_UNBLOCK_KIND } from '../../src/tasks/names.ts';
import { loadTask } from '../../src/tasks/store.ts';
import { listWaivers, WAIVABLE_GATES, waivedGates } from '../../src/waivers/live.ts';
import { waiverOpHandlers } from '../../src/waivers/ops.ts';
import { WAIVER_GRANT_KIND, WAIVER_REVOKE_KIND } from '../../src/waivers/names.ts';
import { memoryLogger, serviceInfo } from '../service/helpers.ts';
import { taskSandbox, type TaskSandbox } from '../tasks/helpers.ts';
import { checkEvidence, runResult, startedRun, type StartedRun } from '../evidence/helpers.ts';

const DAY_MS = 86_400_000;

/** The day the tests decide on, so an expiry is a number rather than a wait. */
const AT = new Date('2026-12-05T00:00:00.000Z');

/** A profile with one check, so a run has a checks gate and a profile to judge. */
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

/** The test-integrity gate as a run records it when a change weakened an expected value. */
function weakenedTest(): GateEvidence {
  const at = new Date().toISOString();
  return {
    gate: 'test-integrity',
    result: 'FAIL',
    findings: [{ file: 'test/math.test.ts', line: 5, kind: 'expected_changed', text: 'the expected value changed' }],
    summary: 'test/math.test.ts: the expected value changed',
    started_at: at,
    ended_at: at,
    artifacts: [],
  };
}

/** Settles one run with the gates the caller names. */
function finish(box: TaskSandbox, claimed: StartedRun['claimed'], gates: readonly GateEvidence[] = [weakenedTest()]) {
  const blobs = box.env.blobs;
  assert.ok(blobs !== undefined, 'the sandbox has a blob store');
  const result: RunResult = runResult(claimed, {
    checks: [checkEvidence(box, 'unit', 'PASS')],
    ...(gates.length === 0 ? {} : { gates }),
  });
  return finishRun(box.db, {
    run_id: claimed.run.id,
    result,
    config_digest: claimed.config_digest,
    spec_digests: claimed.spec_digests,
    blobs,
    owner_review: claimed.profile.owner_review,
    now: AT,
    aborted: false,
  });
}

/** A task whose run stopped on the test-integrity gate, and the run it stopped on. */
async function needsApproval(box: TaskSandbox): Promise<StartedRun> {
  approve(box);
  const started = await startedRun(box);
  const settled = finish(box, started.claimed);
  assert.equal(settled.kind === 'done' ? settled.outcome : '', 'needs_approval');
  assert.equal(loadTask(box.db, started.task.key).state, 'NEEDS_APPROVAL');
  const needed = needsDecisions(box.db).filter((item) => item.subject === started.task.key);
  assert.equal(needed[0]?.kind, 'task.needs_approval', 'the owner is told, not left waiting');
  assert.match(needed[0]?.cause ?? '', /nova waiver grant --task/);
  return started;
}

/** The waiver input `nova waiver grant` sends for one task. */
function grantInput(key: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    task: key,
    gate: 'test-integrity',
    rationale: 'the expected value was corrected on purpose',
    risk: 'one assertion stays weaker until it is restored',
    ...overrides,
  };
}

/** Prepares a waiver grant, as the command line does before the owner is asked. */
function prepareGrant(box: TaskSandbox, input: Record<string, unknown>, at: Date = AT): PreparedChallenge {
  return prepareDecision(
    box.kinds,
    box.db,
    { kind: WAIVER_GRANT_KIND, subject: String(input['task'] ?? `pr:${String(input['pr'])}`), input, now: at },
    box.env,
  );
}

/** Commits a prepared decision in the terminal route, as the owner's terminal does. */
function commit(box: TaskSandbox, prepared: PreparedChallenge, at: Date = AT) {
  return commitDecision(
    box.kinds,
    box.db,
    { challenge_id: prepared.challenge_id, route: 'terminal', typed: prepared.digest, now: at },
    box.env,
  );
}

/** Grants one waiver and answers the decision id. */
function grant(box: TaskSandbox, input: Record<string, unknown>, at: Date = AT): string {
  return commit(box, prepareGrant(box, input, at), at).decision_id;
}

function row(db: TaskSandbox['db'], sql: string, ...params: Array<string | number>): Record<string, unknown> {
  const found = db.prepare(sql).get(...params);
  assert.ok(found !== undefined, `expected a row from: ${sql}`);
  return found as Record<string, unknown>;
}

test('FR-409.1 a grant records the gate, the task or PR, the rationale, the risk accepted, the expiry, the route and the time', async () => {
  const box = taskSandbox();
  try {
    const started = await needsApproval(box);
    const failure = row(
      box.db,
      "SELECT id FROM evidence WHERE gate = 'test-integrity' ORDER BY rowid DESC LIMIT 1",
    );

    const prepared = prepareGrant(box, grantInput(started.task.key));
    const facts = prepared.shown.facts;
    assert.equal(facts['gate'], 'test-integrity');
    assert.equal(facts['task'], started.task.key);
    assert.equal(facts['repo'], 'acme/app');
    assert.deepEqual(facts['failing_evidence'], [String(failure['id'])], 'the failing row is named, not a path');
    assert.equal(facts['rationale'], 'the expected value was corrected on purpose');
    assert.equal(facts['risk'], 'one assertion stays weaker until it is restored');
    assert.equal(facts['days'], 14, 'a config that names no waiver_days gives fourteen');
    assert.match(String(facts['expiry']), /14 days after this decision is committed/);

    const granted = commit(box, prepared);
    const waiver = row(box.db, 'SELECT * FROM waivers WHERE decision_id = ?', granted.decision_id);
    assert.equal(waiver['gate'], 'test-integrity');
    assert.equal(waiver['task_id'], started.task.id);
    assert.equal(waiver['pr_id'], started.claimed.pr.id);
    assert.equal(waiver['rationale'], 'the expected value was corrected on purpose');
    assert.equal(waiver['risk'], 'one assertion stays weaker until it is restored');
    assert.equal(waiver['expires_at'], new Date(AT.getTime() + 14 * DAY_MS).toISOString());
    assert.equal(waiver['created_at'], AT.toISOString(), 'the time it was granted');
    assert.equal(waiver['revoked_decision_id'], null);

    // The route and the time are the decision's, and the grant is on the chain beside it.
    const decision = row(box.db, 'SELECT * FROM decisions WHERE id = ?', granted.decision_id);
    assert.equal(decision['route'], 'terminal');
    assert.equal(decision['kind'], WAIVER_GRANT_KIND);
    assert.equal(decision['created_at'], AT.toISOString());
    const event = row(box.db, "SELECT * FROM events WHERE type = 'waiver.granted' ORDER BY seq DESC LIMIT 1");
    assert.equal(event['actor'], 'owner');
    assert.equal(event['route'], 'terminal');
    const data = JSON.parse(String(event['data_json'])) as Record<string, unknown>;
    assert.equal(data['gate'], 'test-integrity');
    assert.equal(data['waiver'], waiver['id']);

    // The list reads it back as the owner will find it, through the service op as well.
    const handler = waiverOpHandlers()['waiver.list'];
    assert.ok(handler !== undefined);
    const answered = handler(
      { op: 'waiver.list', client: 'cli', version: '9.9.9', body: { live: true } },
      { db: box.db, log: memoryLogger(), info: serviceInfo({ home: box.home }) },
    ) as Array<Record<string, unknown>>;
    assert.equal(answered.length, 1);
    assert.equal(answered[0]?.['gate'], 'test-integrity');

    const listed = listWaivers(box.db, { now: AT });
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.state, 'live');
    assert.equal(listed[0]?.task, started.task.key);
    assert.equal(listed[0]?.route, 'terminal');
  } finally {
    box.close();
  }
});

test('FR-409.1 a waiver lasts waiver_days from the approved config, and a named number of days within the range', async () => {
  const box = taskSandbox();
  try {
    approve(box, { waiver_days: 3 });
    const started = await startedRun(box);
    finish(box, started.claimed);

    const fromConfig = prepareGrant(box, grantInput(started.task.key));
    assert.equal(fromConfig.shown.facts['days'], 3);
    assert.match(String(fromConfig.shown.facts['days_source']), /waiver_days/);
    const granted = commit(box, fromConfig);
    const waiver = row(box.db, 'SELECT * FROM waivers WHERE decision_id = ?', granted.decision_id);
    assert.equal(waiver['expires_at'], new Date(AT.getTime() + 3 * DAY_MS).toISOString());

    // A number the owner names wins over the config, and the range is the config's range.
    const named = prepareGrant(box, grantInput(started.task.key, { days: 90 }));
    assert.equal(named.shown.facts['days'], 90);
    for (const days of [0, 91]) {
      assert.throws(
        () => prepareGrant(box, grantInput(started.task.key, { days })),
        (error: unknown) => (error as { exitCode?: number }).exitCode === 4,
        `days ${String(days)} is outside 1 to 90`,
      );
    }
  } finally {
    box.close();
  }
});

test('FR-409.2 a live waiver shows the gate as WAIVED and leaves the evidence as it was', async () => {
  const box = taskSandbox();
  try {
    const started = await needsApproval(box);
    const before = box.db
      .prepare("SELECT * FROM evidence WHERE gate = 'test-integrity' ORDER BY rowid")
      .all() as Array<Record<string, unknown>>;
    assert.equal(before.length, 1);
    assert.equal(before[0]?.['result'], 'FAIL');
    assert.equal(lastFailureOf(box.db, started.task.id, AT)?.gates[0]?.result, 'FAIL', 'nothing is waived yet');

    grant(box, grantInput(started.task.key));

    // The evidence rows are the same bytes: a waiver is a view, never an update.
    const after = box.db
      .prepare("SELECT * FROM evidence WHERE gate = 'test-integrity' ORDER BY rowid")
      .all() as Array<Record<string, unknown>>;
    assert.deepEqual(after, before);
    for (const record of after) assert.notEqual(record['result'], 'WAIVED');

    // Read through the live waivers, the gate says WAIVED — and never PASS.
    const failure = lastFailureOf(box.db, started.task.id, AT);
    assert.equal(failure?.gates[0]?.gate, 'test-integrity');
    assert.equal(failure?.gates[0]?.result, 'WAIVED');
    const verdicts: readonly GateVerdict[] = [
      { gate: 'checks', kind: 'code', result: 'PASS', summary: 'unit passed' },
      { gate: 'test-integrity', kind: 'owner', result: 'FAIL', summary: 'the expected value changed' },
    ];
    const shown = waivedVerdicts(verdicts, waivedGates(box.db, { task_id: started.task.id, pr_id: started.claimed.pr.id }, AT));
    assert.equal(shown.find((verdict) => verdict.gate === 'test-integrity')?.result, 'WAIVED');
    assert.equal(outcomeOf(shown, false).state, 'VERIFIED');

    // The same content verified again passes on the waiver, and the row it writes still fails.
    const resumed = resumeNeedsApproval(box.db, { env: box.env, now: AT });
    assert.deepEqual([...resumed.resumed], [started.task.key]);
    const again = claimRun(box.db, { now: AT, env: box.env });
    assert.ok(again !== null, 'the waiver asked for the run');
    finish(box, again);
    assert.equal(loadTask(box.db, started.task.key).state, 'VERIFIED');
    const rowOf = row(box.db, "SELECT result FROM evidence WHERE run_id = ? AND gate = 'test-integrity'", again.run.id);
    assert.equal(rowOf['result'], 'FAIL', 'the gate is never recorded as a pass it did not make');
    assert.equal(listWaivers(box.db, { now: AT, live: true }).length, 1);
  } finally {
    box.close();
  }
});

test('FR-409.3 a waiver that expired before the merge makes its gate fail again', async () => {
  const box = taskSandbox();
  try {
    const started = await needsApproval(box);
    grant(box, grantInput(started.task.key, { days: 1 }));

    const scope = { task_id: started.task.id, pr_id: started.claimed.pr.id };
    assert.deepEqual([...waivedGates(box.db, scope, AT)], ['test-integrity'], 'it counts while it lasts');
    assert.equal(lastFailureOf(box.db, started.task.id, AT)?.gates[0]?.result, 'WAIVED');

    const later = new Date(AT.getTime() + 2 * DAY_MS);
    assert.deepEqual([...waivedGates(box.db, scope, later)], [], 'a day later it counts for nothing');
    assert.equal(lastFailureOf(box.db, started.task.id, later)?.gates[0]?.result, 'FAIL');
    assert.equal(listWaivers(box.db, { now: later, live: true }).length, 0);
    assert.equal(listWaivers(box.db, { now: later })[0]?.state, 'expired');

    // An expired waiver is not an answer, so nothing is re-run on it.
    assert.deepEqual([...resumeNeedsApproval(box.db, { env: box.env, now: later }).resumed], []);
  } finally {
    box.close();
  }
});

test('a revoked waiver ends at once, so only the gates a waiver names are waived', async () => {
  const box = taskSandbox();
  try {
    const started = await needsApproval(box);
    const granted = grant(box, grantInput(started.task.key));
    const waiver = row(box.db, 'SELECT * FROM waivers WHERE decision_id = ?', granted);
    const scope = { task_id: started.task.id, pr_id: started.claimed.pr.id };

    // One gate, not both: a config-change waiver says nothing about the weakened test.
    grant(box, grantInput(started.task.key, { gate: 'config-change', days: 2 }));
    assert.deepEqual([...waivedGates(box.db, scope, AT)].sort(), ['config-change', 'test-integrity']);

    // Revoking one leaves the other, and the gate it named fails again.
    const revoked = commit(
      box,
      prepareDecision(box.kinds, box.db, { kind: WAIVER_REVOKE_KIND, subject: String(waiver['id']), now: AT }, box.env),
      AT,
    );
    assert.equal(row(box.db, 'SELECT revoked_decision_id FROM waivers WHERE id = ?', String(waiver['id']))['revoked_decision_id'], revoked.decision_id);
    assert.deepEqual([...waivedGates(box.db, scope, AT)], ['config-change']);
    assert.equal(lastFailureOf(box.db, started.task.id, AT)?.gates[0]?.result, 'FAIL');
    assert.equal(listWaivers(box.db, { now: AT, live: true }).length, 1);
    assert.equal(listWaivers(box.db, { now: AT }).find((entry) => entry.id === waiver['id'])?.state, 'revoked');
    assert.deepEqual([...WAIVABLE_GATES], ['config-change', 'test-integrity']);

    // A revoked waiver is not an answer either: the same verdicts ask the owner again.
    const verdicts: readonly GateVerdict[] = [
      { gate: 'checks', kind: 'code', result: 'PASS', summary: 'unit passed' },
      { gate: 'test-integrity', kind: 'owner', result: 'FAIL', summary: 'the expected value changed' },
    ];
    assert.equal(outcomeOf(waivedVerdicts(verdicts, waivedGates(box.db, scope, AT)), false).state, 'NEEDS_APPROVAL');
    assert.deepEqual([...resumeNeedsApproval(box.db, { env: box.env, now: AT }).resumed], []);
  } finally {
    box.close();
  }
});

test('a waiver refuses a gate no owner may pass, and an agent or a script cannot grant one', async () => {
  const box = taskSandbox();
  try {
    const started = await needsApproval(box);

    // allowed-paths and checks are the change's own to fix, so no waiver names them.
    for (const gate of ['allowed-paths', 'checks', 'merge']) {
      assert.throws(
        () => prepareGrant(box, grantInput(started.task.key, { gate })),
        (error: unknown) =>
          (error as { exitCode?: number }).exitCode === 4 && /cannot be waived/.test(String((error as Error).message)),
        gate,
      );
    }

    // The API refuses a decision asked for by an agent, and says so on the chain.
    const handlers = decisionHandlers(box.kinds);
    const prepare = handlers['decision.prepare'];
    assert.ok(prepare !== undefined);
    const request: ServiceRequest = {
      op: 'decision.prepare',
      client: 'mcp',
      version: '9.9.9',
      body: { kind: WAIVER_GRANT_KIND, subject: started.task.key, input: grantInput(started.task.key) },
    };
    const context = { db: box.db, log: memoryLogger(), info: serviceInfo({ home: box.home }) };
    await assert.rejects(
      async () => prepare(request, context),
      (error: unknown) => (error as { exitCode?: number }).exitCode === 6,
    );
    const refused = row(box.db, "SELECT * FROM events WHERE type = 'decision.refused' ORDER BY seq DESC LIMIT 1");
    assert.equal(refused['actor'], 'agent:mcp');
    assert.equal(JSON.parse(String(refused['data_json']))['kind'], WAIVER_GRANT_KIND);

    // And the command line refuses --json and a terminal that is not one.
    const captured = { out: '', err: '' };
    const streams = {
      stdout: (text: string) => {
        captured.out += text;
      },
      stderr: (text: string) => {
        captured.err += text;
      },
    };
    const json = await main(
      ['waiver', 'grant', '--task', started.task.key, '--gate', 'test-integrity', '--rationale', 'r', '--risk', 's', '--json'],
      streams,
      { ...process.env, NOVA_HOME: '/nonexistent' },
    );
    assert.equal(json, 6);
    assert.match(captured.err, /owner decision/);
    assert.equal(captured.out, '');

    const scripted = await main(
      ['waiver', 'grant', '--task', started.task.key, '--gate', 'test-integrity', '--rationale', 'r', '--risk', 's'],
      { stdout: () => undefined, stderr: () => undefined },
      { ...process.env, NOVA_HOME: '/nonexistent' },
    );
    assert.equal(scripted, 6, 'a script has no terminal to decide in');
  } finally {
    box.close();
  }
});

test('task unblock is an owner decision that takes a blocked task back to READY with its retries reset', () => {
  const box = taskSandbox();
  try {
    const key = box.insertTask('BLOCKED');
    box.db.prepare('UPDATE tasks SET failures = 3 WHERE key = ?').run(key);

    const prepared = prepareDecision(box.kinds, box.db, { kind: TASK_UNBLOCK_KIND, subject: key, now: AT }, box.env);
    assert.equal(prepared.shown.facts['state'], 'BLOCKED');
    assert.equal(prepared.shown.facts['failures'], 3);
    const committed = commit(box, prepared);

    const after = loadTask(box.db, key);
    assert.equal(after.state, 'READY');
    assert.equal(after.failures, 0, 'the task gets its three attempts again');
    const event = row(box.db, "SELECT * FROM events WHERE type = 'task.transition' AND subject = ? ORDER BY seq DESC LIMIT 1", key);
    assert.equal(event['actor'], 'owner');
    assert.equal(JSON.parse(String(event['data_json']))['from'], 'BLOCKED');
    assert.equal(String(committed.decision_id).length > 0, true);

    // Only a blocked task waits for one.
    const ready = box.insertTask('READY');
    assert.throws(
      () => prepareDecision(box.kinds, box.db, { kind: TASK_UNBLOCK_KIND, subject: ready, now: AT }, box.env),
      (error: unknown) => (error as { exitCode?: number }).exitCode === 4,
    );
  } finally {
    box.close();
  }
});
