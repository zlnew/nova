import { execFileSync } from 'node:child_process';
import { appendEvent } from '../../src/core/events.ts';
import { withTx } from '../../src/store/db.ts';
import { join } from 'node:path';
import { commitDecision, prepareDecision } from '../../src/decisions/challenge.ts';
import { finishRun } from '../../src/runner/evidence.ts';
import { claimRun } from '../../src/runner/queue.ts';
import type { CheckEvidence, RunResult } from '../../src/runner/types.ts';
import { layoutOf } from '../../src/service/home.ts';
import { SPEC_APPROVE_KIND } from '../../src/specs/names.ts';
import { COMPLETED, transition } from '../../src/tasks/states.ts';
import type { TaskRow } from '../../src/tasks/store.ts';
import type { ReportDeps } from '../../src/reports/task.ts';
import { taskSandbox, type TaskSandbox } from '../tasks/helpers.ts';
import { checkEvidence, runResult } from '../evidence/helpers.ts';
import { commitIn, submitWork } from '../submit/helpers.ts';

export const SPEC_PATH = 'docs/specs/requirements.md';

/**
 * A spec with two domains and three pointers: a criterion any check may prove, one that only the
 * named check may prove, and one a person proves by hand in the exit test.
 */
export const REPORT_SPEC = `---
id: app-v1
phase: 1
---

### FR-101 Read requirements from files · business-rule
Source: an owner note
- FR-101.1 WHEN Nova reads a spec folder, it SHALL list every requirement. Verify: auto
- FR-101.2 WHEN a check writes a report, Nova SHALL read it per test. Verify: check:unit
- FR-101.3 The exit test SHALL prove the rules by hand. Verify: exit E1

### FR-102 Evidence · technical
Source: an owner note
- FR-102.1 Evidence SHALL hold per-test results. Verify: auto
`;

/** Approves a spec file the way the owner approves one, through its own challenge. */
export function approveSpecText(box: TaskSandbox, text: string = REPORT_SPEC): void {
  box.write(SPEC_PATH, text);
  const prepared = prepareDecision(
    box.kinds,
    box.db,
    { kind: SPEC_APPROVE_KIND, subject: box.repoId, input: { path: SPEC_PATH }, now: box.now },
    box.env,
  );
  commitDecision(
    box.kinds,
    box.db,
    { challenge_id: prepared.challenge_id, route: 'terminal', typed: prepared.digest, now: box.now },
    box.env,
  );
}

/** The checks the report names, each with the one line the profile promises about it. */
export function approveChecks(box: TaskSandbox): void {
  box.approveConfig({
    checks: {
      unit: { run: 'true', timeout_seconds: 30, proves: 'the unit tests pass on the merge result', report: 'junit' },
    },
    profiles: {
      standard: { checks: ['unit'], allowed_paths: ['**'], owner_review: false },
      narrow: { checks: [], owner_review: false, allowed_paths: ['src/**'] },
      open: { checks: [], owner_review: false, allowed_paths: ['**'] },
    },
  });
}

/** What a report is built from, over one sandbox. */
export function reportDeps(box: TaskSandbox): ReportDeps {
  return {
    db: box.db,
    layout: layoutOf(join(box.root, 'nova')),
    blobs: box.env.blobs,
    env: box.git.env,
  };
}

/** One test the run's report named, as the check it came from stored it. */
export interface NamedTest {
  readonly name: string;
  readonly outcome: 'passed' | 'failed' | 'skipped';
  /** The criteria the stored record links to this test. */
  readonly acs?: readonly string[];
}

/** One check's evidence, carrying the per-test results its report named. */
export function checkWithTests(
  box: TaskSandbox,
  name: string,
  tests: readonly NamedTest[],
  options: { readonly result?: CheckEvidence['result'] } = {},
): CheckEvidence {
  return {
    ...checkEvidence(box, name, options.result ?? 'PASS'),
    tests: { format: 'junit', tests: [...tests], failed_packages: [], problem: null },
  };
}

/** A task whose run verified and whose landing was recognised, with its report unwritten. */
export interface LandedTask {
  readonly task: TaskRow;
  readonly prId: string;
  readonly head: string;
  readonly base: string;
  readonly runId: string;
}

/** The commit a branch holds in the owner's clone. */
export function tipOf(box: TaskSandbox, branch = 'main'): string {
  return execFileSync('git', ['-C', box.clone, 'rev-parse', branch], { env: box.git.env, encoding: 'utf8' }).trim();
}

