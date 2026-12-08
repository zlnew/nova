/**
 * What GitHub does with a verified head, run against GitHub itself.
 *
 * The landing verdict is a tree comparison: the commit GitHub names for a merge is read, and its
 * tree is compared with the tree the run judged. These tests prove the half GitHub owns, with
 * the reads the product makes: that a merge, a squash and a rebase of a head holding the
 * verified content land that content; that a head pushed straight onto the target is reported as
 * the head rather than as a merge; and that GitHub's own "update branch" leaves a commit the
 * clean-update shape recognises.
 */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { MergeMethod } from '../src/config/model.ts';
import type { GitHubAnswer } from '../src/publish/client.ts';
import { openSuite, waitForPull } from './harness.ts';

const suite = await openSuite();

after(async () => {
  assert.deepEqual(await suite.close(), [], 'every branch and pull request the file made is put back');
});

/** The answer to a call that has to have landed, as the body it carries. */
function landed<T>(answer: GitHubAnswer<T>, what: string): T {
  assert.equal(answer.ok, true, `${what}: ${JSON.stringify(answer)}`);
  if (!answer.ok) throw new Error(`${what} failed`);
  if (answer.notModified) throw new Error(`${what} answered no content`);
  return answer.body;
}

/** The methods a rule may name, in the order these tests exercise them. */
const METHODS: readonly MergeMethod[] = ['merge', 'squash', 'rebase'];

test('T-GH-03 a merge, a squash and a rebase of a head holding the verified content land that content', async () => {
  for (const method of METHODS) {
    const target = await suite.createBranch(`landing-target-${method}`);
    const head = await suite.createHead(`landing-head-${method}`, { [`${method}.txt`]: `${method} of the verified head\n` });
    const pull = await suite.openPull({ head: head.branch, base: target, title: `landing by ${method}` });

    // The merge result a verified run would push: git's own merge of the target tip and the head.
    const targetTip = await suite.refOf(target);
    assert.notEqual(targetTip, null, 'the target branch holds a tip');
    await suite.refetch();
    const mergeTree = await suite.reader.automaticMergeTree(targetTip as string, head.sha);
    assert.notEqual(mergeTree, null, 'the two sides merge without a conflict');
    assert.equal(await suite.reader.treeOf(head.sha), mergeTree, 'the head holds the merge result');

    const merged = landed(
      await suite.client.mergePull(pull.number, { sha: head.sha, merge_method: method }),
      `the ${method} of pull request ${String(pull.number)}`,
    );
    assert.equal(merged.merged, true, `GitHub merged the pull request by ${method}`);

    // The commit GitHub names for the landing is what the verdict compares against.
    await suite.refetch();
    assert.equal(
      await suite.reader.treeOf(merged.sha),
      mergeTree,
      `the landed tree of a ${method} is the tree the run judged`,
    );

    const read = landed(await suite.client.getPull(pull.number), `pull request ${String(pull.number)}`);
    assert.equal(read.merged, true);
    assert.equal(read.merge_commit_sha, merged.sha, 'the pull request names the commit the landing made');
  }
});

test('T-GH-04 a head pushed straight onto the target is reported as merged with merge_commit_sha equal to the head', async () => {
  const target = await suite.createBranch('push-target');
  const head = await suite.createHead('push-head', { 'pushed.txt': 'the head, pushed onto the target\n' });
  const pull = await suite.openPull({ head: head.branch, base: target, title: 'direct push' });

  const moved = await suite.request('PATCH', `/git/refs/heads/${encodeURIComponent(target)}`, { sha: head.sha, force: false });
  assert.equal(moved.status, 200, `moving the target onto the head answered ${String(moved.status)}`);

  const settled = await waitForPull(suite, pull.number, (read) => read.merged);
  assert.equal(settled.merge_commit_sha, head.sha, 'no merge commit was made: the head itself is the landing');
  assert.equal(settled.head.sha, settled.merge_commit_sha, 'the read the direct-push rule compares is the head it names');
});

test('T-GH-05 the commit GitHub makes for update-branch is the clean-update shape and not outside work', async () => {
  const target = await suite.createBranch('update-target');
  const head = await suite.createHead('update-head', { 'update.txt': 'the change the pull request is about\n' });
  const pull = await suite.openPull({ head: head.branch, base: target, title: 'update branch' });

  // The target moves under the pull request, which is what update-branch brings in.
  const tip = await suite.commit(target, { 'target-move.txt': 'the target moved\n' }, 'move the target');

  const updated = await suite.request('PUT', `/repos/${suite.owner}/${suite.name}/pulls/${String(pull.number)}/update-branch`, {});
  if (updated.status !== 202 && updated.status !== 200) {
    const cause = typeof updated.body === 'object' && updated.body !== null ? JSON.stringify(updated.body) : '';
    throw new Error(
      `update-branch answered ${String(updated.status)} ${cause}; enable "Allow update branch" on the throwaway repository and run again`,
    );
  }

  const settled = await waitForPull(suite, pull.number, (read) => read.head.sha !== head.sha);
  const updatedHead = settled.head.sha;
  await suite.refetch();

  const parents = await suite.reader.parentsOf(updatedHead);
  assert.notEqual(parents, null, 'the updated head can be read here');
  const [first, second] = (parents as readonly string[]) ?? [];
  assert.equal(parents?.length, 2, 'an update leaves a merge commit');
  assert.equal(first, head.sha, 'the first parent is the head it replaced');
  assert.equal(await suite.reader.onFirstParent(target, second as string), true, 'the second parent is on the target history');
  assert.equal(await suite.reader.ancestor(tip, second as string), true, 'the second parent is the move the update brought in');

  const automatic = await suite.reader.automaticMergeTree(first as string, second as string);
  assert.notEqual(automatic, null, 'git merges the two sides without a conflict');
  assert.equal(await suite.reader.treeOf(updatedHead), automatic, "the update holds git's own automatic merge");

  // The same two parents, with a tree a hand-made merge chose, is not that shape: the update
  // brings the target in without changing what the pull request is about.
  const headTree = (await suite.request('GET', `/git/commits/${head.sha}`)).body as Record<string, unknown>;
  const treeOfHead = (headTree['tree'] as Record<string, unknown>)['sha'];
  const handTree = await suite.request('POST', '/git/trees', { tree: [], base_tree: treeOfHead });
  assert.equal(handTree.status, 201, `creating the hand-made tree answered ${String(handTree.status)}`);
  const handMade = await suite.request('POST', '/git/commits', {
    message: 'a merge nobody in Nova made',
    tree: (handTree.body as Record<string, unknown>)['sha'],
    parents: [head.sha, second],
  });
  assert.equal(handMade.status, 201, `creating the hand-made merge answered ${String(handMade.status)}`);
  const handSha = (handMade.body as Record<string, unknown>)['sha'] as string;
  await suite.refetch();

  const handParents = await suite.reader.parentsOf(handSha);
  assert.equal(handParents?.length, 2, 'the hand-made merge has the same two parents');
  assert.equal(await suite.reader.onFirstParent(target, second as string), true, 'its second parent is on the target too');
  assert.notEqual(await suite.reader.treeOf(handSha), automatic, 'its tree is not the automatic merge, so it is outside work');
});
