/**
 * Command taxonomy.
 *
 * A module is one command word (`serve`, `status`); a verb is one dispatchable command with
 * its own flags. Adding a command means adding a module file and listing it once, never
 * editing another command's handler.
 */
import type { BoundArgs, FlagDef } from './args.ts';
import type { Streams } from './output.ts';

/** What one command produced, before stream selection. */
export interface CommandResult {
  /** Payload of the `--json` success envelope. */
  readonly data: unknown;
  /** Human-mode stdout. */
  readonly human?: string;
  /**
   * The command owns stdout for the rest of the invocation, so the dispatcher writes no
   * envelope and no rendering for it.
   */
  readonly silent?: boolean;
  /**
   * The exit code the invocation finishes with; 0 when absent.
   *
   * A report that found something to report is not a failed command: its outcome is a code a
   * script gates on, and its payload is still the answer the caller asked for.
   */
  readonly exitCode?: number;
}

/** Global options every command receives. */
export interface GlobalOptions {
  /** `--repo`: an explicit repo instead of the one containing the current directory. */
  readonly repo: string | undefined;
  readonly json: boolean;
}

/** Everything a verb's `run` may use. */
export interface CliContext {
  /** Dotted command id, e.g. `task.claim`. */
  readonly command: string;
  readonly args: BoundArgs;
  readonly options: GlobalOptions;
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
  /** One clock reading per invocation, so a command is internally consistent. */
  readonly now: Date;
  readonly streams: Streams;
}

export interface VerbSpec {
  /** Verb word, or `null` for a single-verb command (`serve`, `status`). */
  readonly verb: string | null;
  /** Dotted command id used in help and errors. */
  readonly command: string;
  readonly summary: string;
  readonly usage: string;
  /** Positional names, in order; the length is the maximum accepted count. */
  readonly positionals: readonly string[];
  /** Minimum accepted positional count; defaults to all of them. */
  readonly minPositionals?: number;
  /** Flags specific to this verb; global flags are merged by the dispatcher. */
  readonly flags: readonly FlagDef[];
  readonly examples?: readonly string[];
  /**
   * Runs the command. A long-lived command (`serve`) returns a promise that settles when the
   * service stops; every other command returns its result.
   */
  run(context: CliContext): CommandResult | Promise<CommandResult>;
}

export interface CommandModule {
  /** Word used on the command line. */
  readonly name: string;
  readonly summary: string;
  readonly verbs: readonly VerbSpec[];
  /** Verb used when the command word is given alone. */
  readonly defaultVerb?: string;
}
