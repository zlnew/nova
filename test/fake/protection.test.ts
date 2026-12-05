import assert from 'node:assert/strict';
import { test } from 'node:test';
import { call } from './call.ts';
import { sandbox } from './helpers.ts';
import type { BranchBody, ErrorBody, ProtectionBody, RuleBody, RulesetBody } from './fixtures.ts';
import { ADMINS_BYPASS, PROTECTED, RULESET_STRICT } from './fixtures.ts';

const BRANCH = '/repos/acme/widgets/branches/develop';

test('an unprotected branch is not protected and refuses classic protection', async (t) => {
  const { fake, owner } = await sandbox(t);

  const summary = await call(fake, BRANCH, { token: owner });
  assert.equal(summary.status, 200);
  const branch = summary.json as BranchBody;
  assert.equal(branch.name, 'develop');
  assert.equal(branch.commit.sha, 'base-one');
  assert.equal(branch.protected, false);
  assert.equal(branch.protection.enabled, false);
  assert.deepEqual(branch.protection.required_status_checks.contexts, []);

  const protection = await call(fake, `${BRANCH}/protection`, { token: owner });
  assert.equal(protection.status, 404);
  assert.equal((protection.json as ErrorBody).message, 'Branch not protected');

  const rules = await call(fake, '/repos/acme/widgets/rules/branches/develop', { token: owner });
  assert.equal(rules.status, 200);
  assert.deepEqual(rules.json, []);
});

test('an unknown branch is not found', async (t) => {
  const { fake, owner } = await sandbox(t);

  assert.equal((await call(fake, '/repos/acme/widgets/branches/missing', { token: owner })).status, 404);
  assert.equal((await call(fake, '/repos/acme/widgets/branches/missing/protection', { token: owner })).status, 404);
});

test('classic protection is readable with its strictness and admin enforcement', async (t) => {
  const { fake, owner } = await sandbox(t, { protection: PROTECTED });

  const summary = await call(fake, BRANCH, { token: owner });
  const branch = summary.json as BranchBody;
  assert.equal(branch.protected, true);
  assert.equal(branch.protection.enabled, true);
  assert.equal(branch.protection.required_status_checks.enforcement_level, 'everyone');
  assert.deepEqual(branch.protection.required_status_checks.contexts, ['nova/verify']);

  const reply = await call(fake, `${BRANCH}/protection`, { token: owner });
  assert.equal(reply.status, 200);
  const protection = reply.json as ProtectionBody;
  assert.equal(protection.enabled, true);
  assert.equal(protection.required_status_checks.strict, true);
  assert.deepEqual(protection.required_status_checks.contexts, ['nova/verify']);
  assert.deepEqual(protection.required_status_checks.checks, [{ context: 'nova/verify', app_id: null }]);
  assert.equal(protection.enforce_admins.enabled, true);
});

test('classic protection without admin enforcement names the other level', async (t) => {
  const { fake, owner } = await sandbox(t, { protection: ADMINS_BYPASS });

  const branch = (await call(fake, BRANCH, { token: owner })).json as BranchBody;
  assert.equal(branch.protection.required_status_checks.enforcement_level, 'non_admins');
  const protection = (await call(fake, `${BRANCH}/protection`, { token: owner })).json as ProtectionBody;
  assert.equal(protection.enforce_admins.enabled, false);
});

test('classic protection is hidden from an account without admin', async (t) => {
  const { fake, outsider } = await sandbox(t, { protection: PROTECTED });

  assert.equal((await call(fake, BRANCH, { token: outsider })).status, 200);
  const protection = await call(fake, `${BRANCH}/protection`, { token: outsider });
  assert.equal(protection.status, 404);
  assert.equal((protection.json as ErrorBody).message, 'Branch not protected');
});

