import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { GitHubAccounts } from '../../src/github/accounts.ts';
import { createLimiter, type GitHubLimiter, type LimiterClock } from '../../src/publish/limiter.ts';
import type { PublishDeps } from '../../src/publish/publish.ts';
import { claimRun, type ClaimedRun } from '../../src/runner/queue.ts';
import { finishRun, type FinishResult } from '../../src/runner/evidence.ts';
import { runVerification, type RunResult } from '../../src/runner/run.ts';
import { layoutOf, type StateLayout } from '../../src/service/home.ts';
import { createBlobStore, type BlobStore } from '../../src/store/blobs.ts';
import { claimTask } from '../../src/tasks/leases.ts';
import { submitTask } from '../../src/tasks/submit.ts';
import { loadTask, type TaskRow } from '../../src/tasks/store.ts';
import { fakeGh } from '../fake/gh.ts';
import { startFakeGitHub, type FakeGitHub } from '../fake/github.ts';
import { mergeInRemote, syncRepos } from '../fake/git-bridge.ts';
import type { FakeRepo } from '../fake/state.ts';
import { pathWith } from '../registry/helpers.ts';
import { commitIn } from '../submit/helpers.ts';
import { taskSandbox, type TaskSandbox } from '../tasks/helpers.ts';

/** The fixed instant the seeded records carry; a run and a publish read the clock they are given. */
export const NOW = new Date('2026-12-05T00:00:00.000Z');

const TOKEN = 'ghp_plantedPUBLISH1';

/** A clock a test controls, so the limiter's minute never costs a minute. */
export interface PublishClock extends LimiterClock {
  readonly sleeps: number[];
  advance(ms: number): void;
}

export function publishClock(start = NOW.getTime()): PublishClock {
  let at = start;
  const sleeps: number[] = [];
  return {
    now: () => at,
    sleep: (ms: number) => {
      sleeps.push(ms);
      at += Math.max(0, ms);
      return Promise.resolve();
    },
    sleeps,
    advance: (ms: number) => {
      at += ms;
    },
  };
}

export interface WorkOptions {
  /** A task to use instead of creating one. */
  readonly task?: TaskRow | undefined;
  readonly files?: Record<string, string> | undefined;
  readonly agent?: string | undefined;
  /**
   * Where the work branches from: the source branch as the remote holds it (the default, which
   * is what an agent continuing on a branch does) or the target, which makes a commit that does
   * not descend from what the branch already holds.
   */
  readonly from?: 'branch' | 'target' | undefined;
}

export interface SubmittedWork {
  readonly task: TaskRow;
  readonly commit: string;
  readonly lease: string;
  readonly claimed: ClaimedRun;
}

export interface PublishBox {
  readonly box: TaskSandbox;
  readonly fake: FakeGitHub;
  readonly repo: FakeRepo;
  /** The environment the service under test would have: the fakes first, the API on loopback. */
  readonly env: Record<string, string>;
  readonly layout: StateLayout;
  readonly blobs: BlobStore;
  readonly clock: PublishClock;
  readonly accounts: GitHubAccounts;
  readonly limiter: GitHubLimiter;
  readonly db: DatabaseSync;
  deps(overrides?: Partial<PublishDeps>): PublishDeps;
  /** Reads the bare remote into the fake GitHub, as every request does before it is answered. */
  sync(): void;
  /** Records the trust level of one target, as a target read would have. */
  trust(branch: string, level: 'L0' | 'L1', reason?: string): void;
  /** Claims a task, commits a file on its source branch, submits it and takes the run. */
  work(options?: WorkOptions): Promise<SubmittedWork>;
  /** Runs one claimed run through the same steps the service's worker takes. */
  verify(claimed: ClaimedRun, overrides?: Partial<PublishDeps>): Promise<{ result: RunResult; finished: FinishResult }>;
  /** The git calls a test makes itself, with the fixture's environment. */
  git(args: readonly string[], options?: { readonly cwd?: string }): string;
  close(): Promise<void>;
}

/**
 * One repo with a real bare remote, a clone, an approved config and spec, a fake GitHub whose
 * branches follow that remote, and a database the publish steps write to.
 *
 * Nothing here is in a temporary state a test has to assemble itself: the same rows `nova repo
 * add`, `nova config approve` and `nova spec approve` write, and the same bare clone a submission
 * fetches into.
 */
