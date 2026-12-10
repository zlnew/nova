import type { Access, FakeRepo, Protection, PullRequest, Ruleset, RulesetRule, RulesetInput, StatusRecord } from './state.ts';
import { applicableRulesets, combinedState, headSha } from './state.ts';
import type { Refusal } from './state.ts';

/** The longest description GitHub accepts on a status. */
export const DESCRIPTION_LIMIT = 140;

/** Requests an hour, the documented ceiling for a token. */
export const RATE_LIMIT = 5000;

export const DOCUMENTATION = 'https://docs.github.com/rest';

export const MESSAGES = {
  badCredentials: 'Bad credentials',
  notFound: 'Not Found',
  invalidJson: 'Problems parsing JSON',
  validationFailed: 'Validation Failed',
  descriptionTooLong: 'maximum is 140 characters',
  missingPushAccess: 'Must have push access to the repository',
  headModified: 'Head branch was modified. Review and try the merge again.',
  branchNotProtected: 'Branch not protected',
  ruleViolations: 'Repository rule violations found',
  merged: 'Pull Request successfully merged',
  notMergeable: 'Pull Request is not mergeable',
  updatingBranch: 'Updating pull request branch',
} as const;

export function requiredCheckExpected(context: string): string {
  return `Required status check "${context}" is expected.`;
}

export function requiredCheckPending(context: string): string {
  return `Required status check "${context}" is pending.`;
}

/** The third answer follows the shape of the other two; only the first two were recorded. */
export function requiredCheckFailed(context: string): string {
  return `Required status check "${context}" is failed.`;
}

export function refusalMessage(refusal: Refusal): string {
  switch (refusal.code) {
    case 'head-modified':
      return MESSAGES.headModified;
    case 'not-mergeable':
      return MESSAGES.notMergeable;
    case 'rule-violations':
      return MESSAGES.ruleViolations;
    case 'check-expected':
      return requiredCheckExpected(refusal.context);
    case 'check-pending':
      return requiredCheckPending(refusal.context);
    case 'check-failed':
      return requiredCheckFailed(refusal.context);
  }
}

export interface ValidationError {
  resource: string;
  code: string;
  field: string;
  message: string;
}

export interface ErrorBody {
  message: string;
  documentation_url: string;
  errors?: ValidationError[];
}

export function errorBody(message: string, errors?: ValidationError[]): ErrorBody {
  return errors === undefined
    ? { message, documentation_url: DOCUMENTATION }
    : { message, documentation_url: DOCUMENTATION, errors };
}

export interface RepoBody {
  id: number;
  name: string;
  full_name: string;
  private: boolean;
  html_url: string;
  default_branch: string;
  owner: { login: string; id: number; type: string };
  permissions: { admin: boolean; maintain: boolean; push: boolean; triage: boolean; pull: boolean };
}

export interface StatusBody {
  id: number;
  state: string;
  context: string;
  description: string;
  target_url: string | null;
  creator: { login: string };
  created_at: string;
  updated_at: string;
  url: string;
}

export interface CombinedBody {
  state: string;
  sha: string;
  total_count: number;
  statuses: StatusBody[];
}

export interface RefBody {
  ref: string;
  sha: string;
  label: string;
  /** The repository the branch is in, as GitHub names it: another one for a fork. */
  repo?: { full_name: string } | null;
}

export interface PullBody {
  number: number;
  state: 'open' | 'closed';
  title: string;
  body: string;
  html_url: string;
  merged: boolean;
  mergeable: boolean;
  merge_commit_sha: string | null;
  merge_method: string | null;
  head: RefBody;
  base: RefBody;
  created_at: string;
  updated_at: string;
}

export interface CheckBody {
  context: string;
  app_id: number | null;
}

export interface BranchBody {
  name: string;
  commit: { sha: string; url: string };
  protected: boolean;
  protection: {
    enabled: boolean;
    required_status_checks: {
      enforcement_level: string;
      contexts: string[];
      checks: CheckBody[];
    };
  };
  protection_url: string;
}

export interface ProtectionBody {
  url: string;
  enabled: boolean;
  required_status_checks: {
    url: string;
    strict: boolean;
    contexts: string[];
    checks: CheckBody[];
    contexts_url: string;
  };
  enforce_admins: { url: string; enabled: boolean };
  required_pull_request_reviews: null;
  restrictions: null;
  required_linear_history: { enabled: boolean };
  allow_force_pushes: { enabled: boolean };
  allow_deletions: { enabled: boolean };
}

