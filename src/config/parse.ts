/**
 * Reading and validating a `nova.yaml`.
 *
 * The file is an owner's, so every refusal names the line to fix: a config that cannot be
 * applied is refused as a whole, with every problem found, and never half-applied. Unknown
 * keys are refused rather than ignored, because a key nobody reads is a setting the owner
 * believes in and does not get.
 *
 * Nothing here supplies a default that carries meaning: the only defaults are the documented
 * ranges' midpoints and the empty collections.
 */
import { isMap, LineCounter, parseDocument } from 'yaml';
import { refusedError } from '../core/errors.ts';
import {
  CONFIG_FILE,
  type Config,
  type ConfigCheck,
  type ConfigProfile,
  type ConfigRule,
  type MergeMethod,
  type Merger,
  type ReportFormat,
} from './model.ts';

/** Defaults for the keys a config may leave out. */
const DEFAULT_LEASE_HOURS = 4;
const DEFAULT_POLL_SECONDS = 60;
const DEFAULT_WAIVER_DAYS = 14;
const DEFAULT_CHECK_TIMEOUT = 900;

const ROOT_KEYS = ['version', 'specs', 'default_profile', 'lease_hours', 'poll_seconds', 'waiver_days', 'checks', 'profiles', 'rules'];
const CHECK_KEYS = ['run', 'setup', 'timeout_seconds', 'env', 'report', 'proves', 'files'];
const PROFILE_KEYS = ['checks', 'allowed_paths', 'owner_review', 'test_patterns'];
const RULE_KEYS = ['source', 'target', 'merger', 'profile', 'method'];

const CHECK_NAME = /^[a-z][a-z0-9-]*$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MERGERS: readonly Merger[] = ['nova', 'owner'];
const METHODS: readonly MergeMethod[] = ['merge', 'squash', 'rebase'];
const REPORTS: readonly ReportFormat[] = ['junit', 'go-test-json', 'none'];

type Path = readonly (string | number)[];

interface Problem {
  /** Path to the offending value, or to the mapping that holds an offending key. */
  readonly path: Path;
  /** Set when the problem is the key itself, so the line points at the key. */
  readonly key?: string;
  readonly message: string;
}

type Row = Record<string, unknown>;

function isRecord(value: unknown): value is Row {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The refusal for a config with problems, each on its own line. */
function invalid(name: string, lines: readonly string[]): Error {
  return refusedError(
    `${name} is not valid:\n${lines.map((line) => `  ${line}`).join('\n')}`,
    'Fix the lines named above, then approve the file again.',
  );
}

function rejectUnknown(record: Row, allowed: readonly string[], path: Path, problems: Problem[]): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) problems.push({ path, key, message: `unknown key "${key}"` });
  }
}

function stringAt(value: unknown, path: Path, label: string, problems: Problem[], required = false): string | undefined {
  if (value === undefined) {
    if (required) problems.push({ path, message: `${label} is required` });
    return undefined;
  }
  if (typeof value !== 'string' || value.trim() === '') {
    problems.push({ path, message: `${label} must be text` });
    return undefined;
  }
  return value;
}

function stringListAt(
  value: unknown,
  path: Path,
  label: string,
  problems: Problem[],
  shape = 'a list of text',
): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    problems.push({ path, message: `${label} must be ${shape}` });
    return undefined;
  }
  const items: string[] = [];
  for (const [index, entry] of value.entries()) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      problems.push({ path: [...path, index], message: `${label} lists a value that is not text` });
      continue;
    }
    items.push(entry);
  }
  return items;
}

function globsAt(value: unknown, path: Path, label: string, problems: Problem[]): string[] | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string') {
    if (value.trim() === '') {
      problems.push({ path, message: `${label} must be a glob or a list of globs` });
      return undefined;
    }
    return [value];
  }
  if (!Array.isArray(value)) {
    problems.push({ path, message: `${label} must be a glob or a list of globs` });
    return undefined;
  }
  const globs: string[] = [];
  for (const [index, entry] of value.entries()) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      problems.push({ path: [...path, index], message: `${label} lists a value that is not a glob` });
      continue;
    }
    globs.push(entry);
  }
  return globs;
}

