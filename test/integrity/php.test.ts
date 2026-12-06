import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture } from '../runner/helpers.ts';
import { baseWith, commitChange, integrity, lines, move, pairs, remove, write } from './helpers.ts';

const BASE = `<?php

class MathTest extends TestCase
{
    public function testAdd(): void
    {
        $this->assertSame(3, add(1, 2));
    }
}
`;

const OTHER = `<?php

class OtherTest extends TestCase
{
    public function testSame(): void
    {
        $this->assertTrue(same(1, 1));
    }
}
`;

test('FR-405.1 an edited php assertion and an added skip call are findings with their lines', async () => {
  const f = fixture();
  try {
    const base = baseWith(f, { 'tests/MathTest.php': BASE });

    const edited = commitChange(f, 'feature/edited', base, 'edit the assertion', (seed) => {
      write(seed, 'tests/MathTest.php', BASE.replace('$this->assertSame(3, add(1, 2));', '$this->assertSame(4, add(1, 2));'));
    });
    const changed = await integrity(f, edited, base);
    assert.equal(changed.result, 'FAIL');
    assert.deepEqual(pairs(changed), [['tests/MathTest.php', 'assertion_removed']]);
    assert.deepEqual(lines(changed), [[7, 'assertion_removed']]);

    const removed = commitChange(f, 'feature/removed', base, 'take the assertion away', (seed) => {
      write(seed, 'tests/MathTest.php', BASE.replace('        $this->assertSame(3, add(1, 2));\n', ''));
    });
    const gone = await integrity(f, removed, base);
    assert.equal(gone.result, 'FAIL');
    assert.deepEqual(lines(gone), [[7, 'assertion_removed']]);

    const skipped = commitChange(f, 'feature/skip', base, 'skip the test', (seed) => {
      write(seed, 'tests/MathTest.php', BASE.replace('        $this->assertSame', "        $this->markTestSkipped('later');\n        $this->assertSame"));
    });
    const skip = await integrity(f, skipped, base);
    assert.equal(skip.result, 'FAIL');
    assert.deepEqual(pairs(skip), [['tests/MathTest.php', 'skip_added']]);
    assert.deepEqual(lines(skip), [[7, 'skip_added']]);
  } finally {
    f.dispose();
  }
});

test('FR-405.1 a deleted php test file is a finding, and a rename at 90% similarity is the same file', async () => {
  const f = fixture();
  try {
    const base = baseWith(f, { 'tests/MathTest.php': BASE });

    const deleted = commitChange(f, 'feature/deleted', base, 'delete the test file', (seed) => {
      remove(seed, 'tests/MathTest.php');
    });
    const gone = await integrity(f, deleted, base);
    assert.equal(gone.result, 'FAIL');
    assert.deepEqual(pairs(gone), [['tests/MathTest.php', 'test_file_deleted']]);

    const renamed = commitChange(f, 'feature/renamed', base, 'rename the test file', () => {
      move(f, 'tests/MathTest.php', 'tests/ArithmeticTest.php');
    });
    const same = await integrity(f, renamed, base);
    assert.equal(same.result, 'PASS');
    assert.deepEqual(same.findings, []);
    assert.match(same.summary, /lost no assertion/);
  } finally {
    f.dispose();
  }
});

test('FR-405.3 the default php row judges when no pattern is declared, and a declared row replaces it', async () => {
  const f = fixture();
  try {
    const base = baseWith(f, { 'tests/MathTest.php': BASE, 'spec/OtherTest.php': OTHER });
    const edited = commitChange(f, 'feature/patterns', base, 'edit both assertions', (seed) => {
      write(seed, 'tests/MathTest.php', BASE.replace('$this->assertSame(3,', '$this->assertSame(4,'));
      write(seed, 'spec/OtherTest.php', OTHER.replace('assertTrue(same(1, 1))', 'assertFalse(same(1, 1))'));
    });

    // `tests/**/*.php` and `**/*Test.php` name both files, so both edits are findings.
    const defaults = await integrity(f, edited, base);
    assert.equal(defaults.result, 'FAIL');
    assert.deepEqual(pairs(defaults).sort(), [
      ['spec/OtherTest.php', 'assertion_removed'],
      ['tests/MathTest.php', 'assertion_removed'],
    ]);

    // A declared `php` row replaces the default one: only the files it names are judged.
    const declared = await integrity(f, edited, base, { patterns: { php: { files: ['spec/**'] } } });
    assert.equal(declared.result, 'FAIL');
    assert.deepEqual(pairs(declared), [['spec/OtherTest.php', 'assertion_removed']]);
  } finally {
    f.dispose();
  }
});

test('FR-405.1 a php test file at the repository root is judged too', async () => {
  const f = fixture();
  try {
    // `**/*Test.php` names a test at the root as well as one under `tests/`.
    const base = baseWith(f, { 'RootTest.php': BASE });
    const edited = commitChange(f, 'feature/root', base, 'edit the assertion at the root', (seed) => {
      write(seed, 'RootTest.php', BASE.replace('$this->assertSame(3,', '$this->assertSame(4,'));
    });

    const changed = await integrity(f, edited, base);
    assert.equal(changed.result, 'FAIL');
    assert.deepEqual(pairs(changed), [['RootTest.php', 'assertion_removed']]);
    assert.deepEqual(lines(changed), [[7, 'assertion_removed']]);
  } finally {
    f.dispose();
  }
});

test('FR-405.1 a php assertion left only inside a block comment is removed, and a marker inside one is not added', async () => {
  const f = fixture();
  try {
    const base = baseWith(f, { 'tests/MathTest.php': BASE });

    const wrapped = commitChange(f, 'feature/commented', base, 'comment the assertion out', (seed) => {
      write(
        seed,
        'tests/MathTest.php',
        BASE.replace('        $this->assertSame(3, add(1, 2));', '        /*\n        $this->assertSame(3, add(1, 2));\n        */'),
      );
    });
    const commented = await integrity(f, wrapped, base);
    assert.equal(commented.result, 'FAIL');
    assert.deepEqual(pairs(commented), [['tests/MathTest.php', 'assertion_removed']]);
    assert.deepEqual(lines(commented), [[7, 'assertion_removed']]);

    const talked = commitChange(f, 'feature/talked', base, 'mention skipping a test', (seed) => {
      write(seed, 'tests/MathTest.php', `${BASE}\n/* $this->markTestSkipped('later'); */\n`);
    });
    assert.deepEqual((await integrity(f, talked, base)).findings, []);
  } finally {
    f.dispose();
  }
});
