import assert from 'node:assert/strict';
import { test } from 'node:test';
import { waitFor } from '../process/helpers.ts';
import { dataOf, m2Rig, sh } from './m2-rig.ts';
import { addSecondRepo } from './two-repos.ts';

test('M2 two tasks on one repo and a third on a second repo, together: no crossed push, PR, status or body', async () => {
  const r = await m2Rig({ parallel: 3 });
  try {
    const second = await addSecondRepo(r.fixture, 'test -f src/ok.txt');
    const lib = r.fake.state.repo({ owner: 'acme', name: 'lib', default_branch: 'main' });
    r.fake.state.grant(lib, 'octocat', { admin: true, push: true });
    await waitFor(() => r.rows("SELECT access FROM repos WHERE id = ?", second.repoId)[0]?.['access'] === 'ok', 10_000, 'the second repo');

    const a = r.fixture.taskKey;
    const b = await r.task({ source: 'feature/two', objective: 'task b objective' });
    const c = second.taskKey;

    // The two app tasks are prepared one after the other in the owner's copy, then everything is
    // submitted back to back so the three runs overlap.
    const leaseA = String(dataOf(await r.mcp.call('nova_claim', { task: a, agent: 'claude' }))['lease_id']);
    const leaseB = String(dataOf(await r.mcp.call('nova_claim', { task: b, agent: 'claude' }))['lease_id']);
    const leaseC = String(dataOf(await r.mcp.call('nova_claim', { task: c, agent: 'claude' }))['lease_id']);
    sh(r.fixture.env, '-C', r.fixture.clone, 'fetch', '--quiet', 'origin');
    sh(r.fixture.env, '-C', r.fixture.clone, 'checkout', '--quiet', '-B', 'feature/one', 'origin/feature/one');
    const commitA = r.fixture.commit({ add: { 'src/ok.txt': 'a\n' }, message: 'work a' });
    sh(r.fixture.env, '-C', r.fixture.clone, 'checkout', '--quiet', '-B', 'feature/two', 'origin/main');
    const commitB = r.fixture.commit({ add: { 'src/ok.txt': 'b\n' }, message: 'work b' });
    sh(r.fixture.env, '-C', second.clone, 'fetch', '--quiet', 'origin');
    sh(r.fixture.env, '-C', second.clone, 'checkout', '--quiet', '-B', 'feature/one', 'origin/feature/one');
    const { writeFileSync, mkdirSync } = await import('node:fs');
    const { join } = await import('node:path');
    mkdirSync(join(second.clone, 'src'), { recursive: true });
    writeFileSync(join(second.clone, 'src', 'ok.txt'), 'c\n');
    sh(r.fixture.env, '-C', second.clone, 'add', '-A');
    sh(r.fixture.env, '-C', second.clone, 'commit', '--quiet', '--message', 'work c');
    const commitC = sh(r.fixture.env, '-C', second.clone, 'rev-parse', 'HEAD');

    await Promise.all([
      r.mcp.call('nova_submit', { task: a, lease_id: leaseA, commit: commitA }),
      r.mcp.call('nova_submit', { task: b, lease_id: leaseB, commit: commitB }),
      r.mcp.call('nova_submit', { task: c, lease_id: leaseC, commit: commitC }),
    ]);
    for (const key of [a, b, c]) assert.equal((await r.settled(key))['state'], 'VERIFIED', key);
    await waitFor(
      () => r.statuses(commitA).some((s) => s.state === 'success') && r.statuses(commitB).some((s) => s.state === 'success') && (lib.statuses.get(commitC) ?? []).some((s) => s.state === 'success'),
      30_000,
      'a success status on each of the three heads',
    );
    r.sync();

    // Pushes: each branch holds exactly its own commit, and the foreign commits are nowhere else.
    assert.equal(r.tip('feature/one'), commitA);
    assert.equal(r.tip('feature/two'), commitB);
    const libTip = sh(r.fixture.env, '-C', `${r.bare.replace(/app\.git$/, '')}lib.git`, 'rev-parse', 'refs/heads/feature/one');
    assert.equal(libTip, commitC);

    // Pull requests: one per task, in its own repo, each with its own body.
    const appPulls = r.repo.pulls;
    assert.equal(appPulls.length, 2);
    const pullA = appPulls.find((p) => p.head_ref === 'feature/one');
    const pullB = appPulls.find((p) => p.head_ref === 'feature/two');
    assert.ok(pullA !== undefined && pullB !== undefined);
    assert.equal(lib.pulls.length, 1);
    const pullC = lib.pulls[0];
    assert.ok(pullC !== undefined);
    assert.ok(pullA.body.includes(a) && !pullA.body.includes(b) && !pullA.body.includes(c));
    assert.ok(pullB.body.includes(b) && pullB.body.includes('task b objective') && !pullB.body.includes(a));
    assert.ok(pullC.body.includes(c) && !pullC.body.includes(a) && !pullC.body.includes(b));
    assert.ok(pullA.title.startsWith(`${a}: `) && pullB.title.startsWith(`${b}: `) && pullC.title.startsWith(`${c}: `));
    for (const [pull, head] of [[pullA, commitA], [pullB, commitB], [pullC, commitC]] as const) {
      assert.match(pull.body, new RegExp(`head ${head}`), `the body of ${pull.title} names its own head`);
    }

    // Statuses: each head carries only its own story, nothing on another head or another repo.
    for (const [commit, statuses] of [[commitA, r.statuses(commitA)], [commitB, r.statuses(commitB)], [commitC, (lib.statuses.get(commitC) ?? []).filter((s) => s.context === 'nova/verify')]] as const) {
      assert.deepEqual(statuses.map((s) => s.state), ['pending', 'pending', 'success'], commit);
    }
    assert.equal(r.repo.statuses.has(commitC), false, 'the lib head has no status in the app repo');
    assert.equal(lib.statuses.has(commitA) || lib.statuses.has(commitB), false, 'the app heads have no status in the lib repo');
    // The rows say the same.
    await waitFor(() => r.rows("SELECT * FROM statuses WHERE outcome != 'posted'").length === 0, 10_000, 'every status row to be marked posted');
    const rows = r.rows("SELECT sha, outcome FROM statuses ORDER BY rowid");
    assert.equal(rows.length, 9);
    assert.ok(rows.every((row) => row["outcome"] === "posted"), JSON.stringify(rows));
    assert.equal(new Set(rows.map((row) => row['sha'])).size, 3);
  } finally {
    await r.close();
  }
});
