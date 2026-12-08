import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderTaskReport, renderTaskReportHtml, taskReportOf } from '../../src/reports/task.ts';
import { approveChecks, approveSpecText, baseline, landedVerified, reportBox, reportDeps } from './helpers.ts';
import { taskSandbox } from '../tasks/helpers.ts';

/** A test file that already holds one test: the version the target had before the change. */
const OLD = `import assert from 'node:assert/strict';
import { test } from 'node:test';

test('keeps the old behaviour', () => {
  assert.equal(1, 1);
});
`;

/** The same file as the change leaves it: one test kept, one added with a value it made up. */
const ADDED = `import assert from 'node:assert/strict';
import { test } from 'node:test';

test('keeps the old behaviour', () => {
  assert.equal(1, 1);
});

test('adds the new behaviour', () => {
  assert.equal(2, 2);
});
`;

test('FR-405.2 a test the change added is listed as added and not independently reviewed', async () => {
  const box = taskSandbox();
  try {
    approveChecks(box);
    approveSpecText(box);
    const base = baseline(box, { 'test/behaviour.test.ts': OLD });
    assert.ok(base !== '');

    const landed = await landedVerified(box, {
      base,
      files: { 'test/behaviour.test.ts': ADDED, 'src/work.ts': 'export const work = 2;\n' },
      tests: [
        { name: 'the behaviour > keeps the old behaviour', outcome: 'passed' },
        { name: 'the behaviour > adds the new behaviour', outcome: 'passed' },
      ],
    });

    const report = await taskReportOf(reportDeps(box), landed.task.key);
    assert.ok(report !== null);
    assert.deepEqual(
      [...report.added_tests],
      ['the behaviour > adds the new behaviour'],
      'the test the target did not hold is the new one; the one it held is not listed',
    );

    const markdown = renderTaskReport(report);
    assert.match(markdown, /^## Tests added, not independently reviewed$/m);
    assert.match(markdown, /^- the behaviour > adds the new behaviour$/m);
    assert.doesNotMatch(markdown, /^- the behaviour > keeps the old behaviour$/m);
    assert.match(markdown, /the expected value of each of these tests was not checked/);
    assert.doesNotMatch(markdown, /the expected value (of|was) (checked|verified)/);

    const html = renderTaskReportHtml(report);
    assert.match(html, /Tests added, not independently reviewed/);
    assert.match(html, /adds the new behaviour/);
  } finally {
    box.close();
  }
});

test('FR-405.2 a change that adds no test lists none, and claims nothing either way', async () => {
  const box = reportBox();
  try {
    const landed = await landedVerified(box, {
      files: { 'src/work.ts': 'export const work = 1;\n' },
      tests: [{ name: 'the spec reader > FR-101.1 reads a heading', outcome: 'passed' }],
    });

    const report = await taskReportOf(reportDeps(box), landed.task.key);
    assert.ok(report !== null);
    assert.deepEqual([...report.added_tests], []);
    const markdown = renderTaskReport(report);
    assert.match(markdown, /^## Tests added, not independently reviewed\n- none$/m);
    assert.doesNotMatch(markdown, /the expected value of each of these tests/);
  } finally {
    box.close();
  }
});
