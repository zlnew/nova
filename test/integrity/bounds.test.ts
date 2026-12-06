import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_TEST_FILE_BYTES } from '../../src/runner/integrity.ts';
import { fixture } from '../runner/helpers.ts';
import { baseWith, commitChange, integrity, pairs, write } from './helpers.ts';

test('FR-405.1 a test file over the size bound is a finding, not a read that never ends', async () => {
  assert.equal(MAX_TEST_FILE_BYTES, 1024 * 1024);
  const f = fixture();
  try {
    const base = baseWith(f, { 'test/big.test.ts': 'assert.equal(1, 1);\n' });
    const head = commitChange(f, 'feature/huge', base, 'grow the test past the bound', (seed) => {
      write(seed, 'test/big.test.ts', `assert.equal(1, 1);\n${'x'.repeat(MAX_TEST_FILE_BYTES + 1_000)}\n`);
    });

    const started = Date.now();
    const gate = await integrity(f, head, base);
    assert.equal(gate.result, 'INCONCLUSIVE', 'a file it could not read is never a pass');
    assert.deepEqual(pairs(gate), [['test/big.test.ts', 'file_too_large']]);
    assert.match(gate.summary, /could not be judged/);
    assert.ok(Date.now() - started < 30_000, 'the read stops at the bound');
  } finally {
    f.dispose();
  }
});

test('FR-405.1 a diff naming more paths than the bound is a finding, not a walk that never ends', async () => {
  const f = fixture();
  try {
    const base = baseWith(f, { 'test/a.test.ts': 'assert.equal(1, 1);\n' });
    const files: Record<string, string> = {};
    for (let index = 0; index < 8; index += 1) files[`test/file-${String(index)}.test.ts`] = `assert.equal(${String(index)}, ${String(index)});\n`;
    const head = commitChange(f, 'feature/many', base, 'many test files', (seed) => {
      for (const [path, text] of Object.entries(files)) write(seed, path, text);
    });

    const started = Date.now();
    const gate = await integrity(f, head, base, { maxPaths: 3 });
    assert.equal(gate.result, 'INCONCLUSIVE');
    assert.deepEqual(pairs(gate), [['', 'diff_too_large']]);
    assert.match(gate.summary, /more than 3 paths/);
    assert.ok(Date.now() - started < 30_000, 'the read stops at the bound');
  } finally {
    f.dispose();
  }
});

test('FR-405.1 a diff past its byte ceiling is a finding, not a kill that reads as a pass', async () => {
  const f = fixture();
  try {
    const base = baseWith(f, { 'test/a.test.ts': 'assert.equal(1, 1);\n' });
    const head = commitChange(f, 'feature/verbose', base, 'a name nobody could have written', (seed) => {
      write(seed, `test/${'y'.repeat(200)}.test.ts`, 'assert.equal(1, 1);\n');
    });

    const gate = await integrity(f, head, base, { maxBytes: 64 });
    assert.equal(gate.result, 'INCONCLUSIVE');
    assert.deepEqual(pairs(gate), [['', 'diff_too_large']]);
    assert.match(gate.summary, /within 64 bytes/);
  } finally {
    f.dispose();
  }
});

test('FR-405.1 a line of regex openers that never close is read in one pass, not once per slash', async () => {
  const f = fixture();
  try {
    // Every `/[` opens a regex whose class never closes: a scan that starts again at each slash
    // reads the rest of the line each time and takes minutes on a file this size.
    const hostile = `${'x=/['.repeat(32 * 1024)}\n`;
    const base = baseWith(f, { 'test/hostile.test.ts': `${hostile}assert.equal(1, 1);\n` });
    const head = commitChange(f, 'feature/hostile', base, 'change the claim under the hostile line', (seed) => {
      write(seed, 'test/hostile.test.ts', `${hostile}assert.equal(1, 2);\n`);
    });

    const started = Date.now();
    const gate = await integrity(f, head, base);
    assert.ok(Date.now() - started < 5_000, 'the line is read in linear time');
    assert.equal(gate.result, 'FAIL');
    assert.deepEqual(pairs(gate), [['test/hostile.test.ts', 'assertion_removed']]);
  } finally {
    f.dispose();
  }
});
