/**
 * The safety rules of the real-GitHub suite, proved without reaching GitHub.
 *
 * The suite writes to a repository an owner has to approve, so the code that decides what it may
 * touch is covered by tests that need no host: a missing or private repository is refused rather
 * than skipped, only prefixed branches may be changed, what a file changed is put back whatever
 * happens to the test, a delete that answered "not there" is only accepted when it really is not
 * there, a credential never reaches a message, and every call has a time limit. The last test
 * here proves the suite cannot run by accident in the ordinary run: the file patterns the test
 * runner finds on its own match no `.gh.ts` file at all.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { globSync, readFileSync, readdirSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import {
  BRANCH_PREFIX,
  Cleanup,
  DEFAULT_API,
  REQUEST_TIMEOUT_MS,
  SUITE_MARK,
  SuiteRefusal,
  apiRequest,
  goneOrThrow,
  judgeRepo,
  publicMessage,
  requireOwnBranch,
  suiteConfig,
} from '../../test-github/harness.ts';

const ROOT = process.cwd();

/** One body the API answers a repository read with, before a test changes a field of it. */
function repoBody(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { name: `${SUITE_MARK}-repo`, private: false, size: 0, description: null, default_branch: '', ...over };
}

/** The environment of a stand-in run: every value it needs, and nothing that reaches GitHub. */
function standInEnv(over: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NOVA_TEST: '1',
    NOVA_GH_LOOPBACK: '1',
    NOVA_GH_REPO: 'owner/gh-suite-wire',
    NOVA_GH_API: 'http://127.0.0.1:9/',
    NOVA_GITHUB_API: 'http://127.0.0.1:9',
    NOVA_GH_TOKEN: 'fixture-token-a',
    NOVA_GH_GIT_REMOTE: '/tmp/stand-in/repo.git',
    ...over,
  };
}

/** The rule a refusal carries, when it is one. */
function refused(rule: string): (error: unknown) => boolean {
  return (error: unknown) => error instanceof SuiteRefusal && error.rule === rule;
}

test('the real-GitHub suite refuses a run it cannot prove anything under, and never skips one', () => {
  // Nothing named: a refusal, not a quiet pass with no tests.
  assert.throws(
    () => suiteConfig({}),
    (error: unknown) => refused('env')(error) && /NOVA_GH_REPO/.test((error as Error).message),
  );
  assert.throws(() => suiteConfig({ NOVA_GH_REPO: 'not a repository' }), refused('env'));
  // A test build refuses every GitHub call, so a run under one would prove nothing.
  assert.throws(
    () => suiteConfig({ NOVA_GH_REPO: 'owner/gh-suite-repo', NOVA_TEST: '1' }),
    (error: unknown) => refused('env')(error) && /NOVA_TEST/.test((error as Error).message),
  );

  const config = suiteConfig({ NOVA_GH_REPO: 'owner/gh-suite-repo', NOVA_GH_ACCOUNT: 'one' });
  assert.equal(config.owner, 'owner');
  assert.equal(config.name, 'gh-suite-repo');
  assert.equal(config.account, 'one');
  assert.equal(config.otherAccount, null);
  assert.equal(config.base, DEFAULT_API, 'a run against GitHub reaches the public API and nothing else');
  assert.equal(config.gitRemote, 'https://github.com/owner/gh-suite-repo.git');
  assert.equal(config.loopback, false);
  assert.equal(config.token, null, 'a token never comes from the environment');
  assert.equal(suiteConfig({ NOVA_GH_REPO: 'owner/throwaway-2' }).name, 'throwaway-2');
});

