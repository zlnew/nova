import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { configText } from '../config/helpers.ts';
import type { StatusPayload } from '../../src/service/status.ts';
import { adminOf, listTargets, refreshTargets, type TargetRow } from '../../src/registry/targets.ts';
import { appFake } from '../access/helpers.ts';
import { ADMINS_BYPASS, PROTECTED, RULESET_STRICT } from '../fake/fixtures.ts';
import { runNova, sandbox, startService, waitFor } from '../process/helpers.ts';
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

test('FR-610.1 a repo whose GitHub access failed is not called and its targets become L0 unreadable', async () => {
  const box = await targetSandbox({
    branches: ['develop'],
    protection: PROTECTED,
  });
  const changes = (): Array<Record<string, unknown>> =>
    box.db
      .prepare("SELECT data_json FROM events WHERE type = 'target.trust_changed' ORDER BY seq")
      .all() as Array<Record<string, unknown>>;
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

    // The token stops working: the repo pauses. The protection that could once be read can
    // no longer be, so the target says so instead of repeating an old L1.
    box.db
      .prepare("UPDATE repos SET access = 'api_failed', access_cause = ? WHERE id = ?")
      .run('the token for "octocat" was refused (401)', box.repoId);
    box.fake.state.repos.get('acme/app')?.protection.delete('develop');
    const before = box.fake.requests.length;

    const paused = await refreshTargets(box.db, box.gate(), { actor: 'service', route: 'service' });
    assert.equal(box.fake.requests.length, before);
    assert.equal(paused.length, 1);
    assert.equal(paused[0]?.trust, 'L0');
    assert.match(paused[0]?.reason ?? '', /^unreadable \(.*access/);
    assert.match(paused[0]?.reason ?? '', /401/);
    assert.equal(changes().length, 2);
    assert.match(String(changes()[1]?.['data_json']), /unreadable/);
  } finally {
    box.close();
  }
});

