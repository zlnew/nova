import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { configText } from '../config/helpers.ts';
import type { StatusPayload } from '../../src/service/status.ts';
import { adminOf, listTargets, refreshTargets, type TargetRow } from '../../src/registry/targets.ts';
import { appFake } from '../access/helpers.ts';
import { ADMINS_BYPASS, PROTECTED, RULESET_STRICT } from '../fake/fixtures.ts';
import { runNova, sandbox, startService } from '../process/helpers.ts';
import { cloneWithRemote } from '../registry/helpers.ts';
import { approveInTerminal, seedBranches, targetSandbox } from './helpers.ts';

interface Envelope<T> {
  ok: boolean;
  data: T;
}

/** The `data` half of a successful `--json` envelope. */
function dataOf<T>(run: { stdout: string }): T {
  const envelope = JSON.parse(run.stdout) as Envelope<T>;
  assert.equal(envelope.ok, true);
  return envelope.data;
}

/** One target by branch name. */
function branchOf(targets: readonly TargetRow[], branch: string): TargetRow {
  const found = targets.find((target) => target.branch === branch);
  assert.ok(found !== undefined, `expected a target for ${branch}, saw ${targets.map((t) => t.branch).join(', ')}`);
  return found;
}

test('FR-610.1 nova target list reads classic protection and rulesets and shows each target with its level and reason', async () => {
  const box = sandbox();
  const { fake, env } = await appFake(box.root, 'octocat');
  const repo = fake.state.repos.get('acme/app');
  assert.ok(repo !== undefined);

  // Three targets, one per way a branch is held: classic protection, an admin bypass and a
  // ruleset only. `feature/x` is a source, never a target.
  repo.protect('develop', PROTECTED);
  repo.protect('dev/trial', ADMINS_BYPASS);
  repo.ruleset({ ...RULESET_STRICT, include: ['refs/heads/main'] });

  const clone = cloneWithRemote(box.root, 'app', 'git@github.com:acme/app.git');
  seedBranches(box.root, 'app', ['develop', 'dev/trial', 'main', 'feature/x']);
  const workspaceDir = box.path('personal');
  mkdirSync(workspaceDir);

  const service = await startService(box.home, { env });
  try {
    const steps = [
      ['workspace', 'add', workspaceDir, '--name', 'personal', '--json'],
      ['project', 'add', 'app', '--workspace', 'personal', '--json'],
      ['repo', 'add', clone, '--project', 'app', '--account', 'octocat', '--json'],
    ] as const;
    for (const args of steps) {
      const run = await runNova(box.home, args, { env });
      assert.equal(run.code, 0, run.stderr);
    }

    writeFileSync(
      `${clone}/nova.yaml`,
      configText({
        rules: [
          { source: 'feature/*', target: 'develop', merger: 'nova', profile: 'standard', method: 'squash' },
          { source: 'feature/*', target: 'dev/*', merger: 'owner', profile: 'standard', method: 'merge' },
          { source: 'dev/*', target: 'main', merger: 'owner', profile: 'standard', method: 'merge' },
        ],
      }),
    );
    const approved = await approveInTerminal(clone, box.home, env);
    assert.equal(approved.code, 0, approved.output);

    const listed = await runNova(box.home, ['target', 'list', '--json'], { env });
    assert.equal(listed.code, 0, listed.stderr);
    const targets = dataOf<TargetRow[]>(listed);
    assert.deepEqual(
      targets.map((target) => target.branch),
      ['dev/trial', 'develop', 'main'],
    );
    assert.deepEqual(
      targets.map((target) => [target.branch, target.trust, target.repo]),
      [
        ['dev/trial', 'L0', 'acme/app'],
        ['develop', 'L1', 'acme/app'],
        ['main', 'L1', 'acme/app'],
      ],
    );
    assert.equal(branchOf(targets, 'dev/trial').reason, 'admins bypass');
    assert.match(branchOf(targets, 'develop').reason, /classic protection/);
    assert.match(branchOf(targets, 'main').reason, /ruleset .*#7/);
    assert.equal(branchOf(targets, 'develop').paused, false);
    assert.equal(branchOf(targets, 'develop').queue, 0);

    const human = await runNova(box.home, ['target', 'list'], { env });
    assert.equal(human.code, 0, human.stderr);
    assert.match(human.stdout, /repo\s+branch\s+trust/);
    assert.match(human.stdout, /dev\/trial\s+L0\s+no\s+0\s+admins bypass/);

    // The same answer is what `nova status` shows, without asking GitHub again.
    const status = dataOf<StatusPayload>(await runNova(box.home, ['status', '--json'], { env }));
    assert.deepEqual(
      status.targets.map((target) => [target.branch, target.trust, target.reason]),
      targets.map((target) => [target.branch, target.trust, target.reason]),
    );
  } finally {
    await service.stop();
    await fake.close();
    box.dispose();
  }
});

test('FR-610.1 a repo whose GitHub access failed is not called and keeps the level it last read', async () => {
  const box = await targetSandbox({
    branches: ['develop'],
    protection: PROTECTED,
  });
  try {
    box.approve(
      configText({
        rules: [{ source: 'feature/*', target: 'develop', merger: 'nova', profile: 'standard', method: 'squash' }],
      }),
    );
    const first = await refreshTargets(box.db, box.gate(), { actor: 'service', route: 'service' });
    assert.deepEqual(
      first.map((target) => [target.branch, target.trust]),
      [['develop', 'L1']],
    );

    // The token stops working: the repo pauses, and the protection GitHub would now report is
    // no longer read. A paused repo is never called, so the stored level stands.
    box.db.prepare("UPDATE repos SET access = 'api_failed', access_cause = ? WHERE id = ?").run('the token was refused', box.repoId);
    box.fake.state.repos.get('acme/app')?.protection.delete('develop');
    const before = box.fake.requests.length;

    const paused = await refreshTargets(box.db, box.gate(), { actor: 'service', route: 'service' });
    assert.equal(box.fake.requests.length, before);
    assert.deepEqual(
      paused.map((target) => [target.branch, target.trust, target.reason]),
      [['develop', 'L1', first[0]?.reason ?? '']],
    );
  } finally {
    box.close();
  }
});

test('FR-610.1 a target read stores the level once, and a second read of the same protection adds no event', async () => {
  const box = await targetSandbox({
    branches: ['develop', 'dev/one', 'feature/x'],
    protection: ADMINS_BYPASS,
    rulesets: [{ ...RULESET_STRICT, id: 9, include: ['refs/heads/dev/one'] }],
  });
  try {
    box.approve(
      configText({
        rules: [
          { source: 'feature/*', target: ['develop', 'dev/*'], merger: 'nova', profile: 'standard', method: 'squash' },
        ],
      }),
    );

    const events = (): Array<Record<string, unknown>> =>
      box.db.prepare("SELECT subject, data_json FROM events WHERE type = 'target.trust_changed' ORDER BY seq").all() as Array<
        Record<string, unknown>
      >;

    const first = await refreshTargets(box.db, box.gate(), { actor: 'service', route: 'service' });
    assert.deepEqual(
      first.map((target) => [target.branch, target.trust, target.reason]),
      [
        ['dev/one', 'L1', first[0]?.reason ?? ''],
        ['develop', 'L0', 'admins bypass'],
      ],
    );
    assert.match(first[0]?.reason ?? '', /ruleset .*#9/);
    assert.equal(events().length, 2);

    // The rules did not change and neither did GitHub, so only the check time moves.
    const second = await refreshTargets(box.db, box.gate(), { actor: 'service', route: 'service' });
    assert.equal(second.length, 2);
    assert.equal(events().length, 2);
    assert.deepEqual(
      second.map((target) => [target.branch, target.trust]),
      first.map((target) => [target.branch, target.trust]),
    );

    // Both targets of the rules are stored, and the source branch the rules never name is not.
    assert.deepEqual(
      listTargets(box.db, box.repoId).map((target) => target.branch),
      ['dev/one', 'develop'],
    );
  } finally {
    box.close();
  }
});

test('FR-610.1 only the admin right recorded for the account lets classic protection be read', () => {
  assert.equal(adminOf(JSON.stringify({ admin: true, push: true })), true);
  assert.equal(adminOf(JSON.stringify({ admin: false, push: true })), false);
  assert.equal(adminOf('{}'), false);
  assert.equal(adminOf('not json'), false);
});
