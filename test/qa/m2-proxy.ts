import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

/** One request the proxy saw, with the instant it arrived and what came back. */
export interface Seen {
  readonly at: number;
  readonly method: string;
  readonly path: string;
  readonly authorization: string;
  readonly body: string;
  /** The status given back; 0 when the connection was dropped, -1 while it is still open. */
  status: number;
  /** The text of the answer, as far as it was read. */
  answer: string;
}

export interface Rule {
  /** True for the requests the rule applies to. */
  readonly match: (method: string, path: string) => boolean;
  /** How many requests it applies to; every one when absent. */
  times?: number;
  /** What it does instead of forwarding. */
  readonly status?: number;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
  /** Drop the connection without an answer. */
  readonly drop?: boolean;
  /** Wait this long, then forward. */
  readonly delayMs?: number;
}

export interface Hold {
  /** Resolves with the request once it reached the proxy and is parked there. */
  readonly arrived: Promise<Seen>;
  /** Lets the parked request go on to the fake (`forward`), or drops its connection. */
  release(how: 'forward' | 'drop' | 'forward-then-drop'): void;
}

export interface Proxy {
  readonly url: string;
  readonly seen: Seen[];
  /** Adds a rule; the first rule with a use left is the one applied. */
  rule(rule: Rule): void;
  clear(): void;
  /** Parks the next matching request until the test says what becomes of it. */
  hold(match: (method: string, path: string) => boolean): Hold;
  close(): Promise<void>;
}

async function readAll(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * A recording loopback proxy in front of the fake GitHub: it keeps what the service sent (time,
 * path, bearer, body) and what it was answered, and can answer, delay, drop or park a request.
 */
export async function startProxy(upstream: string): Promise<Proxy> {
  const seen: Seen[] = [];
  const rules: Rule[] = [];
  const parked: Array<{ match: (method: string, path: string) => boolean; take: (seen: Seen, release: (how: 'forward' | 'drop' | 'forward-then-drop') => void) => void }> = [];
  const sockets = new Set<import('node:net').Socket>();

  const server: Server = createServer((request, response) => {
    void handle(request, response).catch(() => {
      if (!response.headersSent) response.destroy();
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });

  async function forward(request: IncomingMessage, response: ServerResponse, record: Seen, body: string): Promise<void> {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(request.headers)) {
      if (typeof value === 'string' && !['host', 'connection', 'content-length', 'transfer-encoding'].includes(name)) headers[name] = value;
    }
    const answer = await fetch(`${upstream}${request.url ?? '/'}`, {
      method: request.method ?? 'GET',
      headers,
      redirect: 'manual',
      ...(body === '' || request.method === 'GET' ? {} : { body }),
    });
    const text = Buffer.from(await answer.arrayBuffer());
    record.status = answer.status;
    record.answer = text.toString('utf8');
    const out: Record<string, string> = {};
    answer.headers.forEach((value, name) => {
      if (!['content-length', 'transfer-encoding', 'connection', 'content-encoding'].includes(name)) out[name] = value;
    });
    out['content-length'] = String(text.length);
    response.writeHead(answer.status, out);
    response.end(text);
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await readAll(request);
    const method = request.method ?? 'GET';
    const path = request.url ?? '/';
    const record: Seen = {
      at: Date.now(),
      method,
      path,
      authorization: String(request.headers['authorization'] ?? ''),
      body,
      status: -1,
      answer: '',
    };
    seen.push(record);

    const park = parked.findIndex((entry) => entry.match(method, path));
    if (park !== -1) {
      const [entry] = parked.splice(park, 1);
      const how = await new Promise<'forward' | 'drop' | 'forward-then-drop'>((resolve) => entry?.take(record, resolve));
      if (how === 'drop') {
        record.status = 0;
        response.destroy();
        return;
      }
      if (how === 'forward-then-drop') {
        // GitHub accepted the request; the answer never reaches the caller.
        const sink = { writeHead: () => undefined, end: () => undefined } as unknown as ServerResponse;
        await forward(request, sink, record, body);
        response.destroy();
        return;
      }
    }

    const rule = rules.find((entry) => (entry.times ?? Number.POSITIVE_INFINITY) > 0 && entry.match(method, path));
    if (rule !== undefined) {
      if (rule.times !== undefined) rule.times -= 1;
      if (rule.delayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, rule.delayMs));
      if (rule.drop === true) {
        record.status = 0;
        response.destroy();
        return;
      }
      if (rule.status !== undefined) {
        const text = rule.body === undefined ? '' : JSON.stringify(rule.body);
        record.status = rule.status;
        record.answer = text;
        response.writeHead(rule.status, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)), ...rule.headers });
        response.end(text);
        return;
      }
    }
    await forward(request, response, record, body);
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the proxy did not take a port');

  return {
    url: `http://127.0.0.1:${String(address.port)}`,
    seen,
    rule: (rule) => {
      rules.push({ ...rule });
    },
    clear: () => {
      rules.length = 0;
    },
    hold: (match) => {
      let arrive: (seen: Seen) => void = () => undefined;
      let release: (how: 'forward' | 'drop' | 'forward-then-drop') => void = () => undefined;
      const arrived = new Promise<Seen>((resolve) => {
        arrive = resolve;
      });
      parked.push({
        match,
        take: (record, go) => {
          release = go;
          arrive(record);
        },
      });
      return { arrived, release: (how) => release(how) };
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