test('FR-610.1 the access check that pauses a repo turns its targets L0 without a target read', async () => {
  const box = sandbox();
  const { fake, env } = await appFake(box.root, 'octocat');
  const repo = fake.state.repos.get('acme/app');
  assert.ok(repo !== undefined);
  repo.protect('develop', PROTECTED);
  const clone = cloneWithRemote(box.root, 'app', 'git@github.com:acme/app.git');
  seedBranches(box.root, 'app', ['develop']);
  const workspaceDir = box.path('personal');
  mkdirSync(workspaceDir);

  // A short poll cycle, so the access re-check runs inside the test.
  const polled = { ...env, NOVA_POLL_MS: '100' };
  const service = await startService(box.home, { env: polled });
  try {
    const steps = [
      ['workspace', 'add', workspaceDir, '--name', 'personal', '--json'],
      ['project', 'add', 'app', '--workspace', 'personal', '--json'],
      ['repo', 'add', clone, '--project', 'app', '--account', 'octocat', '--json'],
    ] as const;
    for (const args of steps) {
      const run = await runNova(box.home, args, { env: polled });
      assert.equal(run.code, 0, run.stderr);
    }
    writeFileSync(
      `${clone}/nova.yaml`,
      configText({
        rules: [{ source: 'feature/*', target: 'develop', merger: 'nova', profile: 'standard', method: 'squash' }],
      }),
    );
    const approved = await approveInTerminal(clone, box.home, polled);
    assert.equal(approved.code, 0, approved.output);
    assert.deepEqual(
      dataOf<TargetRow[]>(await runNova(box.home, ['target', 'list', '--json'], { env: polled })).map((target) => target.trust),
      ['L1'],
    );

    // Every token is refused from now on. Nothing asks for a target again: the access check
    // alone has to turn the stored level into an unreadable one.
    const protectionReads = (): number =>
      fake.requests.filter((request) => request.path.includes('/protection') || request.path.includes('/rules')).length;
    const readsBefore = protectionReads();
    fake.state.accounts.clear();

    let seen: StatusPayload | undefined;
    await waitFor(
      async () => {
        const status = dataOf<StatusPayload>(await runNova(box.home, ['status', '--json'], { env: polled }));
        seen = status;
        return status.repos[0]?.access !== 'ok' && status.targets[0]?.trust === 'L0';
      },
      20_000,
      'the paused repo to make its target L0',
    );
    assert.equal(protectionReads(), readsBefore);
    assert.match(seen?.targets[0]?.reason ?? '', /^unreadable \(.*(access|401)/);
  } finally {
    await service.stop();
    await fake.close();
    box.dispose();
  }
});

test('FR-610.1 a clone whose remote cannot be listed turns its targets L0 unreadable', async () => {
  const box = await targetSandbox({ branches: ['develop'], protection: PROTECTED });
  try {
    box.approve(
      configText({
        rules: [{ source: 'feature/*', target: 'develop', merger: 'nova', profile: 'standard', method: 'squash' }],
      }),
    );
    assert.deepEqual(
      (await refreshTargets(box.db, box.gate(), { actor: 'service', route: 'service' })).map((target) => target.trust),
      ['L1'],
    );
    const before = box.fake.requests.length;

    // The remote is gone: which branches exist can no longer be read, so no stored target of
    // this repo may keep claiming L1.
    rmSync(join(box.root, 'remotes'), { recursive: true, force: true });
    const unreadable = await refreshTargets(box.db, box.gate(), { actor: 'service', route: 'service' });
    assert.equal(box.fake.requests.length, before);
    assert.deepEqual(
      unreadable.map((target) => [target.branch, target.trust]),
      [['develop', 'L0']],
    );
    assert.match(unreadable[0]?.reason ?? '', /^unreadable \(.*(remote|ls-remote)/);
  } finally {
    box.close();
  }
});

test('FR-610.1 an approved config that cannot be loaded turns its targets L0 unreadable', async () => {
  const box = await targetSandbox({ branches: ['develop'], protection: PROTECTED });
  try {
    box.approve(
      configText({
        rules: [{ source: 'feature/*', target: 'develop', merger: 'nova', profile: 'standard', method: 'squash' }],
      }),
    );
    assert.deepEqual(
      (await refreshTargets(box.db, box.gate(), { actor: 'service', route: 'service' })).map((target) => target.trust),
      ['L1'],
    );

    // The approved bytes are gone, so the rules that name the targets cannot be read. The
    // rows stay, because an unreadable config says nothing about which branches are targets.
    rmSync(join(box.root, 'blobs'), { recursive: true, force: true });
    const unreadable = await refreshTargets(box.db, box.gate(), { actor: 'service', route: 'service' });
    assert.deepEqual(
      unreadable.map((target) => [target.branch, target.trust]),
      [['develop', 'L0']],
    );
    assert.match(unreadable[0]?.reason ?? '', /^unreadable \(/);
  } finally {
    box.close();
  }
});

test('FR-610.1 a cancelled target read writes nothing', async () => {
  const box = await targetSandbox({ branches: ['develop'], protection: PROTECTED });
  const changes = (): number =>
    (box.db.prepare("SELECT COUNT(*) AS count FROM events WHERE type = 'target.trust_changed'").get() as { count: number })
      .count;
  try {
    box.approve(
      configText({
        rules: [{ source: 'feature/*', target: 'develop', merger: 'nova', profile: 'standard', method: 'squash' }],
      }),
    );
    const read = await refreshTargets(box.db, box.gate(), { actor: 'service', route: 'service' });
    assert.deepEqual(
      read.map((target) => [target.branch, target.trust]),
      [['develop', 'L1']],
    );
    const events = changes();

    // A read cancelled while GitHub is answering decides nothing: the stored level stands,
    // no event is appended and no unreadable reason is written.
    box.fake.slow(300);
    box.fake.state.repos.get('acme/app')?.protection.delete('develop');
    const controller = new AbortController();
    const cancelled = refreshTargets(
      box.db,
      { ...box.gate(), signal: controller.signal },
      { actor: 'service', route: 'service' },
    );
    setTimeout(() => controller.abort(), 30);
    const after = await cancelled;
    assert.deepEqual(
      after.map((target) => [target.branch, target.trust]),
      [['develop', 'L1']],
    );
    assert.equal(changes(), events);

    // With nothing stored, a cancelled read stores nothing either.
    box.db.prepare('DELETE FROM targets WHERE repo_id = ?').run(box.repoId);
    const early = new AbortController();
    early.abort();
    assert.deepEqual(await refreshTargets(box.db, { ...box.gate(), signal: early.signal }, { actor: 'service', route: 'service' }), []);
    assert.equal(changes(), events);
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
