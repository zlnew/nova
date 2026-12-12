import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { stringify } from 'yaml';
import { configApproveKind } from '../../src/config/kind.ts';
import { CONFIG_APPROVE_KIND } from '../../src/config/names.ts';
import { commitDecision, prepareDecision, type CommittedPayload } from '../../src/decisions/challenge.ts';
import { createDecisionKinds, type DecisionEnv, type DecisionKinds } from '../../src/decisions/kinds.ts';
import { specApproveKind } from '../../src/specs/kind.ts';
import { SPEC_APPROVE_KIND } from '../../src/specs/names.ts';
import { createBlobStore } from '../../src/store/blobs.ts';
import { openDatabase } from '../../src/store/db.ts';
import { setPassphrase } from '../../src/ui/passphrase.ts';
import { createTask, type CreateTaskInput, type GitCall } from '../../src/tasks/create.ts';
import { taskApproveKind, taskCancelKind, taskUnblockKind } from '../../src/tasks/kind.ts';
import { waiverGrantKind, waiverRevokeKind } from '../../src/waivers/kind.ts';
import type { TaskRow } from '../../src/tasks/store.ts';
import { fakeSsh } from '../fake/git-remote.ts';
import { pathWith, sandboxEnv } from '../registry/helpers.ts';

export const SPEC_PATH = 'docs/specs/requirements.md';

export const SPEC_TEXT = `---
id: app-v1
phase: 1
---

### FR-101 Read requirements from files · business-rule
Source: an owner note
- FR-101.1 WHEN Nova reads a spec folder, it SHALL list every requirement. Verify: auto
`;

export const WORKSPACE_ID = 'WS0000000000000000000000';
export const PROJECT_ID = 'PJ0000000000000000000000';
export const REPO_ID = 'RP0000000000000000000000';

export const NOW = new Date('2026-12-05T00:00:00.000Z');

/** The `nova.yaml` a task is created against: two rules, so a profile can narrow the paths. */
export function configText(overrides: Record<string, unknown> = {}): string {
  const base: Record<string, unknown> = {
    version: 1,
    specs: ['docs/specs/*.md'],
    default_profile: 'standard',
    lease_hours: 4,
    checks: {},
    profiles: {
      standard: { checks: [], owner_review: false, allowed_paths: ['src/**', 'docs/**'] },
      narrow: { checks: [], owner_review: false, allowed_paths: ['src/core/**'] },
      open: { checks: [], owner_review: false },
    },
    rules: [
      { source: ['narrow/*'], target: ['main'], merger: 'owner', profile: 'narrow' },
      { source: ['free/*'], target: ['main'], merger: 'owner', profile: 'open' },
      { source: ['feature/*'], target: ['main'], merger: 'owner', profile: 'standard', method: 'squash' },
    ],
  };
  return stringify({ ...base, ...overrides }, { lineWidth: 0 });
}

export interface TaskRows {
  readonly db: DatabaseSync;
  readonly root: string;
  readonly projectId: string;
  readonly repoId: string;
  readonly prefix: string;
  /** Inserts a task row as it stands in `state`, with no event and no other effect. */
  insert(state: string, options?: { readonly key?: string; readonly reqIds?: readonly string[]; readonly maintenance?: string | null; readonly dependsOn?: readonly string[] }): string;
  close(): void;
}

