import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DESCRIPTION_LIMIT, anchorOf, descriptionOf, statusOf, textBeforeAnchor } from '../../src/publish/description.ts';

const HASH = 'a'.repeat(64);

test('FR-603.1 the status state of a managed pull request follows the contract table', () => {
  assert.deepEqual(statusOf('queued'), { state: 'pending', start: 'queued' });
  assert.deepEqual(statusOf('verifying'), { state: 'pending', start: 'verifying' });
  assert.deepEqual(statusOf('needs_approval'), { state: 'pending', start: 'needs approval' });
  assert.deepEqual(statusOf('review'), { state: 'pending', start: 'awaiting owner review' });
  assert.deepEqual(statusOf('verified'), { state: 'success', start: 'verified' });
  assert.deepEqual(statusOf('verified', { waived: 2 }), { state: 'success', start: 'verified (2 waived)' });
  assert.deepEqual(statusOf('changes_requested'), { state: 'failure', start: 'changes_requested' });
  assert.deepEqual(statusOf('blocked'), { state: 'failure', start: 'blocked' });
  assert.deepEqual(statusOf('failed'), { state: 'failure', start: 'failed' });
});

test('FR-603.1 a merged or closed pull request carries no status of its own', () => {
  assert.equal(statusOf('closed'), null);
  assert.equal(statusOf('merged'), null);
  assert.equal(statusOf('cancelled'), null);
});

test('FR-603.1 a description names the trust level, the state and the chain anchor', () => {
  const text = descriptionOf({ trust: 'L1', start: 'queued', seq: 12, hash: HASH });
  assert.equal(text, 'L1 queued #12:aaaaaaaaaaaa');
  assert.deepEqual(anchorOf(text), { seq: 12, hash: HASH.slice(0, 12) });
  assert.equal(textBeforeAnchor(text), 'L1 queued');
});

test('FR-603.1 a long description is cut at 140 characters and keeps its whole anchor', () => {
  const text = descriptionOf({ trust: 'L0', start: `verifying: ${'x'.repeat(400)}`, seq: 7, hash: HASH });
  assert.equal(text.length, DESCRIPTION_LIMIT);
  assert.match(text, /^L0 verifying: x+ #7:aaaaaaaaaaaa$/);
  assert.equal(anchorOf(text)?.seq, 7);
  assert.equal(textBeforeAnchor(text).length, DESCRIPTION_LIMIT - ' #7:aaaaaaaaaaaa'.length);
});

test('FR-603.1 the anchor is the newest chain event, so a longer seq makes a longer description', () => {
  const short = descriptionOf({ trust: 'L0', start: 'queued', seq: 1, hash: HASH });
  const long = descriptionOf({ trust: 'L0', start: 'queued', seq: 123456, hash: HASH });
  assert.equal(short, 'L0 queued #1:aaaaaaaaaaaa');
  assert.equal(long, 'L0 queued #123456:aaaaaaaaaaaa');
});
