/**
 * The suite's own wire, exercised end to end against a stand-in on this machine.
 *
 * Every check the suite makes against GitHub is run here against `fake-github.ts`, which answers
 * the API on the loopback interface and performs the git work in a bare repository the clone
 * fetches from. So the bodies really execute: the setup, each check's calls and every clean-up
 * call the files rely on, with the same code paths a run against GitHub takes.
 *
 * The last test reads the stand-in's log and asserts the URLs: every call of the suite goes below
 * `/repos/{owner}/{name}`, with the one rate-limit read outside it, and each method and path the
 * suite depends on is really asked for. A path that lost its repository prefix answers 404 against
 * GitHub, so this is the check that a run against a real repository would get past its setup.
 *
 * What the stand-in does not copy is listed in `fake-github.ts`: pagination, real rate windows,
 * more than one ETag shape, mergeability that has to settle, the review and restriction halves of
 * protection, and anything about a fork. No check asks for those, so the gap is a gap in what a
 * stand-in can prove, not in what the suite asserts.
 */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { ALL_CHECKS } from '../../test-github/checks/index.ts';
import { openSuite, type Suite } from '../../test-github/harness.ts';
import { fakeGitHub } from './fake-github.ts';

const OWNER = 'owner';
const NAME = 'gh-suite-wire';
const TOKEN = 'fixture-token-a';
const PREFIX = `/repos/${OWNER}/${NAME}`;

const stand = await fakeGitHub({ owner: OWNER, name: NAME, token: TOKEN });
const env: NodeJS.ProcessEnv = {
  ...process.env,
  NOVA_TEST: '1',
  NOVA_GH_LOOPBACK: '1',
  NOVA_GH_REPO: `${OWNER}/${NAME}`,
  NOVA_GH_API: stand.url,
  NOVA_GITHUB_API: stand.url,
  NOVA_GH_TOKEN: TOKEN,
  NOVA_GH_ACCOUNT: 'fixture-owner',
  NOVA_GH_ACCOUNT_B: 'fixture-other',
  NOVA_GH_GIT_REMOTE: stand.gitRemote,
};
const suite: Suite = await openSuite(env);

after(async () => {
  // The last test closes the run itself, so that the calls every clean-up makes are in the log
  // the URL assertion reads. This only closes what is left.
  await suite.close();
  await stand.close();
});

// The real suite names each check by its row id. Here the same bodies run against the stand-in, so
// the title says so and carries no id: a test that cites an id claims to prove that requirement.
for (const check of ALL_CHECKS) test(`the stand-in answers the check: ${check.title.replace(/^T-GH-\d+ /, '')}`, () => check.run(suite));

test('a second run against the same repository starts from the commit it already holds', async () => {
  const again = await openSuite(env);
  try {
    assert.equal(again.defaultBranch, 'main');
    assert.equal(again.seed, suite.seed, 'the seed is the commit the repository already had');
  } finally {
    assert.deepEqual(await again.close(), [], 'the second run made nothing to put back');
  }
});

/** One entry of the stand-in's log, split into what it was told and where. */
interface Call {
  readonly method: string;
  readonly path: string;
}

function calls(): Call[] {
  return stand.requests.map((entry) => {
    const space = entry.indexOf(' ');
    return { method: entry.slice(0, space), path: entry.slice(space + 1) };
  });
}

function asked(method: string, pattern: RegExp): boolean {
  return calls().some((call) => call.method === method && pattern.test(call.path));
}

