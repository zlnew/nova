/**
 * A store the views can be rendered from, written straight into the tables.
 *
 * The pages read the same records the service keeps, so a fixture only has to write rows: no
 * git, no GitHub and no service. Content the owner does not control — a workspace name, a
 * branch, a commit subject, a report — can be written as hostile text, which is what proves
 * the pages escape it.
 */
import type { DatabaseSync } from 'node:sqlite';
import { stringify } from 'yaml';
import { createBlobStore, type BlobStore } from '../../src/store/blobs.ts';

/** When every seeded row was written. */
export const SEEDED_AT = '2026-12-05T09:00:00.000Z';

/** Marker that opens every hostile string, so a test can look for its escaped form. */
export const HOSTILE = '<script>alert("x")</script>';

export interface SeedSizes {
  /** Tasks to write; each one carries a pull request, a run, its evidence and a report. */
  readonly tasks: number;
  /** Outside changes recorded for the repo. */
  readonly outside: number;
  /** Entries in the merge queue of the target. */
  readonly queued: number;
  /** Characters of each task's objective. */
  readonly objective: number;
  /** Characters in the newest report of the first task. */
  readonly report: number;
}

/** Enough to render every section once. */
export const SMALL: SeedSizes = { tasks: 3, outside: 2, queued: 2, objective: 160, report: 600 };

/** Enough that an unbounded list would pass 100 KB on its own. */
export const LARGE: SeedSizes = { tasks: 1200, outside: 300, queued: 150, objective: 400, report: 200_000 };

export interface Seeded {
  readonly workspace: string;
  readonly project: string;
  readonly repoId: string;
  readonly taskKey: string;
  /** The newest report of the first task, as a row id. */
  readonly reportId: string;
  readonly prId: string;
}

type Value = string | number | null;

