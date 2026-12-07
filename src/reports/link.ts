/**
 * Linking a test result to an acceptance criterion by its name.
 *
 * A criterion is linked to a test when the test's full name holds the criterion's id, or a test
 * id that criterion cites, as a whole token: not preceded by a letter, a digit or `-`, and not
 * followed by one, or by `.` and a digit. So `FR-101.10` never links `FR-101.1`, two ids in one
 * name each link their own criterion, and an id a suite name carries reaches its cases.
 *
 * Only a criterion whose Verify pointers let this check prove it is linked: `auto` lets any
 * check, `check:<name>` only the check it names. A criterion that asks for a manual step or an
 * exit test links no test at all, and neither does one that writes no pointer: its coverage is
 * "no test", so a name that happens to hold its id says nothing about it.
 *
 * Matching is bounded by the name: the scan of a name walks forward from one match to the next,
 * so the work is linear in the name and the number of criteria, never quadratic in either.
 */
import type { ReportedOutcome, ReportedTest } from './types.ts';

/** One criterion, and the test ids its own text cites. */
export interface Criterion {
  readonly id: string;
  readonly test_ids: readonly string[];
}

/** A criterion with the checks whose results may prove it. */
export interface ScopedCriterion extends Criterion {
  /** The checks its Verify pointers name, or null when it names `auto`. */
  readonly checks: readonly string[] | null;
}

/** One test with the criteria its name links. */
export interface LinkedTest {
  readonly name: string;
  readonly outcome: ReportedOutcome;
  /** The criteria ids, in the order the criteria were given; empty when its name names none. */
  readonly acs: readonly string[];
}

function isWordChar(char: string): boolean {
  if (char === '') return false;
  return (
    (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z') || (char >= '0' && char <= '9') || char === '-'
  );
}

function isDigit(char: string): boolean {
  return char >= '0' && char <= '9';
}

/**
 * Whether `name` holds `token` as a whole token.
 *
 * A name that was cut short (`truncated`) has no end to trust: a token that reaches the end of
 * it may have been the beginning of a longer one, so it is not a whole token there.
 */
export function containsToken(name: string, token: string, truncated = false): boolean {
  if (token === '' || token.length > name.length) return false;
  let from = 0;
  for (;;) {
    const at = name.indexOf(token, from);
    if (at < 0) return false;
    const before = at === 0 ? '' : name.charAt(at - 1);
    const afterAt = at + token.length;
    const after = afterAt >= name.length ? '' : name.charAt(afterAt);
    const afterNext = afterAt + 1 >= name.length ? '' : name.charAt(afterAt + 1);
    const wholeBefore = !isWordChar(before);
    // A decimal point and a digit continue the number: `FR-101.1.2` is not `FR-101.1`, and a
    // token the cut ended could have gone on to be a longer id.
    const wholeAfter =
      !isWordChar(after) && !(after === '.' && isDigit(afterNext)) && !(truncated && afterAt >= name.length);
    if (wholeBefore && wholeAfter) return true;
    from = at + 1;
  }
}

/** A test id as the spec grammar writes one, and as a pointer must be written to name it. */
const TEST_ID = /^T-[A-Z0-9-]+$/;

/** The test id one Verify pointer is, or nothing when the pointer is prose that mentions one. */
export function testIdsOf(pointer: string): string[] {
  return TEST_ID.test(pointer) ? [pointer] : [];
}

/** Whether one criterion lets the named check prove it. */
export function provesIn(criterion: ScopedCriterion, check: string): boolean {
  return criterion.checks === null || criterion.checks.includes(check);
}

/** The criteria one check may link, in the order they were read. */
export function criteriaFor(criteria: readonly ScopedCriterion[], check: string): Criterion[] {
  return criteria.filter((criterion) => provesIn(criterion, check)).map(({ id, test_ids }) => ({ id, test_ids }));
}

/** The criteria one test name links, in the order the criteria were given. */
export function linkedCriteria(name: string, criteria: readonly Criterion[], truncated = false): string[] {
  const linked: string[] = [];
  const seen = new Set<string>();
  for (const criterion of criteria) {
    if (seen.has(criterion.id)) continue;
    seen.add(criterion.id);
    if (containsToken(name, criterion.id, truncated)) {
      linked.push(criterion.id);
      continue;
    }
    if (criterion.test_ids.some((id) => containsToken(name, id, truncated))) linked.push(criterion.id);
  }
  return linked;
}

/** Every reported test with the criteria its name links. */
export function linkTests(tests: readonly ReportedTest[], criteria: readonly Criterion[]): LinkedTest[] {
  return tests.map((test) => ({ ...test, acs: linkedCriteria(test.name, criteria, test.truncated === true) }));
}
