import { createHash } from 'node:crypto';

export type StatusState = 'error' | 'failure' | 'pending' | 'success';

export const STATUS_STATES: readonly StatusState[] = ['error', 'failure', 'pending', 'success'];

export type MergeMethod = 'merge' | 'squash' | 'rebase';

export const MERGE_METHODS: readonly MergeMethod[] = ['merge', 'squash', 'rebase'];

/** A commit the fake knows about: its parents in order, and the tree it holds. */
export interface Commit {
  sha: string;
  parents: string[];
  tree: string;
}

export interface StatusRecord {
  id: number;
  state: StatusState;
  context: string;
  description: string;
  target_url: string | null;
  creator: string;
  created_at: string;
}

export interface PullRequest {
  number: number;
  title: string;
  body: string;
  state: 'open' | 'closed';
  merged: boolean;
  merge_commit_sha: string | null;
  merge_method: MergeMethod | null;
  head_ref: string;
  head_sha: string;
  base_ref: string;
  /** The repository the head branch is in, when it is not this one: a pull request from a fork. */
  head_repo?: string | null;
  created_at: string;
  updated_at: string;
}

export interface Protection {
  required_contexts: string[];
  strict: boolean;
  enforce_admins: boolean;
  /**
   * Leaves `required_status_checks` out of the answer, as GitHub does for a branch that has
   * no required status checks at all.
   */
  omit_status_checks?: boolean;
}

export interface StatusCheckRule {
  type: 'required_status_checks';
  strict: boolean;
  contexts: string[];
  integration_id: number | null;
}

export interface PullRequestRule {
  type: 'pull_request';
  approvals: number;
}

export type RulesetRule = StatusCheckRule | PullRequestRule;

export interface BypassActor {
  actor_id: number;
  actor_type: string;
  bypass_mode: 'always' | 'pull_request';
}

export interface Ruleset {
  id: number;
  name: string;
  enforcement: 'active' | 'evaluate' | 'disabled';
  include: string[];
  exclude: string[];
  rules: RulesetRule[];
  bypass_actors: BypassActor[];
  current_user_can_bypass: 'never' | 'always' | 'pull_requests_only';
}

/** What one account may do on one repository. An account without an entry may only read. */
export interface Access {
  admin: boolean;
  push: boolean;
}

export interface CommitInput {
  sha: string;
  parents: string[];
  tree: string;
}

/** A commit made outside the fake, as a git remote holds it. */
export interface LandedCommit {
  readonly sha: string;
  readonly parents: readonly string[];
  readonly tree: string;
}

export interface RulesetInput {
  id: number;
  name?: string;
  enforcement?: 'active' | 'evaluate' | 'disabled';
  include?: string[];
  exclude?: string[];
  rules?: RulesetRule[];
  bypass_actors?: BypassActor[];
  current_user_can_bypass?: 'never' | 'always' | 'pull_requests_only';
}

export interface StatusInput {
  sha: string;
  state: StatusState;
  context?: string;
  description?: string;
  target_url?: string | null;
  creator?: string;
}

export interface PullRequestInput {
  head: string;
  base?: string;
  title?: string;
  body?: string;
  number?: number;
  /** The fork the head branch is in, for a pull request this repository does not own. */
  head_repo?: string | null;
}

export interface PushInput {
  ref: string;
  sha: string;
  parents?: string[];
  tree?: string;
}

export interface RepoOptions {
  owner: string;
  name: string;
  visibility?: 'public' | 'private';
  default_branch?: string;
}

