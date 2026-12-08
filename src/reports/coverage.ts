/**
 * Coverage: each acceptance criterion, in one of five states, and never one percentage (FR-502).
 *
 * A criterion is judged from one run: the run its landing was judged by, on the branch that
 * landing moved, of a task citing the criterion's requirement. That run is the one whose merge
 * tree the landing compared with, which is not always one that ended `verified` — a run the owner
 * accepted ends `review` and is the judgement all the same — and it is found by the tree rather
 * than by the head or the time, so a verified run of a head that was later replaced cannot stand
 * in for the work that landed.
 *
 * The branch comes from the landing's own event, so a pull request retargeted after it merged is
 * still judged where it landed. Every state is stated under that branch, with the trust line the
 * protection read recorded for it (FR-504.1): a covered state judged at L0 is not the same claim
 * as one judged at L1, and a reader never sees one target's state under another's trust. A
 * requirement no landing has judged is stated last, under no target at all.
 *
 * The five states are the ones the contracts fix, and each is read from a record: a linked test
 * that failed, a linked test that passed, linked tests that were skipped or a check that did not
 * run, a criterion whose pointer names a check but whose run linked nothing, and a criterion
 * proven only by hand. A requirement shows the worst state of its criteria, grouped by the domain
 * the spec heading gave, and names the landing that judged it so a reader can go and read it.
 *
 * The "not re-verified" flag of an outside change overlays the state without replacing it
 * (FR-502.2). There is no denominator here and none is computed: a state per criterion is what
 * the view answers, and a reader who wants a proportion can count the lines.
 */
import type { DatabaseSync } from 'node:sqlite';
import { approvedConfig } from '../config/approved.ts';
import type { ConfigCheck } from '../config/model.ts';
import type { DecisionEnv } from '../decisions/kinds.ts';
import { notReverifiedRequirements } from '../poller/outside.ts';
import { trustOf } from '../publish/publish.ts';
import { approvedRequirements } from '../specs/approved.ts';
import { createBlobStore, type BlobStore } from '../store/blobs.ts';
import type { StoredTest } from './index.ts';
import type { TrustView } from './trust.ts';

/** The five states a criterion can be in. */
export type CoverageState = 'covered' | 'failed' | 'not run' | 'no test' | 'manual';

/** The states from worst to best, as the contracts order them. */
const RANK: Readonly<Record<CoverageState, number>> = {
  failed: 0,
  'not run': 1,
  'no test': 2,
  manual: 3,
  covered: 4,
};

/** The worst state of the ones given; `covered` when there is nothing to weigh. */
export function worstState(states: readonly CoverageState[]): CoverageState {
  let worst: CoverageState = 'covered';
  for (const state of states) if (RANK[state] < RANK[worst]) worst = state;
  return worst;
}

/** One criterion as the view answers it. */
export interface CoverageCriterion {
  readonly id: string;
  readonly text: string;
  readonly state: CoverageState;
  /** The `proves` line of each check whose results were consulted, once each. */
  readonly proves: readonly string[];
  /** True when an outside change touched the criterion's requirement and nothing covered it since. */
  readonly not_reverified: boolean;
}

/** The landing one requirement was judged by, so a reader can find the record it came from. */
export interface CoverageJudge {
  readonly task: string;
  readonly landing: string;
  readonly target: string;
  readonly at: string;
}

/** One requirement as the view answers it. */
export interface CoverageRequirement {
  readonly id: string;
  readonly title: string;
  readonly domain: string | null;
  readonly state: CoverageState;
  readonly not_reverified: boolean;
  /** The landing that judged it, or null when no landing has. */
  readonly judged: CoverageJudge | null;
  readonly acs: readonly CoverageCriterion[];
}

/** One domain's requirements. */
export interface CoverageDomain {
  readonly domain: string;
  readonly requirements: readonly CoverageRequirement[];
}

/**
 * One branch's coverage: the requirements judged on it, and the trust line of that branch.
 *
 * `target` is null for the requirements no landing has judged yet, which belong to no branch and
 * are therefore trusted by none.
 */
export interface CoverageSection {
  readonly target: string | null;
  readonly trust: TrustView | null;
  readonly domains: readonly CoverageDomain[];
}

