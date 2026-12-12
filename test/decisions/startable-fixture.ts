/**
 * A store every startable kind can be prepared against.
 *
 * Twelve owner decisions are startable from a page. To prepare one, its `facts()` reads live
 * rows: a repo with an approved config, a spec file, tasks in the states that wait for the owner,
 * a waiver, an outside change, two targets and a pull request. This fixture writes exactly that,
 * into any database, with real files in the repo's clone so approvals read a working copy.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { stringify } from 'yaml';
import { sha256Hex } from '../../src/core/canonical.ts';
import type { DecisionEnv } from '../../src/decisions/kinds.ts';
import { createBlobStore } from '../../src/store/blobs.ts';
import { openDatabase } from '../../src/store/db.ts';

export const AT = '2026-12-05T09:00:00.000Z';
export const WORKSPACE_ID = 'WS0000000000000000000001';
export const PROJECT_ID = 'PJ0000000000000000000001';
export const REPO_ID = 'RP0000000000000000000001';
export const DECISION_ID = 'DEC0000000000000000000001';
export const SPEC_PATH = 'docs/specs/requirements.md';

/** One task per state a form sits in. */
export const KEYS = {
  proposed: 'APP-1',
  blocked: 'APP-2',
  review: 'APP-3',
  needsApproval: 'APP-4',
  completed: 'APP-5',
  cancelled: 'APP-6',
} as const;

export const WAIVER_ID = 'WV0000000000000000000001';
export const OUTSIDE_ID = 'OW0000000000000000000001';
export const REVIEW_PR_ID = 'PR0000000000000000000001';
export const TARGET_PLAIN = 'main';
export const TARGET_PAUSED = 'release';
export const OPEN_SOURCE = 'feature/open';
export const OPEN_TARGET = 'main';

/** A config with one declared check, no rules and a spec glob that lists the file below. */
export const CONFIG_TEXT = stringify(
  {
    version: 1,
    specs: ['docs/specs/*.md'],
    default_profile: 'standard',
    checks: { unit: { run: 'npm test', timeout_seconds: 600, proves: 'the tests pass' } },
    profiles: { standard: { checks: ['unit'] } },
    rules: [],
  },
  { lineWidth: 0 },
);

/** An approved spec, valid in this project. */
export const SPEC_TEXT = [
  '---',
  'id: app-v1',
  'type: spec',
  'phase: 1',
  '---',
  '',
  '# App requirements',
  '',
  '### FR-101 Read requirements · business-rule',
  '- FR-101.1 WHEN Nova reads a spec, it SHALL list its requirements. Verify: auto',
  '- FR-101.2 IF ids collide, Nova SHALL refuse. Verify: check:unit',
  '',
].join('\n');

/** The same spec, reworded: a draft the owner can approve from the project page. */
export const SPEC_TEXT_V2 = SPEC_TEXT.replace('list its requirements', 'list every requirement and its criteria').replace(
  'IF ids collide, Nova SHALL refuse.',
  'IF ids collide, Nova SHALL refuse and name both.',
);

type Value = string | number | null;