function intAt(
  value: unknown,
  path: Path,
  label: string,
  min: number,
  max: number,
  fallback: number,
  problems: Problem[],
): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    problems.push({ path, message: `${label} must be from ${min} to ${max}, not ${JSON.stringify(value)}` });
    return fallback;
  }
  if (value < min || value > max) {
    problems.push({ path, message: `${label} must be from ${min} to ${max}, not ${value}` });
    return fallback;
  }
  return value;
}

function booleanAt(value: unknown, path: Path, label: string, problems: Problem[]): boolean {
  if (value === undefined) return false;
  if (typeof value !== 'boolean') {
    problems.push({ path, message: `${label} must be true or false` });
    return false;
  }
  return value;
}

function reportAt(value: unknown, path: Path, label: string, problems: Problem[]): ReportFormat {
  if (value === undefined) return 'none';
  if (typeof value !== 'string' || !(REPORTS as readonly string[]).includes(value)) {
    problems.push({ path, message: `${label} must be junit, go-test-json or none` });
    return 'none';
  }
  return value as ReportFormat;
}

function mergerAt(value: unknown, path: Path, label: string, problems: Problem[]): Merger {
  if (typeof value !== 'string' || !(MERGERS as readonly string[]).includes(value)) {
    problems.push({ path, message: `${label} must be nova or owner` });
    return 'owner';
  }
  return value as Merger;
}

function methodAt(value: unknown, path: Path, problems: Problem[]): MergeMethod | null {
  // A rule that names Nova must say how it merges; that is checked where the rule is built.
  if (value === undefined) return null;
  if (typeof value !== 'string' || !(METHODS as readonly string[]).includes(value)) {
    problems.push({ path, message: `method must be merge, squash or rebase` });
    return null;
  }
  return value as MergeMethod;
}

function buildChecks(value: unknown, problems: Problem[]): Record<string, ConfigCheck> {
  const checks: Record<string, ConfigCheck> = {};
  if (value === undefined) return checks;
  if (!isRecord(value)) {
    problems.push({ path: ['checks'], message: 'checks must be a mapping from check name to its settings' });
    return checks;
  }

  for (const [name, settings] of Object.entries(value)) {
    const path: Path = ['checks', name];
    if (!CHECK_NAME.test(name)) {
      problems.push({
        path,
        message: `"${name}" is not a check name: lowercase letters, digits and hyphens, starting with a letter`,
      });
    }
    if (!isRecord(settings)) {
      problems.push({ path, message: `check "${name}" must be a mapping of settings` });
      continue;
    }
    rejectUnknown(settings, CHECK_KEYS, path, problems);

    const run = stringAt(settings['run'], [...path, 'run'], `check "${name}" run`, problems, true);
    const proves = stringAt(settings['proves'], [...path, 'proves'], `check "${name}" proves`, problems, true);
    if (proves !== undefined && proves.includes('\n')) {
      problems.push({ path: [...path, 'proves'], message: `check "${name}" proves must be one line` });
    }
    const setup = stringAt(settings['setup'], [...path, 'setup'], `check "${name}" setup`, problems);
    const timeoutSeconds = intAt(
      settings['timeout_seconds'],
      [...path, 'timeout_seconds'],
      'timeout_seconds',
      1,
      7200,
      DEFAULT_CHECK_TIMEOUT,
      problems,
    );
    const report = reportAt(settings['report'], [...path, 'report'], 'report', problems);
    const env =
      stringListAt(settings['env'], [...path, 'env'], `check "${name}" env`, problems, 'a list of environment variable names') ??
      [];
    for (const [index, variable] of env.entries()) {
      if (!ENV_NAME.test(variable)) {
        problems.push({ path: [...path, 'env', index], message: `"${variable}" is not an environment variable name` });
      }
    }
    const files =
      stringListAt(settings['files'], [...path, 'files'], `check "${name}" files`, problems, 'a list of file globs') ?? [];

    checks[name] = {
      name,
      run: run ?? '',
      setup: setup ?? null,
      timeout_seconds: timeoutSeconds,
      env,
      report,
      proves: proves ?? '',
      files,
    };
  }
  return checks;
}

