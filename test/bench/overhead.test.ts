/**
 * Verification overhead on the reference repository: from the moment a queued run is taken to
 * the moment its first check is running, and how long a submission itself takes to answer.
 *
 * A run is taken out of the queue by the service's own worker, so the start of that run is read
 * from the store the service writes: the transition to VERIFYING carries the instant the run was
 * taken, and the check's evidence carries the instant the first check started. Between the two
 * sit the work a submit does not wait for — the fetch, the worktree, the merge, and the three
 * static gates — which is exactly what the budget is about.
 *
 * The repository is the reference one: 2,000 files in 40 directories, 500 commits, ~30 MB of
 * history, and a check that takes 10 s. Nothing is shortened: a shortened check would shorten the
 * run, and the number this file reports is about everything before that check.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import { configApproveKind } from '../../src/config/kind.ts';
import { CONFIG_APPROVE_KIND } from '../../src/config/names.ts';
import { commitDecision, prepareDecision } from '../../src/decisions/challenge.ts';
import { createDecisionKinds, type DecisionEnv } from '../../src/decisions/kinds.ts';
import { specApproveKind } from '../../src/specs/kind.ts';
import { SPEC_APPROVE_KIND } from '../../src/specs/names.ts';
import { createBlobStore } from '../../src/store/blobs.ts';
import { openDatabase } from '../../src/store/db.ts';
import { createTask } from '../../src/tasks/create.ts';
import { appFake } from '../access/helpers.ts';
import type { FakeGitHub } from '../fake/github.ts';
import {
  buildReferenceRepo,
  REFERENCE_ACS,
  REFERENCE_CHECK_SECONDS,
  REFERENCE_SPEC_PATH,
  type ReferenceRepo,
} from '../fixtures/reference-repo.ts';
import {
  acquireBenchLock,
  assertSourcesEntry,
  benchEnabled,
  line,
  machine,
  machineLine,
  runCliTimed,
  sleep,
  spreadOf,
  startBenchService,
  stateHome,
  waitForIdleMachine,
  type BenchGate,
  type BenchService,
} from './support.ts';

/** The entry point an install runs. */
const CLI_ENTRY = new URL('../../bin/nova.js', import.meta.url).pathname;

/** What the machine was doing when the measurement began, as the bench found it. */
let machineState = '';

/** Milliseconds a submission of the reference repo may take at p95 (NFR-06.3). */
const SUBMIT_BUDGET_MS = 10_000;
/** Milliseconds from taking a run to its first check starting, at p95 (NFR-07.1). */
const OVERHEAD_BUDGET_MS = 20_000;
/** Samples behind each p95: the 19th of 20 is a sample that was really observed. */
const SAMPLES = 20;

const LOGIN = 'octocat';
const WORKSPACE_ID = 'WS0000000000000000000000';
const PROJECT_ID = 'PJ0000000000000000000000';
const REPO_ID = 'RP0000000000000000000000';
const NOW = new Date('2026-12-05T00:00:00.000Z');

/** One task to verify, and the commit its run has to judge. */
interface TaskSample {
  readonly key: string;
  readonly head: string;
}

interface Sample extends TaskSample {
  /** How long the submission took to answer. */
  readonly submitMs: number;
  /** From the run being taken to its first check starting. */
  readonly dequeueToCheckMs: number;
}

interface Fixture {
  readonly root: string;
  readonly home: string;
  readonly fake: FakeGitHub;
  readonly reference: ReferenceRepo;
  readonly env: Record<string, string>;
  /** The tasks to verify, in the order they are submitted. */
  readonly tasks: readonly TaskSample[];
  readonly service: BenchService;
  /** A connection of the test's own, for reading what the service writes. */
  readonly db: DatabaseSync;
  dispose(): Promise<void>;
}

