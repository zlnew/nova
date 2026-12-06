import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture } from '../runner/helpers.ts';
import { baseWith, commitChange, integrity, move, pairs, remove, write } from './helpers.ts';

const SNAP = 'rendered output\n';
const GOLDEN = 'the golden output\n';

test('FR-405.1 a changed or deleted snapshot is a finding, and an added snapshot is allowed', async () => {
  const f = fixture();
  try {
    const base = baseWith(f, {
      'src/__snapshots__/render.snap': SNAP,
      'golden/view.golden': GOLDEN,
    });

    const changed = commitChange(f, 'feature/snapshot', base, 'change the snapshot', (seed) => {
      write(seed, 'src/__snapshots__/render.snap', 'other output\n');
      write(seed, 'golden/view.golden', 'another golden output\n');
    });
    const updated = await integrity(f, changed, base);
    assert.equal(updated.result, 'FAIL');
    assert.deepEqual(pairs(updated).sort(), [
      ['golden/view.golden', 'snapshot_changed'],
      ['src/__snapshots__/render.snap', 'snapshot_changed'],
    ]);
    assert.deepEqual(updated.findings.map((finding) => finding.line), [null, null]);

    const deleted = commitChange(f, 'feature/deleted', base, 'delete the snapshot', (seed) => {
      remove(seed, 'src/__snapshots__/render.snap');
    });
    const gone = await integrity(f, deleted, base);
    assert.equal(gone.result, 'FAIL');
    assert.deepEqual(pairs(gone), [['src/__snapshots__/render.snap', 'snapshot_changed']]);

    // An added snapshot is a new expectation, not a weakened one.
    const added = commitChange(f, 'feature/added', base, 'add a snapshot', (seed) => {
      write(seed, 'src/__snapshots__/fresh.snap', 'a new expectation\n');
      write(seed, 'testdata/fixture.txt', 'a fixture\n');
    });
    assert.deepEqual((await integrity(f, added, base)).findings, []);

    // A snapshot moved without a change is the same file under a new name.
    const renamed = commitChange(f, 'feature/renamed', base, 'move the snapshot', () => {
      move(f, 'src/__snapshots__/render.snap', 'src/__snapshots__/output.snap');
    });
    const same = await integrity(f, renamed, base);
    assert.equal(same.result, 'PASS');
    assert.deepEqual(same.findings, []);
  } finally {
    f.dispose();
  }
});

test('FR-405.3 a profile replaces the snapshot row too', async () => {
  const f = fixture();
  try {
    const base = baseWith(f, { 'src/__snapshots__/render.snap': SNAP, 'golden/view.golden': GOLDEN });
    const changed = commitChange(f, 'feature/own-snapshots', base, 'change both', (seed) => {
      write(seed, 'src/__snapshots__/render.snap', 'other output\n');
      write(seed, 'golden/view.golden', 'another golden output\n');
    });

    // The declared row names golden files alone, so a snapshot is no longer judged and a golden
    // file still is.
    const declared = await integrity(f, changed, base, { patterns: { all: { files: ['**/*.golden'] } } });
    assert.equal(declared.result, 'FAIL');
    assert.deepEqual(pairs(declared), [['golden/view.golden', 'snapshot_changed']]);
  } finally {
    f.dispose();
  }
});

test('FR-405.1 a snapshot at the repository root is judged too', async () => {
  const f = fixture();
  try {
    // `**/*.snap` and `**/__snapshots__/**` name a file at the root as well as one in a folder.
    const base = baseWith(f, { 'view.snap': SNAP, '__snapshots__/render.snap': SNAP });
    const changed = commitChange(f, 'feature/root', base, 'change the snapshots at the root', (seed) => {
      write(seed, 'view.snap', 'other output\n');
      write(seed, '__snapshots__/render.snap', 'other output\n');
    });

    const gate = await integrity(f, changed, base);
    assert.equal(gate.result, 'FAIL');
    assert.deepEqual(pairs(gate).sort(), [
      ['__snapshots__/render.snap', 'snapshot_changed'],
      ['view.snap', 'snapshot_changed'],
    ]);
  } finally {
    f.dispose();
  }
});

test('FR-405.3 a snapshot row written with more than one leading prefix still names the root', async () => {
  const f = fixture();
  try {
    const base = baseWith(f, { 'x.snap': SNAP });
    const changed = commitChange(f, 'feature/doubled', base, 'change the root snapshot', (seed) => {
      write(seed, 'x.snap', 'other output\n');
    });

    // The default row does not name a file at the root, so a declared row written that way is
    // dropped one prefix at a time until what is left names it.
    const declared = await integrity(f, changed, base, { patterns: { all: { files: ['**/**/*.snap'] } } });
    assert.equal(declared.result, 'FAIL');
    assert.deepEqual(pairs(declared), [['x.snap', 'snapshot_changed']]);
  } finally {
    f.dispose();
  }
});
