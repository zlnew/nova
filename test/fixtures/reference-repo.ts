/**
 * The reference repository: the size a real project reaches, and the check a real project runs.
 *
 * Two thousand files in forty directories, five hundred commits and roughly thirty megabytes of
 * history, one check that takes ten seconds and writes a JUnit report citing twenty acceptance
 * criteria, and a `dev/main` target. It is generated from a seed, so two runs of a bench measure
 * the same repository, and it costs a few seconds to build.
 *
 * The histories git keeps here are real: a fetch of this remote moves real objects, a checkout
 * writes real files, and a merge reads real trees. Nothing about the timing of a run against this
 * repository is simulated.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { stringify } from 'yaml';

/** How the reference repository is built. */
export interface ReferenceRepoOptions {
  /** Seed of the generator; two builds with one seed write the same trees. */
  readonly seed?: number | undefined;
  /** Bytes of one source file. */
  readonly fileBytes?: number | undefined;
  /** Files under the source tree. */
  readonly files?: number | undefined;
  /** Directories the files are spread over. */
  readonly directories?: number | undefined;
  /** Commits in the history. */
  readonly commits?: number | undefined;
  /**
   * The environment its git calls run with, on top of the sandboxed default: a test that has put
   * the transport of a fake host on `PATH` passes it here, so the pushes the fixture makes reach
   * the bare remote and never a network.
   */
  readonly env?: Record<string, string> | undefined;
}

/** The sizes the verification plan names. */
export const REFERENCE_SIZES = {
  files: 2_000,
  directories: 40,
  commits: 500,
  /** Twelve kilobytes of incompressible text, so the packed history comes to about 30 MB. */
  fileBytes: 12 * 1024,
} as const;

/** The branch the reference repository verifies into. */
export const REFERENCE_TARGET = 'dev/main';

/** The spec file the reference repository binds. */
export const REFERENCE_SPEC_PATH = 'docs/specs/requirements.md';

/** How many criteria the reference check's report cites. */
export const REFERENCE_ACS = 20;

/** Seconds the reference check waits before it answers. */
export const REFERENCE_CHECK_SECONDS = 10;

/** A built reference repository, and the two things a test does with it. */
export interface ReferenceRepo {
  readonly name: string;
  /** The owner's working copy, and the remote it was cloned from. */
  readonly clone: string;
  readonly remoteUrl: string;
  /** The branch every task of this repository verifies into. */
  readonly target: string;
  /** The target's tip, as the remote holds it. */
  readonly base: string;
  /** The packed size of the remote, in megabytes: what a clone moves. */
  readonly historyMb: number;
  /**
   * Commits one file on a branch of its own off the target, pushes it, and answers the head.
   *
   * The branch is the one a task verifies: what a run checks out is this commit merged with the
   * target tip, which is the work a submit queues.
   */
  addHead(branch: string, file: string, text: string): string;
}

const GIT_IDENTITY = ['-c', 'user.name=Owner', '-c', 'user.email=owner@example.test'];

