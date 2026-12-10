import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderTaskReport, renderTaskReportHtml, taskReportOf, writeTaskReports } from '../../src/reports/task.ts';
import { approvedRequirements } from '../../src/specs/approved.ts';
import { loadTask } from '../../src/tasks/store.ts';
import {
  baseline,
  landedVerified,
  recordLanding,
  reportBox,
  reportDeps,
  approveChecks,
  approveSpecText,
  REPORT_SPEC,
} from './helpers.ts';
import { taskSandbox } from '../tasks/helpers.ts';

/** The indexes of the report's sections, in the order the contracts fix. */
function sectionOrder(markdown: string): string[] {
  return markdown
    .split('\n')
    .filter((line) => line.startsWith('## '))
    .map((line) => line.slice(3));
}

test('FR-501.1 the report of a completed task is built from its records, with every section in order', async () => {
  const box = reportBox();
  try {
    const landed = await landedVerified(box, {
      files: { 'src/work.ts': 'export const work = 1;\n' },
      tests: [
        { name: 'the spec reader > FR-101.1 reads a heading', outcome: 'passed' },
        { name: 'the check > FR-101.2 writes a report', outcome: 'passed' },
      ],
      summary: 'added the spec reader',
    });

    const report = await taskReportOf(reportDeps(box), landed.task.key);
    assert.ok(report !== null, 'the report was built');
    assert.equal(report.key, landed.task.key);
    assert.equal(report.objective, 'add a widget');
    assert.equal(report.state, 'COMPLETED');
    assert.equal(report.repo, 'acme/app');
    assert.equal(report.project, 'app');
    assert.equal(report.landing, 'verified');
    assert.equal(report.method, 'squash');
    assert.equal(report.direct_push, false);
    assert.equal(report.pr, 'https://github.com/acme/app/pull/42');
    assert.equal(report.trust.level, 'L0', 'nothing has read the target, so no level is claimed');
    assert.deepEqual([...report.files], ['src/work.ts']);
    assert.deepEqual(
      report.summaries.map((summary) => [summary.agent, summary.text]),
      [['claude', 'added the spec reader']],
    );
    assert.ok(report.anchor !== null, 'the report ends on the newest event');

    // The requirements the task cited, with the state of each criterion and the check's line.
    assert.deepEqual(
      report.requirements.map((requirement) => requirement.id),
      ['FR-101'],
    );
    const requirement = report.requirements[0];
    assert.ok(requirement !== undefined);
    assert.equal(requirement.domain, 'business-rule');
    assert.deepEqual(
      requirement.acs.map((ac) => [ac.id, ac.state]),
      [
        ['FR-101.1', 'covered'],
        ['FR-101.2', 'covered'],
        ['FR-101.3', 'manual'],
      ],
    );
    assert.deepEqual(
      requirement.acs[0]?.proves,
      ['the unit tests pass on the merge result'],
      'the one line the profile promises about the check is carried by the criterion',
    );

    // The gates the run wrote, and no waiver to show beside them.
    assert.deepEqual(
      report.gates.map((gate) => [gate.gate, gate.check, gate.result]),
      [['checks', 'unit', 'PASS']],
    );
    assert.deepEqual([...report.waivers], []);

    const markdown = renderTaskReport(report);
    assert.deepEqual(sectionOrder(markdown), [
      'Trust',
      'Pull request',
      'Requirements',
      'Gates',
      'Tests added, not independently reviewed',
      'Files changed',
      'Transitions',
      'Outside work',
      'Agent summary (not verified)',
      'Chain',
    ]);
    assert.match(markdown, /^# APP-1 add a widget$/m);
    assert.match(markdown, /- state: COMPLETED/);
    assert.match(markdown, /- landing: verified, squash/);
    assert.match(markdown, /- main: L0, the target has not been read/);
    assert.match(markdown, /- https:\/\/github\.com\/acme\/app\/pull\/42/);
    assert.match(markdown, /- checks unit: PASS/);
    assert.match(markdown, /- src\/work\.ts/);
    assert.match(markdown, /SUBMITTED -> VERIFYING/);
    assert.match(markdown, /VERIFIED -> COMPLETED by service/);
    assert.match(markdown, /- claude at .*: added the spec reader/);
    assert.match(markdown, /- #\d+:[0-9a-f]{12}/);

    const html = renderTaskReportHtml(report);
    assert.match(html, /^<!doctype html>/);
    assert.match(html, /<h1>APP-1 add a widget<\/h1>/);
    assert.match(html, /Agent summary \(not verified\)/);
    assert.match(html, /the unit tests pass on the merge result/);
  } finally {
    box.close();
  }
});

test('FR-501.1 a blocked task gets a report too, and one that has none yet says nothing', async () => {
  const box = reportBox();
  try {
    const key = box.insertTask('BLOCKED', { reqIds: ['FR-101'] });
    assert.deepEqual(await writeTaskReports(reportDeps(box)), [key]);
    const row = box.db.prepare('SELECT md_blob, html_blob FROM reports WHERE task_id = ?').get(loadTask(box.db, key).id) as
      | Record<string, unknown>
      | undefined;
    assert.ok(row !== undefined, 'the blocked task has a report');
  } finally {
    box.close();
  }
});

test('FR-501.1 a report is written once per completion, even from a second cycle or a restarted service', async () => {
  const box = reportBox();
  try {
    const landed = await landedVerified(box);
    const taskId = loadTask(box.db, landed.task.key).id;

    assert.deepEqual(await writeTaskReports(reportDeps(box)), [landed.task.key]);
    const first = box.db.prepare('SELECT id, md_blob, html_blob, created_at FROM reports WHERE task_id = ?').all(taskId) as Array<
      Record<string, unknown>
    >;
    assert.equal(first.length, 1, 'one report for the task');

    // A repeated poll and a service that started again both find nothing owed: the state has not
    // moved since the report was written, so the report stands.
    assert.deepEqual(await writeTaskReports(reportDeps(box)), []);
    assert.deepEqual(
      box.db.prepare('SELECT id, md_blob, html_blob, created_at FROM reports WHERE task_id = ?').all(taskId),
      first,
    );
  } finally {
    box.close();
  }
});

test('FR-501.1 nothing a record holds can break the Markdown or inject HTML into the report', async () => {
  const box = taskSandbox();
  try {
    approveChecks(box);
    // The title and the summary are the two fields a person writes by hand; both are hostile.
    approveSpecText(
      box,
      REPORT_SPEC.replace('Read requirements from files', 'Read <script>alert(1)</script> requirements'),
    );
    baseline(box, {});
    const landed = await landedVerified(box, {
      summary: 'added it</script><script>alert(2)</script>\n## Injected summary\n- injected item',
      files: { 'src/work.ts': 'export const work = 1;\n' },
    });

    // An outside change on the same requirement, whose commit subject is markup too.
    box.db
      .prepare(
        `INSERT INTO outside_work (id, repo_id, branch, from_sha, to_sha, commits_json, files_json, touched_json,
                                   kind, ack_decision_id, created_at)
         VALUES ('OUTSIDE000000000000000000', ?, 'main', ?, ?, ?, ?, ?, 'push', NULL, ?)`,
      )
      .run(
        box.repoId,
        'a'.repeat(40),
        'b'.repeat(40),
        JSON.stringify([{ sha: 'b'.repeat(40), author: 'Somebody', email: 'x@example.test', subject: '<img src=x onerror="alert(3)">' }]),
        JSON.stringify(['src/work.ts']),
        JSON.stringify(['FR-101']),
        new Date(box.now.getTime() + 60_000).toISOString(),
      );

    const report = await taskReportOf(reportDeps(box), landed.task.key);
    assert.ok(report !== null);
    const markdown = renderTaskReport(report);
    assert.doesNotMatch(markdown, /<script|<img/, 'no value reaches the page as markup');
    assert.doesNotMatch(markdown, /^## Injected summary$/m, 'a summary cannot open a heading of its own');
    assert.match(markdown, /&lt;script>alert\(1\)&lt;\/script>/, 'the title is shown as the text it is');

    const html = renderTaskReportHtml(report);
    assert.doesNotMatch(html, /<script|<img/);
    assert.match(html, /&lt;img src=x onerror=&quot;alert\(3\)&quot;&gt;/);
  } finally {
    box.close();
  }
});

test('FR-501.1 the requirements section names only the requirements the task cites', async () => {
  const box = reportBox();
  try {
    const landed = await landedVerified(box);
    const approved = approvedRequirements(box.db, box.repoId).map((requirement) => requirement.id);
    assert.deepEqual(approved, ['FR-101', 'FR-102'], 'the spec binds both requirements');

    const report = await taskReportOf(reportDeps(box), landed.task.key);
    assert.ok(report !== null);
    assert.deepEqual(
      report.requirements.map((requirement) => requirement.id),
      ['FR-101'],
    );
    assert.match(renderTaskReport(report), new RegExp(`^### FR-101 `, 'm'));
    assert.doesNotMatch(renderTaskReport(report), /^### FR-102 /m);
  } finally {
    box.close();
  }
});

test('FR-501.1 the waivers section states each waiver of the task with its rationale, risk, expiry and state', async () => {
  const box = reportBox();
  try {
    const landed = await landedVerified(box, { tests: [{ name: 'FR-101.1 reads a heading', outcome: 'passed' }] });
    const taskId = loadTask(box.db, landed.task.key).id;
    const decided = (id: string): void => {
      box.db
        .prepare('INSERT INTO decisions (id, kind, subject, route, shown_digest, note, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?)')
        .run(id, 'waiver.grant', taskId, 'terminal', 'd'.repeat(64), box.now.toISOString());
      box.db
        .prepare(
          `INSERT INTO waivers (id, gate, task_id, pr_id, rationale, risk, expires_at, decision_id, revoked_decision_id, created_at)
           VALUES (?, ?, ?, NULL, ?, ?, ?, ?, NULL, ?)`,
        )
        .run(
          `WV${id}`,
          'config-change',
          taskId,
          'the config edit was reviewed by hand',
          'a config nobody approved for a day',
          id === 'DECISION00000000000000001' ? '2026-12-19T00:00:00.000Z' : '2026-12-01T00:00:00.000Z',
          id,
          box.now.toISOString(),
        );
    };
    decided('DECISION00000000000000001');
    decided('DECISION00000000000000002');

    const report = await taskReportOf({ ...reportDeps(box), now: () => new Date('2026-12-05T00:00:00.000Z') }, landed.task.key);
    assert.ok(report !== null);
    assert.deepEqual(
      report.waivers.map((waiver) => [waiver.gate, waiver.state]),
      [
        ['config-change', 'live'],
        ['config-change', 'expired'],
      ],
    );
    const markdown = renderTaskReport(report);
    assert.match(
      markdown,
      /^- config-change \(live\): rationale "the config edit was reviewed by hand", risk "a config nobody approved for a day", expires 2026-12-19T00:00:00.000Z$/m,
    );
    assert.match(markdown, /^- config-change \(expired\)/m);
  } finally {
    box.close();
  }
});

test('FR-501.1 the requirements section names the landing that judged a cited requirement beside its state', async () => {
  const box = reportBox();
  try {
    const own = await landedVerified(box, { tests: [{ name: 'FR-101.1 reads a heading', outcome: 'passed' }] });
    // A later landing of another task cites the same requirement, on another branch, and its run
    // is the judgement the coverage of that requirement now stands on.
    const other = loadTask(box.db, box.insertTask('COMPLETED', { key: 'APP-2', reqIds: ['FR-101'] }));
    recordLanding(box, {
      task: other,
      target: 'develop',
      number: 77,
      at: new Date(Date.now() + 60_000),
      runs: [
        {
          head: 'a'.repeat(40),
          merge_tree: '1'.repeat(40),
          outcome: 'verified',
          at: new Date(Date.now() + 60_000),
          tests: [{ name: 'the reader > FR-101.1 reads a heading', outcome: 'failed', acs: ['FR-101.1'] }],
        },
      ],
      verified_tree: '1'.repeat(40),
    });

    const report = await taskReportOf(reportDeps(box), own.task.key);
    assert.ok(report !== null);
    const requirement = report.requirements[0];
    assert.ok(requirement !== undefined);
    assert.equal(requirement.state, 'failed');
    assert.deepEqual(
      requirement.judged === null ? null : [requirement.judged.task, requirement.judged.target],
      ['APP-2', 'develop'],
      'the report says which landing judged the requirement',
    );
    const markdown = renderTaskReport(report);
    assert.match(markdown, /^### FR-101 .+ — failed, judged by APP-2 landing c+\S{0,12} on develop at .+$/m);
    assert.match(renderTaskReportHtml(report), /judged by APP-2 landing/);
  } finally {
    box.close();
  }
});
