/**
 * A decision made in the web UI.
 *
 * The page itself decides nothing: it hands back the challenge it was rendered for and the
 * passphrase the owner typed. Three things are checked before the decision is written — a
 * same-origin request, a token that names an open challenge, and the passphrase — and the
 * check order matters. The lockout is read before the passphrase is verified, so a locked UI
 * costs no hashing; a wrong passphrase and the event that explains it are recorded in one
 * transaction before the refusal leaves, so the attempt survives the error with its record; and
 * the commit runs through the same machinery the terminal route uses, so what the owner was shown
 * is rebuilt and compared.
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
import { judgePassphrase, type PassphraseRefusal } from './passphrase.ts';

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
type AttemptReason = PassphraseRefusal;

/**
 * Appends one refusal event to the caller's transaction: the fact, never the typed text.
 *
 * `judgePassphrase` calls this beside the strike it records, so a stop between the two cannot
 * leave a count the chain never recorded (NFR-03.4). It takes the caller's transaction for the
 * same reason the terminal route does.
 */
function appendAttemptEvent(
  tx: DatabaseSync,
  request: UiDecisionRequest,
  reason: AttemptReason,
  recorded: number,
): void {
  const target = challengeTarget(tx, request.token);
  appendEvent(tx, {
    actor: 'owner',
    route: 'ui',
    type: 'ui.passphrase.rejected',
    subject: target?.subject ?? '',
    data: { reason, kind: target?.kind ?? '', challenge_id: request.token, recorded },
    at: request.now.toISOString(),
    now: request.now,
  });
}

/** Writes the log line for a refusal, outside the transaction that recorded it. */
function logAttempt(deps: UiDecisionDeps, request: UiDecisionRequest, reason: AttemptReason, recorded: number): void {
  const target = challengeTarget(deps.db, request.token);
  deps.log.write({
    level: 'warn',
    event: 'ui.passphrase.rejected',
    reason,
    kind: target?.kind ?? '',
    subject: target?.subject ?? '',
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
  const verdict = judgePassphrase(deps.db, request.passphrase, request.now, (tx, attempt) => {
    appendAttemptEvent(tx, request, 'wrong', attempt.recent);
  });
  if (!verdict.accepted) {
    // An unset or a locked passphrase wrote no strike, so its event stands alone. Every
    // refusal — including those two — is logged, as it is on the terminal route.
    if (verdict.reason !== 'wrong' && challengeTarget(deps.db, request.token) !== undefined) {
      withTx(deps.db, (tx) => {
        appendAttemptEvent(tx, request, verdict.reason, verdict.recorded);
      });
    }
    logAttempt(deps, request, verdict.reason, verdict.recorded);
    if (verdict.reason === 'unset') {
      throw refusedError(
        'No passphrase is set, so the UI cannot record a decision.',
        'Set one in an interactive terminal: "nova passphrase set".',
      );
    }
    if (verdict.reason === 'locked') {
      throw decisionRefusedError(
        `UI decisions are locked until ${String(verdict.until)} after ${verdict.recorded} wrong passphrases.`,
        'Wait for the lockout to end, or reset the passphrase in your terminal: "nova passphrase reset".',
      );
    }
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