test('the suite asks only for URLs that carry the repository prefix, every call it depends on is made, and it puts everything back', async () => {
  // Closing here, rather than in the last hook, puts every delete and restore in the log below.
  assert.deepEqual(await suite.close(), [], 'every branch, pull request and protection the run made is put back');

  const log = calls();
  assert.ok(log.length > 50, `the stand-in answered the whole run: ${String(log.length)} calls`);

  // The rule that keeps a run from 404ing between its setup and its first assertion: one call
  // sits outside the repository prefix, and it is the rate-limit read.
  for (const call of log) {
    if (call.path === '/rate_limit') continue;
    assert.ok(
      call.path === PREFIX || call.path.startsWith(`${PREFIX}/`),
      `${call.method} ${call.path} is outside ${PREFIX}`,
    );
  }
  assert.equal(log.filter((call) => call.path === '/rate_limit').length > 0, true, 'the rate limit is read outside the prefix');

  const head = /^\/repos\/owner\/gh-suite-wire\/git\/refs\/heads\/nova-ghs-[0-9a-f]+-.+$/;
  const branchRead = /^\/repos\/owner\/gh-suite-wire\/git\/ref\/heads\/nova-ghs-[0-9a-f]+-.+$/;
  const required: ReadonlyArray<{ readonly method: string; readonly pattern: RegExp; readonly what: string }> = [
    { method: 'GET', pattern: new RegExp(`^${PREFIX}$`), what: 'the repository itself' },
    { method: 'PUT', pattern: new RegExp(`^${PREFIX}/contents/README\\.md$`), what: 'the seed of an empty repository' },
    { method: 'GET', pattern: branchRead, what: 'a branch of its own read back' },
    { method: 'POST', pattern: new RegExp(`^${PREFIX}/git/refs$`), what: 'a branch of its own' },
    { method: 'PATCH', pattern: head, what: 'a commit moved onto its own branch' },
    { method: 'DELETE', pattern: head, what: 'a branch of its own removed' },
    { method: 'GET', pattern: new RegExp(`^${PREFIX}/git/commits/[0-9a-f]{40}$`), what: 'the tree of a commit' },
    { method: 'POST', pattern: new RegExp(`^${PREFIX}/git/commits$`), what: 'a commit made for a check' },
    { method: 'POST', pattern: new RegExp(`^${PREFIX}/git/trees$`), what: 'a tree made for a commit' },
    { method: 'POST', pattern: new RegExp(`^${PREFIX}/pulls$`), what: 'a pull request' },
    { method: 'GET', pattern: new RegExp(`^${PREFIX}/pulls/\\d+$`), what: 'a pull request read back' },
    { method: 'PATCH', pattern: new RegExp(`^${PREFIX}/pulls/\\d+$`), what: 'a pull request closed' },
    { method: 'PUT', pattern: new RegExp(`^${PREFIX}/pulls/\\d+/merge$`), what: 'a merge' },
    { method: 'PUT', pattern: new RegExp(`^${PREFIX}/pulls/\\d+/update-branch$`), what: 'an update of a branch' },
    { method: 'POST', pattern: new RegExp(`^${PREFIX}/statuses/[0-9a-f]{40}$`), what: 'a status posted' },
    { method: 'GET', pattern: new RegExp(`^${PREFIX}/commits/[0-9a-f]{40}/statuses$`), what: 'the statuses of a head' },
    { method: 'GET', pattern: new RegExp(`^${PREFIX}/branches/nova-ghs-.+/protection$`), what: 'classic protection read' },
    { method: 'PUT', pattern: new RegExp(`^${PREFIX}/branches/nova-ghs-.+/protection$`), what: 'classic protection set' },
    { method: 'DELETE', pattern: new RegExp(`^${PREFIX}/branches/nova-ghs-.+/protection$`), what: 'classic protection removed' },
    { method: 'POST', pattern: new RegExp(`^${PREFIX}/rulesets$`), what: 'a ruleset made' },
    { method: 'GET', pattern: new RegExp(`^${PREFIX}/rulesets/\\d+$`), what: 'a ruleset read back' },
    { method: 'DELETE', pattern: new RegExp(`^${PREFIX}/rulesets/\\d+$`), what: 'a ruleset removed' },
    { method: 'GET', pattern: new RegExp(`^${PREFIX}/rules/branches/nova-ghs-.+$`), what: 'the rules of a branch' },
    { method: 'GET', pattern: /^\/rate_limit$/, what: 'the rate limit' },
  ];
  for (const { method, pattern, what } of required) {
    assert.equal(asked(method, pattern), true, `${method} ${String(pattern)} was never asked for (${what})`);
  }
});
