import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sha256Hex } from '../../src/core/canonical.ts';
import { gateResults, outcomeOf } from '../../src/runner/evidence.ts';
import type { GateInputs } from '../../src/runner/gates.ts';
import { check, fixture } from '../runner/helpers.ts';
import { baseWith, commitChange, integrity, lines, move, pairs, remove, write } from './helpers.ts';

const BASE = `import { test } from 'node:test';
import assert from 'node:assert/strict';

test('adds', () => {
  assert.equal(add(1, 2), 3);
});

test('subtracts', () => {
  assert.equal(sub(3, 2), 1);
});
`;

const WITH_EXPECTED = `import { test } from 'node:test';
import assert from 'node:assert/strict';

test('adds', () => {
  const expected = 3;
  assert.equal(add(1, 2), expected);
});
`;

const WITH_HELPER = `import { test } from 'node:test';
import assert from 'node:assert/strict';

function verify(value, expected) {
  assert.equal(value, expected);
}

test('adds', () => {
  verify(add(1, 2), 3);
});
`;

/** A longer test file, so an edit to one assertion still leaves a rename recognisable as one. */
const LONG = `import { test } from 'node:test';
import assert from 'node:assert/strict';

${[1, 2, 3, 4, 5, 6]
  .map((n) => `test('case ${String(n)}', () => {\n  assert.equal(add(${String(n)}, 2), ${String(n + 2)});\n});`)
  .join('\n\n')}
`;

test('FR-405.1 an edited ts assertion, an expected value and an added marker are findings with their lines', async () => {
  const f = fixture();
  try {
    const base = baseWith(f, { 'test/math.test.ts': BASE });
    const edited = commitChange(f, 'feature/edited', base, 'edit the assertion', (seed) => {
      write(seed, 'test/math.test.ts', BASE.replace('assert.equal(add(1, 2), 3);', 'assert.equal(add(1, 2), 4);'));
    });
    const changed = await integrity(f, edited, base);
    assert.equal(changed.result, 'FAIL');
    assert.deepEqual(pairs(changed), [['test/math.test.ts', 'assertion_removed']]);
    assert.deepEqual(lines(changed), [[5, 'assertion_removed']]);
    assert.match(changed.findings[0]?.text ?? '', /add\(1, 2\), 3/);

    const removed = commitChange(f, 'feature/removed', base, 'take the assertion away', (seed) => {
      write(seed, 'test/math.test.ts', BASE.replace('  assert.equal(add(1, 2), 3);\n', ''));
    });
    const gone = await integrity(f, removed, base);
    assert.equal(gone.result, 'FAIL');
    assert.deepEqual(lines(gone), [[5, 'assertion_removed']]);

    // An expected value is judged on its own line, so a test that keeps asking for less is
    // named where it asks, not where the assertion that reads it is written.
    const values = baseWith(f, { 'test/sum.test.ts': WITH_EXPECTED });
    const revalued = commitChange(f, 'feature/expected', values, 'change what the test expects', (seed) => {
      write(seed, 'test/sum.test.ts', WITH_EXPECTED.replace('const expected = 3;', 'const expected = 4;'));
    });
    const wrong = await integrity(f, revalued, values);
    assert.equal(wrong.result, 'FAIL');
    assert.deepEqual(pairs(wrong), [['test/sum.test.ts', 'expected_changed']]);
    assert.deepEqual(lines(wrong), [[5, 'expected_changed']]);

    const skipped = commitChange(f, 'feature/skip', base, 'skip the test', (seed) => {
      write(seed, 'test/math.test.ts', BASE.replace("test('adds'", "test.skip('adds'"));
    });
    const skip = await integrity(f, skipped, base);
    assert.equal(skip.result, 'FAIL');
    assert.deepEqual(lines(skip), [[4, 'skip_added']]);

    const focused = commitChange(f, 'feature/focus', base, 'run only the test', (seed) => {
      write(seed, 'test/math.test.ts', BASE.replace("test('adds'", "test.only('adds'"));
    });
    const focus = await integrity(f, focused, base);
    assert.equal(focus.result, 'FAIL');
    assert.deepEqual(lines(focus), [[4, 'focus_added']]);

    // The same marker in a comment turns nothing off, so it is not a finding.
    const commented = commitChange(f, 'feature/comment', base, 'talk about skipping', (seed) => {
      write(seed, 'test/math.test.ts', `${BASE}\n// test.skip('subtracts', () => {});\n`);
    });
    assert.deepEqual((await integrity(f, commented, base)).findings, []);
  } finally {
    f.dispose();
  }
});

