import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LIMITS, runCheck } from '../../src/runner/check.ts';
import type { Artifact, CheckEvidence } from '../../src/runner/types.ts';
import { check, fixture, PLANTED_TOKEN, type Fixture } from './helpers.ts';

const GO_REPORT = fileURLToPath(new URL('../fixtures/reports/go-test.json', import.meta.url));

/** The bytes one artifact of a check was stored as. */
function artifactOf(f: Fixture, evidence: CheckEvidence | undefined, name: string): string {
  assert.ok(evidence !== undefined, 'the check ran');
  const artifact: Artifact | undefined = evidence.artifacts.find((entry) => entry.name === name);
  assert.ok(artifact !== undefined, `the check stored its ${name}`);
  return Buffer.from(f.blobs.get(artifact.digest)).toString('utf8');
}

test('FR-403.1 each check runs its setup and its command, in the order the profile declares', async () => {
  const f = fixture();
  try {
    const head = f.commit('feature/x', 'main', { 'file.txt': 'x\n' }, 'feature work');
    const tip = f.commit('main', 'main', { 'other.txt': 'y\n' }, 'target work');

    let order = '';
    const result = await f.run({
      head,
      targetTip: tip,
      checks: [
        check('one', 'echo run-1 >> "$(dirname "$NOVA_REPORT")/order.txt"', {
          setup: 'echo setup-1 >> "$(dirname "$NOVA_REPORT")/order.txt"',
        }),
        check('two', 'echo run-2 >> "$(dirname "$NOVA_REPORT")/order.txt"; echo "report=$NOVA_REPORT" > "$NOVA_REPORT"'),
      ],
      deps: {
        store: (evidence) => {
          order = readFileSync(join(f.layout.runs, evidence.run_id, 'out', 'order.txt'), 'utf8');
        },
      },
    });

    assert.deepEqual(
      result.checks.map((entry) => [entry.check, entry.result, entry.exit_code]),
      [
        ['one', 'PASS', 0],
        ['two', 'PASS', 0],
      ],
    );
    assert.equal(result.failure, null);
    assert.equal(order, 'setup-1\nrun-1\nrun-2\n');

    const report = artifactOf(f, result.checks[1], 'report');
    assert.match(report.trim(), new RegExp(`^report=.*/${String(result.run_id)}/out/two$`));
  } finally {
    f.dispose();
  }
});

test('FR-403.1 a check records the exit code and the output of both its steps', async () => {
  const f = fixture();
  try {
    const head = f.commit('feature/x', 'main', { 'file.txt': 'x\n' }, 'feature work');
    const tip = f.commit('main', 'main', { 'other.txt': 'y\n' }, 'target work');

    let order = '';
    const result = await f.run({
      head,
      targetTip: tip,
      checks: [check('unit', 'echo from-run; echo to-stderr >&2; exit 0', { setup: 'echo from-setup; echo setup-to-stderr >&2' })],
      deps: {
        store: (evidence) => {
          const log = evidence.checks[0]?.artifacts.find((entry) => entry.name === 'log');
          assert.ok(log !== undefined);
          order = Buffer.from(f.blobs.get(log.digest)).toString('utf8');
        },
      },
    });

    assert.equal(result.checks[0]?.result, 'PASS');
    assert.equal(result.checks[0]?.exit_code, 0);
    for (const text of ['from-setup', 'setup-to-stderr', 'from-run', 'to-stderr']) {
      assert.ok(order.includes(text), `the log holds ${text}`);
    }
  } finally {
    f.dispose();
  }
});

