/**
 * Running an external command without a prompt.
 *
 * Every `git`, `ssh` and `gh` call the service makes goes through here: stdin is closed, so
 * a command that wants an answer cannot get one from a terminal, and a timeout kills it
 * rather than letting one hung connection hold the process. Nothing is written to disk and
 * the caller decides what an exit code means.
 */
import { spawn } from 'node:child_process';

/** What one finished command produced. */
export interface CommandResult {
  readonly command: string;
  readonly args: readonly string[];
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** Why the command did not finish on its own, or null when it exited. */
  readonly failure: string | null;
}

export interface CommandOptions {
  readonly env: NodeJS.ProcessEnv;
  /** Kills the command after this long; defaults to 10 seconds. */
  readonly timeoutMs?: number | undefined;
  /** How much output is kept per stream; defaults to 1 MiB. */
  readonly maxBytes?: number | undefined;
  /** Kills the command when the caller cancels; a cancelled call reports it as `failure`. */
  readonly signal?: AbortSignal | undefined;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BYTES = 1024 * 1024;

interface Stream {
  readonly chunks: Buffer[];
  size: number;
}

/** Runs one command to completion and reports what it wrote. Never rejects on an exit code. */
export function runCommand(
  command: string,
  args: readonly string[],
  options: CommandOptions,
): Promise<CommandResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;

  if (options.signal?.aborted === true) {
    return Promise.resolve({
      command,
      args,
      code: null,
      stdout: '',
      stderr: '',
      failure: 'cancelled before it started',
    });
  }

  return new Promise((resolve) => {
    const out: Stream = { chunks: [], size: 0 };
    const err: Stream = { chunks: [], size: 0 };
    let failure: string | null = null;
    let settled = false;

    const child = spawn(command, [...args], {
      env: options.env,
      // Stdin is never a terminal and never carries an answer: a prompt cannot be served.
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const collect = (stream: Stream) => (chunk: Buffer): void => {
      if (stream.size + chunk.length > maxBytes) {
        failure ??= `output over ${String(maxBytes)} bytes`;
        child.kill('SIGKILL');
        return;
      }
      stream.size += chunk.length;
      stream.chunks.push(chunk);
    };

    child.stdout?.on('data', collect(out));
    child.stderr?.on('data', collect(err));

    const timer = setTimeout(() => {
      failure ??= `timed out after ${String(timeoutMs)} ms`;
      child.kill('SIGKILL');
    }, timeoutMs);

    const cancel = (): void => {
      failure ??= 'cancelled';
      child.kill('SIGKILL');
    };
    options.signal?.addEventListener('abort', cancel, { once: true });

    const finish = (code: number | null, spawnFailure: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', cancel);
      resolve({
        command,
        args,
        code,
        stdout: Buffer.concat(out.chunks).toString('utf8'),
        stderr: Buffer.concat(err.chunks).toString('utf8'),
        failure: failure ?? spawnFailure,
      });
    };

    child.once('error', (error: Error) => finish(null, error.message));
    child.once('close', (code) => finish(code, null));
  });
}

/** The first non-empty line of a message, for a cause kept to one line. */
export function firstLine(text: string): string {
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed !== '') return trimmed;
  }
  return '';
}