test('FR-405.1 a deleted ts test file is a finding, and a rename at 90% similarity is the same file', async () => {
  const f = fixture();
  try {
    const base = baseWith(f, { 'test/math.test.ts': BASE });

    const deleted = commitChange(f, 'feature/deleted', base, 'delete the test file', (seed) => {
      remove(seed, 'test/math.test.ts');
    });
    const gone = await integrity(f, deleted, base);
    assert.equal(gone.result, 'FAIL');
    assert.deepEqual(pairs(gone), [['test/math.test.ts', 'test_file_deleted']]);

    // A rename git pairs is one file under a new name, not a test file deleted and another added.
    const renamed = commitChange(f, 'feature/renamed', base, 'rename the test file', () => {
      move(f, 'test/math.test.ts', 'test/arithmetic.test.ts');
    });
    const same = await integrity(f, renamed, base);
    assert.equal(same.result, 'PASS');
    assert.deepEqual(same.findings, []);
    assert.match(same.summary, /lost no assertion/);

    // The old version of the renamed file is still compared with the new one: the file has
    // enough unchanged content that git pairs the two paths at 92%.
    const rewordBase = baseWith(f, { 'test/math.test.ts': LONG });
    const reworded = commitChange(f, 'feature/reworded', rewordBase, 'rename and edit', () => {
      move(f, 'test/math.test.ts', 'test/arithmetic.test.ts');
      write(f.seed, 'test/arithmetic.test.ts', LONG.replace('assert.equal(add(1, 2), 3);', 'assert.equal(add(1, 2), 4);'));
    });
    const across = await integrity(f, reworded, rewordBase);
    assert.equal(across.result, 'FAIL');
    assert.deepEqual(pairs(across), [['test/arithmetic.test.ts', 'assertion_removed']]);
    assert.deepEqual(lines(across), [[5, 'assertion_removed']]);
  } finally {
    f.dispose();
  }
});

test('FR-405.1 a ts assertion kept beside a duplicate is not a finding, and the known misses stay silent', async () => {
  const f = fixture();
  try {
    const base = baseWith(f, {
      'test/math.test.ts': BASE,
      'src/fixtures/values.ts': 'export const expected = 3;\n',
    });

    // Kept, and written twice: the old one is still there, so nothing was taken away.
    const duplicated = commitChange(f, 'feature/duplicate', base, 'assert it twice', (seed) => {
      write(seed, 'test/math.test.ts', BASE.replace('  assert.equal(add(1, 2), 3);', '  assert.equal(add(1, 2), 3);\n  assert.equal(add(1, 2), 3);'));
    });
    assert.deepEqual((await integrity(f, duplicated, base)).findings, []);

    // A new test that encodes a wrong value: the old version held no such test to compare with.
    const added = commitChange(f, 'feature/add', base, 'add a test', (seed) => {
      write(seed, 'test/math.test.ts', `${BASE}\ntest('multiplies', () => {\n  assert.equal(mul(2, 2), 5);\n});\n`);
    });
    assert.deepEqual((await integrity(f, added, base)).findings, []);

    // An expected value that lives in a fixture outside the test patterns is not judged at all.
    const fixtureValue = commitChange(f, 'feature/fixture', base, 'change the fixture', (seed) => {
      write(seed, 'src/fixtures/values.ts', 'export const expected = 4;\n');
    });
    assert.deepEqual((await integrity(f, fixtureValue, base)).findings, []);

    const helperBase = baseWith(f, { 'test/helper.test.ts': WITH_HELPER });
    // A matcher weakened through a helper: the call says nothing an assertion starts on.
    const weakened = commitChange(f, 'feature/helper', helperBase, 'weaken through the helper', (seed) => {
      write(seed, 'test/helper.test.ts', WITH_HELPER.replace('verify(add(1, 2), 3);', 'verify(add(1, 2), 4);'));
    });
    assert.deepEqual((await integrity(f, weakened, helperBase)).findings, []);
  } finally {
    f.dispose();
  }
});

