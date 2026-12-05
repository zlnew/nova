import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { configApproveKind } from '../../src/config/kind.ts';
import { CONFIG_APPROVE_KIND } from '../../src/config/names.ts';
import { commitDecision, prepareDecision } from '../../src/decisions/challenge.ts';
import { createDecisionKinds } from '../../src/decisions/kinds.ts';
import { GitHubAccounts } from '../../src/github/accounts.ts';
import { readTrust, type ProtectionTarget, type TrustDecision } from '../../src/github/protection.ts';
import type { TargetGate } from '../../src/registry/targets.ts';
import { createBlobStore } from '../../src/store/blobs.ts';
import { openDatabase } from '../../src/store/db.ts';
import { accessEnv } from '../access/helpers.ts';
import { startFakeGitHub, type FakeGitHub } from '../fake/github.ts';
import type { FakeRepo, Protection, RulesetInput } from '../fake/state.ts';
import { childEnv } from '../process/helpers.ts';
import { cloneWithRemote, sandboxEnv } from '../registry/helpers.ts';

/** The account every fixture signs in as, and the token the fake `gh` prints for it. */
export const LOGIN = 'octocat';
export const TOKEN = 'ghp_plantedTRUST0001';

export interface TrustFixtureOptions {
  /** Classic protection on the fixture's default branch. */
  readonly protection?: Protection | undefined;
  /** Rulesets the fixture's repository holds. */
  readonly rulesets?: readonly RulesetInput[] | undefined;
}

export interface TrustFixture {
  readonly fake: FakeGitHub;
  readonly repo: FakeRepo;
  /** The environment a service under test runs with: fakes first on `PATH`, API on loopback. */
  readonly env: Record<string, string>;
  /** One branch as the trust test's target, for the admin account unless told otherwise. */
  target(branch: string, options?: { readonly admin?: boolean }): ProtectionTarget;
  /** Reads one branch exactly as the service does. */
  read(branch: string, options?: { readonly admin?: boolean }): Promise<TrustDecision>;
  close(): void;
}

/**
 * A fake GitHub holding `acme/app` and one account with admin and push rights.
 *
 * The environment points the API at the fake on loopback and puts the fake `gh`, `git` and
 * `ssh` first on `PATH`, so a read here cannot reach a real host or read a real token.
 */
