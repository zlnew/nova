/**
 * Running one check of a profile.
 *
 * A check is two commands the owner wrote — a setup and the command itself — run by `bash -c`
 * inside the merge result, in their own process group, with the check's filtered environment
 * and one deadline covering both. The setup runs first and in the same budget, because a setup
 * that hangs is as much a stuck verification as a test that hangs.
 *
 * The result is about the code, not about the machine: exit 0 is PASS, any other exit is FAIL,
 * and a check that could not be decided — it timed out, it could not start, the program it names
 * is not on the machine, the run was cancelled, the command was killed by a signal — is
 * INCONCLUSIVE, which is never a pass.
 * Whatever it printed is kept, masked and bounded, and the report it wrote is read only when
 * it is a plain file of a sane size: a link is never followed and a pipe is never waited on.
 *
 * A check may start something in the background. Nothing it starts in its own process group
 * outlives it, and nothing it leaves holding a pipe delays it: the group is killed when the
 * command ends, and the output pipes are dropped, so a stray child cannot keep the run waiting.
 * A process that leaves the group — `setsid`, or a daemon that makes its own session — is out
 * of reach of that kill. It can outlive the run, and if it keeps writing into the run's folder,
 * the folder cannot be emptied: the run then says the checkout is still there and why, instead
 * of pretending it went.
 */
import { spawn } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import type { ConfigCheck } from '../config/model.ts';
import { parseTests } from '../reports/index.ts';
import { clampedName, clampName, type ReportedTest } from '../reports/types.ts';
import type { BlobStore } from '../store/blobs.ts';
import { forgetCheckGroup, recordCheckGroup } from './groups.ts';
import { createOutputBuffer, maskBytes, maskedForStore, type OutputBuffer } from './mask.ts';
import type { Artifact, CheckEvidence, CheckResult, CheckTests } from './types.ts';

/** The most of one check's output that is kept in memory and stored: the rest is dropped. */
export const DEFAULT_OUTPUT_BYTES = 1024 * 1024;

/** The largest report file a run will read and store as evidence. */
export const DEFAULT_REPORT_BYTES = 8 * 1024 * 1024;

/** How long an exited command's pipes are read before they are dropped. */
const DRAIN_MS = 2_000;

/** How much a run keeps of a check: its output, and the report it wrote. */
export interface CheckLimits {
  readonly outputBytes: number;
  readonly reportBytes: number;
}

export const DEFAULT_LIMITS: CheckLimits = {
  outputBytes: DEFAULT_OUTPUT_BYTES,
  reportBytes: DEFAULT_REPORT_BYTES,
};

/** Everything running one check needs. */
export interface CheckInput {
  readonly check: ConfigCheck;
  /** The merge result the check runs in. */
  readonly worktree: string;
  /** The folder the check writes its report into. */
  readonly outDir: string;
  /** Where this check's report is expected: `NOVA_REPORT`, inside `outDir`. */
  readonly reportPath: string;
  /** The filtered environment; the check's own names and values only. */
  readonly env: NodeJS.ProcessEnv;
  /** The declared values, replaced by `***` wherever they would be stored. */
  readonly secrets: readonly string[];
  /** How long a stopped command gets between SIGTERM and SIGKILL. */
  readonly graceMs: number;
  readonly limits: CheckLimits;
  readonly blobs: BlobStore;
  /**
   * Where the group of each step is written down, so a service killed outright can end it at
   * the next start. Absent, nothing is recorded and the group only ends with this process.
   */
  readonly groupsDir?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly now: () => number;
}

type StepOutcome =
  | { readonly kind: 'exit'; readonly code: number | null }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'cannot-start'; readonly cause: string };

/** Why a command finished with something other than an exit code. */
function describeCode(code: number | null): string {
  return code === null ? 'a signal instead of an exit code' : `exit code ${String(code)}`;
}

/**
 * Runs one command of a check until it exits, the deadline passes, or the run is cancelled.
 *
 * The command is in its own process group, so one signal reaches everything it started there. A
 * stop is SIGTERM first, then SIGKILL after the grace; the call then ends even if a child is
 * holding the pipes, because the pipes are dropped rather than read to the end. A child that
 * moved itself to another session is not signalled: see the note above.
 */
