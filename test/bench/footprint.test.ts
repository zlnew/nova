/**
 * The footprint of an idle service: what a thousand-task machine pays while nothing is happening.
 *
 * The store holds ten registered repositories and no work at all, and the service is the real
 * process listening on its socket and its UI, polling those repositories every minute the way an
 * install does. It is measured for the full ten minutes the criterion names — the average is the
 * number, so a shorter run would be a different number — and every sample is read from the
 * process itself.
 *
 * Two numbers are read from `/proc`:
 *
 * - resident memory, from `VmRSS`, sampled through the window; the criterion is the average.
 * - processor time, from `utime + stime + cutime + cstime`, which is this process plus every
 *   child it has waited for and every child those waited for. Nothing a poll cycle does in a
 *   `git` or `gh` child is left out of it.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../../src/store/db.ts';
import { accessEnv } from '../access/helpers.ts';
import { startFakeGitHub, type FakeGitHub } from '../fake/github.ts';
import { seedTaskStore, type SeededTaskStore } from '../fixtures/seed-tasks.ts';
import {
  acquireBenchLock,
  assertSourcesEntry,
  benchEnabled,
  freeGiB,
  line,
  machine,
  machineLine,
  sleep,
  spreadOf,
  startBenchService,
  stateHome,
  waitForIdleMachine,
  type BenchGate,
  type BenchService,
} from './support.ts';

const CLI_ENTRY = new URL('../../bin/nova.js', import.meta.url).pathname;

/** What the machine was doing when the measurement began, as the bench found it. */
let machineState = '';

/** Megabytes of resident memory the idle service may average (NFR-11.1). */
const RSS_BUDGET_MB = 150;
/** Percent of one processor the idle service may average (NFR-11.1). */
const CPU_BUDGET_PERCENT = 1;
/** The window the criterion names, and the sample interval inside it. */
const WINDOW_MS = 10 * 60 * 1000;
const SAMPLE_MS = 5_000;

/** The ten repositories the criterion counts. */
const REPO_COUNT = 10;

const LOGIN = 'octocat';
const TOKEN = 'ghp_benchAPPFAKE1';

interface Fixture {
  readonly root: string;
  readonly home: string;
  readonly fake: FakeGitHub;
  readonly store: SeededTaskStore;
  readonly service: BenchService;
  dispose(): Promise<void>;
}