export async function trustFixture(options: TrustFixtureOptions = {}): Promise<TrustFixture> {
  const root = mkdtempSync(join(tmpdir(), `nova-trust-${process.pid}-`));
  const fake = await startFakeGitHub();
  const repo = fake.state.repo({ owner: 'acme', name: 'app' });
  fake.state.account(LOGIN, { token: TOKEN });
  fake.state.grant(repo, LOGIN, { admin: true, push: true });
  if (options.protection !== undefined) repo.protect(repo.default_branch, options.protection);
  for (const ruleset of options.rulesets ?? []) repo.ruleset(ruleset);

  const access = accessEnv(root, fake, { accounts: { [LOGIN]: TOKEN }, greeting: LOGIN });
  const target = (branch: string, given: { readonly admin?: boolean } = {}): ProtectionTarget => ({
    owner: 'acme',
    name: 'app',
    branch,
    account: LOGIN,
    admin: given.admin ?? true,
  });

  return {
    fake,
    repo,
    env: access.env,
    target,
    read: (branch, given = {}) =>
      readTrust(target(branch, given), {
        env: access.env,
        accounts: new GitHubAccounts({ env: access.env }),
      }),
    close: () => {
      void fake.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/**
 * Puts `branches` in the bare remote a clone of `name` fetches from, all at one commit.
 *
 * A branch's tip is enough for the target list, which reads names and tips from
 * `git ls-remote` and asks GitHub about the names only.
 */
export function seedBranches(root: string, name: string, branches: readonly string[]): void {
  const env = sandboxEnv(root);
  const scratch = join(root, 'scratch', name);
  mkdirSync(dirname(scratch), { recursive: true });
  execFileSync('git', ['init', '--quiet', '--initial-branch=main', scratch], { stdio: 'ignore', env });
  execFileSync('git', ['-C', scratch, 'config', 'user.email', `${LOGIN}@example.com`], { stdio: 'ignore', env });
  execFileSync('git', ['-C', scratch, 'config', 'user.name', LOGIN], { stdio: 'ignore', env });
  execFileSync('sh', ['-c', 'printf "seed\\n" > seed.txt'], { stdio: 'ignore', env, cwd: scratch });
  execFileSync('git', ['-C', scratch, 'add', 'seed.txt'], { stdio: 'ignore', env });
  execFileSync('git', ['-C', scratch, 'commit', '--quiet', '-m', 'seed'], { stdio: 'ignore', env });

  const bare = join(root, 'remotes', `${name}.git`);
  const refs = branches.map((branch) => `HEAD:refs/heads/${branch}`);
  execFileSync('git', ['-C', scratch, 'push', '--quiet', bare, ...refs], { stdio: 'ignore', env });
}

export interface TargetSandboxOptions {
  /** Branches the bare remote holds; a target is one an approved rule names. */
  readonly branches: readonly string[];
  readonly protection?: Protection | undefined;
  readonly rulesets?: readonly RulesetInput[] | undefined;
}

export interface TargetSandbox {
  readonly fake: FakeGitHub;
  readonly db: DatabaseSync;
  readonly root: string;
  readonly env: Record<string, string>;
  readonly repoId: string;
  readonly clone: string;
  /** Files a working copy and approves it, as the owner does in a terminal. */
  approve(text: string): void;
  /** The gate a read runs with: the fakes, the tokens and the approved bytes. */
  gate(): TargetGate;
  close(): void;
}

const WORKSPACE_ID = 'WS0000000000000000000000';
const PROJECT_ID = 'PJ0000000000000000000000';
const REPO_ID = 'RP0000000000000000000000';
const AT = '2026-12-05T00:00:00.000Z';

/**
 * One registered repo with an admin account, a real clone, a bare remote with branches and
 * an in-memory database, so a target read runs the same code the service runs.
 */
export async function targetSandbox(options: TargetSandboxOptions): Promise<TargetSandbox> {
  const root = mkdtempSync(join(tmpdir(), `nova-targets-${process.pid}-`));
  const fake = await startFakeGitHub();
  const repo = fake.state.repo({ owner: 'acme', name: 'app' });
  fake.state.account(LOGIN, { token: TOKEN });
  fake.state.grant(repo, LOGIN, { admin: true, push: true });
  if (options.protection !== undefined) repo.protect(repo.default_branch, options.protection);
  for (const ruleset of options.rulesets ?? []) repo.ruleset(ruleset);

  const clone = cloneWithRemote(root, 'app', 'git@github.com:acme/app.git');
  seedBranches(root, 'app', options.branches);
  const access = accessEnv(root, fake, { accounts: { [LOGIN]: TOKEN }, greeting: LOGIN });

  const db = openDatabase(':memory:');
  db.prepare('INSERT INTO workspaces (id, name, path, created_at) VALUES (?, ?, ?, ?)').run(
    WORKSPACE_ID,
    'personal',
    join(root, 'personal'),
    AT,
  );
  db.prepare(
    'INSERT INTO projects (id, workspace_id, slug, prefix, title, next_seq, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(PROJECT_ID, WORKSPACE_ID, 'app', 'APP', null, 1, AT);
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
    LOGIN,
    `${LOGIN} <${LOGIN}@example.com>`,
    JSON.stringify({ admin: true, push: true }),
    'ok',
    null,
    'active',
    AT,
  );

  const blobs = createBlobStore(join(root, 'blobs'));
  const kinds = createDecisionKinds([configApproveKind]);

  return {
    fake,
    db,
    root,
    env: access.env,
    repoId: REPO_ID,
    clone,
    approve: (text) => {
      writeFileSync(join(clone, 'nova.yaml'), text);
      const challenge = prepareDecision(kinds, db, { kind: CONFIG_APPROVE_KIND, subject: REPO_ID }, { blobs });
      commitDecision(kinds, db, { challenge_id: challenge.challenge_id, route: 'terminal', typed: challenge.digest }, { blobs });
    },
    gate: () => ({ env: access.env, accounts: new GitHubAccounts({ env: access.env }), blobs }),
    close: () => {
      db.close();
      void fake.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** The program under test, run by Node with its types stripped. */
const CLI_ENTRY = new URL('../../src/cli/index.ts', import.meta.url).pathname;

export interface TerminalRun {
  readonly code: number | null;
  readonly output: string;
}

/**
 * Runs `nova config approve` under a pseudo-terminal, answering the digest prompt.
 *
 * Approving a config is an owner decision, so this is the only route a test can take, and
 * the prompt is the one thing that proves it ran in a terminal.
 */
export function approveInTerminal(cwd: string, home: string, env: Record<string, string>): Promise<TerminalRun> {
  const command = `${process.execPath} ${JSON.stringify(CLI_ENTRY)} config approve`;
  const child = spawn('script', ['-q', '-e', '-c', command, '/dev/null'], {
    cwd,
    env: childEnv(home, env),
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  return new Promise((resolve, reject) => {
    let output = '';
    let answered = false;

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`nova config approve did not finish:\n${output}`));
    }, 30_000);

    const read = (chunk: Buffer): void => {
      output += chunk.toString('utf8');
      if (answered || !output.includes('type the digest:')) return;
      answered = true;
      const digest = output.match(/Digest:\s+([0-9a-f]{8,})/)?.[1] ?? '';
      child.stdin?.write(`${digest}\n`);
    };

    child.stdout?.on('data', read);
    child.stderr?.on('data', read);
    child.stdin?.on('error', () => {
      // The child may exit before its answer is read; its exit code is the observation.
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}