export async function publishBox(): Promise<PublishBox> {
  let refresh = (): void => undefined;
  // The bridge has to exist before the fake starts and the remote before it can read anything,
  // so it reads a holder that is filled in as soon as both are there.
  const fakeRoot = mkdtempSync(join(tmpdir(), `nova-publish-${String(process.pid)}-`));
  const fake = await startFakeGitHub({
    bridge: () => {
      refresh();
    },
    // A merge writes the commit it made into the bare remote, so the tree that landed is one
    // anything can read rather than a sha only the fake knows.
    merge: (input) => mergeInRemote({ remotes: box.remotes, env }, input),
  });
  const repo = fake.state.repo({ owner: 'acme', name: 'app', default_branch: 'main' });
  fake.state.account('octocat', { token: TOKEN });
  fake.state.grant(repo, 'octocat', { admin: true, push: true });
  const gh = fakeGh(fakeRoot, { octocat: TOKEN });

  const box = taskSandbox();

  const env: Record<string, string> = {
    ...box.git.env,
    NOVA_TEST: '1',
    NOVA_GITHUB_API: fake.url,
    PATH: pathWith(gh.bin, box.git.env['PATH'] ?? ''),
  };
  refresh = () => {
    syncRepos(fake, { remotes: box.remotes, env });
  };

  const layout = layoutOf(join(box.root, 'nova'));
  mkdirSync(layout.clones, { recursive: true });
  // The approved config and spec were filed in the sandbox's own blob store; the publish steps
  // read them from there, which is the same store the service owns.
  const blobs = createBlobStore(box.blobsRoot);
  const clock = publishClock();
  const accounts = new GitHubAccounts({ env });
  const limiter = createLimiter(clock);

  box.approveConfig({
    checks: { unit: { run: 'test -f src/ok.txt', timeout_seconds: 60, proves: 'the work adds its file', report: 'none' } },
    profiles: {
      standard: { checks: ['unit'], owner_review: false, allowed_paths: ['**'] },
      narrow: { checks: [], owner_review: false, allowed_paths: ['src/**'] },
      open: { checks: [], owner_review: false, allowed_paths: ['**'] },
    },
  });

  const git = (args: readonly string[], options: { readonly cwd?: string } = {}): string =>
    execFileSync('git', ['-C', options.cwd ?? box.clone, ...args], { encoding: 'utf8', env: box.git.env, stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  const self: PublishBox = {
    box,
    fake,
    repo,
    env,
    layout,
    blobs,
    clock,
    accounts,
    limiter,
    db: box.db,
    deps: (overrides = {}) => ({
      db: box.db,
      layout,
      env,
      accounts,
      limiter,
      clock,
      blobs,
      now: () => new Date(clock.now()),
      ...overrides,
    }),
    sync: () => {
      refresh();
    },
    trust: (branch, level, reason = 'classic protection requires nova/verify, is strict and cannot be bypassed') => {
      box.db
        .prepare(
          `INSERT INTO targets (repo_id, branch, paused, trust, reason, checked_at, created_at)
           VALUES (?, ?, 0, ?, ?, ?, ?)
           ON CONFLICT (repo_id, branch) DO UPDATE SET trust = excluded.trust, reason = excluded.reason, checked_at = excluded.checked_at`,
        )
        .run(box.repoId, branch, level, reason, NOW.toISOString(), NOW.toISOString());
    },
    work: async (options = {}) => {
      const task = options.task ?? (await box.create());
      // The owner's copy reads the remote first, so a second attempt on the same branch starts
      // from what the first one pushed rather than from a stale remote-tracking ref.
      try {
        git(['fetch', '--quiet', 'origin'], { cwd: box.clone });
      } catch {
        // A copy with no reachable remote branches from the target below.
      }
      let base: string[] | null = null;
      if (options.from !== 'target') {
        for (const ref of [`refs/remotes/origin/${task.source}`, `refs/heads/${task.source}`]) {
          try {
            git(['rev-parse', '--verify', '--quiet', ref], { cwd: box.clone });
            base = [ref.startsWith('refs/remotes/') ? ref.replace('refs/remotes/', '') : task.source];
            break;
          } catch {
            // Not this one.
          }
        }
      }
      git(['checkout', '--quiet', '-B', task.source, ...(base ?? [task.target])]);
      const claimed = claimTask(box.db, {
        key: task.key,
        agent: options.agent ?? 'claude',
        fallback_agent: 'nova',
        route: 'mcp',
        env: box.env,
      });
      // The file differs per task, so a second attempt on the same branch is a real commit.
      const files = options.files ?? { 'src/ok.txt': `ok for ${task.key}\n` };
      const commit = commitIn(box, files, `work for ${task.key}`);
      await submitTask(box.db, {
        key: task.key,
        lease_id: claimed.lease_id,
        commit,
        summary: 'the work',
        route: 'mcp',
        env: box.env,
        layout,
        git: { env: box.git.env, timeoutMs: 30_000 },
      });
      const run = claimRun(box.db, { env: box.env, now: new Date(clock.now()) });
      assert.ok(run !== null, `a run is claimed for ${task.key}`);
      return { task: loadTask(box.db, task.key), commit, lease: claimed.lease_id, claimed: run };
    },
    verify: async (claimed, overrides = {}) => {
      const deps = self.deps(overrides);
      const result = await runVerification(
        {
          run_id: claimed.run.id,
          repo: claimed.repo,
          head: claimed.run.head,
          target: claimed.pr.target,
          checks: claimed.checks,
          gates: claimed.gates,
        },
        { layout, blobs, env: deps.env, store: () => undefined, timeoutMs: 30_000 },
      );
      const finished = finishRun(box.db, {
        run_id: claimed.run.id,
        result,
        config_digest: claimed.config_digest,
        spec_digests: claimed.spec_digests,
        blobs,
        owner_review: claimed.profile.owner_review,
        now: new Date(clock.now()),
        aborted: false,
      });
      return { result, finished };
    },
    git,
    close: async () => {
      await fake.close();
      box.close();
    },
  };
  return self;
}