export interface FakeRepo {
  readonly owner: string;
  readonly name: string;
  readonly full_name: string;
  readonly visibility: 'public' | 'private';
  readonly default_branch: string;
  readonly access: Map<string, Access>;
  readonly branches: Map<string, string>;
  readonly commits: Map<string, Commit>;
  /** Every status ever posted to a sha, oldest first. */
  readonly statuses: Map<string, StatusRecord[]>;
  readonly pulls: PullRequest[];
  /** Classic branch protection, by branch name. A branch without an entry is unprotected. */
  readonly protection: Map<string, Protection>;
  readonly rulesets: Ruleset[];
  /** Moves a branch, as a fetch would see it. */
  branch(ref: string, sha: string): void;
  commit(input: CommitInput): void;
  protect(ref: string, protection: Protection): void;
  ruleset(input: RulesetInput): Ruleset;
  status(input: StatusInput): StatusRecord;
  /** Opens a pull request; the head branch must already exist. */
  pull(input: PullRequestInput): PullRequest;
  /** Records a push that landed on the remote, and the pulls it merged. */
  push(input: PushInput): PullRequest[];
  /**
   * Merges a pull request, making the commit the method calls for.
   *
   * All three methods land the head's tree, as a strict target does: the merge commit and
   * the squashed and rebased commits hold what the head held. A caller that wrote the commit
   * into a git remote passes it as `landed`, so the fake reports the commit that really exists
   * there rather than one only it knows.
   */
  merge(pull: PullRequest, method: MergeMethod, landed?: LandedCommit | undefined): Commit;
  /**
   * GitHub's "update branch": a merge commit of the old head and the target tip.
   *
   * Its tree is the merge of both sides, derived from both trees so it is neither one of
   * them; a caller that knows the merged tree passes it.
   */
  updateBranch(pull: PullRequest, tree?: string): Commit;
}

export interface FakeState {
  readonly repos: Map<string, FakeRepo>;
  /** token → login. */
  readonly accounts: Map<string, string>;
  now(): string;
  nextId(): number;
  account(login: string, options?: { token?: string }): string;
  repo(options: RepoOptions): FakeRepo;
  grant(repo: FakeRepo, login: string, access: Access): void;
}

export interface StateOptions {
  clock?: () => Date;
}

export function createState(options: StateOptions = {}): FakeState {
  const clock = options.clock ?? (() => new Date());
  let sequence = 0;

  const state: FakeState = {
    repos: new Map(),
    accounts: new Map(),
    now: () => clock().toISOString(),
    nextId: () => {
      sequence += 1;
      return sequence;
    },
    account(login, accountOptions = {}) {
      const token = accountOptions.token ?? `token-${login}`;
      state.accounts.set(token, login);
      return token;
    },
    repo(repoOptions) {
      const repo = createRepo(state, repoOptions);
      state.repos.set(repo.full_name, repo);
      return repo;
    },
    grant(repo, login, granted) {
      repo.access.set(login, { admin: granted.admin, push: granted.push });
    },
  };
  return state;
}

function cloneRule(rule: RulesetRule): RulesetRule {
  return rule.type === 'required_status_checks'
    ? {
        type: 'required_status_checks',
        strict: rule.strict,
        contexts: [...rule.contexts],
        integration_id: rule.integration_id,
      }
    : { type: 'pull_request', approvals: rule.approvals };
}

