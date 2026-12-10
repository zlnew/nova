/**
 * The registry of owner-decidable kinds.
 *
 * A kind is one thing the owner alone may decide: approving a spec version, granting a
 * waiver, resuming merges into a target. The prepare/commit machinery is the same for all of
 * them, so a kind supplies only two functions:
 *
 * - `facts` is everything the owner needs in order to decide, built from the live database.
 *   It is called twice: once to prepare the challenge, and again at commit. Anything that
 *   moved in between makes the two disagree, and the decision is refused.
 * - `effect` is what committing changes. It runs inside the decision's transaction, so the
 *   decision row, the effect and the event are all-or-nothing.
 *
 * Both take the database the transaction is holding, never the service context: a kind cannot
 * reach the clock, the log or the network, and cannot do work after the commit.
 */
import type { DatabaseSync } from 'node:sqlite';
import { internalError } from '../core/errors.ts';
import type { BlobStore } from '../store/blobs.ts';
import { isOpName } from '../service/ops.ts';
import { restoreRecordKind } from '../audit/restore.ts';
import { configApproveKind } from '../config/kind.ts';
import { outsideAckKind } from '../poller/kind.ts';
import { targetPauseKind, targetResumeKind } from '../registry/decision.ts';
import { passphraseResetKind } from '../ui/passphrase.ts';
import { specApproveKind } from '../specs/kind.ts';
import { prOpenKind } from '../nontask/kind.ts';
import { taskApproveKind, taskCancelKind, taskReviewKind, taskUnblockKind } from '../tasks/kind.ts';
import { waiverGrantKind, waiverRevokeKind } from '../waivers/kind.ts';

/** An object of JSON values: what a shown document and an input are made of. */
export type DecisionValues = Record<string, unknown>;

/**
 * What the machinery hands a kind beside the database: the durable store the service owns.
 *
 * A kind that only reads rows ignores it. A kind whose facts or effect need the approved
 * bytes of a file takes `blobs`, and says so by refusing when it was called without one; the
 * machinery never reaches for a directory itself.
 */
export interface DecisionEnv {
  readonly blobs?: BlobStore | undefined;
}

/** How a decision was made. These are the only two routes. */
export type DecisionRoute = 'ui' | 'terminal';

/** What the owner is shown, and the document the digest covers. */
export interface ShownDecision {
  readonly kind: string;
  readonly subject: string;
  readonly facts: DecisionValues;
}

/**
 * One decision as the machinery hands it to the kind that applies it.
 *
 * `facts` are the ones just rebuilt and compared with what was shown, so an effect acts on
 * exactly the document the owner saw, never on a re-read that could differ.
 */
export interface CommittedDecision {
  /** Row id of the decision, for whatever the effect records against it. */
  readonly id: string;
  readonly kind: string;
  readonly subject: string;
  readonly route: DecisionRoute;
  /** The digest of the shown document, first eight hex characters. */
  readonly digest: string;
  readonly note: string | undefined;
  readonly facts: DecisionValues;
  /** When the commit happened. */
  readonly at: Date;
}

export interface DecisionKind {
  /** `<noun>.<verb>`, the same name the API takes, such as `spec.approve`. */
  readonly name: string;
  /**
   * True when only an interactive terminal may commit it, as for a passphrase reset that
   * must never travel through the web UI.
   */
  readonly terminalOnly?: boolean;
  /**
   * Everything the owner is shown, rebuilt from the live database. Called at prepare and
   * again at commit; a difference between the two refuses the decision.
   */
  facts(db: DatabaseSync, subject: string, input: DecisionValues, env: DecisionEnv): DecisionValues;
  /**
   * Applies the decision. It is given the facts and never the prepare input, so it can act
   * only on what the owner was shown: put every value the effect needs into `facts`.
   * Runs in the commit transaction, after the decision row and before
   * its event; a throw leaves none of the three behind.
   */
  effect(db: DatabaseSync, decision: CommittedDecision, env: DecisionEnv): void;
}

export interface DecisionKinds {
  get(name: string): DecisionKind | undefined;
  /** Every registered name, sorted. */
  names(): string[];
  register(kind: DecisionKind): void;
}

/**
 * A registry of kinds. The service builds one at start, so a kind this build does not
 * register cannot be prepared at all.
 */
export function createDecisionKinds(initial: readonly DecisionKind[] = []): DecisionKinds {
  const registered = new Map<string, DecisionKind>();

  const registry: DecisionKinds = {
    get: (name) => registered.get(name),
    names: () => [...registered.keys()].sort(),
    register: (kind) => {
      if (!isOpName(kind.name)) {
        throw internalError(
          `"${kind.name}" is not a decision kind: a kind is <noun>.<verb>, lowercase and dot-separated.`,
          'Name it after the command that decides it, for example "spec.approve".',
        );
      }
      if (typeof kind.facts !== 'function' || typeof kind.effect !== 'function') {
        throw internalError(`Decision kind "${kind.name}" must supply facts and effect.`);
      }
      if (registered.has(kind.name)) {
        throw internalError(`Decision kind "${kind.name}" is registered twice.`);
      }
      registered.set(kind.name, kind);
    },
  };

  for (const kind of initial) registry.register(kind);
  return registry;
}

/**
 * The kinds a normal start serves. A kind is added here once the command that prepares it
 * exists; a kind that only tests need is passed to the service instead, never listed here.
 */
export const BUILT_IN_DECISION_KINDS: readonly DecisionKind[] = [
  configApproveKind,
  restoreRecordKind,
  outsideAckKind,
  passphraseResetKind,
  prOpenKind,
  specApproveKind,
  targetPauseKind,
  targetResumeKind,
  taskApproveKind,
  taskCancelKind,
  taskReviewKind,
  taskUnblockKind,
  waiverGrantKind,
  waiverRevokeKind,
];