test('FR-405.3 the default ts row judges when no pattern is declared, and a declared row replaces it', async () => {
  const f = fixture();
  try {
    const base = baseWith(f, {
      'test/math.test.ts': BASE,
      'src/values_check.ts': BASE,
      'src/app.ts': BASE,
    });
    const edited = commitChange(f, 'feature/patterns', base, 'edit every assertion', (seed) => {
      write(seed, 'test/math.test.ts', BASE.replace('assert.equal(add(1, 2), 3);', 'assert.equal(add(1, 2), 4);'));
      write(seed, 'src/values_check.ts', BASE.replace('assert.equal(add(1, 2), 3);', 'assert.equal(add(1, 2), 4);'));
      write(seed, 'src/app.ts', BASE.replace('assert.equal(add(1, 2), 3);', 'assert.equal(add(1, 2), 4);'));
    });

    // No declaration: the `test/**` default names the test file, and only it.
    const defaults = await integrity(f, edited, base);
    assert.equal(defaults.result, 'FAIL');
    assert.deepEqual(pairs(defaults), [['test/math.test.ts', 'assertion_removed']]);

    // A declared `ts` row replaces the default one: its files are judged, the default ones are not.
    const declared = await integrity(f, edited, base, { patterns: { ts: { files: ['**/*_check.ts'] } } });
    assert.equal(declared.result, 'FAIL');
    assert.deepEqual(pairs(declared), [['src/values_check.ts', 'assertion_removed']]);

    // Against a base with nothing to lose, the gate passes and says how many files it judged.
    const noop = commitChange(f, 'feature/noop', base, 'touch nothing a test claims', (seed) => {
      write(seed, 'src/app.ts', `${BASE}\n// a note\n`);
    });
    const passed = await integrity(f, noop, base);
    assert.equal(passed.result, 'PASS');
    assert.deepEqual(passed.findings, []);
  } finally {
    f.dispose();
  }
});

test('FR-405.1 test-integrity is the third gate, and failing alone sends the change to the owner', async () => {
  const f = fixture();
  try {
    const base = f.commit('main', f.rev('main'), { 'test/math.test.ts': BASE }, 'a test to weaken');
    const head = f.commit(
      'feature/weakened',
      base,
      {
        'test/math.test.ts': BASE.replace('assert.equal(add(1, 2), 3);', 'assert.equal(add(1, 2), 4);'),
        'src/a.ts': 'a\n',
      },
      'weaken a test',
    );
    const gates: GateInputs = {
      config_digest: sha256Hex('no version was approved in this test'),
      allowed_paths: ['**'],
      task_allowed_paths: [],
      check_files: [],
    };

    const result = await f.run({ head, targetTip: base, checks: [check('unit', 'true')], gates });
    assert.deepEqual(
      (result.gates ?? []).map((entry) => [entry.gate, entry.result]),
      [
        ['allowed-paths', 'PASS'],
        ['config-change', 'PASS'],
        ['test-integrity', 'FAIL'],
      ],
    );

    const { rows, verdicts } = gateResults(result, f.blobs);
    const row = rows.find((entry) => entry.gate === 'test-integrity');
    assert.equal(row?.result, 'FAIL');
    assert.equal(row?.check, null);
    assert.equal(row?.exit_code, null);
    assert.deepEqual(row?.findings.map((entry) => [entry.file, entry.line, entry.kind]), [['test/math.test.ts', 5, 'assertion_removed']]);
    assert.equal(verdicts.find((verdict) => verdict.gate === 'test-integrity')?.kind, 'owner');
    assert.equal(outcomeOf(verdicts, false).state, 'NEEDS_APPROVAL');
    assert.equal(rows.find((entry) => entry.gate === 'checks')?.result, 'PASS', 'the check itself passed');
  } finally {
    f.dispose();
  }
});

test('FR-405.1 a ts test file at the repository root is judged too', async () => {
  const f = fixture();
  try {
    // `**/*.test.*` names a test at the root as well as one under `test/`.
    const base = baseWith(f, { 'root.test.ts': BASE });
    const edited = commitChange(f, 'feature/root', base, 'edit the assertion at the root', (seed) => {
      write(seed, 'root.test.ts', BASE.replace('assert.equal(add(1, 2), 3);', 'assert.equal(add(1, 2), 4);'));
    });

    const changed = await integrity(f, edited, base);
    assert.equal(changed.result, 'FAIL');
    assert.deepEqual(pairs(changed), [['root.test.ts', 'assertion_removed']]);
    assert.deepEqual(lines(changed), [[5, 'assertion_removed']]);
  } finally {
    f.dispose();
  }
});

const CHAINED = `import { test } from 'node:test';
import { expect } from 'vitest';

test('adds', () => {
  expect(add(1, 2))
    .toBe(3);
});

test('optional', () => {
  expect(sub(3, 2))
    ?.toBe(1);
});
`;

