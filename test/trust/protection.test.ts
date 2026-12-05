import assert from 'node:assert/strict';
import { test } from 'node:test';
import { call } from '../fake/call.ts';
import type { RuleBody } from '../fake/fixtures.ts';
import { ADMINS_BYPASS, MESSAGES, PROTECTED, RULESET_STRICT, errorBody } from '../fake/fixtures.ts';
import type { Protection, RulesetInput } from '../fake/state.ts';
import { TOKEN, trustFixture } from './helpers.ts';

const BRANCH = 'develop';

/** A ruleset whose required checks name `contexts`, with the bypass GitHub would report. */
function ruleset(overrides: Partial<RulesetInput> = {}): RulesetInput {
  return { ...RULESET_STRICT, ...overrides };
}

/** The rule body GitHub lists for one ruleset's required status checks. */
function statusCheckRule(id: number, strict: boolean, contexts: readonly string[]): RuleBody {
  return {
    type: 'required_status_checks',
    ruleset_source_type: 'Repository',
    ruleset_source: 'acme/app',
    ruleset_id: id,
    parameters: {
      strict_required_status_checks_policy: strict,
      do_not_enforce_on_create: false,
      required_status_checks: contexts.map((context) => ({ context })),
    },
  };
}

const NOTHING_REQUIRED: Protection = { required_contexts: ['unit'], strict: true, enforce_admins: true };
const NOT_STRICT: Protection = { required_contexts: ['nova/verify'], strict: false, enforce_admins: true };

test('FR-610.1 a target whose classic protection requires nova/verify, is strict and holds admins is L1', async () => {
  const box = await trustFixture({ protection: PROTECTED });
  try {
    const trust = await box.read(BRANCH);
    assert.equal(trust.level, 'L1');
    assert.match(trust.reason, /classic protection/);
  } finally {
    box.close();
  }
});

test('FR-610.1 a target with no protection at all is L0 "not protected"', async () => {
  const box = await trustFixture();
  try {
    assert.deepEqual(await box.read(BRANCH), { level: 'L0', reason: 'not protected' });
  } finally {
    box.close();
  }
});

test('FR-610.1 classic protection that does not require nova/verify is L0 "nova/verify not required"', async () => {
  const box = await trustFixture({ protection: NOTHING_REQUIRED });
  try {
    assert.deepEqual(await box.read(BRANCH), { level: 'L0', reason: 'nova/verify not required' });
  } finally {
    box.close();
  }
});

test('FR-610.1 classic protection that turns status checks off altogether is L0 "nova/verify not required"', async () => {
  // GitHub leaves `required_status_checks` out of the answer when a branch has none.
  const box = await trustFixture({ protection: { ...NOTHING_REQUIRED, omit_status_checks: true } });
  try {
    const answer = await call(box.fake, `/repos/acme/app/branches/${BRANCH}/protection`, { token: TOKEN });
    assert.equal(answer.status, 200);
    assert.equal('required_status_checks' in (answer.json as Record<string, unknown>), false);
    assert.deepEqual(await box.read(BRANCH), { level: 'L0', reason: 'nova/verify not required' });
  } finally {
    box.close();
  }
});

test('FR-610.1 classic protection with no required checks does not stop a qualifying ruleset from making the target L1', async () => {
  const box = await trustFixture({
    protection: { required_contexts: [], strict: false, enforce_admins: true, omit_status_checks: true },
    rulesets: [ruleset()],
  });
  try {
    const answer = await call(box.fake, `/repos/acme/app/branches/${BRANCH}/protection`, { token: TOKEN });
    assert.equal('required_status_checks' in (answer.json as Record<string, unknown>), false);

    const trust = await box.read(BRANCH);
    assert.equal(trust.level, 'L1');
    assert.match(trust.reason, /ruleset/);
  } finally {
    box.close();
  }
});

test('FR-610.1 classic protection that lets the branch fall behind is L0 "not strict"', async () => {
  const box = await trustFixture({ protection: NOT_STRICT });
  try {
    assert.deepEqual(await box.read(BRANCH), { level: 'L0', reason: 'not strict' });
  } finally {
    box.close();
  }
});