export interface RuleParameters {
  strict_required_status_checks_policy?: boolean;
  do_not_enforce_on_create?: boolean;
  required_status_checks?: { context: string; integration_id?: number }[];
  required_approving_review_count?: number;
  dismiss_stale_reviews_on_push?: boolean;
  require_code_owner_review?: boolean;
  require_last_push_approval?: boolean;
  required_review_thread_resolution?: boolean;
}

export interface RuleBody {
  type: string;
  ruleset_source_type: string;
  ruleset_source: string;
  ruleset_id: number;
  parameters: RuleParameters;
}

export interface RulesetBody {
  id: number;
  name: string;
  target: string;
  source_type: string;
  source: string;
  enforcement: string;
  conditions: { ref_name: { include: string[]; exclude: string[] } };
  rules: { type: string; parameters: RuleParameters }[];
  bypass_actors: { actor_id: number; actor_type: string; bypass_mode: string }[];
  current_user_can_bypass: string;
}

export interface MergeBody {
  sha: string;
  merged: boolean;
  message: string;
}

/**
 * A target branch that requires `nova/verify`, is strict, and holds even its admins to it.
 * This is the shape that reads as fully protected.
 */
export const PROTECTED: Protection = {
  required_contexts: ['nova/verify'],
  strict: true,
  enforce_admins: true,
};

/** The same checks, with admins allowed past them. */
export const ADMINS_BYPASS: Protection = { ...PROTECTED, enforce_admins: false };

/** A ruleset-only target: no classic protection, one active ruleset that nobody bypasses. */
export const RULESET_STRICT = {
  id: 7,
  name: 'verify develop',
  enforcement: 'active',
  include: ['refs/heads/develop'],
  exclude: [],
  rules: [
    { type: 'required_status_checks', strict: true, contexts: ['nova/verify'], integration_id: null },
  ],
  bypass_actors: [],
  current_user_can_bypass: 'never',
} satisfies RulesetInput;

function numericId(value: string): number {
  let hash = 0;
  for (const character of value) {
    hash = (hash * 33 + (character.codePointAt(0) ?? 0)) % 9_000_000;
  }
  return hash + 1;
}

export function repoBody(repo: FakeRepo, caller: Access): RepoBody {
  return {
    id: numericId(repo.full_name),
    name: repo.name,
    full_name: repo.full_name,
    private: repo.visibility === 'private',
    html_url: `https://github.test/${repo.full_name}`,
    default_branch: repo.default_branch,
    owner: { login: repo.owner, id: numericId(repo.owner), type: 'User' },
    permissions: {
      admin: caller.admin,
      maintain: caller.admin,
      push: caller.push,
      triage: caller.push,
      pull: true,
    },
  };
}

export function statusBody(sha: string, status: StatusRecord, root: string): StatusBody {
  return {
    id: status.id,
    state: status.state,
    context: status.context,
    description: status.description,
    target_url: status.target_url,
    creator: { login: status.creator },
    created_at: status.created_at,
    updated_at: status.created_at,
    url: `${root}/statuses/${sha}`,
  };
}

/** Newest first, as the list endpoint answers. */
export function statusListBody(repo: FakeRepo, sha: string, root: string): StatusBody[] {
  const statuses = repo.statuses.get(sha) ?? [];
  return [...statuses].reverse().map((status) => statusBody(sha, status, root));
}

export function combinedBody(repo: FakeRepo, sha: string, root: string): CombinedBody {
  const statuses = repo.statuses.get(sha) ?? [];
  return {
    state: combinedState(statuses),
    sha,
    total_count: statuses.length,
    statuses: [...statuses].reverse().map((status) => statusBody(sha, status, root)),
  };
}

function refBody(repo: FakeRepo, ref: string, sha: string): RefBody {
  return { ref, sha, label: `${repo.owner}:${ref}` };
}

export function pullBody(repo: FakeRepo, pull: PullRequest): PullBody {
  const tip = repo.branches.get(pull.base_ref) ?? '';
  return {
    number: pull.number,
    state: pull.state,
    title: pull.title,
    body: pull.body,
    html_url: `https://github.test/${repo.full_name}/pull/${pull.number}`,
    merged: pull.merged,
    mergeable: !pull.merged,
    merge_commit_sha: pull.merge_commit_sha,
    merge_method: pull.merge_method,
    head:
      pull.head_repo === undefined || pull.head_repo === null
        ? refBody(repo, pull.head_ref, headSha(repo, pull))
        : { ...refBody(repo, pull.head_ref, headSha(repo, pull)), repo: { full_name: pull.head_repo } },
    base: refBody(repo, pull.base_ref, tip),
    created_at: pull.created_at,
    updated_at: pull.updated_at,
  };
}

