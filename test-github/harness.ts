/**
 * The shared machinery of the real-GitHub suite: what it refuses, what it may touch, and the
 * one place a token is read.
 *
 * Everything here runs against the repository named by `NOVA_GH_REPO` and nowhere else. The
 * rules an owner reads before approving a run are enforced by this module rather than written
 * down beside it: a repository that is not public, whose name does not make its throwaway
 * purpose plain, or whose description does not mark it as this suite's throwaway is refused
 * before any call that writes; every branch, pull request, status and protection rule the
 * suite makes is named with a prefix of its own; and every one of them is restored or removed
 * when the file finishes, whether the tests passed or failed.
 *
 * The API is `https://api.github.com` and nothing else. A run may be pointed at a stand-in on
 * this machine only by a test, only with a fixture token that no `gh` login could have issued,
 * and only when the build is the one that cannot reach GitHub at all: that is how the suite's
 * own wire is proved without a single call leaving the loopback interface.
 *
 * A token is read through the same shim the product uses, from the `gh` login of the account
 * named for the run, is held only in memory, and never appears in a message: failures carry
 * the status and GitHub's own words about the request, and any credential-shaped text in a
 * message is replaced before it is shown. Every call has a time limit, so a host that stops
 * answering ends the test instead of hanging it.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GitHubAccounts } from '../src/github/accounts.ts';
import { GitHubAccounts as Accounts } from '../src/github/accounts.ts';
import { branchReader, fetchHeads, type BranchReader, type PollGitDeps, type PollRepoGit } from '../src/poller/git.ts';
import { createGitHubApi, type GitHubApi, type PullPayload } from '../src/publish/client.ts';
import { createLimiter, type GitHubLimiter } from '../src/publish/limiter.ts';
import { runCommand } from '../src/process/command.ts';

/** The marker a repository's description carries when it exists only for this suite. */
export const SUITE_MARK = 'nova-gh-suite';

/** Every branch, pull request and ruleset this suite makes starts with this. */
export const BRANCH_PREFIX = 'nova-ghs-';

/** The longest one call may take before it is reported as unanswered. */
export const REQUEST_TIMEOUT_MS = 20_000;

/** The one API a run may reach: the public one. */
export const DEFAULT_API = 'https://api.github.com';

/** The names a repository's own name may carry to make its throwaway purpose plain. */
const NAME_MARKERS: readonly string[] = ['gh-suite', 'ghs-suite', 'throwaway'];

/** A repository this suite may run against, as its name is written. */
const REPO_FORM = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;

/** A login as GitHub writes one, so a value from the environment cannot become an argument. */
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;

/** The shapes a credential takes in text this suite might print. */
const CREDENTIALS: readonly RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g,
];

/** The hosts a stand-in may answer on: this machine and nothing else. */
const LOOPBACK = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);

/**
 * Why the suite will not run, as a rule the owner can check.
 *
 * A refusal is thrown, never returned and never skipped: a file that cannot prove anything has
 * to fail loudly rather than report a pass it did not make.
 */
export class SuiteRefusal extends Error {
  /** The rule that stopped the run: `env`, `public`, `name`, `throwaway`, `account` or `admin`. */
  readonly rule: string;

  constructor(rule: string, message: string) {
    super(message);
    this.name = 'SuiteRefusal';
    this.rule = rule;
  }
}

/** What one run was told to use. */
export interface SuiteConfig {
  readonly owner: string;
  readonly name: string;
  /** The account whose token makes the calls; resolved from `gh` when the environment is silent. */
  readonly account: string | null;
  /** The second account, which T-GH-08 needs and every other file ignores. */
  readonly otherAccount: string | null;
  /** The SSH command a clone of the repository would use, when the owner names one. */
  readonly sshCommand: string | null;
  /** The API base: the public one, or a stand-in a test named on this machine. */
  readonly base: string;
  /** Where the clone fetches from: the repository's own URL, or a stand-in's. */
  readonly gitRemote: string;
  /** True only for a run against a stand-in on this machine, with a fixture token. */
  readonly loopback: boolean;
  /** The fixture token a loopback run uses, and null for a run against GitHub. */
  readonly token: string | null;
}

/** True when the name makes a throwaway purpose plain. */
export function judgeName(name: string): { readonly ok: true } | { readonly ok: false; readonly detail: string } {
  const lowered = name.toLowerCase();
  for (const marker of NAME_MARKERS) {
    if (lowered.includes(marker)) return { ok: true };
  }
  return {
    ok: false,
    detail: `the name ${JSON.stringify(name)} carries none of ${NAME_MARKERS.map((marker) => JSON.stringify(marker)).join(', ')}`,
  };
}

/** The reason a repository may not be used, or that it may. */
export type RepoJudgement =
  | { readonly ok: true }
  | { readonly ok: false; readonly rule: 'public' | 'name' | 'throwaway'; readonly detail: string };

/**
 * Whether a repository body is one this suite may write to.
 *
 * The three rules are asked in the order that refuses soonest: a private repository is refused
 * before anything about its contents is read, because the contents of a repository that is not
 * public are not this suite's to look at. The last rule is a mark only its owner can set.
 */
