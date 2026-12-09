/**
 * The access check, run against GitHub itself with two accounts, one of which has
 * no push right on the throwaway repository.
 */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { ACCESS_CHECKS } from './checks/access.ts';
import { openSuite } from './harness.ts';

const suite = await openSuite();

after(async () => {
  assert.deepEqual(await suite.close(), [], 'the file made nothing on GitHub to put back');
});

for (const check of ACCESS_CHECKS) test(check.title, () => check.run(suite));
