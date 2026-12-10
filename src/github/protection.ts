/**
 * Reading a merge target's GitHub protection, and the trust level that follows.
 *
 * A target is L1 only when GitHub itself refuses unverified content: some source — classic
 * branch protection, or one active ruleset — requires `nova/verify`, requires the branch to
 * be up to date, and cannot be bypassed by the account Nova borrows. Anything short of that
 * is L0 with the reason that stopped it, and a read that cannot be completed is L0 too: half
 * an answer is no answer.
 *
 * Nothing here writes. Every call is a `GET`, so a target's protection cannot be changed by
 * reading it, the account's token is only ever sent, and a token GitHub refuses is dropped
 * and read once more, so a rotation in `gh` is picked up without a restart.
 */
import { firstLine } from '../process/command.ts';
import type { GitHubAccounts } from './accounts.ts';
import { apiEndpoint, type RedirectMode } from './api.ts';

/** The status context Nova posts; a source that requires it holds unverified content. */
export const VERIFY_CONTEXT = 'nova/verify';

/** `L1` when GitHub enforces `nova/verify` on the target, `L0` when anything is missing. */
export type TrustLevel = 'L0' | 'L1';

/** What one target's protection decides, and why. */
export interface TrustDecision {
  readonly level: TrustLevel;
  /** `not protected`, `nova/verify not required`, `not strict`, `admins bypass`, or `unreadable (…)`. */
  readonly reason: string;
}

/** Classic branch protection as the trust test reads it. */
export interface ClassicSource {
  /** The contexts it requires, from `contexts` and `checks[].context`; any app counts. */
  readonly contexts: readonly string[];
  readonly strict: boolean;
  readonly enforceAdmins: boolean;
}

/** One context a ruleset requires, and the app it is limited to. */
export interface RulesetCheckRequirement {
  readonly context: string;
  readonly integrationId: number | null;
}

/** One active ruleset holding a required status check on the target. */
export interface RulesetSource {
  readonly id: number;
  readonly name: string;
  /** GitHub's `enforcement`: `active`, `evaluate` or `disabled`. */
  readonly enforcement: string;
  readonly checks: readonly RulesetCheckRequirement[];
  readonly strict: boolean;
  /** GitHub's `current_user_can_bypass`: `never`, `always` or `pull_requests_only`. */
  readonly currentUserCanBypass: string;
}

/** Everything the trust test reads about one target. */
export interface ProtectionRead {
  readonly classic: ClassicSource | null;
  readonly rulesets: readonly RulesetSource[];
}

/** One branch whose protection is read. */
export interface ProtectionTarget {
  readonly owner: string;
  readonly name: string;
  readonly branch: string;
  /** The GitHub account the repo's API calls use; empty when none is named. */
  readonly account: string;
  /** False when the account has no admin right: GitHub then answers 404 for any branch. */
  readonly admin: boolean;
}

/** What a read needs: the environment, and the one place tokens are held. */
export interface ProtectionDeps {
  readonly env: NodeJS.ProcessEnv;
  readonly accounts: GitHubAccounts;
  /** Set when the caller stops; a cancelled read answers nothing and decides nothing. */
  readonly signal?: AbortSignal | undefined;
}

/** One source, flattened to what the three conditions ask of it. */
interface Held {
  readonly name: string;
  readonly requiresVerify: boolean;
  readonly strict: boolean;
  readonly noBypass: boolean;
}

/** Which condition a source fails first. */
type Failure = 'verify' | 'strict' | 'bypass';

const RANK: Readonly<Record<Failure, number>> = { verify: 1, strict: 2, bypass: 3 };

const REASON: Readonly<Record<Failure, string>> = {
  verify: `${VERIFY_CONTEXT} not required`,
  strict: 'not strict',
  bypass: 'admins bypass',
};

/** How far one source gets: `null` when it holds on its own. */
function shortfallOf(source: Held): Failure | null {
  if (!source.requiresVerify) return 'verify';
  if (!source.strict) return 'strict';
  if (!source.noBypass) return 'bypass';
  return null;
}

/** Every source that may hold the target, as the three conditions read it. */
function sourcesOf(read: ProtectionRead): Held[] {
  const sources: Held[] = [];
  if (read.classic !== null) {
    sources.push({
      name: 'classic protection',
      requiresVerify: read.classic.contexts.includes(VERIFY_CONTEXT),
      strict: read.classic.strict,
      noBypass: read.classic.enforceAdmins,
    });
  }
  for (const ruleset of read.rulesets) {
    // A ruleset that is not active does not hold anything: GitHub skips it too.
    if (ruleset.enforcement !== 'active') continue;
    sources.push({
      name: `ruleset "${ruleset.name}" (#${ruleset.id})`,
      requiresVerify: ruleset.checks.some(
        (check) => check.context === VERIFY_CONTEXT && check.integrationId === null,
      ),
      strict: ruleset.strict,
      noBypass: ruleset.currentUserCanBypass === 'never',
    });
  }
  return sources;
}