/** One repository's coverage, one section per branch its requirements were judged on. */
export interface CoverageRepo {
  readonly repo: string;
  readonly targets: readonly CoverageSection[];
}

/** Every repository the command is about. */
export interface CoverageView {
  readonly project: string | null;
  readonly repos: readonly CoverageRepo[];
}

/** One run's evidence, as the view reads it. */
interface RunFacts {
  /** Each check's per-test results, by check name. */
  readonly tests: ReadonlyMap<string, readonly StoredTest[]>;
  /** Each check's result, by check name. */
  readonly results: ReadonlyMap<string, string>;
}

/** The run one requirement is judged from, and the landing it came with. */
interface Judged {
  readonly run_id: string;
  readonly target: string;
  readonly at: string;
  readonly task: string;
  readonly landing: string;
}

function text(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}

/** The requirement ids one task row cites, as it stored them. */
function citedOf(value: unknown): readonly string[] {
  if (typeof value !== 'string' || value === '') return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

/** The Verify pointers one criterion's row holds. */
function pointersOf(verify: string): readonly string[] {
  return verify
    .split(';')
    .map((pointer) => pointer.trim())
    .filter((pointer) => pointer !== '');
}

/** True when a pointer names a test id, which any check that reported it may prove. */
function namesTest(pointer: string): boolean {
  return /^T-[A-Z0-9-]+$/.test(pointer);
}

/**
 * The checks a criterion's pointers let prove it: any check, the ones it names, or none.
 *
 * `auto` and a pointer naming a test id both leave it to whichever check reported the test, and
 * they answer before a `check:` pointer does, because the result is then worth more than the
 * narrowing. A criterion left with no check is one a person proves, or one nothing proves.
 */
function candidates(pointers: readonly string[]): { readonly any: boolean; readonly names: readonly string[] } {
  if (pointers.includes('auto') || pointers.some(namesTest)) return { any: true, names: [] };
  const names: string[] = [];
  for (const pointer of pointers) {
    if (!pointer.startsWith('check:')) continue;
    const name = pointer.slice('check:'.length).trim();
    if (name !== '' && !names.includes(name)) names.push(name);
  }
  return { any: false, names };
}

/** True when a pointer asks for a step a person takes, rather than a check's result. */
function provenByHand(pointers: readonly string[]): boolean {
  return pointers.includes('manual') || pointers.some((pointer) => pointer.startsWith('exit'));
}

/** The five states of one criterion, from the run that judged it and the pointers it declares. */
function stateOf(pointers: readonly string[], linked: readonly StoredTest[], facts: RunFacts | null): CoverageState {
  const hand = provenByHand(pointers);
  const allowed = candidates(pointers);
  if (facts === null) {
    // No landing has judged the criterion: a step a person takes is still theirs to take.
    return pointers.length > 0 && hand && !allowed.any && allowed.names.length === 0 ? 'manual' : 'no test';
  }
  if (linked.some((test) => test.state === 'failed')) return 'failed';
  if (linked.some((test) => test.state === 'passed')) return 'covered';
  if (linked.some((test) => test.state === 'skipped')) return 'not run';
  // A pointer that writes nothing names no test, so no result of the run can cover the criterion.
  if (pointers.length === 0) return 'no test';
  if (hand && !allowed.any && allowed.names.length === 0) return 'manual';
  const names = allowed.any ? [...facts.results.keys()] : allowed.names.filter((name) => facts.results.has(name));
  const ran = names.map((name) => facts.results.get(name) ?? '');
  if (ran.length > 0 && ran.every((result) => result === 'NOT_RUN' || result === 'INCONCLUSIVE')) return 'not run';
  return 'no test';
}

/** One run's per-test results and check results, read from its evidence. */
function factsOf(db: DatabaseSync, blobs: BlobStore, runId: string, cache: Map<string, RunFacts>): RunFacts {
  const known = cache.get(runId);
  if (known !== undefined) return known;
  const rows = db
    .prepare('SELECT check_name, result, tests_blob FROM evidence WHERE run_id = ? ORDER BY rowid')
    .all(runId) as Array<Record<string, unknown>>;
  const tests = new Map<string, StoredTest[]>();
  const results = new Map<string, string>();
  for (const row of rows) {
    const name = row['check_name'];
    if (name === null || name === undefined) continue;
    const check = String(name);
    results.set(check, text(row['result']));
    const digest = row['tests_blob'];
    if (digest === null || digest === undefined) continue;
    try {
      const parsed: unknown = JSON.parse(Buffer.from(blobs.get(String(digest))).toString('utf8'));
      if (!Array.isArray(parsed)) continue;
      tests.set(
        check,
        parsed.filter(
          (entry): entry is StoredTest =>
            entry !== null &&
            typeof entry === 'object' &&
            typeof (entry as StoredTest).name === 'string' &&
            typeof (entry as StoredTest).state === 'string' &&
            Array.isArray((entry as StoredTest).acs),
        ),
      );
    } catch {
      // A per-test record that cannot be read says nothing about the tests it held, so nothing
      // is claimed for them: the criterion keeps whatever the rest of the run says.
    }
  }
  const facts: RunFacts = { tests, results };
  cache.set(runId, facts);
  return facts;
}

/**
 * The branch each landing moved, as the landing's own event recorded it.
 *
 * A pull request may be retargeted after it merged, and its row then names the new branch; the
 * event written when the landing was recognised names the one it landed on, so that is what a
 * state is attributed to. A landing whose event the chain no longer holds falls back to the
 * branch the pull request names.
 */
function landingTargets(db: DatabaseSync, repoId: string): Map<string, string> {
  const rows = db
    .prepare("SELECT data_json FROM events WHERE type = 'landing.recognised' ORDER BY seq")
    .all() as Array<Record<string, unknown>>;
  const targets = new Map<string, string>();
  for (const row of rows) {
    try {
      const parsed: unknown = JSON.parse(text(row['data_json']));
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const data = parsed as Record<string, unknown>;
      if (text(data['repo']) !== repoId) continue;
      const sha = text(data['merge_commit_sha']);
      if (sha === '') continue;
      // A later event for the same commit is a later word on the same landing, so it wins.
      targets.set(sha, text(data['target']));
    } catch {
      // A row the chain would already report; the pull request's own branch is the fallback.
    }
  }
  return targets;
}

/**
 * The run each requirement is judged from: the run its newest verified landing compared with.
 *
 * The landing records the merge tree it was compared against, and the run it compared is the one
 * that built that tree. Joining on the head or on the newest verified run would answer about work
 * that never landed: a verified run of a head the owner later replaced is not the run the landing
 * used, and the run of an accepted review is not one that ended `verified` at all. A run created
 * after the merge cannot join here, because its own judgement is what makes the landing unverified
 * and its tree is then not the one recorded as verified. Two runs that built the same tree judged
 * the same content, so the newest of them is the one read.
 */
function judgedByRequirement(db: DatabaseSync, repoId: string): Map<string, Judged> {
  const targets = landingTargets(db, repoId);
  const rows = db
    .prepare(
      `SELECT l.created_at AS landing_at, l.merge_commit_sha AS merge_commit_sha, p.target AS pull_target,
              t.req_ids_json AS req_ids, t.key AS task_key, r.id AS run_id
         FROM landings l
         JOIN managed_prs p ON p.id = l.pr_id
         JOIN tasks t ON t.id = p.task_id
         JOIN runs r ON r.pr_id = p.id AND r.state = 'done' AND r.merge_tree = l.verified_tree
        WHERE t.repo_id = ? AND l.verdict = 'verified'
        ORDER BY l.created_at DESC, r.created_at DESC, r.rowid DESC`,
    )
    .all(repoId) as Array<Record<string, unknown>>;
  const judged = new Map<string, Judged>();
  for (const row of rows) {
    const merge = text(row['merge_commit_sha']);
    const entry: Judged = {
      run_id: text(row['run_id']),
      target: targets.get(merge) ?? text(row['pull_target']),
      at: text(row['landing_at']),
      task: text(row['task_key']),
      landing: merge,
    };
    for (const id of citedOf(row['req_ids'])) if (!judged.has(id)) judged.set(id, entry);
  }
  return judged;
}

/** Each check's `proves` line, as the approved config wrote it. */
function provesOf(config: Readonly<Record<string, ConfigCheck>>, names: readonly string[]): readonly string[] {
  const lines: string[] = [];
  for (const name of names) {
    const check = config[name];
    if (check === undefined) continue;
    if (check.proves.trim() !== '' && !lines.includes(check.proves)) lines.push(check.proves);
  }
  return lines;
}

/** One repository's coverage, or undefined when the repo is not registered. */
function coverageOfRepo(
  db: DatabaseSync,
  blobs: BlobStore,
  repoId: string,
  pending: ReadonlySet<string>,
): CoverageRepo | null {
  const repo = db
    .prepare('SELECT gh_owner, gh_name FROM repos WHERE id = ?')
    .get(repoId) as Record<string, unknown> | undefined;
  if (repo === undefined) return null;

  const requirements = approvedRequirements(db, repoId);
  const judged = judgedByRequirement(db, repoId);
  let config: Readonly<Record<string, ConfigCheck>> = {};
  try {
    config = approvedConfig(db, { blobs }, repoId)?.config.checks ?? {};
  } catch {
    // A config version that cannot be read names no check: the states are still read from the
    // evidence, and only the one-line "proves" beside them is missing.
  }

  const cache = new Map<string, RunFacts>();
  // One group per branch a requirement was judged on, and a last one for the rest.
  const sections = new Map<string, CoverageRequirement[]>();
  for (const requirement of requirements) {
    const judge = judged.get(requirement.id);
    const facts = judge === undefined ? null : factsOf(db, blobs, judge.run_id, cache);
    const all = facts === null ? [] : [...facts.tests.values()].flat();
    const acs: CoverageCriterion[] = requirement.acs.map((ac) => {
      const pointers = pointersOf(ac.verify);
      const linked = all.filter((test) => test.acs.includes(ac.id));
      const state = stateOf(pointers, linked, facts);
      const consulted = new Set<string>();
      for (const [name, tests] of facts?.tests ?? []) {
        if (tests.some((test) => test.acs.includes(ac.id))) consulted.add(name);
      }
      if (consulted.size === 0) for (const name of candidates(pointers).names) consulted.add(name);
      return {
        id: ac.id,
        text: ac.text,
        state,
        proves: provesOf(config, [...consulted].sort()),
        not_reverified: pending.has(requirement.id),
      };
    });
    const requirementView: CoverageRequirement = {
      id: requirement.id,
      title: requirement.title,
      domain: requirement.domain,
      state: worstState(acs.map((ac) => ac.state)),
      not_reverified: pending.has(requirement.id),
      judged:
        judge === undefined
          ? null
          : { task: judge.task, landing: judge.landing, target: judge.target, at: judge.at },
      acs,
    };
    const key = judge?.target ?? '';
    const list = sections.get(key) ?? [];
    list.push(requirementView);
    sections.set(key, list);
  }

  const ordered = [...sections.entries()].sort(([left], [right]) => {
    // The requirements no landing judged come last: they belong to no branch.
    if (left === right) return 0;
    if (left === '') return 1;
    if (right === '') return -1;
    return left < right ? -1 : 1;
  });
  return {
    repo: `${text(repo['gh_owner'])}/${text(repo['gh_name'])}`,
    targets: ordered.map(([target, list]) => {
      const byDomain = new Map<string, CoverageRequirement[]>();
      for (const requirement of list) {
        const domain = requirement.domain ?? 'no domain';
        const found = byDomain.get(domain) ?? [];
        found.push(requirement);
        byDomain.set(domain, found);
      }
      const domains = [...byDomain.entries()]
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([domain, found]) => ({ domain, requirements: found }));
      return {
        target: target === '' ? null : target,
        trust: target === '' ? null : { target, ...trustOf(db, repoId, target) },
        domains,
      };
    }),
  };
}

/**
 * The coverage of the repositories named.
 *
 * `project` is only a name for the answer: the repositories are the ones the caller resolved, so
 * a project with several repos answers one section per repo rather than one blended number.
 */
export function coverageFor(
  db: DatabaseSync,
  env: DecisionEnv,
  options: { readonly repoIds: readonly string[]; readonly project?: string | null | undefined },
): CoverageView {
  const blobs = env.blobs ?? createBlobStore('blobs');
  const repos = options.repoIds
    .map((repoId) => {
      const pending = new Set(notReverifiedRequirements(db, repoId));
      return coverageOfRepo(db, blobs, repoId, pending);
    })
    .filter((repo): repo is CoverageRepo => repo !== null);
  return { project: options.project ?? null, repos };
}