function buildProfiles(value: unknown, checks: Readonly<Record<string, ConfigCheck>>, problems: Problem[]): Record<string, ConfigProfile> {
  const profiles: Record<string, ConfigProfile> = {};
  if (value === undefined) return profiles;
  if (!isRecord(value)) {
    problems.push({ path: ['profiles'], message: 'profiles must be a mapping from profile name to its settings' });
    return profiles;
  }

  for (const [name, settings] of Object.entries(value)) {
    const path: Path = ['profiles', name];
    if (!isRecord(settings)) {
      problems.push({ path, message: `profile "${name}" must be a mapping of settings` });
      continue;
    }
    rejectUnknown(settings, PROFILE_KEYS, path, problems);

    const names =
      stringListAt(settings['checks'], [...path, 'checks'], `profile "${name}" checks`, problems, 'a list of check names') ?? [];
    for (const [index, check] of names.entries()) {
      if (checks[check] === undefined) {
        problems.push({
          path: [...path, 'checks', index],
          message: `profile "${name}" names the check "${check}", which no check declares`,
        });
      }
    }
    const allowedPaths = stringListAt(
      settings['allowed_paths'],
      [...path, 'allowed_paths'],
      `profile "${name}" allowed_paths`,
      problems,
      'a list of path globs',
    );
    const testPatterns = settings['test_patterns'];
    if (testPatterns !== undefined && !isRecord(testPatterns)) {
      problems.push({ path: [...path, 'test_patterns'], message: `profile "${name}" test_patterns must be a mapping` });
    }

    profiles[name] = {
      name,
      checks: names,
      allowed_paths: allowedPaths ?? null,
      owner_review: booleanAt(settings['owner_review'], [...path, 'owner_review'], `profile "${name}" owner_review`, problems),
      test_patterns: isRecord(testPatterns) ? testPatterns : {},
    };
  }
  return profiles;
}

function buildRules(value: unknown, profiles: Readonly<Record<string, ConfigProfile>>, problems: Problem[]): ConfigRule[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    problems.push({ path: ['rules'], message: 'rules must be a list, in the order they are tried' });
    return [];
  }

  return value.map((entry, index) => {
    const path: Path = ['rules', index];
    const label = `rule ${index + 1}`;
    if (!isRecord(entry)) {
      problems.push({ path, message: `${label} must be a mapping of settings` });
      return { source: [], target: [], merger: 'owner', profile: '', method: null };
    }
    rejectUnknown(entry, RULE_KEYS, path, problems);

    // A missing glob is one problem; a glob of the wrong shape is reported by globsAt.
    const source = globsAt(entry['source'], [...path, 'source'], `${label} source`, problems) ?? [];
    if (entry['source'] === undefined) problems.push({ path: [...path, 'source'], message: `${label} needs a source glob` });
    const target = globsAt(entry['target'], [...path, 'target'], `${label} target`, problems) ?? [];
    if (entry['target'] === undefined) problems.push({ path: [...path, 'target'], message: `${label} needs a target glob` });

    const merger = mergerAt(entry['merger'], [...path, 'merger'], `${label} merger`, problems);
    const profile = stringAt(entry['profile'], [...path, 'profile'], `${label} profile`, problems, true);
    if (profile !== undefined && profiles[profile] === undefined) {
      problems.push({ path: [...path, 'profile'], message: `${label} names the profile "${profile}", which no profile declares` });
    }
    const method = methodAt(entry['method'], [...path, 'method'], problems);
    if (method === null && entry['method'] === undefined && merger === 'nova') {
      problems.push({
        path: [...path, 'method'],
        message: `${label} names Nova as its merger without a method. Add method: merge, squash or rebase`,
      });
    }

    return { source, target, merger, profile: profile ?? '', method };
  });
}

