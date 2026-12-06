/**
 * One verification run, start to finish.
 *
 * A run is given a repository, the commit to verify, the target tip it would land on, and the
 * checks of the profile that has been approved for it. It refreshes the bare clone, makes a
 * fresh checkout, builds the merge result, runs the checks in the order the profile declares
 * and hands back what each of them came to. Its static gates are the caller's own: it decides
 * `allowed-paths`, `config-change` and `test-integrity` on the merge result when it is given
 * them, and it never decides an outcome, a status or a record — the caller stores the evidence
 * and turns it into a verdict, and the checks of the caller's own gates are not run here.
 *
 * The checkout is gone when the run returns, and it is never the place to read the result from:
 * a check may have changed the worktree and its HEAD while it ran. What was judged is the merge
 * commit — `merge.commit`, with `merge.tree` — and it is read back from `clone` by its sha, for
 * example `git -C <clone> show <merge.commit>:nova.yaml` for the config the run ran under. That
 * is why `store` is called before the cleanup: it receives the clone, the commits and the check
 * results, everything needed to read the merge result afterwards, not the checkout.
 *
 * The checkout is removed whatever happened — a conflict, a timeout, a check that failed, an
 * error while storing — and when it cannot be removed the caller is told why, so a folder a
 * process the run could not stop keeps busy is reported rather than dropped quietly. A run that
 * cannot even reach a merge result still reports its cause, so the caller can record an
 * undecided run rather than a missing one.
 */
import { existsSync, mkdirSync } from 'node:fs';
import type { ConfigCheck } from '../config/model.ts';
import { internalError } from '../core/errors.ts';
import type { StateLayout } from '../service/home.ts';
import type { BlobStore } from '../store/blobs.ts';
import { DEFAULT_LIMITS, runCheck, type CheckLimits } from './check.ts';
import { ensureBareClone, branchTip, refreshClone, restoreClone, type CloneRestoreOptions } from './clone.ts';
import { removeRun } from './cleanup.ts';
import { checkEnvironment } from './env.ts';
import { runStaticGates, type GateInputs } from './gates.ts';
import { runTestIntegrityGate } from './integrity.ts';
import { cloneLocks, type CloneLocks } from './lock.ts';
import { checkoutAndMerge, type CheckoutResult } from './merge.ts';
import { bareClonePath, checkName, commitId, pathId, runPaths } from './paths.ts';
import type { CheckEvidence, GateEvidence, MergeOutcome, RunEvidence, RunResult } from './types.ts';

export type { Artifact, CheckEvidence, CheckResult, GateEvidence, MergeOutcome, RunEvidence, RunResult } from './types.ts';
export type { GateInputs } from './gates.ts';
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
  /** The target's tip when the run started; absent when the run fetches it itself. */
  readonly target_tip?: string | undefined;
  /**
   * The branch the run merges into. Used when `target_tip` is absent: the clone fetches
   * `origin`, and the tip of that branch after the fetch is what the run merges and records.
   */
  readonly target?: string | undefined;
  /** The checks of the profile, in the order the approved config declares them. */
  readonly checks: readonly ConfigCheck[];
  /**
   * The static gates to decide, after the merge and before any check. A run that is given none
   * records none, which is what a caller that judges nothing but the checks asks for.
   */
  readonly gates?: GateInputs | undefined;
  readonly started_at?: string | undefined;
}

/** What a run needs from the service. */
export interface RunDeps {
  /** The state directory layout: the clones, the runs and the blob store live under it. */
  readonly layout: StateLayout;
  readonly blobs: BlobStore;
  readonly env: NodeJS.ProcessEnv;
  /**
   * Called once with everything the run observed, before the checkout is removed. Read the
   * merge result from `evidence.clone` by `evidence.merge`'s sha, never from the checkout.
   */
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
  const requestedTip = request.target_tip === undefined ? null : commitId(request.target_tip);
  const targetBranch = request.target === undefined ? null : request.target.trim();
  if (requestedTip === null && (targetBranch === null || targetBranch === '')) {
    throw internalError(
      'a run names neither the target tip it verifies against nor the branch to read it from',
      'The run record is damaged: it holds neither a target tip nor a target branch.',
    );
  }
  // The tip the run judged: the one it was queued for, or the branch's tip after its own fetch.
  let targetTip: string | null = requestedTip;
  for (const check of request.checks) checkName(check.name);

  const locks = deps.locks ?? cloneLocks;
  // Read through a call, so a check started after the first look is still seen as cancelled.
  const cancelled = (): boolean => deps.signal?.aborted === true;
  const graceMs = deps.graceMs ?? DEFAULT_GRACE_MS;
  const limits = deps.limits ?? DEFAULT_LIMITS;

  let merge: MergeOutcome | null = null;
  let failure: string | null = null;
  let gates: readonly GateEvidence[] = [];
  const ran: CheckEvidence[] = [];
  let cleaned = false;
  let cleanupCause: string | null = null;
  let evidence: RunEvidence | null = null;

  const identity = (): CloneRestoreOptions => ({
    clone: clonePath,
    remoteUrl: request.repo.remote_url,
    localPath: request.repo.clone_path,
    env: deps.env,
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
  });

  mkdirSync(paths.out, { recursive: true, mode: 0o700 });

