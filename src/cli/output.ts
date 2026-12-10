/**
 * Stream discipline and the JSON envelope.
 *
 * `stdout` carries exactly one thing: the success envelope or the human rendering. Errors go
 * to `stderr` only, and under `--json` they are a single-line envelope, so piping a command
 * into a JSON reader never mixes the two.
 */
import { toNovaError, type NovaError } from '../core/errors.ts';
import type { CommandResult } from './types.ts';

export interface Streams {
  stdout(text: string): void;
  stderr(text: string): void;
}

export const processStreams: Streams = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};

export interface SuccessEnvelope {
  ok: true;
  data: unknown;
}

export interface ErrorEnvelope {
  ok: false;
  error: ReturnType<NovaError['toJSON']>;
}

export interface OutputOptions {
  readonly json: boolean;
}

/** Writes the success envelope, or the human rendering, to stdout. */
export function writeSuccess(result: CommandResult, options: OutputOptions, streams: Streams = processStreams): void {
  if (options.json) {
    const envelope: SuccessEnvelope = { ok: true, data: result.data ?? null };
    streams.stdout(`${JSON.stringify(envelope)}\n`);
    return;
  }
  if (result.human !== undefined && result.human !== '') streams.stdout(result.human);
}

/** Writes the failure to stderr and returns the exit code to use. */
export function writeFailure(error: unknown, options: OutputOptions, streams: Streams = processStreams): number {
  const failure = toNovaError(error);
  if (options.json) {
    const envelope: ErrorEnvelope = { ok: false, error: failure.toJSON() };
    streams.stderr(`${JSON.stringify(envelope)}\n`);
  } else {
    streams.stderr(`nova: ${failure.message}\n`);
    if (failure.hint !== undefined) streams.stderr(`nova: hint: ${failure.hint}\n`);
  }
  return failure.exitCode;
}
