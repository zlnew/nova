import assert from 'node:assert/strict';
import { test } from 'node:test';
import { containsToken, criteriaFor, linkTests, testIdsOf, type ScopedCriterion } from '../../src/reports/link.ts';

test('FR-403.3 an id links only as a whole token', () => {
  // A longer id that starts the same way is another criterion.
  assert.equal(containsToken('FR-101.10 checks the linter', 'FR-101.1'), false);
  assert.equal(containsToken('FR-101.1.2 is a deeper id', 'FR-101.1'), false);
  assert.equal(containsToken('FR-101.1 checks the reader', 'FR-101.1'), true);
  assert.equal(containsToken('id FR-101.1', 'FR-101.1'), true);
  assert.equal(containsToken('FR-101.1_id', 'FR-101.1'), true);
  assert.equal(containsToken('(FR-101.1)', 'FR-101.1'), true);
  // A letter or a digit before the id continues a longer word, and a `-` continues a longer id.
  assert.equal(containsToken('XFR-101.1', 'FR-101.1'), false);
  assert.equal(containsToken('1FR-101.1', 'FR-101.1'), false);
  assert.equal(containsToken('A-FR-101.1', 'FR-101.1'), false);
  assert.equal(containsToken('', 'FR-101.1'), false);
});

test('FR-403.3 two ids in one name each link, and a suite name links its cases', () => {
  const linked = linkTests(
    [
      { name: 'FR-203.1 and FR-203.2 share one name', outcome: 'passed' },
      { name: 'FR-101.1 the reader > reads a heading', outcome: 'failed' },
      { name: 'nothing at all', outcome: 'skipped' },
    ],
    [
      { id: 'FR-101.1', test_ids: [] },
      { id: 'FR-203.1', test_ids: [] },
      { id: 'FR-203.2', test_ids: [] },
    ],
  );
  assert.deepEqual(
    linked.map((entry) => entry.acs),
    [['FR-203.1', 'FR-203.2'], ['FR-101.1'], []],
  );
});

test('FR-403.3 a test id a criterion cites links it, as a whole token', () => {
  assert.deepEqual(testIdsOf('auto'), []);
  assert.deepEqual(testIdsOf('T-SPEC-7'), ['T-SPEC-7']);
  assert.deepEqual(testIdsOf('T-SPEC-7'), ['T-SPEC-7']);
  assert.deepEqual(testIdsOf('auto; T-SPEC-7'), []);
  assert.deepEqual(testIdsOf('exit T- is not an id'), []);

  const linked = linkTests(
    [
      { name: 'T-GH-04 a direct push of a green head', outcome: 'passed' },
      { name: 'T-GH-040 is another id', outcome: 'passed' },
    ],
    [{ id: 'FR-608.2', test_ids: testIdsOf('T-GH-04') }],
  );
  assert.deepEqual(
    linked.map((entry) => entry.acs),
    [['FR-608.2'], []],
  );
});

test('a test id counts only when the whole pointer is one, as the spec grammar reads it', () => {
  assert.deepEqual(testIdsOf('T-SPEC-7'), ['T-SPEC-7']);
  assert.deepEqual(testIdsOf('exit T-1 is a free-text pointer'), []);
  assert.deepEqual(testIdsOf('T-1 is not the whole pointer'), []);
  assert.deepEqual(testIdsOf('t-spec-7 is not upper case'), []);
  assert.deepEqual(testIdsOf('auto'), []);
  assert.deepEqual(testIdsOf('manual'), []);
});

test('FR-403.3 a name cut at the stored bound does not link an id that touches the cut', () => {
  const criteria = [{ id: 'FR-101.1', test_ids: [] }];
  assert.deepEqual(
    linkTests([{ name: `${'a'.repeat(391)} FR-101.1`, outcome: 'passed', truncated: true }], criteria)[0]?.acs,
    [],
    'an id whose end is the cut could have been the start of `FR-101.10`',
  );
  assert.deepEqual(
    linkTests([{ name: `FR-101.1 ${'a'.repeat(392)}`, outcome: 'passed', truncated: true }], criteria)[0]?.acs,
    ['FR-101.1'],
    'an id wholly inside the kept text still links',
  );
});

test('FR-403.3 a criterion links from a check its pointers name', () => {
  const criteria: ScopedCriterion[] = [
    { id: 'FR-1.1', test_ids: [], checks: null },
    { id: 'FR-1.2', test_ids: [], checks: ['unit'] },
    { id: 'FR-1.3', test_ids: [], checks: [] },
  ];
  assert.deepEqual(
    criteriaFor(criteria, 'unit').map((entry) => entry.id),
    ['FR-1.1', 'FR-1.2'],
  );
  assert.deepEqual(
    criteriaFor(criteria, 'lint').map((entry) => entry.id),
    ['FR-1.1'],
  );
  assert.deepEqual(linkTests([{ name: 'FR-1.3 is manual', outcome: 'passed' }], criteriaFor(criteria, 'unit')), [
    { name: 'FR-1.3 is manual', outcome: 'passed', acs: [] },
  ]);
});
