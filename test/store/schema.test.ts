import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../../src/store/db.ts';
import { AT, sandbox, type Sandbox } from './helpers.ts';

/** Tables, their columns, and the composite keys of the schema. */
const EXPECTED_TABLES: Record<string, readonly string[]> = {
  schema_migrations: ['version', 'name', 'applied_at', 'created_at'],
  workspaces: ['id', 'name', 'path', 'created_at'],
  projects: ['id', 'workspace_id', 'slug', 'prefix', 'title', 'next_seq', 'created_at'],
  repos: [
    'id',
    'project_id',
    'local_path',
    'gh_owner',
    'gh_name',
    'remote_url',
    'account',
    'git_identity',
    'rights_json',
    'access',
    'access_cause',
    'status',
    'created_at',
  ],
  config_versions: [
    'id',
    'repo_id',
    'digest',
    'blob',
    'source',
    'account',
    'git_identity',
    'status',
    'decision_id',
    'created_at',
  ],
  spec_versions: ['id', 'repo_id', 'path', 'digest', 'blob', 'status', 'decision_id', 'created_at'],
  requirements: ['spec_version_id', 'req_id', 'title', 'domain', 'phase', 'text', 'created_at'],
  acs: ['spec_version_id', 'ac_id', 'req_id', 'text', 'verify_json', 'created_at'],
  tasks: [
    'id',
    'key',
    'project_id',
    'repo_id',
    'objective',
    'maintenance_reason',
    'req_ids_json',
    'source',
    'source_base',
    'target',
    'allowed_paths_json',
    'state',
    'prior_state',
    'failures',
    'approved_decision_id',
    'lease_id',
    'lease_holder',
    'lease_expires_at',
    'pr_id',
    'landing',
    'created_at',
  ],
  task_deps: ['task_id', 'depends_on', 'created_at'],
  notes: ['id', 'task_id', 'author', 'text', 'created_at'],
  packages: ['id', 'task_id', 'core_hash', 'blob', 'created_at'],
  submissions: ['id', 'task_id', 'commit_sha', 'summary', 'agent', 'created_at'],
  managed_prs: [
    'id',
    'repo_id',
    'number',
    'source',
    'target',
    'task_id',
    'rule_index',
    'merger',
    'profile',
    'method',
    'state',
    'head_sha',
    'content_head',
    'review_head',
    'adopted',
    'decision_id',
    'pr_etag',
    'status_etag',
    'created_at',
  ],
  runs: [
    'id',
    'pr_id',
    'head',
    'published',
    'target_tip',
    'merge_result',
    'merge_tree',
    'spec_digests_json',
    'config_digest',
    'state',
    'outcome',
    'created_at',
  ],
  evidence: [
    'id',
    'run_id',
    'gate',
    'check_name',
    'command',
    'exit_code',
    'result',
    'findings_json',
    'tests_blob',
    'artifacts_json',
    'started_at',
    'ended_at',
    'created_at',
  ],
  waivers: [
    'id',
    'gate',
    'task_id',
    'pr_id',
    'rationale',
    'risk',
    'expires_at',
    'decision_id',
    'revoked_decision_id',
    'created_at',
  ],
  decisions: ['id', 'kind', 'subject', 'route', 'shown_digest', 'note', 'created_at'],
  challenges: ['id', 'kind', 'subject', 'shown_blob', 'digest', 'expires_at', 'used_at', 'created_at'],
  restores: ['id', 'last_seq', 'last_hash', 'decision_id', 'created_at'],
  notices: ['key', 'sent_at', 'created_at'],
  targets: ['repo_id', 'branch', 'paused', 'trust', 'reason', 'checked_at', 'created_at'],
  branch_tips: ['repo_id', 'branch', 'sha', 'seen_at', 'created_at'],
  pushes: ['id', 'repo_id', 'branch', 'sha', 'created_branch', 'state', 'created_at'],
  merge_queue: ['id', 'repo_id', 'target', 'pr_id', 'state', 'attempt', 'result_sha', 'reason', 'created_at'],
  landings: ['pr_id', 'merge_commit_sha', 'landed_tree', 'verified_tree', 'verdict', 'created_at'],
  outside_work: [
    'id',
    'repo_id',
    'branch',
    'from_sha',
    'to_sha',
    'commits_json',
    'files_json',
    'touched_json',
    'kind',
    'ack_decision_id',
    'created_at',
  ],
  statuses: [
    'id',
    'repo_id',
    'sha',
    'github_id',
    'state',
    'description',
    'chain_seq',
    'chain_hash',
    'outcome',
    'created_at',
  ],
  reports: ['id', 'task_id', 'pr_id', 'md_blob', 'html_blob', 'created_at'],
  events: ['seq', 'at', 'actor', 'route', 'type', 'subject', 'data_json', 'prev_hash', 'hash', 'created_at'],
  owner_secret: ['id', 'salt', 'hash', 'n', 'r', 'p', 'failed_attempts_json', 'created_at'],
};