function runStep(command: string, input: CheckInput, deadline: number, log: OutputBuffer): Promise<StepOutcome> {
  if (input.signal?.aborted === true) return Promise.resolve({ kind: 'cancelled' });
  const remaining = deadline - input.now();
  if (remaining <= 0) return Promise.resolve({ kind: 'timeout' });

  return new Promise<StepOutcome>((resolve) => {
    let settled = false;
    let stop: 'timeout' | 'cancelled' | null = null;
    let timer: NodeJS.Timeout | null = null;
    let killTimer: NodeJS.Timeout | null = null;
    let fallback: NodeJS.Timeout | null = null;
    let drain: NodeJS.Timeout | null = null;

    const child = spawn('bash', ['-c', command], {
      cwd: input.worktree,
      env: { ...input.env, NOVA_REPORT: input.reportPath },
      // Its own group, so a stop reaches every process the check started.
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    // Written down as soon as the command exists: a service killed outright runs no cleanup at
    // all, and the next start finds the group through this record. Asking the system runs
    // beside the check, never on the loop that reads what the check writes.
    let recorded: string | null = null;
    if (input.groupsDir !== undefined && child.pid !== undefined) {
      void recordCheckGroup(input.groupsDir, child.pid).then((file) => {
        if (file === null) return;
        // A check that ended before the record was written leaves nothing to end at the start.
        if (settled) forgetCheckGroup(file);
        else recorded = file;
      });
    }

    const killGroup = (signal: NodeJS.Signals): void => {
      const pid = child.pid;
      if (pid === undefined) return;
      try {
        process.kill(-pid, signal);
      } catch {
        // The group is gone; the direct child may still be there in a race.
        try {
          child.kill(signal);
        } catch {
          // Nothing left to signal.
        }
      }
    };

    const finish = (outcome: StepOutcome): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      if (killTimer !== null) clearTimeout(killTimer);
      if (fallback !== null) clearTimeout(fallback);
      if (drain !== null) clearTimeout(drain);
      input.signal?.removeEventListener('abort', onAbort);
      // Nothing the check started in its group survives it, and nothing it left behind keeps a
      // pipe open. A process that left the group is not reached; the run's folder reports it.
      killGroup('SIGKILL');
      forgetCheckGroup(recorded);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve(stop === null ? outcome : { kind: stop });
    };

    const stopFor = (reason: 'timeout' | 'cancelled'): void => {
      if (settled || stop !== null) return;
      stop = reason;
      killGroup('SIGTERM');
      killTimer = setTimeout(() => killGroup('SIGKILL'), input.graceMs);
      // A group that is gone but still holds a pipe cannot be waited on forever.
      fallback = setTimeout(() => finish({ kind: reason }), input.graceMs + 1_000);
    };

    const onAbort = (): void => stopFor('cancelled');
    input.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (chunk: Buffer) => log.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => log.push(chunk));
    child.once('error', (error: Error) => finish({ kind: 'cannot-start', cause: error.message }));
    // The command has exited, but what it wrote last may still be in the pipes. Ending the rest
    // of its group lets them close; one that left the group is waited on only this long.
    child.once('exit', (code) => {
      if (timer !== null) clearTimeout(timer);
      killGroup('SIGKILL');
      const ended = (): void => finish({ kind: 'exit', code });
      drain = setTimeout(ended, DRAIN_MS);
      child.once('close', ended);
    });

    timer = setTimeout(() => stopFor('timeout'), remaining);
    if (input.signal?.aborted === true) onAbort();
  });
}

/** One step's outcome turned into the check's result and the notes a reader needs. */
function applyStep(
  outcome: StepOutcome,
  phase: 'setup' | 'command',
  input: CheckInput,
  notes: string[],
): { readonly result: CheckResult; readonly exitCode: number | null; readonly stopped: boolean } {
  switch (outcome.kind) {
    case 'exit':
      if (outcome.code === null) {
        notes.push(`the ${phase} was killed by a signal rather than exiting, so the check is undecided`);
        return { result: 'INCONCLUSIVE', exitCode: null, stopped: false };
      }
      // A shell answers 127 for a command it could not run at all: the program it names is not
      // there, so the check never started (FR-403.2). A program that ran and failed is a FAIL,
      // whatever it exited with, and that is decided by its code alone.
      if (outcome.code === 127) {
        notes.push(
          `the ${phase} could not start: the program it names was not found (exit code 127), so the check is undecided`,
        );
        return { result: 'INCONCLUSIVE', exitCode: 127, stopped: true };
      }
      return {
        result: outcome.code === 0 ? 'PASS' : 'FAIL',
        exitCode: outcome.code,
        stopped: false,
      };
    case 'timeout':
      notes.push(
        `the ${phase} did not finish within ${String(input.check.timeout_seconds)} s, so it was stopped and the check is undecided`,
      );
      return { result: 'INCONCLUSIVE', exitCode: null, stopped: true };
    case 'cancelled':
      notes.push(`the run was cancelled during the ${phase}, so the check is undecided`);
      return { result: 'INCONCLUSIVE', exitCode: null, stopped: true };
    case 'cannot-start':
      notes.push(`the ${phase} could not start (${outcome.cause}), so the check is undecided`);
      return { result: 'INCONCLUSIVE', exitCode: null, stopped: true };
  }
}

