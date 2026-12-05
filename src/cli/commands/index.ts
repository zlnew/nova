/**
 * The command tree.
 *
 * One module per command word. A later feature adds its module file and one line here; the
 * dispatcher, help and envelopes need no change. Nothing is registered before it works: a
 * command that is not in this list is a usage error, never a stub.
 */
import { serveModule } from './serve.ts';
import { statusModule } from './status.ts';
import type { CommandModule } from '../types.ts';

export const COMMAND_MODULES: readonly CommandModule[] = [serveModule, statusModule];

export function findModule(name: string): CommandModule | undefined {
  return COMMAND_MODULES.find((module) => module.name === name);
}
