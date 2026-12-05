/**
 * Typed errors for the store and core layers.
 *
 * Every failure a caller may need to act on is a `NovaError` carrying a stable
 * code and the process exit code that code maps to. The code table is the
 * error half of the service envelope; the CLI and the MCP server both print it
 * unchanged.
 */

/** Codes an operation may fail with. */
export type NovaErrorCode = 'USAGE' | 'NOT_FOUND' | 'REFUSED' | 'CONFLICT' | 'SERVICE' | 'DECISION_REFUSED' | 'INTERNAL';

/** Process exit codes that a finished command may return. */
export type ExitCode = (typeof EXIT_CODES)[NovaErrorCode];

/** Error code -> process exit code. */
export const EXIT_CODES = {
  USAGE: 2,
  NOT_FOUND: 3,
  REFUSED: 4,
  CONFLICT: 4,
  SERVICE: 5,
  DECISION_REFUSED: 6,
  INTERNAL: 1,
} as const;

export interface NovaErrorOptions {
  /** One-line remediation shown to the operator. Never part of `message`. */
  hint?: string;
  /** Original failure, kept for debugging and never serialized. */
  cause?: unknown;
}

/** Shape of the error payload inside a JSON envelope. */
export interface NovaErrorEnvelope {
  code: NovaErrorCode;
  message: string;
  hint?: string;
}

export class NovaError extends Error {
  readonly code: NovaErrorCode;
  readonly exitCode: ExitCode;
  readonly hint: string | undefined;

  constructor(code: NovaErrorCode, message: string, options: NovaErrorOptions = {}) {
    super(message);
    this.name = 'NovaError';
    this.code = code;
    this.exitCode = EXIT_CODES[code];
    this.hint = options.hint;
    if (options.cause !== undefined) {
      this.cause = options.cause;
    }
  }

  /** Error payload for JSON output. Omits absent fields. */
  toJSON(): NovaErrorEnvelope {
    const envelope: NovaErrorEnvelope = { code: this.code, message: this.message };
    if (this.hint !== undefined) envelope.hint = this.hint;
    return envelope;
  }
}

export function isNovaError(value: unknown): value is NovaError {
  return value instanceof NovaError;
}

/** Wraps an unknown failure as `INTERNAL` (exit 1); a NovaError passes through. */
export function toNovaError(value: unknown, message?: string): NovaError {
  if (isNovaError(value)) return value;
  if (value instanceof Error) {
    return new NovaError('INTERNAL', message ?? value.message, { cause: value });
  }
  return new NovaError('INTERNAL', message ?? String(value), { cause: value });
}
