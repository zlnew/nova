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
import { ToolArgs } from './args.ts';
import { errorResult, successResult } from './results.ts';
import { TOOLS, TOOL_NAMES, findTool } from './tools.ts';

/** How long one tool waits for the service: under the ten seconds every call must answer in. */
export const MCP_CALL_TIMEOUT_MS = 9_000;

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
  const call: ServiceCall =
    options.call ??
    ((op, body) =>
      callService(op, body, {
        env: options.env,
        cwd,
        client: 'mcp',
        timeoutMs: MCP_CALL_TIMEOUT_MS,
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
    if (tool === undefined) {
      // A tool this server does not offer reaches nothing: no operation is named by an
      // argument, so an owner operation cannot be called through a tool it is not.
      throw new McpError(
        ErrorCode.MethodNotFound,
        `Tool "${request.params.name}" is not available; nova mcp offers ${TOOL_NAMES.join(', ')}.`,
      );
    }

    try {
      const args = new ToolArgs(request.params.arguments, tool.name);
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
