/**
 * The branches one repository is watched at, and the tip each of them started from.
 *
 * A branch is watched while something live names it: the source and target of a task that is
 * not COMPLETED or CANCELLED, the source and target of every open managed pull request, and
 * every branch an approved rule's target glob names (FR-609). The set is computed from the rows
 * the service already keeps, so it changes when the work does, without a registry of its own.
 *
 * A task's source branch starts at the tip the task recorded when it was created (`source_base`),
 * or at "it did not exist"; that is what makes the first push of a branch someone else made
 * outside work rather than the baseline (FR-609.4). Every other branch starts at whatever tip it
 * held when it was first watched, which is why a branch nobody has compared before leaves
 * nothing to report on the cycle that first sees it.
 *
 * A stored `branch_tips` row is the last tip the watch compared, so a branch seen in one cycle is
 * compared from there in the next rather than walked from its creation every time.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { Config } from '../config/model.ts';
import { globMatches } from '../config/rules.ts';

/** The task states whose branches are still live. */
const LIVE_TASK_STATES = "('COMPLETED', 'CANCELLED')";

/** One branch the watch compares, with what says where it started. */
export interface Watch {
  readonly branch: string;
  /**
   * The tip the branch is compared from, or null when it did not exist and anything it holds
   * now is a change nobody in Nova made.
   */
  readonly baseline: string | null;
  /** True when the baseline is the create-time tip of a task's source branch (FR-609.4). */
  readonly fromCreation: boolean;
  /** The targets of the open pull requests this branch is the source of, for a clean update. */
  readonly prTargets: readonly string[];
  /** The branches this one lands into, whose tips an absent baseline is measured against. */
  readonly targets: readonly string[];
}

/** What the watch needs: the repo, the tips the remote reported, and what the config names. */
export interface WatchInput {
  readonly db: DatabaseSync;
  readonly repoId: string;
  readonly heads: ReadonlyMap<string, string>;
  /** The approved config, when one binds: its rules say which targets are watched. */
  readonly config?: Config | undefined;
}

/** The last tip the watch compared for one branch. */
function storedTips(db: DatabaseSync, repoId: string): Map<string, string> {
  const rows = db.prepare('SELECT branch, sha FROM branch_tips WHERE repo_id = ?').all(repoId) as Array<
    Record<string, unknown>
  >;
  const tips = new Map<string, string>();
  for (const row of rows) tips.set(String(row['branch']), String(row['sha']));
  return tips;
}

/** The source branch of every live task, with the tip it recorded when it was created. */
function taskBranches(
  db: DatabaseSync,
  repoId: string,
): Array<{ readonly branch: string; readonly base: string | null; readonly target: string }> {
  const rows = db
    .prepare(
      `SELECT source, source_base, target FROM tasks
        WHERE repo_id = ? AND state NOT IN ${LIVE_TASK_STATES}
        ORDER BY created_at, id`,
    )
    .all(repoId) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    branch: String(row['source']),
    base: row['source_base'] === null || row['source_base'] === undefined ? null : String(row['source_base']),
    target: String(row['target']),
  }));
}

/** The source and target of every open managed pull request. */
function pullBranches(
  db: DatabaseSync,
  repoId: string,
): Array<{ readonly source: string; readonly target: string }> {
  const rows = db
    .prepare(
      `SELECT source, target FROM managed_prs
        WHERE repo_id = ? AND state NOT IN ('closed', 'merged')
        ORDER BY created_at, id`,
    )
    .all(repoId) as Array<Record<string, unknown>>;
  return rows.map((row) => ({ source: String(row['source']), target: String(row['target']) }));
}

/** Every head an approved rule's target globs name. */
function ruleTargets(config: Config | undefined, heads: ReadonlyMap<string, string>): string[] {
  if (config === undefined) return [];
  const globs = config.rules.flatMap((rule) => rule.target);
  if (globs.length === 0) return [];
  return [...heads.keys()].filter((branch) => globs.some((glob) => globMatches(glob, branch))).sort();
}

/**
 * True when a repository has a branch the watch could compare: a live task, an open pull request,
 * or an approved rule that names a target.
 *
 * A repository with none of them has nothing to walk, so the cycle that still asks its remote
 * spends a round trip on every idle minute of every repository the owner ever registered. The
 * cheap read here is what keeps an idle machine from paying for a repository nobody works in.
 */
export function hasLiveBranches(db: DatabaseSync, repoId: string, config: Config | undefined): boolean {
  if (config !== undefined && config.rules.some((rule) => rule.target.length > 0)) return true;
  const task = db
    .prepare(`SELECT 1 AS found FROM tasks WHERE repo_id = ? AND state NOT IN ${LIVE_TASK_STATES} LIMIT 1`)
    .get(repoId);
  if (task !== undefined) return true;
  const pull = db
    .prepare("SELECT 1 AS found FROM managed_prs WHERE repo_id = ? AND state NOT IN ('closed', 'merged') LIMIT 1")
    .get(repoId);
  return pull !== undefined;
}

/**
 * Every branch this repository is watched at, each with the tip it is compared from.
 *
 * A branch that appears twice is one entry: a task's create-time tip wins, because that is the
 * tip the owner's work started from and the one FR-609.4 names, and a later watch of the same
 * branch only adds targets to it.
 */
export function watchList(input: WatchInput): Watch[] {
  const { db, repoId, heads } = input;
  const stored = storedTips(db, repoId);

  const entries = new Map<string, { baseline: string | null; fromCreation: boolean; targets: string[]; prs: string[] }>();
  const entryOf = (branch: string) => {
    const found = entries.get(branch);
    if (found !== undefined) return found;
    const created = { baseline: null as string | null, fromCreation: false, targets: [] as string[], prs: [] as string[] };
    entries.set(branch, created);
    return created;
  };

  for (const task of taskBranches(db, repoId)) {
    const source = entryOf(task.branch);
    source.baseline = task.base;
    source.fromCreation = true;
    if (!source.targets.includes(task.target)) source.targets.push(task.target);
    const target = entryOf(task.target);
    if (!target.targets.includes(task.target)) target.targets.push(task.target);
  }

  for (const pull of pullBranches(db, repoId)) {
    const source = entryOf(pull.source);
    if (!source.prs.includes(pull.target)) source.prs.push(pull.target);
    if (!source.targets.includes(pull.target)) source.targets.push(pull.target);
    const target = entryOf(pull.target);
    if (!target.targets.includes(pull.target)) target.targets.push(pull.target);
  }

  for (const branch of ruleTargets(input.config, heads)) {
    const target = entryOf(branch);
    if (!target.targets.includes(branch)) target.targets.push(branch);
  }

  const watches: Watch[] = [];
  for (const [branch, found] of entries) {
    const storedTip = stored.get(branch);
    let baseline: string | null;
    if (storedTip !== undefined) baseline = storedTip;
    else if (found.fromCreation) baseline = found.baseline;
    else baseline = heads.get(branch) ?? null;
    watches.push({
      branch,
      baseline,
      fromCreation: found.fromCreation,
      prTargets: found.prs,
      targets: found.targets,
    });
  }
  return watches;
}