function createRepo(state: FakeState, options: RepoOptions): FakeRepo {
  const repo: FakeRepo = {
    owner: options.owner,
    name: options.name,
    full_name: `${options.owner}/${options.name}`,
    visibility: options.visibility ?? 'public',
    default_branch: options.default_branch ?? 'develop',
    access: new Map(),
    branches: new Map(),
    commits: new Map(),
    statuses: new Map(),
    pulls: [],
    protection: new Map(),
    rulesets: [],

    branch(ref, sha) {
      // A branch tip is always a commit of the repository, so statuses are accepted on it.
      if (!repo.commits.has(sha)) repo.commits.set(sha, { sha, parents: [], tree: treeOf(repo, sha) });
      repo.branches.set(ref, sha);
    },

    commit(input) {
      repo.commits.set(input.sha, { sha: input.sha, parents: [...input.parents], tree: input.tree });
    },

    protect(ref, protection) {
      repo.protection.set(ref, {
        required_contexts: [...protection.required_contexts],
        strict: protection.strict,
        enforce_admins: protection.enforce_admins,
        ...(protection.omit_status_checks === undefined ? {} : { omit_status_checks: protection.omit_status_checks }),
      });
    },

    ruleset(input) {
      const set: Ruleset = {
        id: input.id,
        name: input.name ?? `ruleset ${input.id}`,
        enforcement: input.enforcement ?? 'active',
        include: [...(input.include ?? ['~ALL'])],
        exclude: [...(input.exclude ?? [])],
        rules: (input.rules ?? []).map(cloneRule),
        bypass_actors: (input.bypass_actors ?? []).map((actor) => ({
          actor_id: actor.actor_id,
          actor_type: actor.actor_type,
          bypass_mode: actor.bypass_mode,
        })),
        current_user_can_bypass: input.current_user_can_bypass ?? 'never',
      };
      repo.rulesets.push(set);
      return set;
    },

    status(input) {
      const entry: StatusRecord = {
        id: state.nextId(),
        state: input.state,
        context: input.context ?? 'default',
        description: input.description ?? '',
        target_url: input.target_url ?? null,
        creator: input.creator ?? 'seed',
        created_at: state.now(),
      };
      const recorded = repo.statuses.get(input.sha) ?? [];
      recorded.push(entry);
      repo.statuses.set(input.sha, recorded);
      return entry;
    },

    pull(input) {
      const head = repo.branches.get(input.head);
      if (head === undefined) throw new Error(`unknown head branch: ${input.head}`);
      const base = input.base ?? repo.default_branch;
      const now = state.now();
      const pull: PullRequest = {
        number: input.number ?? state.nextId(),
        title: input.title ?? `Merge ${input.head}`,
        body: input.body ?? '',
        state: 'open',
        merged: false,
        merge_commit_sha: null,
        merge_method: null,
        head_ref: input.head,
        head_sha: head,
        base_ref: base,
        ...(input.head_repo === undefined ? {} : { head_repo: input.head_repo }),
        created_at: now,
        updated_at: now,
      };
      repo.pulls.push(pull);
      return pull;
    },

    push(input) {
      if (!repo.commits.has(input.sha)) {
        repo.commits.set(input.sha, {
          sha: input.sha,
          parents: [...(input.parents ?? [])],
          tree: input.tree ?? treeOf(repo, input.sha),
        });
      }
      repo.branches.set(input.ref, input.sha);

      const landed: PullRequest[] = [];
      for (const pull of repo.pulls) {
        if (pull.state !== 'open' || pull.merged || pull.base_ref !== input.ref) continue;
        const head = headSha(repo, pull);
        if (head !== input.sha && !isAncestor(repo, head, input.sha)) continue;
        pull.state = 'closed';
        pull.merged = true;
        pull.merge_commit_sha = input.sha;
        pull.merge_method = null;
        pull.updated_at = state.now();
        landed.push(pull);
      }
      return landed;
    },

    merge(pull, method, landed) {
      const tip = branchTip(repo, pull.base_ref);
      const head = headSha(repo, pull);
      const parents = method === 'merge' ? [tip, head] : [tip];
      // Only a head that contains the target lands its own tree.
      const tree =
        landed?.tree ??
        (isAncestor(repo, tip, head) ? treeOf(repo, head) : mergedTree(treeOf(repo, head), treeOf(repo, tip)));
      const commit =
        landed === undefined
          ? record(parents, tree, `${method} ${pull.head_ref} into ${pull.base_ref}`)
          : recordLanded(landed, tree);

      repo.branches.set(pull.base_ref, commit.sha);
      pull.head_sha = head;
      pull.state = 'closed';
      pull.merged = true;
      pull.merge_commit_sha = commit.sha;
      pull.merge_method = method;
      pull.updated_at = state.now();
      return commit;
    },

    updateBranch(pull, tree) {
      const tip = branchTip(repo, pull.base_ref);
      const head = headSha(repo, pull);
      const merged = tree ?? mergedTree(treeOf(repo, head), treeOf(repo, tip));
      const commit = record([head, tip], merged, `update ${pull.head_ref}`);

      repo.branches.set(pull.head_ref, commit.sha);
      pull.head_sha = commit.sha;
      pull.updated_at = state.now();
      return commit;
    },
  };

  /**
   * A new commit, named from what it holds. The counter keeps two commits of the same
   * tree and parents apart, so every merge and every update is a commit of its own.
   */
  function record(parents: string[], tree: string, message: string): Commit {
    const sha = createHash('sha1')
      .update(JSON.stringify({ parents, tree, message, sequence: state.nextId() }))
      .digest('hex');
    const commit: Commit = { sha, parents: [...parents], tree };
    repo.commits.set(sha, commit);
    return commit;
  }

  /**
   * A commit a git remote already holds, recorded as that remote holds it: the fake never
   * renames a commit somebody else made, so an ancestry question about it answers the same
   * here as it does in git.
   */
  function recordLanded(landed: LandedCommit, tree: string): Commit {
    const commit: Commit = { sha: landed.sha, parents: [...landed.parents], tree };
    repo.commits.set(commit.sha, commit);
    return commit;
  }

  return repo;
}