test('FR-403.1 a check that exits non-zero fails and the checks after it still run', async () => {
  const f = fixture();
  try {
    const head = f.commit('feature/x', 'main', { 'file.txt': 'x\n' }, 'feature work');
    const tip = f.commit('main', 'main', { 'other.txt': 'y\n' }, 'target work');
    let second = false;
    const result = await f.run({
      head,
      targetTip: tip,
      checks: [check('broken', 'echo bad; exit 3'), check('fine', 'true')],
      deps: {
        store: (evidence) => {
          second = evidence.checks.length === 2;
        },
      },
    });

    assert.deepEqual(
      result.checks.map((entry) => [entry.check, entry.result, entry.exit_code]),
      [
        ['broken', 'FAIL', 3],
        ['fine', 'PASS', 0],
      ],
    );
    assert.equal(second, true);
  } finally {
    f.dispose();
  }
});

test('FR-403.1 a failing setup fails the check and its command is not started', async () => {
  const f = fixture();
  try {
    const head = f.commit('feature/x', 'main', { 'file.txt': 'x\n' }, 'feature work');
    const tip = f.commit('main', 'main', { 'other.txt': 'y\n' }, 'target work');
    const result = await f.run({
      head,
      targetTip: tip,
      checks: [check('unit', 'echo ran > "command-ran"', { setup: 'exit 7' })],
    });

    const evidence = result.checks[0];
    assert.equal(evidence?.result, 'FAIL');
    assert.equal(evidence?.exit_code, 7);
    assert.match(evidence?.notes.join(' ') ?? '', /setup finished with exit code 7/);
  } finally {
    f.dispose();
  }
});

test('FR-403.2 a check that runs past its timeout is undecided, never a pass', async () => {
  const f = fixture();
  try {
    const head = f.commit('feature/x', 'main', { 'file.txt': 'x\n' }, 'feature work');
    const tip = f.commit('main', 'main', { 'other.txt': 'y\n' }, 'target work');

    const started = Date.now();
    const result = await f.run({
      head,
      targetTip: tip,
      checks: [
        check('slow', 'sleep 30', { timeout_seconds: 1 }),
        check('after', 'echo last > last.txt'),
      ],
      deps: { graceMs: 200 },
    });
    const took = Date.now() - started;

    assert.equal(result.checks[0]?.result, 'INCONCLUSIVE');
    assert.equal(result.checks[0]?.exit_code, null);
    assert.match(result.checks[0]?.notes.join(' ') ?? '', /did not finish within 1 s/);
    assert.ok(took < 10_000, `the run was stopped after ${String(took)} ms`);
    // A stopped check does not stop the profile: the checks after it still run.
    assert.equal(result.checks[1]?.result, 'PASS');
  } finally {
    f.dispose();
  }
});

test('FR-403.2 the timeout covers the setup and the command together', async () => {
  const f = fixture();
  try {
    const head = f.commit('feature/x', 'main', { 'file.txt': 'x\n' }, 'feature work');
    const tip = f.commit('main', 'main', { 'other.txt': 'y\n' }, 'target work');
    const result = await f.run({
      head,
      targetTip: tip,
      checks: [check('unit', 'echo "<-command" >> steps.txt', { setup: 'sleep 30', timeout_seconds: 1 })],
      deps: { graceMs: 200 },
    });

    assert.equal(result.checks[0]?.result, 'INCONCLUSIVE');
    assert.match(result.checks[0]?.notes.join(' ') ?? '', /setup did not finish within 1 s/);
  } finally {
    f.dispose();
  }
});

test('FR-403.2 a check that cannot start is undecided rather than failed', async () => {
  const f = fixture();
  try {
    const evidence = await runCheck({
      check: check('unit', 'true'),
      worktree: join(f.root, 'no-such-checkout'),
      outDir: join(f.root, 'out'),
      reportPath: join(f.root, 'out', 'unit'),
      env: { PATH: f.env['PATH'] ?? '/usr/bin:/bin' },
      secrets: [],
      graceMs: 100,
      limits: DEFAULT_LIMITS,
      blobs: f.blobs,
      now: () => Date.now(),
    });

    assert.equal(evidence.result, 'INCONCLUSIVE');
    assert.match(evidence.notes.join(' '), /could not start/);
  } finally {
    f.dispose();
  }
});

