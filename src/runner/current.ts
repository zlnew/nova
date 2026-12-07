/**
 * Whether the evidence of a pull request still describes what the pull request is about.
 *
 * A run judges one head, merged with one target tip, against one approved spec set and one
 * approved config version, and what it recorded is only true while all four still hold. Anything
 * that moved makes the evidence stale (FR-408.1). Nova's own push of the merge result is not one
 * of those things: the run records what it published, and the head it makes is the head the run
 * already judged (FR-601.2).
 *
 * The question is asked of the newest finished run of the pull request, and the answer is what
 * the poll cycle acts on: a pull request whose evidence went stale while it is verified, waiting
 * for the owner or waiting for an approval is verified again, and one that is anywhere else keeps
 * its status and runs on current inputs at its next submission (FR-408.2, FR-604.1).
 *
 * A target tip the caller could not read says nothing: an unreachable host is not a target that
 * moved, and guessing one would post a status nobody asked for.
 */
import type { DatabaseSync } from 'node:sqlite';
import { approvedVersion } from '../config/approved.ts';
import { findRun, runOf, specDigests, type RunRow } from './queue.ts';

/** One pull request as the question needs it: what the row says its head is now. */
export interface CurrentPull {
  readonly id: string;
  readonly repo_id: string;
  readonly head_sha: string | null;
}

export interface CurrencyInput {
  readonly pr: CurrentPull;
  /** The newest finished run of the pull request. */
  readonly run: RunRow;
  /**
   * The target's tip as the remote holds it now, or null (or absent) when it could not be read.
   */
  readonly target_tip?: string | null | undefined;
}

/** What one run's evidence still holds, and every input that moved away from it. */
export interface Currency {
  readonly current: boolean;
  /** Every input that is no longer the one the run recorded, in the order the specs name them. */
  readonly stale: readonly string[];
  /** The same, as one line for a status: `the head and the target moved`. */
  readonly cause: string;
}

/** The same digests, or the difference between two sets of them. */
function digestsMatch(a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>): boolean {
  const left = Object.keys(a);
  if (left.length !== Object.keys(b).length) return false;
  return left.every((path) => b[path] === a[path]);
}

/** One line for a status, in the order the inputs are named. */
const WORDS: Readonly<Record<string, string>> = {
  head: 'the head moved',
  target: 'the target moved',
  specs: 'the approved specs changed',
  config: 'the approved config changed',
};

function describe(stale: readonly string[]): string {
  return stale.map((name) => WORDS[name] ?? name).join(' and ');
}

/**
 * Whether one run's evidence still describes the pull request, and why not when it does not.
 *
 * The head is compared with what the run published, which is the head itself when there was no
 * merge result to push, so the service's own push never reads as a head that moved.
 */
export function currencyOf(db: DatabaseSync, input: CurrencyInput): Currency {
  const stale: string[] = [];
  const shown = input.run.published ?? input.run.head;
  if (input.pr.head_sha !== shown) stale.push('head');

  const tip = input.target_tip ?? null;
  if (tip !== null && input.run.target_tip !== null && tip !== input.run.target_tip) stale.push('target');

  if (!digestsMatch(specDigests(db, input.pr.repo_id), input.run.spec_digests)) stale.push('specs');

  const approved = approvedVersion(db, input.pr.repo_id);
  if (approved === undefined || approved.digest !== input.run.config_digest) stale.push('config');

  return { current: stale.length === 0, stale, cause: describe(stale) };
}

/**
 * The newest run of one pull request whose verdict was written, or undefined when none was.
 *
 * A run that was interrupted or cancelled judged nothing, so it is not what a stale check is
 * about: the pull request is judged again by the run that takes the head after it.
 */
export function latestDoneRun(db: DatabaseSync, prId: string): RunRow | undefined {
  // The order is the order runs were queued in, which is what `rowid` records: a clock two runs
  // share, or a clock a test moves, must not decide which verdict is the newest one.
  const row = db
    .prepare("SELECT id FROM runs WHERE pr_id = ? AND state = 'done' ORDER BY rowid DESC LIMIT 1")
    .get(prId) as Record<string, unknown> | undefined;
  if (row === undefined) return undefined;
  return findRun(db, String(row['id'])) ?? runOf(row);
}
