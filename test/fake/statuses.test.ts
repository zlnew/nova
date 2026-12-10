import assert from 'node:assert/strict';
import { test } from 'node:test';
import { call } from './call.ts';
import { sandbox } from './helpers.ts';
import type { CombinedBody, ErrorBody, StatusBody } from './fixtures.ts';

const STATES = ['error', 'failure', 'pending', 'success'] as const;

test('a description of 140 characters is accepted and 141 is refused', async (t) => {
  const { fake, owner } = await sandbox(t);
  const path = '/repos/acme/widgets/statuses/head-one';

  const accepted = await call(fake, path, {
    token: owner,
    body: { state: 'pending', context: 'nova/verify', description: 'x'.repeat(140) },
  });
  assert.equal(accepted.status, 201);
  assert.equal((accepted.json as StatusBody).description.length, 140);

  const refused = await call(fake, path, {
    token: owner,
    body: { state: 'pending', context: 'nova/verify', description: 'x'.repeat(141) },
  });
  assert.equal(refused.status, 422);
  const body = refused.json as ErrorBody;
  assert.equal(body.message, 'Validation Failed');
  assert.deepEqual(body.errors, [
    { resource: 'Status', code: 'custom', field: 'description', message: 'maximum is 140 characters' },
  ]);
});

test('the four states are stored and any other state is refused', async (t) => {
  const { fake, owner } = await sandbox(t);
  const path = '/repos/acme/widgets/statuses/head-one';

  for (const state of STATES) {
    const reply = await call(fake, path, { token: owner, body: { state, context: `check/${state}` } });
    assert.equal(reply.status, 201, state);
    assert.equal((reply.json as StatusBody).state, state);
  }

  const refused = await call(fake, path, { token: owner, body: { state: 'ok', context: 'nova/verify' } });
  assert.equal(refused.status, 422);
  const errors = (refused.json as ErrorBody).errors ?? [];
  assert.equal(errors.length, 1);
  assert.equal(errors[0]?.field, 'state');
});

test('a status records its context, description, creator and target url', async (t) => {
  const { fake, owner } = await sandbox(t);

  const reply = await call(fake, '/repos/acme/widgets/statuses/head-one', {
    token: owner,
    body: {
      state: 'success',
      context: 'nova/verify',
      description: 'verified at 12:00',
      target_url: 'https://nova.test/tasks/NV-1',
    },
  });
  assert.equal(reply.status, 201);
  const body = reply.json as StatusBody;
  assert.equal(body.context, 'nova/verify');
  assert.equal(body.description, 'verified at 12:00');
  assert.equal(body.target_url, 'https://nova.test/tasks/NV-1');
  assert.equal(body.creator.login, 'owner-one');
  assert.equal(typeof body.id, 'number');
  assert.equal(typeof body.created_at, 'string');
});

test('statuses read back newest first', async (t) => {
  const { fake, owner } = await sandbox(t);
  const path = '/repos/acme/widgets/statuses/head-one';

  await call(fake, path, { token: owner, body: { state: 'success', context: 'check/first' } });
  await call(fake, path, { token: owner, body: { state: 'pending', context: 'check/second' } });
  await call(fake, path, { token: owner, body: { state: 'failure', context: 'check/third' } });

  const reply = await call(fake, '/repos/acme/widgets/commits/head-one/statuses', { token: owner });
  assert.equal(reply.status, 200);
  const list = reply.json as StatusBody[];
  assert.deepEqual(
    list.map((entry) => entry.context),
    ['check/third', 'check/second', 'check/first'],
  );
  assert.equal(list[0]?.state, 'failure');
});

test('the combined state takes the newest status of each context', async (t) => {
  const { fake, owner } = await sandbox(t);
  const path = '/repos/acme/widgets/statuses/head-one';

  const combined = async (): Promise<string> => {
    const reply = await call(fake, '/repos/acme/widgets/commits/head-one/status', { token: owner });
    assert.equal(reply.status, 200);
    return (reply.json as CombinedBody).state;
  };

  assert.equal(await combined(), 'pending');

  await call(fake, path, { token: owner, body: { state: 'failure', context: 'nova/verify' } });
  assert.equal(await combined(), 'failure');

  await call(fake, path, { token: owner, body: { state: 'success', context: 'nova/verify' } });
  assert.equal(await combined(), 'success');

  await call(fake, path, { token: owner, body: { state: 'pending', context: 'check/other' } });
  assert.equal(await combined(), 'pending');

  await call(fake, path, { token: owner, body: { state: 'success', context: 'check/other' } });
  assert.equal(await combined(), 'success');

  await call(fake, path, { token: owner, body: { state: 'error', context: 'check/third' } });
  assert.equal(await combined(), 'failure');

  const reply = await call(fake, '/repos/acme/widgets/commits/head-one/status', { token: owner });
  assert.equal((reply.json as CombinedBody).total_count, 5);
});

test('a status list read repeats with 304 and costs no rate limit', async (t) => {
  const { fake, owner } = await sandbox(t);
  await call(fake, '/repos/acme/widgets/statuses/head-one', {
    token: owner,
    body: { state: 'pending', context: 'nova/verify' },
  });

  const first = await call(fake, '/repos/acme/widgets/commits/head-one/statuses', { token: owner });
  assert.equal(first.status, 200);
  const etag = first.headers.get('etag');
  assert.ok(etag !== null);
  const used = Number(first.headers.get('x-ratelimit-used'));

  const repeated = await call(fake, '/repos/acme/widgets/commits/head-one/statuses', {
    token: owner,
    headers: { 'if-none-match': etag },
  });
  assert.equal(repeated.status, 304);
  assert.equal(repeated.text, '');
  assert.equal(Number(repeated.headers.get('x-ratelimit-used')), used);

  await call(fake, '/repos/acme/widgets/statuses/head-one', {
    token: owner,
    body: { state: 'success', context: 'nova/verify' },
  });
  const changed = await call(fake, '/repos/acme/widgets/commits/head-one/statuses', {
    token: owner,
    headers: { 'if-none-match': etag },
  });
  assert.equal(changed.status, 200);
  assert.notEqual(changed.headers.get('etag'), etag);
});

test('a status for a sha the repository does not have is refused', async (t) => {
  const { fake, owner } = await sandbox(t);

  const reply = await call(fake, '/repos/acme/widgets/statuses/no-such-commit', {
    token: owner,
    body: { state: 'success', context: 'nova/verify' },
  });
  assert.equal(reply.status, 422);
  assert.equal((reply.json as ErrorBody).message, 'Validation Failed');
});

test('posting a status without push access is refused', async (t) => {
  const { fake, outsider } = await sandbox(t);

  const reply = await call(fake, '/repos/acme/widgets/statuses/head-one', {
    token: outsider,
    body: { state: 'success', context: 'nova/verify' },
  });
  assert.equal(reply.status, 403);
});

test('a status is accepted on a branch tip that was never recorded as a commit', async (t) => {
  const { fake, owner, repo } = await sandbox(t);
  repo.branch('topic', 'tip-only');

  const reply = await call(fake, '/repos/acme/widgets/statuses/tip-only', {
    token: owner,
    body: { state: 'success', context: 'nova/verify' },
  });
  assert.equal(reply.status, 201);
});