async function build(): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), 'nova-bench-footprint-'));
  const home = stateHome(root);
  const fake = await startFakeGitHub();
  let service: BenchService | undefined;

  try {
    const token = fake.state.account(LOGIN, { token: TOKEN });
    const access = accessEnv(root, fake, { accounts: { [LOGIN]: token }, greeting: LOGIN });

    const db: DatabaseSync = openDatabase(join(home, 'nova.db'));
    let store: SeededTaskStore;
    try {
      // Ten repositories and nothing to verify: the idle machine the budget describes.
      store = seedTaskStore(db, home, root, { repos: REPO_COUNT, tasks: 0, events: 0, runs: 0 });
    } finally {
      db.close();
    }
    for (const repo of store.repos) {
      const registered = fake.state.repo({ owner: repo.owner, name: repo.name });
      fake.state.grant(registered, LOGIN, { admin: true, push: true });
    }

    // The poll interval is the install's own: one cycle a minute, ten cycles in the window.
    service = await startBenchService(home, CLI_ENTRY, { env: access.env });
    return {
      root,
      home,
      fake,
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

/** One reading of the service process. */
interface ProcSample {
  /** Resident memory, in megabytes. */
  readonly rssMb: number;
  /** Processor seconds this process and every child it waited for have used, ever. */
  readonly cpuSeconds: number;
}

/** How many processor ticks make a second on this machine. */
function clockTicks(): number {
  try {
    const out = execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).trim();
    const ticks = Number.parseInt(out, 10);
    return Number.isFinite(ticks) && ticks > 0 ? ticks : 100;
  } catch {
    return 100;
  }
}

const TICKS = clockTicks();

/** Reads one sample of a process from `/proc`. */
function readProc(pid: number): ProcSample {
  const status = readFileSync(`/proc/${String(pid)}/status`, 'utf8');
  const match = /VmRSS:\s+(\d+)\s+kB/.exec(status);
  assert.ok(match !== null, `the process ${String(pid)} has no resident set`);
  const rssMb = Number(match[1]) / 1024;

  const stat = readFileSync(`/proc/${String(pid)}/stat`, 'utf8');
  // The command name sits in parentheses and may hold spaces; everything after it is positional.
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  // After the command name, the fields start at the third of the whole line: utime is 14th and
  // cutime 16th, so they are the 12th and 14th of this slice.
  const utime = Number(fields[11] ?? 0);
  const stime = Number(fields[12] ?? 0);
  const cutime = Number(fields[13] ?? 0);
  const cstime = Number(fields[14] ?? 0);
  assert.ok(
    Number.isFinite(utime) && Number.isFinite(stime),
    `the process ${String(pid)} has no processor time to read`,
  );
  return { rssMb, cpuSeconds: (utime + stime + cutime + cstime) / TICKS };
}

if (benchEnabled()) {
  describe('the footprint of an idle service', () => {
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

    test('NFR-11.1 an idle service with 10 repos averages 150 MB RSS and 1% of one CPU over 10 minutes', async (t) => {
      t.diagnostic(`${machineLine(machine())}\n${machineState}`);
      t.diagnostic(
        `store: ${String(fixture.store.repos.length)} registered repos, no tasks, no runs; free memory at start ${String(freeGiB())} GiB`,
      );

      const pid = fixture.service.child.pid;
      assert.ok(pid !== undefined, 'the service has no process to measure');
      t.diagnostic(`pid ${String(pid)}; the process tree's processor time comes from /proc/${String(pid)}/stat`);

      // Two seconds of settling, so the start's own work is not part of the idle window, and the
      // first reading is taken after it: a page fault at start is not the footprint of an idle day.
      await sleep(2_000);
      const first = readProc(pid);
      const startedAt = Date.now();

      const readings: ProcSample[] = [];
      for (;;) {
        await sleep(SAMPLE_MS);
        readings.push(readProc(pid));
        if (Date.now() - startedAt >= WINDOW_MS) break;
      }

      const elapsedSeconds = (Date.now() - startedAt) / 1000;
      const rss = spreadOf(readings.map((reading) => Math.round(reading.rssMb * 10) / 10));
      const last = readings[readings.length - 1] as ProcSample;
      const cpuSeconds = last.cpuSeconds - first.cpuSeconds;
      const cpuPercent = (cpuSeconds / elapsedSeconds) * 100;
      // Per-sample processor use, so a spike in one cycle is visible and not only averaged away.
      const perSample = [
        0,
        ...readings.map((reading, index) =>
          (((reading.cpuSeconds - (index === 0 ? first : (readings[index - 1] as ProcSample)).cpuSeconds) /
            (SAMPLE_MS / 1000)) *
            100),
        ),
      ];
      const cpuSpread = spreadOf(perSample.map((value) => Math.round(value * 1000) / 1000));

      t.diagnostic(
        line({ name: `idle service RSS over ${String(Math.round(elapsedSeconds))} s`, budget: RSS_BUDGET_MB, unit: 'MB', spread: rss }),
      );
      t.diagnostic(
        `idle service CPU over ${String(Math.round(elapsedSeconds))} s: mean ${cpuPercent.toFixed(3)}% of one CPU (budget ${String(CPU_BUDGET_PERCENT)}%), ` +
          `${cpuSeconds.toFixed(2)} s in ${String(Math.round(elapsedSeconds))} s, ` +
          `per ${String(SAMPLE_MS / 1000)} s sample min ${cpuSpread.min.toFixed(3)}%, median ${cpuSpread.median.toFixed(3)}%, max ${cpuSpread.max.toFixed(3)}%, n=${String(cpuSpread.samples)}`,
      );
      t.diagnostic(
        `resident memory: min ${rss.min.toFixed(1)} MB, median ${rss.median.toFixed(1)} MB, mean ${rss.mean.toFixed(1)} MB, max ${rss.max.toFixed(1)} MB, n=${String(rss.samples)}`,
      );

      assert.ok(
        rss.mean <= RSS_BUDGET_MB,
        `idle RSS averaged ${rss.mean.toFixed(1)} MB over ${String(rss.samples)} samples, budget ${String(RSS_BUDGET_MB)} MB`,
      );
      assert.ok(
        cpuPercent <= CPU_BUDGET_PERCENT,
        `idle CPU averaged ${cpuPercent.toFixed(3)}% of one CPU over ${String(Math.round(elapsedSeconds))} s, budget ${String(CPU_BUDGET_PERCENT)}%`,
      );
    });
  });
}
