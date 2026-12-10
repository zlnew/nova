/**
 * The two static gates a run decides from the changed paths, after the merge and before any
 * check.
 *
 * `allowed-paths` reads the changed paths of the diff and refuses one the profile — or the
 * task's narrower list — does not allow. `config-change` refuses a changed `nova.yaml` unless
 * the bytes in the merge result are the bytes that were approved, and refuses a change to a
 * file a check declares in `files`, which only a waiver may pass.
 *
 * The third static gate reads one diff per file rather than one list of paths, so it lives in
 * its own module (`./integrity.ts`); a run decides the three in the order the run prescribes.
 *
 * Everything here is read from the merge result by its commit, through the clone: the diff is
 * `git diff <target tip>...<head>` (the merge base against the head, the shape step 3 of the
 * run prescribes) and the config's bytes are `git show <merge result>:nova.yaml`. The checkout
 * is never read, because a check may have changed the worktree and its HEAD by the time
 * anything here would look at it.
 *
 * The bytes of a changed `nova.yaml` are kept in the blob store and named in the gate's
 * artifacts, so the owner can approve exactly the version the run verified, long after the
 * checkout is gone.
 *
 * Both gates are bounded: the diff is read with a byte ceiling and at most `MAX_DIFF_PATHS`
 * paths, and a diff past either is a finding instead of a walk a hostile repository could make
 * endless. A gate that cannot read what it judges is `INCONCLUSIVE`, never a pass.
 */
import { CONFIG_FILE } from '../config/model.ts';
import { sha256Hex } from '../core/canonical.ts';
import { MAX_TEXT_FILE_BYTES } from '../core/files.ts';
import { anyPathMatches } from '../specs/paths.ts';
import type { BlobStore } from '../store/blobs.ts';
import { GIT_TIMEOUT_MS, gitCause, localGitEnv, runGit } from './git.ts';
import type { Artifact, GateEvidence, GateFinding } from './types.ts';

/** The most paths one diff may name before the gates refuse to judge it. */
export const MAX_DIFF_PATHS = 10_000;

/** The most bytes the changed-path list of one diff may take. */
const MAX_DIFF_BYTES = 8 * 1024 * 1024;

/** What the gates are told about the run they judge. */
export interface GateInputs {
  /** The sha256 of the `nova.yaml` bytes that were approved when the run was claimed. */
  readonly config_digest: string;
  /** The profile's allowed paths; empty means no restriction. */
  readonly allowed_paths: readonly string[];
  /** The task's narrowing of the profile's list; empty means no narrowing. */
  readonly task_allowed_paths: readonly string[];
  /** Every `files` glob the checks the profile runs declare, in declared order. */
  readonly check_files: readonly string[];
  /**
   * The profile's per-language test patterns, keyed as the pattern table names a language. A
   * language it does not name uses that row's default, so this is empty for most profiles.
   */
  readonly test_patterns?: Readonly<Record<string, unknown>> | undefined;
}

export interface StaticGateOptions {
  /** The clone the merge result and its history are read from. */
  readonly clone: string;
  readonly head: string;
  readonly target_tip: string;
  /** The merge result's commit: whose content the run judged. */
  readonly merge: string;
  readonly inputs: GateInputs;
  readonly blobs: BlobStore;
  readonly env: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
  /** The most paths a diff may name; `MAX_DIFF_PATHS` unless a caller bounds it tighter. */
  readonly maxPaths?: number | undefined;
  readonly now?: (() => Date) | undefined;
}

/** What reading the diff came to: its paths, or what stopped it. */
type DiffRead =
  | { readonly kind: 'paths'; readonly paths: readonly string[] }
  | { readonly kind: 'unreadable'; readonly kindOfFinding: 'diff_unreadable' | 'diff_too_large'; readonly text: string };

/**
 * Whether a path is one a glob may be matched against.
 *
 * A path that climbs with `..`, starts at the root or carries a backslash is not a repo-relative
 * POSIX path, so no allowed glob is ever said to match it: a path nobody can name is a path
 * nobody allowed.
 */
export function isRepoRelativePath(path: string): boolean {
  if (path === '' || path.startsWith('/') || path.includes('\\')) return false;
  return !path.split('/').includes('..');
}

function globMatchesAny(globs: readonly string[], path: string): boolean {
  return isRepoRelativePath(path) && anyPathMatches(globs, path);
}

/** The paths one record of `git diff --name-status -z` names: both sides of a rename. */
function pathsOfRecord(status: string, fields: readonly string[]): string[] {
  if (status.startsWith('R') || status.startsWith('C')) return fields.slice(0, 2);
  return fields.slice(0, 1);
}

/**
 * The changed paths of `merge-base(target tip, head)..head`, or why they could not be read.
 *
 * The list is read with three dots, so the base is what the two commits share and the change
 * judged is the head's own. A rename names both of its paths, because both were touched. The
 * list is bounded twice: by the bytes git may print, and by the paths this module will walk.
 */
