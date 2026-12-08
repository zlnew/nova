/**
 * `nova mcp`: the agent tools over stdio.
 *
 * The command owns stdout for its whole life, because the transport writes the protocol there;
 * it returns only when the harness closes the stream. Nothing is printed before the transport
 * starts, so a harness never has to skip a banner.
 */
import { runStdioMcp } from '../../mcp/index.ts';
import type { CommandModule } from '../types.ts';
import { MCP_COMMAND, MCP_VERB } from './mcp-verb.ts';

export const mcpModule: CommandModule = {
  ...MCP_COMMAND,
  verbs: [
    {
      ...MCP_VERB,
      run: async (context) => {
        await runStdioMcp({ env: context.env, cwd: context.cwd });
        return { data: null, silent: true };
      },
    },
  ],
};