/**
 * The trust level of one target: L1 when one source requires `nova/verify`, is strict and
 * cannot be bypassed by the account; otherwise L0 with the closest source's failure.
 */
export function trustOf(read: ProtectionRead): TrustDecision {
  const sources = sourcesOf(read);
  if (sources.length === 0) return { level: 'L0', reason: 'not protected' };

  let closest: Failure | null = null;
  for (const source of sources) {
    const failure = shortfallOf(source);
    if (failure === null) {
      return { level: 'L1', reason: `${source.name} requires ${VERIFY_CONTEXT}, is strict and cannot be bypassed` };
    }
    if (closest === null || RANK[failure] > RANK[closest]) closest = failure;
  }
  return { level: 'L0', reason: REASON[closest ?? 'verify'] };
}

/** A target nothing could be read about: no level is claimed for it. */
function unreadable(cause: string): TrustDecision {
  return { level: 'L0', reason: `unreadable (${firstLine(cause)})` };
}

/** Reads one target's classic protection and rulesets, and decides its level. */
export async function readTrust(target: ProtectionTarget, deps: ProtectionDeps): Promise<TrustDecision> {
  if (target.account === '') return unreadable('no GitHub account is named for this repo');

  const endpoint = apiEndpoint(deps.env);
  if (endpoint.base === null) return unreadable(endpoint.cause ?? 'this build makes no GitHub call');

  // Without the admin right GitHub answers 404 for every branch, protected or not, so no
  // answer it gave could be read as "not protected". Nothing is called.
  if (!target.admin) {
    return unreadable(`the account "${target.account}" has no admin right, so classic protection cannot be read`);
  }

  const token = await deps.accounts.token(target.account);
  if (!token.ok) return unreadable(token.cause);

  const client: ApiClient = { base: endpoint.base, redirect: endpoint.redirect };
  let read = await readProtection(client, token.token, target, deps.signal);
  if (!read.ok && read.status === 401) {
    // A token can be rotated in `gh` at any time; ask once more before calling it refused.
    deps.accounts.forget(target.account);
    const again = await deps.accounts.token(target.account);
    if (!again.ok) return unreadable(again.cause);
    read = await readProtection(client, again.token, target, deps.signal);
  }
  return read.ok ? trustOf(read.read) : unreadable(read.cause);
}

interface ApiClient {
  readonly base: string;
  readonly redirect: RedirectMode;
}

/** A read that did not land, and the status that said so (0 when nothing answered). */
interface Refused {
  readonly ok: false;
  readonly status: number;
  readonly cause: string;
}

type Outcome<T> = { readonly ok: true; readonly read: T } | Refused;

const TIMEOUT_MS = 10_000;

/** How many pages of one list are followed before the answer is called unreadable. */
const PAGE_LIMIT = 5;

interface Answer {
  readonly ok: true;
  readonly status: number;
  readonly body: string;
  readonly link: string | null;
}

/** One `GET`; the token is sent and never echoed in a cause. */
async function request(
  client: ApiClient,
  token: string,
  path: string,
  signal: AbortSignal | undefined,
): Promise<Answer | { readonly ok: false; readonly cause: string }> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(`${client.base}${path}`, {
      method: 'GET',
      redirect: client.redirect,
      headers: {
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'nova',
        authorization: `Bearer ${token}`,
      },
      signal: signal === undefined ? timeout : AbortSignal.any([timeout, signal]),
    });
  } catch (error) {
    const cause = error instanceof Error ? firstLine(error.message) : 'the request failed';
    return { ok: false, cause: `the GitHub API could not be reached: ${cause}` };
  }

  let body: string;
  try {
    body = await response.text();
  } catch {
    return { ok: false, cause: `GitHub answered ${String(response.status)} and the body could not be read` };
  }
  return { ok: true, status: response.status, body, link: response.headers.get('link') };
}

/** GitHub's own message for a refused read, kept to one line. */
function messageOf(text: string): string {
  try {
    const body: unknown = JSON.parse(text);
    if (isObject(body) && typeof body['message'] === 'string') return firstLine(body['message']);
  } catch {
    // Not JSON: the status alone is the message.
  }
  return '';
}

