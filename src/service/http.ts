/**
 * The API transport: HTTP/1.1 on a Unix socket, one `POST /v1/<op>` per call.
 *
 * The HTTP status says one thing only: 200 means the op ran, 400 means the request itself
 * was malformed. Every answer, refusals included, carries the same envelope, so a client
 * parses one shape and reads the exit code from the error code.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { usageError } from '../core/errors.ts';
import { toNovaError, type NovaError } from '../store/errors.ts';
import type { OpRegistry, ServiceClientKind, ServiceRequest } from './ops.ts';
import { isOpName } from './ops.ts';
import type { ServiceContext } from './context.ts';
import { API_PREFIX, CLIENT_HEADER, DEADLINE_HEADER, MAX_BODY_BYTES, VERSION_HEADER } from './protocol.ts';

export interface ApiServerOptions {
  readonly ops: OpRegistry;
  readonly context: ServiceContext;
}

/** A request the transport itself rejects; it never reaches an op. */
class MalformedRequest extends Error {
  readonly failure: NovaError;

  constructor(failure: NovaError) {
    super(failure.message);
    this.name = 'MalformedRequest';
    this.failure = failure;
  }
}

export function createApiServer(options: ApiServerOptions): Server {
  const server = createServer((request, response) => {
    void handle(options, request, response);
  });
  server.headersTimeout = 30_000;
  server.requestTimeout = 60_000;
  return server;
}

async function handle(options: ApiServerOptions, request: IncomingMessage, response: ServerResponse): Promise<void> {
  const started = Date.now();
  let parsed: ServiceRequest | undefined;

  try {
    parsed = await parseRequest(request);
    const handler = options.ops.get(parsed.op);
    if (handler === undefined) throw malformed(unknownOp(parsed.op, options.ops, parsed.client));

    const data = await handler(parsed, options.context);
    options.context.log.write({
      level: 'info',
      event: 'request',
      op: parsed.op,
      client: parsed.client,
      outcome: 'ok',
      duration_ms: Date.now() - started,
    });
    send(response, 200, { ok: true, data: data ?? null });
  } catch (error) {
    const failure = isMalformed(error) ? error.failure : toNovaError(error);
    options.context.log.write({
      level: failure.exitCode >= 4 ? 'warn' : 'error',
      event: 'request',
      op: parsed?.op ?? null,
      client: parsed?.client ?? null,
      outcome: 'failed',
      code: failure.code,
      message: failure.message,
      duration_ms: Date.now() - started,
    });
    send(response, isMalformed(error) ? 400 : 200, { ok: false, error: failure.toJSON() });
  }
}

function isMalformed(error: unknown): error is MalformedRequest {
  return error instanceof MalformedRequest;
}

function malformed(failure: NovaError): MalformedRequest {
  return new MalformedRequest(failure);
}

function unknownOp(op: string, ops: OpRegistry, client: ServiceClientKind): NovaError {
  return usageError(
    `Unknown operation "${op}".`,
    client === 'mcp'
      ? 'This build does not serve that operation to an agent; check the tool name it was sent as.'
      : `This service serves: ${ops.names().join(', ')}.`,
  );
}

async function parseRequest(request: IncomingMessage): Promise<ServiceRequest> {
  if (request.method !== 'POST') {
    throw malformed(usageError(`The API expects POST, not ${request.method ?? 'a missing method'}.`, `POST to ${API_PREFIX}<op>.`));
  }

  const url = request.url ?? '';
  if (!url.startsWith(API_PREFIX)) {
    throw malformed(usageError(`"${url}" is not an API path.`, `POST to ${API_PREFIX}<op>.`));
  }
  const op = url.slice(API_PREFIX.length).split('?')[0] ?? '';
  if (!isOpName(op)) {
    throw malformed(
      usageError(`"${op}" is not an operation name; use <noun>.<verb>.`, 'For example: task.claim.'),
    );
  }

  const client = readHeader(request, CLIENT_HEADER);
  if (client !== 'cli' && client !== 'mcp') {
    throw malformed(
      usageError(
        'The request must name its client in X-Nova-Client: cli or mcp.',
        'Send "X-Nova-Client: cli" from the command line and "X-Nova-Client: mcp" from an agent harness.',
      ),
    );
  }

  const version = readHeader(request, VERSION_HEADER);
  if (version === undefined || version === '') {
    throw malformed(usageError('The request must carry X-Nova-Version.', 'Send the version of the nova binary making the call.'));
  }

  const deadline = readDeadline(request);
  return { op, client, version, body: await readBody(request), ...(deadline === undefined ? {} : { deadline }) };
}

/**
 * The deadline a caller carries, or undefined when it named none.
 *
 * It is a hint the caller owns, so it is only parsed here: an op that writes reads it before
 * it commits, and no op is forced to have one.
 */
function readDeadline(request: IncomingMessage): number | undefined {
  const raw = readHeader(request, DEADLINE_HEADER);
  if (raw === undefined || raw === '') return undefined;
  if (!/^\d{1,16}$/.test(raw)) {
    throw malformed(
      usageError('X-Nova-Deadline must be epoch milliseconds.', 'Send the time the caller stops waiting at, as a number.'),
    );
  }
  const deadline = Number(raw);
  if (!Number.isSafeInteger(deadline)) {
    throw malformed(usageError('X-Nova-Deadline is out of range.', 'Send the time the caller stops waiting at, as a number.'));
  }
  return deadline;
}

function readHeader(request: IncomingMessage, name: string): string | undefined {
  const value = request.headers[name];
  if (value === undefined) return undefined;
  return Array.isArray(value) ? value[0] : value;
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MAX_BODY_BYTES) {
      throw malformed(
        usageError(`The request body is larger than ${MAX_BODY_BYTES} bytes.`, 'Send a smaller payload.'),
      );
    }
    chunks.push(buffer);
  }

  const text = Buffer.concat(chunks).toString('utf8');
  if (text.trim() === '') return null;

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw malformed(usageError('The request body is not JSON.', 'Send one JSON object, or no body at all.'));
  }

  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw malformed(usageError('The request body must be a JSON object.', 'Send one JSON object, or no body at all.'));
  }
  return body;
}

function send(response: ServerResponse, status: number, payload: unknown): void {
  if (response.writableEnded) return;
  const text = `${JSON.stringify(payload)}\n`;
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
  });
  response.end(text);
}
