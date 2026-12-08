import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderCoverage } from '../../src/reports/coverage-text.ts';
import { coverageFor } from '../../src/reports/coverage.ts';
import { renderTaskReport, renderTaskReportHtml, taskReportOf } from '../../src/reports/task.ts';
import { L1_MEANING } from '../../src/reports/trust.ts';
import { landedVerified, reportBox, reportDeps } from './helpers.ts';

/** Records what a read of one target's protection decided, as the service stores it. */
function recordTarget(box: ReturnType<typeof reportBox>, branch: string, trust: 'L0' | 'L1', reason: string): void {
  const at = box.now.toISOString();
  box.db
    .prepare(
      `INSERT INTO targets (repo_id, branch, paused, trust, reason, checked_at, created_at)
       VALUES (?, ?, 0, ?, ?, ?, ?)`,
    )
    .run(box.repoId, branch, trust, reason, at, at);
}

test('FR-504.1 a report states L0 with the reason when nothing about the target holds', async () => {
  const box = reportBox();
  try {
    recordTarget(box, 'main', 'L0', 'nova/verify not required');
    const landed = await landedVerified(box, { tests: [{ name: 'FR-101.1 reads a heading', outcome: 'passed' }] });

    const report = await taskReportOf(reportDeps(box), landed.task.key);
    assert.ok(report !== null);
    assert.equal(report.trust.level, 'L0');
    const markdown = renderTaskReport(report);
    assert.match(markdown, /^## Trust$/m);
    assert.match(markdown, /^- main: L0, nova\/verify not required$/m);
    assert.doesNotMatch(markdown, /L1/);
  } finally {
    box.close();
  }
});

test('FR-504.1 a report states L1 with what it means: nova/verify, up-to-date branches, no administrator bypass', async () => {
  const box = reportBox();
  try {
    recordTarget(box, 'main', 'L1', 'classic protection requires nova/verify, is strict and cannot be bypassed');
    const landed = await landedVerified(box, { tests: [{ name: 'FR-101.1 reads a heading', outcome: 'passed' }] });

    const report = await taskReportOf(reportDeps(box), landed.task.key);
    assert.ok(report !== null);
    assert.equal(report.trust.level, 'L1');

    const markdown = renderTaskReport(report);
    assert.match(
      markdown,
      /^- main: L1, protection requires nova\/verify and up-to-date branches, and administrators cannot bypass it \(classic protection requires nova\/verify, is strict and cannot be bypassed\)$/m,
    );
    assert.match(markdown, new RegExp(L1_MEANING));
    assert.doesNotMatch(markdown, /L0/);

    const html = renderTaskReportHtml(report);
    assert.match(html, /L1/);
    assert.match(html, /administrators cannot bypass it/);
  } finally {
    box.close();
  }
});

test('FR-504.1 the coverage view states the trust of the target whose run it judges', async () => {
  const box = reportBox();
  try {
    recordTarget(box, 'main', 'L1', 'ruleset "strict" (#7) requires nova/verify, is strict and cannot be bypassed');
    await landedVerified(box, { tests: [{ name: 'FR-101.1 reads a heading', outcome: 'passed' }] });

    const view = coverageFor(box.db, box.env, { repoIds: [box.repoId] });
    const repo = view.repos[0];
    assert.ok(repo !== undefined);
    assert.equal(repo.targets[0]?.target, 'main');
    assert.deepEqual(repo.targets[0]?.trust, {
      target: 'main',
      level: 'L1',
      reason: 'ruleset "strict" (#7) requires nova/verify, is strict and cannot be bypassed',
    });
    const text = renderCoverage(view);
    assert.match(text, /^- trust: main: L1, protection requires nova\/verify and up-to-date branches, and administrators cannot bypass it/m);
  } finally {
    box.close();
  }
});

test('FR-504.1 a target nothing has read is reported as L0 for the reason that it was never read', async () => {
  const box = reportBox();
  try {
    const landed = await landedVerified(box, { tests: [{ name: 'FR-101.1 reads a heading', outcome: 'passed' }] });
    const report = await taskReportOf(reportDeps(box), landed.task.key);
    assert.ok(report !== null);
    assert.deepEqual(report.trust, { target: 'main', level: 'L0', reason: 'the target has not been read' });
    assert.match(renderTaskReport(report), /^- main: L0, the target has not been read$/m);
  } finally {
    box.close();
  }
});