/** One workspace, project and repo, as `nova repo add` writes them. */
function registerRows(db: DatabaseSync, root: string, reference: ReferenceRepo): void {
  const at = NOW.toISOString();
  db.prepare('INSERT INTO workspaces (id, name, path, created_at) VALUES (?, ?, ?, ?)').run(
    WORKSPACE_ID,
    'personal',
    join(root, 'personal'),
    at,
  );
  db.prepare(
    'INSERT INTO projects (id, workspace_id, slug, prefix, title, next_seq, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(PROJECT_ID, WORKSPACE_ID, 'app', 'APP', 'the reference project', 1, at);
  db.prepare(
    `INSERT INTO repos (id, project_id, local_path, gh_owner, gh_name, remote_url, account, git_identity,
                        rights_json, access, access_cause, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    REPO_ID,
    PROJECT_ID,
    reference.clone,
    'acme',
    reference.name,
    reference.remoteUrl,
    LOGIN,
    `${LOGIN} <${LOGIN}@example.test>`,
    JSON.stringify({ admin: true, push: true }),
    'ok',
    null,
    'inactive',
    at,
  );
}

/** The reference repository, its approvals, its tasks, and a real service over all of it. */
async function build(): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), 'nova-bench-overhead-'));
  const home = stateHome(root);
  const app = await appFake(root, LOGIN);
  let service: BenchService | undefined;
  let db: DatabaseSync | undefined;

  try {
    const reference = buildReferenceRepo(root, { env: app.env });

    db = openDatabase(join(home, 'nova.db'));
    registerRows(db, root, reference);

    const decisionEnv: DecisionEnv = { blobs: createBlobStore(join(home, 'blobs')) };
    const kinds = createDecisionKinds([configApproveKind, specApproveKind]);
    for (const [kind, input] of [
      [CONFIG_APPROVE_KIND, undefined],
      [SPEC_APPROVE_KIND, { path: REFERENCE_SPEC_PATH }],
    ] as const) {
      const prepared = prepareDecision(
        kinds,
        db,
        input === undefined
          ? { kind, subject: REPO_ID, now: NOW }
          : { kind, subject: REPO_ID, input, now: NOW },
        decisionEnv,
      );
      commitDecision(
        kinds,
        db,
        { challenge_id: prepared.challenge_id, route: 'terminal', typed: prepared.digest, now: NOW },
        decisionEnv,
      );
    }

    // One task per sample, each on a branch of its own: a task that has been verified cannot be
    // claimed again, and a second live task may not share a branch.
    const tasks: TaskSample[] = [];
    for (let index = 1; index <= SAMPLES; index += 1) {
      const branch = `feature/sample-${String(index)}`;
      const head = reference.addHead(branch, `src/work-${String(index)}.txt`, `the work of sample ${String(index)}\n`);
      const task = await createTask(db, {
        repo: REPO_ID,
        cwd: reference.clone,
        objective: `verify sample ${String(index)} of the reference repository`,
        req_ids: ['FR-101'],
        source: branch,
        target: reference.target,
        actor: 'owner',
        route: 'terminal',
        now: NOW,
        env: decisionEnv,
        git: { env: app.env, timeoutMs: 120_000 },
      });
      tasks.push({ key: task.key, head });
    }
    db.close();
    db = undefined;

    // One worker and no poll cycle in the middle of a sample: the queue is worked one run at a
    // time, and the only thing that starts a run is the submission before it.
    const env = { ...app.env, NOVA_POLL_MS: '600000' };
    service = await startBenchService(home, CLI_ENTRY, { env, args: ['--parallel', '1'], timeoutMs: 120_000 });
    const reading = openDatabase(join(home, 'nova.db'));

    return {
      root,
      home,
      fake: app.fake,
      reference,
      env,
      tasks,
      service,
      db: reading,
      dispose: async () => {
        reading.close();
        await service?.stop();
        await app.fake.close();
        rmSync(root, { recursive: true, force: true });
      },
    };
  } catch (error) {
    db?.close();
    await service?.stop();
    await app.fake.close();
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

/** One CLI command, refusing an exit that is not success. */
async function call(fixture: Fixture, args: readonly string[]): Promise<unknown> {
  const run = await runCliTimed(fixture.home, CLI_ENTRY, [...args, '--json'], { env: fixture.env });
  assert.equal(run.code, 0, `${args.join(' ')} failed: ${run.stderr}`);
  return JSON.parse(run.stdout);
}

interface EventRow {
  readonly at: string;
  readonly data_json: string;
}

/** The instant the service took the queued run of one task, and the run it took. */
function takenOf(db: DatabaseSync, key: string): { readonly at: string; readonly run: string } | undefined {
  const rows = db
    .prepare("SELECT at, data_json FROM events WHERE subject = ? AND type = 'task.transition' ORDER BY seq DESC")
    .all(key) as unknown as EventRow[];
  for (const row of rows) {
    const data = JSON.parse(row.data_json) as Record<string, unknown>;
    if (data['to'] === 'VERIFYING' && typeof data['run'] === 'string') {
      return { at: row.at, run: data['run'] };
    }
  }
  return undefined;
}

/** The instant the first check of one run started, once the run has recorded it. */
function checkStartOf(db: DatabaseSync, run: string): string | undefined {
  const row = db
    .prepare("SELECT started_at FROM evidence WHERE run_id = ? AND gate = 'checks' ORDER BY rowid LIMIT 1")
    .get(run) as Record<string, unknown> | undefined;
  return row === undefined ? undefined : String(row['started_at']);
}

/** Waits for a value a service writes, or fails with the label of what never arrived. */
async function waitFor<T>(read: () => T | undefined, timeoutMs: number, label: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${String(timeoutMs)} ms waiting for ${label}`);
    await sleep(50);
  }
}

