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
import type { LinkedTest } from './link.ts';
import type { ParsedTests, ReportedOutcome } from './types.ts';

export type { Criterion, LinkedTest, ScopedCriterion } from './link.ts';
export type { ParsedTests, ReportedOutcome, ReportedTest } from './types.ts';
export { criteriaFor, linkTests, linkedCriteria, containsToken, testIdsOf } from './link.ts';
export { parseGoTestJson } from './gotest.ts';
export { parseJunit } from './junit.ts';
export { MAX_NAME_CHARS, MAX_REPORT_BYTES, MAX_TESTS } from './types.ts';

/** The reader one declared format uses. */
export function parseTests(format: Exclude<ReportFormat, 'none'>, bytes: Buffer): ParsedTests {
  return format === 'junit' ? parseJunit(bytes) : parseGoTestJson(bytes);
}

/** One test as the per-test JSON holds it. */
export interface StoredTest {
  readonly name: string;
  /** The outcome the report gave it: `passed`, `failed` or `skipped`. */
  readonly state: ReportedOutcome;
  /** The criteria its name links, by id. */
  readonly acs: readonly string[];
}

/**
 * The per-test JSON of one check: every result a report named, and nothing around it.
 *
 * It is the list itself, so the bytes are the whole record and their sha256 is what the evidence
 * row holds. Why a report was not read whole is the check's note, never part of this list: a
 * reader of the results is told what was found, and the check's own record says what was not.
 */
export function testsJson(tests: readonly LinkedTest[]): string {
  const stored: StoredTest[] = tests.map((test) => ({ name: test.name, state: test.outcome, acs: [...test.acs] }));
  return JSON.stringify(stored);
}