test('FR-610.1 classic protection its admins can bypass is L0 "admins bypass"', async () => {
  const box = await trustFixture({ protection: ADMINS_BYPASS });
  try {
    assert.deepEqual(await box.read(BRANCH), { level: 'L0', reason: 'admins bypass' });
  } finally {
    box.close();
  }
});

test('FR-610.1 a ruleset-only target is L1 when the ruleset requires nova/verify, is strict and cannot be bypassed', async () => {
  const box = await trustFixture({ rulesets: [ruleset()] });
  try {
    const trust = await box.read(BRANCH);
    assert.equal(trust.level, 'L1');
    assert.match(trust.reason, new RegExp(`ruleset .*${RULESET_STRICT.id}`));
  } finally {
    box.close();
  }
});

test('FR-610.1 a ruleset that requires other checks is L0 "nova/verify not required"', async () => {
  const box = await trustFixture({ rulesets: [ruleset({ rules: [{ type: 'required_status_checks', strict: true, contexts: ['unit'], integration_id: null }] })] });
  try {
    assert.deepEqual(await box.read(BRANCH), { level: 'L0', reason: 'nova/verify not required' });
  } finally {
    box.close();
  }
});

test('FR-610.1 a ruleset that requires nova/verify of one app only is L0 "nova/verify not required"', async () => {
  const box = await trustFixture({
    rulesets: [
      ruleset({ rules: [{ type: 'required_status_checks', strict: true, contexts: ['nova/verify'], integration_id: 15368 }] }),
    ],
  });
  try {
    assert.deepEqual(await box.read(BRANCH), { level: 'L0', reason: 'nova/verify not required' });
  } finally {
    box.close();
  }
});

test('FR-610.1 a ruleset whose required checks are not strict is L0 "not strict"', async () => {
  const box = await trustFixture({
    rulesets: [ruleset({ rules: [{ type: 'required_status_checks', strict: false, contexts: ['nova/verify'], integration_id: null }] })],
  });
  try {
    assert.deepEqual(await box.read(BRANCH), { level: 'L0', reason: 'not strict' });
  } finally {
    box.close();
  }
});

for (const bypass of ['always', 'pull_requests_only'] as const) {
  test(`FR-610.1 a ruleset the account can bypass (${bypass}) is L0 "admins bypass"`, async () => {
    const box = await trustFixture({
      rulesets: [
        ruleset({
          bypass_actors: [{ actor_id: 1, actor_type: 'User', bypass_mode: 'always' }],
          current_user_can_bypass: bypass,
        }),
      ],
    });
    try {
      assert.deepEqual(await box.read(BRANCH), { level: 'L0', reason: 'admins bypass' });
    } finally {
      box.close();
    }
  });
}

test('FR-610.1 a ruleset that is not active does not protect the target', async () => {
  const box = await trustFixture({ rulesets: [ruleset({ enforcement: 'evaluate' })] });
  try {
    assert.equal((await box.read(BRANCH)).level, 'L0');
  } finally {
    box.close();
  }
});

test('FR-610.1 both classic protection and rulesets are read, and one good source is enough for L1', async () => {
  const withBoth = await trustFixture({ protection: NOT_STRICT, rulesets: [ruleset()] });
  try {
    assert.equal((await withBoth.read(BRANCH)).level, 'L1');
  } finally {
    withBoth.close();
  }

  // The same branch with the same ruleset and no classic protection reads the same way, so
  // the ruleset is what carried it: a second read proves nothing changed underneath.
  const rulesetOnly = await trustFixture({ rulesets: [ruleset()] });
  try {
    assert.equal((await rulesetOnly.read(BRANCH)).level, 'L1');
  } finally {
    rulesetOnly.close();
  }
});

