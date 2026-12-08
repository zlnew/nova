import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { layoutOf } from '../../src/service/home.ts';
import { startService } from '../../src/service/server.ts';
import { countRows, nonLoopbackAddress, PASSPHRASE, sameOrigin, send, uiSandbox } from './helpers.ts';

test('FR-804.1 NFR-01.1 the UI listens on loopback only and refuses every other local address', async () => {
  const ui = await uiSandbox();
  try {
    const address = ui.listener.server.address();
    assert.ok(address !== null && typeof address === 'object', 'the listener is bound');
    assert.equal(address.address, '127.0.0.1', 'it binds the loopback address, not a wildcard');
    assert.ok(ui.port > 0);

    const challenge = ui.prepare('test.probe', 'probe-subject');
    const loopback = await ui.get(`/decide/${challenge.challenge_id}`);
    assert.equal(loopback.status, 200, 'the UI answers on 127.0.0.1');

    const elsewhere = nonLoopbackAddress();
    assert.ok(elsewhere !== undefined, 'NFR-01.1 needs a non-loopback address on the test host');
    await assert.rejects(
      send(ui.port, '/', { host: elsewhere }),
      (error: unknown) => (error as NodeJS.ErrnoException).code === 'ECONNREFUSED',
    );
  } finally {
    await ui.dispose();
  }
});

test('FR-804.1 the service starts the UI listener after its socket and stops it with itself', async () => {
  const home = mkdtempSync(join(tmpdir(), 'nova-ui-'));
  const service = await startService({ layout: layoutOf(home), version: '9.9.9', ui: { port: 0 } });
  try {
    assert.ok(service.ui !== undefined, 'the service started the UI it was asked for');
    assert.equal(service.ui.origin, `http://127.0.0.1:${service.ui.port}`);
    const answer = await send(service.ui.port, '/', { headers: { host: `127.0.0.1:${service.ui.port}` } });
    assert.equal(answer.status, 302, 'the root path sends a reader to the decision list');
    assert.equal(answer.headers['location'], '/decisions');
    assert.match(String(answer.headers['content-type']), /text\/html/);

    await service.close();
    await assert.rejects(
      send(service.ui.port, '/'),
      (error: unknown) => (error as NodeJS.ErrnoException).code === 'ECONNREFUSED',
      'the port answers nobody once the service stopped',
    );
  } finally {
    await service.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('the root path redirects to the decision list and answers every other way as a view does', async () => {
  const ui = await uiSandbox();
  try {
    const home = await ui.get('/');
    assert.equal(home.status, 302, 'the root path sends a reader to the list');
    assert.equal(home.headers['location'], '/decisions', 'and names the list it sends them to');
    assert.match(String(home.headers['content-type']), /text\/html/, 'the answer is still a page');
    assert.equal(home.headers['cache-control'], 'no-store', 'a redirect is as uncacheable as a page');

    const withQuery = await ui.get('/?state=READY');
    assert.equal(withQuery.status, 302, 'a query leaves the redirect where it is');
    assert.equal(withQuery.headers['location'], '/decisions');

    const head = await send(ui.port, '/', { method: 'HEAD', headers: sameOrigin(ui.port) });
    assert.equal(head.status, 302, 'a HEAD reads the redirect the same way');
    assert.equal(head.headers['location'], '/decisions');

    const posted = await ui.post('/', {});
    assert.equal(posted.status, 405, 'the root path takes no post, as no view does');
    assert.match(String(posted.headers['content-type']), /text\/html/);

    const foreign = await ui.get('/', { host: 'evil.example:80' });
    assert.equal(foreign.status, 403, 'the redirect passes the same host check as every other route');

    const unknown = await ui.get('/nowhere');
    assert.equal(unknown.status, 404, 'a path no view serves is still not found');
  } finally {
    await ui.dispose();
  }
});

test('FR-804.3 a UI decision needs a same-origin request, the page token and the passphrase', async () => {
  const ui = await uiSandbox();
  try {
    const challenge = ui.prepare('test.probe', 'probe-subject');
    const path = `/decide/${challenge.challenge_id}`;

    const page = await ui.get(path);
    assert.equal(page.status, 200);
    assert.match(String(page.headers['content-type']), /text\/html/);
    assert.match(page.text, /name="challenge_id"/, 'the form carries the per-page token');
    assert.match(page.text, new RegExp(`value="${challenge.challenge_id}"`));
    assert.match(page.text, new RegExp(challenge.digest), 'the page shows the digest it decides');
    assert.match(page.text, /type="password"/, 'the form asks for the passphrase');
    assert.match(page.text, /name="note"/, 'the form takes an optional note');

    const token = { challenge_id: challenge.challenge_id, passphrase: PASSPHRASE };

    const foreignOrigin = await ui.post(path, token, { origin: `http://127.0.0.1:1` });
    assert.equal(foreignOrigin.status, 403, 'a foreign Origin is refused');

    const noToken = await ui.post(path, { passphrase: PASSPHRASE });
    assert.equal(noToken.status, 403, 'a post without the page token is refused');

    const otherToken = await ui.post(path, { challenge_id: 'NOTTHECHALLENGE', passphrase: PASSPHRASE });
    assert.equal(otherToken.status, 403, 'a token that is not this page is refused');

    const noPassphrase = await ui.post(path, { challenge_id: challenge.challenge_id });
    assert.equal(noPassphrase.status, 403, 'a post without the passphrase is refused');

    const wrongPassphrase = await ui.post(path, { challenge_id: challenge.challenge_id, passphrase: 'not it' });
    assert.equal(wrongPassphrase.status, 403, 'a wrong passphrase is refused');

    assert.equal(countRows(ui.db, 'decisions'), 0, 'a refused decision records nothing');

    const recorded = await ui.post(path, { ...token, note: 'read it twice' });
    assert.equal(recorded.status, 200, recorded.text);
    assert.match(recorded.text, /decision/i);

    const decision = ui.db.prepare('SELECT kind, subject, route, note, shown_digest FROM decisions').get();
    assert.ok(decision !== undefined);
    assert.equal(decision['kind'], 'test.probe');
    assert.equal(decision['subject'], 'probe-subject');
    assert.equal(decision['route'], 'ui');
    assert.equal(decision['note'], 'read it twice');
    assert.equal(decision['shown_digest'], challenge.digest);

    const used = ui.db.prepare('SELECT used_at FROM challenges WHERE id = ?').get(challenge.challenge_id);
    assert.ok(used !== undefined);
    assert.ok(used['used_at'] !== null, 'the committed challenge is consumed');
  } finally {
    await ui.dispose();
  }
});

test('FR-804.3 a page for a challenge that is not open answers with nothing to decide', async () => {
  const ui = await uiSandbox();
  try {
    const unknown = await ui.get('/decide/NOSUCHCHALLENGE');
    assert.equal(unknown.status, 404);

    const challenge = ui.prepare('test.probe', 'probe-subject');
    await ui.post(`/decide/${challenge.challenge_id}`, {
      challenge_id: challenge.challenge_id,
      passphrase: PASSPHRASE,
    });
    const spent = await ui.get(`/decide/${challenge.challenge_id}`);
    assert.equal(spent.status, 410, 'a used challenge is not shown again');
  } finally {
    await ui.dispose();
  }
});