/** Registering rows one real spec, config and git remote can hang from. */
function registerRows(db: DatabaseSync, root: string, clone: string): { projectId: string; repoId: string } {
  const at = NOW.toISOString();
  db.prepare('INSERT INTO workspaces (id, name, path, created_at) VALUES (?, ?, ?, ?)').run(
    WORKSPACE_ID,
    'personal',
    join(root, 'personal'),
    at,
  );
  db.prepare(
    'INSERT INTO projects (id, workspace_id, slug, prefix, title, next_seq, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(PROJECT_ID, WORKSPACE_ID, 'app', 'APP', null, 1, at);
  db.prepare(
    `INSERT INTO repos (id, project_id, local_path, gh_owner, gh_name, remote_url, account, git_identity,
                        rights_json, access, access_cause, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    REPO_ID,
    PROJECT_ID,
    clone,
    'acme',
    'app',
    'git@github.com:acme/app.git',
    'octocat',
    'octocat <octocat@example.com>',
    JSON.stringify({ admin: false, push: true, pull: true }),
    'ok',
    null,
    'inactive',
    at,
  );
  return { projectId: PROJECT_ID, repoId: REPO_ID };
}

/** A database holding one project and one repo whose clone folder exists, and nothing else. */
export function taskRows(): TaskRows {
  const root = mkdtempSync(join(tmpdir(), `nova-tasks-${process.pid}-`));
  const clone = join(root, 'app');
  mkdirSync(clone, { recursive: true });
  const db = openDatabase(':memory:');
  const { projectId, repoId } = registerRows(db, root, clone);

  const rows: TaskRows = {
    db,
    root,
    projectId,
    repoId,
    prefix: 'APP',
    insert: taskInserter(db, projectId, repoId, branchHandout()),
    close: () => {
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
  return rows;
}

/**
 * The branches the sandbox hands out: one per task, so a fixture that names none gets a branch of
 * its own. Two tasks may share a source branch, and a test that needs that names the branch itself.
 * The first is the branch the seed remote carries.
 */
function branchHandout(): () => string {
  let handed = 0;
  return () => {
    handed += 1;
    return handed === 1 ? 'feature/one' : `feature/one-${String(handed)}`;
  };
}

export interface InsertOptions {
  readonly key?: string;
  readonly reqIds?: readonly string[];
  readonly maintenance?: string | null;
  readonly dependsOn?: readonly string[];
}

/** A raw task row, for the states a test needs without going through the create path. */
function taskInserter(
  db: DatabaseSync,
  projectId: string,
  repoId: string,
  nextSource: () => string,
): (state: string, options?: InsertOptions) => string {
  return (state, options = {}) => {
    let key = options.key;
    if (key === undefined) {
      const project = db.prepare('SELECT next_seq, prefix FROM projects WHERE id = ?').get(projectId) as
        | { next_seq: number; prefix: string }
        | undefined;
      if (project === undefined) throw new Error('no project to hang a task from');
      db.prepare('UPDATE projects SET next_seq = ? WHERE id = ?').run(Number(project.next_seq) + 1, projectId);
      key = `${project.prefix}-${String(project.next_seq)}`;
    }
    const at = NOW.toISOString();
    const id = `TK${key.padStart(24, '0')}`.slice(0, 26);
    db.prepare(
      `INSERT INTO tasks (id, key, project_id, repo_id, objective, maintenance_reason, req_ids_json, source,
                          source_base, target, allowed_paths_json, state, prior_state, failures,
                          approved_decision_id, lease_id, lease_holder, lease_expires_at, pr_id, landing, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL, NULL, NULL, NULL, NULL, NULL, ?)`,
    ).run(
      id,
      key,
      projectId,
      repoId,
      'an objective',
      options.maintenance ?? null,
      JSON.stringify(options.reqIds ?? []),
      nextSource(),
      null,
      'main',
      '[]',
      state,
      at,
    );
    for (const dependency of options.dependsOn ?? []) {
      const found = db.prepare('SELECT id FROM tasks WHERE key = ?').get(dependency) as { id?: string } | undefined;
      if (found?.id === undefined) throw new Error(`no task ${dependency}`);
      db.prepare('INSERT INTO task_deps (task_id, depends_on, created_at) VALUES (?, ?, ?)').run(id, found.id, at);
    }
    return key;
  };
}

export interface TaskSandbox {
  readonly db: DatabaseSync;
  readonly root: string;
  readonly home: string;
  readonly clone: string;
  readonly remotes: string;
  /** The directory the service keeps its bare clones in, which a create pushes a new branch from. */
  readonly clones: string;
  readonly projectId: string;
  readonly repoId: string;
  readonly blobsRoot: string;
  readonly env: DecisionEnv;
  readonly kinds: DecisionKinds;
  readonly git: GitCall;
  readonly now: Date;
  /** A raw task row in any state, for the reads and decisions a test needs. */
  insertTask(state: string, options?: InsertOptions): string;
  /** Tip of `main` on the remote, where a task's target points. */
  readonly main: string;
  /** Tip of `feature/one` on the remote, where a task's source points. */
  readonly feature: string;
  write(path: string, text: string): void;
  read(path: string): string;
  approveConfig(overrides?: Record<string, unknown>): void;
  approveSpec(path?: string): void;
  /** Prepares and commits one owner decision in the terminal route, as the CLI does. */
  decide(kind: string, subject: string): CommittedPayload;
  create(input?: Partial<CreateTaskInput>): Promise<TaskRow>;
  close(): void;
}

const GIT_IDENTITY = ['-c', 'user.name=Owner', '-c', 'user.email=owner@example.com'];

/** A seed repository with `main` and `feature/one`, pushed to a bare remote, and a clone of it. */
function seedRemote(root: string, env: NodeJS.ProcessEnv): { clone: string; remotes: string; main: string; feature: string } {
  const remotes = join(root, 'remotes');
  const bare = join(remotes, 'app.git');
  mkdirSync(remotes, { recursive: true });
  execFileSync('git', ['init', '--quiet', '--bare', bare], { stdio: 'ignore', env });

  const seed = join(root, 'seed');
  mkdirSync(seed, { recursive: true });
  execFileSync('git', ['init', '--quiet', '-b', 'main', seed], { stdio: 'ignore', env });
  writeFileSync(join(seed, 'README.md'), 'seed\n');
  execFileSync('git', ['-C', seed, ...GIT_IDENTITY, 'add', 'README.md'], { stdio: 'ignore', env });
  execFileSync('git', ['-C', seed, ...GIT_IDENTITY, 'commit', '--quiet', '--message', 'one'], { stdio: 'ignore', env });
  const main = execFileSync('git', ['-C', seed, 'rev-parse', 'HEAD'], { encoding: 'utf8', env }).trim();
  execFileSync('git', ['-C', seed, ...GIT_IDENTITY, 'checkout', '--quiet', '-b', 'feature/one'], { stdio: 'ignore', env });
  writeFileSync(join(seed, 'feature.txt'), 'feature\n');
  execFileSync('git', ['-C', seed, ...GIT_IDENTITY, 'add', 'feature.txt'], { stdio: 'ignore', env });
  execFileSync('git', ['-C', seed, ...GIT_IDENTITY, 'commit', '--quiet', '--message', 'two'], { stdio: 'ignore', env });
  const feature = execFileSync('git', ['-C', seed, 'rev-parse', 'HEAD'], { encoding: 'utf8', env }).trim();
  execFileSync('git', ['-C', seed, 'push', '--quiet', bare, 'main', 'feature/one'], { stdio: 'ignore', env });
  execFileSync('git', ['-C', bare, 'symbolic-ref', 'HEAD', 'refs/heads/main'], { stdio: 'ignore', env });

  const clone = join(root, 'clones', 'app');
  mkdirSync(dirname(clone), { recursive: true });
  execFileSync('git', ['clone', '--quiet', bare, clone], { stdio: 'ignore', env });
  execFileSync('git', ['-C', clone, 'remote', 'set-url', 'origin', 'git@github.com:acme/app.git'], { stdio: 'ignore', env });
  return { clone, remotes, main, feature };
}

/**
 * One repo whose clone is real, whose remote is a bare clone reached through a fake `ssh`, and
 * whose `nova.yaml` and spec file can be approved the way the owner approves them.
 */
export interface TaskSandboxOptions {
  /** A file to keep the database in, so a second connection can be opened on the same rows. */
  readonly databaseFile?: string | undefined;
}

/** The passphrase every task sandbox is set up with. */
export const PASSPHRASE = 'correct horse battery staple';

export function taskSandbox(options: TaskSandboxOptions = {}): TaskSandbox {
  const root = mkdtempSync(join(tmpdir(), `nova-tasks-${process.pid}-`));
  const ssh = fakeSsh(root, { remotes: join(root, 'remotes'), greeting: 'octocat' });
  const env: NodeJS.ProcessEnv = {
    ...sandboxEnv(root),
    PATH: pathWith(ssh.bin),
    GIT_TERMINAL_PROMPT: '0',
  };
  const seeded = seedRemote(root, env);
  const db = openDatabase(options.databaseFile ?? ':memory:');
  const { projectId, repoId } = registerRows(db, root, seeded.clone);
  const blobsRoot = join(root, 'blobs');
  // An owner decision made in the terminal carries the passphrase, so the sandbox has one
  // (FR-803.2). Tests commit through the handler, which checks it against this row.
  setPassphrase(db, { next: PASSPHRASE, now: NOW });
  const decisionEnv: DecisionEnv = { blobs: createBlobStore(blobsRoot) };
  const nextSource = branchHandout();
  const clones = join(root, 'service-clones');
  const kinds = createDecisionKinds([
    configApproveKind,
    specApproveKind,
    taskApproveKind,
    taskCancelKind,
    taskUnblockKind,
    waiverGrantKind,
    waiverRevokeKind,
  ]);

  const box: TaskSandbox = {
    db,
    root,
    home: root,
    clone: seeded.clone,
    remotes: seeded.remotes,
    clones,
    projectId,
    repoId,
    blobsRoot,
    env: decisionEnv,
    kinds,
    git: { env, timeoutMs: 30_000 },
    now: NOW,
    insertTask: taskInserter(db, projectId, repoId, nextSource),
    main: seeded.main,
    feature: seeded.feature,
    write: (path, text) => {
      const full = join(seeded.clone, path);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, text);
    },
    read: (path) => readFileSync(join(seeded.clone, path), 'utf8'),
    approveConfig: (overrides = {}) => {
      box.write('nova.yaml', configText(overrides));
      const prepared = prepareDecision(kinds, db, { kind: CONFIG_APPROVE_KIND, subject: repoId, now: NOW }, decisionEnv);
      commitDecision(
        kinds,
        db,
        { challenge_id: prepared.challenge_id, route: 'terminal', typed: prepared.digest, now: NOW },
        decisionEnv,
      );
    },
    approveSpec: (path = SPEC_PATH) => {
      box.write(path, SPEC_TEXT);
      const prepared = prepareDecision(kinds, db, { kind: SPEC_APPROVE_KIND, subject: repoId, input: { path }, now: NOW }, decisionEnv);
      commitDecision(
        kinds,
        db,
        { challenge_id: prepared.challenge_id, route: 'terminal', typed: prepared.digest, now: NOW },
        decisionEnv,
      );
    },
    decide: (kind, subject) => {
      const prepared = prepareDecision(kinds, db, { kind, subject, now: NOW }, decisionEnv);
      return commitDecision(
        kinds,
        db,
        { challenge_id: prepared.challenge_id, route: 'terminal', typed: prepared.digest, now: NOW },
        decisionEnv,
      );
    },
    create: (input = {}) =>
      createTask(db, {
        repo: seeded.clone,
        cwd: seeded.clone,
        objective: 'add a widget',
        req_ids: ['FR-101'],
        source: nextSource(),
        target: 'main',
        clones,
        actor: 'owner',
        route: 'terminal',
        now: NOW,
        env: decisionEnv,
        git: { env, timeoutMs: 30_000 },
        ...input,
      }),
    close: () => {
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };

  box.approveConfig();
  box.approveSpec();
  return box;
}