async function changedPaths(options: StaticGateOptions): Promise<DiffRead> {
  const maxPaths = options.maxPaths ?? MAX_DIFF_PATHS;
  const result = await runGit(
    ['diff', '--name-status', '-z', '--find-renames', `${options.target_tip}...${options.head}`],
    {
      cwd: options.clone,
      env: localGitEnv(options.env),
      timeoutMs: options.timeoutMs ?? GIT_TIMEOUT_MS,
      maxBytes: MAX_DIFF_BYTES,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    },
  );
  if (result.failure !== null) {
    // Only an overrun of the byte bound is a diff that is too large; a timeout, a stop or a
    // git that could not start say what they are.
    const tooLarge = result.failure.startsWith('output over ');
    return {
      kind: 'unreadable',
      kindOfFinding: tooLarge ? 'diff_too_large' : 'diff_unreadable',
      text: tooLarge
        ? `git could not print the diff within ${String(MAX_DIFF_BYTES)} bytes: ${result.failure}`
        : `the diff could not be read: ${result.failure}`,
    };
  }
  if (result.code !== 0) {
    return { kind: 'unreadable', kindOfFinding: 'diff_unreadable', text: `the diff could not be read: ${gitCause(result)}` };
  }

  const fields = result.stdout.split('\u0000');
  const paths: string[] = [];
  let index = 0;
  while (index < fields.length) {
    const status = fields[index] as string;
    index += 1;
    if (status === '') continue;
    const width = status.startsWith('R') || status.startsWith('C') ? 2 : 1;
    const named = fields.slice(index, index + width);
    index += width;
    if (named.length < width) break;
    for (const path of pathsOfRecord(status, named)) {
      paths.push(path);
      if (paths.length > maxPaths) {
        return {
          kind: 'unreadable',
          kindOfFinding: 'diff_too_large',
          text: `the diff names more than ${String(maxPaths)} paths, which is more than this gate judges`,
        };
      }
    }
  }
  return { kind: 'paths', paths };
}

/** A gate that could not be decided, in the shape the evidence rows expect. */
function undecidable(
  gate: string,
  options: StaticGateOptions,
  started: string,
  read: Extract<DiffRead, { kind: 'unreadable' }>,
): GateEvidence {
  return {
    gate,
    result: 'INCONCLUSIVE',
    findings: [{ file: '', line: null, kind: read.kindOfFinding, text: read.text }],
    summary: read.text,
    started_at: started,
    ended_at: endedAt(options, started),
    artifacts: [],
  };
}

function endedAt(options: StaticGateOptions, started: string): string {
  const at = options.now?.() ?? new Date();
  const ended = at.toISOString();
  return ended < started ? started : ended;
}

/**
 * `allowed-paths`: every path of the diff against the profile's globs, narrowed by the task's.
 *
 * With neither list declared every path is allowed, and the gate says so in a finding of its
 * own so the report can show it. A path refused by the profile and one refused only by the
 * task are told apart, because they are two different lists to widen.
 */
function allowedPathsGate(options: StaticGateOptions, paths: readonly string[], started: string): GateEvidence {
  const profile = options.inputs.allowed_paths;
  const task = options.inputs.task_allowed_paths;
  const findings: GateFinding[] = [];

  if (profile.length === 0 && task.length === 0) {
    findings.push({
      file: '',
      line: null,
      kind: 'no_allowed_paths',
      text: 'no allowed paths are declared, so every path the diff touches is allowed',
    });
    return {
      gate: 'allowed-paths',
      result: 'PASS',
      findings,
      summary: `no allowed paths are declared, so every path of the ${String(paths.length)} the diff touches is allowed`,
      started_at: started,
      ended_at: endedAt(options, started),
      artifacts: [],
    };
  }

  for (const path of paths) {
    if (profile.length > 0 && !globMatchesAny(profile, path)) {
      findings.push({
        file: path,
        line: null,
        kind: 'path_not_allowed',
        text: "the profile's allowed paths do not match this path",
      });
      continue;
    }
    if (task.length > 0 && !globMatchesAny(task, path)) {
      findings.push({ file: path, line: null, kind: 'path_not_allowed', text: "the task's allowed paths do not match this path" });
    }
  }

  const refused = findings.filter((finding) => finding.kind === 'path_not_allowed');
  const summary =
    refused.length === 0
      ? `every path of the ${String(paths.length)} the diff touches is allowed`
      : `${String(refused.length)} of the ${String(paths.length)} paths the diff touches are outside the allowed paths: ${refused
          .map((finding) => finding.file)
          .join(', ')}`;
  return {
    gate: 'allowed-paths',
    result: refused.length === 0 ? 'PASS' : 'FAIL',
    findings,
    summary,
    started_at: started,
    ended_at: endedAt(options, started),
    artifacts: [],
  };
}

/** The merge result's own `nova.yaml`, as the bytes git holds in that commit. */
type ConfigRead =
  | { readonly kind: 'bytes'; readonly text: string; readonly bytes: Buffer }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unreadable'; readonly text: string };