/** Foreign keys: column, referenced table, referenced column. */
const EXPECTED_FOREIGN_KEYS: Record<string, ReadonlyArray<readonly [string, string, string]>> = {
  projects: [['workspace_id', 'workspaces', 'id']],
  repos: [['project_id', 'projects', 'id']],
  config_versions: [
    ['repo_id', 'repos', 'id'],
    ['decision_id', 'decisions', 'id'],
  ],
  spec_versions: [
    ['repo_id', 'repos', 'id'],
    ['decision_id', 'decisions', 'id'],
  ],
  requirements: [['spec_version_id', 'spec_versions', 'id']],
  acs: [['spec_version_id', 'spec_versions', 'id']],
  tasks: [
    ['project_id', 'projects', 'id'],
    ['repo_id', 'repos', 'id'],
    ['pr_id', 'managed_prs', 'id'],
    ['approved_decision_id', 'decisions', 'id'],
  ],
  task_deps: [
    ['task_id', 'tasks', 'id'],
    ['depends_on', 'tasks', 'id'],
  ],
  notes: [['task_id', 'tasks', 'id']],
  packages: [['task_id', 'tasks', 'id']],
  submissions: [['task_id', 'tasks', 'id']],
  managed_prs: [
    ['repo_id', 'repos', 'id'],
    ['task_id', 'tasks', 'id'],
    ['decision_id', 'decisions', 'id'],
  ],
  runs: [['pr_id', 'managed_prs', 'id']],
  evidence: [['run_id', 'runs', 'id']],
  waivers: [
    ['task_id', 'tasks', 'id'],
    ['pr_id', 'managed_prs', 'id'],
    ['decision_id', 'decisions', 'id'],
    ['revoked_decision_id', 'decisions', 'id'],
  ],
  targets: [['repo_id', 'repos', 'id']],
  branch_tips: [['repo_id', 'repos', 'id']],
  pushes: [['repo_id', 'repos', 'id']],
  merge_queue: [
    ['repo_id', 'repos', 'id'],
    ['pr_id', 'managed_prs', 'id'],
  ],
  landings: [['pr_id', 'managed_prs', 'id']],
  restores: [['decision_id', 'decisions', 'id']],
  reports: [
    ['task_id', 'tasks', 'id'],
    ['pr_id', 'managed_prs', 'id'],
  ],
  outside_work: [
    ['repo_id', 'repos', 'id'],
    ['ack_decision_id', 'decisions', 'id'],
  ],
  statuses: [['repo_id', 'repos', 'id']],
};

interface Seed {
  workspaceId: string;
  projectId: string;
  repoId: string;
  prId: string;
  runId: string;
  taskId: string;
  specVersionId: string;
}

function tableNames(db: DatabaseSync): string[] {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((row) => String((row as Record<string, unknown>).name));
}

function columnNames(db: DatabaseSync, table: string): string[] {
  return db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .map((row) => String((row as Record<string, unknown>).name))
    .sort();
}

function foreignKeys(db: DatabaseSync, table: string): Array<[string, string, string]> {
  return db
    .prepare(`PRAGMA foreign_key_list(${table})`)
    .all()
    .map((row) => {
      const record = row as Record<string, unknown>;
      return [String(record.from), String(record.table), String(record.to)] as [string, string, string];
    })
    .sort((left, right) => left[0].localeCompare(right[0]));
}

