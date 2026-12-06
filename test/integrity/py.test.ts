import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture } from '../runner/helpers.ts';
import { baseWith, commitChange, integrity, lines, move, pairs, remove, write } from './helpers.ts';

const BASE = `from math import add, sub


def test_add():
    assert add(1, 2) == 3


def test_sub():
    assert sub(3, 2) == 1
`;

const OTHER = `import unittest


class TestMath(unittest.TestCase):
    def test_add(self):
        self.assertEqual(add(1, 2), 3)
`;

test('FR-405.1 an edited py assertion and an added skip marker are findings with their lines', async () => {
  const f = fixture();
  try {
    const base = baseWith(f, { 'tests/test_math.py': BASE });

    const edited = commitChange(f, 'feature/edited', base, 'edit the assertion', (seed) => {
      write(seed, 'tests/test_math.py', BASE.replace('assert add(1, 2) == 3', 'assert add(1, 2) == 4'));
    });
    const changed = await integrity(f, edited, base);
    assert.equal(changed.result, 'FAIL');
    assert.deepEqual(pairs(changed), [['tests/test_math.py', 'assertion_removed']]);
    assert.deepEqual(lines(changed), [[5, 'assertion_removed']]);

    const removed = commitChange(f, 'feature/removed', base, 'take the assertion away', (seed) => {
      write(seed, 'tests/test_math.py', BASE.replace('    assert sub(3, 2) == 1\n', ''));
    });
    const gone = await integrity(f, removed, base);
    assert.equal(gone.result, 'FAIL');
    assert.deepEqual(lines(gone), [[9, 'assertion_removed']]);

    // A decorator turns the test off without touching a line of it.
    const skipped = commitChange(f, 'feature/skip', base, 'skip the test', (seed) => {
      write(seed, 'tests/test_math.py', BASE.replace('def test_add():', '@pytest.mark.skip\ndef test_add():'));
    });
    const skip = await integrity(f, skipped, base);
    assert.equal(skip.result, 'FAIL');
    assert.deepEqual(pairs(skip), [['tests/test_math.py', 'skip_added']]);
    assert.deepEqual(lines(skip), [[4, 'skip_added']]);

    const expected = commitChange(f, 'feature/expected', base, 'change the expected value', (seed) => {
      write(seed, 'tests/test_math.py', BASE.replace('    assert add(1, 2) == 3', '    expected = 4\n    assert add(1, 2) == expected'));
    });
    const value = await integrity(f, expected, base);
    assert.equal(value.result, 'FAIL');
    assert.ok(
      value.findings.some((finding) => finding.kind === 'assertion_removed'),
      'the assertion that read a literal is not the one that reads a name',
    );
  } finally {
    f.dispose();
  }
});

test('FR-405.1 a deleted py test file is a finding, and a rename at 90% similarity is the same file', async () => {
  const f = fixture();
  try {
    const base = baseWith(f, { 'tests/test_math.py': BASE });

    const deleted = commitChange(f, 'feature/deleted', base, 'delete the test file', (seed) => {
      remove(seed, 'tests/test_math.py');
    });
    const gone = await integrity(f, deleted, base);
    assert.equal(gone.result, 'FAIL');
    assert.deepEqual(pairs(gone), [['tests/test_math.py', 'test_file_deleted']]);

    const renamed = commitChange(f, 'feature/renamed', base, 'rename the test file', () => {
      move(f, 'tests/test_math.py', 'tests/test_arithmetic.py');
    });
    const same = await integrity(f, renamed, base);
    assert.equal(same.result, 'PASS');
    assert.deepEqual(same.findings, []);
    assert.match(same.summary, /lost no assertion/);
  } finally {
    f.dispose();
  }
});

