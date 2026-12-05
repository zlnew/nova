/**
 * A decision made in the web UI.
 *
 * The page itself decides nothing: it hands back the challenge it was rendered for and the
 * passphrase the owner typed. Three things are checked before the decision is written — a
 * same-origin request, a token that names an open challenge, and the passphrase — and the
 * check order matters. The lockout is read before the passphrase is verified, so a locked UI
 * costs no hashing; a wrong passphrase is recorded before the refusal leaves, so the attempt
 * survives the error; and the commit runs through the same machinery the terminal route uses,
 * so what the owner was shown is rebuilt and compared.
 *
 * A wrong passphrase is recorded as the instant of the attempt, never as the attempt's text.
 */
import type { DatabaseSync } from 'node:sqlite';
import { decisionRefusedError, refusedError } from '../core/errors.ts';
import { appendEvent } from '../core/events.ts';
import { withTx } from '../store/db.ts';
import { challengeTarget, commitDecision, type CommittedPayload } from '../decisions/challenge.ts';
import type { DecisionEnv, DecisionKinds } from '../decisions/kinds.ts';
import type { ServiceLogger } from '../service/log.ts';
import { lockoutOf, readSecret, recordFailedAttempt, verifyPassphrase } from './passphrase.ts';

export interface UiDecisionRequest {
  /** The per-page token: the challenge whose form was posted. */
  readonly token: string;
  readonly passphrase: string;
  readonly note: string | undefined;
  readonly now: Date;
}

export interface UiDecisionDeps {
  readonly db: DatabaseSync;
  readonly kinds: DecisionKinds;
  readonly log: ServiceLogger;
  /** What a decision kind may reach beside the database; the same for both routes. */
  readonly env: DecisionEnv;
}

/** Why a UI decision attempt was refused, for the record it leaves. */
type AttemptReason = 'wrong' | 'locked';

/** Writes one refused attempt to the chain and the log: never the passphrase, only the fact. */
function recordAttempt(deps: UiDecisionDeps, request: UiDecisionRequest, reason: AttemptReason, recorded: number): void {
  const target = challengeTarget(deps.db, request.token);
  const subject = target?.subject ?? '';
  const kind = target?.kind ?? '';
  const at = request.now.toISOString();

  withTx(deps.db, (tx) => {
    appendEvent(tx, {
      actor: 'owner',
      route: 'ui',
      type: 'ui.passphrase.rejected',
      subject,
      data: { reason, kind, challenge_id: request.token, recorded },
      at,
      now: request.now,
    });
  });

  deps.log.write({
    level: 'warn',
    event: 'ui.passphrase.rejected',
    reason,
    kind,
    subject,
    challenge_id: request.token,
    recorded,
  });
}

/**
 * Checks a posted decision and commits it, or refuses it and says why.
 *
 * Throws the same errors the terminal route throws, so the listener answers one shape.
 */
export function submitUiDecision(deps: UiDecisionDeps, request: UiDecisionRequest): CommittedPayload {
  const secret = readSecret(deps.db);
  if (secret === undefined) {
    throw refusedError(
      'No passphrase is set, so the UI cannot record a decision.',
      'Set one in an interactive terminal: "nova passphrase set".',
    );
  }

  const lockout = lockoutOf(secret, request.now);
  if (lockout.locked) {
    recordAttempt(deps, request, 'locked', lockout.recent);
    throw decisionRefusedError(
      `UI decisions are locked until ${String(lockout.until)} after ${lockout.recent} wrong passphrases.`,
      'Wait for the lockout to end, or reset the passphrase in your terminal: "nova passphrase reset".',
    );
  }

  if (!verifyPassphrase(secret, request.passphrase)) {
    const recorded = withTx(deps.db, (tx) => recordFailedAttempt(tx, request.now).recent);
    recordAttempt(deps, request, 'wrong', recorded);
    throw decisionRefusedError(
      'That is not the passphrase that was set.',
      'Type the passphrase from the terminal where it was set; a forgotten one is reset there.',
    );
  }

  return commitDecision(
    deps.kinds,
    deps.db,
    { challenge_id: request.token, route: 'ui', note: request.note, now: request.now },
    deps.env,
  );
}
