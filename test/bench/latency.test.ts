/**
 * Responsiveness on the reference machine: what a person waits for when a year of work is in the
 * store.
 *
 * Everything here is measured through the processes a user reaches: `bin/nova.js` as an install
 * puts it on `PATH` and the UI listener the service really binds. Nothing is timed in process,
 * because in process nothing is what a caller waits for.
 *
 * The store is the thousand-task fixture: ten repositories, a thousand tasks in every state, five
 * thousand events and three hundred runs. Each number is reported with its budget and its spread,
 * and the machine is recorded beside it.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../../src/store/db.ts';
import { accessEnv } from '../access/helpers.ts';
import { startFakeGitHub, type FakeGitHub } from '../fake/github.ts';
import { SEED_TASK_SIZES, seedTaskStore, type SeededTaskStore } from '../fixtures/seed-tasks.ts';
import {
  acquireBenchLock,
  assertSourcesEntry,
  benchEnabled,
  line,
  machine,
  machineLine,
  runCliTimed,
  spreadOf,
  startBenchService,
  stateHome,
  waitForIdleMachine,
  type BenchGate,
  type BenchService,
} from './support.ts';

/** The entry point an install runs; a checkout without a build runs the sources from it. */
const CLI_ENTRY = new URL('../../bin/nova.js', import.meta.url).pathname;

/** What the machine was doing when the measurement began, as the bench found it. */
let machineState = '';

/** Milliseconds a CLI read may take at p95 (NFR-06.1). */
const READ_BUDGET_MS = 300;
/** Milliseconds claim, context, note and release may take at p95 (NFR-06.1). */
const WRITE_BUDGET_MS = 1_000;
/** Milliseconds a server-rendered page may take at p95 (NFR-06.4). */
const PAGE_BUDGET_MS = 500;

/** Enough samples for a p95 to mean something: the 19th of 20 is a sample that was observed. */
const READ_SAMPLES = 30;
const WRITE_SAMPLES = 20;
const PAGE_SAMPLES = 25;

/** The one login the fake GitHub knows, and the token its `gh` answers with. */
const LOGIN = 'octocat';
const TOKEN = 'ghp_benchAPPFAKE1';

interface Fixture {
  readonly root: string;
  readonly home: string;
  readonly fake: FakeGitHub;
  readonly env: Record<string, string>;
  readonly store: SeededTaskStore;
  readonly service: BenchService;
  dispose(): Promise<void>;
}

