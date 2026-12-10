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
  /**
   * True when the name was cut at the stored bound, so a token may continue past its end and a
   * token that reaches the end cannot be read as whole.
   */
  readonly truncated?: boolean;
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

/**
 * The longest name a reader keeps before anything is masked.
 *
 * It is longer than the stored bound on purpose: a declared value that straddles the stored cut
 * has to be masked whole, and a name cut before masking would leave a prefix of it behind.
 */
export const MAX_RAW_NAME = 1024;

/** The most packages a report may name as not built; the rest is counted, not kept. */
export const MAX_FAILED_PACKAGES = 50;

/** The deepest element nesting a report may use. */
export const MAX_DEPTH = 64;

/** The largest report the readers look at, whatever the caller already bounded. */
export const MAX_REPORT_BYTES = 8 * 1024 * 1024;

/** The name a report gave, kept whole and never empty. */
function wholeName(name: string): string {
  return name === '' ? '(a test with no name)' : name;
}

/** A name as a reader keeps it in memory: bounded well past the stored bound, never empty. */
export function rawName(name: string): { readonly name: string; readonly truncated: boolean } {
  const whole = wholeName(name);
  if (whole.length <= MAX_RAW_NAME) return { name: whole, truncated: false };
  return { name: whole.slice(0, MAX_RAW_NAME), truncated: true };
}

/**
 * A name as it is stored: bounded, never empty, and saying whether it was cut.
 *
 * A caller that matches something against the name matches against the kept text and the flag,
 * never against a name with an ellipsis on the end: a token that abuts the cut may have been
 * the beginning of a longer one.
 */
export function clampName(name: string): { readonly name: string; readonly truncated: boolean } {
  const whole = wholeName(name);
  if (whole.length <= MAX_NAME_CHARS) return { name: whole, truncated: false };
  return { name: whole.slice(0, MAX_NAME_CHARS), truncated: true };
}

/** A name kept only for a reader to see, cut to the bound with an ellipsis when it was longer. */
export function clampedName(name: string): string {
  const clamped = clampName(name);
  return clamped.truncated ? `${clamped.name.slice(0, MAX_NAME_CHARS - 3)}...` : clamped.name;
}
