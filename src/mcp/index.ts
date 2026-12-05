/**
 * `nova mcp`: the eight agent tools, over stdio.
 *
 * One server, one transport, no daemon and no background work. Each `tools/call` makes one
 * call to the service socket with `X-Nova-Client: mcp` and answers with one envelope, so this
 * process holds no database handle and can see nothing the service does not serve. The client
 * timeout sits below the ten-second bound every tool must meet, and the service bounds the one
 * call that reaches a remote, so a harness that gives up leaves no half-finished write behind.
 *
 * Stdout belongs to the transport: nothing else is written there. A failure is a tool result
 * with `isError`, never a print.
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { callService } from '../cli/client.ts';
import { VERSION } from '../cli/version.ts';
import { decisionRefusedError, usageError } from '../core/errors.ts';
import { DECISION_PREPARE, MAX_OPERATION_NAME, normalizeOperationName } from '../decisions/names.ts';
import { ToolArgs } from './args.ts';
import { errorResult, successResult } from './results.ts';
import { TOOLS, TOOL_NAMES, findTool } from './tools.ts';

/** How long one tool waits for the service: under the ten seconds every call must answer in. */
export const MCP_CALL_TIMEOUT_MS = 9_000;

/**
 * How much earlier than its own timeout the service's write deadline falls.
 *
 * The service owns every write, so the moment the client stops waiting has to reach it before
 * the write can start: a request that keeps working after its caller was told it failed would
 * commit something nobody can see.
 */
export const MCP_DEADLINE_MARGIN_MS = 1_000;

/** The longest subject an attempt to reach an owner decision may carry. */
export const MAX_ATTEMPT_SUBJECT = 512;

/** One API call as the tools make it. */
export type ServiceCall = (op: string, body: Record<string, unknown>) => Promise<unknown>;

export interface NovaMcpOptions {
  /** Environment for `NOVA_HOME`; defaults to `process.env`. */
  readonly env?: NodeJS.ProcessEnv | undefined;
  /** Base for a relative `NOVA_HOME` and for a repo named by a relative path. */
  readonly cwd?: string | undefined;
  /** Overrides the package version in the handshake. */
  readonly version?: string | undefined;
  /** The service half; tests pass their own, a normal start calls the socket. */
  readonly call?: ServiceCall | undefined;
  /** How long one tool waits for the service; defaults to {@link MCP_CALL_TIMEOUT_MS}. */
  readonly timeoutMs?: number | undefined;
}

const INSTRUCTIONS =
  'Nova holds the tasks, the leases and the verification evidence for coding agents. ' +
  'Call nova_ready for the tasks you may start, nova_claim to take one and receive its context package, ' +
  'nova_note to leave what the next holder needs, nova_submit to have a commit verified, nova_release to give the task back, ' +
  'nova_status to read where a task stands, and nova_propose to put a new task up for approval. ' +
  'Every tool answers one JSON envelope: { ok, data } on success, { ok: false, error } on failure.';

/** Builds the server without a transport. */
export function createNovaMcpServer(options: NovaMcpOptions = {}): Server {
  const cwd = options.cwd ?? process.cwd();
  const timeoutMs = options.timeoutMs ?? MCP_CALL_TIMEOUT_MS;
  const call: ServiceCall =
    options.call ??
    ((op, body) =>
      callService(op, body, {
        env: options.env,
        cwd,
        client: 'mcp',
        timeoutMs,
        deadline: Date.now() + Math.max(1, timeoutMs - MCP_DEADLINE_MARGIN_MS),
      }));

  const server = new Server(
    { name: 'nova', version: options.version ?? VERSION },
    { capabilities: { tools: {} }, instructions: INSTRUCTIONS },
  );

  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: TOOLS.map(
      (tool): Tool => ({
        name: tool.name,
        description: tool.description,
        inputSchema: {
          type: 'object',
          properties: tool.inputSchema.properties,
          required: [...tool.inputSchema.required],
          additionalProperties: false,
        },
      }),
    ),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const tool = findTool(request.params.name);
    if (tool === undefined) return refuseOwnerAttempt(request.params.name, request.params.arguments, call);

    try {
      const args = new ToolArgs(request.params.arguments, tool.name, Object.keys(tool.inputSchema.properties));
      const target = tool.request(args, { cwd });
      const data = await call(target.op, target.body);
      return successResult(tool.reply === undefined ? data : tool.reply(data));
    } catch (error) {
      return errorResult(error);
    }
  });

  return server;
}

/**
 * Takes an unoffered tool name to the service as an owner attempt.
 *
 * A tool this server offers is one operation; a name it does not offer can still be the
 * spelling of an owner decision (`task.approve`, `nova_task_approve`, `decision_prepare`).
 * Whether the name really is one is the service's answer, from the kinds it was started with,
 * so the tool layer carries no copy of them: the call is a `decision.prepare`, which refuses
 * an agent and records the attempt. A name that is no operation at all never leaves this
 * process, and one that is an operation but not an owner decision is refused without a
 * record by the same path.
 */
async function refuseOwnerAttempt(name: string, rawArguments: unknown, call: ServiceCall) {
  const requested = normalizeOperationName(name);
  if (requested === undefined) {
    const shown = name.length > MAX_OPERATION_NAME ? `${name.slice(0, MAX_OPERATION_NAME)}...` : name;
    throw new McpError(
      ErrorCode.MethodNotFound,
      `Tool "${shown}" is not available and names no operation; nova mcp offers ${TOOL_NAMES.join(', ')}.`,
    );
  }

  try {
    const subject = attemptSubject(rawArguments);
    await call(DECISION_PREPARE, subject === undefined ? { kind: requested } : { kind: requested, subject });
    // The service refuses every agent prepare; answering a refusal here keeps a service that
    // did not from looking like a decision the agent made.
    return errorResult(
      decisionRefusedError(
        `An owner decision cannot be prepared through mcp (${requested}).`,
        'Make the decision in your terminal, where nova prints what it changes and asks for the digest.',
      ),
    );
  } catch (error) {
    return errorResult(error);
  }
}

/** The subject an attempt may name, bounded; anything else it carries is not read. */
function attemptSubject(rawArguments: unknown): string | undefined {
  if (rawArguments === null || typeof rawArguments !== 'object' || Array.isArray(rawArguments)) return undefined;
  const value = (rawArguments as Record<string, unknown>)['subject'];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw usageError('Invalid "subject": expected a string.', 'Name the decision subject as text, or leave it out.');
  }
  const subject = value.trim();
  if (subject === '') return undefined;
  if (subject.length > MAX_ATTEMPT_SUBJECT) {
    throw usageError(
      `Invalid "subject": expected at most ${String(MAX_ATTEMPT_SUBJECT)} characters.`,
      'Name the decision subject in one bounded string.',
    );
  }
  return subject;
}

/**
 * Serves until stdin reaches EOF, then closes.
 *
 * A harness starts this process to speak MCP and stops it by closing the stream; there is no
 * state to flush here because the service owns all of it.
 */
export async function runStdioMcp(options: NovaMcpOptions = {}): Promise<void> {
  const server = createNovaMcpServer(options);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  await waitForStdinEnd(server);
}

function waitForStdinEnd(server: Server): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      process.stdin.off('end', finish);
      process.stdin.off('close', finish);
      server.close().then(
        () => resolve(),
        () => resolve(),
      );
    };

    if (process.stdin.readableEnded || process.stdin.destroyed) {
      finish();
      return;
    }
    process.stdin.on('end', finish);
    process.stdin.on('close', finish);
  });
}
