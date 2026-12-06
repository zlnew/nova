/**
 * Reading a check's report, and the record the evidence keeps of it.
 *
 * Two formats are read, each by its own reader: JUnit XML and `go test -json`. Both answer the
 * same shape, so a caller never asks which one a check wrote beyond picking the reader.
 *
 * A report is written by the code under verification, so what this module hands back is data
 * about tests, never a verdict: the check's exit code still decides PASS or FAIL, and the record
 * only says which tests the report named, how each came out, and which criteria their names link.
 * A report that is missing, empty, cut short or malformed therefore cannot turn a failing check
 * into a passing one; it leaves the tests it did name and a problem that a report names.
 */
import type { ReportFormat } from '../config/model.ts';
import { parseGoTestJson } from './gotest.ts';
import { parseJunit } from './junit.ts';
import { linkTests, type Criterion, type LinkedTest } from './link.ts';
import type { ParsedTests, ReportedOutcome } from './types.ts';

export type { Criterion, LinkedTest, ScopedCriterion } from './link.ts';
export type { ParsedTests, ReportedOutcome, ReportedTest } from './types.ts';
export { criteriaFor, linkTests, linkedCriteria, containsToken, testIdsOf } from './link.ts';
export { parseGoTestJson } from './gotest.ts';
export { parseJunit } from './junit.ts';
export { MAX_NAME_CHARS, MAX_REPORT_BYTES, MAX_TESTS } from './types.ts';

/** The record shape written into `tests_blob`; a reader can tell one version from another. */
export const TESTS_FORMAT = 'nova.tests/1';

/** How many tests the report held, by outcome. */
export interface TestCounts {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
}

/** What one check's report says, as evidence keeps it. */
export interface TestsRecord {
  readonly format: typeof TESTS_FORMAT;
  /** The report's own format, as the check declared it. */
  readonly report: Exclude<ReportFormat, 'none'>;
  /** Why the report was not read whole, or held nothing; null when it was read whole. */
  readonly problem: string | null;
  readonly counts: TestCounts;
  /** Packages the report says did not build; a Go report names them, a JUnit one cannot. */
  readonly failed_packages: readonly string[];
  readonly tests: readonly LinkedTest[];
}

/** The reader one declared format uses. */
export function parseTests(format: Exclude<ReportFormat, 'none'>, bytes: Buffer): ParsedTests {
  return format === 'junit' ? parseJunit(bytes) : parseGoTestJson(bytes);
}

function countsOf(tests: readonly { readonly outcome: ReportedOutcome }[]): TestCounts {
  const counts = { total: tests.length, passed: 0, failed: 0, skipped: 0 };
  for (const test of tests) counts[test.outcome] += 1;
  return counts;
}

/** The record of one parsed report, with each test linked to the criteria its name holds. */
export function testsRecord(
  report: Exclude<ReportFormat, 'none'>,
  parsed: ParsedTests,
  criteria: readonly Criterion[],
): TestsRecord {
  const tests = linkTests(parsed.tests, criteria);
  return {
    format: TESTS_FORMAT,
    report,
    problem: parsed.problem,
    counts: countsOf(tests),
    failed_packages: [...parsed.failed_packages],
    tests,
  };
}

/** The record as the column holds it. */
export function testsJson(record: TestsRecord): string {
  return JSON.stringify(record);
}
