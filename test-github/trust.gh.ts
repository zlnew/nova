/**
 * The trust test, run against GitHub itself: a target is trusted at the level
 * GitHub's own protection earns it, read with the product's own trust rule.
 */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { TRUST_CHECKS } from './checks/trust.ts';
import { openSuite } from './harness.ts';

const suite = await openSuite();

after(async () => {
  assert.deepEqual(await suite.close(), [], 'every branch, ruleset and protection the file made is put back');
});

for (const check of TRUST_CHECKS) test(check.title, () => check.run(suite));
