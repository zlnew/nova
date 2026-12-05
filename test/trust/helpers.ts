import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { GitHubAccounts } from '../../src/github/accounts.ts';
import { readTrust, type ProtectionTarget, type TrustDecision } from '../../src/github/protection.ts';
import { accessEnv } from '../access/helpers.ts';
import { startFakeGitHub, type FakeGitHub } from '../fake/github.ts';
import type { FakeRepo, Protection, RulesetInput } from '../fake/state.ts';
import { sandboxEnv } from '../registry/helpers.ts';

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