test('FR-403.2 a check whose program does not exist is undecided, not failed', async () => {
  const f = fixture();
  try {
    const head = f.commit('feature/x', 'main', { 'file.txt': 'x\n' }, 'feature work');
    const tip = f.commit('main', 'main', { 'other.txt': 'y\n' }, 'target work');
    const result = await f.run({
      head,
      targetTip: tip,
      checks: [check('unit', 'definitely-not-a-tool-xyz')],
      deps: { graceMs: 100 },
    });

    assert.equal(result.failure, null);
    assert.equal(result.checks[0]?.result, 'INCONCLUSIVE');
    assert.equal(result.checks[0]?.exit_code, 127);
    assert.match(result.checks[0]?.notes.join(' ') ?? '', /could not start/);
    assert.match(result.checks[0]?.notes.join(' ') ?? '', /127/);
  } finally {
    f.dispose();
  }
});

test('FR-403.2 a set-up whose program does not exist leaves its command unstarted', async () => {
  const f = fixture();
  try {
    const head = f.commit('feature/x', 'main', { 'file.txt': 'x\n' }, 'feature work');
    const tip = f.commit('main', 'main', { 'other.txt': 'y\n' }, 'target work');

    let ran = '';
    const result = await f.run({
      head,
      targetTip: tip,
      checks: [
        check('unit', 'echo ran >> "$(dirname "$NOVA_REPORT")/ran.txt"', { setup: 'definitely-not-a-tool-xyz' }),
      ],
      deps: {
        graceMs: 100,
        store: (evidence) => {
          const path = join(f.layout.runs, evidence.run_id, 'out', 'ran.txt');
          ran = existsSync(path) ? readFileSync(path, 'utf8') : '';
        },
      },
    });

    assert.equal(result.checks[0]?.result, 'INCONCLUSIVE');
    assert.match(result.checks[0]?.notes.join(' ') ?? '', /setup could not start/);
    assert.equal(ran, '', 'the command of a setup that could not start is not run');
  } finally {
    f.dispose();
  }
});

test('FR-403.2 a check stopped by a signal is undecided, not failed', async () => {
  const f = fixture();
  try {
    const head = f.commit('feature/x', 'main', { 'file.txt': 'x\n' }, 'feature work');
    const tip = f.commit('main', 'main', { 'other.txt': 'y\n' }, 'target work');
    const result = await f.run({
      head,
      targetTip: tip,
      checks: [check('unit', 'kill -TERM $$')],
      deps: { graceMs: 100 },
    });

    assert.equal(result.checks[0]?.result, 'INCONCLUSIVE');
    assert.equal(result.checks[0]?.exit_code, null);
  } finally {
    f.dispose();
  }
});

test('a check that leaves a child in the background neither hangs the run nor outlives it', async () => {
  const f = fixture();
  try {
    const head = f.commit('feature/x', 'main', { 'file.txt': 'x\n' }, 'feature work');
    const tip = f.commit('main', 'main', { 'other.txt': 'y\n' }, 'target work');

    let pid = 0;
    const started = Date.now();
    const result = await f.run({
      head,
      targetTip: tip,
      checks: [check('unit', 'sleep 60 & echo $! > "child.pid"; echo started')],
      deps: {
        store: (evidence) => {
          const text = readFileSync(join(f.layout.runs, evidence.run_id, 'wt', 'child.pid'), 'utf8');
          pid = Number.parseInt(text.trim(), 10);
        },
      },
    });
    const took = Date.now() - started;

    assert.equal(result.checks[0]?.result, 'PASS');
    assert.ok(took < 10_000, `the run ended after ${String(took)} ms`);
    assert.ok(pid > 1);
    let alive = true;
    for (let attempt = 0; attempt < 40 && alive; attempt += 1) {
      try {
        process.kill(pid, 0);
        await new Promise((resolve) => setTimeout(resolve, 25));
      } catch {
        alive = false;
      }
    }
    assert.equal(alive, false, `the check's background child ${String(pid)} is gone`);
  } finally {
    f.dispose();
  }
});

