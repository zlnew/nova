/**
 * The owner's acknowledgement of outside work: one decision, and what it does not do (O9).
 *
 * A branch somebody else moved is a fact the owner has to see, and what they decide is only that
 * they have seen it. The row is marked acknowledged and listed no longer; no requirement becomes
 * re-verified, no task moves, no status is posted, and no evidence is written — acknowledging is
 * not verifying (FR-802.2). The requirements the change touched keep reading "not re-verified"
 * until a verified landing of a task citing them covers the same target.
 *
 * The facts are the change itself: the branch, the commits with their authors, the files, and the
 * requirements still waiting, so the digest the owner types covers exactly what they were shown.
 */
import type { DatabaseSync } from 'node:sqlite';
import { refusedError, usageError } from '../core/errors.ts';
import type { CommittedDecision, DecisionEnv, DecisionKind, DecisionValues } from '../decisions/kinds.ts';
import { OUTSIDE_ACK_KIND } from './names.ts';
import { applyOutsideAck, notReverifiedRequirements, outsideWorkById } from './outside.ts';

/** The repository an outside change hangs from, as a person writes it. */
function repoOf(db: DatabaseSync, repoId: string): string {
  const row = db.prepare('SELECT gh_owner, gh_name FROM repos WHERE id = ?').get(repoId) as
    | Record<string, unknown>
    | undefined;
  if (row === undefined) return repoId;
  return `${String(row['gh_owner'])}/${String(row['gh_name'])}`;
}

/** Everything the owner is shown before acknowledging one outside change. */
export function outsideAckFacts(
  db: DatabaseSync,
  subject: string,
  _input: DecisionValues | undefined,
  _env: DecisionEnv,
): DecisionValues {
  const id = subject.trim();
  if (id === '') {
    throw usageError(
      'Acknowledging outside work needs the id of the change.',
      'Run "nova outside list" to see the changes recorded, with their ids.',
    );
  }
  const entry = outsideWorkById(db, id);
  if (entry.ack_decision_id !== null) {
    throw refusedError(
      `Outside work ${entry.id} was already acknowledged by decision ${entry.ack_decision_id}.`,
      'Acknowledging it again would change nothing; run "nova outside list --open" to see what still waits.',
    );
  }
  return {
    id: entry.id,
    repo: repoOf(db, entry.repo_id),
    branch: entry.branch,
    kind: entry.kind,
    from: entry.from_sha,
    to: entry.to_sha,
    commits: entry.commits.map((commit) => ({ sha: commit.sha, author: commit.author, subject: commit.subject })),
    files: [...entry.files],
    requirements_touched: [...entry.touched],
    not_reverified: notReverifiedRequirements(db, entry.repo_id),
    effect: 'records that you have seen this change; nothing becomes verified by it',
  };
}

/** Records the acknowledgement, and nothing else. */
export function applyOutsideAckDecision(
  db: DatabaseSync,
  decision: CommittedDecision,
  _env: DecisionEnv,
): void {
  applyOutsideAck(db, decision.subject.trim(), decision.id, decision.at, decision.route);
}

/** The one owner decision outside work waits for. */
export const outsideAckKind: DecisionKind = {
  name: OUTSIDE_ACK_KIND,
  facts: (db, subject, input, env) => outsideAckFacts(db, subject, input, env),
  effect: (db, decision, env) => applyOutsideAckDecision(db, decision, env),
};
