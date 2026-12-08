import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderCoverage } from '../../src/reports/coverage-text.ts';
import { coverageFor, type CoverageView } from '../../src/reports/coverage.ts';
import { approveChecks, approveSpecText, baseline, landedVerified, recordLanding, reportBox, REPORT_SPEC } from './helpers.ts';
import { taskSandbox } from '../tasks/helpers.ts';
import { loadTask } from '../../src/tasks/store.ts';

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
    assert.deepEqual(
      repo.targets.map((section) => section.target),
      ['main', null],
      'the branch the landing moved, and last the requirements no landing has judged',
    );
    assert.deepEqual(
      repo.targets.map((section) => [
        section.target,
        section.domains.map((domain) => [domain.domain, domain.requirements.map((requirement) => requirement.id)]),
      ]),
      [
        ['main', [['business-rule', ['FR-101']]]],
        [null, [['technical', ['FR-102']]]],
      ],
      'each branch holds the domains of the requirements judged on it',
    );

    const cited = repo.targets[0]?.domains[0]?.requirements[0];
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

    const uncited = repo.targets[1]?.domains[0]?.requirements[0];
    assert.ok(uncited !== undefined);
    assert.equal(uncited.state, 'no test', 'no landing of a task citing it has judged it');

    const text = renderCoverage(view);
    assert.match(text, /^## main$/m);
    assert.match(text, /^### business-rule$/m);
    assert.match(text, /^#### FR-101 Read requirements from files — not run$/m);
    assert.match(text, /^## no target has judged these yet$/m);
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
    const requirement = view.repos[0]?.targets[0]?.domains[0]?.requirements[0];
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
    assert.equal(coverageOf(box).repos[0]?.targets[0]?.domains[0]?.requirements[0]?.not_reverified, false);

    // Somebody changed the target after that landing, on a file the task had landed.
    box.db
      .prepare(
        `INSERT INTO outside_work (id, repo_id, branch, from_sha, to_sha, commits_json, files_json, touched_json,
                                   kind, ack_decision_id, created_at)
         VALUES ('OUTSIDE000000000000000001', ?, 'main', ?, ?, '[]', '["src/work.ts"]', '["FR-101"]', 'push', NULL, ?)`,
      )
      .run(box.repoId, 'a'.repeat(40), 'b'.repeat(40), '2026-12-05T02:00:00.000Z');

    const touched = coverageOf(box);
    const requirement = touched.repos[0]?.targets[0]?.domains[0]?.requirements[0];
    assert.ok(requirement !== undefined);
    assert.equal(requirement.not_reverified, true, 'the earlier landing does not clear it');
    assert.match(
      renderCoverage(touched),
      /^#### FR-101 Read requirements from files — no test, not re-verified$/m,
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
    assert.equal(cleared.repos[0]?.targets[0]?.domains[0]?.requirements[0]?.not_reverified, false);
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
    const requirement = view.repos[0]?.targets[0]?.domains[0]?.requirements[0];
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

/** The section of the view a requirement is answered under, by the target it was judged on. */
function sectionOf(view: CoverageView, requirementId: string) {
  const repo = view.repos[0];
  assert.ok(repo !== undefined);
  for (const section of repo.targets) {
    for (const domain of section.domains) {
      for (const requirement of domain.requirements) if (requirement.id === requirementId) return section;
    }
  }
  return undefined;
}

test('FR-502.1 the state comes from the run the landing was judged by, not from an older verified run', async () => {
  const box = reportBox();
  try {
    const first = loadTask(box.db, box.insertTask('COMPLETED', { key: 'APP-1', reqIds: ['FR-101'] }));
    const second = loadTask(box.db, box.insertTask('COMPLETED', { key: 'APP-2', reqIds: ['FR-102'] }));
    const early = new Date('2026-12-05T01:00:00.000Z');
    const late = new Date('2026-12-05T02:00:00.000Z');

    // One pull request, two heads: the old head verified and then superseded, the new head judged
    // by a run the owner accepted. The landing compared with the accepted run's merge tree.
    recordLanding(box, {
      task: first,
      target: 'main',
      number: 11,
      at: late,
      runs: [
        {
          head: 'a'.repeat(40),
          merge_tree: '1'.repeat(40),
          outcome: 'verified',
          at: early,
          tests: [{ name: 'the reader > FR-101.1 reads a heading', outcome: 'failed', acs: ['FR-101.1'] }],
        },
        {
          head: 'b'.repeat(40),
          merge_tree: '2'.repeat(40),
          outcome: 'review',
          at: late,
          tests: [{ name: 'the reader > FR-101.1 reads a heading', outcome: 'passed', acs: ['FR-101.1'] }],
        },
      ],
      verified_tree: '2'.repeat(40),
    });

    // A pull request whose only passing run is the review the owner accepted: no run of it says
    // `verified`, and the landing is still a verified landing.
    recordLanding(box, {
      task: second,
      target: 'main',
      number: 12,
      at: late,
      runs: [
        {
          head: 'e'.repeat(40),
          merge_tree: '3'.repeat(40),
          outcome: 'review',
          at: late,
          tests: [{ name: 'the store > FR-102.1 holds the results', outcome: 'passed', acs: ['FR-102.1'] }],
        },
      ],
      verified_tree: '3'.repeat(40),
    });

    const view = coverageOf(box);
    const requirements = new Map(
      (view.repos[0]?.targets ?? [])
        .flatMap((section) => section.domains)
        .flatMap((domain) => domain.requirements)
        .map((requirement) => [requirement.id, requirement] as const),
    );
    assert.equal(requirements.get('FR-101')?.acs[0]?.state, 'covered', 'the accepted run judged this head');
    assert.equal(requirements.get('FR-102')?.acs[0]?.state, 'covered', 'an accepted review is a passing run');
  } finally {
    box.close();
  }
});

test('FR-502.1 FR-504.1 each state is stated under the target it was judged on, with that target\'s trust', async () => {
  const box = reportBox();
  try {
    const developTask = loadTask(box.db, box.insertTask('COMPLETED', { key: 'APP-1', reqIds: ['FR-101'] }));
    const mainTask = loadTask(box.db, box.insertTask('COMPLETED', { key: 'APP-2', reqIds: ['FR-102'] }));
    const at = new Date('2026-12-05T01:00:00.000Z');

    recordLanding(box, {
      task: mainTask,
      target: 'main',
      number: 21,
      at,
      runs: [
        {
          head: 'a'.repeat(40),
          merge_tree: '1'.repeat(40),
          outcome: 'verified',
          at,
          tests: [{ name: 'the store > FR-102.1 holds the results', outcome: 'passed', acs: ['FR-102.1'] }],
        },
      ],
      verified_tree: '1'.repeat(40),
    });
    recordLanding(box, {
      task: developTask,
      target: 'develop',
      number: 22,
      at: new Date('2026-12-05T02:00:00.000Z'),
      runs: [
        {
          head: 'b'.repeat(40),
          merge_tree: '2'.repeat(40),
          outcome: 'verified',
          at: new Date('2026-12-05T02:00:00.000Z'),
          tests: [{ name: 'the reader > FR-101.1 reads a heading', outcome: 'passed', acs: ['FR-101.1'] }],
        },
      ],
      verified_tree: '2'.repeat(40),
    });
    for (const [branch, trust, reason] of [
      ['main', 'L1', 'classic protection requires nova/verify, is strict and cannot be bypassed'],
      ['develop', 'L0', 'nova/verify not required'],
    ] as const) {
      box.db
        .prepare(
          `INSERT INTO targets (repo_id, branch, paused, trust, reason, checked_at, created_at)
           VALUES (?, ?, 0, ?, ?, ?, ?)`,
        )
        .run(box.repoId, branch, trust, reason, at.toISOString(), at.toISOString());
    }

    const view = coverageOf(box);
    const repo = view.repos[0];
    assert.ok(repo !== undefined);
    assert.deepEqual(
      repo.targets.map((section) => [section.target, section.trust?.level, section.domains.length]),
      [
        ['develop', 'L0', 1],
        ['main', 'L1', 1],
      ],
    );
    const develop = sectionOf(view, 'FR-101');
    const main = sectionOf(view, 'FR-102');
    assert.equal(develop?.target, 'develop', 'a requirement judged on develop is not shown under main');
    assert.equal(main?.target, 'main');
    assert.equal(sectionOf(view, 'FR-102')?.trust?.level, 'L1');

    const text = renderCoverage(view);
    const developAt = text.indexOf('## develop');
    const mainAt = text.indexOf('## main');
    const fr101At = text.indexOf('### FR-101');
    const fr102At = text.indexOf('### FR-102');
    assert.ok(developAt >= 0 && mainAt > developAt, 'each target has a section');
    assert.ok(fr101At > developAt && fr101At < mainAt, 'FR-101 sits under develop');
    assert.ok(fr102At > mainAt, 'FR-102 sits under main');
    assert.match(text, /## develop\n- trust: develop: L0, nova\/verify not required/);
  } finally {
    box.close();
  }
});

test('FR-502.1 a pull request retargeted after it landed keeps the target the landing moved', async () => {
  const box = reportBox();
  try {
    const task = loadTask(box.db, box.insertTask('COMPLETED', { key: 'APP-1', reqIds: ['FR-101'] }));
    const at = new Date('2026-12-05T01:00:00.000Z');
    recordLanding(box, {
      task,
      target: 'main',
      pull_target: 'develop',
      number: 31,
      at,
      runs: [
        {
          head: 'a'.repeat(40),
          merge_tree: '1'.repeat(40),
          outcome: 'verified',
          at,
          tests: [{ name: 'the reader > FR-101.1 reads a heading', outcome: 'passed', acs: ['FR-101.1'] }],
        },
      ],
      verified_tree: '1'.repeat(40),
    });

    const view = coverageOf(box);
    assert.equal(sectionOf(view, 'FR-101')?.target, 'main', 'the branch the landing moved, not the one it names now');
  } finally {
    box.close();
  }
});

test('FR-502.1 a hostile requirement title and proves line are shown as text, never as markup', async () => {
  const box = taskSandbox();
  try {
    box.approveConfig({
      checks: {
        unit: {
          run: 'true',
          timeout_seconds: 30,
          proves: '</li><script>alert(9)</script>',
          report: 'junit',
        },
      },
      profiles: {
        standard: { checks: ['unit'], allowed_paths: ['**'], owner_review: false },
        narrow: { checks: [], owner_review: false, allowed_paths: ['src/**'] },
        open: { checks: [], owner_review: false, allowed_paths: ['**'] },
      },
    });
    approveSpecText(box, REPORT_SPEC.replace('Read requirements from files', 'Read <script>alert(1)</script> files'));
    baseline(box, {});
    await landedVerified(box, {
      tests: [{ name: 'the reader > FR-101.1 reads a heading', outcome: 'passed' }],
    });

    const text = renderCoverage(coverageOf(box));
    assert.doesNotMatch(text, /<script/, 'no field of the view reaches the page as markup');
    assert.match(text, /### FR-101 Read &lt;script>alert\(1\)&lt;\/script> files/);
    assert.match(text, /&lt;\/li>&lt;script>alert\(9\)&lt;\/script>/);
  } finally {
    box.close();
  }
});