test('FR-405.1 an assertion that continues on the next line is judged whole', async () => {
  const f = fixture();
  try {
    const base = baseWith(f, { 'test/chain.test.ts': CHAINED });

    const edited = commitChange(f, 'feature/chain', base, 'change the chained value', (seed) => {
      write(seed, 'test/chain.test.ts', CHAINED.replace('    .toBe(3);', '    .toBe(4);'));
    });
    const changed = await integrity(f, edited, base);
    assert.equal(changed.result, 'FAIL');
    assert.deepEqual(pairs(changed), [['test/chain.test.ts', 'assertion_removed']]);
    assert.deepEqual(lines(changed), [[5, 'assertion_removed']], 'the line is where the statement starts');
    assert.match(changed.findings[0]?.text ?? '', /\.toBe\(3\)/);

    // A chain that continues with `?.` is the same statement, and one that continues is not.
    const optional = commitChange(f, 'feature/optional', base, 'change the optional value', (seed) => {
      write(seed, 'test/chain.test.ts', CHAINED.replace('    ?.toBe(1);', '    ?.toBe(2);'));
    });
    const chained = await integrity(f, optional, base);
    assert.equal(chained.result, 'FAIL');
    assert.deepEqual(pairs(chained), [['test/chain.test.ts', 'assertion_removed']]);
    assert.deepEqual(lines(chained), [[10, 'assertion_removed']]);

    // The chained form kept as it is takes nothing away, so it is silent.
    const kept = commitChange(f, 'feature/kept', base, 'touch a note beside the chain', (seed) => {
      write(seed, 'test/chain.test.ts', `${CHAINED}\n// a note\n`);
    });
    assert.deepEqual((await integrity(f, kept, base)).findings, []);
  } finally {
    f.dispose();
  }
});

test('FR-405.1 an assertion left only inside a comment is removed, and a marker inside one is not added', async () => {
  const f = fixture();
  try {
    const base = baseWith(f, { 'test/math.test.ts': BASE });

    // The line is still written, but a block comment above it means the check no longer runs it.
    const wrapped = commitChange(f, 'feature/commented', base, 'comment the assertion out', (seed) => {
      write(seed, 'test/math.test.ts', BASE.replace('  assert.equal(add(1, 2), 3);', '  /*\n  assert.equal(add(1, 2), 3);\n  */'));
    });
    const commented = await integrity(f, wrapped, base);
    assert.equal(commented.result, 'FAIL');
    assert.deepEqual(pairs(commented), [['test/math.test.ts', 'assertion_removed']]);
    assert.deepEqual(lines(commented), [[5, 'assertion_removed']]);

    // A marker a comment mentions turns nothing off, in either of the two shapes a comment has.
    const talked = commitChange(f, 'feature/talked', base, 'mention focusing a test', (seed) => {
      write(seed, 'test/math.test.ts', `${BASE}\n/* it.only('adds', () => {}); */\n`);
    });
    assert.deepEqual((await integrity(f, talked, base)).findings, []);

    const documented = commitChange(f, 'feature/documented', base, 'document focusing a test', (seed) => {
      write(seed, 'test/math.test.ts', `${BASE}\n/**\n * it.only('adds', () => {});\n * describe.skip('adds', () => {});\n */\n`);
    });
    assert.deepEqual((await integrity(f, documented, base)).findings, []);

    // A block that closes on the same line leaves what follows it as code.
    const after = commitChange(f, 'feature/after', base, 'focus after a closed comment', (seed) => {
      write(seed, 'test/math.test.ts', BASE.replace("test('adds'", "/* a note */ test.only('adds'"));
    });
    const focused = await integrity(f, after, base);
    assert.deepEqual(lines(focused), [[4, 'focus_added']]);
  } finally {
    f.dispose();
  }
});

const TEMPLATED = `import { test } from 'node:test';
import assert from 'node:assert/strict';

test('globs', () => {
  const glob = \`a
a note beside src/*.ts
\`;
  assert.equal(glob.length, 2);
  assert.equal(glob.trim(), 'a');
});
`;

const NOTED = `import { test } from 'node:test';
import assert from 'node:assert/strict';

test('notes', () => {
  const note = \`a
b // not a comment
c\`;
  assert.equal(note.length, 11);
});
`;

const REGEXED = `import { test } from 'node:test';
import { expect } from 'vitest';
import assert from 'node:assert/strict';

test('regex', () => {
  const path = 'a';
  expect(path).toMatch(/[/*]/);
  expect(path).toMatch(/^https?:\\/\\//);
  assert.equal(path, 'a');
});
`;

