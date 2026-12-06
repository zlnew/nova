import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseJunit } from '../../src/reports/junit.ts';
import { linkTests } from '../../src/reports/link.ts';
import { MAX_DEPTH, MAX_RAW_NAME, MAX_TESTS } from '../../src/reports/types.ts';

const JUNIT = fileURLToPath(new URL('../fixtures/reports/junit.xml', import.meta.url));

function parse(text: string): ReturnType<typeof parseJunit> {
  return parseJunit(Buffer.from(text, 'utf8'));
}

test('FR-403.3 a JUnit report gives every case its suite and case name, and links its criteria', () => {
  const parsed = parseJunit(readFileSync(JUNIT));
  assert.equal(parsed.problem, null);
  assert.deepEqual(
    parsed.tests.map((entry) => [entry.name, entry.outcome]),
    [
      ['FR-101.1 the spec reader > reads a requirement heading', 'passed'],
      ['FR-101.1 the spec reader > refuses a duplicate AC', 'passed'],
      ['FR-101.10 the spec linter > warns about a stale pointer', 'failed'],
      ['FR-101.10 the spec linter > skips a Phase 2 rule', 'skipped'],
      ['FR-203.1 and FR-203.2 share one name', 'passed'],
      ['T-SPEC-7 proves the link by test id', 'passed'],
    ],
  );

  const linked = linkTests(parsed.tests, [
    { id: 'FR-101.1', test_ids: [] },
    { id: 'FR-101.10', test_ids: [] },
    { id: 'FR-203.1', test_ids: [] },
    { id: 'FR-203.2', test_ids: [] },
    { id: 'FR-101.2', test_ids: ['T-SPEC-7'] },
  ]);
  assert.deepEqual(
    linked.map((entry) => entry.acs),
    [['FR-101.1'], ['FR-101.1'], ['FR-101.10'], ['FR-101.10'], ['FR-203.1', 'FR-203.2'], ['FR-101.2']],
  );
});

test('a case is failed by a failure or an error child, not run by a skipped one, and passed otherwise', () => {
  const parsed = parse(`
    <testsuites>
      <testsuite name="s">
        <testcase name="passed"/>
        <testcase name="failed"><failure message="no"/></testcase>
        <testcase name="errored">
          <error message="boom"/>
        </testcase>
        <testcase name="skipped"><skipped message="later"/></testcase>
        <testcase name="both"><skipped/><failure/></testcase>
      </testsuite>
    </testsuites>`);
  assert.equal(parsed.problem, null);
  assert.deepEqual(
    parsed.tests.map((entry) => [entry.name, entry.outcome]),
    [
      ['s > passed', 'passed'],
      ['s > failed', 'failed'],
      ['s > errored', 'failed'],
      ['s > skipped', 'skipped'],
      ['s > both', 'failed'],
    ],
  );
});

test('the same case name twice stays two results, so one cannot hide the other', () => {
  const parsed = parse(`
    <testsuite name="s">
      <testcase name="runs the same name"/>
      <testcase name="runs the same name"><failure/></testcase>
    </testsuite>`);
  assert.deepEqual(
    parsed.tests.map((entry) => [entry.name, entry.outcome]),
    [
      ['s > runs the same name', 'passed'],
      ['s > runs the same name', 'failed'],
    ],
  );
});

test('nested suites name a case, and a case outside any suite keeps its own name', () => {
  const parsed = parse(`
    <testsuites>
      <testsuite name="outer">
        <testsuite name="inner"><testcase name="deep"/></testsuite>
        <testcase name="flat"/>
      </testsuite>
      <testcase name="alone"/>
    </testsuites>`);
  assert.deepEqual(
    parsed.tests.map((entry) => entry.name),
    ['outer > inner > deep', 'outer > flat', 'alone'],
  );
});