/**
 * Commits files on the owner's copy before a task is created, so the change a task submits is
 * measured from a base that already holds them.
 */
export function baseline(box: TaskSandbox, files: Record<string, string>): string {
  return commitIn(box, files);
}

/**
 * Submits the work, judges it, and lands it: a verified run, a merged pull request, a landing row
 * and a task that completed. The report is what the test then builds or writes.
 */
export async function landedVerified(
  box: TaskSandbox,
  options: {
    readonly base?: string;
    readonly files?: Record<string, string>;
    readonly tests?: readonly NamedTest[];
    readonly result?: CheckEvidence['result'];
    readonly summary?: string;
    readonly number?: number;
    readonly reqIds?: readonly string[];
    /** The instant the landing and the completion are recorded at. */
    readonly now?: Date;
  } = {},
): Promise<LandedTask> {
  const base = options.base ?? tipOf(box);
  const at = options.now ?? new Date(box.now.getTime());
  const submitted = await submitWork(box, {
    files: options.files ?? { 'src/work.ts': 'export const work = 1;\n' },
    ...(options.summary === undefined ? {} : { summary: options.summary }),
  });
  const claimed = claimRun(box.db, { now: new Date(), env: box.env });
  if (claimed === null) throw new Error('the submitted work was not taken by a worker');

  const checks = [checkWithTests(box, 'unit', options.tests ?? [], { result: options.result ?? 'PASS' })];
  const blobs = box.env.blobs;
  if (blobs === undefined) throw new Error('the sandbox has no blob store');
  const result: RunResult = { ...runResult(claimed, { checks }), target_tip: base };
  const finished = finishRun(box.db, {
    run_id: claimed.run.id,
    result,
    config_digest: claimed.config_digest,
    spec_digests: claimed.spec_digests,
    owner_review: false,
    now: at,
    aborted: false,
    blobs,
  });
  if (finished.kind !== 'done') throw new Error(`the run did not settle: ${JSON.stringify(finished)}`);
  const verified = box.db.prepare('SELECT state FROM tasks WHERE id = ?').get((claimed.task ?? submitted.task).id) as
    | Record<string, unknown>
    | undefined;
  if (verified?.['state'] !== 'VERIFIED') throw new Error(`the run did not verify the task: ${String(verified?.['state'])}`);

  const prId = claimed.pr.id;
  const number = options.number ?? 42;
  box.db
    .prepare("UPDATE managed_prs SET number = ?, state = 'merged', content_head = ? WHERE id = ?")
    .run(number, claimed.pr.head_sha, prId);
  box.db
    .prepare(
      `INSERT INTO landings (pr_id, merge_commit_sha, landed_tree, verified_tree, verdict, created_at)
       VALUES (?, ?, ?, ?, 'verified', ?)`,
    )
    .run(prId, 'c'.repeat(40), claimed.pr.head_sha ?? '', claimed.pr.head_sha ?? '', at.toISOString());
  transition(box.db, {
    key: claimed.task?.key ?? submitted.task.key,
    to: COMPLETED,
    by: 'service',
    actor: 'service',
    route: 'service',
    now: at,
  });

  return {
    task: claimed.task ?? submitted.task,
    prId,
    head: claimed.pr.head_sha ?? '',
    base,
    runId: claimed.run.id,
  };
}

/** One sandbox with the checks and the spec a report is built from. */
export function reportBox(): TaskSandbox {
  const box = taskSandbox();
  approveChecks(box);
  approveSpecText(box);
  // The spec and the config were written into the clone; committing them makes the base of the
  // change the work a test submits, not the paperwork the sandbox approved.
  commitIn(box, {});
  return box;
}

/** One run of a recorded landing, as the rows it leaves hold it. */
export interface RecordedRun {
  readonly head: string;
  /** The tree of the merge result this run built. */
  readonly merge_tree: string;
  /** `verified`, `review` (an owner accepted it), `changes_requested`, and so on. */
  readonly outcome: string;
  readonly tests?: readonly NamedTest[];
  readonly checkResult?: 'PASS' | 'FAIL' | 'NOT_RUN' | 'INCONCLUSIVE';
  readonly at?: Date;
}