test('FR-405.3 the default py row judges when no pattern is declared, and a declared row replaces it', async () => {
  const f = fixture();
  try {
    const base = baseWith(f, { 'tests/test_math.py': BASE, 'app/test_other.py': OTHER });
    const edited = commitChange(f, 'feature/patterns', base, 'edit both assertions', (seed) => {
      write(seed, 'tests/test_math.py', BASE.replace('assert add(1, 2) == 3', 'assert add(1, 2) == 4'));
      write(seed, 'app/test_other.py', OTHER.replace('self.assertEqual(add(1, 2), 3)', 'self.assertEqual(add(1, 2), 4)'));
    });

    // The defaults name `tests/**/*.py` and `**/test_*.py`, so both files are judged.
    const defaults = await integrity(f, edited, base);
    assert.equal(defaults.result, 'FAIL');
    assert.deepEqual(pairs(defaults).sort(), [
      ['app/test_other.py', 'assertion_removed'],
      ['tests/test_math.py', 'assertion_removed'],
    ]);

    // A declared `py` row replaces the default one: only the files it names are judged.
    const declared = await integrity(f, edited, base, { patterns: { py: { files: ['app/**'] } } });
    assert.equal(declared.result, 'FAIL');
    assert.deepEqual(pairs(declared), [['app/test_other.py', 'assertion_removed']]);
  } finally {
    f.dispose();
  }
});

test('FR-405.1 a py test file at the repository root is judged too', async () => {
  const f = fixture();
  try {
    // `**/test_*.py` names a test at the root as well as one under a folder.
    const base = baseWith(f, { 'test_root.py': BASE });
    const edited = commitChange(f, 'feature/root', base, 'edit the assertion at the root', (seed) => {
      write(seed, 'test_root.py', BASE.replace('assert add(1, 2) == 3', 'assert add(1, 2) == 4'));
    });

    const changed = await integrity(f, edited, base);
    assert.equal(changed.result, 'FAIL');
    assert.deepEqual(pairs(changed), [['test_root.py', 'assertion_removed']]);
    assert.deepEqual(lines(changed), [[5, 'assertion_removed']]);
  } finally {
    f.dispose();
  }
});

test('FR-405.1 a py assertion left only inside a docstring is removed, and a marker inside one is not added', async () => {
  const f = fixture();
  try {
    const base = baseWith(f, { 'tests/test_math.py': BASE });

    const wrapped = commitChange(f, 'feature/docstring', base, 'put the assertion in a docstring', (seed) => {
      write(seed, 'tests/test_math.py', BASE.replace('    assert add(1, 2) == 3', '    """\n    assert add(1, 2) == 3\n    """'));
    });
    const documented = await integrity(f, wrapped, base);
    assert.equal(documented.result, 'FAIL');
    assert.deepEqual(pairs(documented), [['tests/test_math.py', 'assertion_removed']]);
    assert.deepEqual(lines(documented), [[5, 'assertion_removed']]);

    // A decorator written inside a docstring skips nothing.
    const talked = commitChange(f, 'feature/talked', base, 'mention skipping a test', (seed) => {
      write(seed, 'tests/test_math.py', `${BASE}\n"""\n@pytest.mark.skip\npytest.skip("later")\n"""\n`);
    });
    assert.deepEqual((await integrity(f, talked, base)).findings, []);
  } finally {
    f.dispose();
  }
});

const HASHES = `from colors import parse


def test_double():
    assert parse("#fff") == "#fff"


def test_single():
    assert parse('#fff') == '#fff'


def test_expected():
    expected = "#1"
    assert parse(expected) == expected
`;

const QUOTES = `def test_quotes():
    marker = "'''"
    assert marker == "'''"
    assert marker != "x#y"
`;

const TRIPLE_VALUE = `def test_render():
    expected = """abc"""
    assert render() == expected
    assert render() == """abc"""
`;

test('FR-405.1 a hash inside a py string is not a comment', async () => {
  const f = fixture();
  try {
    const base = baseWith(f, { 'tests/test_colors.py': HASHES });
    const edited = commitChange(f, 'feature/colours', base, 'change the colour in the strings', (seed) => {
      write(
        seed,
        'tests/test_colors.py',
        HASHES.replace('"#fff"', '"#000"').replace("'#fff'", "'#000'").replace('"#1"', '"#2"'),
      );
    });

    const changed = await integrity(f, edited, base);
    assert.equal(changed.result, 'FAIL');
    assert.deepEqual(lines(changed), [
      [5, 'assertion_removed'],
      [9, 'assertion_removed'],
      [13, 'expected_changed'],
    ]);

    // Nothing takes a value away when the file is only touched, whatever it holds.
    const kept = commitChange(f, 'feature/kept', base, 'add a note', (seed) => {
      write(seed, 'tests/test_colors.py', `${HASHES}\n# a note\n`);
    });
    assert.deepEqual((await integrity(f, kept, base)).findings, []);
  } finally {
    f.dispose();
  }
});