/** A thousand-task store, the fakes that answer for its repos, and a real service over both. */
async function build(): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), 'nova-bench-latency-'));
  const home = stateHome(root);
  const fake = await startFakeGitHub();
  let service: BenchService | undefined;

  try {
    const token = fake.state.account(LOGIN, { token: TOKEN });
    const access = accessEnv(root, fake, { accounts: { [LOGIN]: token }, greeting: LOGIN });

    const db: DatabaseSync = openDatabase(join(home, 'nova.db'));
    let store: SeededTaskStore;
    try {
      store = seedTaskStore(db, home, root, SEED_TASK_SIZES);
    } finally {
      db.close();
    }
    for (const repo of store.repos) {
      const registered = fake.state.repo({ owner: repo.owner, name: repo.name });
      fake.state.grant(registered, LOGIN, { admin: true, push: true });
    }

    // The poll interval is set far out: a cycle in the middle of a sample would be the number.
    const env = { ...access.env, NOVA_POLL_MS: '600000' };
    service = await startBenchService(home, CLI_ENTRY, { env });

    return {
      root,
      home,
      fake,
      env,
      store,
      service,
      dispose: async () => {
        await service?.stop();
        await fake.close();
        rmSync(root, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await service?.stop();
    await fake.close();
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

/** Rows read straight from the file the service holds, over a connection of the test's own. */
function readRows<T>(home: string, sql: string): T[] {
  const db = openDatabase(join(home, 'nova.db'));
  try {
    return db.prepare(sql).all() as T[];
  } finally {
    db.close();
  }
}

/** Runs one CLI command and answers how long it took, refusing any exit code but success. */
async function call(
  fixture: Fixture,
  args: readonly string[],
): Promise<{ readonly ms: number; readonly json: unknown }> {
  const run = await runCliTimed(fixture.home, CLI_ENTRY, [...args, '--json'], { env: fixture.env });
  assert.equal(run.code, 0, `${args.join(' ')} failed: ${run.stderr}`);
  return { ms: run.ms, json: JSON.parse(run.stdout) };
}

/** The lease a claim answered with. */
function leaseOf(json: unknown): string {
  const lease = (json as { data?: { lease_id?: unknown } }).data?.lease_id;
  assert.equal(typeof lease, 'string', 'the claim answered without a lease');
  return lease as string;
}

/** One read command, as the report names it and as it is invoked. */
interface ReadCommand {
  readonly name: string;
  readonly args: readonly string[];
}

if (benchEnabled()) {
  describe('responsiveness with a year of work in the store', () => {
    let fixture: Fixture;
    let gate: BenchGate;

    before(async () => {
      // The whole file is one measurement: no other bench may share these cores while it runs.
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

    test('NFR-06.1 read commands answer in p95 300 ms with 1,000 tasks', async (t) => {
      t.diagnostic(`${machineLine(machine())}\n${machineState}`);
      const commands: ReadCommand[] = [
        { name: 'nova status --json', args: ['status'] },
        { name: 'nova task list --json (1,000 tasks)', args: ['task', 'list'] },
        { name: 'nova task show --json (one task)', args: ['task', 'show', fixture.store.reportedTaskKey] },
        { name: 'nova decisions --json', args: ['decisions'] },
        { name: 'nova outside list --json', args: ['outside', 'list', '--repo', fixture.store.claimableRepo.id] },
        { name: 'nova coverage --json', args: ['coverage', '--project', fixture.store.projectSlug] },
        { name: 'nova report --json (one task)', args: ['report', fixture.store.reportedTaskKey] },
        { name: 'nova pr list --json', args: ['pr', 'list', '--repo', fixture.store.claimableRepo.id] },
      ];
      const samples = new Map<ReadCommand, number[]>(commands.map((command) => [command, []]));

      // One pass before the first sample: the store's pages belong to the first caller too.
      for (const command of commands) await call(fixture, command.args);

      for (let index = 0; index < READ_SAMPLES; index += 1) {
        for (const command of commands) {
          const run = await call(fixture, command.args);
          samples.get(command)?.push(run.ms);
        }
      }

      for (const command of commands) {
        const measured = {
          name: command.name,
          budget: READ_BUDGET_MS,
          unit: 'ms' as const,
          spread: spreadOf(samples.get(command) ?? []),
        };
        t.diagnostic(line(measured));
        assert.ok(
          measured.spread.p95 <= READ_BUDGET_MS,
          `${command.name}: p95 ${String(measured.spread.p95)} ms over ${String(measured.spread.samples)} samples, budget ${String(READ_BUDGET_MS)} ms`,
        );
      }

      // A store of this size must not be verifying anything: a run would be work this number
      // was never meant to include.
      const busy = readRows<{ state: string }>(
        fixture.home,
        "SELECT state FROM runs WHERE state IN ('queued', 'running')",
      );
      assert.deepEqual(busy, [], 'the seeded store queued a run while reads were timed');
    });

    test('NFR-06.1 claim, context, note and release answer in p95 1 s with 1,000 tasks', async (t) => {
      t.diagnostic(`${machineLine(machine())}\n${machineState}`);
      const key = fixture.store.readyTaskKey;
      const commands = ['claim', 'context', 'note', 'release'] as const;
      const samples = new Map<string, number[]>(commands.map((command) => [command, []]));

      for (let index = 0; index < WRITE_SAMPLES; index += 1) {
        const claimed = await call(fixture, ['task', 'claim', key, '--agent', 'bench']);
        samples.get('claim')?.push(claimed.ms);
        const lease = leaseOf(claimed.json);

        samples.get('context')?.push((await call(fixture, ['task', 'context', key, '--lease', lease])).ms);
        samples
          .get('note')
          ?.push((await call(fixture, ['task', 'note', key, '--lease', lease, `sample ${String(index)}`])).ms);
        samples.get('release')?.push((await call(fixture, ['task', 'release', key, '--lease', lease])).ms);
      }

      for (const command of commands) {
        const measured = {
          name: `nova task ${command} ${key} (1,000 tasks)`,
          budget: WRITE_BUDGET_MS,
          unit: 'ms' as const,
          spread: spreadOf(samples.get(command) ?? []),
        };
        t.diagnostic(line(measured));
        assert.ok(
          measured.spread.p95 <= WRITE_BUDGET_MS,
          `${command}: p95 ${String(measured.spread.p95)} ms over ${String(measured.spread.samples)} samples, budget ${String(WRITE_BUDGET_MS)} ms`,
        );
      }
    });

    test('NFR-06.4 every UI page renders server-side in p95 500 ms with 1,000 tasks', async (t) => {
      t.diagnostic(`${machineLine(machine())}\n${machineState}`);
      const pages = [
        '/decisions',
        '/workspaces',
        `/projects/${fixture.store.projectSlug}`,
        '/tasks',
        `/tasks/${fixture.store.reportedTaskKey}`,
        '/reports',
        `/reports/${fixture.store.reportId}`,
      ];
      const samples = new Map<string, number[]>(pages.map((path) => [path, []]));

      for (let index = 0; index < PAGE_SAMPLES; index += 1) {
        for (const path of pages) {
          const answer = await fixture.service.get(path);
          assert.equal(answer.status, 200, `${path} answered ${String(answer.status)}`);
          assert.ok(answer.bytes > 0, `${path} rendered nothing`);
          samples.get(path)?.push(answer.ms);
        }
      }

      for (const path of pages) {
        const measured = {
          name: `GET ${path}`,
          budget: PAGE_BUDGET_MS,
          unit: 'ms' as const,
          spread: spreadOf(samples.get(path) ?? []),
        };
        t.diagnostic(line(measured));
        assert.ok(
          measured.spread.p95 <= PAGE_BUDGET_MS,
          `${path}: p95 ${String(measured.spread.p95)} ms over ${String(measured.spread.samples)} samples, budget ${String(PAGE_BUDGET_MS)} ms`,
        );
      }
    });
  });
}
