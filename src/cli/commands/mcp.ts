/**
 * `nova mcp`: the agent tools over stdio.
 *
 * The command owns stdout for its whole life, because the transport writes the protocol there;
 * it returns only when the harness closes the stream. Nothing is printed before the transport
 * starts, so a harness never has to skip a banner.
 */
import { runStdioMcp } from '../../mcp/index.ts';
import type { CommandModule } from '../types.ts';

export const mcpModule: CommandModule = {
  name: 'mcp',
  summary: 'Serve the eight agent tools over stdio, for an MCP harness',
  verbs: [
    {
      verb: null,
      command: 'mcp',
      summary: 'Speak MCP over stdin and stdout; every tool is one call to the service',
      usage: 'nova mcp',
      positionals: [],
      flags: [],
      examples: ['nova mcp'],
      run: async (context) => {
        await runStdioMcp({ env: context.env, cwd: context.cwd });
        return { data: null, silent: true };
      },
    },
  ],
};
