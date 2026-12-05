import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startFakeGitHub, type FakeGitHub } from '../fake/github.ts';
import { fakeGh, type FakeGh } from '../fake/gh.ts';
import { fakeGit, fakeSsh } from '../fake/git-remote.ts';
import { pathWith, sandboxEnv } from '../registry/helpers.ts';

export interface AccessEnvOptions {
  /** The logins and tokens the fake `gh` holds. */
  readonly accounts: Record<string, string>;
  /** Login the fake `ssh -T` greets; without it the greeting names nobody. */
  readonly greeting?: string | undefined;
  /** SSH host aliases, as an SSH config maps them. */
  readonly aliases?: Record<string, string> | undefined;
  /** File the fakes append one line per call to. */
  readonly record?: string | undefined;
  /** `locked` makes every token read fail, as a locked keyring does. */
  readonly ghMode?: 'ok' | 'locked' | undefined;
  readonly extra?: Record<string, string> | undefined;
}

export interface AccessEnv {
  readonly env: Record<string, string>;
  readonly gh: FakeGh;
}

/**
 * Environment for a service under test that speaks to the fakes only.
 *
 * `PATH` leads with the fake `git`, `gh` and `ssh`, `HOME` and the git config sit inside the
 * sandbox, and `NOVA_TEST` with `NOVA_GITHUB_API` point the API half at the fake server on
 * loopback, so no call can leave the machine or read the real home directory.
 */
export function accessEnv(root: string, fake: FakeGitHub, options: AccessEnvOptions): AccessEnv {
  const gh = fakeGh(root, options.accounts, {
    ...(options.ghMode === undefined ? {} : { mode: options.ghMode }),
    ...(options.record === undefined ? {} : { record: options.record }),
  });
  const git = fakeGit(root, options.record === undefined ? {} : { record: options.record });
  const ssh = fakeSsh(root, {
    ...(options.aliases === undefined ? {} : { aliases: options.aliases }),
    ...(options.greeting === undefined ? {} : { greeting: options.greeting }),
    ...(options.record === undefined ? {} : { record: options.record }),
  });

  return {
    gh,
    env: {
      ...sandboxEnv(root),
      PATH: pathWith(git.bin, gh.bin, ssh.bin),
      NOVA_TEST: '1',
      NOVA_GITHUB_API: fake.url,
      ...options.extra,
    },
  };
}

/** Lines a recording fake wrote, in call order. */
export function callsOf(record: string): string[] {
  let text = '';
  try {
    text = readFileSync(record, 'utf8');
  } catch {
    return [];
  }
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

/** Every regular file under a directory, in listing order. */
export function filesUnder(directory: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) found.push(...filesUnder(path));
    else if (entry.isFile()) found.push(path);
  }
  return found;
}

export interface AppFake {
  readonly fake: FakeGitHub;
  readonly env: Record<string, string>;
}

/**
 * A fake GitHub holding `acme/app` and one account, with the environment a service under
 * test runs with: the fake git, `gh` and `ssh` first on `PATH`, the API on loopback, and
 * nothing that reaches a real host or the real home directory.
 */
export async function appFake(
  root: string,
  login: string,
  options: {
    readonly aliases?: Record<string, string> | undefined;
    readonly token?: string | undefined;
  } = {},
): Promise<AppFake> {
  const fake = await startFakeGitHub();
  const repo = fake.state.repo({ owner: 'acme', name: 'app' });
  const token = options.token ?? 'ghp_plantedAPPFAKE1';
  fake.state.account(login, { token });
  fake.state.grant(repo, login, { admin: true, push: true });
  const access = accessEnv(root, fake, {
    accounts: { [login]: token },
    greeting: login,
    ...(options.aliases === undefined ? {} : { aliases: options.aliases }),
  });
  return { fake, env: access.env };
}
