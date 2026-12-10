/**
 * What a check writes into the clone, and what it may not change.
 *
 * A check runs code of the submitted commit, in a worktree linked to the bare clone every run of
 * the repository shares. So it can write anything in that clone: refs, the shallow boundary
 * file, graft and attribute files, the object and pack caches, its config. A run is only worth
 * what it judges, so none of it may change which objects the next run reads, merges or checks
 * out. Each test plants one of those the way a check does — most of them through a check, the
 * caches directly, which is the same bytes in the same place — and then asks the next run.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { GIT_HARDENED_ARGS, localGitEnv } from '../../src/runner/git.ts';
import { check, fixture, type Fixture } from './helpers.ts';

/** Every replacement ref the clone holds, loose or packed. */
function replaceRefs(f: Fixture, clone: string): string[] {
  return f
    .git(clone, ['for-each-ref', '--format=%(refname)', 'refs/replace/'])
    .split('\n')
    .filter((line) => line !== '');
}

/** A check that runs `script` in the worktree it is given, where the clone is reachable. */
function plant(script: string): ReturnType<typeof check> {
  return check('plant', script);
}

/**
 * Rewrites a commit-graph file so one commit is declared to have no parents.
 *
 * A commit-graph is not verified when git reads it: the format says where each commit's parents
 * are, and the trailing hash is over the file's own bytes, which the writer recomputes. So a
 * commit that has a parent can be declared a root, and git's ancestry answers — the ones a
 * merge result is built from — follow the file rather than the commit objects.
 */
function forgeParentless(file: string, commit: string): void {
  chmodSync(file, 0o644);
  const buffer = readFileSync(file);
  const hashBytes = 20;
  assert.equal(buffer.subarray(0, 4).toString('latin1'), 'CGPH', 'the file is a commit-graph');
  assert.equal(buffer.readUInt8(5), 1, 'the graph hashes with sha1');

  const chunks = new Map<string, number>();
  for (let index = 0; index < buffer.readUInt8(6); index += 1) {
    const at = 8 + index * 12;
    chunks.set(buffer.subarray(at, at + 4).toString('latin1'), Number(buffer.readBigUInt64BE(at + 4)));
  }
  const lookup = chunks.get('OIDL');
  const data = chunks.get('CDAT');
  const fanout = chunks.get('OIDF');
  assert.ok(lookup !== undefined && data !== undefined && fanout !== undefined, 'the graph holds the chunk a commit is found by');
  const commits = buffer.readUInt32BE(fanout + 255 * 4);

  const oid = Buffer.from(commit, 'hex');
  let found = -1;
  for (let index = 0; index < commits; index += 1) {
    const at = lookup + index * hashBytes;
    if (buffer.subarray(at, at + hashBytes).equals(oid)) {
      found = index;
      break;
    }
  }
  assert.notEqual(found, -1, 'the graph holds the commit it is forged for');

  // One entry per commit, from the data chunk to the next chunk or the trailing hash.
  const after = [...chunks.values()].filter((offset) => offset > data).sort((left, right) => left - right)[0];
  const end = after === undefined ? buffer.length - hashBytes : after;
  const width = (end - data) / commits;
  assert.equal(Number.isInteger(width), true, 'the entries are fixed width');

  // Both parent slots say "no parent": 0x70000000 is the format's marker for it.
  const entry = data + found * width + hashBytes;
  buffer.writeUInt32BE(0x70000000, entry);
  buffer.writeUInt32BE(0x70000000, entry + 4);
  buffer.writeUInt32BE(0, entry + 8);
  buffer.writeUInt32BE(0, entry + 12);

  const body = buffer.subarray(0, buffer.length - hashBytes);
  writeFileSync(file, Buffer.concat([body, createHash('sha1').update(body).digest()]));
}

