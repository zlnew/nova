import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { targetModule } from '../../src/cli/commands/target.ts';
import { BUILT_IN_DECISION_KINDS } from '../../src/decisions/kinds.ts';
import { runMergeQueue } from '../../src/merge/queue.ts';
import { TARGET_PAUSE_KIND, TARGET_RESUME_KIND } from '../../src/registry/names.ts';
import { listTargets } from '../../src/registry/targets.ts';
import { loadTask } from '../../src/tasks/store.ts';
import { commitPause, entryOf, mergeRequests, mergingBox, preparePause, queueEntry, queueRows, verifiedWork } from './helpers.ts';

/** Every source file under `src`, so a name declared twice can be found wherever it hides. */
function sourceFiles(directory: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) found.push(...sourceFiles(path));
    else if (entry.name.endsWith('.ts')) found.push(path);
  }
  return found;
}

/** The files that declare one exported constant, so a copy of it shows up by name. */
function declaredIn(name: string): string[] {
  const source = new URL('../../src/', import.meta.url).pathname;
  return sourceFiles(source)
    .filter((file) => new RegExp(`export const ${name} =`).test(readFileSync(file, 'utf8')))
    .map((file) => relative(source, file))
    .sort();
}

/** The stored target of the box's repo, as `nova target list` reads it. */
function mainTargetOf(box: Awaited<ReturnType<typeof mergingBox>>) {
  const target = listTargets(box.db, box.box.repoId).find((entry) => entry.branch === 'main');
  assert.ok(target !== undefined, 'the repo has a main target');
  return target;
}

test('FR-611.1 while the owner has paused a target nothing is merged into it, and its verification goes on', async () => {
  const box = await mergingBox();
  try {
    const first = await verifiedWork(box);
    queueEntry(box, first);
    assert.equal(mainTargetOf(box).paused, false, 'a target starts unpaused');

    const prepared = preparePause(box, TARGET_PAUSE_KIND, 'main');
    assert.equal(prepared.shown.facts['repo'], 'acme/app');
    assert.equal(prepared.shown.facts['branch'], 'main');
    assert.equal(prepared.shown.facts['queue'], 1, 'what is waiting for it is shown before the pause');
    commitPause(box, prepared);
    assert.equal(mainTargetOf(box).paused, true);

    const held = await runMergeQueue(box.deps());
    assert.equal(mergeRequests(box).length, 0, 'nothing is merged into a paused target');
    assert.match(entryOf(held, 'waiting').cause, /paused/);
    assert.equal(queueRows(box.db)[0]?.['state'], 'waiting', 'the entry keeps its place while the pause holds');

    // Verification goes on: a second change is run and comes out verified while the target is paused.
    const second = await verifiedWork(box);
    assert.equal(loadTask(box.db, second.task.key).state, 'VERIFIED');
    assert.equal(mainTargetOf(box).paused, true);
    await runMergeQueue(box.deps());
    assert.equal(mergeRequests(box).length, 0);

    // Lifting the pause lets the first entry go, in the order it joined the queue.
    commitPause(box, preparePause(box, TARGET_RESUME_KIND, 'main'));
    assert.equal(mainTargetOf(box).paused, false);
    const merged = await runMergeQueue(box.deps());
    assert.equal(entryOf(merged, 'merged').sha, box.repo.pulls.find((pull) => pull.merged)?.merge_commit_sha);
    assert.equal(mergeRequests(box).length, 1, 'one merge, the entry that was first in line');
    assert.equal(queueRows(box.db).filter((row) => row['state'] === 'done').length, 1);
    assert.equal(box.repo.pulls.filter((pull) => pull.merged).length, 1);
  } finally {
    await box.close();
  }
});

test('FR-611.1 the pause and its lifting are owner decisions this build serves, and a pause that is already set is refused', async () => {
  const kinds = BUILT_IN_DECISION_KINDS.map((kind) => kind.name);
  assert.equal(kinds.includes(TARGET_PAUSE_KIND), true, 'a normal start serves the pause');
  assert.equal(kinds.includes(TARGET_RESUME_KIND), true, 'and its lifting');
  const verbs = targetModule.verbs.map((verb) => verb.command);
  assert.equal(verbs.includes(TARGET_PAUSE_KIND), true);
  assert.equal(verbs.includes(TARGET_RESUME_KIND), true);
  // One name, one place: the command side and the store side cannot drift apart.
  assert.deepEqual(declaredIn('TARGET_PAUSE_KIND'), [join('registry', 'names.ts')]);
  assert.deepEqual(declaredIn('TARGET_RESUME_KIND'), [join('registry', 'names.ts')]);

  const box = await mergingBox();
  try {
    commitPause(box, preparePause(box, TARGET_PAUSE_KIND, 'main'));
    assert.throws(() => preparePause(box, TARGET_PAUSE_KIND, 'main'), /already paused/);
    assert.throws(() => preparePause(box, TARGET_RESUME_KIND, 'nope'), /No merge target "nope"/);
  } finally {
    await box.close();
  }
});
