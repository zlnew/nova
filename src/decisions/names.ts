/**
 * How a decision operation is spelled on the wire and in a tool call.
 *
 * A harness names a tool the way its own conventions write one — dotted, underscored, with or
 * without the `nova` prefix a server is registered under — while the API names an operation
 * `<noun>.<verb>`. Both sides normalise through here, so the spellings meet in one name and
 * nothing in the tool layer has to carry a copy of the operations a service decides.
 */

/** Preparing an owner decision. */
export const DECISION_PREPARE = 'decision.prepare';

/** Committing an owner decision. */
export const DECISION_COMMIT = 'decision.commit';

/** The decision operations themselves; naming one is still an owner attempt. */
export const DECISION_OPS: readonly string[] = [DECISION_PREPARE, DECISION_COMMIT];

/** An operation name: `<noun>.<verb>`, lowercase, dot-separated. */
const OP_NAME = /^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*)+$/;

/** The longest operation name a tool call may spell before it is refused unread. */
export const MAX_OPERATION_NAME = 128;

/**
 * The operation a tool or client name spells, or undefined when it spells none.
 *
 * Trimming, case, underscores and a leading `nova` are the differences a harness introduces
 * around the same name; a name that is not `<noun>.<verb>` afterwards names no operation at
 * all. The result is only a candidate: whether the service decides it is answered there.
 */
export function normalizeOperationName(raw: string): string | undefined {
  const name = raw.trim().toLowerCase();
  if (name.length === 0 || name.length > MAX_OPERATION_NAME) return undefined;
  const unprefixed = name.startsWith('nova_') || name.startsWith('nova.') ? name.slice('nova_'.length) : name;
  const dotted = unprefixed.replaceAll('_', '.');
  return OP_NAME.test(dotted) ? dotted : undefined;
}
