import assert from 'node:assert/strict';
import { test } from 'node:test';
import { serveModule } from '../../src/cli/commands/serve.ts';
import { renderStatus } from '../../src/cli/commands/status.ts';
import { parseAllowedOrigins } from '../../src/ui/origin.ts';
import { buildStatus } from '../../src/service/status.ts';
import { openDatabase } from '../../src/store/db.ts';
import { serviceInfo } from '../service/helpers.ts';
import { countRows, PASSPHRASE, send, uiSandbox } from './helpers.ts';

const TAILNET = 'https://nova.example.ts.net:7477';

test('FR-804.5 a request naming an allowed origin is answered and its decision is taken, and no other host is', async () => {
  const ui = await uiSandbox({ allowedOrigins: [TAILNET] });
  try {
    // The page is reachable by the allowed host, which a proxy on this machine forwards.
    const page = await send(ui.port, '/decisions', { headers: { host: 'nova.example.ts.net:7477' } });
    assert.equal(page.status, 200, page.text);

    const stranger = await send(ui.port, '/decisions', { headers: { host: 'other.example.ts.net:7477' } });
    assert.equal(stranger.status, 403, 'a host that was not allowed is still refused');
    const lowerCase = await send(ui.port, '/decisions', { headers: { host: 'NOVA.EXAMPLE.TS.NET:7477' } });
    assert.equal(lowerCase.status, 200, 'host names compare without regard to case');

    const challenge = ui.prepare('test.probe', 'probe-subject');
    const path = `/decide/${challenge.challenge_id}`;
    const body = new URLSearchParams({ challenge_id: challenge.challenge_id, passphrase: PASSPHRASE }).toString();
    const post = (headers: Record<string, string>) =>
      send(ui.port, path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body });

    const refused: ReadonlyArray<readonly [string, Record<string, string>]> = [
      ['an allowed Host with the UI own Origin', { host: 'nova.example.ts.net:7477', origin: `http://127.0.0.1:${ui.port}` }],
      ['the own Host with an allowed Origin', { host: `127.0.0.1:${ui.port}`, origin: TAILNET }],
      ['an allowed Origin over plain http', { host: 'nova.example.ts.net:7477', origin: 'http://nova.example.ts.net:7477' }],
      ['an allowed Origin on another port', { host: 'nova.example.ts.net:7477', origin: 'https://nova.example.ts.net:7478' }],
      ['an Origin that was not allowed', { host: 'other.example.ts.net:7477', origin: 'https://other.example.ts.net:7477' }],
      ['an allowed page that says cross-site', { host: 'nova.example.ts.net:7477', origin: TAILNET, 'sec-fetch-site': 'cross-site' }],
    ];
    for (const [label, headers] of refused) {
      const answer = await post(headers);
      assert.equal(answer.status, 403, `${label} is refused:\n${answer.text}`);
    }
    assert.equal(countRows(ui.db, 'decisions'), 0, 'a refused request decides nothing');

    const taken = await post({ host: 'nova.example.ts.net:7477', origin: TAILNET, 'sec-fetch-site': 'same-origin' });
    assert.equal(taken.status, 200, taken.text);
    assert.equal(countRows(ui.db, 'decisions'), 1, 'the allowed origin decides with the passphrase');
  } finally {
    await ui.dispose();
  }
});

test('FR-804.5 nothing is allowed unless the owner said so, and the listener still binds 127.0.0.1 only', async () => {
  const ui = await uiSandbox();
  try {
    const page = await send(ui.port, '/decisions', { headers: { host: 'nova.example.ts.net:7477' } });
    assert.equal(page.status, 403, 'without --allow-origin only the own address is answered');
    const address = ui.listener.server.address();
    assert.ok(address !== null && typeof address !== 'string');
    assert.equal(address.address, '127.0.0.1', 'an allowed origin never widens the bind');
  } finally {
    await ui.dispose();
  }
});

test('FR-804.5 a value that is not a bare http or https origin is refused, naming the value', () => {
  assert.deepEqual([...parseAllowedOrigins([TAILNET, 'http://100.64.0.7:7477']).hosts].sort(), ['100.64.0.7:7477', 'nova.example.ts.net:7477']);
  for (const value of [
    'https://*.ts.net',
    'https://%2A.ts.net',
    'https://nova.example.ts.net:7477?',
    'https://nova.example.ts.net:7477#',
    'https://@nova.example.ts.net:7477',
    'https://nova.example.ts.net:7477/ui',
    'https://nova.example.ts.net:7477?x=1',
    'https://nova.example.ts.net:7477#top',
    'https://owner@nova.example.ts.net:7477',
    'ftp://nova.example.ts.net',
    'null',
    'nova.example.ts.net:7477',
    '',
  ]) {
    assert.throws(() => parseAllowedOrigins([value]), (error: Error) => error.message.includes(JSON.stringify(value)), `${JSON.stringify(value)} is refused`);
  }
});

test('FR-804.5 nova serve takes --allow-origin once per origin and stops at start on a bad one', async () => {
  const flag = serveModule.verbs[0]?.flags.find((candidate) => candidate.name === 'allow-origin');
  assert.ok(flag !== undefined, 'the flag is declared');
  assert.equal(flag.repeatable, true, 'one flag per origin');
  const run = serveModule.verbs[0]?.run;
  assert.ok(run !== undefined);
  const context = {
    env: {},
    cwd: '/',
    options: { json: false, repo: undefined },
    streams: { stdout: () => undefined, stderr: () => undefined },
    args: { positionals: [], has: () => false, get: () => undefined, getAll: (name: string) => (name === 'allow-origin' ? ['https://nova.example.ts.net:7477/x'] : []), int: () => undefined },
    command: 'serve',
  } as unknown as Parameters<typeof run>[0];
  await assert.rejects(async () => run(context), /--allow-origin "https:\/\/nova\.example\.ts\.net:7477\/x"/);
});

test('FR-804.5 an origin is stored in the form that is enforced', () => {
  assert.deepEqual([...parseAllowedOrigins(['HTTPS://Nova.Example.TS.net:443']).origins], ['https://nova.example.ts.net']);
});

test('FR-804.5 nova status lists the allowed origins', () => {
  const db = openDatabase(':memory:');
  try {
    const withOrigins = renderStatus(buildStatus(db, { ...serviceInfo(), settings: { ui_port: 7477, parallel: 2, notify: true, allowed_origins: [TAILNET] } }));
    assert.match(withOrigins, new RegExp(`allowed origins ${TAILNET.replace(/[.]/g, '\\.')}`));
    const without = renderStatus(buildStatus(db, { ...serviceInfo(), settings: { ui_port: 7477, parallel: 2, notify: true } }));
    assert.match(without, /allowed origins none/);
  } finally {
    db.close();
  }
});

test('NFR-03.3 an allowed origin vouches only for its own host: the Origin must match the Host it was sent with', async () => {
  const ui = await uiSandbox({ allowedOrigins: [TAILNET, 'https://second.example.ts.net:7477'] });
  try {
    const challenge = ui.prepare('test.probe', 'probe-subject');
    const answer = await send(ui.port, `/decide/${challenge.challenge_id}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', host: 'second.example.ts.net:7477', origin: TAILNET },
      body: new URLSearchParams({ challenge_id: challenge.challenge_id, passphrase: PASSPHRASE }).toString(),
    });
    assert.equal(answer.status, 403, 'one allowed origin cannot vouch for another allowed host');
    assert.equal(countRows(ui.db, 'decisions'), 0);
  } finally {
    await ui.dispose();
  }
});