test('the real-GitHub suite sends a run against GitHub nowhere else, and a stand-in only with a fixture token', () => {
  // Nothing may point the real run, or its token, at another host.
  for (const key of ['NOVA_GH_API', 'NOVA_GITHUB_API', 'NOVA_GH_TOKEN', 'NOVA_GH_GIT_REMOTE']) {
    assert.throws(
      () => suiteConfig({ NOVA_GH_REPO: 'owner/gh-suite-repo', [key]: 'http://elsewhere.example' }),
      refused('env'),
      `${key} must not be usable on a run against GitHub`,
    );
  }

  // A stand-in run is a test build, on this machine, with a fixture token and a local clone.
  assert.throws(() => suiteConfig(standInEnv({ NOVA_TEST: '' })), refused('env'));
  assert.throws(() => suiteConfig(standInEnv({ NOVA_GH_API: 'https://api.github.com' })), refused('env'));
  assert.throws(() => suiteConfig(standInEnv({ NOVA_GH_API: 'http://192.0.2.10:9/' })), refused('env'));
  assert.throws(() => suiteConfig(standInEnv({ NOVA_GITHUB_API: 'http://127.0.0.1:10' })), refused('env'));
  assert.throws(() => suiteConfig(standInEnv({ NOVA_GH_TOKEN: '' })), refused('env'));
  assert.throws(() => suiteConfig(standInEnv({ NOVA_GH_TOKEN: `ghp_${'a'.repeat(30)}` })), refused('env'));
  assert.throws(() => suiteConfig(standInEnv({ NOVA_GH_GIT_REMOTE: '' })), refused('env'));
  assert.throws(() => suiteConfig(standInEnv({ NOVA_GH_GIT_REMOTE: 'https://github.com/owner/gh-suite-wire.git' })), refused('env'));

  const config = suiteConfig(standInEnv());
  assert.equal(config.loopback, true);
  assert.equal(config.base, 'http://127.0.0.1:9', 'the stand-in is where the run goes, and nowhere else');
  assert.equal(config.gitRemote, '/tmp/stand-in/repo.git');
  assert.equal(config.token, 'fixture-token-a');
  assert.equal(config.account, 'fixture-owner');
  assert.equal(config.otherAccount, 'fixture-other');
});

test('the real-GitHub suite refuses a repository that is not a public throwaway of its own', () => {
  const rules: Array<{ readonly over: Record<string, unknown>; readonly rule: string }> = [
    { over: { private: true }, rule: 'public' },
    { over: { name: 'nova' }, rule: 'name' },
    { over: { size: 4_096 }, rule: 'throwaway' },
    // Empty means GitHub says it holds nothing *and* names no branch: a repository with commits
    // has a default branch whether or not its size has caught up.
    { over: { size: 0, default_branch: 'main' }, rule: 'throwaway' },
  ];
  for (const { over, rule } of rules) {
    const judgement = judgeRepo(repoBody(over));
    assert.equal(judgement.ok, false, `a repository with ${JSON.stringify(over)} has to be refused`);
    assert.equal(judgement.ok ? '' : judgement.rule, rule);
  }

  // An empty repository is the one an owner creates for the run, and a marked one was made for it.
  assert.deepEqual(judgeRepo(repoBody()), { ok: true });
  assert.deepEqual(judgeRepo(repoBody({ size: 4_096, description: `the ${SUITE_MARK} throwaway` })), { ok: true });
  assert.deepEqual(judgeRepo(repoBody({ default_branch: 'main', description: `the ${SUITE_MARK} throwaway` })), { ok: true });
  // A body that is not a repository at all is not one to write to either.
  assert.equal(judgeRepo('nope').ok, false);
});

test('the real-GitHub suite changes only branches whose name carries its prefix', () => {
  for (const branch of ['main', 'develop', 'feature/one', 'refs/heads/nova-ghs-one', '']) {
    assert.throws(
      () => requireOwnBranch(branch),
      (error: unknown) => refused('name')(error),
      `${branch} is not a branch this suite made`,
    );
  }
  assert.equal(requireOwnBranch(`${BRANCH_PREFIX}0123ab-head`), undefined);
});

test('the real-GitHub suite puts back what it changed even when a test failed', async () => {
  const cleanup = new Cleanup();
  const order: string[] = [];
  cleanup.add('the branch it made', async () => {
    order.push('branch');
  });
  cleanup.add('the pull request it made', async () => {
    order.push('pull request');
    throw new Error(`closing failed for ghp_${'x'.repeat(30)}`);
  });

  const failures = await cleanup.runAll();
  assert.deepEqual(order, ['pull request', 'branch'], 'every restore runs, newest first');
  assert.equal(failures.length, 1, 'a restore that fails is reported, not swallowed');
  assert.match(failures[0] ?? '', /the pull request it made/);
  assert.equal((failures[0] ?? '').includes('ghp_'), false, 'a credential never reaches a report');
  assert.match(publicMessage('ghp_abcdefghijklmnopqrst'), /^\*\*\*$/);
  assert.equal(publicMessage('a4100b9c8d7e6f5a4b3c2d1e0f9a8b7c6d5e4f3a'), 'a4100b9c8d7e6f5a4b3c2d1e0f9a8b7c6d5e4f3a');
  assert.equal(cleanup.size, 0, 'nothing is restored twice');
});

