/**
 * The repository access check.
 *
 * Two halves, both required, neither prompting: `git ls-remote origin` must reach the remote
 * with the clone's own SSH or credential setup, and a token of the named account must read
 * the repository through the API. The git half also reports the identity GitHub greets over
 * SSH, and the API half reports what the account may do there, so an owner is shown both
 * identities and the rights before the account is approved in `nova.yaml`.
 *
 * A failing half never throws: it comes back as a cause, so a check on many repos can record
 * every result and a registration can print both halves before refusing.
 */
import { firstLine, runCommand } from '../process/command.ts';
import { parseRemote } from '../registry/remote.ts';
import type { RepoRow } from '../registry/types.ts';
import type { GitHubAccounts } from './accounts.ts';
import { apiEndpoint, readRepo, type RepoRights } from './api.ts';

/** One repository as the check needs it. */
export interface AccessTarget {
  /** The owner's local clone, where `git ls-remote` runs. */
  readonly localPath: string;
  /** Its `origin` URL, which decides whether an SSH identity can be read. */
  readonly remoteUrl: string;
  readonly owner: string;
  readonly name: string;
  /** The GitHub account its API calls use; empty when the repo has none named. */
  readonly account: string;
}

/** What the check needs from its environment. */
export interface AccessDeps {
  readonly env: NodeJS.ProcessEnv;
  readonly accounts: GitHubAccounts;
  /** Milliseconds one command may take; defaults to ten seconds. */
  readonly timeoutMs?: number | undefined;
  /** Cancels a check that is still running, as a service stopping needs. */
  readonly signal?: AbortSignal | undefined;
}

/** The result of one check: both halves, and the identities and rights they found. */
export interface AccessResult {
  readonly ok: boolean;
  readonly account: string;
  /** The login GitHub greets over SSH, or empty when no identity could be read. */
  readonly gitIdentity: string;
  readonly rights: RepoRights | null;
  readonly gitCause: string | null;
  readonly apiCause: string | null;
}

/**
 * True while a repo's GitHub actions are paused.
 *
 * One predicate, so push, status, pull request and merge code asks the same question and a
 * repo with a failing half cannot be used for any of them.
 */
export function githubPaused(repo: { readonly access: RepoRow['access'] }): boolean {
  return repo.access !== 'ok';
}

/** `Hi <login>!` is GitHub's SSH greeting, and the only place it names the git identity. */
const GREETING = /Hi ([A-Za-z0-9-]+)!/;

/**
 * The config overrides every git call carries.
 *
 * git asks a credential program before it reads `GIT_TERMINAL_PROMPT`, and a desktop machine
 * usually has one configured, so the askpass route is closed by config as well as by the
 * environment: an empty `core.askPass` names no program, and `credential.interactive=never`
 * keeps a credential manager from opening a window.
 */
export const GIT_NO_PROMPT_ARGS: readonly string[] = [
  '-c',
  'credential.interactive=never',
  '-c',
  'core.askPass=',
];

/** An SSH command with interactive prompting off and no connection left hanging. */
function batched(command: string): string {
  return `${command} -o BatchMode=yes -o ConnectTimeout=10`;
}

/**
 * The environment a git call gets: no prompt, no credential program, no interactive SSH.
 *
 * `GIT_ASKPASS` is set to the empty string rather than removed, because an empty name stops
 * git from falling back to `SSH_ASKPASS` or to a configured `core.askPass`.
 */
export function gitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = { ...env };
  delete clean['SSH_ASKPASS'];
  delete clean['SSH_ASKPASS_REQUIRE'];
  return {
    ...clean,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '',
    GCM_INTERACTIVE: 'never',
    GIT_SSH_COMMAND: batched(env['GIT_SSH_COMMAND'] || 'ssh'),
  };
}

interface GitHalf {
  readonly identity: string;
  readonly cause: string | null;
}

interface ApiHalf {
  readonly rights: RepoRights | null;
  readonly cause: string | null;
}

/** Runs both halves of the check, in that order. */
export async function checkAccess(target: AccessTarget, deps: AccessDeps): Promise<AccessResult> {
  const git = await checkGit(target, deps);
  const api = await checkApi(target, deps);
  return {
    ok: git.cause === null && api.cause === null,
    account: target.account,
    gitIdentity: git.identity,
    rights: api.rights,
    gitCause: git.cause,
    apiCause: api.cause,
  };
}

/** What a git call that reaches the remote needs to run without a prompt. */
export interface GitCallDeps {
  readonly env: NodeJS.ProcessEnv;
  /** Milliseconds one command may take; defaults to ten seconds. */
  readonly timeoutMs?: number | undefined;
  /** Cancels a call that is still running. */
  readonly signal?: AbortSignal | undefined;
}

/**
 * The SSH command the clone itself would use, in git's own order of precedence, so that a
 * clone which picks its key this way is checked with that key.
 */
