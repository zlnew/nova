import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseGoTestJson } from '../../src/reports/gotest.ts';
import { linkTests } from '../../src/reports/link.ts';
import { MAX_FAILED_PACKAGES, MAX_TESTS } from '../../src/reports/types.ts';

const GO = fileURLToPath(new URL('../fixtures/reports/go-test.json', import.meta.url));

function parse(text: string): ReturnType<typeof parseGoTestJson> {
  return parseGoTestJson(Buffer.from(text, 'utf8'));
}

function event(action: string, pkg: string, name?: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ Time: '2026-12-05T00:00:00Z', Action: action, Package: pkg, ...(name === undefined ? {} : { Test: name }), ...extra });
}

test('FR-403.3 a go-test-json report keeps the package and the Go name, and links its criteria', () => {
  const parsed = parseGoTestJson(readFileSync(GO));
  assert.equal(parsed.failed_packages.length, 1);
  assert.equal(parsed.failed_packages[0], 'fixture/broken');

  const byName = new Map(parsed.tests.map((entry) => [entry.name, entry.outcome]));
  assert.equal(byName.get('fixture/good > TestAdd/FR-101.1_adds_two_numbers'), 'passed');
  assert.equal(byName.get('fixture/good > TestAdd/FR-101.10_links_nothing_else'), 'passed');
  assert.equal(byName.get('fixture/good > TestAdd/T-SPEC-7_names_a_test_id'), 'passed');
  assert.equal(byName.get('fixture/good > TestSpecs/FR-101.1_lists_ids'), 'passed');
  assert.equal(byName.get('fixture/good > TestSpecs/a_subtest_with_no_id'), 'passed');
  assert.equal(byName.get('fixture/good > TestSkip/FR-205.1_is_not_built'), 'skipped');
  assert.equal(byName.get('fixture/other > TestOther'), 'failed');

  const linked = linkTests(parsed.tests, [
    { id: 'FR-101.1', test_ids: [] },
    { id: 'FR-205.1', test_ids: [] },
    { id: 'FR-101.2', test_ids: ['T-SPEC-7'] },
  ]);
  const acsOf = new Map(linked.map((entry) => [entry.name, entry.acs]));
  assert.deepEqual(acsOf.get('fixture/good > TestAdd/FR-101.1_adds_two_numbers'), ['FR-101.1']);
  // FR-101.10 is not FR-101.1, and only the subtest that names ids links.
  assert.deepEqual(acsOf.get('fixture/good > TestAdd/FR-101.10_links_nothing_else'), []);
  assert.deepEqual(acsOf.get('fixture/good > TestAdd/T-SPEC-7_names_a_test_id'), ['FR-101.2']);
  assert.deepEqual(acsOf.get('fixture/good > TestSkip/FR-205.1_is_not_built'), ['FR-205.1']);
});

test('the packages of one run are interleaved, and each test keeps its own package', () => {
  const parsed = parse(
    [
      event('start', 'a'),
      event('start', 'b'),
      event('run', 'a', 'TestOne'),
      event('run', 'b', 'TestOne'),
      event('pass', 'a', 'TestOne', { Elapsed: 0 }),
      event('fail', 'b', 'TestOne', { Elapsed: 0 }),
    ].join('\n'),
  );
  assert.deepEqual(
    parsed.tests.map((entry) => [entry.name, entry.outcome]),
    [
      ['a > TestOne', 'passed'],
      ['b > TestOne', 'failed'],
    ],
  );
  assert.equal(parsed.problem, null);
});

test('a subtest names its parent, and the parent is a result of its own', () => {
  const parsed = parse(
    [
      event('run', 'p', 'TestSpecs'),
      event('run', 'p', 'TestSpecs/FR-101.1_lists_ids'),
      event('pass', 'p', 'TestSpecs/FR-101.1_lists_ids', { Elapsed: 0 }),
      event('pass', 'p', 'TestSpecs', { Elapsed: 0 }),
    ].join('\n'),
  );
  assert.deepEqual(
    parsed.tests.map((entry) => entry.name),
    ['p > TestSpecs', 'p > TestSpecs/FR-101.1_lists_ids'],
  );
});

