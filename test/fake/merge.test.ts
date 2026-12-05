import assert from 'node:assert/strict';
import { test } from 'node:test';
import { call } from './call.ts';
import { sandbox } from './helpers.ts';
import type { ErrorBody, MergeBody, PullBody } from './fixtures.ts';
import { ADMINS_BYPASS, PROTECTED, RULESET_STRICT } from './fixtures.ts';
import type { FakeGitHub } from './github.ts';
import type { MergeMethod } from './state.ts';

const PULLS = '/repos/acme/widgets/pulls';

/** Posts the required check as passing on the pull request's head. */
async function verify(fake: FakeGitHub, token: string, context = 'nova/verify'): Promise<void> {
  const reply = await call(fake, '/repos/acme/widgets/statuses/head-one', {
    token,
    body: { state: 'success', context },
  });
  assert.equal(reply.status, 201);
}

function mergePull(fake: FakeGitHub, token: string, number: number, body: { sha?: string; merge_method?: MergeMethod }) {
  return call(fake, `${PULLS}/${number}/merge`, { token, method: 'PUT', body });
}

test('a merge with the wrong head sha is refused with 409', async (t) => {
  const { fake, owner, repo } = await sandbox(t, { protection: PROTECTED });
  const pull = repo.pull({ head: 'feature/one' });
  await verify(fake, owner);

  const reply = await mergePull(fake, owner, pull.number, { sha: 'head-two' });
  assert.equal(reply.status, 409);
  assert.equal((reply.json as ErrorBody).message, 'Head branch was modified. Review and try the merge again.');
});

test('a merge without the required check is refused with 405', async (t) => {
  const { fake, owner, repo } = await sandbox(t, { protection: PROTECTED });
  const pull = repo.pull({ head: 'feature/one' });

  const reply = await mergePull(fake, owner, pull.number, { sha: 'head-one' });
  assert.equal(reply.status, 405);
  assert.equal((reply.json as ErrorBody).message, 'Required status check "nova/verify" is expected.');
});

test('a merge with a pending required check is refused with 405', async (t) => {
  const { fake, owner, repo } = await sandbox(t, { protection: PROTECTED });
  const pull = repo.pull({ head: 'feature/one' });
  await call(fake, '/repos/acme/widgets/statuses/head-one', {
    token: owner,
    body: { state: 'pending', context: 'nova/verify' },
  });

  const reply = await mergePull(fake, owner, pull.number, { sha: 'head-one' });
  assert.equal(reply.status, 405);
  assert.equal((reply.json as ErrorBody).message, 'Required status check "nova/verify" is pending.');
});

test('a merge with a failed required check is refused with 405', async (t) => {
  const { fake, owner, repo } = await sandbox(t, { protection: PROTECTED });
  const pull = repo.pull({ head: 'feature/one' });
  await call(fake, '/repos/acme/widgets/statuses/head-one', {
    token: owner,
    body: { state: 'failure', context: 'nova/verify' },
  });

  const reply = await mergePull(fake, owner, pull.number, { sha: 'head-one' });
  assert.equal(reply.status, 405);
  assert.equal((reply.json as ErrorBody).message, 'Required status check "nova/verify" is failed.');
});

test('a merge of a head behind its target is refused under strict protection', async (t) => {
  const { fake, owner, repo } = await sandbox(t, { protection: PROTECTED });
  const pull = repo.pull({ head: 'feature/one' });
  await verify(fake, owner);

  repo.branch('develop', 'base-two');
  const refused = await mergePull(fake, owner, pull.number, { sha: 'head-one' });
  assert.equal(refused.status, 405);
  assert.equal((refused.json as ErrorBody).message, 'Required status check "nova/verify" is expected.');

  // Once the head carries the new tip it is up to date and the merge goes through.
  repo.commit({ sha: 'head-two', parents: ['head-one', 'base-two'], tree: 'tree-head' });
  repo.branch('feature/one', 'head-two');
  await call(fake, '/repos/acme/widgets/statuses/head-two', {
    token: owner,
    body: { state: 'success', context: 'nova/verify' },
  });
  const merged = await mergePull(fake, owner, pull.number, { sha: 'head-two' });
  assert.equal(merged.status, 200);
});