  try {
    try {
      if (cancelled()) {
        failure = 'cancelled before it started';
      } else {
        // The clone is taken in three phases, one lane after another and never one inside the
        // other. The clone lane is what a submission needs, so the fetch of `origin` — the one
        // call here that takes as long as a host does — runs in the remote lane instead, and a
        // run waiting on a slow remote no longer makes another task's submission wait
        // (NFR-06.3). The clone is put back before the fetch, because a check of an earlier run
        // can write its config and the fetch must not read what it wrote; and the checkout,
        // with the object proof and the reset before it, takes the clone lane again.
        const healed: string | null = await locks.withClone(clonePath, async () => {
          // The stop may have arrived while this run waited for the clone: nothing is touched.
          if (cancelled()) return 'cancelled while waiting for the clone';

          await ensureBareClone({
            clonesDir: deps.layout.clones,
            repoId,
            remoteUrl: request.repo.remote_url,
            localPath: request.repo.clone_path,
            env: deps.env,
            ...(deps.signal === undefined ? {} : { signal: deps.signal }),
            ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
          });

          await restoreClone(identity());
          return null;
        });

        const fetched: string | null =
          healed !== null
            ? healed
            : await locks.withRemote(clonePath, async () => {
                if (cancelled()) return 'cancelled while waiting for the remote';

                await refreshClone({
                  clone: clonePath,
                  localPath: request.repo.clone_path,
                  head,
                  ...(requestedTip === null ? {} : { targetTip: requestedTip }),
                  env: deps.env,
                  ...(deps.signal === undefined ? {} : { signal: deps.signal }),
                  ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
                });

                // The fetch above is what makes a branch's tip readable, so a run queued before
                // the target existed, or before it moved, still verifies against the tip it sees
                // now.
                if (targetTip === null) {
                  if (targetBranch === null) return 'the run names no target branch to read a tip from';
                  targetTip = await branchTip({
                    clone: clonePath,
                    branch: targetBranch,
                    env: deps.env,
                    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
                    ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
                  });
                }

                return null;
              });

        // Read once, so the closure below sees the tip the fetch settled on.
        const tip = targetTip;
        const checked: CheckoutResult & { gates?: readonly GateEvidence[] } =
          fetched !== null
            ? { outcome: null, failure: fetched }
            : tip === null
              ? { outcome: null, failure: 'the run names no target tip to verify against' }
              : await locks.withClone(clonePath, async (): Promise<CheckoutResult & { gates?: readonly GateEvidence[] }> => {
                  if (cancelled()) {
                    return { outcome: null, failure: 'cancelled while waiting for the checkout' } as const;
                  }
                  await restoreClone(identity());
                  const merged = await checkoutAndMerge({
                    clone: clonePath,
                    worktree: paths.worktree,
                    head,
                    targetTip: tip,
                    localPath: request.repo.clone_path,
                    env: deps.env,
                    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
                    ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
                  });
                  // Nothing is judged without a merge result, and the static gates judge the merge
                  // result itself, by its sha, before any check can touch the worktree.
                  if (merged.outcome === null || merged.outcome.kind === 'conflict' || merged.outcome.kind === 'unrelated') {
                    return merged;
                  }
                  if (request.gates === undefined) return merged;
                  const decided = await runStaticGates({
                    clone: clonePath,
                    head,
                    target_tip: tip,
                    merge: merged.outcome.commit,
                    inputs: request.gates,
                    blobs: deps.blobs,
                    env: deps.env,
                    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
                    ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
                  });
                  // The third gate reads its own diff, one file at a time, so it judges the change's
                  // own work rather than the merge result's paths.
                  const integrity = await runTestIntegrityGate({
                    clone: clonePath,
                    head,
                    target_tip: tip,
                    patterns: request.gates.test_patterns ?? {},
                    env: deps.env,
                    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
                    ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
                  });
                  return { ...merged, gates: [...decided, integrity] };
                });

        merge = checked.outcome;
        failure = checked.failure;
        gates = checked.gates ?? [];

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
                groupsDir: paths.groups,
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
      clone: clonePath,
      head,
      target_tip: targetTip ?? '',
      merge,
      started_at: startedAt,
      ended_at: new Date().toISOString(),
      failure,
      gates,
      checks: ran,
    };
    // The caller stores the evidence before the cleanup, so a failure to clean still leaves the
    // run recorded; what it reads of the merge result comes from the clone, by sha.
    await deps.store(evidence);
  } finally {
    // Whatever happened above — including the store throwing — the checkout does not outlive it.
    if (existsSync(paths.dir)) {
      const leftover = await locks.withClone(clonePath, async () => {
        if (existsSync(clonePath)) {
          // A clone that cannot be put back is still a clone the run's folder must leave.
          try {
            await restoreClone(identity());
          } catch {
            // Removal goes ahead; the config is not read to empty a folder.
          }
        }
        return removeRun({ runDir: paths.dir, worktree: paths.worktree, clone: clonePath, env: deps.env });
      });
      cleaned = leftover.removed;
      cleanupCause = leftover.cause;
    } else {
      cleaned = true;
    }
  }

  if (evidence === null) {
    return {
      run_id: request.run_id,
      repo_id: repoId,
      clone: clonePath,
      head,
      target_tip: targetTip ?? '',
      merge,
      started_at: startedAt,
      ended_at: new Date().toISOString(),
      failure: failure ?? 'the run produced no evidence',
      gates,
      checks: ran,
      cleaned,
      cleanup_cause: cleanupCause,
    };
  }
  return { ...evidence, cleaned, cleanup_cause: cleanupCause };
}