test('FR-610.1 a classic protection that answers 403 is L0 "unreadable"', async () => {
  const box = await trustFixture({ protection: PROTECTED });
  try {
    box.fake.fail({
      match: `/branches/${BRANCH}/protection`,
      status: 403,
      body: errorBody('Resource not accessible by personal access token'),
    });
    const trust = await box.read(BRANCH);
    assert.equal(trust.level, 'L0');
    assert.match(trust.reason, /^unreadable \(.*403/);
  } finally {
    box.close();
  }
});

test('FR-610.1 rules that cannot be read (404) are L0 "unreadable", never L1 through classic protection alone', async () => {
  const box = await trustFixture({ protection: PROTECTED });
  try {
    box.fake.fail({ match: `/rules/branches/${BRANCH}`, status: 404, body: errorBody(MESSAGES.notFound) });
    const trust = await box.read(BRANCH);
    assert.equal(trust.level, 'L0');
    assert.match(trust.reason, /^unreadable \(/);
  } finally {
    box.close();
  }
});

test('FR-610.1 a ruleset whose bypass setting cannot be read is L0 "unreadable"', async () => {
  const box = await trustFixture({ rulesets: [ruleset()] });
  try {
    box.fake.fail({ match: `/rulesets/${RULESET_STRICT.id}`, status: 404, body: errorBody(MESSAGES.notFound) });
    const trust = await box.read(BRANCH);
    assert.equal(trust.level, 'L0');
    assert.match(trust.reason, /^unreadable \(/);
  } finally {
    box.close();
  }
});

test('FR-610.1 a classic protection whose required status checks are present but malformed is L0 "unreadable"', async () => {
  const box = await trustFixture({ protection: PROTECTED });
  try {
    box.fake.fail({
      match: `/branches/${BRANCH}/protection`,
      status: 200,
      body: {
        url: `${box.fake.url}/repos/acme/app/branches/${BRANCH}/protection`,
        enabled: true,
        required_status_checks: { strict: 'yes', contexts: ['nova/verify'] },
        enforce_admins: { url: '', enabled: true },
      },
    });
    const trust = await box.read(BRANCH);
    assert.equal(trust.level, 'L0');
    assert.match(trust.reason, /^unreadable \(/);
  } finally {
    box.close();
  }
});

test('FR-610.1 a network failure is L0 "unreadable"', async () => {
  const box = await trustFixture({ protection: PROTECTED });
  try {
    box.fake.fail({ match: `/branches/${BRANCH}/protection`, status: 0 });
    const trust = await box.read(BRANCH);
    assert.equal(trust.level, 'L0');
    assert.match(trust.reason, /^unreadable \(/);
  } finally {
    box.close();
  }
});

test('FR-610.1 an answer that is not JSON or not the shape GitHub sends is L0 "unreadable"', async () => {
  const notJson = await trustFixture({ protection: PROTECTED });
  try {
    notJson.fake.fail({ match: `/branches/${BRANCH}/protection`, status: 200, raw: 'not json at all' });
    const trust = await notJson.read(BRANCH);
    assert.equal(trust.level, 'L0');
    assert.match(trust.reason, /^unreadable \(/);
  } finally {
    notJson.close();
  }

  // A 200 whose body does not say whether admins are held cannot be read either.
  const wrongShape = await trustFixture({ protection: PROTECTED });
  try {
    wrongShape.fake.fail({ match: `/branches/${BRANCH}/protection`, status: 200, body: { enabled: true } });
    const trust = await wrongShape.read(BRANCH);
    assert.equal(trust.level, 'L0');
    assert.match(trust.reason, /^unreadable \(/);
  } finally {
    wrongShape.close();
  }
});

test('FR-610.1 a paginated rules list is read whole, and a later page that cannot be read is L0', async () => {
  const next = (url: string): Record<string, string> => ({ link: `<${url}>; rel="next"` });

  // Both pages together hold the rule: following the link is what makes this an L1 target.
  const whole = await trustFixture({ rulesets: [ruleset()] });
  try {
    whole.fake.fail({
      match: `/rules/branches/${BRANCH}`,
      status: 200,
      body: [
        {
          type: 'pull_request',
          ruleset_source_type: 'Repository',
          ruleset_source: 'acme/app',
          ruleset_id: RULESET_STRICT.id,
          parameters: { required_approving_review_count: 0 },
        } satisfies RuleBody,
      ],
      headers: next(`${whole.fake.url}/repos/acme/app/rules/branches/${BRANCH}?page=2`),
      times: 1,
    });
    whole.fake.fail({
      match: 'page=2',
      status: 200,
      body: [statusCheckRule(RULESET_STRICT.id, true, ['nova/verify'])],
    });
    assert.equal((await whole.read(BRANCH)).level, 'L1');
  } finally {
    whole.close();
  }

  // A page that cannot be read leaves the rule set unknown, so nothing may be L1.
  const partial = await trustFixture({ protection: PROTECTED, rulesets: [ruleset()] });
  try {
    partial.fake.fail({
      match: `/rules/branches/${BRANCH}`,
      status: 200,
      body: [],
      headers: next(`${partial.fake.url}/repos/acme/app/rules/branches/${BRANCH}?page=2`),
      times: 1,
    });
    partial.fake.fail({ match: 'page=2', status: 500, body: errorBody('Server Error') });
    const trust = await partial.read(BRANCH);
    assert.equal(trust.level, 'L0');
    assert.match(trust.reason, /^unreadable \(/);
  } finally {
    partial.close();
  }

  // A next link that leads off the API this build is allowed to call is not followed.
  const elsewhere = await trustFixture({ protection: PROTECTED });
  try {
    elsewhere.fake.fail({
      match: `/rules/branches/${BRANCH}`,
      status: 200,
      body: [],
      headers: next('https://api.github.com/repos/acme/app/rules/branches/develop?page=2'),
      times: 1,
    });
    const trust = await elsewhere.read(BRANCH);
    assert.equal(trust.level, 'L0');
    assert.match(trust.reason, /^unreadable \(/);
  } finally {
    elsewhere.close();
  }
});

test('FR-610.1 an account without admin cannot read classic protection, so the target is L0 "unreadable" without a call', async () => {
  const box = await trustFixture({ protection: PROTECTED });
  try {
    const trust = await box.read(BRANCH, { admin: false });
    assert.equal(trust.level, 'L0');
    assert.match(trust.reason, /^unreadable \(/);
    assert.match(trust.reason, /admin/);
    assert.deepEqual(box.fake.requests, []);
  } finally {
    box.close();
  }
});

test('FR-610.1 reading a target protection sends only reads to GitHub', async () => {
  const box = await trustFixture({ protection: PROTECTED, rulesets: [ruleset()] });
  try {
    await box.read(BRANCH);
    assert.ok(box.fake.requests.length >= 3, `expected protection, rules and ruleset reads, saw ${box.fake.requests.length}`);
    assert.deepEqual(
      [...new Set(box.fake.requests.map((request) => request.method))],
      ['GET'],
    );
    const paths = box.fake.requests.map((request) => request.path);
    assert.ok(paths.some((path) => path === `/repos/acme/app/branches/${BRANCH}/protection`), paths.join(', '));
    assert.ok(paths.some((path) => path.startsWith(`/repos/acme/app/rules/branches/${BRANCH}`)), paths.join(', '));
    assert.ok(paths.some((path) => path === `/repos/acme/app/rulesets/${RULESET_STRICT.id}`), paths.join(', '));
  } finally {
    box.close();
  }
});

test('FR-610.1 a refused token is read once more before the target reads as unreadable', async () => {
  const box = await trustFixture({ protection: PROTECTED });
  try {
    box.fake.fail({
      match: `/branches/${BRANCH}/protection`,
      status: 401,
      body: errorBody(MESSAGES.badCredentials),
      times: 1,
    });
    // `gh` still holds the token, so the second read answers and the target is L1: the first
    // answer is a token that may simply have been rotated, not a verdict about the branch.
    assert.equal((await box.read(BRANCH)).level, 'L1');
    const protection = box.fake.requests.filter((request) => request.path === `/repos/acme/app/branches/${BRANCH}/protection`);
    assert.equal(protection.length, 2);
  } finally {
    box.close();
  }

  // A refused token that `gh` cannot renew is unreadable rather than a level.
  const locked = await trustFixture({ protection: PROTECTED });
  try {
    locked.fake.fail({
      match: `/branches/${BRANCH}/protection`,
      status: 401,
      body: errorBody(MESSAGES.badCredentials),
    });
    const trust = await locked.read(BRANCH);
    assert.equal(trust.level, 'L0');
    assert.match(trust.reason, /^unreadable \(.*401/);
  } finally {
    locked.close();
  }
});
