/**
 * One verification run, start to finish.
 *
 * A run is given a repository, the commit to verify, the target tip it would land on, and the
 * checks of the profile that has been approved for it. It refreshes the bare clone, makes a
 * fresh checkout, builds the merge result, runs the checks in the order the profile declares
 * and hands back what each of them came to. It decides nothing: no outcome, no gate, no status,
 * no record — the caller stores the evidence and turns it into a verdict, and the checks of the
 * caller's own gates are not run here.
 *
 * The checkout exists for exactly as long as it is needed. The caller stores the evidence while
 * it is still there, because storing may read the merge result (the config in it, the diff of
 * it), and the checkout is then removed whatever happened — a conflict, a timeout, a check that
 * failed, an error while storing. A run that cannot even reach a merge result still reports its
 * cause, so the caller can record an undecided run rather than a missing one.
 */
import { existsSync, mkdirSync } from 'node:fs';
import type { ConfigCheck } from '../config/model.ts';
import type { StateLayout } from '../service/home.ts';
import type { BlobStore } from '../store/blobs.ts';
import { DEFAULT_LIMITS, runCheck, type CheckLimits } from './check.ts';
import { ensureBareClone, refreshClone } from './clone.ts';
import { removeRun } from './cleanup.ts';
import { checkEnvironment } from './env.ts';
import { cloneLocks, type CloneLocks } from './lock.ts';
import { checkoutAndMerge } from './merge.ts';
import { bareClonePath, checkName, commitId, pathId, runPaths } from './paths.ts';
import type { CheckEvidence, MergeOutcome, RunEvidence, RunResult } from './types.ts';

export type { Artifact, CheckEvidence, CheckResult, MergeOutcome, RunEvidence, RunResult } from './types.ts';
export type { CheckLimits } from './check.ts';
export { DEFAULT_LIMITS } from './check.ts';

/** How long a stopped command gets between SIGTERM and SIGKILL. */
export const DEFAULT_GRACE_MS = 10_000;

/** One registered repository, as a run needs it. */
export interface RunnerRepo {
  readonly id: string;
  /** The owner's working copy; the bare clone's `local` remote and nowhere nova writes. */
  readonly clone_path: string;
  /** The URL of the clone, which the bare clone keeps as `origin`. */
  readonly remote_url: string;
}

/** What to verify. */
export interface RunRequest {
  readonly run_id: string;
  readonly repo: RunnerRepo;
  /** The commit under verification, which the clone must already hold. */
  readonly head: string;
  /** The target's tip when the run started. */
  readonly target_tip: string;
  /** The checks of the profile, in the order the approved config declares them. */
  readonly checks: readonly ConfigCheck[];
  readonly started_at?: string | undefined;
}

/** What a run needs from the service. */
export interface RunDeps {
  /** The state directory layout: the clones, the runs and the blob store live under it. */
  readonly layout: StateLayout;
  readonly blobs: BlobStore;
  readonly env: NodeJS.ProcessEnv;
  /** Called once, while the checkout exists, with everything the run observed. */
  readonly store: (evidence: RunEvidence) => void | Promise<void>;
  readonly signal?: AbortSignal | undefined;
  readonly graceMs?: number | undefined;
  readonly limits?: CheckLimits | undefined;
  /** How long one git call may take; defaults to the git layer's own limit. */
  readonly timeoutMs?: number | undefined;
  readonly locks?: CloneLocks | undefined;
}

/** A failure as one line, whether it was nova's own refusal or a system error. */
function causeOf(error: unknown): string {
  if (error instanceof Error && error.message !== '') return error.message;
  return String(error);
}

/**
 * Verifies one commit against one target tip.
 *
 * Never throws for a repository that is broken: a clone, a fetch or a checkout that fails comes
 * back as `failure` with no merge result, so the caller records an undecided run. It throws only
 * when the caller's own store throws, after the checkout has been removed.
 */
