import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { configApproveKind } from '../../src/config/kind.ts';
import { CONFIG_APPROVE_KIND } from '../../src/config/names.ts';
import { commitDecision, prepareDecision } from '../../src/decisions/challenge.ts';
import { createDecisionKinds, type DecisionEnv } from '../../src/decisions/kinds.ts';
import { specApproveKind } from '../../src/specs/kind.ts';
import { SPEC_APPROVE_KIND } from '../../src/specs/names.ts';
import { createTask } from '../../src/tasks/create.ts';
import { createBlobStore } from '../../src/store/blobs.ts';
import { openDatabase } from '../../src/store/db.ts';
import { appFake } from '../access/helpers.ts';
import type { FakeGitHub } from '../fake/github.ts';
import { sandbox, type Sandbox } from '../process/helpers.ts';
import { SPEC_TEXT, configText } from '../tasks/helpers.ts';

/** A fixed clock for the seeded records; a claim and a run read the real one. */
const NOW = new Date('2026-12-05T00:00:00.000Z');

const GIT_IDENTITY = ['-c', 'user.name=Owner', '-c', 'user.email=owner@example.test'];

const SPEC_PATH = 'docs/specs/requirements.md';

const WORKSPACE_ID = 'WS0000000000000000000000';
const PROJECT_ID = 'PJ0000000000000000000000';
const REPO_ID = 'RP0000000000000000000000';

/** A check the seed config declares: it waits, then looks for the file the work adds. */
export const CHECK_SECONDS = 2;

function configWithChecks(checkRun?: string): string {
  return configText({
    checks: {
      unit: {
        run: checkRun ?? `echo "checking the work"; sleep ${String(CHECK_SECONDS)}; test -f src/ok.txt`,
        timeout_seconds: 60,
        proves: 'the work adds the file the task is about',
        report: 'none',
      },
    },
    profiles: {
      standard: { checks: ['unit'], owner_review: false, allowed_paths: ['**'] },
      narrow: { checks: [], owner_review: false, allowed_paths: ['src/**'] },
      open: { checks: [], owner_review: false, allowed_paths: ['**'] },
    },
  });
}

