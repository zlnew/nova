import assert from 'node:assert/strict';
import { test } from 'node:test';
import { call } from './call.ts';
import { sandbox } from './helpers.ts';
import type { ErrorBody, RepoBody } from './fixtures.ts';

test('a granted account reads the repository with its permissions', async (t) => {
  const { fake, owner } = await sandbox(t);

  const reply = await call(fake, '/repos/acme/widgets', { token: owner });
  assert.equal(reply.status, 200);
  const body = reply.json as RepoBody;
  assert.equal(body.full_name, 'acme/widgets');
  assert.equal(body.default_branch, 'develop');
  assert.equal(body.private, false);
  assert.deepEqual(body.permissions, { admin: true, maintain: true, push: true, triage: true, pull: true });
});

test('an account without rights reads a public repository and gets no permission', async (t) => {
  const { fake, outsider } = await sandbox(t);

  const reply = await call(fake, '/repos/acme/widgets', { token: outsider });
  assert.equal(reply.status, 200);
  const body = reply.json as RepoBody;
  assert.equal(body.permissions.admin, false);
  assert.equal(body.permissions.push, false);
  assert.equal(body.permissions.pull, true);
});

test('a private repository is not found by an account without rights', async (t) => {
  const { fake, owner, outsider } = await sandbox(t, { visibility: 'private' });

  assert.equal((await call(fake, '/repos/acme/widgets', { token: outsider })).status, 404);
  const granted = await call(fake, '/repos/acme/widgets', { token: owner });
  assert.equal(granted.status, 200);
  assert.equal((granted.json as RepoBody).private, true);
});

test('a request without a token or with an unknown token is refused', async (t) => {
  const { fake } = await sandbox(t);

  const anonymous = await call(fake, '/repos/acme/widgets');
  assert.equal(anonymous.status, 401);
  assert.equal((anonymous.json as ErrorBody).message, 'Bad credentials');

  const unknown = await call(fake, '/repos/acme/widgets', { token: 'token-nobody' });
  assert.equal(unknown.status, 401);
  assert.equal((unknown.json as ErrorBody).message, 'Bad credentials');
});

test('an unknown repository or path is not found', async (t) => {
  const { fake, owner } = await sandbox(t);

  const missingRepo = await call(fake, '/repos/acme/missing', { token: owner });
  assert.equal(missingRepo.status, 404);
  assert.equal((missingRepo.json as ErrorBody).message, 'Not Found');

  const missingPath = await call(fake, '/repos/acme/widgets/releases', { token: owner });
  assert.equal(missingPath.status, 404);
});

test('the rate limit counter rises per read and not on a 304', async (t) => {
  const { fake, owner, repo } = await sandbox(t);
  const pull = repo.pull({ head: 'feature/one' });
  const path = `/repos/acme/widgets/pulls/${pull.number}`;

  const first = await call(fake, path, { token: owner });
  assert.equal(first.status, 200);
  const used = Number(first.headers.get('x-ratelimit-used'));
  assert.equal(Number.isInteger(used), true);
  assert.equal(Number(first.headers.get('x-ratelimit-limit')), 5000);
  assert.equal(Number(first.headers.get('x-ratelimit-remaining')), 5000 - used);

  const second = await call(fake, path, { token: owner });
  assert.equal(Number(second.headers.get('x-ratelimit-used')), used + 1);

  const etag = first.headers.get('etag');
  assert.ok(etag !== null);
  const conditional = await call(fake, path, {
    token: owner,
    headers: { 'if-none-match': etag },
  });
  assert.equal(conditional.status, 304);
  assert.equal(conditional.text, '');
  assert.equal(Number(conditional.headers.get('x-ratelimit-used')), used + 1);
});

test('a body that is not JSON is refused as a bad request', async (t) => {
  const { fake, owner } = await sandbox(t);

  const malformed = await fetch(`${fake.url}/repos/acme/widgets/statuses/head-one`, {
    method: 'POST',
    headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' },
    body: '{not json',
  });
  assert.equal(malformed.status, 400);
  const body = (await malformed.json()) as ErrorBody;
  assert.equal(body.message, 'Problems parsing JSON');
});