export async function runVerification(request: RunRequest, deps: RunDeps): Promise<RunResult> {
  const startedAt = request.started_at ?? new Date().toISOString();
  const paths = runPaths(deps.layout.runs, request.run_id);
  const repoId = pathId(request.repo.id, 'repo id');
  const clonePath = bareClonePath(deps.layout.clones, repoId);
  const head = commitId(request.head);
  const targetTip = commitId(request.target_tip);
  for (const check of request.checks) checkName(check.name);

  const locks = deps.locks ?? cloneLocks;
  // Read through a call, so a check started after the first look is still seen as cancelled.
  const cancelled = (): boolean => deps.signal?.aborted === true;
  const graceMs = deps.graceMs ?? DEFAULT_GRACE_MS;
  const limits = deps.limits ?? DEFAULT_LIMITS;

  let merge: MergeOutcome | null = null;
  let failure: string | null = null;
  const ran: CheckEvidence[] = [];
  let cleaned = false;
  let evidence: RunEvidence | null = null;

  mkdirSync(paths.out, { recursive: true, mode: 0o700 });

  try {
    try {
      if (cancelled()) {
        failure = 'cancelled before it started';
      } else {
        // The git steps of one clone take turns with every other run of the same repository;
        // the checks then run beside each other in their own worktrees.
        const checked = await locks.withClone(clonePath, async () => {
          const clone = await ensureBareClone({
            clonesDir: deps.layout.clones,
            repoId,
            remoteUrl: request.repo.remote_url,
            localPath: request.repo.clone_path,
            env: deps.env,
            ...(deps.signal === undefined ? {} : { signal: deps.signal }),
            ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
          });

          await refreshClone({
            clone,
            localPath: request.repo.clone_path,
            head,
            targetTip,
            env: deps.env,
            ...(deps.signal === undefined ? {} : { signal: deps.signal }),
            ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
          });

          return checkoutAndMerge({
            clone,
            worktree: paths.worktree,
            head,
            targetTip,
            env: deps.env,
            ...(deps.signal === undefined ? {} : { signal: deps.signal }),
            ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
          });
        });

        merge = checked.outcome;
        failure = checked.failure;

        // A conflict is a verdict with no merge result to run anything in; a failure is not a
        // verdict at all. Either way no check runs.
        if (checked.outcome !== null && checked.outcome.kind !== 'conflict') {
          for (const check of request.checks) {
            if (cancelled()) break;
            const environment = checkEnvironment(deps.env, check.env);
            ran.push(
              await runCheck({
                check,
                worktree: paths.worktree,
                outDir: paths.out,
                reportPath: paths.report(check.name),
                env: environment.env,
                secrets: environment.secrets,
                graceMs,
                limits,
                blobs: deps.blobs,
                ...(deps.signal === undefined ? {} : { signal: deps.signal }),
                now: () => Date.now(),
              }),
            );
          }
        }
      }
    } catch (error) {
      failure = causeOf(error);
    }

    evidence = {
      run_id: request.run_id,
      repo_id: repoId,
      head,
      target_tip: targetTip,
      merge,
      started_at: startedAt,
      ended_at: new Date().toISOString(),
      failure,
      checks: ran,
    };
    // The caller reads what only the checkout holds, so this happens before the cleanup below.
    await deps.store(evidence);
  } finally {
    // Whatever happened above — including the store throwing — the checkout does not outlive it.
    if (existsSync(paths.dir)) {
      cleaned = (
        await locks.withClone(clonePath, () =>
          removeRun({ runDir: paths.dir, worktree: paths.worktree, clone: clonePath, env: deps.env }),
        )
      ).removed;
    } else {
      cleaned = true;
    }
  }

  if (evidence === null) {
    return {
      run_id: request.run_id,
      repo_id: repoId,
      head,
      target_tip: targetTip,
      merge,
      started_at: startedAt,
      ended_at: new Date().toISOString(),
      failure: failure ?? 'the run produced no evidence',
      checks: ran,
      cleaned,
    };
  }
  return { ...evidence, cleaned };
}
