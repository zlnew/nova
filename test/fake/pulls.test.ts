import assert from 'node:assert/strict';
import { test } from 'node:test';
import { call } from './call.ts';
import { sandbox } from './helpers.ts';
import type { ErrorBody, PullBody } from './fixtures.ts';

const PULLS = '/repos/acme/widgets/pulls';

test('a pull request is created with its head, base and title', async (t) => {
  const { fake, owner } = await sandbox(t);

  const reply = await call(fake, PULLS, {
    token: owner,
    body: { title: 'NV-1 add the parser', head: 'feature/one', base: 'develop', body: 'Task: NV-1' },
  });
  assert.equal(reply.status, 201);
  const pull = reply.json as PullBody;
  assert.equal(pull.state, 'open');
  assert.equal(pull.merged, false);
  assert.equal(pull.merge_commit_sha, null);
  assert.equal(pull.title, 'NV-1 add the parser');
  assert.equal(pull.body, 'Task: NV-1');
  assert.deepEqual(pull.head, { ref: 'feature/one', sha: 'head-one', label: 'acme:feature/one' });
  assert.deepEqual(pull.base, { ref: 'develop', sha: 'base-one', label: 'acme:develop' });
  assert.equal(typeof pull.number, 'number');
});

test('a head may name its owner, and a pull request without a base is refused', async (t) => {
  const { fake, owner } = await sandbox(t);

  const without = await call(fake, PULLS, { token: owner, body: { title: 'adopt', head: 'acme:feature/one' } });
  assert.equal(without.status, 422);

  const reply = await call(fake, PULLS, { token: owner, body: { title: 'adopt', head: 'acme:feature/one', base: 'develop' } });
  assert.equal(reply.status, 201);
  const pull = reply.json as PullBody;
  assert.equal(pull.head.ref, 'feature/one');
  assert.equal(pull.base.ref, 'develop');
});

test('a pull request for a branch that does not exist is refused', async (t) => {
  const { fake, owner } = await sandbox(t);

  const reply = await call(fake, PULLS, { token: owner, body: { title: 'x', head: 'feature/missing' } });
  assert.equal(reply.status, 422);
  assert.equal((reply.json as ErrorBody).message, 'Validation Failed');
});

test('a pull request whose base branch does not exist is refused', async (t) => {
  const { fake, owner } = await sandbox(t);

  const reply = await call(fake, PULLS, { token: owner, body: { title: 'x', head: 'feature/one', base: 'release' } });
  assert.equal(reply.status, 422);
  assert.equal((reply.json as ErrorBody).message, 'Validation Failed');
});

test('a head with nothing ahead of its base is refused', async (t) => {
  const { fake, owner, repo } = await sandbox(t);
  repo.branch('copy', 'base-one');

  const reply = await call(fake, PULLS, { token: owner, body: { title: 'x', head: 'copy', base: 'develop' } });
  assert.equal(reply.status, 422);
  assert.equal((reply.json as ErrorBody).message, 'Validation Failed');
});

test('a second open pull request for the same head and base is refused', async (t) => {
  const { fake, owner } = await sandbox(t);
  assert.equal((await call(fake, PULLS, { token: owner, body: { title: 'one', head: 'feature/one', base: 'develop' } })).status, 201);

  const again = await call(fake, PULLS, { token: owner, body: { title: 'two', head: 'acme:feature/one', base: 'develop' } });
  assert.equal(again.status, 422);
  assert.equal((again.json as ErrorBody).message, 'Validation Failed');
});

test('open pull requests are listed by head, base and state', async (t) => {
  const { fake, owner, repo } = await sandbox(t);
  const first = repo.pull({ head: 'feature/one', title: 'first' });
  repo.branch('feature/two', 'head-two');
  const second = repo.pull({ head: 'feature/two', base: 'develop', title: 'second' });
  repo.branch('release', 'release-tip');
  repo.pull({ head: 'feature/one', base: 'release', title: 'elsewhere' });

  const byHead = await call(fake, `${PULLS}?head=acme:feature%2Fone&base=develop&state=open`, { token: owner });
  assert.equal(byHead.status, 200);
  const listed = byHead.json as PullBody[];
  assert.deepEqual(
    listed.map((pull) => pull.number),
    [first.number],
  );

  const all = await call(fake, `${PULLS}?state=all`, { token: owner });
  assert.equal(all.status, 200);
  assert.deepEqual(
    (all.json as PullBody[]).map((pull) => pull.number),
    [first.number, second.number, repo.pulls[2]?.number],
  );

  const byBase = await call(fake, `${PULLS}?base=release`, { token: owner });
  assert.deepEqual(
    (byBase.json as PullBody[]).map((pull) => pull.title),
    ['elsewhere'],
  );
});

test('a title, a body and a close are patched, and a closed pull leaves the open list', async (t) => {
  const { fake, owner, repo } = await sandbox(t);
  const pull = repo.pull({ head: 'feature/one', title: 'before' });
  const path = `${PULLS}/${pull.number}`;

  const patched = await call(fake, path, {
    token: owner,
    method: 'PATCH',
    body: { title: 'after', body: 'replaced' },
  });
  assert.equal(patched.status, 200);
  const updated = patched.json as PullBody;
  assert.equal(updated.title, 'after');
  assert.equal(updated.body, 'replaced');

  const closed = await call(fake, path, { token: owner, method: 'PATCH', body: { state: 'closed' } });
  assert.equal(closed.status, 200);
  assert.equal((closed.json as PullBody).state, 'closed');
  assert.equal((closed.json as PullBody).merged, false);

  const open = await call(fake, `${PULLS}?state=open`, { token: owner });
  assert.deepEqual(open.json, []);
});

test('a pull request read repeats with 304 and changes after an update', async (t) => {
  const { fake, owner, repo } = await sandbox(t);
  const pull = repo.pull({ head: 'feature/one' });
  const path = `${PULLS}/${pull.number}`;

  const first = await call(fake, path, { token: owner });
  assert.equal(first.status, 200);
  const etag = first.headers.get('etag');
  assert.ok(etag !== null);

  const repeated = await call(fake, path, { token: owner, headers: { 'if-none-match': etag } });
  assert.equal(repeated.status, 304);
  assert.equal(repeated.text, '');

  await call(fake, path, { token: owner, method: 'PATCH', body: { title: 'changed' } });
  const after = await call(fake, path, { token: owner, headers: { 'if-none-match': etag } });
  assert.equal(after.status, 200);
  assert.equal((after.json as PullBody).title, 'changed');
});

test('an unknown pull request is not found', async (t) => {
  const { fake, owner } = await sandbox(t);

  const reply = await call(fake, `${PULLS}/99`, { token: owner });
  assert.equal(reply.status, 404);
  assert.equal((reply.json as ErrorBody).message, 'Not Found');
});

test('creating, patching or merging a pull request without push access is refused', async (t) => {
  const { fake, outsider, repo } = await sandbox(t);
  const pull = repo.pull({ head: 'feature/one' });

  assert.equal((await call(fake, PULLS, { token: outsider, body: { title: 'x', head: 'feature/one' } })).status, 403);
  assert.equal(
    (await call(fake, `${PULLS}/${pull.number}`, { token: outsider, method: 'PATCH', body: { title: 'x' } })).status,
    403,
  );
  assert.equal(
    (await call(fake, `${PULLS}/${pull.number}/merge`, { token: outsider, method: 'PUT', body: {} })).status,
    403,
  );
});