test('a head that was already behind the target when the pull was opened is refused', async (t) => {
  const { fake, owner, repo } = await sandbox(t, { protection: PROTECTED });
  // The target moved on after the feature branch was cut, so the pull opens on a stale head.
  repo.commit({ sha: 'base-two', parents: ['base-one'], tree: 'tree-base-two' });
  repo.branch('develop', 'base-two');
  const pull = repo.pull({ head: 'feature/one' });
  await verify(fake, owner);

  const reply = await mergePull(fake, owner, pull.number, { sha: 'head-one' });
  assert.equal(reply.status, 405);
  assert.equal((reply.json as ErrorBody).message, 'Required status check "nova/verify" is expected.');
});

test('an owner who may bypass protection merges without a status', async (t) => {
  const { fake, owner, repo } = await sandbox(t, { protection: ADMINS_BYPASS });
  const pull = repo.pull({ head: 'feature/one' });

  const reply = await mergePull(fake, owner, pull.number, { sha: 'head-one' });
  assert.equal(reply.status, 200);
  assert.equal((reply.json as MergeBody).merged, true);
});

test('a ruleset branch refuses a merge that its rules forbid', async (t) => {
  const { fake, owner, repo } = await sandbox(t, { ruleset: RULESET_STRICT });
  const pull = repo.pull({ head: 'feature/one' });

  const refused = await mergePull(fake, owner, pull.number, { sha: 'head-one' });
  assert.equal(refused.status, 405);
  assert.equal((refused.json as ErrorBody).message, 'Repository rule violations found');

  repo.rulesets.length = 0;
  repo.ruleset({ ...RULESET_STRICT, id: 8, current_user_can_bypass: 'always' });
  const allowed = await mergePull(fake, owner, pull.number, { sha: 'head-one' });
  assert.equal(allowed.status, 200);
});

test('a branch no ruleset includes is not held to the ruleset', async (t) => {
  const { fake, owner, repo } = await sandbox(t, {
    ruleset: { ...RULESET_STRICT, include: ['refs/heads/release'] },
  });
  const pull = repo.pull({ head: 'feature/one' });

  const reply = await mergePull(fake, owner, pull.number, { sha: 'head-one' });
  assert.equal(reply.status, 200);
});

test('merge, squash and rebase each create a new commit on the target', async (t) => {
  const { fake, owner, repo } = await sandbox(t, { protection: PROTECTED });
  repo.commit({ sha: 'head-one', parents: ['base-one'], tree: 'tree-head' });

  const methods: MergeMethod[] = ['merge', 'squash', 'rebase'];
  const shas: string[] = [];
  for (const method of methods) {
    repo.branch('develop', 'base-one');
    const pull = repo.pull({ head: 'feature/one', title: method });
    await verify(fake, owner);

    const reply = await mergePull(fake, owner, pull.number, { sha: 'head-one', merge_method: method });
    assert.equal(reply.status, 200, method);
    const body = reply.json as MergeBody;
    assert.equal(body.message, 'Pull Request successfully merged');
    assert.notEqual(body.sha, 'head-one', `${method} creates a commit`);

    const pullBody = (await call(fake, `${PULLS}/${pull.number}`, { token: owner })).json as PullBody;
    assert.equal(pullBody.merged, true, method);
    assert.equal(pullBody.state, 'closed');
    assert.equal(pullBody.merge_commit_sha, body.sha);
    assert.equal(repo.branches.get('develop'), body.sha);

    const commit = repo.commits.get(body.sha);
    assert.ok(commit !== undefined, `${method} records its commit`);
    assert.equal(commit.tree, 'tree-head');
    assert.deepEqual(commit.parents, method === 'merge' ? ['base-one', 'head-one'] : ['base-one']);
    shas.push(body.sha);
  }

  assert.equal(new Set(shas).size, methods.length);
});

test('a merged pull cannot be merged again', async (t) => {
  const { fake, owner, repo } = await sandbox(t, { protection: PROTECTED });
  const pull = repo.pull({ head: 'feature/one' });
  await verify(fake, owner);
  assert.equal((await mergePull(fake, owner, pull.number, { sha: 'head-one' })).status, 200);

  const again = await mergePull(fake, owner, pull.number, { sha: 'head-one' });
  assert.equal(again.status, 405);
  assert.equal((again.json as ErrorBody).message, 'Pull Request is not mergeable');
});

