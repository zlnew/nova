/**
 * Reading a `go test -json` report per test.
 *
 * The report is one JSON object per line, and the lines of every package are interleaved: a
 * package starts, a test runs, another package starts, and the answers arrive in that order. So
 * a test is identified by its package and its name together, and its outcome is the last action
 * the report gave it — `run` opens it, `pass`, `fail` and `skip` close it.
 *
 * A line that is not a JSON object is not an event and is counted, not thrown away silently:
 * `go test` mixes build output of a failed package into the same stream when it cannot even
 * compile it, and a report cut short ends between two lines. A test the report left open was
 * never decided, so it is reported as not run; saying it passed would be inventing a result.
 *
 * The package is the suite name, so the full name of a test is its package and its test name
 * joined by ` > `. A `Test` field keeps the `/` and `_` of a subtest exactly as Go wrote them.
 */
import {
  MAX_FAILED_PACKAGES,
  MAX_REPORT_BYTES,
  MAX_TESTS,
  rawName,
  type ParsedTests,
  type ReportedOutcome,
  type ReportedTest,
} from './types.ts';

/** One line of the report, as far as this reader needs it. */
interface Event {
  readonly Action?: unknown;
  readonly Package?: unknown;
  readonly Test?: unknown;
  readonly FailedBuild?: unknown;
}

/** The outcome a closing action names, or null when the action is not an outcome. */
function outcomeOf(action: string): ReportedOutcome | null {
  switch (action) {
    case 'pass':
      return 'passed';
    case 'fail':
      return 'failed';
    case 'skip':
      return 'skipped';
    default:
      return null;
  }
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/**
 * Reads one report, answering the tests it named and why it named no more.
 *
 * One pass over the lines: each line is parsed on its own, so a report of interleaved packages
 * costs one parse per line and nothing more.
 */
export function parseGoTestJson(bytes: Buffer): ParsedTests {
  if (bytes.length > MAX_REPORT_BYTES) {
    return {
      tests: [],
      failed_packages: [],
      problem: `the report is ${String(bytes.length)} bytes, over the ${String(MAX_REPORT_BYTES)} this reader looks at`,
    };
  }

  const tests: ReportedTest[] = [];
  /** Where each test sits in `tests`, by its package and name. */
  const at = new Map<string, number>();
  /** The tests the report opened and has not given a result yet. */
  const pending = new Set<string>();
  const failedPackages: string[] = [];
  /** The packages already counted, so a report naming the same one twice costs one entry. */
  const seenFailed = new Set<string>();
  let moreFailed = 0;
  let ignored = 0;
  let cut: string | null = null;

  for (const line of bytes.toString('utf8').split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    if (!trimmed.startsWith('{')) {
      ignored += 1;
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      ignored += 1;
      continue;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      ignored += 1;
      continue;
    }
    const event = parsed as Event;
    const pkg = text(event.Package);
    const name = text(event.Test);

    if (name === null) {
      // A package that did not build decides nothing about a test, and it is worth naming.
      if (text(event.Action) === 'fail' && text(event.FailedBuild) !== null) {
        const failed = rawName(text(event.FailedBuild) as string).name;
        if (seenFailed.has(failed)) continue;
        seenFailed.add(failed);
        if (failedPackages.length < MAX_FAILED_PACKAGES) failedPackages.push(failed);
        else moreFailed += 1;
      }
      continue;
    }

    if (cut !== null) continue;
    const key = `${pkg ?? ''}\u0000${name}`;
    const outcome = outcomeOf(String(event.Action ?? ''));
    if (outcome === null) {
      if (String(event.Action ?? '') !== 'run') continue;
      if (at.has(key)) continue;
      if (tests.length >= MAX_TESTS) {
        cut = `the report names more than ${String(MAX_TESTS)} tests; the rest was not read`;
        continue;
      }
      at.set(key, tests.length);
      pending.add(key);
      const kept = rawName(pkg === null ? name : `${pkg} > ${name}`);
      tests.push({ name: kept.name, outcome: 'skipped', truncated: kept.truncated });
      continue;
    }

    const index = at.get(key);
    if (index === undefined) {
      // A closing action for a test the report never opened still named a result.
      if (tests.length >= MAX_TESTS) {
        cut = `the report names more than ${String(MAX_TESTS)} tests; the rest was not read`;
        continue;
      }
      at.set(key, tests.length);
      const named = rawName(pkg === null ? name : `${pkg} > ${name}`);
      tests.push({ name: named.name, outcome, truncated: named.truncated });
      continue;
    }
    pending.delete(key);
    const kept = tests[index] as ReportedTest;
    tests[index] = { name: kept.name, outcome, truncated: kept.truncated === true };
  }

  const problems: string[] = [];
  if (cut !== null) problems.push(cut);
  else if (tests.length === 0) problems.push('the report holds no test result');
  if (ignored > 0) problems.push(`${String(ignored)} line(s) of the report are not a test event and were skipped`);
  if (moreFailed > 0) {
    problems.push(
      `${String(seenFailed.size)} packages did not build; the first ${String(MAX_FAILED_PACKAGES)} are named and ${String(moreFailed)} more were not kept`,
    );
  }
  if (pending.size > 0) {
    problems.push(
      `${String(pending.size)} test(s) the report started were never given a result, so they are not run`,
    );
  }

  return { tests, failed_packages: failedPackages, problem: problems.length === 0 ? null : problems.join('; ') };
}