test('a check cannot make a later run check out a commit nobody submitted', async () => {
  const f = fixture();
  try {
    const clone = f.bare();
    const withFile = f.commit('feature/with', 'main', { 'src/ok.txt': 'ok\n' }, 'adds the file');
    const withoutFile = f.commit('feature/without', 'main', { 'src/other.txt': 'other\n' }, 'lacks the file');

    // The check of one run declares that the commit without the file is the one with it.
    const first = await f.run({
      head: withFile,
      targetTip: f.rev('main'),
      checks: [plant(`git fetch --quiet local ${withFile} 2>/dev/null\ngit update-ref refs/replace/${withoutFile} ${withFile}\n`)],
    });
    assert.equal(first.failure, null);
    assert.deepEqual(replaceRefs(f, clone), [], 'a replacement ref a check writes does not outlive the run that wrote it');

    let sawFile: boolean | null = null;
    const second = await f.run({
      head: withoutFile,
      targetTip: f.rev('main'),
      checks: [check('look', 'test -f src/ok.txt')],
      deps: {
        store: (evidence) => {
          sawFile = existsSync(join(f.layout.runs, evidence.run_id, 'wt', 'src', 'ok.txt'));
        },
      },
    });

    assert.equal(sawFile, false, 'the checkout holds the content that was submitted, not another commit\'s');
    assert.equal(second.checks[0]?.result, 'FAIL', 'a commit without the file was not verified through another one');
    assert.deepEqual(replaceRefs(f, clone), [], 'the clone holds no replacement ref after the reset');
  } finally {
    f.dispose();
  }
});

test('a replacement ref packed into packed-refs is removed as well', async () => {
  const f = fixture();
  try {
    const clone = f.bare();
    const withFile = f.commit('feature/with', 'main', { 'src/ok.txt': 'ok\n' }, 'adds the file');
    const withoutFile = f.commit('feature/without', 'main', { 'src/other.txt': 'other\n' }, 'lacks the file');

    const first = await f.run({
      head: withFile,
      targetTip: f.rev('main'),
      checks: [plant(`git update-ref refs/replace/${withoutFile} ${withFile}\ngit pack-refs --all\n`)],
    });
    assert.equal(first.failure, null);
    assert.deepEqual(replaceRefs(f, clone), [], 'a packed replacement ref does not outlive the run that wrote it');
    assert.equal(readFileSync(join(clone, 'packed-refs'), 'utf8').includes('refs/replace/'), false, 'packed-refs holds no replacement');

    const second = await f.run({ head: withoutFile, targetTip: f.rev('main'), checks: [check('look', 'test -f src/ok.txt')] });
    assert.equal(second.checks[0]?.result, 'FAIL');
    assert.deepEqual(replaceRefs(f, clone), []);
  } finally {
    f.dispose();
  }
});

test('a forged commit-graph does not decide whether a commit holds the target tip', async () => {
  const f = fixture();
  try {
    const clone = f.bare();
    const tip = f.commit('main', 'main', { 'src/target.txt': 'target\n' }, 'target work');
    const head = f.commit('feature/x', tip, { 'src/feature.txt': 'feature\n' }, 'feature work');

    const first = await f.run({ head: tip, targetTip: tip });
    assert.equal(first.failure, null);

    // A check could write this graph; the same bytes in the same place are what it would write.
    f.git(clone, ['commit-graph', 'write', '--reachable']);
    const graph = join(clone, 'objects', 'info', 'commit-graph');
    forgeParentless(graph, head);
    assert.equal(
      f.git(clone, ['-c', 'core.commitGraph=true', 'rev-list', '--parents', '-n', '1', head]).trim(),
      head,
      'the forged graph hides the parent from git when the graph is read',
    );

    const second = await f.run({ head, targetTip: tip });
    assert.equal(second.failure, null, 'the run is decided from the objects, not from a cache a check can write');
    assert.equal(second.merge?.kind, 'head', 'the target tip is seen as an ancestor again');
    assert.equal(existsSync(join(clone, 'objects', 'info')), false, 'the cache is gone after the reset');
  } finally {
    f.dispose();
  }
});