test('a cancelled run stops the check it is running and runs no further check', async () => {
  const f = fixture();
  try {
    const head = f.commit('feature/x', 'main', { 'file.txt': 'x\n' }, 'feature work');
    const tip = f.commit('main', 'main', { 'other.txt': 'y\n' }, 'target work');
    const control = new AbortController();
    // The stop comes once the check is running, however long a loaded machine took to start it.
    const watching = setInterval(() => {
      if (existsSync(f.layout.runs) && readdirSync(f.layout.runs, { recursive: true }).some((entry) => String(entry).endsWith('wt/running'))) {
        clearInterval(watching);
        setTimeout(() => control.abort(), 300);
      }
    }, 20);

    const started = Date.now();
    const result = await f.run({
      head,
      targetTip: tip,
      checks: [check('slow', 'touch running; sleep 30'), check('next', 'true')],
      deps: { graceMs: 100, signal: control.signal },
    });
    const took = Date.now() - started;
    clearInterval(watching);

    assert.equal(result.checks.length, 1);
    assert.equal(result.checks[0]?.result, 'INCONCLUSIVE');
    assert.match(result.checks[0]?.notes.join(' ') ?? '', /cancelled/);
    assert.ok(took < 10_000, `the run ended after ${String(took)} ms`);
  } finally {
    f.dispose();
  }
});

test('a report that is a symbolic link, a pipe or a directory is not read and never waited on', async () => {
  const f = fixture();
  try {
    const head = f.commit('feature/x', 'main', { 'file.txt': 'x\n' }, 'feature work');
    const tip = f.commit('main', 'main', { 'other.txt': 'y\n' }, 'target work');
    const outside = join(f.root, 'outside.txt');
    writeFileSync(outside, 'outside\n');

    const started = Date.now();
    const result = await f.run({
      head,
      targetTip: tip,
      checks: [
        check('link', `ln -s "${outside}" "$NOVA_REPORT"; echo linked`),
        check('pipe', 'rm -f "$NOVA_REPORT"; mkfifo "$NOVA_REPORT"; echo piped'),
        check('folder', 'rm -f "$NOVA_REPORT"; mkdir "$NOVA_REPORT"; echo foldered'),
      ],
    });
    const took = Date.now() - started;

    const notes = result.checks.map((entry) => entry.notes.join(' ')).join(' | ');
    assert.match(notes, /symbolic link/);
    assert.match(notes, /not a regular file/);
    for (const evidence of result.checks) {
      assert.equal(evidence.artifacts.some((entry) => entry.name === 'report'), false);
    }
    assert.equal(result.checks[0]?.result, 'PASS');
    assert.ok(took < 10_000, `the run ended after ${String(took)} ms`);
  } finally {
    f.dispose();
  }
});

test('a report over the stored limit is refused rather than read into memory', async () => {
  const f = fixture();
  try {
    const head = f.commit('feature/x', 'main', { 'file.txt': 'x\n' }, 'feature work');
    const tip = f.commit('main', 'main', { 'other.txt': 'y\n' }, 'target work');
    const result = await f.run({
      head,
      targetTip: tip,
      checks: [check('unit', 'yes x | head -c 4096 > "$NOVA_REPORT"')],
      deps: { limits: { outputBytes: 1024, reportBytes: 1024 } },
    });

    assert.equal(result.checks[0]?.artifacts.some((entry) => entry.name === 'report'), false);
    assert.match(result.checks[0]?.notes.join(' ') ?? '', /over the 1024/);
  } finally {
    f.dispose();
  }
});

