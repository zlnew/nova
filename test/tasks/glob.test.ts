import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pathGlobContains, pathGlobMatches } from '../../src/specs/paths.ts';

/** One pair, with the answer the contract's glob characters force. */
const CASES: ReadonlyArray<readonly [outer: string, inner: string, contained: boolean]> = [
  // Equal globs are equal languages.
  ['src/**', 'src/**', true],
  ['src/core/*.ts', 'src/core/*.ts', true],
  ['docs/**.md', 'docs/**.md', true],
  // A task may narrow what it touches.
  ['src/**', 'src/core/**', true],
  ['src/**', 'src/*.ts', true],
  ['src/**', 'src/core/db.ts', true],
  ['src/**', 'src/*', true],
  ['src/*', 'src/*.ts', true],
  ['src/?', 'src/a', true],
  ['src/*.ts', 'src/*.tsx', false],
  ['docs/*.md', 'docs/a.md', true],
  ['**', 'src/*.ts', true],
  ['**', 'src/core/deep/file.ts', true],
  ['**/*.ts', 'src/*.ts', true],
  ['src/*/**', 'src/*/*.ts', true],
  // Never wider than the profile: a `**` the profile does not have, or a wildcard where the
  // profile names one character, is refused.
  ['src/*', 'src/**', false],
  ['src/?', 'src/*', false],
  ['docs/*.md', 'docs/**.md', false],
  ['docs/*.md', 'docs/a/b.md', false],
  ['src/*', '**', false],
  ['src/core/*', 'src/core/**', false],
  ['src/*.ts', 'src/*', false],
  ['src/*.ts', 'src/*.md', false],
  ['src/core/*', 'src/core/?', false],
  ['a/*', 'a/b/c', false],
  ['a/b', 'a/b/c', false],
  ['a/b', 'a/B', false],
];

test('FR-201.4 a glob contains another only when every path it matches is matched too', () => {
  for (const [outer, inner, contained] of CASES) {
    assert.equal(pathGlobContains(outer, inner), contained, `${outer} contains ${inner}`);
  }
});

test('FR-201.4 containment agrees with the path matcher on the paths the inner glob names', () => {
  // Whatever the containment says, a path the inner glob matches and the outer one does not
  // would be a counter-example; a few hand-written paths keep the two functions honest.
  const paths = ['a.md', 'docs/a.md', 'docs/a/b.md', 'src/a.ts', 'src/core/db.ts', 'src/', 'src', 'x/y/z.md'];
  for (const [outer, inner, contained] of CASES) {
    for (const path of paths) {
      if (!pathGlobMatches(inner, path)) continue;
      if (contained) assert.equal(pathGlobMatches(outer, path), true, `${outer} must match ${path} (inner ${inner})`);
    }
  }
});

test('FR-201.4 a long adversarial glob is decided in bounded work', () => {
  const long = `${'a*'.repeat(300)}a`;
  const started = Date.now();

  // `**` matches every path, so it contains any glob.
  assert.equal(pathGlobContains('**', long), true);
  // Every path `long` matches is one segment, which `*` also matches.
  assert.equal(pathGlobContains('*', long), true);
  // The inner glob can only name paths without a `/`, so a profile that needs one cannot hold it.
  assert.equal(pathGlobContains('**/a', long), false);
  assert.equal(pathGlobContains('src/**', `src/${long}`), true);

  assert.ok(Date.now() - started < 2000, 'a glob built to backtrack is settled without backtracking');
});

/** `count` different letters, so that the two globs tell that many characters apart. */
const distinct = (count: number): string =>
  Array.from({ length: count }, (_, index) => String.fromCodePoint(0x100 + index)).join('');

test('FR-201.4 a glob of very many different characters is decided or refused quickly', () => {
  const started = Date.now();
  // Without a wildcard the inner glob is one path, so the matcher answers it exactly.
  assert.equal(pathGlobContains('**', distinct(4000)), true);
  assert.equal(pathGlobContains('src/**', distinct(4000)), false);
  // With one, what cannot be shown within the work allowed is refused.
  assert.equal(pathGlobContains('**', `${distinct(4000)}*`), false);
  assert.equal(pathGlobContains(`${distinct(4000)}**`, `${distinct(4000)}*`), false);
  assert.ok(Date.now() - started < 3000, 'the work does not grow with the product of letters and length');
});

test('FR-201.4 many containment checks that share one budget stop when it is spent', () => {
  const budget = { left: 4_000_000 };
  const started = Date.now();
  for (let index = 0; index < 2000; index += 1) {
    pathGlobContains('**', `${distinct(150)}${index}*`, budget);
  }
  assert.ok(budget.left <= 0);
  assert.ok(Date.now() - started < 5000);
  // An equal glob and a plain path need no walk, so they still get their true answer.
  assert.equal(pathGlobContains('src/*', 'src/*', budget), true);
  assert.equal(pathGlobContains('src/*', 'src/a.ts', budget), true);
  assert.equal(pathGlobContains('src/**', 'src/*', budget), false);
});
