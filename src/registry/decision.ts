/**
 * Pausing merges into a target, and lifting the pause.
 *
 * A target is one branch of one repo that an approved rule merges into. The owner may stop Nova
 * merging into it — a release branch that must stay still until someone says otherwise — and
 * lifting the pause is the same decision the other way. Both are owner decisions: they are shown
 * in the terminal with the repo, the branch and how many merges are waiting for it, and the digest
 * is typed back before anything changes.
 *
 * What the owner is shown is also what the digest covers, so a queue that moved between the
 * challenge and the commit refuses the decision instead of pausing a target the owner did not see.
 *
 * A pause touches nothing else: verification goes on, statuses are kept current, and every entry
 * of that target's queue stays where it is until the pause is lifted (FR-611.1).
 */
import type { DatabaseSync } from 'node:sqlite';
import { internalError, notFoundError, refusedError, usageError } from '../core/errors.ts';
import { appendEvent } from '../core/events.ts';
import type { CommittedDecision, DecisionEnv, DecisionKind, DecisionValues } from '../decisions/kinds.ts';


/** The two owner decisions of a target. */
export const TARGET_PAUSE_KIND = 'target.pause';
export const TARGET_RESUME_KIND = 'target.resume';

/** The repo columns the facts read. */
interface TargetRepoRow {
  readonly id: string;
  readonly local_path: string;
  readonly gh_owner: string;
  readonly gh_name: string;
}

/** One stored target, with the columns the shown document names. */
interface StoredTarget {
  readonly branch: string;
  readonly paused: boolean;
  /** Pull requests waiting to merge into it. */
  readonly queue: number;
}

/** One stored target, with the repo it belongs to. */
interface ShownTarget {
  readonly repo: TargetRepoRow;
  readonly target: StoredTarget;
}

/** One target row of one repo, read as the decisions name it. */
function targetRowOf(db: DatabaseSync, repoId: string, branch: string): StoredTarget | undefined {
  const row = db
    .prepare(
      `SELECT t.branch AS branch, t.paused AS paused,
              (SELECT COUNT(*) FROM merge_queue q
                WHERE q.repo_id = t.repo_id AND q.target = t.branch
                  AND q.state IN ('waiting', 'merging')) AS queue
         FROM targets t WHERE t.repo_id = ? AND t.branch = ?`,
    )
    .get(repoId, branch) as Record<string, unknown> | undefined;
  if (row === undefined) return undefined;
  return {
    branch: String(row['branch']),
    paused: Number(row['paused']) === 1,
    queue: Number(row['queue'] ?? 0),
  };
}

/** The repo id the prepare input carries, as `nova target pause` sends it. */
function repoIdOf(input: DecisionValues | undefined): string {
  const value = input?.['repo'];
  if (typeof value !== 'string' || value.trim() === '') {
    throw usageError(
      'A target decision needs the repo it is about.',
      'Pass "repo" as the repository id, as "nova target pause" does from inside the clone.',
    );
  }
  return value.trim();
}

function repoOf(db: DatabaseSync, repoId: string): TargetRepoRow {
  const row = db.prepare('SELECT id, local_path, gh_owner, gh_name FROM repos WHERE id = ?').get(repoId) as
    | Record<string, unknown>
    | undefined;
  if (row === undefined) {
    throw notFoundError(`No repo ${repoId}.`, 'List the registered repos with "nova repo list".');
  }
  return {
    id: String(row['id']),
    local_path: String(row['local_path']),
    gh_owner: String(row['gh_owner']),
    gh_name: String(row['gh_name']),
  };
}

/** The stored target one decision is about, or a refusal naming what to read first. */
function shownTarget(db: DatabaseSync, branch: string, input: DecisionValues | undefined): ShownTarget {
  const repo = repoOf(db, repoIdOf(input));
  const target = targetRowOf(db, repo.id, branch);
  if (target === undefined) {
    throw notFoundError(
      `No merge target "${branch}" in ${repo.gh_owner}/${repo.gh_name}.`,
      'A target is a branch an approved rule merges into; read them with "nova target list".',
    );
  }
  return { repo, target };
}

/** Everything both decisions show: the repo, the branch, and how much is waiting for it. */
function shownFacts(shown: ShownTarget): DecisionValues {
  return {
    repo: `${shown.repo.gh_owner}/${shown.repo.gh_name}`,
    repo_id: shown.repo.id,
    path: shown.repo.local_path,
    branch: shown.target.branch,
    paused: shown.target.paused,
    queue: shown.target.queue,
  };
}

/** Everything the owner is shown before pausing a target. */
export function pauseFacts(db: DatabaseSync, branch: string, input: DecisionValues | undefined, _env: DecisionEnv): DecisionValues {
  const shown = shownTarget(db, branch, input);
  if (shown.target.paused) {
    throw refusedError(
      `Merges into ${shown.target.branch} are already paused.`,
      'Lift the pause with "nova target resume <branch>".',
    );
  }
  return { ...shownFacts(shown), effect: 'no pull request is merged into this target until the pause is lifted; verification goes on' };
}

/** Everything the owner is shown before lifting a pause. */
export function resumeFacts(db: DatabaseSync, branch: string, input: DecisionValues | undefined, _env: DecisionEnv): DecisionValues {
  const shown = shownTarget(db, branch, input);
  if (!shown.target.paused) {
    throw refusedError(
      `Merges into ${shown.target.branch} are not paused.`,
      'Pause them with "nova target pause <branch>".',
    );
  }
  return { ...shownFacts(shown), effect: 'the merges waiting for this target go on in the order they joined the queue' };
}

/** Records the pause or its lifting, and the event that says the target moved. */
function applyPaused(db: DatabaseSync, decision: CommittedDecision, paused: boolean): void {
  const id = decision.facts['repo_id'];
  if (typeof id !== 'string' || id === '') {
    throw internalError('the decision does not name the repo it pauses', 'Prepare the decision again.');
  }
  const repo = repoOf(db, id);
  const found = db.prepare('SELECT paused FROM targets WHERE repo_id = ? AND branch = ?').get(repo.id, decision.subject) as
    | Record<string, unknown>
    | undefined;
  const before = found === undefined ? null : Number(found['paused']) === 1;
  if (before === null) {
    throw internalError(
      `The target "${decision.subject}" of ${repo.gh_owner}/${repo.gh_name} is gone.`,
      'Read the targets again and prepare the decision from what is there.',
    );
  }
  if (before === paused) return;

  db.prepare('UPDATE targets SET paused = ? WHERE repo_id = ? AND branch = ?').run(paused ? 1 : 0, repo.id, decision.subject);
  appendEvent(db, {
    actor: 'owner',
    route: decision.route,
    type: paused ? 'target.paused' : 'target.resumed',
    subject: decision.subject,
    data: {
      repo: `${repo.gh_owner}/${repo.gh_name}`,
      branch: decision.subject,
      queue: decision.facts['queue'] ?? null,
      decision_id: decision.id,
    },
    at: decision.at.toISOString(),
    now: decision.at,
  });
}

export const targetPauseKind: DecisionKind = {
  name: TARGET_PAUSE_KIND,
  facts: (db, subject, input, env) => pauseFacts(db, subject, input, env),
  effect: (db, decision) => applyPaused(db, decision, true),
};

export const targetResumeKind: DecisionKind = {
  name: TARGET_RESUME_KIND,
  facts: (db, subject, input, env) => resumeFacts(db, subject, input, env),
  effect: (db, decision) => applyPaused(db, decision, false),
};