/** The environment the fixture's own git calls run with: confined, never the owner's config. */
function gitEnv(root: string): NodeJS.ProcessEnv {
  return {
    HOME: join(root, 'owner-home'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(root, 'owner-home', 'gitconfig'),
    PATH: process.env['PATH'],
  };
}

function git(args: readonly string[], env: NodeJS.ProcessEnv): string {
  return execFileSync('git', [...args], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** A seeded generator, so the same seed writes the same bytes on every machine. */
function generator(seed: number): () => number {
  let state = seed === 0 ? 0x2f6e2b1 : seed >>> 0;
  return () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state;
  };
}

const ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz';

/** Text that does not compress: a history of it is as large on disk as it is in the working tree. */
function bodyOf(next: () => number, bytes: number): string {
  const out: string[] = [];
  let written = 0;
  while (written < bytes) {
    let value = next();
    for (let index = 0; index < 7 && written < bytes; index += 1) {
      out.push(ALPHABET[value % ALPHABET.length] as string);
      value = Math.floor(value / ALPHABET.length);
      written += 1;
    }
  }
  return `${out.join('')}\n`;
}

/** The `nova.yaml` the reference repository binds: one check, one profile, one rule. */
export function referenceConfigText(): string {
  const junit = junitReport();
  return stringify(
    {
      version: 1,
      specs: ['docs/specs/*.md'],
      default_profile: 'standard',
      lease_hours: 4,
      checks: {
        unit: {
          // One command, so the run's own overhead is what a reader measures beside it: it waits
          // ten seconds, then files the report the criteria are read from.
          run: `sleep ${String(REFERENCE_CHECK_SECONDS)}; cat > "$NOVA_REPORT" <<'JUNIT'\n${junit}JUNIT`,
          timeout_seconds: 120,
          proves: 'the reference suite passes',
          report: 'junit',
        },
      },
      profiles: {
        standard: {
          checks: ['unit'],
          owner_review: false,
          allowed_paths: ['src/**', 'docs/**'],
        },
      },
      rules: [
        {
          source: ['feature/*'],
          target: [REFERENCE_TARGET],
          merger: 'owner',
          profile: 'standard',
          method: 'squash',
        },
      ],
    },
    { lineWidth: 0 },
  );
}

/** One JUnit report citing every criterion the reference spec declares. */
function junitReport(): string {
  const cases: string[] = [];
  for (let index = 1; index <= REFERENCE_ACS; index += 1) {
    cases.push(
      `    <testcase name="FR-101.${String(index)} the reference suite proves criterion ${String(index)}" classname="reference" file="test/reference.test.ts" time="0.001"/>`,
    );
  }
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<testsuites>',
    `  <testsuite name="reference" tests="${String(REFERENCE_ACS)}" failures="0" errors="0" skipped="0">`,
    ...cases,
    '  </testsuite>',
    '</testsuites>',
    '',
  ].join('\n');
}

/** The spec the reference repository binds: one requirement and the criteria the report cites. */
export function referenceSpecText(): string {
  const criteria: string[] = [];
  for (let index = 1; index <= REFERENCE_ACS; index += 1) {
    criteria.push(
      `- FR-101.${String(index)} WHEN the reference suite runs, it SHALL prove criterion ${String(index)}. Verify: auto`,
    );
  }
  return [
    '---',
    'id: reference-v1',
    'phase: 1',
    '---',
    '',
    '### FR-101 Read a repository of the size a real project reaches · business-rule',
    'Source: the reference repository',
    ...criteria,
    '',
  ].join('\n');
}

/**
 * Builds the repository under `root`, pushes it to a bare remote shaped like a GitHub one, and
 * answers the clone a test registers.
 *
 * The clone's `origin` is the GitHub URL, so every fetch a run makes reaches the bare remote
 * through whatever transport the test put on `PATH`, the way an install reaches GitHub.
 */
export function buildReferenceRepo(root: string, options: ReferenceRepoOptions = {}): ReferenceRepo {
  const sizes = {
    files: options.files ?? REFERENCE_SIZES.files,
    directories: options.directories ?? REFERENCE_SIZES.directories,
    commits: options.commits ?? REFERENCE_SIZES.commits,
    fileBytes: options.fileBytes ?? REFERENCE_SIZES.fileBytes,
  };
  const env = { ...gitEnv(root), ...options.env };
  const name = 'app';
  const seed = join(root, 'reference-history');
  const bare = join(root, 'remotes', `${name}.git`);

  mkdirSync(seed, { recursive: true });
  mkdirSync(dirname(bare), { recursive: true });
  git(['init', '--quiet', '--bare', seed], env);
  git(['init', '--quiet', '--bare', bare], env);

  const next = generator(options.seed ?? 1);
  const paths: string[] = [];
  const perDirectory = Math.ceil(sizes.files / sizes.directories);
  for (let index = 0; index < sizes.files; index += 1) {
    const directory = Math.floor(index / perDirectory);
    paths.push(`src/group${String(directory).padStart(2, '0')}/file${String(index % perDirectory).padStart(4, '0')}.txt`);
  }

  // One stream writes the whole history: a hundred thousand small git calls would cost a minute
  // before the repository the bench measures even existed.
  const stream = historyStream(sizes, paths, next);
  const imported = spawnSync('git', ['-C', seed, 'fast-import', '--quiet'], {
    input: stream,
    maxBuffer: 64 * 1024 * 1024,
    env,
  });
  if (imported.status !== 0) {
    throw new Error(`git fast-import failed: ${imported.stderr.toString('utf8')}`);
  }

  git(['-C', seed, 'push', '--quiet', bare, REFERENCE_TARGET], env);
  git(['-C', bare, 'symbolic-ref', 'HEAD', `refs/heads/${REFERENCE_TARGET}`], env);
  const base = git(['-C', bare, 'rev-parse', `refs/heads/${REFERENCE_TARGET}`], env);

  const clone = join(root, 'clones', name);
  mkdirSync(dirname(clone), { recursive: true });
  git(['clone', '--quiet', bare, clone], env);
  const remoteUrl = `git@github.com:acme/${name}.git`;
  git(['-C', clone, 'remote', 'set-url', 'origin', remoteUrl], env);

  return {
    name,
    clone,
    remoteUrl,
    target: REFERENCE_TARGET,
    base,
    historyMb: Math.round(packedMb(bare)),
    addHead: (branch, file, text) => {
      git(['-C', clone, 'checkout', '--quiet', '--detach', base], env);
      git(['-C', clone, 'checkout', '--quiet', '-B', branch], env);
      const full = join(clone, file);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, text);
      git(['-C', clone, ...GIT_IDENTITY, 'add', '--all'], env);
      git(['-C', clone, ...GIT_IDENTITY, 'commit', '--quiet', '--message', `the work of ${branch}`], env);
      const head = git(['-C', clone, 'rev-parse', 'HEAD'], env);
      git(['-C', clone, 'push', '--quiet', 'origin', `${branch}:${branch}`], env);
      return head;
    },
  };
}