export function branchBody(repo: FakeRepo, ref: string, root: string): BranchBody {
  const sha = repo.branches.get(ref) ?? '';
  const classic = repo.protection.get(ref);
  const rules = applicableRulesets(repo, ref);
  const contexts = classic === undefined ? [] : [...classic.required_contexts];

  // 'everyone' is the value that was recorded with admins enforced. The value with admins
  // let past, 'non_admins', was not observed; it follows GitHub's own naming.
  let enforcementLevel = 'off';
  if (classic !== undefined) enforcementLevel = classic.enforce_admins ? 'everyone' : 'non_admins';

  return {
    name: ref,
    commit: { sha, url: `${root}/commits/${sha}` },
    protected: classic !== undefined || rules.length > 0,
    protection: {
      enabled: classic !== undefined,
      required_status_checks: {
        enforcement_level: enforcementLevel,
        contexts,
        checks: contexts.map((context) => ({ context, app_id: null })),
      },
    },
    protection_url: `${root}/branches/${ref}/protection`,
  };
}

export function protectionBody(ref: string, classic: Protection, root: string): ProtectionBody {
  const protection = `${root}/branches/${ref}/protection`;
  const checks = `${protection}/required_status_checks`;
  const body: ProtectionBody = {
    url: protection,
    enabled: true,
    required_status_checks: {
      url: checks,
      strict: classic.strict,
      contexts: [...classic.required_contexts],
      checks: classic.required_contexts.map((context) => ({ context, app_id: null })),
      contexts_url: `${checks}/contexts`,
    },
    enforce_admins: { url: `${protection}/enforce_admins`, enabled: classic.enforce_admins },
    required_pull_request_reviews: null,
    restrictions: null,
    required_linear_history: { enabled: false },
    allow_force_pushes: { enabled: false },
    allow_deletions: { enabled: false },
  };
  if (classic.omit_status_checks === true) {
    // GitHub sends no `required_status_checks` key at all when the branch has none.
    delete (body as Partial<ProtectionBody>).required_status_checks;
  }
  return body;
}

function ruleParameters(rule: RulesetRule): RuleParameters {
  if (rule.type === 'required_status_checks') {
    return {
      strict_required_status_checks_policy: rule.strict,
      do_not_enforce_on_create: false,
      required_status_checks: rule.contexts.map((context) =>
        rule.integration_id === null ? { context } : { context, integration_id: rule.integration_id },
      ),
    };
  }
  return {
    required_approving_review_count: rule.approvals,
    dismiss_stale_reviews_on_push: true,
    require_code_owner_review: false,
    require_last_push_approval: false,
    required_review_thread_resolution: false,
  };
}

/** The rules that hold this branch, as `/rules/branches/{branch}` lists them. */
export function rulesBody(repo: FakeRepo, ref: string): RuleBody[] {
  return applicableRulesets(repo, ref).flatMap((set) =>
    set.rules.map((rule) => ({
      type: rule.type,
      ruleset_source_type: 'Repository',
      ruleset_source: repo.full_name,
      ruleset_id: set.id,
      parameters: ruleParameters(rule),
    })),
  );
}

export function rulesetBody(repo: FakeRepo, set: Ruleset): RulesetBody {
  return {
    id: set.id,
    name: set.name,
    target: 'branch',
    source_type: 'Repository',
    source: repo.full_name,
    enforcement: set.enforcement,
    conditions: { ref_name: { include: [...set.include], exclude: [...set.exclude] } },
    rules: set.rules.map((rule) => ({ type: rule.type, parameters: ruleParameters(rule) })),
    bypass_actors: set.bypass_actors.map((actor) => ({
      actor_id: actor.actor_id,
      actor_type: actor.actor_type,
      bypass_mode: actor.bypass_mode,
    })),
    current_user_can_bypass: set.current_user_can_bypass,
  };
}

export function mergedBody(sha: string): MergeBody {
  return { sha, merged: true, message: MESSAGES.merged };
}
