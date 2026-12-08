/**
 * What GitHub does with a verified head: the landing tree of each merge method, a
 * head pushed straight onto a target, and the commit "update branch" makes.
 */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { LANDING_CHECKS } from './checks/landing.ts';
import { openSuite } from './harness.ts';

const suite = await openSuite();

after(async () => {
  assert.deepEqual(await suite.close(), [], 'every branch and pull request the file made is put back');
});

for (const check of LANDING_CHECKS) test(check.title, () => check.run(suite));
