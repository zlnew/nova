import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { assertInteractiveTerminal } from '../../src/cli/terminal-decision.ts';
import { layoutOf } from '../../src/service/home.ts';
import { setPassphrase } from '../../src/ui/passphrase.ts';
import { startService, type RunningService } from '../../src/service/server.ts';
import { childEnv } from '../process/helpers.ts';
import { PROBE_KIND, probeKind } from './probe.ts';

/** The program that makes one terminal decision, run as its own process. */
const FIXTURE = new URL('./terminal-fixture.ts', import.meta.url).pathname;

/** The passphrase the probe services are set up with, typed back with no echo. */
const PASSPHRASE = 'correct horse battery staple';

interface ProbeService {
  readonly service: RunningService;
  readonly home: string;
  dispose(): Promise<void>;
}

/**
 * A service serving the probe kind, with a passphrase already set unless `withoutPassphrase`
 * says none is: an owner decision asks for one (FR-803.2), and one that is absent refuses all
 * of them (FR-803.3).
 */
async function probeService(options: { readonly withoutPassphrase?: boolean } = {}): Promise<ProbeService> {
  const home = mkdtempSync(join(tmpdir(), `nova-decisions-${process.pid}-`));
  const service = await startService({ layout: layoutOf(home), version: '9.9.9', decisionKinds: [probeKind()] });
  if (options.withoutPassphrase !== true) setPassphrase(service.db, { next: PASSPHRASE, now: new Date() });
  return {
    service,
    home,
    dispose: async () => {
      await service.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

interface ChildRun {
  readonly code: number | null;
  readonly output: string;
}

/** One prompt to wait for and the line to type when it appears. */
interface Step {
  readonly wait: RegExp;
  /** The line to type, or a function of what the child has printed so far. */
  readonly answer: string | ((seen: string) => string);
}

/** Collects one child's output, answering each prompt in turn, in the order it asks. */
function collect(child: ReturnType<typeof spawn>, steps: readonly Step[] = []): Promise<ChildRun> {
  return new Promise((resolve, reject) => {
    let output = '';
    let cursor = 0;
    let index = 0;

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`the terminal fixture did not finish:\n${output}`));
    }, 30_000);

    const read = (chunk: Buffer): void => {
      output += chunk.toString('utf8');
      while (index < steps.length) {
        const step = steps[index] as Step;
        if (!step.wait.test(output.slice(cursor))) break;
        index += 1;
        cursor = output.length;
        const answer = typeof step.answer === 'function' ? step.answer(output) : step.answer;
        child.stdin?.write(`${answer}\n`);
      }
    };

    child.stdout?.on('data', read);
    child.stderr?.on('data', read);
    child.stdin?.on('error', () => {
      // The child may exit before its answer is read; that is the test's observation.
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}

/** Runs the fixture under `script`, so stdin and stdout are both a terminal. */
function runInTerminal(home: string, steps: readonly Step[]): Promise<ChildRun> {
  const command = `${process.execPath} ${JSON.stringify(FIXTURE)}`;
  const child = spawn('script', ['-q', '-e', '-c', command, '/dev/null'], {
    cwd: dirname(home),
    env: childEnv(home, { NOVA_TERMINAL_PROBE: '1' }),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return collect(child, steps);
}

/** Runs the fixture with no terminal on either end. */
function runWithoutTerminal(home: string): Promise<ChildRun> {
  const child = spawn(process.execPath, [FIXTURE], {
    cwd: dirname(home),
    env: childEnv(home, { NOVA_TERMINAL_PROBE: '1' }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return collect(child);
}

function count(service: RunningService, table: 'decisions' | 'challenges'): number {
  return Number(service.db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get()?.['total'] ?? 0);
}

function printedDigest(output: string): string | undefined {
  return output.match(/Digest:\s+([0-9a-f]{8})/)?.[1];
}

test('FR-803.1 an owner decision is refused without an interactive terminal', async () => {
  assertInteractiveTerminal(true, true);
  for (const [stdin, stdout] of [
    [false, true],
    [true, false],
    [false, false],
  ] as const) {
    assert.throws(
      () => assertInteractiveTerminal(stdin, stdout),
      (error: unknown) => (error as { exitCode?: number }).exitCode === 6,
    );
  }

  const running = await probeService();
  try {
    const run = await runWithoutTerminal(running.home);
    assert.equal(run.code, 6, run.output);
    assert.match(run.output, /interactive terminal/);
    assert.equal(count(running.service, 'challenges'), 0);
    assert.equal(count(running.service, 'decisions'), 0);
  } finally {
    await running.dispose();
  }
});

test('FR-803.1 NFR-13.1 FR-803.2 the terminal route asks for the digest and then the passphrase', async () => {
  const running = await probeService();
  try {
    const run = await runInTerminal(running.home, [
      { wait: /type the digest:/, answer: (seen: string) => printedDigest(seen) ?? '' },
      { wait: /passphrase:/, answer: PASSPHRASE },
    ]);

    assert.equal(run.code, 0, run.output);
    assert.match(run.output, /Decision: test\.probe/);
    assert.match(run.output, /Subject:\s+probe-subject/);
    assert.match(run.output, /note: typed in a terminal/);
    // Two typed inputs and no more: the digest, then the passphrase with no echo (NFR-13.1).
    assert.equal((run.output.match(/type the digest:/g) ?? []).length, 1);
    assert.equal((run.output.match(/passphrase:/g) ?? []).length, 1);
    assert.ok(run.output.indexOf('type the digest:') < run.output.indexOf('passphrase:'), 'the digest comes first');
    assert.equal(run.output.includes(PASSPHRASE), false, 'the passphrase is never echoed');
    assert.match(run.output, /recorded decision /);

    const decision = running.service.db.prepare('SELECT * FROM decisions').get();
    assert.ok(decision !== undefined);
    assert.equal(decision['kind'], PROBE_KIND);
    assert.equal(decision['subject'], 'probe-subject');
    assert.equal(decision['route'], 'terminal');
    assert.equal(decision['shown_digest'], printedDigest(run.output));

    const challenge = running.service.db.prepare('SELECT used_at FROM challenges').get();
    assert.ok(challenge !== undefined);
    assert.ok(challenge['used_at'] !== null, 'the committed challenge is consumed');
  } finally {
    await running.dispose();
  }
});

test('FR-803.1 a wrong digest typed in the terminal is refused and the challenge stays open', async () => {
  const running = await probeService();
  try {
    const run = await runInTerminal(running.home, [
      { wait: /type the digest:/, answer: 'deadbeef' },
      { wait: /passphrase:/, answer: PASSPHRASE },
    ]);

    assert.equal(run.code, 6, run.output);
    assert.match(run.output, /not the one this decision showed/);
    assert.equal(count(running.service, 'decisions'), 0);

    const challenge = running.service.db.prepare('SELECT used_at FROM challenges').get();
    assert.ok(challenge !== undefined);
    assert.equal(challenge['used_at'], null);
  } finally {
    await running.dispose();
  }
});