export function judgeRepo(body: unknown): RepoJudgement {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { ok: false, rule: 'public', detail: 'the answer about the repository was not a repository' };
  }
  const fields = body as Record<string, unknown>;
  if (fields['private'] !== false) {
    return {
      ok: false,
      rule: 'public',
      detail: `the repository answers private=${String(fields['private'])}, and this suite only runs against a public throwaway`,
    };
  }
  const name = typeof fields['name'] === 'string' ? fields['name'] : '';
  const named = judgeName(name);
  if (!named.ok) return { ok: false, rule: 'name', detail: named.detail };

  // The description mark is required of an empty repository too: GitHub names a default branch
  // and reports no size for one, and its size lags behind a push, so neither shows it is empty.
  const description = typeof fields['description'] === 'string' ? fields['description'] : '';
  if (description.includes(SUITE_MARK)) return { ok: true };
  return { ok: false, rule: 'throwaway', detail: `its description does not carry ${JSON.stringify(SUITE_MARK)}` };
}

/** The configuration one run was given, and the first rule it breaks. */
export function suiteConfig(env: NodeJS.ProcessEnv): SuiteConfig {
  const given = (env['NOVA_GH_REPO'] ?? '').trim();
  if (given === '') {
    throw new SuiteRefusal(
      'env',
      'NOVA_GH_REPO=<owner>/<name> names the public throwaway repository this suite runs against; it was not set, so nothing was run',
    );
  }
  if (!REPO_FORM.test(given)) {
    throw new SuiteRefusal('env', `NOVA_GH_REPO must be <owner>/<name>, and ${JSON.stringify(given)} is not`);
  }
  const slash = given.indexOf('/');
  const owner = given.slice(0, slash);
  const name = given.slice(slash + 1);
  const named = judgeName(name);
  if (!named.ok) {
    throw new SuiteRefusal(
      'name',
      `NOVA_GH_REPO names ${given}, and ${named.detail}; rename the throwaway repository so its purpose is plain`,
    );
  }

  const account = login(env['NOVA_GH_ACCOUNT'], 'NOVA_GH_ACCOUNT');
  const otherAccount = login(env['NOVA_GH_ACCOUNT_B'], 'NOVA_GH_ACCOUNT_B');
  const sshCommand = text(env['NOVA_GH_SSH_COMMAND']);
  const loopback = env['NOVA_GH_LOOPBACK'] === '1';

  if (!loopback) {
    // A run against GitHub: the public API, a token from `gh`, and no way to send either
    // anywhere else. A test build is refused, because it never calls GitHub at all.
    if (env['NOVA_TEST'] === '1') {
      throw new SuiteRefusal(
        'env',
        'NOVA_TEST=1 makes the product refuse every GitHub call, and this suite exists to make them; unset it before running',
      );
    }
    for (const key of ['NOVA_GH_API', 'NOVA_GITHUB_API', 'NOVA_GH_TOKEN', 'NOVA_GH_GIT_REMOTE']) {
      if (text(env[key]) !== null) {
        throw new SuiteRefusal(
          'env',
          `${key} is only honoured by a stand-in run on this machine (NOVA_GH_LOOPBACK=1 with a fixture token); a run against GitHub always uses ${DEFAULT_API} and the gh login`,
        );
      }
    }
    return {
      owner,
      name,
      account,
      otherAccount,
      sshCommand,
      base: DEFAULT_API,
      gitRemote: `https://github.com/${owner}/${name}.git`,
      loopback: false,
      token: null,
    };
  }

  // A stand-in run: only a test build may use it, it must be on this machine, and its token
  // must be one no `gh` login could have issued.
  if (env['NOVA_TEST'] !== '1') {
    throw new SuiteRefusal('env', 'a stand-in run is a test build: NOVA_GH_LOOPBACK=1 also needs NOVA_TEST=1');
  }
  const base = text(env['NOVA_GH_API']);
  if (base === null) throw new SuiteRefusal('env', 'a stand-in run needs NOVA_GH_API naming the local server');
  const host = hostOf(base);
  if (host === null || !LOOPBACK.has(host)) {
    throw new SuiteRefusal('env', `a stand-in run must answer on this machine, and ${JSON.stringify(base)} does not`);
  }
  const productApi = text(env['NOVA_GITHUB_API']);
  if (productApi === null || normalised(productApi) !== normalised(base)) {
    throw new SuiteRefusal('env', 'a stand-in run needs NOVA_GITHUB_API to name the same local server as NOVA_GH_API');
  }
  const token = text(env['NOVA_GH_TOKEN']);
  if (token === null) throw new SuiteRefusal('env', 'a stand-in run needs NOVA_GH_TOKEN holding a fixture token, never one `gh` issued');
  if (CREDENTIALS.some((pattern) => new RegExp(pattern.source).test(token))) {
    throw new SuiteRefusal('env', 'a stand-in run takes a fixture token; a token shaped like a gh credential is refused');
  }
  const gitRemote = text(env['NOVA_GH_GIT_REMOTE']);
  if (gitRemote === null) throw new SuiteRefusal('env', 'a stand-in run needs NOVA_GH_GIT_REMOTE naming the clone it fetches from');
  if (/github\.com/i.test(gitRemote)) {
    throw new SuiteRefusal('env', 'a stand-in run never fetches from github.com: NOVA_GH_GIT_REMOTE must name a local repository');
  }
  return {
    owner,
    name,
    account: account ?? 'fixture-owner',
    otherAccount: otherAccount ?? 'fixture-other',
    // A stand-in run never leaves this machine, whatever the shell has set.
    sshCommand: null,
    base: base.replace(/\/+$/, ''),
    gitRemote,
    loopback: true,
    token,
  };
}

