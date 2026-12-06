import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { createApiServer } from '../../src/service/http.ts';
import { createOpRegistry, type OpRegistry } from '../../src/service/ops.ts';
import { internalError, refusedError, usageError } from '../../src/core/errors.ts';
import { CLIENT_HEADERS, listenOnSocket, rawRequest, testContext, type TestContext } from './helpers.ts';

describe('service/transport', () => {
  let ops: OpRegistry;
  let fixture: TestContext;
  let socket = '';
  let dispose = (): void => {};

  before(async () => {
    ops = createOpRegistry({
      'demo.echo': (request) => ({
        op: request.op,
        client: request.client,
        version: request.version,
        body: request.body ?? null,
      }),
      'demo.refuse': () => {
        throw refusedError('the rule refuses this', 'run "nova status" to see why');
      },
      'demo.usage': () => {
        throw usageError('missing argument for demo.usage', 'pass --key <value>');
      },
      'demo.crash': () => {
        throw internalError('the database went away');
      },
      'demo.throw': () => {
        throw new Error('a bug nobody caught');
      },
    });

    fixture = testContext();
    const server = createApiServer({ ops, context: fixture.context });
    const listening = await listenOnSocket(server);
    socket = listening.socket;
    dispose = listening.dispose;
  });

  after(() => {
    dispose();
    fixture.close();
  });

  test('an op answers 200 with the success envelope and names its client', async () => {
    const response = await rawRequest(socket, '/v1/demo.echo', {
      headers: CLIENT_HEADERS,
      body: JSON.stringify({ hello: 'world' }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(response.json, {
      ok: true,
      data: { op: 'demo.echo', client: 'cli', version: '9.9.9', body: { hello: 'world' } },
    });
  });

  test('the MCP client mark reaches the op unchanged', async () => {
    const response = await rawRequest(socket, '/v1/demo.echo', {
      headers: { ...CLIENT_HEADERS, 'x-nova-client': 'mcp' },
      body: '{}',
    });
    assert.equal(response.status, 200);
    assert.equal((response.json as { data: { client: string } }).data.client, 'mcp');
  });

  test('an op without a body sees a null body', async () => {
    const response = await rawRequest(socket, '/v1/demo.echo', { headers: CLIENT_HEADERS });
    assert.equal(response.status, 200);
    assert.equal((response.json as { data: { body: unknown } }).data.body, null);
  });

  test('a request without the client mark is a malformed request', async () => {
    const response = await rawRequest(socket, '/v1/demo.echo', {
      headers: { 'x-nova-version': '9.9.9' },
      body: '{}',
    });
    assert.equal(response.status, 400);
    const body = response.json as { ok: boolean; error: { code: string; message: string; hint?: string } };
    assert.equal(body.ok, false);
    assert.equal(body.error.code, 'USAGE');
    assert.match(body.error.message, /X-Nova-Client/);
  });

  test('a client mark outside cli and mcp is a malformed request', async () => {
    const response = await rawRequest(socket, '/v1/demo.echo', {
      headers: { ...CLIENT_HEADERS, 'x-nova-client': 'curl' },
      body: '{}',
    });
    assert.equal(response.status, 400);
    assert.equal((response.json as { error: { code: string } }).error.code, 'USAGE');
  });

  test('a request without the protocol version is a malformed request', async () => {
    const response = await rawRequest(socket, '/v1/demo.echo', {
      headers: { 'x-nova-client': 'cli' },
      body: '{}',
    });
    assert.equal(response.status, 400);
    assert.match((response.json as { error: { message: string } }).error.message, /X-Nova-Version/);
  });

  test('a method other than POST is a malformed request', async () => {
    const response = await rawRequest(socket, '/v1/demo.echo', { method: 'GET', headers: CLIENT_HEADERS });
    assert.equal(response.status, 400);
    assert.equal((response.json as { error: { code: string } }).error.code, 'USAGE');
  });

  test('a path outside /v1/<op> is a malformed request', async () => {
    const response = await rawRequest(socket, '/health', { headers: CLIENT_HEADERS, body: '{}' });
    assert.equal(response.status, 400);
    assert.equal((response.json as { error: { code: string } }).error.code, 'USAGE');
  });

  test('an unknown op is a malformed request that names it', async () => {
    const response = await rawRequest(socket, '/v1/demo.missing', { headers: CLIENT_HEADERS, body: '{}' });
    assert.equal(response.status, 400);
    const error = (response.json as { error: { code: string; message: string } }).error;
    assert.equal(error.code, 'USAGE');
    assert.match(error.message, /demo\.missing/);
  });

  test('an unknown op lists the operations to the command line and to no agent', async () => {
    const hintFor = async (client: string): Promise<string> => {
      const response = await rawRequest(socket, '/v1/demo.missing', {
        headers: { ...CLIENT_HEADERS, 'x-nova-client': client },
        body: '{}',
      });
      assert.equal(response.status, 400);
      return (response.json as { error: { hint: string } }).error.hint;
    };

    const forCli = await hintFor('cli');
    const forAgent = await hintFor('mcp');
    for (const op of ops.names()) {
      assert.ok(forCli.includes(op), `the command line is told about ${op}`);
      assert.ok(!forAgent.includes(op), `an agent is not told about ${op}`);
    }
  });

  test('a body that is not JSON is a malformed request', async () => {
    const response = await rawRequest(socket, '/v1/demo.echo', { headers: CLIENT_HEADERS, body: 'not json' });
    assert.equal(response.status, 400);
    assert.equal((response.json as { error: { code: string } }).error.code, 'USAGE');
  });

  test('a JSON body that is not an object is a malformed request', async () => {
    const response = await rawRequest(socket, '/v1/demo.echo', { headers: CLIENT_HEADERS, body: '"text"' });
    assert.equal(response.status, 400);
    assert.equal((response.json as { error: { code: string } }).error.code, 'USAGE');
  });

  test('a refusal is a 200 envelope carrying its code, message and hint', async () => {
    const response = await rawRequest(socket, '/v1/demo.refuse', { headers: CLIENT_HEADERS, body: '{}' });
    assert.equal(response.status, 200);
    assert.deepEqual(response.json, {
      ok: false,
      error: { code: 'REFUSED', message: 'the rule refuses this', hint: 'run "nova status" to see why' },
    });
  });

  test('a usage error keeps its code so the CLI can exit 2', async () => {
    const response = await rawRequest(socket, '/v1/demo.usage', { headers: CLIENT_HEADERS, body: '{}' });
    assert.equal(response.status, 200);
    assert.deepEqual(response.json, {
      ok: false,
      error: { code: 'USAGE', message: 'missing argument for demo.usage', hint: 'pass --key <value>' },
    });
  });

  test('an internal failure is an INTERNAL envelope, never a dropped connection', async () => {
    const response = await rawRequest(socket, '/v1/demo.crash', { headers: CLIENT_HEADERS, body: '{}' });
    assert.equal(response.status, 200);
    assert.equal((response.json as { error: { code: string } }).error.code, 'INTERNAL');
  });

  test('an op that throws an unknown error is INTERNAL and does not leak a stack', async () => {
    const response = await rawRequest(socket, '/v1/demo.throw', { headers: CLIENT_HEADERS, body: '{}' });
    assert.equal(response.status, 200);
    const error = (response.json as { error: { code: string; message: string } }).error;
    assert.equal(error.code, 'INTERNAL');
    assert.equal(error.message, 'a bug nobody caught');
    assert.ok(!response.raw.includes('at '), 'no stack trace in a service envelope');
  });

  test('the server keeps serving after a failing op', async () => {
    const response = await rawRequest(socket, '/v1/demo.echo', { headers: CLIENT_HEADERS, body: '{}' });
    assert.equal(response.status, 200);
    assert.equal((response.json as { ok: boolean }).ok, true);
  });

  test('the registry refuses to register an op name outside <noun>.<verb>', () => {
    assert.throws(() => ops.register('status', () => null), /noun/);
    assert.throws(() => ops.register('Demo.Echo', () => null), /noun/);
  });
});
