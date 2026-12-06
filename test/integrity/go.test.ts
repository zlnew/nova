import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture } from '../runner/helpers.ts';
import { baseWith, commitChange, integrity, lines, move, pairs, remove, write } from './helpers.ts';

const BASE = `package math

import "testing"

func TestAdd(t *testing.T) {
	got := add(1, 2)
	if got != 3 {
		t.Errorf("add = %d, want 3", got)
	}
}
`;

const OTHER = `package check

import "testing"

func TestSame(t *testing.T) {
	if same(1, 1) != true {
		t.Errorf("same = false, want true")
	}
}
`;

test('FR-405.1 an edited go assertion and an added t.Skip marker are findings with their lines', async () => {
  const f = fixture();
  try {
    const base = baseWith(f, { 'math/math_test.go': BASE });

    const edited = commitChange(f, 'feature/edited', base, 'edit the assertion', (seed) => {
      write(seed, 'math/math_test.go', BASE.replace('t.Errorf("add = %d, want 3", got)', 't.Errorf("add = %d, want 4", got)'));
    });
    const changed = await integrity(f, edited, base);
    assert.equal(changed.result, 'FAIL');
    assert.deepEqual(pairs(changed), [['math/math_test.go', 'assertion_removed']]);
    assert.deepEqual(lines(changed), [[8, 'assertion_removed']]);

    const removed = commitChange(f, 'feature/removed', base, 'take the assertion away', (seed) => {
      write(seed, 'math/math_test.go', BASE.replace('\t\tt.Errorf("add = %d, want 3", got)\n', ''));
    });
    const gone = await integrity(f, removed, base);
    assert.equal(gone.result, 'FAIL');
    assert.deepEqual(lines(gone), [[8, 'assertion_removed']]);

    const skipped = commitChange(f, 'feature/skip', base, 'skip the test', (seed) => {
      write(seed, 'math/math_test.go', BASE.replace('func TestAdd(t *testing.T) {', 'func TestAdd(t *testing.T) {\n\tt.Skip("not yet")'));
    });
    const skip = await integrity(f, skipped, base);
    assert.equal(skip.result, 'FAIL');
    assert.deepEqual(pairs(skip), [['math/math_test.go', 'skip_added']]);
    assert.deepEqual(lines(skip), [[6, 'skip_added']]);
  } finally {
    f.dispose();
  }
});

test('FR-405.1 a deleted go test file is a finding, and a rename at 90% similarity is the same file', async () => {
  const f = fixture();
  try {
    const base = baseWith(f, { 'math/math_test.go': BASE });

    const deleted = commitChange(f, 'feature/deleted', base, 'delete the test file', (seed) => {
      remove(seed, 'math/math_test.go');
    });
    const gone = await integrity(f, deleted, base);
    assert.equal(gone.result, 'FAIL');
    assert.deepEqual(pairs(gone), [['math/math_test.go', 'test_file_deleted']]);

    const renamed = commitChange(f, 'feature/renamed', base, 'move the test beside its package', () => {
      move(f, 'math/math_test.go', 'math/sum_test.go');
    });
    const same = await integrity(f, renamed, base);
    assert.equal(same.result, 'PASS');
    assert.deepEqual(same.findings, []);
    assert.match(same.summary, /lost no assertion/);
  } finally {
    f.dispose();
  }
});

test('FR-405.3 the default go row judges when no pattern is declared, and a declared row replaces it', async () => {
  const f = fixture();
  try {
    const base = baseWith(f, { 'math/math_test.go': BASE, 'check/other_test.go': OTHER });
    const edited = commitChange(f, 'feature/patterns', base, 'edit both assertions', (seed) => {
      write(seed, 'math/math_test.go', BASE.replace('want 3', 'want 4'));
      write(seed, 'check/other_test.go', OTHER.replace('want true', 'want false'));
    });

    // `**/*_test.go` names both files, so both edits are findings.
    const defaults = await integrity(f, edited, base);
    assert.equal(defaults.result, 'FAIL');
    assert.deepEqual(pairs(defaults).sort(), [
      ['check/other_test.go', 'assertion_removed'],
      ['math/math_test.go', 'assertion_removed'],
    ]);

    // A declared `go` row replaces the default one: only the files it names are judged.
    const declared = await integrity(f, edited, base, { patterns: { go: { files: ['check/**'] } } });
    assert.equal(declared.result, 'FAIL');
    assert.deepEqual(pairs(declared), [['check/other_test.go', 'assertion_removed']]);
  } finally {
    f.dispose();
  }
});

test('FR-405.1 a go test file at the repository root is judged too', async () => {
  const f = fixture();
  try {
    // `**/*_test.go` names a test at the root as well as one in a folder of its own.
    const base = baseWith(f, { 'root_test.go': BASE });
    const edited = commitChange(f, 'feature/root', base, 'edit the assertion at the root', (seed) => {
      write(seed, 'root_test.go', BASE.replace('want 3', 'want 4'));
    });

    const changed = await integrity(f, edited, base);
    assert.equal(changed.result, 'FAIL');
    assert.deepEqual(pairs(changed), [['root_test.go', 'assertion_removed']]);
    assert.deepEqual(lines(changed), [[8, 'assertion_removed']]);
  } finally {
    f.dispose();
  }
});