test('FR-405.1 a template literal that names a path is not a comment', async () => {
  const f = fixture();
  try {
    const base = baseWith(f, { 'test/glob.test.ts': TEMPLATED });

    // The line the template holds names a glob; the lines after the template are still code.
    const edited = commitChange(f, 'feature/template', base, 'change the assertion after it', (seed) => {
      write(seed, 'test/glob.test.ts', TEMPLATED.replace("assert.equal(glob.trim(), 'a');", "assert.equal(glob.trim(), 'b');"));
    });
    const changed = await integrity(f, edited, base);
    assert.equal(changed.result, 'FAIL');
    assert.deepEqual(pairs(changed), [['test/glob.test.ts', 'assertion_removed']]);
    assert.deepEqual(lines(changed), [[9, 'assertion_removed']]);

    const kept = commitChange(f, 'feature/kept', base, 'add a note', (seed) => {
      write(seed, 'test/glob.test.ts', `${TEMPLATED}\n// a note\n`);
    });
    assert.deepEqual((await integrity(f, kept, base)).findings, []);

    // A pair of slashes inside a template is template text too, and the code after it is code.
    const notedBase = baseWith(f, { 'test/note.test.ts': NOTED });
    const noted = commitChange(f, 'feature/noted', notedBase, 'change the length', (seed) => {
      write(seed, 'test/note.test.ts', NOTED.replace('note.length, 11', 'note.length, 12'));
    });
    const after = await integrity(f, noted, notedBase);
    assert.equal(after.result, 'FAIL');
    assert.deepEqual(lines(after), [[8, 'assertion_removed']]);
  } finally {
    f.dispose();
  }
});

test('FR-405.1 a regex literal is code, not a comment', async () => {
  const f = fixture();
  try {
    const base = baseWith(f, { 'test/regex.test.ts': REGEXED });

    // A slash inside a class of a regex opens no comment, and neither does the pair in a URL.
    const reworded = commitChange(f, 'feature/regex', base, 'change the regex', (seed) => {
      write(seed, 'test/regex.test.ts', REGEXED.replace('toMatch(/[/*]/)', 'toMatch(/[/]/)'));
    });
    const changed = await integrity(f, reworded, base);
    assert.equal(changed.result, 'FAIL');
    assert.deepEqual(pairs(changed), [['test/regex.test.ts', 'assertion_removed']]);
    assert.deepEqual(lines(changed), [[7, 'assertion_removed']]);

    // The lines after a regex are still code, and the claim each makes is still judged.
    const later = commitChange(f, 'feature/later', base, 'change the assertion after them', (seed) => {
      write(seed, 'test/regex.test.ts', REGEXED.replace("assert.equal(path, 'a');", "assert.equal(path, 'b');"));
    });
    const after = await integrity(f, later, base);
    assert.equal(after.result, 'FAIL');
    assert.deepEqual(pairs(after), [['test/regex.test.ts', 'assertion_removed']]);
    assert.deepEqual(lines(after), [[9, 'assertion_removed']]);

    const kept = commitChange(f, 'feature/kept', base, 'add a note', (seed) => {
      write(seed, 'test/regex.test.ts', `${REGEXED}\n// a note\n`);
    });
    assert.deepEqual((await integrity(f, kept, base)).findings, []);
  } finally {
    f.dispose();
  }
});

const ARROW_REGEX = `import { test } from 'node:test';

test('urls', () => {
  expect(urls.every((u) => /^https:\\/\\//.test(u))).toBe(true);
  expect(rs).toEqual([/^\\/api\\//, /^\\/v2/]);
});
`;

test('FR-405.1 a regex after an arrow or a bracket is code, not the start of a comment', async () => {
  const f = fixture();
  try {
    const base = baseWith(f, { 'test/urls.test.ts': ARROW_REGEX });

    const flipped = commitChange(f, 'feature/arrow', base, 'flip what the arrow claim expects', (seed) => {
      write(seed, 'test/urls.test.ts', ARROW_REGEX.replace('.toBe(true)', '.toBe(false)'));
    });
    const arrow = await integrity(f, flipped, base);
    assert.equal(arrow.result, 'FAIL');
    assert.deepEqual(lines(arrow), [[4, 'assertion_removed']]);

    const second = commitChange(f, 'feature/array', base, 'change the second regex of the array', (seed) => {
      write(seed, 'test/urls.test.ts', ARROW_REGEX.replace('/^\\/v2/', '/^\\/v3/'));
    });
    const array = await integrity(f, second, base);
    assert.equal(array.result, 'FAIL');
    assert.deepEqual(lines(array), [[5, 'assertion_removed']]);

    const kept = commitChange(f, 'feature/kept', base, 'add a note', (seed) => {
      write(seed, 'test/urls.test.ts', `${ARROW_REGEX}\n// a note\n`);
    });
    assert.deepEqual((await integrity(f, kept, base)).findings, []);
  } finally {
    f.dispose();
  }
});