/** The sha a pull request's head points at now; a branch that is gone keeps its last sha. */
export function headSha(repo: FakeRepo, pull: PullRequest): string {
  return repo.branches.get(pull.head_ref) ?? pull.head_sha;
}

/** The sha a branch points at; empty when the branch is gone. */
export function branchTip(repo: FakeRepo, ref: string): string {
  return repo.branches.get(ref) ?? '';
}

/** The tree a commit holds; a sha the fake has no record of still names a stable tree. */
export function treeOf(repo: FakeRepo, sha: string): string {
  return repo.commits.get(sha)?.tree ?? `tree-of-${sha}`;
}

/**
 * The tree a clean merge of two sides holds, named from both so it differs from each:
 * a merge adds what the other side brought.
 */
export function mergedTree(first: string, second: string): string {
  return `merge-of-${createHash('sha1').update(`${first}\n${second}`).digest('hex').slice(0, 12)}`;
}

/** True when `ancestor` is reachable from `descendant` through the commits the fake knows. */
export function isAncestor(repo: FakeRepo, ancestor: string, descendant: string): boolean {
  if (ancestor === descendant) return true;
  const seen = new Set<string>();
  const queue: string[] = [descendant];
  while (queue.length > 0) {
    const sha = queue.pop();
    if (sha === undefined || seen.has(sha)) continue;
    seen.add(sha);
    const commit = repo.commits.get(sha);
    if (commit === undefined) continue;
    for (const parent of commit.parents) {
      if (parent === ancestor) return true;
      queue.push(parent);
    }
  }
  return false;
}

/** Active rulesets whose ref patterns name this branch. */
export function applicableRulesets(repo: FakeRepo, ref: string): Ruleset[] {
  return repo.rulesets.filter((set) => set.enforcement === 'active' && names(set, ref));
}

function names(set: Ruleset, ref: string): boolean {
  const included = set.include.some((pattern) => matchesRef(pattern, ref));
  if (!included) return false;
  return !set.exclude.some((pattern) => matchesRef(pattern, ref));
}

function matchesRef(pattern: string, ref: string): boolean {
  if (pattern === '~ALL' || pattern === '*') return true;
  const heads = /^refs\/heads\/(.+)$/.exec(pattern);
  const name = heads === null ? pattern : heads[1];
  if (name === undefined) return false;
  if (name === '*') return true;
  return name === ref;
}

/** The newest status per context, keyed by context. */
export function latestByContext(statuses: readonly StatusRecord[]): Map<string, StatusRecord> {
  const latest = new Map<string, StatusRecord>();
  for (const status of statuses) latest.set(status.context, status);
  return latest;
}