/** A landing written straight into the rows, for the shapes a real run cannot make quickly. */
export interface RecordedLanding {
  readonly task: TaskRow;
  /** The branch the landing moved, as the landing event records it. */
  readonly target: string;
  /** The branch the pull request names now, when it was retargeted after it landed. */
  readonly pull_target?: string;
  readonly number: number;
  readonly runs: readonly RecordedRun[];
  /** The merge tree of the run the landing was judged by, or null when nothing passed. */
  readonly verified_tree: string | null;
  readonly at?: Date;
}

/** The per-test JSON one check's evidence stores: the list itself, and nothing around it. */
function storedTests(tests: readonly NamedTest[]): string {
  return JSON.stringify(tests.map((test) => ({ name: test.name, state: test.outcome, acs: test.acs ?? [] })));
}

/**
 * Writes one landing as the service would have: a pull request, its runs and their evidence, the
 * landing row, and the event that records the branch the landing moved.
 */
export function recordLanding(box: TaskSandbox, input: RecordedLanding): { readonly prId: string } {
  const blobs = box.env.blobs;
  if (blobs === undefined) throw new Error('the sandbox has no blob store');
  const at = input.at ?? new Date(box.now.getTime());
  const prId = `PR${String(input.number).padStart(24, '0')}`.slice(0, 26);
  const last = input.runs.at(-1);
  box.db
    .prepare(
      `INSERT INTO managed_prs (id, repo_id, number, source, target, task_id, rule_index, merger, profile, method,
                                state, head_sha, content_head, review_head, adopted, decision_id, pr_etag, status_etag, created_at)
       VALUES (?, ?, ?, 'feature/one', ?, ?, 2, 'owner', 'standard', '', 'merged', ?, ?, NULL, 0, NULL, NULL, NULL, ?)`,
    )
    .run(
      prId,
      box.repoId,
      input.number,
      input.pull_target ?? input.target,
      input.task.id,
      last?.head ?? '',
      last?.head ?? '',
      at.toISOString(),
    );
  box.db.prepare('UPDATE tasks SET pr_id = ? WHERE id = ?').run(prId, input.task.id);

  const insertRun = box.db.prepare(
    `INSERT INTO runs (id, pr_id, head, published, target_tip, merge_result, merge_tree, spec_digests_json,
                       config_digest, state, outcome, created_at)
     VALUES (?, ?, ?, NULL, ?, ?, ?, '{}', 'cfg', 'done', ?, ?)`,
  );
  const insertEvidence = box.db.prepare(
    `INSERT INTO evidence (id, run_id, gate, check_name, command, exit_code, result, findings_json, tests_blob,
                           artifacts_json, started_at, ended_at, created_at)
     VALUES (?, ?, 'checks', 'unit', 'run-unit', 0, ?, '[]', ?, '[]', ?, ?, ?)`,
  );
  for (const [index, run] of input.runs.entries()) {
    const runId = `RUN${String(input.number)}${String(index)}`.padEnd(26, '0').slice(0, 26);
    const when = (run.at ?? at).toISOString();
    insertRun.run(runId, prId, run.head, run.head, run.merge_tree, run.merge_tree, run.outcome, when);
    insertEvidence.run(
      `EV${runId}`.slice(0, 26),
      runId,
      run.checkResult ?? 'PASS',
      run.tests === undefined ? null : blobs.put(Buffer.from(storedTests(run.tests), 'utf8')),
      when,
      when,
      when,
    );
  }

  box.db
    .prepare(
      `INSERT INTO landings (pr_id, merge_commit_sha, landed_tree, verified_tree, verdict, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      prId,
      `c${String(input.number)}`.padEnd(40, '0'),
      input.verified_tree ?? 'd'.repeat(40),
      input.verified_tree,
      input.verified_tree === null ? 'unverified' : 'verified',
      at.toISOString(),
    );

  withTx(box.db, (tx) => {
    appendEvent(tx, {
      actor: 'service',
      route: 'service',
      type: 'landing.recognised',
      subject: `acme/app#${String(input.number)}`,
      data: {
        repo: box.repoId,
        target: input.target,
        merge_commit_sha: `c${String(input.number)}`.padEnd(40, '0'),
        landed_tree: input.verified_tree ?? 'd'.repeat(40),
        verified_tree: input.verified_tree,
        verdict: input.verified_tree === null ? 'unverified' : 'verified',
        direct_push: false,
      },
      now: at,
    });
  });
  return { prId };
}