/** One `fast-import` stream: every commit of the history, and the config and spec on top. */
function historyStream(
  sizes: { readonly files: number; readonly commits: number; readonly fileBytes: number },
  paths: readonly string[],
  next: () => number,
): Buffer {
  const chunks: Buffer[] = [];
  let mark = 0;
  const time = { at: 1_790_000_000 };
  const blobOf = (bytes: string): number => {
    mark += 1;
    chunks.push(Buffer.from(`blob\nmark :${String(mark)}\ndata ${String(Buffer.byteLength(bytes))}\n${bytes}`));
    return mark;
  };
  const commitOf = (message: string, operations: readonly string[]): void => {
    time.at += 60;
    const body = Buffer.from(`${message}\n`);
    chunks.push(
      Buffer.from(
        `commit refs/heads/${REFERENCE_TARGET}\nmark :${String(++mark)}\n` +
          `author Owner <owner@example.test> ${String(time.at)} +0000\n` +
          `committer Owner <owner@example.test> ${String(time.at)} +0000\n` +
          `data ${String(body.length)}\n`,
      ),
    );
    chunks.push(body);
    for (const operation of operations) chunks.push(Buffer.from(`${operation}\n`));
    chunks.push(Buffer.from('\n'));
  };

  const breadthCommits = Math.max(1, Math.round(sizes.commits / 20));
  const perCommit = Math.ceil(paths.length / breadthCommits);
  let written = 0;
  for (let start = 0; start < paths.length; start += perCommit) {
    const operations: string[] = [];
    for (const path of paths.slice(start, start + perCommit)) {
      operations.push(`M 100644 :${String(blobOf(bodyOf(next, sizes.fileBytes)))} ${path}`);
    }
    commitOf(`write ${String(written)}`, operations);
    written += 1;
  }
  while (written < sizes.commits) {
    const operations: string[] = [];
    for (let touch = 0; touch < 4; touch += 1) {
      const path = paths[(next() + written * 7) % paths.length] as string;
      operations.push(`M 100644 :${String(blobOf(bodyOf(next, sizes.fileBytes)))} ${path}`);
    }
    commitOf(`rewrite ${String(written)}`, operations);
    written += 1;
  }

  // The config and the spec are part of the target, so a run's merge result holds the bytes the
  // owner approved and the config-change gate has nothing to report.
  commitOf('the config and the spec', [
    `M 100644 :${String(blobOf(referenceConfigText()))} nova.yaml`,
    `M 100644 :${String(blobOf(referenceSpecText()))} ${REFERENCE_SPEC_PATH}`,
  ]);

  chunks.push(Buffer.from('done\n'));
  return Buffer.concat(chunks);
}

/** The size of a bare repository's objects, in megabytes, as a clone moves them. */
function packedMb(bare: string): number {
  const out = execFileSync('du', ['-sk', bare], { encoding: 'utf8' });
  const kilobytes = Number.parseInt(out.trim().split(/\s+/)[0] ?? '0', 10);
  return kilobytes / 1024;
}

/** The bytes of one file in the target, so a test can prove what a run checked out. */
export function fileOf(repo: ReferenceRepo, path: string): string {
  return readFileSync(join(repo.clone, path), 'utf8');
}
