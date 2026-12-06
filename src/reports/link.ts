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
 * exit test links no test at all.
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

/** Whether `name` holds `token` as a whole token. */
export function containsToken(name: string, token: string): boolean {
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
    // A decimal point and a digit continue the number: `FR-101.1.2` is not `FR-101.1`.
    const wholeAfter = !isWordChar(after) && !(after === '.' && isDigit(afterNext));
    if (wholeBefore && wholeAfter) return true;
    from = at + 1;
  }
}

/** The test ids one Verify pointer cites, as whole tokens of their own. */
export function testIdsOf(pointer: string): string[] {
  const found: string[] = [];
  let from = 0;
  for (;;) {
    const at = pointer.indexOf('T-', from);
    if (at < 0) return found;
    if (isWordChar(at === 0 ? '' : pointer.charAt(at - 1))) {
      from = at + 2;
      continue;
    }
    let end = at + 2;
    while (end < pointer.length && isWordChar(pointer.charAt(end))) end += 1;
    // A trailing `-` belongs to the prose, not to the id.
    let stop = end;
    while (stop > at + 2 && pointer.charAt(stop - 1) === '-') stop -= 1;
    if (stop > at + 2) found.push(pointer.slice(at, stop));
    from = Math.max(end, at + 2);
  }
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
export function linkedCriteria(name: string, criteria: readonly Criterion[]): string[] {
  const linked: string[] = [];
  for (const criterion of criteria) {
    if (linked.includes(criterion.id)) continue;
    if (containsToken(name, criterion.id)) {
      linked.push(criterion.id);
      continue;
    }
    if (criterion.test_ids.some((id) => containsToken(name, id))) linked.push(criterion.id);
  }
  return linked;
}

/** Every reported test with the criteria its name links. */
export function linkTests(tests: readonly ReportedTest[], criteria: readonly Criterion[]): LinkedTest[] {
  return tests.map((test) => ({ ...test, acs: linkedCriteria(test.name, criteria) }));
}
