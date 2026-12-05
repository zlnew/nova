/**
 * The core layer's error surface.
 *
 * Nothing under `core/` prints, exits or touches the process: every failure is
 * a `NovaError` carrying a canonical code and the exit code it maps to.
 * Re-exporting the store class keeps one error identity across all layers.
 */
import { NovaError, type NovaErrorCode } from '../store/errors.ts';

export { NovaError, EXIT_CODES, isNovaError, toNovaError } from '../store/errors.ts';
export type { ExitCode, NovaErrorCode, NovaErrorEnvelope, NovaErrorOptions } from '../store/errors.ts';

/** The codes a command may finish with. */
export const USAGE = 'USAGE' as const;
export const NOT_FOUND = 'NOT_FOUND' as const;
export const REFUSED = 'REFUSED' as const;
export const CONFLICT = 'CONFLICT' as const;
export const SERVICE = 'SERVICE' as const;
export const DECISION_REFUSED = 'DECISION_REFUSED' as const;
export const INTERNAL = 'INTERNAL' as const;

/** Every canonical code, in exit-code order. */
export const ERROR_CODES = [INTERNAL, USAGE, NOT_FOUND, REFUSED, CONFLICT, SERVICE, DECISION_REFUSED] as const;

function fail(code: NovaErrorCode, message: string, hint?: string): NovaError {
  return hint === undefined ? new NovaError(code, message) : new NovaError(code, message, { hint });
}

/** Unknown command, unknown flag, or a missing argument; exit 2. */
export function usageError(message: string, hint?: string): NovaError {
  return fail(USAGE, message, hint);
}

/** The named record does not exist; exit 3. */
export function notFoundError(message: string, hint?: string): NovaError {
  return fail(NOT_FOUND, message, hint);
}

/** Invalid input, wrong state, a lost lease, or a rule that refuses; exit 4. */
export function refusedError(message: string, hint?: string): NovaError {
  return fail(REFUSED, message, hint);
}

/** A concurrent change won the race; exit 4. */
export function conflictError(message: string, hint?: string): NovaError {
  return fail(CONFLICT, message, hint);
}

/** The service is not running, or is already running; exit 5. */
export function serviceError(message: string, hint?: string): NovaError {
  return fail(SERVICE, message, hint);
}

/** An owner decision was refused; exit 6. */
export function decisionRefusedError(message: string, hint?: string): NovaError {
  return fail(DECISION_REFUSED, message, hint);
}

/** A bug or an unexpected environment failure; exit 1. */
export function internalError(message: string, hint?: string): NovaError {
  return fail(INTERNAL, message, hint);
}