test('a check that prints without end has its output bounded, in memory and in the store', async () => {
  const f = fixture();
  try {
    const head = f.commit('feature/x', 'main', { 'file.txt': 'x\n' }, 'feature work');
    const tip = f.commit('main', 'main', { 'other.txt': 'y\n' }, 'target work');
    let stored = 0;
    const result = await f.run({
      head,
      targetTip: tip,
      checks: [check('unit', 'yes aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', { timeout_seconds: 1 })],
      deps: {
        limits: { outputBytes: 2048, reportBytes: 1024 },
        store: (evidence) => {
          for (const evidenceCheck of evidence.checks) {
            for (const artifact of evidenceCheck.artifacts) stored = Math.max(stored, artifact.bytes);
          }
        },
      },
    });

    assert.equal(result.checks[0]?.result, 'INCONCLUSIVE');
    assert.ok(stored <= 2048, `the stored output was ${String(stored)} bytes`);
    assert.match(result.checks[0]?.notes.join(' ') ?? '', /longer than 2048 bytes/);
  } finally {
    f.dispose();
  }
});

test('FR-403.3 a JUnit report a check wrote is read per test, and its names are masked', async () => {
  const f = fixture();
  try {
    const head = f.commit('feature/x', 'main', { 'file.txt': 'x\n' }, 'feature work');
    const tip = f.commit('main', 'main', { 'other.txt': 'y\n' }, 'target work');
    const result = await f.run({
      head,
      targetTip: tip,
      checks: [
        check(
          'unit',
          `cat > "$NOVA_REPORT" <<XML
<?xml version="1.0" encoding="utf-8"?>
<testsuites>
  <testsuite name="FR-101.1 the reader">
    <testcase name="passes with $GH_TOKEN in its name"/>
    <testcase name="fails"><failure message="no"/></testcase>
    <testcase name="skips"><skipped/></testcase>
  </testsuite>
</testsuites>
XML`,
          { report: 'junit', env: ['GH_TOKEN'] },
        ),
      ],
    });

    const evidence = result.checks[0];
    assert.equal(evidence?.result, 'PASS');
    assert.equal(evidence?.tests?.format, 'junit');
    assert.equal(evidence?.tests?.problem, null);
    assert.deepEqual(
      evidence?.tests?.tests.map((entry) => [entry.name, entry.outcome]),
      [
        ['FR-101.1 the reader > passes with *** in its name', 'passed'],
        ['FR-101.1 the reader > fails', 'failed'],
        ['FR-101.1 the reader > skips', 'skipped'],
      ],
    );
    const stored = artifactOf(f, evidence, 'report');
    assert.equal(stored.includes(PLANTED_TOKEN), false, 'the stored report does not hold the value');
  } finally {
    f.dispose();
  }
});

test('FR-403.3 a go test report a check wrote is read per test, with its packages and names', async () => {
  const f = fixture();
  try {
    const head = f.commit('feature/x', 'main', { 'file.txt': 'x\n' }, 'feature work');
    const tip = f.commit('main', 'main', { 'other.txt': 'y\n' }, 'target work');
    const report = readFileSync(GO_REPORT, 'utf8');
    const result = await f.run({
      head,
      targetTip: tip,
      checks: [check('unit', `cat > "$NOVA_REPORT" <<'JSON'
${report}JSON
`, { report: 'go-test-json' })],
    });

    const tests = result.checks[0]?.tests;
    assert.equal(tests?.format, 'go-test-json');
    assert.deepEqual(tests?.failed_packages, ['fixture/broken']);
    const names = (tests?.tests ?? []).map((entry) => entry.name);
    assert.ok(names.includes('fixture/good > TestSpecs/FR-101.1_lists_ids'), 'the subtest keeps its Go name');
    assert.ok(names.includes('fixture/other > TestOther'), 'the other package is read too');
    assert.equal(tests?.tests.find((entry) => entry.name === 'fixture/other > TestOther')?.outcome, 'failed');
  } finally {
    f.dispose();
  }
});

