/**
 * The command tree.
 *
 * One module per command word. A later feature adds its module file and one line here; the
 * dispatcher, help and envelopes need no change. Nothing is registered before it works: a
 * command that is not in this list is a usage error, never a stub.
 *
 * Two commands — the one that hosts the service and the one that speaks MCP — carry graphs an
 * order of magnitude larger than everything else together, and every invocation of the binary
 * used to load both before it knew what was being run. Their declarations are here and their
 * implementations are loaded by the verb that needs them, so a read command pays for its own
 * handler and nothing else. The tree, its flags and its help text are complete without them.
 */
import { auditModule } from './audit.ts';
import { configModule } from './config.ts';
import { coverageModule } from './coverage.ts';
import { decisionsModule } from './decisions.ts';
import { initModule } from './init.ts';
import { MCP_COMMAND, MCP_VERB } from './mcp-verb.ts';
import { outsideModule } from './outside.ts';
import { passphraseModule } from './passphrase.ts';
import { prModule } from './pr.ts';
import { projectModule } from './project.ts';
import { repoModule } from './repo.ts';
import { reportModule } from './report.ts';
import { restoreModule } from './restore.ts';
import { SERVE_COMMAND, SERVE_VERB } from './serve-verb.ts';
import { serviceModule } from './service.ts';
import { skillModule } from './skill.ts';
import { specModule } from './spec.ts';
import { statusModule } from './status.ts';
import { targetModule } from './target.ts';
import { taskModule } from './task.ts';
import { waiverModule } from './waiver.ts';
import { workspaceModule } from './workspace.ts';
import { internalError } from '../../core/errors.ts';
import type { CommandModule, VerbSpec } from '../types.ts';

/** A command whose declaration is here and whose implementation is loaded when it runs. */
interface DeclaredModule extends Omit<CommandModule, 'verbs'> {
  readonly verbs: readonly Omit<VerbSpec, 'run'>[];
}

/**
 * Wraps a declaration so that running one of its verbs loads the module that implements it.
 *
 * Nothing else in the tree can tell the difference: the dispatcher resolves the verb, renders
 * its help and binds its flags from this object, and only the `run` reaches the implementation.
 */
function declared(module: DeclaredModule, load: () => Promise<CommandModule>): CommandModule {
  return {
    ...module,
    verbs: module.verbs.map((declaration) => ({
      ...declaration,
      run: async (context) => {
        const implementation = await load();
        const verb = implementation.verbs.find((candidate) => candidate.command === declaration.command);
        if (verb === undefined) {
          throw internalError(
            `${implementation.name} declares no command "${declaration.command}".`,
            'The command tree and the module it names disagree; this is a fault in the binary.',
          );
        }
        return verb.run(context);
      },
    })),
  };
}

/** The command that hosts the service; its implementation holds the largest graph in the binary. */
const serveModule = declared(
  { ...SERVE_COMMAND, verbs: [SERVE_VERB] },
  async () => (await import('./serve.ts')).serveModule,
);

/** The command that speaks MCP over stdio; its implementation holds the protocol. */
const mcpModule = declared(
  { ...MCP_COMMAND, verbs: [MCP_VERB] },
  async () => (await import('./mcp.ts')).mcpModule,
);

export const COMMAND_MODULES: readonly CommandModule[] = [
  serveModule,
  serviceModule,
  statusModule,
  workspaceModule,
  projectModule,
  repoModule,
  decisionsModule,
  initModule,
  configModule,
  passphraseModule,
  specModule,
  mcpModule,
  skillModule,
  targetModule,
  taskModule,
  outsideModule,
  prModule,
  reportModule,
  coverageModule,
  waiverModule,
  restoreModule,
  auditModule,
];

export function findModule(name: string): CommandModule | undefined {
  return COMMAND_MODULES.find((module) => module.name === name);
}