/** A report's bytes, or why nothing was read for it. */
interface ReportRead {
  readonly bytes: Buffer | null;
  readonly note: string | null;
}

/**
 * The report the check wrote, or why nothing is stored for it.
 *
 * The path comes from the check's own environment and the check decides what is at it, so the
 * folder and the file are both looked at before anything is opened: a link is never followed, a
 * folder, a pipe or a device is never opened, and a file over the limit is refused before it is
 * read. The file that is opened is then checked again, because a name can be replaced between
 * the look and the open.
 */
function readReport(input: CheckInput): ReportRead {
  try {
    const folder = lstatSync(input.outDir);
    if (folder.isSymbolicLink() || !folder.isDirectory()) {
      return { bytes: null, note: "the check's output folder is a link or not a folder, so the report was not read" };
    }
  } catch {
    return { bytes: null, note: null };
  }

  let named;
  try {
    named = lstatSync(input.reportPath);
  } catch {
    return { bytes: null, note: null };
  }
  if (named.isSymbolicLink()) {
    return { bytes: null, note: 'the report is a symbolic link, so it was not read' };
  }
  if (!named.isFile()) {
    return { bytes: null, note: 'the report is not a regular file, so it was not read' };
  }
  if (named.size > input.limits.reportBytes) {
    return {
      bytes: null,
      note: `the report is ${String(named.size)} bytes, over the ${String(input.limits.reportBytes)} this run stores, so it was not stored`,
    };
  }

  let handle: number;
  try {
    // Never waits on a writer, never follows a link: a FIFO or a swapped-in link fails here.
    handle = openSync(input.reportPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return { bytes: null, note: 'the report could not be opened, so it was not stored' };
  }
  try {
    const opened = fstatSync(handle);
    if (!opened.isFile() || opened.size > input.limits.reportBytes) {
      return { bytes: null, note: 'the report changed while it was read, so it was not stored' };
    }
    const bytes = Buffer.alloc(opened.size);
    let read = 0;
    while (read < bytes.length) {
      const got = readSync(handle, bytes, read, bytes.length - read, read);
      if (got <= 0) break;
      read += got;
    }
    if (read !== bytes.length) {
      return { bytes: bytes.subarray(0, read), note: 'the report changed while it was read' };
    }
    return { bytes, note: null };
  } finally {
    closeSync(handle);
  }
}

/**
 * The per-test results of the report a check declared, or null when it declared none.
 *
 * The bytes are the ones the check wrote, already bounded by `readReport`. Everything kept from
 * them — a test name, a package, a reason — is chosen by the code under verification, so it is
 * masked with the same declared values as the check's output before it is handed back.
 *
 * A report a check declared and did not write, or one this reader cannot read whole, decides
 * nothing: the exit code is still the result, and the record says what the report held and why
 * it held no more, so a criterion with no linked result is never read as a pass.
 */
function readTests(input: CheckInput, report: ReportRead, notes: string[]): CheckTests | null {
  const format = input.check.report;
  if (format === 'none') return null;
  const mask = (text: string): string => maskBytes(Buffer.from(text, 'utf8'), input.secrets).toString('utf8');

  if (report.bytes === null || report.bytes.length === 0) {
    const problem = report.note ?? (report.bytes === null ? 'the check wrote no report' : 'the report is empty');
    notes.push(`the report is incomplete and was not read whole: ${problem}`);
    return { format, tests: [], failed_packages: [], problem };
  }

  const parsed = parseTests(format, report.bytes);
  // Bytes read only in part (the file changed under the read) are not the whole report, whatever
  // the part parses to.
  const problem = parsed.problem ?? report.note;
  if (problem !== null) notes.push(`the report is incomplete and was not read whole: ${mask(problem)}`);
  if (parsed.failed_packages.length > 0) {
    notes.push(`the report names packages that did not build: ${mask(parsed.failed_packages.join(', '))}`);
  }
  return {
    format,
    tests: parsed.tests.map((entry) => storedTest(entry, mask, input.secrets)),
    failed_packages: parsed.failed_packages.map((name) => clampedName(mask(name))),
    problem: problem === null ? null : mask(problem),
  };
}

/**
 * One reported test as it is kept: masked first, then cut to the stored bound.
 *
 * The order matters. Masking has to see the whole name a reader kept, because a declared value
 * that straddles the cut would otherwise leave its prefix in the evidence; cutting afterwards
 * can cut a `***` but never a value.
 */
function storedTest(entry: ReportedTest, mask: (text: string) => string, secrets: readonly string[]): ReportedTest {
  let masked = mask(entry.name);
  if (entry.truncated === true) {
    // The reader cut this name, and a declared value may have been cut with it: its prefix is
    // all that is left, and the mask only knows whole values. Masking shortens the name, so the
    // prefix can sit well inside the stored bound. A value of one or two characters masks to three,
    // so the piece the cut left can grow threefold: three times the longest value is taken off
    // the end, which is more than any prefix can have become.
    const longest = secrets.reduce((most, value) => Math.max(most, value.length), 0);
    masked = masked.slice(0, Math.max(0, masked.length - longest * 3));
  }
  const clamped = clampName(masked);
  return {
    name: clamped.name,
    outcome: entry.outcome,
    truncated: entry.truncated === true || clamped.truncated,
  };
}

/** Runs one check and reports what it came to, with its output and report stored as blobs. */
export async function runCheck(input: CheckInput): Promise<CheckEvidence> {
  const startedAt = new Date(input.now()).toISOString();
  const deadline = input.now() + input.check.timeout_seconds * 1000;
  const log = createOutputBuffer(input.limits.outputBytes);
  const notes: string[] = [];
  let result: CheckResult = 'INCONCLUSIVE';
  let exitCode: number | null = null;
  let stopped = false;

  if (input.check.setup !== null) {
    const applied = applyStep(await runStep(input.check.setup, input, deadline, log), 'setup', input, notes);
    // A setup that did not pass leaves nothing worth running: the command is not started.
    stopped = applied.stopped || applied.result !== 'PASS';
    result = applied.result;
    exitCode = applied.exitCode;
    if (applied.result === 'FAIL') {
      notes.push(`the setup finished with ${describeCode(applied.exitCode)}, so the check's command was not started`);
    }
  }

  if (!stopped) {
    const applied = applyStep(await runStep(input.check.run, input, deadline, log), 'command', input, notes);
    result = applied.result;
    exitCode = applied.exitCode;
  }

  const artifacts: Artifact[] = [];
  const logBytes = log.masked(input.secrets);
  if (logBytes.length > 0) {
    artifacts.push({ name: 'log', digest: input.blobs.put(logBytes), bytes: logBytes.length });
  }
  if (log.truncated()) {
    notes.push(`the output was longer than ${String(input.limits.outputBytes)} bytes; the rest was not kept`);
  }

  const report = readReport(input);
  if (report.note !== null) notes.push(report.note);
  if (report.bytes !== null && report.bytes.length > 0) {
    let bytes = maskedForStore(report.bytes, input.secrets, false);
    if (bytes.length > input.limits.reportBytes) {
      bytes = maskedForStore(bytes.subarray(0, input.limits.reportBytes), input.secrets, true);
      notes.push('the report grew past the stored limit once its declared values were masked, so its end was cut');
    }
    artifacts.push({ name: 'report', digest: input.blobs.put(bytes), bytes: bytes.length });
  }
  // The report is read for its tests after it is stored, never instead of it.
  const tests = readTests(input, report, notes);

  return {
    check: input.check.name,
    proves: input.check.proves,
    command: input.check.run,
    setup: input.check.setup,
    result,
    exit_code: exitCode,
    started_at: startedAt,
    ended_at: new Date(input.now()).toISOString(),
    notes,
    artifacts,
    tests,
  };
}