function build(data: unknown, problems: Problem[]): Config {
  if (!isRecord(data)) {
    problems.push({ path: [], message: `${CONFIG_FILE} must hold a mapping of settings` });
    return {
      version: 1,
      specs: [],
      default_profile: '',
      lease_hours: DEFAULT_LEASE_HOURS,
      poll_seconds: DEFAULT_POLL_SECONDS,
      waiver_days: DEFAULT_WAIVER_DAYS,
      checks: {},
      profiles: {},
      rules: [],
    };
  }
  rejectUnknown(data, ROOT_KEYS, [], problems);

  if (data['version'] !== 1) {
    problems.push({ path: ['version'], message: 'version must be 1' });
  }

  const specs = stringListAt(data['specs'], ['specs'], 'specs', problems, 'a list of file globs') ?? [];
  const leaseHours = intAt(data['lease_hours'], ['lease_hours'], 'lease_hours', 1, 72, DEFAULT_LEASE_HOURS, problems);
  const pollSeconds = intAt(data['poll_seconds'], ['poll_seconds'], 'poll_seconds', 15, 900, DEFAULT_POLL_SECONDS, problems);
  const waiverDays = intAt(data['waiver_days'], ['waiver_days'], 'waiver_days', 1, 90, DEFAULT_WAIVER_DAYS, problems);

  const checks = buildChecks(data['checks'], problems);
  const profiles = buildProfiles(data['profiles'], checks, problems);

  const defaultProfile = stringAt(data['default_profile'], ['default_profile'], 'default_profile', problems, true);
  if (defaultProfile !== undefined && profiles[defaultProfile] === undefined) {
    problems.push({
      path: ['default_profile'],
      message: `default_profile names "${defaultProfile}", which no profile declares`,
    });
  }
  const rules = buildRules(data['rules'], profiles, problems);

  return {
    version: 1,
    specs,
    default_profile: defaultProfile ?? '',
    lease_hours: leaseHours,
    poll_seconds: pollSeconds,
    waiver_days: waiverDays,
    checks,
    profiles,
    rules,
  };
}

/** A node's first line, when the document still holds it. */
function lineOfNode(node: unknown, counter: LineCounter): number | undefined {
  if (node === null || node === undefined) return undefined;
  const range = (node as { range?: [number, number, number] | null }).range;
  if (range === null || range === undefined) return undefined;
  return counter.linePos(range[0]).line;
}

/** The line a problem points at: its value's, or the offending key's. */
function lineOf(
  document: ReturnType<typeof parseDocument>,
  counter: LineCounter,
  problem: Problem,
): number | undefined {
  const parent: unknown = problem.path.length === 0 ? document.contents : document.getIn([...problem.path], true);
  if (problem.key === undefined) return lineOfNode(parent, counter);
  if (!isMap(parent)) return lineOfNode(parent, counter);
  for (const item of parent.items) {
    const key = item.key as { value?: unknown } | null;
    if (key !== null && key !== undefined && key.value === problem.key) return lineOfNode(item.key, counter);
  }
  return lineOfNode(parent, counter);
}

/**
 * Parses one `nova.yaml`.
 *
 * Throws a refusal naming every problem and its line, so an invalid file can never be
 * approved by mistake; returns the whole config otherwise.
 */
export function parseConfig(text: string, options: { readonly path?: string } = {}): Config {
  const name = options.path ?? CONFIG_FILE;
  const counter = new LineCounter();
  const document = parseDocument(text, { lineCounter: counter, uniqueKeys: true });

  if (document.errors.length > 0) {
    throw invalid(
      name,
      document.errors.map((error) => error.message),
    );
  }

  const problems: Problem[] = [];
  const config = build(document.toJS(), problems);
  if (problems.length > 0) {
    throw invalid(
      name,
      problems.map((problem) => {
        const line = lineOf(document, counter, problem);
        return line === undefined ? problem.message : `line ${line}: ${problem.message}`;
      }),
    );
  }
  return config;
}
