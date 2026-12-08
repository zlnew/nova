/**
 * The owner's decision to let Nova open or adopt a pull request that is not a task (O11).
 *
 * A pull request Nova opens and keeps a `nova/verify` status on is one it may merge, so asking
 * for one whose rule names Nova is a decision, not a command (FR-602.2, FR-802 item 11). When the
 * rule names the owner, nobody's merge is at stake and any caller may ask.
 *
 * What the owner is shown is the repository, both branches, the rule that matched and — when a
 * pull request is being adopted rather than opened — its number (C§4). The effect writes the row
 * the rest of the service works from: GitHub is called afterwards, by a step whose every result is
 * idempotent, so a decision never leaves half a pull request behind.
 */
import type { DatabaseSync } from 'node:sqlite';
import { approvedConfig } from '../config/approved.ts';
import { matchRule } from '../config/rules.ts';
import { notFoundError, refusedError, usageError } from '../core/errors.ts';
import type { CommittedDecision, DecisionEnv, DecisionKind, DecisionValues } from '../decisions/kinds.ts';
import { insertManagedRow, liveRowForBranches, liveRowForNumber, nonTaskRepoOf, repoNameOf } from './manage.ts';
import { PR_OPEN_KIND } from './names.ts';

function requiredText(input: DecisionValues | undefined, field: string): string {
  const value = input?.[field];
  if (typeof value !== 'string' || value.trim() === '') {
    throw usageError(
      `This decision needs "${field}".`,
      field === 'repo' ? 'Pass the repository id, as "nova pr open" does from inside the clone.' : `Pass "${field}" as a branch name.`,
    );
  }
  return value.trim();
}

/** The pull request number, when the decision adopts one rather than opening one. */
function adoptedNumber(input: DecisionValues | undefined): number | null {
  const value = input?.['number'];
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw usageError('An adopted pull request is named by a whole number.', 'Pass the number GitHub gives the pull request.');
  }
  return value;
}

/** What the owner is shown, rebuilt from the store and the approved config at prepare and commit. */
function facts(db: DatabaseSync, _subject: string, input: DecisionValues | undefined, env: DecisionEnv): DecisionValues {
  const repoId = requiredText(input, 'repo');
  const repo = nonTaskRepoOf(db, repoId);
  if (repo === undefined) {
    throw notFoundError(`No repo ${repoId}.`, 'List the registered repos with "nova repo list".');
  }
  const source = requiredText(input, 'source');
  const target = requiredText(input, 'target');
  if (source === target) {
    throw refusedError(
      `"${source}" is its own target, so there is no pull request to manage.`,
      'Name two different branches, or adopt the pull request by its number.',
    );
  }

  const approved = approvedConfig(db, env, repoId);
  if (approved === undefined) {
    throw refusedError(
      `No config version is approved for ${repoNameOf(repo)}, so no rule says what this pull request gets.`,
      'Approve the working copy with "nova config approve".',
    );
  }
  const rule = matchRule(approved.config, source, target);
  const number = adoptedNumber(input);

  if (number === null) {
    const live = liveRowForBranches(db, repoId, source, target);
    if (live !== undefined) {
      throw refusedError(
        `${repoNameOf(repo)} already has a managed pull request for "${source}" -> "${target}".`,
        'Read it with "nova pr show", or let it finish before asking for another one.',
      );
    }
  } else {
    const live = liveRowForNumber(db, repoId, number);
    if (live !== undefined) {
      throw refusedError(
        `Pull request #${String(number)} is already managed${live.task_id === null ? '' : ' by a task'}.`,
        'Nova keeps one row for one pull request; nothing was changed.',
      );
    }
  }

  const facts: DecisionValues = {
    repo: repoNameOf(repo),
    repo_id: repoId,
    source,
    target,
    rule: {
      index: rule.rule_index,
      source: [...rule.source],
      target: [...rule.target],
      merger: rule.merger,
      profile: rule.profile,
      method: rule.method,
    },
    adopted: number !== null,
    effect:
      number === null
        ? `Nova opens a pull request from "${source}" to "${target}" and verifies it with profile ${rule.profile}; ${rule.merger === 'nova' ? 'the rule lets it merge' : 'the owner merges'}`
        : `Nova manages pull request #${String(number)} from "${source}" to "${target}" and verifies it with profile ${rule.profile}; ${rule.merger === 'nova' ? 'the rule lets it merge' : 'the owner merges'}`,
  };
  if (number !== null) facts['number'] = number;
  return facts;
}

/** The types the effect reads back from the facts the owner was shown. */
function valueOf<T>(facts: DecisionValues, field: string): T {
  return facts[field] as T;
}

/** Writes the row every later step works from, and the event that says it exists. */
function effect(db: DatabaseSync, decision: CommittedDecision): void {
  const repoId = valueOf<string>(decision.facts, 'repo_id');
  const source = valueOf<string>(decision.facts, 'source');
  const target = valueOf<string>(decision.facts, 'target');
  const rule = valueOf<{ index: number; source: readonly string[]; target: readonly string[]; merger: 'nova' | 'owner'; profile: string; method: 'merge' | 'squash' | 'rebase' | null }>(
    decision.facts,
    'rule',
  );
  const number = decision.facts['number'];
  const adopted = number !== undefined && number !== null;

  insertManagedRow(db, {
    repo_id: repoId,
    number: adopted ? Number(number) : null,
    source,
    target,
    rule: {
      rule_index: rule.index,
      source: rule.source,
      target: rule.target,
      merger: rule.merger,
      profile: rule.profile,
      method: rule.method,
    },
    adopted,
    decision_id: decision.id,
    head: null,
    actor: 'owner',
    route: decision.route,
    now: decision.at,
  });
}

export const prOpenKind: DecisionKind = {
  name: PR_OPEN_KIND,
  facts: (db, subject, input, env) => facts(db, subject, input, env),
  effect,
};