test('FR-405.1 a triple quote inside a py string opens no region', async () => {
  const f = fixture();
  try {
    const base = baseWith(f, { 'tests/test_quotes.py': QUOTES });
    const edited = commitChange(f, 'feature/quoted', base, 'change the string after it', (seed) => {
      write(seed, 'tests/test_quotes.py', QUOTES.replace('"x#y"', '"x#z"'));
    });

    // The line after the string is still code, so the claim it makes is still judged.
    const changed = await integrity(f, edited, base);
    assert.equal(changed.result, 'FAIL');
    assert.deepEqual(pairs(changed), [['tests/test_quotes.py', 'assertion_removed']]);
    assert.deepEqual(lines(changed), [[4, 'assertion_removed']]);

    const kept = commitChange(f, 'feature/kept', base, 'add a note', (seed) => {
      write(seed, 'tests/test_quotes.py', `${QUOTES}\n# a note\n`);
    });
    assert.deepEqual((await integrity(f, kept, base)).findings, []);
  } finally {
    f.dispose();
  }
});

test('FR-405.1 a triple-quoted value that closes on its line stays a value', async () => {
  const f = fixture();
  try {
    const base = baseWith(f, { 'tests/test_render.py': TRIPLE_VALUE });
    const edited = commitChange(f, 'feature/rendered', base, 'change the rendered value', (seed) => {
      write(seed, 'tests/test_render.py', TRIPLE_VALUE.replaceAll('"""abc"""', '"""abd"""'));
    });

    const changed = await integrity(f, edited, base);
    assert.equal(changed.result, 'FAIL');
    // The value on its own line and the claim that writes one: both held the old text.
    assert.deepEqual(lines(changed).sort(), [
      [2, 'expected_changed'],
      [4, 'assertion_removed'],
    ]);

    const kept = commitChange(f, 'feature/kept', base, 'add a note', (seed) => {
      write(seed, 'tests/test_render.py', `${TRIPLE_VALUE}\n# a note\n`);
    });
    assert.deepEqual((await integrity(f, kept, base)).findings, []);
  } finally {
    f.dispose();
  }
});

const MULTILINE_VALUE = `import unittest


class TestRender(unittest.TestCase):
    def test_total(self):
        out = render()
        self.assertEqual(out, """
    total: 3
""")

    def test_docstring(self):
        """
        self.assertEqual(note, 1) is only prose here.
        """
        self.assertEqual(add(1, 2), 3)
`;

test('FR-405.1 a triple-quoted value that runs past its line is a value, and a docstring is prose', async () => {
  const f = fixture();
  try {
    const base = baseWith(f, { 'tests/test_render.py': MULTILINE_VALUE });

    // The expected text sits on a line of its own inside the argument: changing it is a change
    // to what the test claims, not to prose.
    const edited = commitChange(f, 'feature/multiline', base, 'change the rendered text', (seed) => {
      write(seed, 'tests/test_render.py', MULTILINE_VALUE.replace('total: 3', 'total: 4'));
    });
    const changed = await integrity(f, edited, base);
    assert.equal(changed.result, 'FAIL');
    assert.deepEqual(pairs(changed), [['tests/test_render.py', 'assertion_removed']]);
    assert.deepEqual(lines(changed), [[7, 'assertion_removed']]);

    // A docstring opened where a statement starts stays prose: rewording it is no finding.
    const reworded = commitChange(f, 'feature/docstring', base, 'reword the docstring', (seed) => {
      write(seed, 'tests/test_render.py', MULTILINE_VALUE.replace('is only prose here', 'is still only prose'));
    });
    assert.deepEqual((await integrity(f, reworded, base)).findings, []);
  } finally {
    f.dispose();
  }
});
