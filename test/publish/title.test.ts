import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TITLE_CUT, TITLE_MAX, oneLine, pullTitle } from '../../src/publish/title.ts';

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;

test('FR-602.1 a title of up to 256 characters is kept whole', () => {
  const key = 'APP-1';
  const prefix = `${key}: `;
  const exact = pullTitle(key, 'x'.repeat(TITLE_MAX - prefix.length));
  assert.equal(exact.length, TITLE_MAX);
  assert.equal(exact, `${prefix}${'x'.repeat(TITLE_MAX - prefix.length)}`);
  assert.equal(pullTitle(key, 'x'.repeat(TITLE_MAX - prefix.length - 1)).length, TITLE_MAX - 1);
});

test('FR-602.1 a title longer than 256 characters is cut with an ellipsis, on a character', () => {
  const key = 'APP-1';
  const over = pullTitle(key, 'x'.repeat(TITLE_MAX));
  assert.equal(over.length, TITLE_MAX);
  assert.ok(over.endsWith(TITLE_CUT));
  assert.equal(over, `${key}: ${'x'.repeat(TITLE_MAX - key.length - 2 - TITLE_CUT.length)}${TITLE_CUT}`);

  // Every length past the limit comes out at the limit, never one over.
  for (const length of [TITLE_MAX + 1, TITLE_MAX * 2, 4_000]) {
    assert.equal(pullTitle(key, 'y'.repeat(length)).length, TITLE_MAX, `title of an objective of ${String(length)}`);
  }
});

test('FR-602.1 a cut title never holds half of a character outside the basic plane', () => {
  const key = 'APP-1';
  // Each emoji is two code units, so the cut falls inside most of them wherever the limit is.
  for (const count of [130, 200, 300]) {
    const title = pullTitle(key, '😀'.repeat(count));
    assert.ok(title.length <= TITLE_MAX);
    assert.ok(title.endsWith(TITLE_CUT));
    assert.equal(LONE_SURROGATE.test(title), false, `title of ${String(count)} emoji has half a pair`);
  }
});

test('FR-602.1 a line break or a control character in the objective becomes one space', () => {
  assert.equal(oneLine('first\nsecond'), 'first second');
  assert.equal(oneLine('first\r\nsecond\n\nthird'), 'first second third');
  assert.equal(oneLine(' tab\tand  spaces '), 'tab and spaces');
  assert.equal(oneLine('bell\u0007del\u007fnext'), 'bell del next');
  assert.equal(oneLine('\n'), '');
  assert.equal(oneLine('kept 中文 😀 as it is'), 'kept 中文 😀 as it is');

  const title = pullTitle('APP-2', `${'long objective '.repeat(30)}\nsecond line`);
  assert.equal(/[\r\n\t]/.test(title), false, 'a title is one line');
  assert.ok(title.length <= TITLE_MAX);
  assert.ok(title.startsWith('APP-2: long objective long objective'));
});
