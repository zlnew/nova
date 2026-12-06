import type { ReportedTest } from '../reports/types.ts';

/**
 * What one verification run hands back to the service.
 *
 * A run is finished with the database: it makes a checkout, builds the merge result, runs the
 * checks and stores the bytes those checks wrote, and only the caller turns that into evidence
 * rows, an outcome and a status. Every value here is what the run itself observed, so a caller
 * never has to ask the filesystem again after the checkout is gone.
 */

/** What a check came to. A check that cannot be decided is not a pass and not a fail. */
export type CheckResult = 'PASS' | 'FAIL' | 'INCONCLUSIVE';

/**
 * The tests a check's report named, with the declared values already masked.
 *
 * The format is kept because a reader of the evidence wants to know what the check wrote; the
 * criteria a name links are added when the evidence is written, since only then is the spec
 * version the run is judged against at hand.
 */
export interface CheckTests {
  readonly format: 'junit' | 'go-test-json';
  readonly tests: readonly ReportedTest[];
  readonly failed_packages: readonly string[];
  /** Why the report was not read whole, or held nothing; null when it was read whole. */
  readonly problem: string | null;
}

/** Bytes a run stored, named as the evidence row names it. */
export interface Artifact {
  /** `log` for what the check printed, `report` for the file it wrote. */
  readonly name: string;
  /** The sha256 the bytes are filed under, of the bytes as stored (masked). */
  readonly digest: string;
  readonly bytes: number;
}

/** One check of the profile, as it ran. */
export interface CheckEvidence {
  readonly check: string;
  /** The line the approved config shows beside this check. */
  readonly proves: string;
  /** The command the check declares. */
  readonly command: string;
  /** The command run before it, or null when the check declares none. */
  readonly setup: string | null;
  readonly result: CheckResult;
  /** The exit code of the command that decided the result; null when there was none. */
  readonly exit_code: number | null;
  readonly started_at: string;
  readonly ended_at: string;
  /** Why the result is what it is, when the exit code does not say it: a timeout, a report not read. */
  readonly notes: readonly string[];
  readonly artifacts: readonly Artifact[];
  /** The per-test results of the report the check declared, or null when it declared none. */
  readonly tests: CheckTests | null;
}

/** One finding of a static gate: a path, the line it is about, and what was wrong with it. */
export interface GateFinding {
  readonly file: string;
  /** The line in the judged content, when the finding is about one. */
  readonly line: number | null;
  readonly kind: string;
  readonly text: string;
}

/**
 * One static gate, decided before any check runs.
 *
 * The gates judge the merge result by its commit, so what they read is the same content a
 * checkout would hold and not whatever a check later left in the working tree. A gate that
 * cannot be decided is `INCONCLUSIVE`, which is not a pass.
 */
export interface GateEvidence {
  /** `allowed-paths`, `config-change` or `test-integrity`. */
  readonly gate: string;
  readonly result: CheckResult;
  readonly findings: readonly GateFinding[];
  /** One line saying what the gate read and came to, for the record and the report. */
  readonly summary: string;
  readonly started_at: string;
  readonly ended_at: string;
  /** Bytes the gate kept for a later decision, such as the merge result's own `nova.yaml`. */
  readonly artifacts: readonly Artifact[];
}

/** The merge result a run built, or the conflicts that stopped it. */
export type MergeOutcome =
  | {
      /** The head already held the target tip's content, so it stands as the merge result. */
      readonly kind: 'head';
      readonly commit: string;
      readonly tree: string;
    }
  | {
      readonly kind: 'merged';
      readonly commit: string;
      readonly tree: string;
      /** Always the head first and the target tip second. */
      readonly parents: readonly [string, string];
    }
  | {
      /**
       * The head and the target tip share no commit at all, so nothing the head holds would
       * land on the target. There is no merge commit and no tree: nothing was judged.
       */
      readonly kind: 'unrelated';
    }
  | {
      readonly kind: 'conflict';
      /** Every path the merge could not decide, as git names it. */
      readonly paths: readonly string[];
    };

/** Everything one run observed, and the only thing the caller stores. */
export interface RunEvidence {
  readonly run_id: string;
  readonly repo_id: string;
  /** The bare clone that holds the merge result, for reading it back by sha. */
  readonly clone: string;
  readonly head: string;
  readonly target_tip: string;
  /** Null when the run never got as far as a merge result. */
  readonly merge: MergeOutcome | null;
  readonly started_at: string;
  readonly ended_at: string;
  /** Why the run has no merge result and no checks: a clone, a fetch, a checkout that failed. */
  readonly failure: string | null;
  /** The static gates that ran, in the order they ran; empty when the run was given none. */
  readonly gates?: readonly GateEvidence[] | undefined;
  readonly checks: readonly CheckEvidence[];
}

/** The run, plus whether its checkout was taken away afterwards. */
export interface RunResult extends RunEvidence {
  readonly cleaned: boolean;
  /**
   * Why the checkout is still there, or null when it is gone. A process the run could not stop
   * keeping the folder busy is the usual reason; the caller reports it, and the next start's
   * recovery removes the folder once that process is gone.
   */
  readonly cleanup_cause: string | null;
}
