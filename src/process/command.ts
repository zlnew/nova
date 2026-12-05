/**
 * Running an external command without a prompt.
 *
 * Every `git`, `ssh` and `gh` call the service makes goes through here: stdin is closed, so
 * a command that wants an answer cannot get one from a terminal. The command runs in its own
 * process group and a timeout or a cancellation kills the group, so a grandchild holding the
 * pipes — an ssh connection, a credential helper, an askpass program — cannot keep the call,
 * or a shutdown, waiting. Nothing is written to disk and the caller decides what an exit code
 * means.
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
/** How long a killed group gets to let go of the pipes before they are destroyed. */
const KILL_GRACE_MS = 250;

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
      // Its own group, so one kill takes the whole tree the command started.
      detached: true,
    });

    const settle = (code: number | null, spawnFailure: string | null): void => finish(code, spawnFailure);

    // The pipes are the group's, not only the child's: when the group is gone but a survivor
    // still holds them, the call settles anyway rather than waiting for a reader that is not
    // coming back.
    const dropStreams = (): void => {
      child.stdout?.destroy();
      child.stderr?.destroy();
      settle(null, null);
    };

    /** Kills the command and everything it started, then settles even if a pipe stays open. */
    const killTree = (): void => {
      const pid = child.pid;
      if (pid === undefined) return;
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        // The group is already gone; the direct child may still need the signal.
        child.kill('SIGKILL');
      }
      setTimeout(dropStreams, KILL_GRACE_MS).unref();
    };

    const collect = (stream: Stream) => (chunk: Buffer): void => {
      if (stream.size + chunk.length > maxBytes) {
        failure ??= `output over ${String(maxBytes)} bytes`;
        killTree();
        return;
      }
      stream.size += chunk.length;
      stream.chunks.push(chunk);
    };

    child.stdout?.on('data', collect(out));
    child.stderr?.on('data', collect(err));

    const timer = setTimeout(() => {
      failure ??= `timed out after ${String(timeoutMs)} ms`;
      killTree();
    }, timeoutMs);

    const cancel = (): void => {
      failure ??= 'cancelled';
      killTree();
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

    child.once('error', (error: Error) => settle(null, error.message));
    child.once('close', (code) => settle(code, null));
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