function insert(db: DatabaseSync, table: string, values: Record<string, Value>): void {
  const names = Object.keys(values);
  db.prepare(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(
    ...names.map((name) => values[name] as Value),
  );
}

function padded(text: string, size: number): string {
  return size <= text.length ? text.slice(0, size) : `${text}${'x'.repeat(size - text.length)}`;
}

/** The bytes one report says, filed once so a large store costs one file. */
function reportBytes(text: string): { md: string; html: string } {
  return { md: text, html: `<p>${text}</p>` };
}

/**
 * Writes one repo of one project with its work, and answers the ids a test asks the pages for.
 *
 * Every size is a number of rows, so the same fixture renders a page with three tasks or one
 * with twelve hundred: what changes is how much the page has to leave out.
 */
export function seedStore(db: DatabaseSync, home: string, sizes: SeedSizes = SMALL): Seeded {
  const blobs: BlobStore = createBlobStore(`${home}/blobs`);
  const at = SEEDED_AT;

  insert(db, 'decisions', {
    id: 'DEC0000000000000000000001',
    kind: 'config.approve',
    subject: 'repo-1',
    route: 'terminal',
    shown_digest: 'a'.repeat(64),
    created_at: at,
  });

  const workspace = `personal ${HOSTILE}`;
  const projectSlug = 'personal';
  insert(db, 'workspaces', { id: 'WS0000000000000000000001', name: workspace, path: `/work/${HOSTILE}`, created_at: at });
  insert(db, 'projects', {
    id: 'PJ0000000000000000000001',
    workspace_id: 'WS0000000000000000000001',
    slug: projectSlug,
    prefix: 'APP',
    title: `A project ${HOSTILE}`,
    next_seq: 1,
    created_at: at,
  });

  const repoId = 'RP0000000000000000000001';
  insert(db, 'repos', {
    id: repoId,
    project_id: 'PJ0000000000000000000001',
    local_path: `/work/${projectSlug}/app`,
    gh_owner: 'owner',
    gh_name: 'app',
    remote_url: 'git@github.com:owner/app.git',
    account: 'owner',
    git_identity: `Nova ${HOSTILE} <nova@example.test>`,
    rights_json: '{"admin":true}',
    access: 'git_failed',
    access_cause: `ssh said no ${HOSTILE}`,
    status: 'inactive',
    created_at: at,
  });

  // The approved config and spec a repo binds, filed as bytes so the pages can read them back.
  const configText = stringify({
    version: 1,
    specs: ['specs/*.md'],
    default_profile: 'standard',
    lease_hours: 4,
    checks: {},
    profiles: { standard: { checks: [], owner_review: false, allowed_paths: ['src/**'] } },
    rules: [{ source: ['feature/*'], target: ['main'], merger: 'owner', profile: 'standard', method: 'squash' }],
  });
  const configDigest = blobs.put(Buffer.from(configText, 'utf8'));
  insert(db, 'config_versions', {
    id: 'CF0000000000000000000001',
    repo_id: repoId,
    digest: configDigest,
    blob: configDigest,
    source: 'working copy',
    account: 'owner',
    git_identity: `Nova ${HOSTILE}`,
    status: 'approved',
    decision_id: 'DEC0000000000000000000001',
    created_at: at,
  });
  insert(db, 'config_versions', {
    id: 'CF0000000000000000000002',
    repo_id: repoId,
    digest: 'b'.repeat(64),
    blob: configDigest,
    source: 'merge result',
    account: 'owner',
    git_identity: `Nova ${HOSTILE}`,
    status: 'superseded',
    decision_id: 'DEC0000000000000000000001',
    created_at: at,
  });

  const specText = ['---', 'id: app-v1', 'phase: 1', '---', '', '### FR-101 a requirement · business-rule', '- FR-101.1 WHEN x SHALL y. Verify: auto', ''].join('\n');
  const specDigest = blobs.put(Buffer.from(specText, 'utf8'));
  insert(db, 'spec_versions', {
    id: 'SP0000000000000000000001',
    repo_id: repoId,
    path: `specs/requirements ${HOSTILE}.md`,
    digest: specDigest,
    blob: specDigest,
    status: 'approved',
    decision_id: 'DEC0000000000000000000001',
    created_at: at,
  });

  insert(db, 'targets', {
    repo_id: repoId,
    branch: 'main',
    paused: 1,
    trust: 'L0',
    reason: `unreadable (${HOSTILE})`,
    checked_at: at,
    created_at: at,
  });

  insert(db, 'pushes', {
    id: 'PU0000000000000000000001',
    repo_id: repoId,
    branch: `feature/${HOSTILE}`,
    sha: 'c'.repeat(40),
    created_branch: 0,
    state: 'failed',
    created_at: at,
  });

  const sharedReport = reportBytes('The same report for every task.');
  const sharedReportDigest = {
    md: blobs.put(Buffer.from(sharedReport.md, 'utf8')),
    html: blobs.put(Buffer.from(sharedReport.html, 'utf8')),
  };

  let firstTaskKey = 'APP-1';
  let firstReportId = '';
  let firstPrId = '';
  for (let index = 1; index <= sizes.tasks; index += 1) {
    const key = `APP-${String(index)}`;
    const taskId = `TSK${String(index).padStart(22, '0')}`;
    const prId = `PR0000${String(index).padStart(17, '0')}`;
    if (index === 1) {
      firstTaskKey = key;
      firstPrId = prId;
    }

    insert(db, 'tasks', {
      id: taskId,
      key,
      project_id: 'PJ0000000000000000000001',
      repo_id: repoId,
      objective: `Task ${String(index)} ${padded(HOSTILE, sizes.objective)}`,
      maintenance_reason: null,
      req_ids_json: '["FR-101.1"]',
      source: `feature/${HOSTILE}`,
      source_base: 'd'.repeat(40),
      target: 'main',
      allowed_paths_json: '["src/**"]',
      state: index % 3 === 0 ? 'READY' : 'REVIEW',
      prior_state: null,
      failures: 0,
      approved_decision_id: null,
      lease_id: null,
      lease_holder: null,
      lease_expires_at: null,
      pr_id: null,
      landing: null,
      created_at: at,
    });

    insert(db, 'managed_prs', {
      id: prId,
      repo_id: repoId,
      number: index,
      source: `feature/${HOSTILE}`,
      target: 'main',
      task_id: taskId,
      rule_index: 0,
      merger: 'owner',
      profile: 'standard',
      method: 'squash',
      state: 'open',
      head_sha: 'e'.repeat(40),
      created_at: at,
    });
    db.prepare('UPDATE tasks SET pr_id = ? WHERE id = ?').run(prId, taskId);

    const runId = `RUN0000${String(index).padStart(17, '0')}`;
    insert(db, 'runs', {
      id: runId,
      pr_id: prId,
      head: 'e'.repeat(40),
      target_tip: 'f'.repeat(40),
      config_digest: configDigest,
      state: 'done',
      outcome: 'changes_requested',
      created_at: at,
    });
    insert(db, 'evidence', {
      id: `EV00000${String(index).padStart(17, '0')}`,
      run_id: runId,
      gate: 'checks',
      check_name: 'unit',
      command: 'npm test',
      exit_code: 1,
      result: 'FAIL',
      findings_json: `[{"file":"src/a.ts","line":1,"kind":"lint","text":"${HOSTILE}"}]`,
      started_at: at,
      ended_at: at,
      created_at: at,
    });

    db.prepare(
      'INSERT INTO events (at, actor, route, type, subject, data_json, prev_hash, hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      at,
      `owner ${HOSTILE}`,
      'cli',
      'task.transition',
      key,
      JSON.stringify({ from: 'PROPOSED', to: 'READY', by: 'service', reason: HOSTILE }),
      '0'.repeat(64),
      '1'.repeat(64),
      at,
    );

    const reportText = index === 1 ? padded(`Report of ${key} ${HOSTILE} `, sizes.report) : sharedReport.md;
    const digest =
      index === 1
        ? {
            md: blobs.put(Buffer.from(reportText, 'utf8')),
            html: blobs.put(Buffer.from(`<p>${reportText}</p>`, 'utf8')),
          }
        : sharedReportDigest;
    const reportId = `RE00000${String(index).padStart(17, '0')}`;
    if (index === 1) firstReportId = reportId;
    insert(db, 'reports', {
      id: reportId,
      task_id: taskId,
      pr_id: prId,
      md_blob: digest.md,
      html_blob: digest.html,
      created_at: at,
    });

    if (index <= sizes.queued) {
      insert(db, 'merge_queue', {
        id: `MQ00000${String(index).padStart(17, '0')}`,
        repo_id: repoId,
        target: 'main',
        pr_id: prId,
        state: index === 1 ? 'failed' : 'waiting',
        attempt: 'none',
        reason: index === 1 ? `GitHub refused ${HOSTILE}` : null,
        created_at: at,
      });
    }
  }

  // A second row for the first task's report: an older one, which the pages must not list twice.
  insert(db, 'reports', {
    id: 'RE000000000000000000ZZZ1',
    task_id: 'TSK0000000000000000000001',
    pr_id: firstPrId,
    md_blob: sharedReportDigest.md,
    html_blob: sharedReportDigest.html,
    created_at: '2026-12-01T09:00:00.000Z',
  });

  for (let index = 1; index <= sizes.outside; index += 1) {
    insert(db, 'outside_work', {
      id: `OW00000${String(index).padStart(17, '0')}`,
      repo_id: repoId,
      branch: index === 1 ? 'javascript:alert(1)' : `main-${String(index)}`,
      from_sha: 'a'.repeat(40),
      to_sha: 'b'.repeat(40),
      commits_json: JSON.stringify([{ sha: 'b'.repeat(40), author: HOSTILE, email: 'e@example.test', subject: `Subject ${HOSTILE}` }]),
      files_json: JSON.stringify([`src/${HOSTILE}.ts`]),
      touched_json: JSON.stringify(['FR-101.1']),
      kind: 'push',
      ack_decision_id: null,
      created_at: at,
    });
  }

  return { workspace, project: projectSlug, repoId, taskKey: firstTaskKey, reportId: firstReportId, prId: firstPrId };
}