/** One optional environment value, refused when it is set to something a login cannot be. */
function login(value: string | undefined, key: string): string | null {
  const trimmed = text(value);
  if (trimmed === null) return null;
  if (!LOGIN.test(trimmed)) {
    throw new SuiteRefusal('env', `${key} must be a GitHub login, and ${JSON.stringify(trimmed)} is not`);
  }
  return trimmed;
}

/** One optional value, trimmed, or null when the environment is silent about it. */
function text(value: string | undefined): string | null {
  const trimmed = (value ?? '').trim();
  return trimmed === '' ? null : trimmed;
}

/** The host of a URL, or null when it is not one. */
function hostOf(value: string): string | null {
  try {
    return new URL(value).hostname;
  } catch {
    return null;
  }
}

/** A URL without its trailing slashes, for comparing two names of one server. */
function normalised(value: string): string {
  return value.trim().replace(/\/+$/, '');
}

/** The text with anything credential-shaped in it replaced, so a message is safe to print. */
export function publicMessage(text: string): string {
  let out = text;
  for (const pattern of CREDENTIALS) out = out.replace(pattern, '***');
  return out;
}

/** One answer from the API, as this suite reads it. */
export interface ApiAnswer {
  readonly status: number;
  readonly body: unknown;
  readonly headers: Headers;
}