/**
 * The state GitHub reports for a commit: a failure anywhere wins, then any pending, then
 * success. A commit with no status at all is pending.
 */
export function combinedState(statuses: readonly StatusRecord[]): StatusState {
  const latest = [...latestByContext(statuses).values()];
  if (latest.some((status) => status.state === 'failure' || status.state === 'error')) return 'failure';
  if (latest.some((status) => status.state === 'pending')) return 'pending';
  return latest.length === 0 ? 'pending' : 'success';
}

/** The checks and strictness one merge has to satisfy, and which source asked for them. */
export interface Requirement {
  contexts: string[];
  strict: boolean;
  source: 'classic' | 'ruleset';
}

/**
 * What a merge has to satisfy for this account.
 *
 * A source this account can bypass asks for nothing: classic protection lets admins past
 * unless admins are enforced, and a ruleset that names any bypass for the account does not
 * hold it.
 */
export function requirementsFor(repo: FakeRepo, ref: string, caller: Access): Requirement[] {
  const requirements: Requirement[] = [];

  const classic = repo.protection.get(ref);
  if (classic !== undefined && !(caller.admin && !classic.enforce_admins)) {
    requirements.push({ contexts: [...classic.required_contexts], strict: classic.strict, source: 'classic' });
  }

  for (const set of applicableRulesets(repo, ref)) {
    if (set.current_user_can_bypass !== 'never') continue;
    const rule = set.rules.find((entry): entry is StatusCheckRule => entry.type === 'required_status_checks');
    if (rule === undefined) continue;
    requirements.push({ contexts: [...rule.contexts], strict: rule.strict, source: 'ruleset' });
  }

  return requirements;
}

export type RefusalCode =
  | 'head-modified'
  | 'not-mergeable'
  | 'check-expected'
  | 'check-pending'
  | 'check-failed'
  | 'rule-violations';

/** Why a merge was refused; the wording lives with the other recorded answers. */
export interface Refusal {
  status: number;
  code: RefusalCode;
  /** The check the refusal names, empty when it names none. */
  context: string;
}

export interface MergeRequest {
  sha: string | undefined;
  caller: Access;
}

/** Null when the merge may go ahead. */
export function mergeRefusal(repo: FakeRepo, pull: PullRequest, request: MergeRequest): Refusal | null {
  if (pull.merged || pull.state !== 'open') return { status: 405, code: 'not-mergeable', context: '' };

  const head = headSha(repo, pull);
  if (request.sha !== undefined && request.sha !== head) return { status: 409, code: 'head-modified', context: '' };

  for (const requirement of requirementsFor(repo, pull.base_ref, request.caller)) {
    const latest = latestByContext(repo.statuses.get(head) ?? []);
    for (const context of requirement.contexts) {
      const status = latest.get(context);
      if (status === undefined) return refuse(requirement, 'check-expected', context);
      if (status.state === 'pending') return refuse(requirement, 'check-pending', context);
      if (status.state === 'failure' || status.state === 'error') return refuse(requirement, 'check-failed', context);
    }
    if (requirement.strict && !isUpToDate(repo, pull)) {
      return refuse(requirement, 'check-expected', requirement.contexts[0] ?? '');
    }
  }

  return null;
}

/** A ruleset refuses in its own words, whichever of its checks is missing. */
function refuse(requirement: Requirement, code: RefusalCode, context: string): Refusal {
  if (requirement.source === 'ruleset') return { status: 405, code: 'rule-violations', context: '' };
  return { status: 405, code, context };
}

/**
 * True when the head already has everything the target has.
 *
 * Only the commits in the graph decide it: a target that has not moved is still behind a
 * head that never contained it, and GitHub refuses that merge under strict protection.
 */
export function isUpToDate(repo: FakeRepo, pull: PullRequest): boolean {
  const tip = branchTip(repo, pull.base_ref);
  if (tip === '') return true;
  const head = headSha(repo, pull);
  return tip === head || isAncestor(repo, tip, head);
}