/** A non-200 answer, as the cause the decision carries. */
function refusalOf(what: string, status: number, text: string): Refused {
  const message = messageOf(text);
  const detail = message === '' ? '' : `: ${message}`;
  return { ok: false, status, cause: `GitHub answered ${String(status)} for ${what}${detail}` };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The branch's required contexts, from either half of the classic answer. */
function contextsOf(checks: Record<string, unknown>): string[] | undefined {
  const contexts: string[] = [];
  const plain = checks['contexts'];
  if (plain !== undefined) {
    if (!Array.isArray(plain)) return undefined;
    for (const entry of plain) {
      if (typeof entry !== 'string') return undefined;
      contexts.push(entry);
    }
  }
  const detailed = checks['checks'];
  if (detailed !== undefined) {
    if (!Array.isArray(detailed)) return undefined;
    for (const entry of detailed) {
      if (!isObject(entry) || typeof entry['context'] !== 'string') return undefined;
      contexts.push(entry['context']);
    }
  }
  return contexts;
}

/** The classic protection answer, or `undefined` when its shape cannot be read. */
function classicOf(body: unknown): ClassicSource | undefined {
  if (!isObject(body)) return undefined;
  const admins = body['enforce_admins'];
  if (!isObject(admins) || typeof admins['enabled'] !== 'boolean') return undefined;
  const enforceAdmins = admins['enabled'];

  // GitHub leaves the key out when the branch has no required status checks at all, and
  // sends it as null when they were turned off: either way, nothing is required here.
  const checks = body['required_status_checks'];
  if (checks === undefined || checks === null) return { contexts: [], strict: false, enforceAdmins };
  if (!isObject(checks)) return undefined;
  if (typeof checks['strict'] !== 'boolean') return undefined;
  const contexts = contextsOf(checks);
  if (contexts === undefined) return undefined;
  return { contexts, strict: checks['strict'], enforceAdmins };
}

/** One ruleset rule that requires status checks, as `/rules/branches/{branch}` lists it. */
interface CheckRule {
  readonly rulesetId: number;
  readonly strict: boolean;
  readonly checks: readonly RulesetCheckRequirement[];
}

/** The required status check rules of a rules list, or `undefined` when it cannot be read. */
function checkRulesOf(items: readonly unknown[]): CheckRule[] | undefined {
  const rules: CheckRule[] = [];
  for (const item of items) {
    if (!isObject(item) || typeof item['type'] !== 'string') return undefined;
    if (item['type'] !== 'required_status_checks') continue;

    const rulesetId = item['ruleset_id'];
    if (typeof rulesetId !== 'number' || !Number.isInteger(rulesetId)) return undefined;
    const parameters = item['parameters'];
    if (!isObject(parameters)) return undefined;
    const strict = parameters['strict_required_status_checks_policy'];
    if (typeof strict !== 'boolean') return undefined;
    const required = parameters['required_status_checks'];
    if (required !== undefined && !Array.isArray(required)) return undefined;

    const checks: RulesetCheckRequirement[] = [];
    for (const entry of Array.isArray(required) ? required : []) {
      if (!isObject(entry) || typeof entry['context'] !== 'string') return undefined;
      const integration = entry['integration_id'];
      if (integration !== undefined && integration !== null && typeof integration !== 'number') return undefined;
      checks.push({ context: entry['context'], integrationId: typeof integration === 'number' ? integration : null });
    }
    rules.push({ rulesetId, strict, checks });
  }
  return rules;
}

/** The ruleset answer, or `undefined` when its shape cannot be read. */
function rulesetOf(body: unknown, rule: CheckRule): RulesetSource | undefined {
  if (!isObject(body)) return undefined;
  const enforcement = body['enforcement'];
  const bypass = body['current_user_can_bypass'];
  if (typeof enforcement !== 'string') return undefined;
  // An answer that does not say whether this account can bypass cannot be read as "never".
  if (typeof bypass !== 'string') return undefined;
  const name = typeof body['name'] === 'string' ? body['name'] : `#${String(rule.rulesetId)}`;
  return { id: rule.rulesetId, name, enforcement, checks: rule.checks, strict: rule.strict, currentUserCanBypass: bypass };
}

/** Where a `Link` header's next page is, whether there is none, or whether it is elsewhere. */
function nextPage(link: string | null, base: string): 'end' | 'foreign' | { readonly path: string } {
  if (link === null) return 'end';
  const target = /<([^>]+)>\s*;\s*rel="next"/.exec(link)?.[1];
  if (target === undefined) return 'end';
  let next: URL;
  let here: URL;
  try {
    next = new URL(target);
    here = new URL(base);
  } catch {
    return 'foreign';
  }
  // A list is read from the API this build is allowed to call, and nowhere else.
  if (next.origin !== here.origin) return 'foreign';
  return { path: `${next.pathname}${next.search}` };
}

const REPOS = (target: ProtectionTarget): string =>
  `/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.name)}`;

async function readClassic(
  client: ApiClient,
  token: string,
  target: ProtectionTarget,
  signal: AbortSignal | undefined,
): Promise<Outcome<ClassicSource | null>> {
  const path = `${REPOS(target)}/branches/${encodeURIComponent(target.branch)}/protection`;
  const answer = await request(client, token, path, signal);
  if (!answer.ok) return { ok: false, status: 0, cause: answer.cause };
  // An unprotected branch and a branch this account cannot see both answer 404; the account
  // is known to have admin here, so this one means the branch has no classic protection.
  if (answer.status === 404) return { ok: true, read: null };
  if (answer.status !== 200) return refusalOf('the classic protection', answer.status, answer.body);

  let body: unknown;
  try {
    body = JSON.parse(answer.body);
  } catch {
    return { ok: false, status: answer.status, cause: 'the classic protection answer was not JSON' };
  }
  const classic = classicOf(body);
  if (classic === undefined) {
    return { ok: false, status: answer.status, cause: 'the classic protection answer could not be read' };
  }
  return { ok: true, read: classic };
}

async function readRules(
  client: ApiClient,
  token: string,
  target: ProtectionTarget,
  signal: AbortSignal | undefined,
): Promise<Outcome<readonly CheckRule[]>> {
  const items: unknown[] = [];
  let path: string | null = `${REPOS(target)}/rules/branches/${encodeURIComponent(target.branch)}?per_page=100`;
  let pages = 0;

  while (path !== null) {
    const answer = await request(client, token, path, signal);
    if (!answer.ok) return { ok: false, status: 0, cause: answer.cause };
    if (answer.status !== 200) return refusalOf('the branch rules', answer.status, answer.body);

    let body: unknown;
    try {
      body = JSON.parse(answer.body);
    } catch {
      return { ok: false, status: answer.status, cause: 'the branch rules answer was not JSON' };
    }
    if (!Array.isArray(body)) {
      return { ok: false, status: answer.status, cause: 'the branch rules answer was not a list' };
    }
    items.push(...body);

    pages += 1;
    const next = nextPage(answer.link, client.base);
    if (next === 'end') break;
    if (next === 'foreign') {
      return { ok: false, status: answer.status, cause: 'the next page of branch rules is not on the API this build may call' };
    }
    if (pages >= PAGE_LIMIT) {
      return { ok: false, status: answer.status, cause: `the branch rules ran past ${String(PAGE_LIMIT)} pages` };
    }
    path = next.path;
  }

  const rules = checkRulesOf(items);
  if (rules === undefined) {
    return { ok: false, status: 200, cause: 'the branch rules answer could not be read' };
  }
  return { ok: true, read: rules };
}

async function readProtection(
  client: ApiClient,
  token: string,
  target: ProtectionTarget,
  signal: AbortSignal | undefined,
): Promise<Outcome<ProtectionRead>> {
  const classic = await readClassic(client, token, target, signal);
  if (!classic.ok) return classic;
  const rules = await readRules(client, token, target, signal);
  if (!rules.ok) return rules;

  // The bypass setting lives on the ruleset, not on the rule, so each ruleset named by a
  // required status check is read once.
  const wanted = new Map<number, CheckRule>();
  for (const rule of rules.read) {
    if (!wanted.has(rule.rulesetId)) wanted.set(rule.rulesetId, rule);
  }
  const rulesets: RulesetSource[] = [];
  for (const rule of wanted.values()) {
    const path = `${REPOS(target)}/rulesets/${String(rule.rulesetId)}`;
    const answer = await request(client, token, path, signal);
    if (!answer.ok) return { ok: false, status: 0, cause: answer.cause };
    if (answer.status !== 200) return refusalOf('a ruleset', answer.status, answer.body);

    let body: unknown;
    try {
      body = JSON.parse(answer.body);
    } catch {
      return { ok: false, status: answer.status, cause: 'a ruleset answer was not JSON' };
    }
    const ruleset = rulesetOf(body, rule);
    if (ruleset === undefined) {
      return { ok: false, status: answer.status, cause: 'a ruleset answer could not be read' };
    }
    rulesets.push(ruleset);
  }

  return { ok: true, read: { classic: classic.read, rulesets } };
}
