/**
 * The status line and the merge refusal, run against GitHub itself, and the
 * foreign-status check that answers a line typed by hand.
 */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { STATUS_CHECKS } from './checks/status.ts';
import { openSuite } from './harness.ts';

const suite = await openSuite();

after(async () => {
  assert.deepEqual(await suite.close(), [], 'every branch, pull request and protection the file made is put back');
});

for (const check of STATUS_CHECKS) test(check.title, () => check.run(suite));
