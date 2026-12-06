import type { CheckEvidence, CheckResult, GateEvidence, MergeOutcome, RunResult } from '../../src/runner/types.ts';
import { claimRun, type ClaimedRun } from '../../src/runner/queue.ts';
import type { TaskRow } from '../../src/tasks/store.ts';
import type { TaskSandbox } from '../tasks/helpers.ts';
import { submitWork } from '../submit/helpers.ts';

/**
 * A task whose submission has been taken by a worker.
 *
 * The run is running and the task is VERIFYING, exactly as the pool leaves them; what happens
 * next is the test's to decide.
 */
export interface StartedRun {
  readonly task: TaskRow;
  readonly claimed: ClaimedRun;
  readonly digest: string;
  readonly commit: string;
}

export async function startedRun(box: TaskSandbox, files?: Record<string, string>): Promise<StartedRun> {
  const submitted = await submitWork(box, files === undefined ? {} : { files });
  const claimed = claimRun(box.db, { now: new Date(), env: box.env });
  if (claimed === null) throw new Error('the submitted work was not taken by a worker');
  return { task: submitted.task, claimed, digest: claimed.config_digest, commit: submitted.commit };
}

/** One check's evidence, with the fields a real run fills in. */
export function checkEvidence(
  box: TaskSandbox,
  name: string,
  result: CheckResult,
  options: { readonly notes?: readonly string[]; readonly exitCode?: number | null } = {},
): CheckEvidence {
  const at = new Date().toISOString();
  const log = Buffer.from(`${name} printed something\n`);
  return {
    check: name,
    proves: `${name} proves the change`,
    command: `run-${name}`,
    setup: null,
    result,
    exit_code: options.exitCode === undefined ? (result === 'PASS' ? 0 : 1) : options.exitCode,
    started_at: at,
    ended_at: at,
    notes: options.notes ?? [],
    artifacts: [{ name: 'log', digest: box.env.blobs?.put(log) ?? '', bytes: log.length }],
    tests: null,
  };
}

/** What a run hands back, as the tests want it. */
export function runResult(
  claimed: ClaimedRun,
  options: {
    readonly checks?: readonly CheckEvidence[];
    readonly merge?: MergeOutcome | null;
    readonly failure?: string | null;
    /** The static gates the run decided, when a test judges them too. */
    readonly gates?: readonly GateEvidence[];
  } = {},
): RunResult {
  const at = new Date().toISOString();
  const merge: MergeOutcome | null =
    options.merge === undefined ? { kind: 'head', commit: claimed.run.head, tree: claimed.run.head } : options.merge;
  return {
    run_id: claimed.run.id,
    repo_id: claimed.repo.id,
    clone: '',
    head: claimed.run.head,
    target_tip: claimed.run.target_tip ?? 'a'.repeat(40),
    merge,
    started_at: at,
    ended_at: at,
    failure: options.failure ?? null,
    checks: options.checks ?? [],
    ...(options.gates === undefined ? {} : { gates: options.gates }),
    cleaned: true,
    cleanup_cause: null,
  };
}