/** Where one call goes, and with which token. */
export interface ApiTarget {
  readonly base: string;
  readonly token: string;
  readonly owner: string;
  readonly name: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** GitHub's own message for an answer, kept to one line. */
export function messageOf(body: unknown): string {
  if (!isObject(body)) return '';
  const message = body['message'];
  if (typeof message !== 'string') return '';
  const first = message.split('\n')[0] ?? '';
  return first.trim();
}

/**
 * One request, with a time limit, and a failure that never carries the credential.
 *
 * A redirect is refused rather than followed: the call goes to the API the run named and
 * nowhere else. Nothing here retries, so a refusal is reported with the status that made it.
 */
export async function apiRequest(
  target: ApiTarget,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  path: string,
  body?: unknown,
  timeoutMs: number = REQUEST_TIMEOUT_MS,
): Promise<ApiAnswer> {
  const what = `${method} ${path}`;
  let response: Response;
  try {
    response = await fetch(`${target.base}${path}`, {
      method,
      redirect: 'error',
      headers: {
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': `${SUITE_MARK}-suite`,
        authorization: `Bearer ${target.token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const cause = error instanceof Error ? error.message : 'the request failed';
    throw new Error(publicMessage(`${what} did not answer within ${String(timeoutMs)} ms: ${cause}`));
  }
  const text = await response.text();
  let parsed: unknown = null;
  if (text.trim() !== '') {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  return { status: response.status, body: parsed, headers: response.headers };
}

/** One piece of state a file has to put back, named so a failure says what it was. */
export interface Restore {
  readonly label: string;
  run(): Promise<void>;
}

/**
 * Everything one file has to undo, undone newest first even when a test failed.
 *
 * The list is run from `close()`, which a file calls from its last hook, so a test that throws
 * leaves the same state behind as one that passes. A restore that fails is reported, not
 * swallowed: the file fails on it.
 */
export class Cleanup {
  readonly #restores: Restore[] = [];

  add(label: string, run: () => Promise<void>): void {
    this.#restores.push({ label, run });
  }

  get size(): number {
    return this.#restores.length;
  }

  async runAll(): Promise<string[]> {
    const failures: string[] = [];
    for (const restore of [...this.#restores].reverse()) {
      try {
        await restore.run();
      } catch (error) {
        const cause = error instanceof Error ? publicMessage(error.message) : 'it failed';
        failures.push(`${restore.label}: ${cause}`);
      }
    }
    this.#restores.length = 0;
    return failures;
  }
}

/**
 * A refusal that answered "it is not there" is only that when the thing really is not there.
 *
 * A 404 for a URL that no resource lives at would otherwise hide a wrong call behind a passing
 * clean-up: the delete is asked about the resource it meant, and a resource still there is a
 * failure with the status that claimed otherwise.
 */
export async function goneOrThrow(input: {
  readonly what: string;
  readonly status: number;
  readonly stillThere: () => Promise<boolean>;
}): Promise<void> {
  if (await input.stillThere()) {
    throw new Error(`${input.what} answered ${String(input.status)} and it is still there`);
  }
}

/** What one file works with: the repository, the client, the clone it reads trees from. */
export interface Suite {
  readonly config: SuiteConfig;
  readonly owner: string;
  readonly name: string;
  readonly account: string;
  readonly token: string;
  readonly accounts: GitHubAccounts;
  readonly client: GitHubApi;
  readonly limiter: GitHubLimiter;
  readonly api: string;
  readonly cleanup: Cleanup;
  readonly env: NodeJS.ProcessEnv;
  /** The clone the branch reader answers from: a bare clone whose origin is the repository. */
  readonly git: PollRepoGit;
  readonly reader: BranchReader;
  /** The branch GitHub calls the default one, which this suite never deletes. */
  readonly defaultBranch: string;
  /** The commit every branch this suite makes starts from. */
  readonly seed: string;
  /** A call below `/repos/{owner}/{name}`, which is where everything this suite does lives. */
  request(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', path: string, body?: unknown): Promise<ApiAnswer>;
  /** A call outside the repository prefix: only the rate-limit read is one. */
  requestRoot(method: 'GET', path: string): Promise<ApiAnswer>;
  /** Brings every head of the repository into the clone, so a commit GitHub names can be read. */
  refetch(): Promise<void>;
  /** The commit one branch holds, or null when the branch is absent. */
  refOf(branch: string): Promise<string | null>;
  /** Creates one branch of this suite's own, from the seed commit, and registers its removal. */
  createBranch(label: string): Promise<string>;
  /** Makes a branch of this suite's own at a commit, so a commit it just wrote can be read. */
  createRef(label: string, sha: string): Promise<string>;
  /** Adds one commit on top of a branch of this suite's own. */
  commit(branch: string, files: Record<string, string>, message: string): Promise<string>;
  /** A branch of this suite's own, holding one commit on top of the seed. */
  createHead(label: string, files: Record<string, string>): Promise<{ readonly branch: string; readonly sha: string }>;
  /** Opens a pull request of this suite's own, and registers its closing. */
  openPull(input: { readonly head: string; readonly base: string; readonly title: string }): Promise<PullPayload>;
  /** Closes one pull request this suite opened. */
  closePull(number: number): Promise<void>;
  /** Removes one branch of this suite's own. */
  deleteBranch(branch: string): Promise<void>;
  /** The used-request count GitHub reports for the account, read for free. */
  rateUsed(): Promise<number>;
  /** Undoes everything, and answers the restores that failed. */
  close(): Promise<string[]>;
}

/** Refuses a branch this suite did not make. */
export function requireOwnBranch(branch: string): void {
  if (!branch.startsWith(BRANCH_PREFIX)) {
    throw new SuiteRefusal(
      'name',
      `this suite only changes branches whose name starts with ${JSON.stringify(BRANCH_PREFIX)}, and ${JSON.stringify(branch)} does not`,
    );
  }
}

/** The prefix every repository-scoped call of this suite carries. */
export function repoPrefix(run: { readonly owner: string; readonly name: string }): string {
  return `/repos/${encodeURIComponent(run.owner)}/${encodeURIComponent(run.name)}`;
}

/** The git one read runs with: no prompt, no terminal, and a limit on every call. */
function gitDeps(env: NodeJS.ProcessEnv): PollGitDeps {
  return { env: { ...env, GIT_TERMINAL_PROMPT: '0' }, timeoutMs: 120_000 };
}

/** Runs one git command, and reports a failure as a cause rather than an exit code. */
export async function gitCommand(args: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const result = await runCommand('git', args, { env: { ...env, GIT_TERMINAL_PROMPT: '0' }, timeoutMs: 120_000 });
  if (result.failure !== null) throw new Error(`git could not run: ${result.failure}`);
  if (result.code !== 0) {
    const cause = (result.stderr || result.stdout).split('\n')[0] ?? '';
    throw new Error(`git ${args.join(' ')} exited ${String(result.code)}: ${publicMessage(cause)}`);
  }
}

/** A tree entry for one file, as the tree API takes it. */
function blobEntry(path: string, content: string): Record<string, unknown> {
  return { path, mode: '100644', type: 'blob', content };
}

/** The object one field of an answer holds, or a cause saying it was not there. */
function objectIn(body: unknown, what: string): Record<string, unknown> {
  if (!isObject(body)) throw new Error(`the answer for ${what} was not an object`);
  return body;
}

/** A field of an answer that has to be a sha. */
function shaIn(body: unknown, what: string): string {
  const value = objectIn(body, what)['sha'];
  if (typeof value !== 'string' || !/^[0-9a-f]{40}$/.test(value)) {
    throw new Error(`the answer for ${what} named no commit`);
  }
  return value;
}

/** A number field of an answer, when it is an integer. */
function numberIn(body: unknown, field: string, what: string): number | null {
  const value = objectIn(body, what)[field];
  return typeof value === 'number' && Number.isInteger(value) ? value : null;
}

/** One run of the suite: the checks above, and the calls the checks make through them. */
class Run implements Suite {
  readonly config: SuiteConfig;
  readonly owner: string;
  readonly name: string;
  readonly account: string;
  readonly token: string;
  readonly accounts: GitHubAccounts;
  readonly client: GitHubApi;
  readonly limiter: GitHubLimiter;
  readonly api: string;
  readonly cleanup: Cleanup;
  readonly env: NodeJS.ProcessEnv;
  readonly git: PollRepoGit;
  readonly reader: BranchReader;
  readonly #root: string;
  readonly #runId: string;
  readonly #pulls = new Set<number>();
  #default: string;
  #seed: string | null = null;

  constructor(input: {
    readonly config: SuiteConfig;
    readonly account: string;
    readonly token: string;
    readonly accounts: GitHubAccounts;
    readonly client: GitHubApi;
    readonly limiter: GitHubLimiter;
    readonly env: NodeJS.ProcessEnv;
    readonly root: string;
    readonly git: PollRepoGit;
    readonly reader: BranchReader;
    readonly defaultBranch: string;
    readonly cleanup: Cleanup;
  }) {
    this.config = input.config;
    this.owner = input.config.owner;
    this.name = input.config.name;
    this.account = input.account;
    this.token = input.token;
    this.accounts = input.accounts;
    this.client = input.client;
    this.limiter = input.limiter;
    this.api = input.config.base;
    this.cleanup = input.cleanup;
    this.env = input.env;
    this.git = input.git;
    this.reader = input.reader;
    this.#root = input.root;
    this.#default = input.defaultBranch;
    this.#runId = randomBytes(3).toString('hex');
  }

  get defaultBranch(): string {
    return this.#default;
  }

  get seed(): string {
    if (this.#seed === null) throw new Error('the seed commit has not been made yet');
    return this.#seed;
  }

  /** The token is asked for on every call, from the login the run named. */
  async #target(): Promise<ApiTarget> {
    if (this.config.loopback) return { base: this.api, token: this.token, owner: this.owner, name: this.name };
    const token = await this.accounts.token(this.account);
    if (!token.ok) {
      throw new SuiteRefusal('account', `no token could be read for ${JSON.stringify(this.account)}: ${publicMessage(token.cause)}`);
    }
    return { base: this.api, token: token.token, owner: this.owner, name: this.name };
  }

  async request(
    method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<ApiAnswer> {
    return apiRequest(await this.#target(), method, `${repoPrefix(this)}${path}`, body);
  }

  async requestRoot(method: 'GET', path: string): Promise<ApiAnswer> {
    return apiRequest(await this.#target(), method, path);
  }

  async refetch(): Promise<void> {
    const fetched = await fetchHeads(this.git, gitDeps(this.env));
    if (!fetched.ok) throw new Error(`the clone could not be brought up to date: ${publicMessage(fetched.cause)}`);
  }

  async refOf(branch: string): Promise<string | null> {
    const answer = await this.request('GET', `/git/ref/heads/${encodeURIComponent(branch)}`);
    // 409 is how GitHub answers for any branch of a repository that holds no commit.
    if (answer.status === 404 || answer.status === 409) return null;
    if (answer.status !== 200) throw new Error(`reading the branch ${branch} answered ${String(answer.status)}`);
    const object = objectIn(objectIn(answer.body, branch)['object'], `the branch ${branch}`);
    const sha = object['sha'];
    if (typeof sha !== 'string') throw new Error(`the branch ${branch} named no commit`);
    return sha;
  }

  async createBranch(label: string): Promise<string> {
    const branch = `${BRANCH_PREFIX}${this.#runId}-${label}`;
    requireOwnBranch(branch);
    const created = await this.request('POST', '/git/refs', { ref: `refs/heads/${branch}`, sha: this.seed });
    if (created.status !== 201) {
      throw new Error(`creating the branch ${branch} answered ${String(created.status)}: ${messageOf(created.body)}`);
    }
    this.cleanup.add(`the branch ${branch}`, () => this.deleteBranch(branch));
    return branch;
  }

  async createRef(label: string, sha: string): Promise<string> {
    const branch = `${BRANCH_PREFIX}${this.#runId}-${label}`;
    requireOwnBranch(branch);
    const created = await this.request('POST', '/git/refs', { ref: `refs/heads/${branch}`, sha });
    if (created.status !== 201) {
      throw new Error(`creating the branch ${branch} answered ${String(created.status)}: ${messageOf(created.body)}`);
    }
    this.cleanup.add(`the branch ${branch}`, () => this.deleteBranch(branch));
    return branch;
  }

  async commit(branch: string, files: Record<string, string>, message: string): Promise<string> {
    requireOwnBranch(branch);
    const tip = await this.refOf(branch);
    if (tip === null) throw new Error(`the branch ${branch} is not there`);
    const parent = await this.request('GET', `/git/commits/${tip}`);
    const parentTree = objectIn(objectIn(parent.body, tip)['tree'], `the commit ${tip}`)['sha'];
    if (typeof parentTree !== 'string') throw new Error(`the commit ${tip} named no tree`);

    const entries = Object.entries(files).map(([path, content]) => blobEntry(path, content));
    const tree = await this.request('POST', '/git/trees', { base_tree: parentTree, tree: entries });
    if (tree.status !== 201 && tree.status !== 200) {
      throw new Error(`creating a tree answered ${String(tree.status)}: ${messageOf(tree.body)}`);
    }
    const treeSha = shaIn(tree.body, 'the new tree');

    const made = await this.request('POST', '/git/commits', { message, tree: treeSha, parents: [tip] });
    if (made.status !== 201) throw new Error(`creating a commit answered ${String(made.status)}: ${messageOf(made.body)}`);
    const sha = shaIn(made.body, 'the new commit');

    const moved = await this.request('PATCH', `/git/refs/heads/${encodeURIComponent(branch)}`, { sha, force: false });
    if (moved.status !== 200) throw new Error(`moving ${branch} answered ${String(moved.status)}: ${messageOf(moved.body)}`);
    return sha;
  }

  async createHead(label: string, files: Record<string, string>): Promise<{ readonly branch: string; readonly sha: string }> {
    const branch = await this.createBranch(label);
    const sha = await this.commit(branch, files, `${SUITE_MARK}: ${label}`);
    return { branch, sha };
  }

  async openPull(input: { readonly head: string; readonly base: string; readonly title: string }): Promise<PullPayload> {
    requireOwnBranch(input.head);
    const opened = await this.client.createPull({
      title: `${SUITE_MARK}: ${input.title}`,
      body: `A throwaway pull request made by the ${SUITE_MARK} suite.`,
      head: input.head,
      base: input.base,
    });
    if (!opened.ok) throw new Error(`opening a pull request failed: ${publicMessage(opened.cause)}`);
    if (opened.notModified) throw new Error('opening a pull request answered no content');
    this.#pulls.add(opened.body.number);
    this.cleanup.add(`pull request ${String(opened.body.number)}`, () => this.closePull(opened.body.number));
    return opened.body;
  }

  async closePull(number: number): Promise<void> {
    if (!this.#pulls.has(number)) {
      throw new SuiteRefusal('name', `this suite only closes pull requests it opened itself, and ${String(number)} is not one of them`);
    }
    const closed = await this.client.patchPull(number, { state: 'closed' });
    if (closed.ok) return;
    if (closed.status !== 422 && closed.status !== 404) {
      throw new Error(`closing pull request ${String(number)} failed: ${publicMessage(closed.cause)}`);
    }
    await goneOrThrow({
      what: `closing pull request ${String(number)}`,
      status: closed.status,
      stillThere: async () => {
        const read = await this.client.getPull(number);
        return read.ok && !read.notModified && read.body.state === 'open' && !read.body.merged;
      },
    });
  }

  async deleteBranch(branch: string): Promise<void> {
    requireOwnBranch(branch);
    const deleted = await this.request('DELETE', `/git/refs/heads/${encodeURIComponent(branch)}`);
    if (deleted.status === 204) return;
    if (deleted.status === 404 || deleted.status === 422) {
      await goneOrThrow({
        what: `deleting the branch ${branch}`,
        status: deleted.status,
        stillThere: async () => (await this.refOf(branch)) !== null,
      });
      return;
    }
    throw new Error(`deleting the branch ${branch} answered ${String(deleted.status)}: ${messageOf(deleted.body)}`);
  }

  async rateUsed(): Promise<number> {
    // The rate-limit read itself costs nothing, which is what makes a difference measurable.
    const answer = await this.requestRoot('GET', '/rate_limit');
    if (answer.status !== 200) throw new Error(`the rate limit read answered ${String(answer.status)}`);
    const used = numberIn(objectIn(objectIn(answer.body, 'the rate limit')['resources'], 'the rate limit resources')['core'], 'used', 'the core limit');
    if (used === null) throw new Error('the rate limit answer named no used count');
    return used;
  }

  /**
   * The one commit every branch starts from.
   *
   * A repository with no commit refuses every write of the Git Data API, so the first one comes
   * from the contents API, which is the call GitHub makes an empty repository for. The default
   * branch is read back afterwards, because GitHub names it only once it exists.
   */
  async prepare(): Promise<void> {
    if (this.#default !== '') {
      const tip = await this.refOf(this.#default);
      if (tip !== null) {
        this.#seed = tip;
        return;
      }
    }
    const seeded = await this.request('PUT', '/contents/README.md', {
      message: `${SUITE_MARK}: seed`,
      content: Buffer.from(`${SUITE_MARK}: a throwaway repository for the real-GitHub suite.\n`, 'utf8').toString('base64'),
    });
    if (seeded.status !== 201 && seeded.status !== 200) {
      throw new Error(`seeding the repository answered ${String(seeded.status)}: ${messageOf(seeded.body)}`);
    }
    this.#seed = shaIn(objectIn(objectIn(seeded.body, 'the seed')['commit'], 'the seed commit'), 'the seed commit');

    const repo = await this.requestRoot('GET', `${repoPrefix(this)}`);
    const branch = objectIn(repo.body, 'the repository')['default_branch'];
    if (typeof branch !== 'string' || branch === '') {
      throw new SuiteRefusal('env', `the seeded repository ${this.owner}/${this.name} named no default branch`);
    }
    this.#default = branch;
  }

  async close(): Promise<string[]> {
    const failures = await this.cleanup.runAll();
    rmSync(this.#root, { recursive: true, force: true });
    return failures;
  }
}

/**
 * Opens one run: reads the configuration, resolves the account, refuses a repository the rules
 * do not allow, and prepares a bare clone to read commits from.
 *
 * Every refusal is thrown before a single call that writes, so an owner who mistyped the
 * repository name or approved the wrong one loses nothing.
 */
export async function openSuite(env: NodeJS.ProcessEnv = process.env): Promise<Suite> {
  const config = suiteConfig(env);
  const accounts =
    config.loopback && config.token !== null
      ? fixtureAccounts(env, config.account ?? 'fixture-owner', config.otherAccount ?? 'fixture-other', config.token)
      : new Accounts({ env });
  const account = config.account ?? (await onlyLogin(accounts));
  const token = config.loopback && config.token !== null ? { ok: true as const, token: config.token } : await accounts.token(account);
  if (!token.ok) throw new SuiteRefusal('account', `no token could be read for ${JSON.stringify(account)}: ${publicMessage(token.cause)}`);

  const target: ApiTarget = { base: config.base, token: token.token, owner: config.owner, name: config.name };
  const answer = await apiRequest(target, 'GET', `${repoPrefix(config)}`);
  if (answer.status !== 200) {
    throw new SuiteRefusal(
      'env',
      `the repository ${config.owner}/${config.name} answered ${String(answer.status)}${messageOf(answer.body) === '' ? '' : `: ${messageOf(answer.body)}`}`,
    );
  }
  const judgement = judgeRepo(answer.body);
  if (!judgement.ok) throw new SuiteRefusal(judgement.rule, `the repository ${config.owner}/${config.name} is refused: ${judgement.detail}`);
  const rights = objectIn(objectIn(answer.body, 'the repository')['permissions'], 'the repository permissions');
  if (rights['admin'] !== true) {
    throw new SuiteRefusal('admin', `the account ${JSON.stringify(account)} has no admin right on ${config.owner}/${config.name}, so no protection could be set`);
  }
  const named = objectIn(answer.body, 'the repository')['default_branch'];
  const defaultBranch = typeof named === 'string' ? named : '';

  const limiter = createLimiter();
  const client = createGitHubApi({ env, accounts, account, repo: { owner: config.owner, name: config.name }, limiter });

  const root = mkdtempSync(join(tmpdir(), 'nova-ghs-'));
  const cleanup = new Cleanup();
  const clone = join(root, 'repo.git');
  await gitCommand(['init', '--bare', '--quiet', clone], env);
  await gitCommand(['-C', clone, 'remote', 'add', 'origin', config.gitRemote], env);
  const repoGit: PollRepoGit = { clone, localPath: clone };
  const run = new Run({
    config,
    account,
    token: token.token,
    accounts,
    client,
    limiter,
    env,
    root,
    git: repoGit,
    reader: branchReader(repoGit, gitDeps(env)),
    defaultBranch,
    cleanup,
  });
  await run.prepare();
  await run.refetch();
  return run;
}

/**
 * The `gh` shim a stand-in run uses: the fixture token for the account it named, a read-only one
 * for the second account, and no login at all for any other name, as `gh` answers.
 */
function fixtureAccounts(env: NodeJS.ProcessEnv, account: string, other: string, token: string): GitHubAccounts {
  return new Accounts({
    env,
    run: async (args) => {
      const at = args.indexOf('--user');
      const login = at === -1 ? '' : (args[at + 1] ?? '');
      const value = login === '' || login === account ? token : login === other ? `${token}-read-only` : null;
      return value === null
        ? { command: 'gh', args: [...args], code: 1, stdout: '', stderr: `no oauth token found for github.com account ${login}\n`, failure: null }
        : { command: 'gh', args: [...args], code: 0, stdout: `${value}\n`, stderr: '', failure: null };
    },
  });
}

/** The one login `gh` holds, or a refusal naming the setting that decides it. */
async function onlyLogin(accounts: GitHubAccounts): Promise<string> {
  const held = await accounts.logins();
  if (!held.ok) throw new SuiteRefusal('account', `the gh logins could not be read: ${publicMessage(held.cause)}`);
  if (held.logins.length === 1) return held.logins[0] as string;
  throw new SuiteRefusal(
    'account',
    held.logins.length === 0
      ? 'gh holds no github.com login, so no token can be read; run gh auth login first'
      : `gh holds ${held.logins.length} github.com logins (${held.logins.join(', ')}); set NOVA_GH_ACCOUNT to the one this run may use`,
  );
}

/**
 * The protection a branch already holds, as the suite has to put it back.
 *
 * Anything this suite did not set itself is restored byte for byte when the file finishes; a
 * branch it found unprotected is left unprotected, which is the same rule from the other side.
 */
export interface ProtectionSnapshot {
  readonly branch: string;
  readonly body: Record<string, unknown> | null;
}

/** Reads the classic protection of one branch, without deciding anything about it. */
export async function classicProtection(run: Suite, branch: string): Promise<ProtectionSnapshot> {
  const answer = await run.request('GET', `/branches/${encodeURIComponent(branch)}/protection`);
  if (answer.status === 404) return { branch, body: null };
  if (answer.status !== 200) throw new Error(`reading the protection of ${branch} answered ${String(answer.status)}`);
  return { branch, body: objectIn(answer.body, 'the protection') };
}

/** Sets classic protection. */
export async function putClassic(
  run: Suite,
  branch: string,
  input: { readonly contexts: readonly string[]; readonly strict: boolean; readonly enforceAdmins: boolean },
): Promise<void> {
  requireOwnBranch(branch);
  const answer = await run.request('PUT', `/branches/${encodeURIComponent(branch)}/protection`, {
    required_status_checks: { strict: input.strict, contexts: [...input.contexts] },
    enforce_admins: input.enforceAdmins,
    required_pull_request_reviews: null,
    restrictions: null,
  });
  if (answer.status !== 200) throw new Error(`setting protection answered ${String(answer.status)}: ${messageOf(answer.body)}`);
}

/** Removes classic protection and puts back what the branch held when the file started. */
export async function restoreClassic(run: Suite, snapshot: ProtectionSnapshot): Promise<void> {
  requireOwnBranch(snapshot.branch);
  // The suite only protects branches it has just made. One that already had protection is not
  // understood, so it is left alone: GitHub's read shape cannot be written back as it is.
  if (snapshot.body !== null) throw new Error(`the branch ${snapshot.branch} already had protection, which was left in place`);
  await removeClassic(run, snapshot.branch);
}

/** Removes the classic protection of one branch of this suite's own, and says so when it stays. */
async function removeClassic(run: Suite, branch: string): Promise<void> {
  const path = `/branches/${encodeURIComponent(branch)}/protection`;
  const removed = await run.request('DELETE', path);
  if (removed.status === 204) return;
  if (removed.status === 404) {
    await goneOrThrow({
      what: `removing the protection of ${branch}`,
      status: removed.status,
      stillThere: async () => (await run.request('GET', path)).status === 200,
    });
    return;
  }
  throw new Error(`removing protection answered ${String(removed.status)}: ${messageOf(removed.body)}`);
}

/**
 * Creates one ruleset of this suite's own on one branch, and registers its removal.
 *
 * The ruleset requires a status check on the branch and cannot be bypassed by anybody, which
 * is the shape a target has to hold to be trusted without classic protection.
 */
export async function createRuleset(
  run: Suite,
  input: { readonly branch: string; readonly context: string; readonly strict: boolean; readonly bypass: boolean },
): Promise<number> {
  requireOwnBranch(input.branch);
  const answer = await run.request('POST', '/rulesets', {
    name: `${SUITE_MARK} ${input.branch}`,
    target: 'branch',
    enforcement: 'active',
    conditions: { ref_name: { include: [`refs/heads/${input.branch}`], exclude: [] } },
    rules: [
      {
        type: 'required_status_checks',
        parameters: {
          strict_required_status_checks_policy: input.strict,
          required_status_checks: [{ context: input.context }],
        },
      },
    ],
    // A repository administrator may bypass when an actor is named, which is exactly the
    // condition the trust rule needs to see as "this account can bypass it".
    bypass_actors: input.bypass ? [{ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }] : [],
  });
  const id = numberIn(answer.body, 'id', 'the ruleset');
  if (answer.status !== 201 || id === null) {
    throw new Error(`creating a ruleset answered ${String(answer.status)}: ${messageOf(answer.body)}`);
  }
  const path = `/rulesets/${String(id)}`;
  run.cleanup.add(`the ruleset ${String(id)}`, async () => {
    const removed = await run.request('DELETE', path);
    if (removed.status === 204) return;
    if (removed.status !== 404) throw new Error(`deleting a ruleset answered ${String(removed.status)}: ${messageOf(removed.body)}`);
    await goneOrThrow({
      what: `deleting the ruleset ${String(id)}`,
      status: removed.status,
      stillThere: async () => (await run.request('GET', path)).status === 200,
    });
  });
  return id;
}

/** How long one wait for GitHub to catch up may take before the test gives up. */
export const SETTLE_TIMEOUT_MS = 120_000;

/** Waits until the pull request GitHub reports satisfies a condition, or the limit is reached. */
export async function waitForPull(
  run: Suite,
  number: number,
  satisfied: (pull: PullPayload) => boolean,
): Promise<PullPayload> {
  const started = Date.now();
  for (;;) {
    const answer = await run.client.getPull(number);
    if (!answer.ok) throw new Error(`reading pull request ${String(number)} failed: ${publicMessage(answer.cause)}`);
    if (!answer.notModified && satisfied(answer.body)) return answer.body;
    if (Date.now() - started >= SETTLE_TIMEOUT_MS) {
      throw new Error(`pull request ${String(number)} did not reach the expected state within ${String(SETTLE_TIMEOUT_MS)} ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 3_000));
  }
}

export { isObject };
