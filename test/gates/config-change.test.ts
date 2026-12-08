import assert from 'node:assert/strict';
import { test } from 'node:test';
import { approvedConfig } from '../../src/config/approved.ts';
import { main } from '../../src/cli/run.ts';
import { CONFIG_APPROVE_KIND } from '../../src/config/names.ts';
import { sha256Hex } from '../../src/core/canonical.ts';
import { commitDecision, prepareDecision } from '../../src/decisions/challenge.ts';
import { finishRun, gateResults, outcomeOf } from '../../src/runner/evidence.ts';
import type { GateInputs } from '../../src/runner/gates.ts';
import { claimRun, enqueueRun } from '../../src/runner/queue.ts';
import { runVerification } from '../../src/runner/run.ts';
import { transition } from '../../src/tasks/states.ts';
import { layoutOfBox, submitWork } from '../submit/helpers.ts';
import { configText, taskSandbox } from '../tasks/helpers.ts';
import { check, fixture } from '../runner/helpers.ts';

/** The digest of a version a runner-level test never approves. */
const OTHER_VERSION = sha256Hex('another version of the config');

function gates(overrides: Partial<GateInputs> = {}): GateInputs {
  return {
    config_digest: OTHER_VERSION,
    allowed_paths: [],
    task_allowed_paths: [],
    check_files: [],
    ...overrides,
  };
}

test('FR-406.1 a changed nova.yaml fails unless its bytes in the merge result are the approved version', async () => {
  const f = fixture();
  try {
    const base = f.rev('main');
    const approved = 'version: 1\n';
    const changed = 'version: 1\n# edited on the branch\n';
    const head = f.commit('feature/config', base, { 'nova.yaml': changed, 'src/a.ts': 'a\n' }, 'change the config');

    const refused = await f.run({
      head,
      targetTip: base,
      checks: [check('unit', 'true')],
      gates: gates({ config_digest: sha256Hex(approved), allowed_paths: ['**'] }),
    });
    const gate = (refused.gates ?? []).find((entry) => entry.gate === 'config-change');
    assert.equal(gate?.result, 'FAIL');
    assert.deepEqual(
      gate?.findings.map((finding) => [finding.file, finding.kind]),
      [['nova.yaml', 'config_changed']],
    );
    assert.match(gate?.findings[0]?.text ?? '', /not the approved version/);

    // The version the merge result holds is kept, so the owner can approve exactly it.
    const kept = gate?.artifacts ?? [];
    assert.deepEqual(
      kept.map((artifact) => artifact.name),
      ['nova.yaml'],
    );
    assert.equal(Buffer.from(f.blobs.get(String(kept[0]?.digest))).toString('utf8'), changed);

    // Only the config-change gate failed, so the owner is asked to approve the version.
    const refusedRows = gateResults(refused, f.blobs);
    assert.equal(refusedRows.rows.find((row) => row.gate === 'config-change')?.result, 'FAIL');
    assert.equal(outcomeOf(refusedRows.verdicts, false).state, 'NEEDS_APPROVAL');

    // The same diff passes once those bytes are the approved version: byte-equal is the rule.
    const equal = await f.run({
      head,
      targetTip: base,
      checks: [check('unit', 'true')],
      gates: gates({ config_digest: sha256Hex(changed), allowed_paths: ['**'] }),
    });
    const passed = (equal.gates ?? []).find((entry) => entry.gate === 'config-change');
    assert.equal(passed?.result, 'PASS');
    assert.deepEqual(passed?.findings, []);
    assert.equal(outcomeOf(gateResults(equal, f.blobs).verdicts, false).state, 'VERIFIED');
  } finally {
    f.dispose();
  }
});

test('FR-406.1 a diff changing a file a check declares in files fails the gate', async () => {
  const f = fixture();
  try {
    const base = f.rev('main');
    const head = f.commit('feature/deps', base, { 'package.json': '{}\n', 'src/a.ts': 'a\n' }, 'bump a dependency');
    const declared = check('unit', 'true', { files: ['package.json'] });

    const refused = await f.run({
      head,
      targetTip: base,
      checks: [declared],
      gates: gates({ allowed_paths: ['**'], check_files: ['package.json'] }),
    });
    const gate = (refused.gates ?? []).find((entry) => entry.gate === 'config-change');
    assert.equal(gate?.result, 'FAIL');
    assert.deepEqual(
      gate?.findings.map((finding) => [finding.file, finding.kind]),
      [['package.json', 'declared_file_changed']],
    );
    assert.match(gate?.findings[0]?.text ?? '', /needs a waiver/);

    // The gate itself is what a waiver names, so the failing row is the whole record of it.
    const { rows, verdicts } = gateResults(refused, f.blobs);
    assert.equal(rows.find((row) => row.gate === 'config-change')?.result, 'FAIL');
    assert.equal(outcomeOf(verdicts, false).state, 'NEEDS_APPROVAL');
    assert.equal(verdicts.find((verdict) => verdict.gate === 'config-change')?.kind, 'owner');

    // With no check declaring the file, the same diff passes: the failure is the declaration's.
    const undeclared = await f.run({
      head,
      targetTip: base,
      checks: [check('unit', 'true')],
      gates: gates({ allowed_paths: ['**'], check_files: [] }),
    });
    assert.equal((undeclared.gates ?? []).find((entry) => entry.gate === 'config-change')?.result, 'PASS');
  } finally {
    f.dispose();
  }
});

