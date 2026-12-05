/**
 * The client half of the API.
 *
 * One `POST /v1/<op>` over the service socket, one envelope back. The CLI holds no store
 * code: if the service is not listening, the call fails with exit 5 and nothing is written
 * anywhere.
 */
import { request } from 'node:http';
import { ERROR_CODES, internalError, NovaError, serviceError, type NovaErrorCode } from '../core/errors.ts';
import { API_PREFIX, CLIENT_HEADER, DEADLINE_HEADER, VERSION_HEADER } from '../service/protocol.ts';
import { resolveStateLayout } from '../service/home.ts';
import type { ServiceClientKind } from '../service/ops.ts';
import { VERSION } from './version.ts';

/** Failures that mean "nobody is serving this state directory". */
const CONNECTION_FAILURES = new Set(['ENOENT', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ENOTSOCK']);

const DEFAULT_TIMEOUT_MS = 60_000;

export interface CallOptions {
  /** Defaults to `process.env`. */
  readonly env?: NodeJS.ProcessEnv | undefined;
  /** Base for a relative `NOVA_HOME`; defaults to `process.cwd()`. */
  readonly cwd?: string | undefined;
  /** Who is calling; defaults to `cli`. */
  readonly client?: ServiceClientKind;
  readonly timeoutMs?: number;
  /** Epoch ms after which the caller has given up; the service must not write after it. */
  readonly deadline?: number | undefined;
}

interface Envelope {
  readonly ok?: unknown;
  readonly data?: unknown;
  readonly error?: unknown;
}

/** Calls one op and returns its `data`, or throws the service's error. */
export async function callService<T = unknown>(op: string, body?: unknown, options: CallOptions = {}): Promise<T> {
  const layout = resolveStateLayout({ env: options.env, cwd: options.cwd });
  const payload = body === undefined ? '' : JSON.stringify(body);
  const answer = await send(layout.home, layout.socket, op, payload, options);
  const envelope = parseEnvelope(answer.text, answer.status);

  if (envelope.ok === true) return envelope.data as T;
  throw toNovaError(envelope.error, answer.status);
}

function send(
  home: string,
  socket: string,
  op: string,
  payload: string,
  options: CallOptions,
): Promise<{ status: number; text: string }> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return new Promise((resolve, reject) => {
    let timedOut = false;

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(payload)),
      [CLIENT_HEADER]: options.client ?? 'cli',
      [VERSION_HEADER]: VERSION,
    };
    if (options.deadline !== undefined) headers[DEADLINE_HEADER] = String(options.deadline);

    const call = request(
      {
        socketPath: socket,
        path: `${API_PREFIX}${op}`,
        method: 'POST',
        agent: false,
        timeout: timeoutMs,
        headers,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
      },
    );

    call.on('timeout', () => {
      // Without this the socket timeout only reports itself; the request would hang forever.
      timedOut = true;
      call.destroy(new Error('the request timed out'));
    });

    call.on('error', (error: NodeJS.ErrnoException) => {
      if (timedOut) {
        reject(
          serviceError(
            `The nova service for ${home} did not answer within ${timeoutMs} ms.`,
            'Check the service log, then "nova status".',
          ),
        );
        return;
      }
      const code = error.code;
      if (code === undefined || CONNECTION_FAILURES.has(code)) {
        reject(serviceError(`The nova service is not running for ${home}.`, 'Start it with "nova serve".'));
        return;
      }
      reject(
        serviceError(
          `Cannot reach the nova service on ${socket} (${code}).`,
          'Start it with "nova serve", or check the socket and its permissions.',
        ),
      );
    });

    call.end(payload);
  });
}

function parseEnvelope(text: string, status: number): Envelope {
  if (text.trim() === '') {
    throw internalError(`The service answered HTTP ${status} with an empty body.`, 'Check the service log.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw internalError(`The service answered HTTP ${status} with something that is not JSON.`, 'Check the service log.');
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw internalError(`The service answered HTTP ${status} with an unexpected envelope.`, 'Check the service log.');
  }
  return parsed as Envelope;
}

function toNovaError(raw: unknown, status: number): NovaError {
  if (typeof raw === 'object' && raw !== null) {
    const record = raw as { code?: unknown; message?: unknown; hint?: unknown };
    const message = typeof record.message === 'string' ? record.message : `The service answered HTTP ${status}.`;
    const code =
      typeof record.code === 'string' && (ERROR_CODES as readonly string[]).includes(record.code)
        ? (record.code as NovaErrorCode)
        : 'INTERNAL';
    return typeof record.hint === 'string'
      ? new NovaError(code, message, { hint: record.hint })
      : new NovaError(code, message);
  }
  return internalError(`The service answered HTTP ${status} without an error code.`, 'Check the service log.');
}