function insert(db: DatabaseSync, table: string, values: Record<string, Value>): void {
  const names = Object.keys(values);
  db.prepare(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(
    ...names.map((name) => values[name] as Value),
  );
}

/**
 * Writes one repo and everything the twelve forms need into `db`.
 *
 * `home` is the service's state directory: the clone is `home/app` and the filed bytes are in
 * `home/blobs`, which is where the UI listener's `envOf` reads them from too.
 */
export function seedStartable(db: DatabaseSync, home: string): void {
  const clone = join(home, 'app');
  mkdirSync(clone, { recursive: true });
  writeFileSync(join(clone, 'nova.yaml'), CONFIG_TEXT, 'utf8');
  mkdirSync(dirname(join(clone, SPEC_PATH)), { recursive: true });
  writeFileSync(join(clone, SPEC_PATH), SPEC_TEXT, 'utf8');
  const blobs = createBlobStore(join(home, 'blobs'));
  const configDigest = blobs.put(Buffer.from(CONFIG_TEXT, 'utf8'));
  const specDigest = blobs.put(Buffer.from(SPEC_TEXT, 'utf8'));

  insert(db, 'decisions', {
    id: DECISION_ID,
    kind: 'config.approve',
    subject: REPO_ID,
    route: 'terminal',
    shown_digest: 'a'.repeat(64),
    created_at: AT,
  });
  insert(db, 'workspaces', { id: WORKSPACE_ID, name: 'personal', path: join(home, 'personal'), created_at: AT });
  insert(db, 'projects', {
    id: PROJECT_ID,
    workspace_id: WORKSPACE_ID,
    slug: 'app',
    prefix: 'APP',
    title: null,
    next_seq: 7,
    created_at: AT,
  });
  insert(db, 'repos', {
    id: REPO_ID,
    project_id: PROJECT_ID,
    local_path: clone,
    gh_owner: 'acme',
    gh_name: 'app',
    remote_url: 'git@github.com:acme/app.git',
    account: 'octocat',
    git_identity: 'octocat <octocat@example.com>',
    rights_json: '{"admin":false,"push":true,"pull":true}',
    access: 'ok',
    access_cause: null,
    status: 'active',
    created_at: AT,
  });
  insert(db, 'config_versions', {
    id: 'CF0000000000000000000001',
    repo_id: REPO_ID,
    digest: configDigest,
    blob: configDigest,
    source: 'working copy',
    account: 'octocat',
    git_identity: 'octocat <octocat@example.com>',
    status: 'approved',
    decision_id: DECISION_ID,
    created_at: AT,
  });
  insert(db, 'spec_versions', {
    id: 'SP0000000000000000000001',
    repo_id: REPO_ID,
    path: SPEC_PATH,
    digest: specDigest,
    blob: specDigest,
    status: 'approved',
    decision_id: DECISION_ID,
    created_at: AT,
  });
  insert(db, 'targets', {
    repo_id: REPO_ID,
    branch: TARGET_PLAIN,
    paused: 0,
    trust: 'L1',
    reason: 'required status',
    checked_at: AT,
    created_at: AT,
  });
  insert(db, 'targets', {
    repo_id: REPO_ID,
    branch: TARGET_PAUSED,
    paused: 1,
    trust: 'L1',
    reason: 'release branch',
    checked_at: AT,
    created_at: AT,
  });

  const states = [
    [KEYS.proposed, 'PROPOSED'],
    [KEYS.blocked, 'BLOCKED'],
    [KEYS.review, 'REVIEW'],
    [KEYS.needsApproval, 'NEEDS_APPROVAL'],
    [KEYS.completed, 'COMPLETED'],
    [KEYS.cancelled, 'CANCELLED'],
  ] as const;
  for (const [index, [key, state]] of states.entries()) {
    const sequence = String(index + 1).padStart(22, '0');
    insert(db, 'tasks', {
      id: `TSK${sequence}`,
      key,
      project_id: PROJECT_ID,
      repo_id: REPO_ID,
      objective: `Task ${String(index + 1)}`,
      maintenance_reason: null,
      req_ids_json: '[]',
      source: `feature/${key.toLowerCase()}`,
      source_base: '1'.repeat(40),
      target: TARGET_PLAIN,
      allowed_paths_json: '["src/**"]',
      state,
      prior_state: null,
      failures: state === 'BLOCKED' ? 3 : 0,
      approved_decision_id: null,
      lease_id: null,
      lease_holder: null,
      lease_expires_at: null,
      pr_id: null,
      landing: null,
      created_at: AT,
    });
  }

  insert(db, 'managed_prs', {
    id: REVIEW_PR_ID,
    repo_id: REPO_ID,
    number: 3,
    source: `feature/${KEYS.review.toLowerCase()}`,
    target: TARGET_PLAIN,
    task_id: `TSK0000000000000000000003`,
    rule_index: -1,
    merger: 'owner',
    profile: 'standard',
    method: 'merge',
    state: 'verified',
    head_sha: '2'.repeat(40),
    content_head: '2'.repeat(40),
    review_head: null,
    adopted: 0,
    decision_id: null,
    pr_etag: null,
    status_etag: null,
    created_at: AT,
  });
  db.prepare('UPDATE tasks SET pr_id = ? WHERE key = ?').run(REVIEW_PR_ID, KEYS.review);

  insert(db, 'waivers', {
    id: WAIVER_ID,
    gate: 'config-change',
    task_id: `TSK0000000000000000000004`,
    pr_id: null,
    rationale: 'the version was checked by hand',
    risk: 'a gate reads WAIVED',
    expires_at: '2099-12-05T09:00:00.000Z',
    decision_id: DECISION_ID,
    revoked_decision_id: null,
    created_at: AT,
  });
  insert(db, 'outside_work', {
    id: OUTSIDE_ID,
    repo_id: REPO_ID,
    branch: 'feature/outside',
    from_sha: '3'.repeat(40),
    to_sha: '4'.repeat(40),
    commits_json: '[]',
    files_json: '[]',
    touched_json: '[]',
    kind: 'push',
    ack_decision_id: null,
    created_at: AT,
  });
}

/** A standalone database and state directory, for tests that do not need a listener. */
export interface StartableBox {
  readonly db: DatabaseSync;
  readonly home: string;
  readonly env: DecisionEnv;
  readonly blobsRoot: string;
  dispose(): void;
}

export function startableBox(): StartableBox {
  const home = mkdtempSync(join(tmpdir(), 'nova-startable-'));
  const db = openDatabase(':memory:');
  const blobsRoot = join(home, 'blobs');
  seedStartable(db, home);
  return {
    db,
    home,
    env: { blobs: createBlobStore(blobsRoot) },
    blobsRoot,
    dispose: () => {
      db.close();
    },
  };
}

/** The sha256 of the approved spec, for assertions about digests. */
export const SPEC_DIGEST = sha256Hex(SPEC_TEXT);