test('comments, CDATA, a declaration and a > inside an attribute value are all read past', () => {
  const parsed = parse(`<?xml version="1.0"?>
    <!DOCTYPE testsuites [ <!ELEMENT testsuites ANY> ]>
    <testsuites>
      <!-- a suite of one -->
      <testsuite name="a > b">
        <testcase name="has &gt; and &lt; and &amp; and &quot;q&quot; and &apos;s&apos;"/>
        <testcase name="cdata &amp; more"><system-out><![CDATA[ hit a > b ]]></system-out></testcase>
      </testsuite>
    </testsuites>`);
  assert.equal(parsed.problem, null);
  assert.deepEqual(
    parsed.tests.map((entry) => entry.name),
    ['a > b > has > and < and & and "q" and \'s\'', 'a > b > cdata & more'],
  );
});

test('numeric references are decoded and an unknown entity is not expanded', () => {
  const parsed = parse('<testsuite name="s"><testcase name="A&#66;&#x43; &unknown; &amp;"/></testsuite>');
  assert.deepEqual(
    parsed.tests.map((entry) => entry.name),
    ['s > ABC &unknown; &'],
  );
});

test('a report cut short keeps the tests it did name and says why it stopped', () => {
  const parsed = parse('<testsuites><testsuite name="s"><testcase name="one"/><testcase name="two"');
  assert.deepEqual(
    parsed.tests.map((entry) => entry.name),
    ['s > one'],
  );
  assert.match(parsed.problem ?? '', /cut short/);
});

test('a report that holds no test says so rather than answering an empty list', () => {
  const parsed = parse('<testsuites><testsuite name="s" tests="0"/></testsuites>');
  assert.deepEqual(parsed.tests, []);
  assert.match(parsed.problem ?? '', /no test result/);
});

test('a report deeper than the nesting bound is refused before it is walked further', () => {
  const parsed = parse(`${'<a>'.repeat(MAX_DEPTH + 10)}<testcase name="never"/>`);
  assert.deepEqual(parsed.tests, []);
  assert.match(parsed.problem ?? '', new RegExp(`deeper than ${String(MAX_DEPTH)}`));
});

test('a report naming more tests than the bound keeps the first ones and says the rest was not read', () => {
  const cases = Array.from({ length: MAX_TESTS + 5 }, (_unused, index) => `<testcase name="t${String(index)}"/>`);
  const parsed = parse(`<testsuite name="s">${cases.join('')}</testsuite>`);
  assert.equal(parsed.tests.length, MAX_TESTS);
  assert.match(parsed.problem ?? '', new RegExp(`more than ${String(MAX_TESTS)}`));
});

test('a long test name is cut to the bound, and the cut is recorded so no id straddles it', () => {
  const parsed = parse(`<testsuite name="s"><testcase name="${'x'.repeat(5000)}"/></testsuite>`);
  const entry = parsed.tests[0];
  assert.ok((entry?.name.length ?? 0) <= MAX_RAW_NAME, `the name is ${String(entry?.name.length)} characters`);
  assert.equal(entry?.truncated, true);
  assert.equal(parse('<testsuite name="s"><testcase name="short"/></testsuite>').tests[0]?.truncated, false);
});

test('a hostile report of unclosed tags is refused in one pass, not by retrying over the text', () => {
  const junk = Buffer.from(`<testsuites>${'<'.repeat(2 * 1024 * 1024)}`, 'utf8');
  const started = Date.now();
  const parsed = parseJunit(junk);
  const took = Date.now() - started;
  assert.deepEqual(parsed.tests, []);
  assert.notEqual(parsed.problem, null);
  assert.ok(took < 2_000, `reading the report took ${String(took)} ms`);
});

test('a value full of ampersands that never end an entity is decoded in one pass', () => {
  const report = `<testsuite name="s"><testcase name="${'&a'.repeat(500_000)}"/></testsuite>`;
  const started = Date.now();
  const parsed = parseJunit(Buffer.from(report, 'utf8'));
  const took = Date.now() - started;
  assert.equal(parsed.tests.length, 1, 'the case is still read');
  assert.ok(took < 1_500, `reading ${String(report.length)} bytes took ${String(took)} ms`);
});