test('FR-406.1 config approve --task approves the version a run verified, and the next run passes the gate', async () => {
  const box = taskSandbox();
  try {
    const settings = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
      checks: { unit: { run: 'true', timeout_seconds: 30, proves: 'the unit check passes', report: 'none' } },
      profiles: {
        standard: { checks: ['unit'], owner_review: false, allowed_paths: ['**'] },
        narrow: { checks: [], owner_review: false, allowed_paths: ['src/**'] },
        open: { checks: [], owner_review: false },
      },
      ...extra,
    });
    box.approveConfig(settings());
    const approvedBefore = approvedConfig(box.db, box.env, box.repoId);
    assert.ok(approvedBefore !== undefined, 'a version binds before the work starts');

    // The branch changes the config the run is verified under, so the gate has something to judge.
    const changed = configText(settings({ lease_hours: 8 }));
    const submitted = await submitWork(box, { files: { 'nova.yaml': changed, 'src/work.ts': 'export const work = 1;\n' } });
    const blobs = box.env.blobs;
    assert.ok(blobs !== undefined, 'the sandbox has a blob store');
    const layout = layoutOfBox(box);

    const claimed = claimRun(box.db, { now: new Date(), env: box.env });
    assert.ok(claimed !== null, 'the submission was taken by a worker');
    assert.ok(claimed.task !== null, 'the run is about the task');
    assert.equal(claimed.task.key, submitted.task.key);
    const first = await runVerification(
      {
        run_id: claimed.run.id,
        repo: claimed.repo,
        head: claimed.run.head,
        target: claimed.pr.target,
        checks: claimed.checks,
        gates: claimed.gates,
      },
      { layout, blobs, env: box.git.env, store: () => undefined },
    );
    assert.equal(first.failure, null, 'the run reached a merge result');
    const firstGate = (first.gates ?? []).find((entry) => entry.gate === 'config-change');
    assert.equal(firstGate?.result, 'FAIL', 'the merge result is not the approved version');

    const settledFirst = finishRun(box.db, {
      run_id: claimed.run.id,
      result: first,
      config_digest: claimed.config_digest,
      spec_digests: claimed.spec_digests,
      blobs,
      owner_review: claimed.profile.owner_review,
      now: new Date(),
      aborted: false,
    });
    assert.equal(settledFirst.kind, 'done');
    assert.equal(settledFirst.kind === 'done' ? settledFirst.outcome : '', 'needs_approval');

    // `nova config approve --task <key>`: the version read is the one the run verified.
    const prepared = prepareDecision(
      box.kinds,
      box.db,
      { kind: CONFIG_APPROVE_KIND, subject: submitted.task.key, input: { task: submitted.task.key }, now: new Date() },
      box.env,
    );
    assert.equal(prepared.shown.facts['source'], `merge result of ${submitted.task.key}`);
    assert.equal(prepared.shown.facts['new_digest'], sha256Hex(changed));
    commitDecision(
      box.kinds,
      box.db,
      { challenge_id: prepared.challenge_id, route: 'terminal', typed: prepared.digest, now: new Date() },
      box.env,
    );

    const approvedAfter = approvedConfig(box.db, box.env, box.repoId);
    assert.equal(approvedAfter?.config.lease_hours, 8, 'the version the run verified binds now');
    assert.equal(
      (box.db.prepare("SELECT source FROM config_versions WHERE repo_id = ? AND status = 'approved'").get(box.repoId) as Record<string, unknown>)['source'],
      `merge result of ${submitted.task.key}`,
    );

    // The next run of the same content, with the version the approval bound.
    const now = new Date();
    transition(box.db, { key: submitted.task.key, to: 'VERIFYING', by: 'service', actor: 'service', route: 'service', now, data: { reason: 'a config approval re-runs the task' } });
    transition(box.db, { key: submitted.task.key, to: 'SUBMITTED', by: 'service', actor: 'service', route: 'service', now, data: { reason: 'the re-run is taken here as a fresh claim' } });
    enqueueRun(box.db, {
      pr_id: claimed.pr.id,
      head: claimed.run.head,
      config_digest: approvedAfter?.version.digest ?? '',
      now,
    });
    const claimedAgain = claimRun(box.db, { now: new Date(), env: box.env });
    assert.ok(claimedAgain !== null, 'the approved task is verified again');
    assert.notEqual(claimedAgain.config_digest, claimed.config_digest, 'a new version binds');

    const second = await runVerification(
      {
        run_id: claimedAgain.run.id,
        repo: claimedAgain.repo,
        head: claimedAgain.run.head,
        target: claimedAgain.pr.target,
        checks: claimedAgain.checks,
        gates: claimedAgain.gates,
      },
      { layout, blobs, env: box.git.env, store: () => undefined },
    );
    const secondGate = (second.gates ?? []).find((entry) => entry.gate === 'config-change');
    assert.equal(secondGate?.result, 'PASS', 'the approved version is the one in the merge result');

    const settledSecond = finishRun(box.db, {
      run_id: claimedAgain.run.id,
      result: second,
      config_digest: claimedAgain.config_digest,
      spec_digests: claimedAgain.spec_digests,
      blobs,
      owner_review: claimedAgain.profile.owner_review,
      now: new Date(),
      aborted: false,
    });
    assert.equal(settledSecond.kind, 'done');
    assert.equal(settledSecond.kind === 'done' ? settledSecond.outcome : '', 'verified');
  } finally {
    box.close();
  }
});

test('nova config approve names one task or one pull request, never both', async () => {
  const captured = { out: '', err: '' };
  const streams = {
    stdout: (text: string) => {
      captured.out += text;
    },
    stderr: (text: string) => {
      captured.err += text;
    },
  };

  // The flag is part of the command's grammar, whatever the service would answer afterwards.
  const code = await main(['config', 'approve', '--task', 'APP-1', '--pr', '3'], streams, { ...process.env, NOVA_HOME: '/nonexistent' });
  assert.equal(code, 2);
  assert.match(captured.err, /one task or one pull request/);
  assert.equal(captured.out, '');
});
