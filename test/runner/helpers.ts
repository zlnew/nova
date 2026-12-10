import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ConfigCheck } from '../../src/config/model.ts';
import type { CloneLocks } from '../../src/runner/lock.ts';
import type { RunDeps, RunEvidence, RunResult, RunnerRepo } from '../../src/runner/run.ts';
import { runVerification, type GateInputs } from '../../src/runner/run.ts';
import { resolveStateLayout, type StateLayout } from '../../src/service/home.ts';
import { createBlobStore, type BlobStore } from '../../src/store/blobs.ts';
import { ulid } from '../../src/store/id.ts';
import { sandboxEnv } from '../registry/helpers.ts';

/**
 * A repository world a verification run can work in.
 *
 * `upstream` is the bare repository the clone's `origin` names, `owner` is the clone an owner
 * works in, and every commit the tests make is pushed to `upstream`, so a fetch finds them the
 * way it finds a branch on GitHub. Nothing here reaches a network or the real home directory.
 */
export interface Fixture {
  readonly root: string;
  readonly layout: StateLayout;
  readonly blobs: BlobStore;
  /** The service environment a run reads its declared values from. */
  readonly env: NodeJS.ProcessEnv;
  /** The bare repository `origin` points at. */
  readonly upstream: string;
  /** The owner's clone; the bare clone's remote `local`. */
  readonly owner: string;
  /** The folder every commit is made in, so a test can shape a history git would not fake. */
  readonly seed: string;
  readonly repo: RunnerRepo;
  /** Evidence every run of this fixture stored, in order. */
  readonly stored: RunEvidence[];
  /** The bare clone the runner builds, for one repository id. */
  bare(repoId?: string): string;
  git(cwd: string, args: readonly string[]): string;
  /** Commits `files` on a branch started at `from`, pushes it, and returns the new commit. */
  commit(branch: string, from: string, files: Record<string, string>, message: string): string;
  rev(ref: string): string;
  deps(overrides?: DepsOverrides): RunDeps;
  run(options: RunOptions): Promise<RunResult>;
  dispose(): void;
}

export interface DepsOverrides {
  readonly signal?: AbortSignal | undefined;
  readonly graceMs?: number | undefined;
  readonly limits?: { readonly outputBytes: number; readonly reportBytes: number } | undefined;
  readonly timeoutMs?: number | undefined;
  readonly store?: ((evidence: RunEvidence) => void | Promise<void>) | undefined;
  readonly locks?: CloneLocks | undefined;
}

export interface RunOptions {
  readonly head: string;
  readonly targetTip: string;
  readonly checks?: readonly ConfigCheck[] | undefined;
  /** The static gates the run decides, when a test judges them too. */
  readonly gates?: GateInputs | undefined;
  readonly deps?: DepsOverrides | undefined;
}

/** A token planted in the service environment: no check output or stored report may hold it. */
export const PLANTED_TOKEN = 'planted-runner-secret-0123';

/** `git` for building fixtures: no system or user config can change what a test sets up. */
function gitEnv(root: string): NodeJS.ProcessEnv {
  return { ...sandboxEnv(root), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
}

export function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), `nova-runner-${String(process.pid)}-`));
  mkdirSync(join(root, 'owner-home'), { recursive: true });
  const layout = resolveStateLayout({ env: { NOVA_HOME: join(root, 'nova') } });
  const blobs = createBlobStore(layout.blobs);
  const upstream = join(root, 'upstream.git');
  const seed = join(root, 'seed');
  const owner = join(root, 'owner');

  const git = (cwd: string, args: readonly string[]): string =>
    execFileSync('git', [...args], { cwd, env: gitEnv(root), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

  mkdirSync(seed, { recursive: true });
  git(seed, ['init', '--quiet', '-b', 'main']);
  git(seed, ['config', '--local', 'user.name', 'Owner']);
  git(seed, ['config', '--local', 'user.email', 'owner@example.test']);
  writeFileSync(join(seed, 'README.md'), 'base\n');
  git(seed, ['add', '.']);
  git(seed, ['commit', '--quiet', '-m', 'base']);
  git(root, ['init', '--bare', '--quiet', upstream]);
  git(seed, ['remote', 'add', 'origin', upstream]);
  git(seed, ['push', '--quiet', '-u', 'origin', 'main']);
  git(root, ['clone', '--quiet', upstream, owner]);

  const repo: RunnerRepo = { id: ulid(), clone_path: owner, remote_url: upstream };
  const stored: RunEvidence[] = [];

  const built: Fixture = {
    root,
    layout,
    blobs,
    env: {
      ...sandboxEnv(root),
      PATH: process.env['PATH'] ?? '/usr/local/bin:/usr/bin:/bin',
      LANG: 'C.UTF-8',
      GH_TOKEN: PLANTED_TOKEN,
      NOVA_TEST: '1',
    },
    upstream,
    owner,
    seed,
    repo,
    stored,
    bare: (repoId) => join(layout.clones, `${repoId ?? repo.id}.git`),
    git,
    commit: (branch, from, files, message) => {
      git(seed, ['checkout', '--quiet', '-B', branch, from]);
      for (const [path, text] of Object.entries(files)) {
        const target = join(seed, path);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, text);
      }
      git(seed, ['add', '-A']);
      git(seed, ['commit', '--quiet', '-m', message]);
      git(seed, ['push', '--quiet', 'origin', branch]);
      return git(seed, ['rev-parse', 'HEAD']).trim();
    },
    rev: (ref) => git(seed, ['rev-parse', ref]).trim(),
    deps: (overrides = {}) => ({
      layout,
      blobs,
      env: built.env,
      store: overrides.store ?? ((evidence) => void stored.push(evidence)),
      ...(overrides.signal === undefined ? {} : { signal: overrides.signal }),
      ...(overrides.graceMs === undefined ? {} : { graceMs: overrides.graceMs }),
      ...(overrides.limits === undefined ? {} : { limits: overrides.limits }),
      ...(overrides.timeoutMs === undefined ? {} : { timeoutMs: overrides.timeoutMs }),
      ...(overrides.locks === undefined ? {} : { locks: overrides.locks }),
    }),
    run: (options) =>
      runVerification(
        {
          run_id: ulid(),
          repo,
          head: options.head,
          target_tip: options.targetTip,
          checks: options.checks ?? [],
          ...(options.gates === undefined ? {} : { gates: options.gates }),
        },
        built.deps(options.deps ?? {}),
      ),
    dispose: () => {
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    },
  };
  return built;
}

/** One check from an approved config, in the shape the config reader produces. */
export function check(name: string, run: string, overrides: Partial<ConfigCheck> = {}): ConfigCheck {
  return {
    name,
    run,
    setup: null,
    timeout_seconds: 30,
    env: [],
    report: 'none',
    proves: `${name} passes on the merge result`,
    files: [],
    ...overrides,
  };
}

/** Every path under a directory, so a test can say what a run left behind. */
export function pathsUnder(directory: string): string[] {
  try {
    return readdirSync(directory, { recursive: true, encoding: 'utf8' });
  } catch {
    return [];
  }
}

/** The paths under `directory` that git's own bookkeeping still holds for a clone. */
export function worktreesOf(f: Fixture, clone: string): string[] {
  return f
    .git(clone, ['worktree', 'list', '--porcelain'])
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length));
}