async function mergeConfig(options: StaticGateOptions): Promise<ConfigRead> {
  const read = await runGit(['show', `${options.merge}:${CONFIG_FILE}`], {
    cwd: options.clone,
    env: localGitEnv(options.env),
    timeoutMs: options.timeoutMs ?? GIT_TIMEOUT_MS,
    maxBytes: MAX_TEXT_FILE_BYTES,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  if (read.failure !== null) return { kind: 'unreadable', text: `the merge result's ${CONFIG_FILE} could not be read: ${read.failure}` };
  if (read.code !== 0) {
    // A commit that holds no such path is a deleted config, which is a change like any other.
    const absent = await runGit(['cat-file', '-e', `${options.merge}:${CONFIG_FILE}`], {
      cwd: options.clone,
      env: localGitEnv(options.env),
      timeoutMs: options.timeoutMs ?? GIT_TIMEOUT_MS,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    if (absent.failure === null && absent.code !== 0) return { kind: 'absent' };
    return { kind: 'unreadable', text: `the merge result's ${CONFIG_FILE} could not be read: ${gitCause(read)}` };
  }

  // The size git reports is the size the file has; text that decodes to other bytes was not
  // the file that was approved, so it is read as unreadable rather than stored.
  const size = await runGit(['cat-file', '-s', `${options.merge}:${CONFIG_FILE}`], {
    cwd: options.clone,
    env: localGitEnv(options.env),
    timeoutMs: options.timeoutMs ?? GIT_TIMEOUT_MS,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  const bytes = Buffer.from(read.stdout, 'utf8');
  if (size.failure === null && size.code === 0 && Number(size.stdout.trim()) !== bytes.length) {
    return { kind: 'unreadable', text: `the merge result's ${CONFIG_FILE} is not text this gate can read` };
  }
  return { kind: 'bytes', text: read.stdout, bytes };
}

/**
 * `config-change`: the config's bytes in the merge result, and the files a check declares.
 *
 * A changed `nova.yaml` passes only when its bytes hash to the digest that was approved when the
 * run was claimed; those bytes are kept as the gate's artifact either way, so the owner may
 * approve them from the run. A changed file a check declares in `files` fails and names the file:
 * only a waiver passes that one.
 */
async function configChangeGate(options: StaticGateOptions, paths: readonly string[], started: string): Promise<GateEvidence> {
  const findings: GateFinding[] = [];
  const artifacts: Artifact[] = [];
  const notes: string[] = [];

  if (paths.includes(CONFIG_FILE)) {
    const read = await mergeConfig(options);
    if (read.kind === 'absent') {
      findings.push({
        file: CONFIG_FILE,
        line: null,
        kind: 'config_changed',
        text: `the merge result deletes ${CONFIG_FILE} and holds no version to compare with the approved one`,
      });
      notes.push(`the merge result deletes ${CONFIG_FILE}`);
    } else if (read.kind === 'unreadable') {
      findings.push({ file: CONFIG_FILE, line: null, kind: 'config_changed', text: read.text });
      notes.push(read.text);
    } else {
      const digest = sha256Hex(read.bytes);
      artifacts.push({ name: CONFIG_FILE, digest: options.blobs.put(read.bytes), bytes: read.bytes.length });
      if (digest === options.inputs.config_digest) {
        notes.push(`the merge result's ${CONFIG_FILE} is the approved version`);
      } else {
        findings.push({
          file: CONFIG_FILE,
          line: null,
          kind: 'config_changed',
          text: `the merge result's ${CONFIG_FILE} (${digest.slice(0, 8)}) is not the approved version (${options.inputs.config_digest.slice(0, 8)})`,
        });
        notes.push(`the merge result changed ${CONFIG_FILE}`);
      }
    }
  }

  for (const path of paths) {
    if (path === CONFIG_FILE) continue;
    if (!globMatchesAny(options.inputs.check_files, path)) continue;
    findings.push({
      file: path,
      line: null,
      kind: 'declared_file_changed',
      text: 'a check declares this file, so changing it needs a waiver',
    });
    notes.push(`a check declares ${path}`);
  }

  const failed = findings.length > 0;
  const summary = failed
    ? findings.map((finding) => `${finding.file === '' ? '' : `${finding.file}: `}${finding.text}`).join('; ')
    : notes.length === 0
      ? `neither ${CONFIG_FILE} nor a file a check declares changed`
      : notes.join('; ');
  return {
    gate: 'config-change',
    result: failed ? 'FAIL' : 'PASS',
    findings,
    summary,
    started_at: started,
    ended_at: endedAt(options, started),
    artifacts,
  };
}

/**
 * Decides both gates, in the order the run prescribes: `allowed-paths`, then `config-change`.
 *
 * One diff is read for both. A diff that could not be read leaves both gates undecided rather
 * than passing anything, and each gate's row states what it read and came to.
 */
export async function runStaticGates(options: StaticGateOptions): Promise<GateEvidence[]> {
  const started = (options.now?.() ?? new Date()).toISOString();
  const read = await changedPaths(options);
  if (read.kind === 'unreadable') {
    return [undecidable('allowed-paths', options, started, read), undecidable('config-change', options, started, read)];
  }
  const allowed = allowedPathsGate(options, read.paths, started);
  const config = await configChangeGate(options, read.paths, started);
  return [allowed, config];
}
