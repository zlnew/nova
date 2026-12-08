/**
 * What the API does with a verified head, run against it.
 *
 * The landing verdict is a tree comparison: the commit named for a merge is read, and its tree
 * is compared with the tree the run judged. These checks prove the half GitHub owns, with the
 * reads the product makes: that a merge, a squash and a rebase of a head holding the verified
 * content land that content onto a target that moved under it; that a head pushed straight onto
 * the target is reported as the head rather than as a merge; and that "update branch" leaves a
 * commit the product's own clean-update read recognises.
 */
import assert from 'node:assert/strict';
import type { MergeMethod } from '../../src/config/model.ts';
import { cleanUpdateOf } from '../../src/poller/cycle.ts';
import type { Watch } from '../../src/poller/watched.ts';
import type { GitHubAnswer } from '../../src/publish/client.ts';
import { waitForPull, type Suite } from '../harness.ts';
import type { Check } from './check.ts';

/** The answer to a call that has to have landed, as the body it carries. */
function landed<T>(answer: GitHubAnswer<T>, what: string): T {
  assert.equal(answer.ok, true, `${what}: ${JSON.stringify(answer)}`);
  if (!answer.ok) throw new Error(`${what} failed`);
  if (answer.notModified) throw new Error(`${what} answered no content`);
  return answer.body;
}

/** The methods a rule may name, in the order these checks exercise them. */
const METHODS: readonly MergeMethod[] = ['merge', 'squash', 'rebase'];

/** The watch one branch has for the clean-update read: its own source, and the target it lands into. */
function watchOf(branch: string, target: string): Watch {
  return { branch, baseline: null, fromCreation: false, prTargets: [target], targets: [] };
}

export const LANDING_CHECKS: readonly Check[] = [
  {
    title:
      'T-GH-03 a merge, a squash and a rebase of a head holding the verified content land that content, each as a new commit',
    run: async (suite: Suite) => {
      for (const method of METHODS) {
        const target = await suite.createBranch(`landing-target-${method}`);
        const head = await suite.createHead(`landing-head-${method}`, { [`${method}.txt`]: `${method} of the verified head\n` });
        const pull = await suite.openPull({ head: head.branch, base: target, title: `landing by ${method}` });

        // The target moves under the pull request, so the landing cannot simply be the head.
        await suite.commit(target, { [`target-${method}.txt`]: `the target moved before the ${method}\n` }, 'move the target');
        await suite.refetch();
        const targetTip = await suite.refOf(target);
        assert.notEqual(targetTip, null, 'the target branch holds a tip');
        const headTree = await suite.reader.treeOf(head.sha);
        const mergeTree = await suite.reader.automaticMergeTree(targetTip as string, head.sha);
        assert.notEqual(mergeTree, null, 'the two sides merge without a conflict');
        assert.notEqual(mergeTree, headTree, 'the merge result is not simply the tree of the head');

        const merged = landed(
          await suite.client.mergePull(pull.number, { sha: head.sha, merge_method: method }),
          `the ${method} of pull request ${String(pull.number)}`,
        );
        assert.equal(merged.merged, true, `the pull request was merged by ${method}`);
        assert.notEqual(merged.sha, head.sha, `a ${method} makes a commit of its own`);
        assert.notEqual(merged.sha, targetTip, `a ${method} does not reuse the target tip`);

        // The commit named for the landing is what the verdict compares against.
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
    },
  },
  {
    title: 'T-GH-04 a head pushed straight onto the target is reported as merged with merge_commit_sha equal to the head',
    run: async (suite: Suite) => {
      const target = await suite.createBranch('push-target');
      const head = await suite.createHead('push-head', { 'pushed.txt': 'the head, pushed onto the target\n' });
      const pull = await suite.openPull({ head: head.branch, base: target, title: 'direct push' });

      const open = landed(await suite.client.getPull(pull.number), `pull request ${String(pull.number)}`);
      assert.equal(open.merged, false, 'nothing has landed yet');

      const moved = await suite.request('PATCH', `/git/refs/heads/${encodeURIComponent(target)}`, {
        sha: head.sha,
        force: false,
      });
      assert.equal(moved.status, 200, `moving the target onto the head answered ${String(moved.status)}`);

      const settled = await waitForPull(suite, pull.number, (read) => read.merged);
      assert.equal(settled.merge_commit_sha, head.sha, 'no merge commit was made: the head itself is the landing');
      assert.equal(settled.head.sha, settled.merge_commit_sha, 'the read the direct-push rule compares is the head it names');
    },
  },
  {
    title: 'T-GH-05 the commit GitHub makes for update-branch is the clean-update shape and not outside work',
    run: async (suite: Suite) => {
      const target = await suite.createBranch('update-target');
      const head = await suite.createHead('update-head', { 'update.txt': 'the change the pull request is about\n' });
      const pull = await suite.openPull({ head: head.branch, base: target, title: 'update branch' });

      // The target moves under the pull request, which is what update-branch brings in.
      const tip = await suite.commit(target, { 'target-move.txt': 'the target moved\n' }, 'move the target');

      const updated = await suite.request('PUT', `/pulls/${String(pull.number)}/update-branch`, {});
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
      assert.equal(parents?.length, 2, 'an update leaves a merge commit');
      const [first, second] = (parents as readonly string[]) ?? [];
      assert.equal(first, head.sha, 'the first parent is the head it replaced');
      assert.equal(await suite.reader.ancestor(tip, second as string), true, 'the second parent is the move the update brought in');

      // The product's own read decides it, on this very commit.
      const watch = watchOf(head.branch, target);
      assert.equal(
        await cleanUpdateOf(suite.reader, watch, updatedHead),
        head.sha,
        'the update is recognised as the clean update of that head',
      );

      // The same two parents, holding the head's own tree instead of the automatic merge, is a
      // commit the change did not come with: the product's read does not recognise it.
      const handMade = await suite.request('POST', '/git/commits', {
        message: 'a merge nobody in Nova made',
        tree: await suite.reader.treeOf(head.sha),
        parents: [head.sha, second],
      });
      assert.equal(handMade.status, 201, `creating the hand-made merge answered ${String(handMade.status)}`);
      const handSha = (handMade.body as Record<string, unknown>)['sha'] as string;
      // The commit is readable where the reads happen only when a ref holds it.
      await suite.createRef('hand-made-merge', handSha);
      await suite.refetch();
      assert.equal(await suite.reader.parentsOf(handSha).then((found) => found?.length ?? 0), 2, 'it has the same two parents');
      assert.equal(
        await cleanUpdateOf(suite.reader, watch, handSha),
        null,
        'a merge the change did not come with is outside work, not a clean update',
      );
    },
  },
];
