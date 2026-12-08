/**
 * `nova mcp`, as the command tree states it, without the code that runs it.
 *
 * The dispatcher tokenizes every invocation against the whole flag surface and help lists the
 * whole tree, so both need every command's declaration before any of them runs. The module that
 * implements `mcp` imports the protocol implementation — one of the two largest graphs in the
 * binary — and a checkout that runs `nova status` must not pay for it. Keeping the declaration
 * here, apart from the implementation, is what makes that possible.
 */
import type { VerbSpec } from '../types.ts';

/** The word and the one-line summary the tree lists for this command. */
export const MCP_COMMAND = {
  name: 'mcp',
  summary: 'Serve the eight agent tools over stdio, for an MCP harness',
} as const;

/** The `mcp` verb: its usage and its examples, and no implementation. */
export const MCP_VERB: Omit<VerbSpec, 'run'> = {
  verb: null,
  command: 'mcp',
  summary: 'Speak MCP over stdin and stdout; every tool is one call to the service',
  usage: 'nova mcp',
  positionals: [],
  flags: [],
  examples: ['nova mcp'],
};