if (benchEnabled()) {
  describe('verification overhead on the reference repository', () => {
    let fixture: Fixture;
    let gate: BenchGate;

    before(async () => {
      assertSourcesEntry();
      gate = await acquireBenchLock('machine');
      // Nothing else of this run may be measuring beside the bench: the numbers are the machine's.
      machineState = await waitForIdleMachine('bench');
      fixture = await build();
    });

    after(async () => {
      await fixture?.dispose();
      gate?.release();
    });

    test('NFR-06.3 NFR-07.1 a submit answers in 10 s and the first check starts within 20 s of the run being taken', async (t) => {
      t.diagnostic(`${machineLine(machine())}\n${machineState}`);
      t.diagnostic(
        `reference repo: ${String(fixture.reference.historyMb)} MB of history, ${String(REFERENCE_ACS)} criteria in the report, a check that takes ${String(REFERENCE_CHECK_SECONDS)} s`,
      );

      const samples: Sample[] = [];
      for (const task of fixture.tasks) {
        const claimed = (await call(fixture, ['task', 'claim', task.key, '--agent', 'bench'])) as {
          data?: { lease_id?: unknown };
        };
        const lease = claimed.data?.lease_id;
        assert.equal(typeof lease, 'string', `the claim of ${task.key} answered without a lease`);

        const started = process.hrtime.bigint();
        await call(fixture, [
          'task',
          'submit',
          task.key,
          '--lease',
          lease as string,
          '--commit',
          task.head,
          '--summary',
          'bench',
        ]);
        const submitMs = Number(process.hrtime.bigint() - started) / 1e6;

        // The run is taken, then its first check starts: both instants are the service's own.
        const taken = await waitFor(() => takenOf(fixture.db, task.key), 60_000, `the run of ${task.key} to be taken`);
        const checkAt = await waitFor(
          () => checkStartOf(fixture.db, taken.run),
          120_000,
          `the first check of ${task.key} to be recorded`,
        );
        const dequeueToCheckMs = Date.parse(checkAt) - Date.parse(taken.at);
        assert.ok(
          Number.isFinite(dequeueToCheckMs) && dequeueToCheckMs >= 0,
          `${task.key}: the run was taken at ${taken.at} and the check started at ${checkAt}`,
        );
        samples.push({ ...task, submitMs, dequeueToCheckMs });
      }

      const submit = spreadOf(samples.map((sample) => sample.submitMs));
      const overhead = spreadOf(samples.map((sample) => sample.dequeueToCheckMs));
      t.diagnostic(line({ name: 'nova task submit (reference repo)', budget: SUBMIT_BUDGET_MS, unit: 'ms', spread: submit }));
      t.diagnostic(
        line({
          name: 'taken run to first check starting (reference repo)',
          budget: OVERHEAD_BUDGET_MS,
          unit: 'ms',
          spread: overhead,
        }),
      );

      assert.ok(
        submit.p95 <= SUBMIT_BUDGET_MS,
        `submit: p95 ${String(Math.round(submit.p95))} ms over ${String(submit.samples)} samples, budget ${String(SUBMIT_BUDGET_MS)} ms`,
      );
      // The submit limit is on every call, not a percentile: one slow submit is a miss.
      assert.ok(
        submit.max <= SUBMIT_BUDGET_MS,
        `submit: slowest of ${String(submit.samples)} samples ${String(Math.round(submit.max))} ms, budget ${String(SUBMIT_BUDGET_MS)} ms`,
      );
      assert.ok(
        overhead.p95 <= OVERHEAD_BUDGET_MS,
        `taken run to first check: p95 ${String(Math.round(overhead.p95))} ms over ${String(overhead.samples)} samples, budget ${String(OVERHEAD_BUDGET_MS)} ms`,
      );

      // What each sample was: a slow one is named, not averaged away.
      for (const sample of samples) {
        t.diagnostic(
          `${sample.key}: submit ${sample.submitMs.toFixed(0)} ms, taken run to first check ${sample.dequeueToCheckMs.toFixed(0)} ms`,
        );
      }
    });
  });
}