test('update-branch moves the head to a merge commit of the old head and the target tip', async (t) => {
  const { fake, owner, repo } = await sandbox(t, { protection: PROTECTED });
  const pull = repo.pull({ head: 'feature/one' });
  repo.commit({ sha: 'head-one', parents: ['base-one'], tree: 'tree-head' });
  await verify(fake, owner);
  repo.branch('develop', 'base-two');

  const reply = await call(fake, `${PULLS}/${pull.number}/update-branch`, {
    token: owner,
    method: 'PUT',
    body: { expected_head_sha: 'head-one' },
  });
  assert.equal(reply.status, 202);

  const updated = (await call(fake, `${PULLS}/${pull.number}`, { token: owner })).json as PullBody;
  assert.notEqual(updated.head.sha, 'head-one');
  assert.equal(repo.branches.get('feature/one'), updated.head.sha);

  const commit = repo.commits.get(updated.head.sha);
  assert.ok(commit !== undefined);
  assert.deepEqual(commit.parents, ['head-one', 'base-two']);
  // The updated tree is the merge of both sides, so it matches neither parent's tree.
  assert.notEqual(commit.tree, 'tree-head');
  assert.notEqual(commit.tree, 'tree-base-two');
  assert.match(commit.tree, /^merge-of-/);

  // The old head's statuses do not carry over to the new head.
  assert.equal(repo.statuses.get(updated.head.sha), undefined);
  const statuses = await call(fake, `/repos/acme/widgets/commits/${updated.head.sha}/statuses`, { token: owner });
  assert.deepEqual(statuses.json, []);

  // Up to date now: the merge with the new head goes through.
  await call(fake, `/repos/acme/widgets/statuses/${updated.head.sha}`, {
    token: owner,
    body: { state: 'success', context: 'nova/verify' },
  });
  const merged = await mergePull(fake, owner, pull.number, { sha: updated.head.sha });
  assert.equal(merged.status, 200);
});

test('update-branch refuses a wrong expected head and a head that is up to date', async (t) => {
  const { fake, owner, repo } = await sandbox(t, { protection: PROTECTED });
  const pull = repo.pull({ head: 'feature/one' });
  const path = `${PULLS}/${pull.number}/update-branch`;

  const wrong = await call(fake, path, { token: owner, method: 'PUT', body: { expected_head_sha: 'head-nine' } });
  assert.equal(wrong.status, 422);
  assert.equal((wrong.json as ErrorBody).message, 'Validation Failed');

  const current = await call(fake, path, { token: owner, method: 'PUT', body: { expected_head_sha: 'head-one' } });
  assert.equal(current.status, 422);
  assert.equal((current.json as ErrorBody).message, 'Validation Failed');
});

test('update-branch takes a tree the caller supplies', async (t) => {
  const { repo } = await sandbox(t, { protection: PROTECTED });
  const pull = repo.pull({ head: 'feature/one' });
  repo.branch('develop', 'base-two');

  const commit = repo.updateBranch(pull, 'tree-merged');
  assert.equal(commit.tree, 'tree-merged');
  assert.deepEqual(commit.parents, ['head-one', 'base-two']);
});

test('a direct push of the head marks the pull merged with the head sha', async (t) => {
  const { fake, owner, repo } = await sandbox(t, { protection: PROTECTED });
  const pull = repo.pull({ head: 'feature/one' });
  await verify(fake, owner);

  const landed = repo.push({ ref: 'develop', sha: 'head-one' });
  assert.deepEqual(
    landed.map((entry) => entry.number),
    [pull.number],
  );

  const body = (await call(fake, `${PULLS}/${pull.number}`, { token: owner })).json as PullBody;
  assert.equal(body.merged, true);
  assert.equal(body.merge_commit_sha, 'head-one');
  assert.equal(repo.branches.get('develop'), 'head-one');
});

test('a push that does not carry the head leaves the pull open', async (t) => {
  const { repo } = await sandbox(t, { protection: PROTECTED });
  const pull = repo.pull({ head: 'feature/one' });

  repo.push({ ref: 'develop', sha: 'base-two', parents: ['base-one'] });
  assert.equal(pull.merged, false);
  assert.equal(repo.branches.get('develop'), 'base-two');
});

test('merging a head that is behind an unprotected target lands a tree of both sides', async (t) => {
  const { fake, owner, repo } = await sandbox(t);
  const pull = repo.pull({ head: 'feature/one' });
  repo.branch('develop', 'base-two');
  repo.commit({ sha: 'base-two', parents: ['base-one'], tree: 'tree-base-two' });

  const reply = await call(fake, `${PULLS}/${pull.number}/merge`, {
    token: owner,
    method: 'PUT',
    body: { sha: 'head-one', merge_method: 'merge' },
  });
  assert.equal(reply.status, 200);
  const landed = repo.commits.get(repo.branches.get('develop') ?? '');
  assert.match(landed?.tree ?? '', /^merge-of-/);
});
