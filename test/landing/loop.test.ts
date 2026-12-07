import assert from 'node:assert/strict';
import { test } from 'node:test';
import { configText } from '../tasks/helpers.ts';
import { waitFor } from '../process/helpers.ts';
import { m2Rig, sh, type M2Rig } from '../qa/m2-rig.ts';
import type { PullRequest } from '../fake/state.ts';

/**
 * The config the whole loop runs under: one branch Nova merges, one the owner merges on GitHub.
 *
 * Both land by squash, which is the method a rule has to name for Nova to make the call at all
 * (FR-606.1) and the one an owner's click uses here.
 */
const CONFIG = configText({
  checks: {
    unit: {
      run: 'test -f src/ok.txt',
      timeout_seconds: 60,
      proves: 'the work adds the file the task is about',
      report: 'none',
    },
  },
  profiles: {
    standard: { checks: ['unit'], owner_review: false, allowed_paths: ['**'] },
    narrow: { checks: [], owner_review: false, allowed_paths: ['src/**'] },
    open: { checks: [], owner_review: false, allowed_paths: ['**'] },
  },
  rules: [
    { source: ['feature/nova*'], target: ['main'], merger: 'nova', profile: 'standard', method: 'squash' },
    { source: ['feature/owner*'], target: ['main'], merger: 'owner', profile: 'standard', method: 'squash' },
  ],
});

/** The task's state and landing, as the store holds them. */
function taskRowOf(r: M2Rig, key: string): Record<string, unknown> {
  const row = r.rows('SELECT state, landing FROM tasks WHERE key = ?', key)[0];
  assert.ok(row !== undefined, `no task ${key}`);
  return row;
}

/** The pull request one branch has, once the service has opened it. */
function pullOf(r: M2Rig, branch: string): PullRequest {
  const pull = r.pulls(branch)[0];
  assert.ok(pull !== undefined, `no pull request from ${branch}`);
  return pull;
}

/** The etag the store kept for the last answer about one pull request. */
function etagOf(r: M2Rig, number: number): string | null {
  const row = r.rows('SELECT pr_etag FROM managed_prs WHERE number = ?', String(number))[0];
  const etag = row?.['pr_etag'];
  return etag === null || etag === undefined ? null : String(etag);
}

/** Merges one pull request through the API, as the owner clicking the button on GitHub does. */
async function mergeOnGitHub(r: M2Rig, pull: PullRequest): Promise<void> {
  const answer = await fetch(`${r.fake.url}/repos/acme/app/pulls/${String(pull.number)}/merge`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${r.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ merge_method: 'squash' }),
  });
  assert.equal(answer.status, 200, await answer.text());
}

test('FR-608.1 the whole loop over the real service: verified, merged by Nova or by the owner, then completed', async () => {
  const r = await m2Rig({ config: CONFIG, pollMs: 250 });
  try {
    // The change Nova's own queue merges.
    const novaKey = await r.task({ source: 'feature/nova-one', objective: 'the change Nova merges' });
    const novaWork = await r.work(novaKey, { files: { 'src/ok.txt': 'nova\n' } });
    assert.equal((await r.settled(novaKey))['state'], 'VERIFIED');
    assert.equal(taskRowOf(r, novaKey)['landing'], null, 'nothing has landed yet');

    await waitFor(() => r.pulls('feature/nova-one').some((pull) => pull.merged), 40_000, 'Nova to merge');
    const novaPull = pullOf(r, 'feature/nova-one');
    assert.equal(novaPull.merge_method, 'squash', 'the method the rule names');
    // The merge really moved the target in the bare remote, so what lands is a tree anything reads.
    assert.equal(
      sh(r.fixture.env, '-C', r.bare, 'rev-parse', 'refs/heads/main'),
      novaPull.merge_commit_sha,
    );

    await waitFor(() => taskRowOf(r, novaKey)['state'] === 'COMPLETED', 40_000, `${novaKey} to complete`);
    assert.equal(taskRowOf(r, novaKey)['landing'], 'verified');
    assert.deepEqual(
      r.rows("SELECT kind FROM outside_work WHERE to_sha = ?", String(novaPull.merge_commit_sha)),
      [],
      "Nova's own merge is not outside work",
    );

    // The change the owner merges on GitHub, on a branch its own rule hands over.
    const ownerKey = await r.task({ source: 'feature/owner-one', objective: 'the change the owner merges' });
    // The target already holds the file the check looks for, so this change adds one of its own.
    await r.work(ownerKey, { files: { 'src/owner.txt': 'the owner writes this\n' } });
    assert.equal((await r.settled(ownerKey))['state'], 'VERIFIED');
    const ownerPull = pullOf(r, 'feature/owner-one');
    await waitFor(() => ownerPull.head_sha !== null && ownerPull.merged === false, 10_000, 'the owner pull request');

    // A cycle has already read the open pull request, so the etag of its last answer is stored.
    await waitFor(
      () => etagOf(r, ownerPull.number) !== null,
      20_000,
      'a cycle to read the open pull request',
    );
    // The owner merges while nothing of Nova's is running, and the service starts again over the
    // same store: the answer it stored before is not the merge, so the merge is still there to see.
    await r.service.stop('SIGKILL');
    await mergeOnGitHub(r, ownerPull);
    await r.restart();

    await waitFor(() => taskRowOf(r, ownerKey)['state'] === 'COMPLETED', 40_000, `${ownerKey} to complete`);
    assert.equal(taskRowOf(r, ownerKey)['landing'], 'verified');
    assert.equal(
      r.rows('SELECT verdict FROM landings').map((row) => row['verdict']).sort().join(','),
      'verified,verified',
      'both landings compared equal trees',
    );

    // Neither landing is reported as work somebody else did.
    assert.deepEqual(r.rows('SELECT kind FROM outside_work'), []);
    // The commit Nova pushed is the one the target holds after its merge.
    assert.equal(
      sh(r.fixture.env, '-C', r.bare, 'rev-parse', `refs/heads/feature/nova-one`),
      novaWork.commit,
    );
  } finally {
    await r.close();
  }
});
