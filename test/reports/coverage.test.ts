import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderCoverage } from '../../src/reports/coverage-text.ts';
import { coverageFor, type CoverageView } from '../../src/reports/coverage.ts';
import { approveChecks, approveSpecText, baseline, landedVerified, reportBox, REPORT_SPEC } from './helpers.ts';
import { taskSandbox } from '../tasks/helpers.ts';

/** The coverage of one sandbox's repo, as the view the service answers. */
function coverageOf(box: ReturnType<typeof reportBox>): CoverageView {
  const view = coverageFor(box.db, box.env, { repoIds: [box.repoId] });
  assert.equal(view.repos.length, 1, 'the repo is registered');
  return view;
}

test('FR-502.1 each criterion reads as covered, not run, manual or no test, grouped by its domain, with no single figure', async () => {
  const box = reportBox();
  try {
    await landedVerified(box, {
      files: { 'src/work.ts': 'export const work = 1;\n' },
      tests: [
        { name: 'the spec reader > FR-101.1 reads a heading', outcome: 'passed' },
        { name: 'the check > FR-101.2 writes no report', outcome: 'skipped' },
      ],
    });

    const view = coverageOf(box);
    const repo = view.repos[0];
    assert.ok(repo !== undefined);
    assert.equal(repo.repo, 'acme/app');
    assert.equal(repo.target, 'main');
    assert.deepEqual(
      repo.domains.map((domain) => [domain.domain, domain.requirements.map((requirement) => requirement.id)]),
      [
        ['business-rule', ['FR-101']],
        ['technical', ['FR-102']],
      ],
      'the requirements are grouped by the domain their heading gave',
    );

    const cited = repo.domains[0]?.requirements[0];
    assert.ok(cited !== undefined);
    assert.deepEqual(
      cited.acs.map((ac) => [ac.id, ac.state]),
      [
        ['FR-101.1', 'covered'],
        ['FR-101.2', 'not run'],
        ['FR-101.3', 'manual'],
      ],
    );
    assert.equal(cited.state, 'not run', 'a requirement shows the worst state of its criteria');
    assert.deepEqual(cited.acs[0]?.proves, ['the unit tests pass on the merge result']);

    const uncited = repo.domains[1]?.requirements[0];
    assert.ok(uncited !== undefined);
    assert.equal(uncited.state, 'no test', 'no landing of a task citing it has judged it');

    const text = renderCoverage(view);
    assert.match(text, /^## business-rule$/m);
    assert.match(text, /^### FR-101 Read requirements from files — not run$/m);
    assert.match(text, /^- FR-101\.1 covered \(the unit tests pass on the merge result\)$/m);
    assert.match(text, /^- FR-101\.2 not run/m);
    assert.match(text, /^- FR-101\.3 manual/m);
    assert.match(text, /^- FR-102\.1 no test/m);
    assert.doesNotMatch(text, /%|percent|coverage of/i, 'the view shows no single figure');
  } finally {
    box.close();
  }
});

test('FR-502.1 a linked test that failed reads failed, even when the check it ran in passed', async () => {
  const box = reportBox();
  try {
    await landedVerified(box, {
      tests: [{ name: 'the spec reader > FR-101.1 reads a heading', outcome: 'failed' }],
      result: 'PASS',
    });

    const view = coverageOf(box);
    const requirement = view.repos[0]?.domains[0]?.requirements[0];
    assert.ok(requirement !== undefined);
    assert.equal(requirement.acs[0]?.state, 'failed');
    assert.equal(requirement.state, 'failed');
    assert.match(renderCoverage(view), /^- FR-101\.1 failed/m);
  } finally {
    box.close();
  }
});

test('FR-502.2 a requirement an outside change touched reads not re-verified until a later verified landing covers it', async () => {
  const box = reportBox();
  try {
    const first = await landedVerified(box, {
      files: { 'src/work.ts': 'export const work = 1;\n' },
      tests: [{ name: 'the spec reader > FR-101.1 reads a heading', outcome: 'passed' }],
      now: new Date('2026-12-05T01:00:00.000Z'),
    });
    assert.ok(first.task.key !== '');
    assert.equal(coverageOf(box).repos[0]?.domains[0]?.requirements[0]?.not_reverified, false);

    // Somebody changed the target after that landing, on a file the task had landed.
    box.db
      .prepare(
        `INSERT INTO outside_work (id, repo_id, branch, from_sha, to_sha, commits_json, files_json, touched_json,
                                   kind, ack_decision_id, created_at)
         VALUES ('OUTSIDE000000000000000001', ?, 'main', ?, ?, '[]', '["src/work.ts"]', '["FR-101"]', 'push', NULL, ?)`,
      )
      .run(box.repoId, 'a'.repeat(40), 'b'.repeat(40), '2026-12-05T02:00:00.000Z');

    const touched = coverageOf(box);
    const requirement = touched.repos[0]?.domains[0]?.requirements[0];
    assert.ok(requirement !== undefined);
    assert.equal(requirement.not_reverified, true, 'the earlier landing does not clear it');
    assert.match(
      renderCoverage(touched),
      /^### FR-101 Read requirements from files — no test, not re-verified$/m,
      'the flag sits beside the state rather than replacing it',
    );
    assert.match(renderCoverage(touched), /^- FR-101\.1 covered/m);

    // A later verified landing of a task citing the requirement is what clears it.
    await landedVerified(box, {
      files: { 'src/work.ts': 'export const work = 2;\n' },
      tests: [{ name: 'the spec reader > FR-101.1 reads a heading', outcome: 'passed' }],
      now: new Date('2026-12-05T03:00:00.000Z'),
    });
    const cleared = coverageOf(box);
    assert.equal(cleared.repos[0]?.domains[0]?.requirements[0]?.not_reverified, false);
    assert.doesNotMatch(renderCoverage(cleared), /not re-verified/);
  } finally {
    box.close();
  }
});

test('FR-502.1 a criterion whose line names no pointer reads no test, even when a test carries its id', async () => {
  const box = taskSandbox();
  try {
    approveChecks(box);
    approveSpecText(
      box,
      REPORT_SPEC.replace(
        '- FR-101.3 The exit test SHALL prove the rules by hand. Verify: exit E1',
        '- FR-101.3 The exit test SHALL prove the rules by hand. Verify: exit E1\n- FR-101.4 A criterion with no pointer needs no test.',
      ),
    );
    baseline(box, {});
    await landedVerified(box, {
      tests: [
        { name: 'the spec reader > FR-101.1 reads a heading', outcome: 'passed' },
        { name: 'the check > FR-101.4 names it but proves nothing', outcome: 'passed' },
      ],
    });

    const view = coverageFor(box.db, box.env, { repoIds: [box.repoId] });
    const requirement = view.repos[0]?.domains[0]?.requirements[0];
    assert.ok(requirement !== undefined);
    assert.deepEqual(
      requirement.acs.map((ac) => [ac.id, ac.state]),
      [
        ['FR-101.1', 'covered'],
        ['FR-101.2', 'no test'],
        ['FR-101.3', 'manual'],
        ['FR-101.4', 'no test'],
      ],
    );
  } finally {
    box.close();
  }
});
