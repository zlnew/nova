import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CheckEvidence } from '../../src/runner/types.ts';
import { PLANTED_TOKEN, check, fixture, type Fixture } from './helpers.ts';

/** The bytes one artifact of a check was stored as. */
function artifactOf(f: Fixture, evidence: CheckEvidence | undefined, name: string): string {
  assert.ok(evidence !== undefined, 'the check ran');
  const artifact = evidence.artifacts.find((entry) => entry.name === name);
  assert.ok(artifact !== undefined, `the check stored its ${name}`);
  return Buffer.from(f.blobs.get(artifact.digest)).toString('utf8');
}

test('NFR-02.2 a check gets only its declared names, the four it needs, and NOVA_*', async () => {
  const f = fixture();
  try {
    f.env['DATABASE_URL'] = 'postgres://app@db/app';
    f.env['SOMETHING_ELSE'] = 'not for a check';
    const head = f.commit('feature/x', 'main', { 'file.txt': 'x\n' }, 'feature work');
    const tip = f.commit('main', 'main', { 'other.txt': 'y\n' }, 'target work');

    const result = await f.run({
      head,
      targetTip: tip,
      // The check itself proves the value arrived; the report shows the names it was given.
      checks: [
        check('unit', 'test "$DATABASE_URL" = "postgres://app@db/app" && env > "$NOVA_REPORT"', {
          env: ['DATABASE_URL'],
        }),
      ],
    });

    const report = artifactOf(f, result.checks[0], 'report');
    const names = report
      .split('\n')
      .filter((line) => line.includes('='))
      .map((line) => line.slice(0, line.indexOf('=')))
      .sort();

    // `PWD`, `SHLVL` and `_` are set by bash itself, not passed to it.
    assert.deepEqual(names, ['DATABASE_URL', 'HOME', 'LANG', 'NOVA_REPORT', 'NOVA_TEST', 'PATH', 'PWD', 'SHLVL', '_']);
    assert.equal(result.checks[0]?.result, 'PASS', 'the declared value reached the check');
    // A declared value is masked wherever it would be stored, the report included.
    assert.match(report, /^DATABASE_URL=\*\*\*$/m);
    assert.equal(report.includes(PLANTED_TOKEN), false, 'the token is not in the check environment');
    assert.equal(report.includes('not for a check'), false);
  } finally {
    f.dispose();
  }
});

test('NFR-02.2 the service environment of the machine is not passed on', async () => {
  const f = fixture();
  try {
    f.env['GIT_CONFIG_GLOBAL'] = '/somewhere/hostile';
    f.env['SSH_AUTH_SOCK'] = '/tmp/an-agent-socket';
    const head = f.commit('feature/x', 'main', { 'file.txt': 'x\n' }, 'feature work');
    const tip = f.commit('main', 'main', { 'other.txt': 'y\n' }, 'target work');

    const result = await f.run({
      head,
      targetTip: tip,
      checks: [check('unit', 'env > "$NOVA_REPORT"')],
    });

    const report = artifactOf(f, result.checks[0], 'report');
    assert.equal(report.includes('GIT_CONFIG_GLOBAL'), false);
    assert.equal(report.includes('an-agent-socket'), false);
  } finally {
    f.dispose();
  }
});

test('NFR-02.3 a declared value is replaced by *** in the stored output and report', async () => {
  const f = fixture();
  try {
    const secret = 'postgres://user:s3cr3t@db/app';
    f.env['DATABASE_URL'] = secret;
    const head = f.commit('feature/x', 'main', { 'file.txt': 'x\n' }, 'feature work');
    const tip = f.commit('main', 'main', { 'other.txt': 'y\n' }, 'target work');

    const result = await f.run({
      head,
      targetTip: tip,
      checks: [check('unit', `echo out=$DATABASE_URL; echo err=$DATABASE_URL >&2; echo report=$DATABASE_URL > "$NOVA_REPORT"`, {
        env: ['DATABASE_URL'],
      })],
    });

    const log = artifactOf(f, result.checks[0], 'log');
    const report = artifactOf(f, result.checks[0], 'report');
    assert.equal(log.includes('s3cr3t'), false, 'the log holds no part of the value');
    assert.match(log, /out=\*\*\*/);
    assert.match(log, /err=\*\*\*/);
    assert.equal(report.includes('s3cr3t'), false);
    assert.equal(report.trim(), 'report=***');
  } finally {
    f.dispose();
  }
});

test('NFR-02.3 a value split across two writes leaves nothing behind', async () => {
  const f = fixture();
  try {
    const secret = 'abcdefghijklmnop';
    f.env['DATABASE_URL'] = secret;
    const head = f.commit('feature/x', 'main', { 'file.txt': 'x\n' }, 'feature work');
    const tip = f.commit('main', 'main', { 'other.txt': 'y\n' }, 'target work');

    const result = await f.run({
      head,
      targetTip: tip,
      checks: [check('unit', "printf 'abcdefgh'; sleep 0.3; printf 'ijklmnop\\n'", { env: ['DATABASE_URL'] })],
    });

    const log = artifactOf(f, result.checks[0], 'log');
    assert.equal(log.includes('abcdefgh'), false, `the log was ${JSON.stringify(log)}`);
    assert.equal(log.trim(), '***');
  } finally {
    f.dispose();
  }
});

test('NFR-02.3 a value that is part of a longer value leaves no tail', async () => {
  const f = fixture();
  try {
    f.env['SHORT'] = 'abc';
    f.env['LONG'] = 'abcdef';
    const head = f.commit('feature/x', 'main', { 'file.txt': 'x\n' }, 'feature work');
    const tip = f.commit('main', 'main', { 'other.txt': 'y\n' }, 'target work');

    const result = await f.run({
      head,
      targetTip: tip,
      checks: [check('unit', 'echo abcdef; echo xabcdefx', { env: ['SHORT', 'LONG'] })],
    });

    const log = artifactOf(f, result.checks[0], 'log');
    assert.equal(log, '***\nx***x\n');
  } finally {
    f.dispose();
  }
});

test('NFR-02.3 a value cut by the output limit leaves no prefix of itself', async () => {
  const f = fixture();
  try {
    const secret = 'abcdefgh';
    f.env['DATABASE_URL'] = secret;
    const head = f.commit('feature/x', 'main', { 'file.txt': 'x\n' }, 'feature work');
    const tip = f.commit('main', 'main', { 'other.txt': 'y\n' }, 'target work');

    const result = await f.run({
      head,
      targetTip: tip,
      checks: [check('unit', 'printf "xxabcdefgh"', { env: ['DATABASE_URL'], timeout_seconds: 30 })],
      deps: { limits: { outputBytes: 8, reportBytes: 1024 } },
    });

    const log = artifactOf(f, result.checks[0], 'log');
    assert.equal(log, 'xx', `the log was ${JSON.stringify(log)}`);
  } finally {
    f.dispose();
  }
});