function git(args: readonly string[], env: NodeJS.ProcessEnv): string {
  return execFileSync('git', [...args], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** A seed repository with `main` and `feature/one`, pushed to a bare remote, and a clone of it. */
function seedRemote(root: string, env: NodeJS.ProcessEnv): { clone: string; main: string } {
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
  const main = git(['-C', seed, 'rev-parse', 'HEAD'], env);
  execFileSync('git', ['-C', seed, ...GIT_IDENTITY, 'checkout', '--quiet', '-b', 'feature/one'], { stdio: 'ignore', env });
  writeFileSync(join(seed, 'feature.txt'), 'feature\n');
  execFileSync('git', ['-C', seed, ...GIT_IDENTITY, 'add', 'feature.txt'], { stdio: 'ignore', env });
  execFileSync('git', ['-C', seed, ...GIT_IDENTITY, 'commit', '--quiet', '--message', 'two'], { stdio: 'ignore', env });
  execFileSync('git', ['-C', seed, 'push', '--quiet', bare, 'main', 'feature/one'], { stdio: 'ignore', env });
  execFileSync('git', ['-C', bare, 'symbolic-ref', 'HEAD', 'refs/heads/main'], { stdio: 'ignore', env });

  const clone = join(root, 'clones', 'app');
  mkdirSync(dirname(clone), { recursive: true });
  execFileSync('git', ['clone', '--quiet', bare, clone], { stdio: 'ignore', env });
  execFileSync('git', ['-C', clone, 'remote', 'set-url', 'origin', 'git@github.com:acme/app.git'], { stdio: 'ignore', env });
  return { clone, main };
}

/** One workspace, project and repo, as `nova repo add` would have written them. */
function registerRows(db: DatabaseSync, root: string, clone: string): void {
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
    'octocat <octocat@example.test>',
    JSON.stringify({ admin: false, push: true, pull: true }),
    'ok',
    null,
    'inactive',
    at,
  );
}

export interface SubmitFixture {
  readonly box: Sandbox;
  readonly home: string;
  readonly database: string;
  readonly clone: string;
  readonly repoId: string;
  readonly taskKey: string;
  /** The target branch's tip, as the remote holds it. */
  readonly main: string;
  readonly env: Record<string, string>;
  readonly fake: FakeGitHub;
  /** A read-only connection for assertions made while the service runs. */
  readOnly(): DatabaseSync;
  /** Commits files in the owner's copy, deletes some, and answers the new commit id. */
  commit(options: { readonly add?: Record<string, string>; readonly remove?: readonly string[]; readonly message?: string }): string;
  dispose(): Promise<void>;
}

/**
 * A state directory holding one approved repo with a real check, its approved spec and one
 * READY task, built the way the service would build them and then closed so the service owns it.
 */
export async function submitFixture(
  options: { readonly checkRun?: string; readonly config?: string } = {},
): Promise<SubmitFixture> {
  const box = sandbox();
  const { fake, env } = await appFake(box.root, 'octocat');
  const seeded = seedRemote(box.root, env);

  mkdirSync(box.home, { recursive: true, mode: 0o700 });
  const database = join(box.home, 'nova.db');
  const db = openDatabase(database);
  registerRows(db, box.root, seeded.clone);
  const decisionEnv: DecisionEnv = { blobs: createBlobStore(join(box.home, 'blobs')) };
  const kinds = createDecisionKinds([configApproveKind, specApproveKind]);

  writeFileSync(join(seeded.clone, 'nova.yaml'), options.config ?? configWithChecks(options.checkRun));
  mkdirSync(join(seeded.clone, 'docs', 'specs'), { recursive: true });
  writeFileSync(join(seeded.clone, SPEC_PATH), SPEC_TEXT);

  for (const [kind, subject, input] of [
    [CONFIG_APPROVE_KIND, REPO_ID, undefined],
    [SPEC_APPROVE_KIND, REPO_ID, { path: SPEC_PATH }],
  ] as const) {
    const prepared = prepareDecision(
      kinds,
      db,
      input === undefined ? { kind, subject, now: NOW } : { kind, subject, input, now: NOW },
      decisionEnv,
    );
    commitDecision(kinds, db, { challenge_id: prepared.challenge_id, route: 'terminal', typed: prepared.digest, now: NOW }, decisionEnv);
  }

  const task = await createTask(db, {
    repo: REPO_ID,
    cwd: seeded.clone,
    objective: 'add the file the check looks for',
    req_ids: ['FR-101'],
    source: 'feature/one',
    target: 'main',
    actor: 'owner',
    route: 'terminal',
    now: NOW,
    env: decisionEnv,
    git: { env, timeoutMs: 30_000 },
  });
  db.close();

  return {
    box,
    home: box.home,
    database,
    clone: seeded.clone,
    repoId: REPO_ID,
    taskKey: task.key,
    main: seeded.main,
    env,
    fake,
    readOnly: () => openDatabase(database),
    commit: ({ add = {}, remove = [], message = 'work' }) => {
      for (const [path, text] of Object.entries(add)) {
        const full = join(seeded.clone, path);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, text);
      }
      for (const path of remove) rmSync(join(seeded.clone, path), { force: true });
      execFileSync('git', ['-C', seeded.clone, 'add', '-A'], { stdio: 'ignore', env });
      execFileSync('git', ['-C', seeded.clone, ...GIT_IDENTITY, 'commit', '--quiet', '--message', message], {
        stdio: 'ignore',
        env,
      });
      return git(['-C', seeded.clone, 'rev-parse', 'HEAD'], env);
    },
    dispose: async () => {
      await fake.close();
      box.dispose();
    },
  };
}