test('a check that declared a report and wrote none is still decided by its exit code, and says so', async () => {
  const f = fixture();
  try {
    const head = f.commit('feature/x', 'main', { 'file.txt': 'x\n' }, 'feature work');
    const tip = f.commit('main', 'main', { 'other.txt': 'y\n' }, 'target work');
    const result = await f.run({
      head,
      targetTip: tip,
      checks: [check('unit', 'true', { report: 'junit' })],
    });

    const evidence = result.checks[0];
    // The report is not a verdict: exit 0 is still a pass, and the record says no test was read.
    assert.equal(evidence?.result, 'PASS');
    assert.deepEqual(evidence?.tests?.tests, []);
    assert.match(evidence?.tests?.problem ?? '', /wrote no report/);
    assert.match(evidence?.notes.join(' ') ?? '', /was not read whole/);
  } finally {
    f.dispose();
  }
});

test('a report cut short keeps the tests it named and records why it stopped', async () => {
  const f = fixture();
  try {
    const head = f.commit('feature/x', 'main', { 'file.txt': 'x\n' }, 'feature work');
    const tip = f.commit('main', 'main', { 'other.txt': 'y\n' }, 'target work');
    const result = await f.run({
      head,
      targetTip: tip,
      checks: [
        check('unit', `printf '%s' '<testsuite name="s"><testcase name="one"/><testcase name="tw' > "$NOVA_REPORT"`, {
          report: 'junit',
        }),
      ],
    });

    const evidence = result.checks[0];
    assert.equal(evidence?.result, 'PASS');
    assert.deepEqual(
      evidence?.tests?.tests.map((entry) => entry.name),
      ['s > one'],
    );
    assert.match(evidence?.tests?.problem ?? '', /cut short/);
  } finally {
    f.dispose();
  }
});

test('a declared value straddling the name bound is masked before the name is cut', async () => {
  const f = fixture();
  try {
    const head = f.commit('feature/x', 'main', { 'file.txt': 'x\n' }, 'feature work');
    const tip = f.commit('main', 'main', { 'other.txt': 'y\n' }, 'target work');
    // The value sits where the stored name is cut, so a name cut before masking would leak a
    // prefix of it.
    const command = [
      '{',
      `  printf '%s' '<testsuite name="s"><testcase name="${'a'.repeat(379)}'`,
      `  printf '%s' "$GH_TOKEN"`,
      `  printf '%s' '${'b'.repeat(2000)}"/></testsuite>'`,
      '} > "$NOVA_REPORT"',
    ].join('\n');
    const result = await f.run({
      head,
      targetTip: tip,
      checks: [check('unit', command, { report: 'junit', env: ['GH_TOKEN'] })],
    });

    const name = result.checks[0]?.tests?.tests[0]?.name ?? '';
    assert.ok(name.length <= 400, `the name is ${String(name.length)} characters`);
    assert.equal(name.includes(PLANTED_TOKEN.slice(0, 7)), false, 'no prefix of the value is stored');
    assert.match(name, /\*\*\*/);
  } finally {
    f.dispose();
  }
});

test('a declared value cut by the bound inside a suite name leaves no prefix in the stored name', async () => {
  const f = fixture();
  try {
    const head = f.commit('feature/x', 'main', { 'file.txt': 'x\n' }, 'feature work');
    const tip = f.commit('main', 'main', { 'other.txt': 'y\n' }, 'target work');
    const command = [
      '{',
      `  printf '%s' '<testsuite name="${'y'.repeat(385)}'`,
      `  printf '%s' "$GH_TOKEN"`,
      `  printf '%s' '"><testcase name="ok"/></testsuite>'`,
      '} > "$NOVA_REPORT"',
    ].join('\n');
    const result = await f.run({
      head,
      targetTip: tip,
      checks: [check('unit', command, { report: 'junit', env: ['GH_TOKEN'] })],
    });

    const entry = result.checks[0]?.tests?.tests[0];
    assert.equal((entry?.name ?? '').includes(PLANTED_TOKEN.slice(0, 5)), false, 'no prefix of the value is stored');
  } finally {
    f.dispose();
  }
});