function seed(db: DatabaseSync): Seed {
  const seed: Seed = {
    workspaceId: '01JSEEDWORKSPACE000000001',
    projectId: '01JSEEDPROJECT00000000001',
    repoId: '01JSEEDREPO00000000000001',
    prId: '01JSEEDPR0000000000000001',
    runId: '01JSEEDRUN000000000000001',
    taskId: '01JSEEDTASK00000000000001',
    specVersionId: '01JSEEDSPEC00000000000001',
  };
  db.prepare(
    'INSERT INTO decisions (id, kind, subject, route, shown_digest, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run('01JSEEDDECISION0000000001', 'spec.approve', 'docs/specs/requirements.md', 'terminal', 'shown', AT);
  db.prepare('INSERT INTO workspaces (id, name, path, created_at) VALUES (?, ?, ?, ?)').run(
    seed.workspaceId,
    'seed-ws',
    '/tmp/seed-ws',
    AT,
  );
  db.prepare('INSERT INTO projects (id, workspace_id, slug, prefix, created_at) VALUES (?, ?, ?, ?, ?)').run(
    seed.projectId,
    seed.workspaceId,
    'seed-project',
    'SD',
    AT,
  );
  db.prepare(
    `INSERT INTO repos (id, project_id, local_path, gh_owner, gh_name, remote_url, account, git_identity, access, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    seed.repoId,
    seed.projectId,
    '/tmp/seed-repo',
    'owner',
    'name',
    'git@github.com:owner/name.git',
    'owner',
    'Owner <owner@example.com>',
    'ok',
    AT,
  );
  db.prepare(
    `INSERT INTO managed_prs (id, repo_id, number, source, target, rule_index, merger, profile, method, state, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(seed.prId, seed.repoId, 7, 'feature/x', 'develop', 0, 'nova', 'standard', 'squash', 'queued', AT);
  db.prepare(
    `INSERT INTO runs (id, pr_id, head, target_tip, config_digest, state, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(seed.runId, seed.prId, 'head-sha', 'target-sha', 'config-sha', 'queued', AT);
  db.prepare(
    `INSERT INTO tasks (id, key, project_id, repo_id, objective, source, target, state, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(seed.taskId, 'SD-1', seed.projectId, seed.repoId, 'objective', 'feature/x', 'develop', 'READY', AT);
  db.prepare(
    `INSERT INTO spec_versions (id, repo_id, path, digest, blob, status, decision_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(seed.specVersionId, seed.repoId, 'docs/specs/requirements.md', 'digest', 'blob', 'approved', '01JSEEDDECISION0000000001', AT);
  return seed;
}

describe('store/schema', () => {
  let box: Sandbox;
  let db: DatabaseSync;
  let ids: Seed;

  before(() => {
    box = sandbox();
    db = openDatabase(box.path('nova.db'));
    ids = seed(db);
  });

  after(() => {
    try {
      db.close();
    } finally {
      box.dispose();
    }
  });

  it('creates exactly the documented tables', () => {
    assert.deepEqual(tableNames(db), Object.keys(EXPECTED_TABLES).sort());
  });

  it('gives every table the documented columns', () => {
    for (const [table, columns] of Object.entries(EXPECTED_TABLES)) {
      assert.deepEqual(columnNames(db, table), [...columns].sort(), table);
    }
  });

  it('gives every table a created_at column', () => {
    for (const table of Object.keys(EXPECTED_TABLES)) {
      assert.ok(EXPECTED_TABLES[table]?.includes('created_at'), `${table} declares created_at`);
      assert.ok(columnNames(db, table).includes('created_at'), `${table} has created_at`);
    }
  });

  it('declares the documented foreign keys and nothing else', () => {
    for (const table of Object.keys(EXPECTED_TABLES)) {
      const expected = [...(EXPECTED_FOREIGN_KEYS[table] ?? [])].sort((left, right) =>
        left[0].localeCompare(right[0]),
      );
      assert.deepEqual(foreignKeys(db, table), expected, table);
    }
  });

  it('refuses UPDATE and DELETE on evidence and events through triggers', () => {
    const triggers = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name")
      .all()
      .map((row) => String((row as Record<string, unknown>).name));
    assert.deepEqual(triggers, [
      'events_no_delete',
      'events_no_update',
      'evidence_no_delete',
      'evidence_no_update',
      'runs_judged_frozen',
      'runs_no_delete_after_evidence',
    ]);

    db.prepare(
      `INSERT INTO evidence (id, run_id, gate, result, started_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run('01JEVIDENCE00000000000001', ids.runId, 'checks', 'PASS', AT, AT);
    db.prepare(
      `INSERT INTO events (seq, at, actor, route, type, subject, data_json, prev_hash, hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(1, AT, 'service', 'service', 'service.started', '', '{}', '0'.repeat(64), 'a'.repeat(64), AT);

    assert.throws(
      () => db.prepare('UPDATE evidence SET result = ? WHERE id = ?').run('FAIL', '01JEVIDENCE00000000000001'),
      /append-only/i,
    );
    assert.throws(
      () => db.prepare('DELETE FROM evidence WHERE id = ?').run('01JEVIDENCE00000000000001'),
      /append-only/i,
    );
    assert.throws(() => db.prepare('UPDATE events SET subject = ? WHERE seq = ?').run('changed', 1), /append-only/i);
    assert.throws(() => db.prepare('DELETE FROM events WHERE seq = ?').run(1), /append-only/i);

    const kept = db.prepare('SELECT COUNT(*) AS count FROM evidence').get() as Record<string, unknown>;
    assert.equal(Number(kept.count), 1);
  });

  it('refuses INSERT OR REPLACE over an existing evidence or event row', () => {
    const evidence = db.prepare(
      `INSERT OR REPLACE INTO evidence (id, run_id, gate, result, started_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const event = db.prepare(
      `INSERT OR REPLACE INTO events (seq, at, actor, route, type, subject, data_json, prev_hash, hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const rowEvidence = (result: string) => evidence.run('01JEVIDENCE00000000000002', ids.runId, 'checks', result, AT, AT);
    const rowEvent = (hash: string) =>
      event.run(2, AT, 'service', 'service', 'service.started', '', '{}', '0'.repeat(64), hash, AT);
    rowEvidence('PASS');
    rowEvent('b'.repeat(64));

    assert.throws(() => rowEvidence('FAIL'), /append-only/i);
    assert.throws(() => rowEvent('c'.repeat(64)), /append-only/i);
  });

  it('enforces the documented CHECK constraints', () => {
    const rejected: Array<[string, () => unknown]> = [
      [
        'repos.access',
        () =>
          db
            .prepare(
              `INSERT INTO repos (id, project_id, local_path, gh_owner, gh_name, remote_url, account, git_identity, access, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run('01JBADREPO0000000000000001', ids.projectId, '/tmp/bad', 'o', 'n', 'u', 'a', 'i', 'weird', AT),
      ],
      [
        'repos.status',
        () =>
          db
            .prepare(
              `INSERT INTO repos (id, project_id, local_path, gh_owner, gh_name, remote_url, account, git_identity, access, status, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run('01JBADREPO0000000000000002', ids.projectId, '/tmp/bad2', 'o', 'n', 'u', 'a', 'i', 'ok', 'gone', AT),
      ],
      [
        'tasks.state',
        () =>
          db
            .prepare(
              `INSERT INTO tasks (id, key, project_id, repo_id, objective, source, target, state, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run('01JBADTASK0000000000000001', 'SD-9', ids.projectId, ids.repoId, 'o', 's', 't', 'STALE', AT),
      ],
      [
        'runs.state',
        () =>
          db
            .prepare(
              `INSERT INTO runs (id, pr_id, head, target_tip, config_digest, state, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)`,
            )
            .run('01JBADRUN00000000000000001', ids.prId, 'h', 't', 'c', 'stale', AT),
      ],
      [
        'evidence.result',
        () =>
          db
            .prepare(
              `INSERT INTO evidence (id, run_id, gate, result, started_at, created_at)
               VALUES (?, ?, ?, ?, ?, ?)`,
            )
            .run('01JBADEVIDENCE00000000001', ids.runId, 'checks', 'MAYBE', AT, AT),
      ],
      [
        'decisions.route',
        () =>
          db
            .prepare(
              'INSERT INTO decisions (id, kind, subject, route, shown_digest, created_at) VALUES (?, ?, ?, ?, ?, ?)',
            )
            .run('01JBADDECISION00000000001', 'spec.approve', 's', 'email', 'd', AT),
      ],
      [
        'targets.trust',
        () =>
          db
            .prepare('INSERT INTO targets (repo_id, branch, trust, checked_at, created_at) VALUES (?, ?, ?, ?, ?)')
            .run(ids.repoId, 'develop', 'L2', AT, AT),
      ],
      [
        'pushes.state',
        () =>
          db
            .prepare('INSERT INTO pushes (id, repo_id, branch, sha, state, created_at) VALUES (?, ?, ?, ?, ?, ?)')
            .run('01JBADPUSH000000000000001', ids.repoId, 'b', 's', 'maybe', AT),
      ],
      [
        'merge_queue.attempt',
        () =>
          db
            .prepare(
              `INSERT INTO merge_queue (id, repo_id, target, pr_id, state, attempt, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)`,
            )
            .run('01JBADQUEUE00000000000001', ids.repoId, 'develop', ids.prId, 'waiting', 'retrying', AT),
      ],
      [
        'outside_work.kind',
        () =>
          db
            .prepare(
              `INSERT INTO outside_work (id, repo_id, branch, from_sha, to_sha, commits_json, files_json, touched_json, kind, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run('01JBADOUTSIDE00000000001', ids.repoId, 'b', 'f', 't', '[]', '[]', '[]', 'sneaky', AT),
      ],
      [
        'statuses.outcome',
        () =>
          db
            .prepare(
              `INSERT INTO statuses (id, repo_id, sha, state, description, outcome, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)`,
            )
            .run('01JBADSTATUS00000000001', ids.repoId, 's', 'pending', 'd', 'maybe', AT),
      ],
      [
        'owner_secret.id',
        () =>
          db
            .prepare('INSERT INTO owner_secret (id, salt, hash, n, r, p, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
            .run(2, 'salt', 'hash', 32768, 8, 1, AT),
      ],
    ];

    for (const [label, insert] of rejected) {
      assert.throws(insert, /CHECK|constraint/i, label);
    }

    db.prepare('INSERT INTO owner_secret (id, salt, hash, n, r, p, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      1,
      'salt',
      'hash',
      32768,
      8,
      1,
      AT,
    );
  });

  it('enforces the unique identifiers of the schema', () => {
    assert.throws(
      () => db.prepare('INSERT INTO workspaces (id, name, path, created_at) VALUES (?, ?, ?, ?)').run('01JDUP1', 'seed-ws', '/tmp/other', AT),
      /UNIQUE/i,
    );
    assert.throws(
      () =>
        db
          .prepare('INSERT INTO projects (id, workspace_id, slug, prefix, created_at) VALUES (?, ?, ?, ?, ?)')
          .run('01JDUP2', ids.workspaceId, 'seed-project', 'XX', AT),
      /UNIQUE/i,
    );
    assert.throws(
      () =>
        db
          .prepare('INSERT INTO projects (id, workspace_id, slug, prefix, created_at) VALUES (?, ?, ?, ?, ?)')
          .run('01JDUP3', ids.workspaceId, 'other-project', 'SD', AT),
      /UNIQUE/i,
    );
    assert.throws(
      () =>
        db
          .prepare(
            `INSERT INTO tasks (id, key, project_id, repo_id, objective, source, target, state, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run('01JDUP4', 'SD-1', ids.projectId, ids.repoId, 'o', 's', 't', 'READY', AT),
      /UNIQUE/i,
    );
    assert.throws(
      () =>
        db
          .prepare(
            `INSERT INTO repos (id, project_id, local_path, gh_owner, gh_name, remote_url, account, git_identity, access, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run('01JDUP5', ids.projectId, '/tmp/seed-repo', 'o', 'n', 'u', 'a', 'i', 'ok', AT),
      /UNIQUE/i,
    );
  });

  it('enforces the composite primary keys', () => {
    db.prepare('INSERT INTO task_deps (task_id, depends_on, created_at) VALUES (?, ?, ?)').run(ids.taskId, ids.taskId, AT);
    assert.throws(
      () => db.prepare('INSERT INTO task_deps (task_id, depends_on, created_at) VALUES (?, ?, ?)').run(ids.taskId, ids.taskId, AT),
      /UNIQUE|PRIMARY/i,
    );

    db.prepare('INSERT INTO branch_tips (repo_id, branch, sha, seen_at, created_at) VALUES (?, ?, ?, ?, ?)').run(
      ids.repoId,
      'develop',
      'sha',
      AT,
      AT,
    );
    assert.throws(
      () =>
        db
          .prepare('INSERT INTO branch_tips (repo_id, branch, sha, seen_at, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(ids.repoId, 'develop', 'sha2', AT, AT),
      /UNIQUE|PRIMARY/i,
    );

    assert.throws(
      () =>
        db
          .prepare('INSERT INTO targets (repo_id, branch, trust, checked_at, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(ids.repoId, 'develop', 'L1', AT, AT) &&
        db
          .prepare('INSERT INTO targets (repo_id, branch, trust, checked_at, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(ids.repoId, 'develop', 'L1', AT, AT),
      /UNIQUE|PRIMARY/i,
    );

    db.prepare(
      'INSERT INTO landings (pr_id, merge_commit_sha, landed_tree, verdict, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run(ids.prId, 'merge-sha', 'tree', 'verified', AT);
    assert.throws(
      () =>
        db
          .prepare('INSERT INTO landings (pr_id, merge_commit_sha, landed_tree, verdict, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(ids.prId, 'other-sha', 'tree', 'verified', AT),
      /UNIQUE|PRIMARY/i,
    );

    db.prepare('INSERT INTO notices (key, sent_at, created_at) VALUES (?, ?, ?)').run('decision:1', AT, AT);
    assert.throws(
      () => db.prepare('INSERT INTO notices (key, sent_at, created_at) VALUES (?, ?, ?)').run('decision:1', AT, AT),
      /UNIQUE|PRIMARY/i,
    );
  });

  it('enforces foreign keys on insert', () => {
    assert.throws(
      () =>
        db
          .prepare(
            `INSERT INTO tasks (id, key, project_id, repo_id, objective, source, target, state, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run('01JORPHANTASK000000000001', 'SD-42', '01JMISSING', ids.repoId, 'o', 's', 't', 'READY', AT),
      /FOREIGN KEY/i,
    );
    assert.throws(
      () => db.prepare('INSERT INTO notes (id, task_id, author, text, created_at) VALUES (?, ?, ?, ?, ?)').run('01JORPHANNOTE000000000001', '01JMISSING', 'agent:a', 'x', AT),
      /FOREIGN KEY/i,
    );
    assert.throws(
      () =>
        db
          .prepare(
            `INSERT INTO evidence (id, run_id, gate, result, started_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run('01JORPHANEVIDENCE000000001', '01JMISSING', 'checks', 'PASS', AT, AT),
      /FOREIGN KEY/i,
    );
  });

  it('keeps the composite keys of requirements and acs', () => {
    db.prepare(
      `INSERT INTO requirements (spec_version_id, req_id, title, domain, phase, text, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(ids.specVersionId, 'FR-101', 'Specs', 'product', 1, 'text', AT);
    db.prepare(
      `INSERT INTO acs (spec_version_id, ac_id, req_id, text, verify_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(ids.specVersionId, 'FR-101.1', 'FR-101', 'ac', '{"kind":"auto"}', AT);

    assert.throws(
      () =>
        db
          .prepare(
            `INSERT INTO requirements (spec_version_id, req_id, title, domain, phase, text, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(ids.specVersionId, 'FR-101', 'Specs', 'product', 1, 'text', AT),
      /UNIQUE|PRIMARY/i,
    );
    assert.throws(
      () =>
        db
          .prepare(
            `INSERT INTO acs (spec_version_id, ac_id, req_id, text, verify_json, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(ids.specVersionId, 'FR-101.1', 'FR-101', 'ac', '{"kind":"auto"}', AT),
      /UNIQUE|PRIMARY/i,
    );
  });
});