test('suites that are never closed cannot grow the suite stack with every case', () => {
  const report = '<testsuite name="a"></x>'.repeat(3_000) + '<testcase name="t"/>'.repeat(3_000);
  const started = Date.now();
  const parsed = parseJunit(Buffer.from(report, 'utf8'));
  const took = Date.now() - started;
  assert.ok(took < 1_500, `reading ${String(report.length)} bytes took ${String(took)} ms`);
  assert.equal(parsed.tests.length, 0, 'nothing is read past the nesting bound');
  assert.match(parsed.problem ?? '', new RegExp(`deeper than ${String(MAX_DEPTH)}`));
});

test('closing a suite that was never opened does not end the suite around it', () => {
  const parsed = parse(`
    <testsuite name="FR-101.1 the reader">
      <testsuite></testsuite>
      <testcase name="fails"><failure/></testcase>
    </testsuite>`);
  assert.deepEqual(
    parsed.tests.map((entry) => [entry.name, entry.outcome]),
    [['FR-101.1 the reader > fails', 'failed']],
  );
});

test('a few megabytes of hostile report are read in one pass', () => {
  const parts: string[] = ['<testsuites>'];
  // Unclosed suites, ampersands that end no entity, a long comment and junk tags, all at once.
  parts.push('<!--' + 'c'.repeat(500_000) + '-->');
  parts.push('<testcase name="' + '&a'.repeat(700_000) + '"/>');
  for (let index = 0; index < 4_000; index += 1) parts.push('<testsuite name="&nope; a > b"></x>');
  parts.push('</testsuites>');
  const report = parts.join('');
  const started = Date.now();
  const parsed = parseJunit(Buffer.from(report, 'utf8'));
  const took = Date.now() - started;
  assert.ok(took < 4_000, `reading ${String(report.length)} bytes took ${String(took)} ms`);
  assert.notEqual(parsed.problem, null, 'the report is refused for its nesting, and said so');
});

test('a report over the byte limit is refused before it is decoded', () => {
  const overLimit = Buffer.alloc(8 * 1024 * 1024 + 1, 0x3c);
  const parsed = parseJunit(overLimit);
  assert.deepEqual(parsed.tests, []);
  assert.match(parsed.problem ?? '', /over the 8388608/);
});

test('FR-403.3 a report cut while a case was still open reads as incomplete, and that case did not pass', () => {
  const parsed = parse(
    '<testsuites><testsuite name="s"><testcase name="FR-101.1 ok"/><testcase name="FR-101.1 bad"><system-out>partial out',
  );
  assert.match(parsed.problem ?? '', /cut short|before/);
  assert.deepEqual(
    parsed.tests.map((entry) => [entry.name, entry.outcome]),
    [
      ['s > FR-101.1 ok', 'passed'],
      ['s > FR-101.1 bad', 'skipped'],
    ],
  );
});

test('FR-403.3 a report that stops cleanly after a tag but never closes its suites is incomplete', () => {
  const parsed = parse('<testsuites><testsuite name="s"><testcase name="FR-101.1 ok"/>');
  assert.match(parsed.problem ?? '', /cut short|before/);
  assert.equal(parsed.tests.length, 1);
});

test('FR-403.3 a suite name cut at the bound marks the test cut, so a cut id links nothing', () => {
  const suite = `${'x'.repeat(MAX_RAW_NAME - 11)} FR-101.10 more`;
  const parsed = parse(`<testsuite name="${suite}"><testcase name="ok"/></testsuite>`);
  const entry = parsed.tests[0];
  assert.equal(entry?.truncated, true);
  assert.equal(entry !== undefined && /\.\.\./.test(entry.name), false, 'no ellipsis is made up inside the name');
  const linked = linkTests(parsed.tests, [{ id: 'FR-101.1', test_ids: [] }]);
  assert.deepEqual(linked[0]?.acs, []);
});