test('a declared value that masking shrinks away is not left as a prefix at the raw cut', async () => {
  const f = fixture();
  try {
    const head = f.commit('feature/x', 'main', { 'file.txt': 'x\n' }, 'feature work');
    const tip = f.commit('main', 'main', { 'other.txt': 'y\n' }, 'target work');
    const copies = Math.floor(1024 / PLANTED_TOKEN.length);
    const command = [
      '{',
      `  printf '%s' '<testsuite name="s"><testcase name="'`,
      `  for i in $(seq 1 ${String(copies + 1)}); do printf '%s' "$GH_TOKEN"; done`,
      `  printf '%s' '"/></testsuite>'`,
      '} > "$NOVA_REPORT"',
    ].join('\n');
    const result = await f.run({
      head,
      targetTip: tip,
      checks: [check('unit', command, { report: 'junit', env: ['GH_TOKEN'] })],
    });

    const name = result.checks[0]?.tests?.tests[0]?.name ?? '';
    assert.equal(name.includes(PLANTED_TOKEN.slice(0, 5)), false, `a prefix of the value is stored: ${name.slice(-60)}`);
  } finally {
    f.dispose();
  }
});

test('a short declared value inside a longer one does not stretch the cut tail past its removal', async () => {
  const f = fixture();
  try {
    const head = f.commit('feature/x', 'main', { 'file.txt': 'x\n' }, 'feature work');
    const tip = f.commit('main', 'main', { 'other.txt': 'y\n' }, 'target work');
    f.env['LONG_VALUE'] = 'aQbQcQdQeQfQgQhQiQjQ';
    f.env['SHORT_VALUE'] = 'Q';
    const command = [
      '{',
      `  printf '%s' '<testsuite name="'`,
      `  for i in $(seq 1 50); do printf '%s' "$LONG_VALUE"; done`,
      `  printf '%s' 'zzzzz'`,
      `  printf '%s' "$LONG_VALUE"`,
      `  printf '%s' '"><testcase name="ok"/></testsuite>'`,
      '} > "$NOVA_REPORT"',
    ].join('\n');
    const result = await f.run({
      head,
      targetTip: tip,
      checks: [check('unit', command, { report: 'junit', env: ['LONG_VALUE', 'SHORT_VALUE'] })],
    });
    const name = result.checks[0]?.tests?.tests[0]?.name ?? '';
    assert.equal(name.includes('a***b'), false, `the start of the value is stored: ${name.slice(-60)}`);
  } finally {
    f.dispose();
  }
});

/** One check run straight, without a repository: what it keeps of its own output. */
function straight(f: Fixture, command: string, setup: string | null = null): Promise<CheckEvidence> {
  return runCheck({
    check: check('unit', command, setup === null ? {} : { setup }),
    worktree: f.root,
    outDir: f.root,
    reportPath: join(f.root, 'report.xml'),
    env: { PATH: process.env['PATH'] },
    secrets: [],
    graceMs: 100,
    limits: DEFAULT_LIMITS,
    blobs: f.blobs,
    now: Date.now,
  });
}

test('FR-403.1 the log keeps what a check wrote just before it exited, with many checks at once', async () => {
  const f = fixture();
  try {
    const results = await Promise.all(Array.from({ length: 60 }, () => straight(f, 'echo from-run', 'echo from-setup')));
    const short = results
      .map((entry) => artifactOf(f, entry, 'log'))
      .filter((log) => !log.includes('from-setup') || !log.includes('from-run'));
    assert.equal(short.length, 0, `${String(short.length)} of 60 logs lost output`);
  } finally {
    f.dispose();
  }
});

test('FR-403.1 a process that left the group and holds the output does not hold the check open', async () => {
  const f = fixture();
  try {
    const started = Date.now();
    const evidence = await straight(f, 'setsid sleep 20 & echo from-run');
    assert.equal(evidence.result, 'PASS');
    assert.ok(artifactOf(f, evidence, 'log').includes('from-run'));
    assert.ok(Date.now() - started < 10_000, 'the check ended without waiting for the process that left');
  } finally {
    f.dispose();
  }
});