test('a delete that answered "not there" is accepted only when the thing really is not there', async () => {
  // What a wrong URL looks like: the call answers 404, and the thing it meant is still there.
  await assert.rejects(
    goneOrThrow({ what: 'deleting the branch nova-ghs-x', status: 404, stillThere: async () => true }),
    /answered 404 and it is still there/,
  );
  // What an already-gone branch looks like: the call answers 404 and nothing is left behind it.
  assert.equal(await goneOrThrow({ what: 'deleting the branch nova-ghs-x', status: 404, stillThere: async () => false }), undefined);
});

test('the real-GitHub suite gives every call a time limit', async () => {
  assert.ok(REQUEST_TIMEOUT_MS > 0 && REQUEST_TIMEOUT_MS <= 60_000, 'the default limit is a limit');
  const server = createServer(() => {
    // The request is taken and never answered: only the client's own limit ends the wait.
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  try {
    const address = server.address() as AddressInfo | null;
    assert.notEqual(address, null);
    const base = `http://127.0.0.1:${String((address as AddressInfo).port)}`;
    const token = `ghp_${'a'.repeat(30)}`;
    const started = Date.now();
    await assert.rejects(
      apiRequest({ base, token, owner: 'owner', name: 'gh-suite-repo' }, 'GET', '/repos/owner/gh-suite-repo', undefined, 700),
      (error: unknown) => error instanceof Error && /did not answer within 700 ms/.test(error.message),
    );
    assert.ok(Date.now() - started < 10_000, 'the wait was the limit, not the host');
    await assert.rejects(
      apiRequest({ base, token, owner: 'owner', name: 'gh-suite-repo' }, 'GET', '/repos/owner/gh-suite-repo', undefined, 700),
      (error: unknown) => error instanceof Error && !error.message.includes(token),
    );
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

/**
 * The file patterns the test runner searches when it is given no path, as its own documentation
 * writes them: a test file is named `*.test.*`, `*-test.*`, `*_test.*` or `test-*.*`, or it sits
 * under a `test/` directory.
 */
const DEFAULT_PATTERNS: readonly string[] = [
  '**/*.test.?(c|m)js',
  '**/*-test.?(c|m)js',
  '**/*_test.?(c|m)js',
  '**/test-*.?(c|m)js',
  '**/test.?(c|m)js',
  '**/test/**/*.?(c|m)js',
  '**/*.test.?(c|m)ts',
  '**/*-test.?(c|m)ts',
  '**/*_test.?(c|m)ts',
  '**/test-*.?(c|m)ts',
  '**/test.?(c|m)ts',
  '**/test/**/*.?(c|m)ts',
];

test('plain npm test never runs a real-GitHub file', () => {
  // The runner skips `node_modules`, and so does this search, so both count the same files.
  const found = globSync([...DEFAULT_PATTERNS], { cwd: ROOT, exclude: ['**/node_modules/**'] }).map((path) =>
    relative(ROOT, resolve(ROOT, path)),
  );

  // The suite's files are there, so the assertion below is about them rather than about nothing.
  const suiteFiles = readdirSync(join(ROOT, 'test-github')).filter((file) => file.endsWith('.gh.ts'));
  assert.ok(suiteFiles.length >= 4, `the suite has files to run: ${suiteFiles.join(', ')}`);

  assert.ok(found.length > 100, `the default patterns match the ordinary suite: ${String(found.length)} files`);
  assert.equal(found.filter((path) => path.endsWith('.gh.ts')).length, 0, 'no .gh.ts file is matched');
  assert.equal(found.filter((path) => path.startsWith('test-github/')).length, 0, 'nothing under test-github/ is matched');
  assert.ok(found.includes('test/github-suite/guards.test.ts'), 'this file is matched, so the search is the one that runs');

  const scripts = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { scripts?: { test?: string } };
  assert.equal(scripts.scripts?.test, 'node --test', 'npm test gives the runner no path, so the patterns above decide');
});