test('lines that are not a test event are counted and skipped, never thrown away silently', () => {
  const parsed = parse(
    [
      '# fixture/broken',
      'broken/broken.go:3:28: undefined: undefinedThing',
      event('run', 'p', 'TestOne'),
      'not json at all',
      event('pass', 'p', 'TestOne', { Elapsed: 0 }),
    ].join('\n'),
  );
  assert.deepEqual(
    parsed.tests.map((entry) => [entry.name, entry.outcome]),
    [['p > TestOne', 'passed']],
  );
  assert.match(parsed.problem ?? '', /3 line\(s\) of the report are not a test event/);
});

test('a test the report opened and never closed is not run, and the report says so', () => {
  const parsed = parse([event('run', 'p', 'TestOne'), event('run', 'p', 'TestTwo')].join('\n'));
  assert.deepEqual(
    parsed.tests.map((entry) => [entry.name, entry.outcome]),
    [
      ['p > TestOne', 'skipped'],
      ['p > TestTwo', 'skipped'],
    ],
  );
  assert.match(parsed.problem ?? '', /2 test\(s\) the report started were never given a result/);
});

test('a package that does not build names no test, and is reported as a package', () => {
  const parsed = parse(
    [
      JSON.stringify({ ImportPath: 'p/broken', Action: 'build-output', Output: '# p/broken\n' }),
      JSON.stringify({ ImportPath: 'p/broken', Action: 'build-fail' }),
      event('fail', 'p/broken', undefined, { Elapsed: 0, FailedBuild: 'p/broken' }),
      event('run', 'p/fine', 'TestOne'),
      event('pass', 'p/fine', 'TestOne', { Elapsed: 0 }),
    ].join('\n'),
  );
  assert.deepEqual(parsed.failed_packages, ['p/broken']);
  assert.deepEqual(
    parsed.tests.map((entry) => entry.name),
    ['p/fine > TestOne'],
  );
  assert.equal(parsed.problem, null);
});

test('the same test name in two packages stays two results', () => {
  const parsed = parse(
    [
      event('run', 'a', 'TestSame'),
      event('run', 'b', 'TestSame'),
      event('pass', 'a', 'TestSame', { Elapsed: 0 }),
      event('pass', 'b', 'TestSame', { Elapsed: 0 }),
    ].join('\n'),
  );
  assert.deepEqual(
    parsed.tests.map((entry) => entry.name),
    ['a > TestSame', 'b > TestSame'],
  );
});

test('a report over the test bound keeps the first tests and says the rest was not read', () => {
  const lines: string[] = [];
  for (let index = 0; index < MAX_TESTS + 5; index += 1) {
    lines.push(event('run', 'p', `Test${String(index)}`));
    lines.push(event('pass', 'p', `Test${String(index)}`, { Elapsed: 0 }));
  }
  const parsed = parse(lines.join('\n'));
  assert.equal(parsed.tests.length, MAX_TESTS);
  assert.match(parsed.problem ?? '', new RegExp(`more than ${String(MAX_TESTS)}`));
});

test('many packages that fail to build are collected in one pass and bounded', () => {
  const lines: string[] = [];
  for (let index = 0; index < 60_000; index += 1) {
    lines.push(`{"Action":"fail","Package":"p${String(index)}","FailedBuild":"p${String(index)}"}`);
  }
  const report = lines.join('\n');
  const started = Date.now();
  const parsed = parseGoTestJson(Buffer.from(report, 'utf8'));
  const took = Date.now() - started;
  assert.ok(took < 1_500, `reading ${String(report.length)} bytes took ${String(took)} ms`);
  assert.equal(parsed.failed_packages.length, MAX_FAILED_PACKAGES);
  assert.equal(parsed.failed_packages[0], 'p0');
  assert.match(parsed.problem ?? '', /60000 packages did not build; the first 50 are named and 59950 more were not kept/);
});

test('a report holding no event at all says it holds no test result', () => {
  const parsed = parse('');
  assert.deepEqual(parsed.tests, []);
  assert.match(parsed.problem ?? '', /no test result/);
});