export async function cloneSshCommand(localPath: string, deps: GitCallDeps): Promise<string> {
  const fromEnv = deps.env['GIT_SSH_COMMAND'];
  if (fromEnv) return batched(fromEnv);

  const configured = await runCommand(
    'git',
    [...GIT_NO_PROMPT_ARGS, '-C', localPath, 'config', '--get', 'core.sshCommand'],
    {
      env: gitEnv(deps.env),
      timeoutMs: deps.timeoutMs ?? 10_000,
      ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    },
  );
  const own = configured.code === 0 ? configured.stdout.trim() : '';
  if (own !== '') return batched(own);

  const program = deps.env['GIT_SSH'];
  return batched(program ? `'${program.replaceAll("'", `'\\''`)}'` : 'ssh');
}

/**
 * The environment every git call that reaches the remote gets: no prompt, and the SSH command
 * the clone itself would use, so a call made on the owner's behalf uses the owner's key.
 */
export async function remoteGitEnv(localPath: string, deps: GitCallDeps): Promise<NodeJS.ProcessEnv> {
  return { ...gitEnv(deps.env), GIT_SSH_COMMAND: await cloneSshCommand(localPath, deps) };
}

async function checkGit(target: AccessTarget, deps: AccessDeps): Promise<GitHalf> {
  const sshCommand = await cloneSshCommand(target.localPath, deps);
  const result = await runCommand('git', [...GIT_NO_PROMPT_ARGS, '-C', target.localPath, 'ls-remote', 'origin'], {
    env: { ...gitEnv(deps.env), GIT_SSH_COMMAND: sshCommand },
    timeoutMs: deps.timeoutMs ?? 10_000,
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    // A repository with many refs answers a long line per ref; only the exit code matters
    // here, so the ceiling is generous rather than tight.
    maxBytes: 8 * 1024 * 1024,
  });
  if (result.failure !== null) return { identity: '', cause: `git could not run: ${result.failure}` };
  if (result.code !== 0) {
    const cause = firstLine(result.stderr) || `git exited ${String(result.code)}`;
    return { identity: '', cause: `git ls-remote origin failed: ${cause}` };
  }

  // git reached the remote, so the clone's credentials work. Over SSH, GitHub's greeting
  // names the account whose key it accepted; over HTTPS no identity is readable.
  const parsed = parseRemote(target.remoteUrl);
  if (parsed === null || parsed.kind !== 'ssh') return { identity: '', cause: null };

  // The command is run through a shell, as git runs it; the host is an argument, never text.
  const greeting = await runCommand('sh', ['-c', `${sshCommand} "$@"`, 'sh', '-T', `git@${parsed.host}`], {
    env: deps.env,
    timeoutMs: deps.timeoutMs ?? 10_000,
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
  });
  const text = `${greeting.stdout}\n${greeting.stderr}`;
  const match = GREETING.exec(text);
  return { identity: match?.[1] ?? '', cause: null };
}

async function checkApi(target: AccessTarget, deps: AccessDeps): Promise<ApiHalf> {
  if (target.account === '') {
    return { rights: null, cause: 'no GitHub account is named for this repo' };
  }

  const endpoint = apiEndpoint(deps.env);
  if (endpoint.base === null) return { rights: null, cause: endpoint.cause };

  const token = await deps.accounts.token(target.account);
  if (!token.ok) return { rights: null, cause: token.cause };

  const api = { base: endpoint.base, redirect: endpoint.redirect };
  let lookup = await readRepo(api, token.token, target.owner, target.name, deps.signal);
  if (lookup.status === 401) {
    // A token can be rotated in `gh` at any time; ask once more before calling it refused.
    deps.accounts.forget(target.account);
    const again = await deps.accounts.token(target.account);
    if (!again.ok) return { rights: null, cause: again.cause };
    lookup = await readRepo(api, again.token, target.owner, target.name, deps.signal);
  }

  if (lookup.status === 200 && lookup.rights !== null) return { rights: lookup.rights, cause: null };
  return { rights: null, cause: describeLookup(lookup, target) };
}

function describeLookup(lookup: { status: number; message: string | null }, target: AccessTarget): string {
  const detail = lookup.message === null || lookup.message === '' ? '' : `: ${lookup.message}`;
  switch (lookup.status) {
    case 0:
      return `the GitHub API could not be reached${detail}`;
    case 401:
      return `the token for "${target.account}" was refused (401)${detail}`;
    case 403:
      return `GitHub refused the token for "${target.account}" (403)${detail}`;
    case 404:
      return `${target.owner}/${target.name} is not readable by "${target.account}" (404)${detail}`;
    default:
      return `GitHub answered ${String(lookup.status)}${detail}`;
  }
}

/** The cause kept for a repo: the failing halves, each named, or null when both passed. */
export function accessCauseOf(result: AccessResult): string | null {
  const causes: string[] = [];
  if (result.gitCause !== null) causes.push(`git: ${result.gitCause}`);
  if (result.apiCause !== null) causes.push(`api: ${result.apiCause}`);
  return causes.length === 0 ? null : causes.join('; ');
}

/** Both halves as an owner reads them, so a refusal shows more than the first failure. */
export function describeAccess(result: AccessResult): string {
  const identity = result.gitIdentity === '' ? 'no identity' : result.gitIdentity;
  const git =
    result.gitCause === null
      ? `git ok (identity ${identity})`
      : `git failed (${result.gitCause})`;
  if (result.apiCause !== null) {
    const account = result.account === '' ? 'no account' : result.account;
    return `${git}; api failed for ${account} (${result.apiCause})`;
  }
  const rights = result.rights ?? { admin: false, push: false };
  const shown = `admin ${rights.admin ? 'yes' : 'no'}, push ${rights.push ? 'yes' : 'no'}`;
  return `${git}; api ok for ${result.account} (${shown})`;
}