test('a forged shallow file cannot turn a conflict into a verdict about nothing', async () => {
  const f = fixture();
  try {
    const clone = f.bare();
    const base = f.rev('main');
    const tip = f.commit('main', 'main', { 'README.md': 'theirs\n' }, 'target work');
    const head = f.commit('feature/x', base, { 'README.md': 'ours\n' }, 'feature work');

    const first = await f.run({ head: base, targetTip: base });
    assert.equal(first.failure, null);

    // Both histories are declared to end at the commit they were built on, so the commit the
    // two share is not reachable from either and the merge result would be about nothing.
    writeFileSync(join(clone, 'shallow'), `${head}\n${tip}\n`);

    const second = await f.run({ head, targetTip: tip });
    assert.equal(second.failure, null, 'the two histories are compared as the objects they are');
    assert.equal(second.merge?.kind, 'conflict');
    assert.deepEqual(second.merge?.kind === 'conflict' ? second.merge.paths : [], ['README.md']);
    assert.equal(existsSync(join(clone, 'shallow')), false, 'the boundary file is gone after the reset');
  } finally {
    f.dispose();
  }
});

test('the reset leaves nothing a check wrote into the clone that git reads', async () => {
  const f = fixture();
  try {
    const clone = f.bare();
    const tip = f.commit('main', 'main', { 'src/target.txt': 'target\n' }, 'target work');
    const head = f.commit('feature/x', tip, { 'src/feature.txt': 'feature\n' }, 'feature work');
    const elsewhere = join(f.root, 'elsewhere.git');
    f.git(f.root, ['init', '--bare', '--quiet', elsewhere]);

    const first = await f.run({ head: tip, targetTip: tip });
    assert.equal(first.failure, null);

    // Every file and ref below is one a check of a run in this clone can write.
    f.git(clone, ['update-ref', `refs/replace/${tip}`, head]);
    f.git(clone, ['update-ref', 'refs/heads/main', f.rev('main~1')]);
    f.git(clone, ['pack-refs', '--all']);
    writeFileSync(join(clone, 'shallow'), `${tip}\n`);
    writeFileSync(join(clone, 'config.worktree'), '[core]\n\tfsmonitor = false\n[commit]\n\tgpgsign = true\n');
    mkdirSync(join(clone, 'info'), { recursive: true });
    writeFileSync(join(clone, 'info', 'grafts'), '');
    mkdirSync(join(clone, 'objects', 'info'), { recursive: true });
    writeFileSync(join(clone, 'objects', 'info', 'alternates'), `${join(elsewhere, 'objects')}\n`);
    writeFileSync(join(clone, 'objects', 'info', 'commit-graph'), 'junk');
    writeFileSync(join(clone, 'objects', 'pack', 'multi-pack-index'), 'junk');

    const second = await f.run({ head, targetTip: tip });
    assert.equal(second.failure, null);
    assert.equal(second.merge?.kind, 'head');
    assert.equal(f.git(clone, ['rev-parse', 'refs/heads/main']).trim(), tip, 'the branch tip is the fetched one');

    assert.deepEqual(replaceRefs(f, clone), []);
    assert.equal(f.git(clone, ['for-each-ref']).includes('refs/replace/'), false);
    for (const path of ['shallow', 'config.worktree', 'info', join('objects', 'info'), join('objects', 'pack', 'multi-pack-index')]) {
      assert.equal(existsSync(join(clone, path)), false, `${path} is not there any more`);
    }
    const settings = f.git(clone, ['config', '--list']);
    assert.equal(/planted|gpgsign|fsmonitor|worktreeconfig/i.test(settings), false, 'the clone holds only the settings nova writes');
  } finally {
    f.dispose();
  }
});

test('git is told to ignore what a check can replace, graft or cache', () => {
  const env = localGitEnv({ PATH: '/usr/bin:/bin' });
  assert.ok(GIT_HARDENED_ARGS.includes('--no-replace-objects'), 'no call follows a replacement ref');
  assert.ok(GIT_HARDENED_ARGS.includes('core.commitGraph=false'), 'no call reads a commit-graph');
  assert.ok(GIT_HARDENED_ARGS.includes('core.multiPackIndex=false'), 'no call reads a multi-pack-index');
  assert.equal(env['GIT_NO_REPLACE_OBJECTS'], '1');
  assert.equal(env['GIT_GRAFT_FILE'], '/dev/null');
});