test('a ruleset-only branch is protected without classic protection', async (t) => {
  const { fake, owner } = await sandbox(t, { ruleset: RULESET_STRICT });

  const branch = (await call(fake, BRANCH, { token: owner })).json as BranchBody;
  assert.equal(branch.protected, true);
  assert.equal(branch.protection.enabled, false);

  const protection = await call(fake, `${BRANCH}/protection`, { token: owner });
  assert.equal(protection.status, 404);
  assert.equal((protection.json as ErrorBody).message, 'Branch not protected');

  const rules = await call(fake, '/repos/acme/widgets/rules/branches/develop', { token: owner });
  assert.equal(rules.status, 200);
  const listed = rules.json as RuleBody[];
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.type, 'required_status_checks');
  assert.equal(listed[0]?.ruleset_id, RULESET_STRICT.id);
  assert.equal(listed[0]?.ruleset_source, 'acme/widgets');
  assert.equal(listed[0]?.parameters.strict_required_status_checks_policy, true);
  assert.deepEqual(listed[0]?.parameters.required_status_checks, [{ context: 'nova/verify' }]);
});

test('a ruleset is readable with its bypass settings', async (t) => {
  const { fake, owner } = await sandbox(t, { ruleset: RULESET_STRICT });

  const reply = await call(fake, `/repos/acme/widgets/rulesets/${RULESET_STRICT.id}`, { token: owner });
  assert.equal(reply.status, 200);
  const ruleset = reply.json as RulesetBody;
  assert.equal(ruleset.id, RULESET_STRICT.id);
  assert.equal(ruleset.target, 'branch');
  assert.equal(ruleset.enforcement, 'active');
  assert.deepEqual(ruleset.conditions.ref_name.include, ['refs/heads/develop']);
  assert.deepEqual(ruleset.bypass_actors, []);
  assert.equal(ruleset.current_user_can_bypass, 'never');
  assert.equal(ruleset.rules[0]?.type, 'required_status_checks');
  assert.equal(ruleset.source, 'acme/widgets');
});

test('an unknown ruleset is not found', async (t) => {
  const { fake, owner } = await sandbox(t);

  assert.equal((await call(fake, '/repos/acme/widgets/rulesets/42', { token: owner })).status, 404);
});

test('rules apply only to the branches they include, and a disabled one applies to none', async (t) => {
  const { fake, owner, repo } = await sandbox(t, { ruleset: RULESET_STRICT });
  repo.ruleset({
    id: RULESET_STRICT.id + 1,
    name: 'main only',
    include: ['~ALL'],
    exclude: ['refs/heads/develop'],
    enforcement: 'disabled',
    rules: RULESET_STRICT.rules,
  });

  const other = await call(fake, '/repos/acme/widgets/rules/branches/main', { token: owner });
  assert.deepEqual(other.json, []);

  repo.ruleset({
    id: RULESET_STRICT.id + 2,
    name: 'main only, active',
    include: ['refs/heads/main'],
    rules: RULESET_STRICT.rules,
  });
  const main = await call(fake, '/repos/acme/widgets/rules/branches/main', { token: owner });
  assert.equal((main.json as RuleBody[]).length, 1);
  const develop = await call(fake, '/repos/acme/widgets/rules/branches/develop', { token: owner });
  assert.deepEqual(
    (develop.json as RuleBody[]).map((rule) => rule.ruleset_id),
    [RULESET_STRICT.id],
  );
});

test('a pull request rule is listed beside the status check rule', async (t) => {
  const { fake, owner, repo } = await sandbox(t);
  repo.ruleset({
    id: 11,
    name: 'reviewed and verified',
    include: ['refs/heads/develop'],
    rules: [
      { type: 'required_status_checks', strict: true, contexts: ['nova/verify'], integration_id: null },
      { type: 'pull_request', approvals: 0 },
    ],
  });

  const rules = (await call(fake, '/repos/acme/widgets/rules/branches/develop', { token: owner })).json as RuleBody[];
  assert.deepEqual(
    rules.map((rule) => rule.type),
    ['required_status_checks', 'pull_request'],
  );
  const pullRule = rules[1]?.parameters;
  assert.equal(pullRule?.required_approving_review_count, 0);
});
