/**
 * What a check's report says about its tests, before anything is linked to a criterion.
 *
 * A report is written by the code under verification, so it is only ever read into these two
 * shapes: a test with the outcome its report gave it, and a reason the report could not be read
 * whole. No field here is a verdict on the change; the exit code of the check decides that.
 */

/** What one reported test came to, as a report spells it. */
export type ReportedOutcome = 'passed' | 'failed' | 'skipped';

/** One test a report named. */
export interface ReportedTest {
  /** The suite names and the case name joined by ` > `, when the format has suites. */
  readonly name: string;
  readonly outcome: ReportedOutcome;
}

/** Everything one report held, and why it held no more. */
export interface ParsedTests {
  readonly tests: readonly ReportedTest[];
  /**
   * Packages the report says did not build. A test report names no test for them, and saying so
   * is more useful than an empty list.
   */
  readonly failed_packages: readonly string[];
  /** Why the report was not read whole, or held nothing; null when it was read whole. */
  readonly problem: string | null;
}

/** The most tests one report may contribute; a longer report is reported and cut. */
export const MAX_TESTS = 2000;

/** The longest test name that is kept; a longer one is cut, so one case cannot fill the store. */
export const MAX_NAME_CHARS = 400;

/** The deepest element nesting a report may use. */
export const MAX_DEPTH = 64;

/** The largest report the readers look at, whatever the caller already bounded. */
export const MAX_REPORT_BYTES = 8 * 1024 * 1024;

/** A name as it is kept: bounded, and never empty, so a reader sees which test it is. */
export function clampedName(name: string): string {
  const trimmed = name.length > MAX_NAME_CHARS ? `${name.slice(0, MAX_NAME_CHARS - 3)}...` : name;
  return trimmed === '' ? '(a test with no name)' : trimmed;
}
