/**
 * The command tree.
 *
 * One module per command word. A later feature adds its module file and one line here; the
 * dispatcher, help and envelopes need no change. Nothing is registered before it works: a
 * command that is not in this list is a usage error, never a stub.
 */
import { configModule } from './config.ts';
import { auditModule } from './audit.ts';
import { coverageModule } from './coverage.ts';
import { decisionsModule } from './decisions.ts';
import { initModule } from './init.ts';
import { mcpModule } from './mcp.ts';
import { outsideModule } from './outside.ts';
import { prModule } from './pr.ts';
import { projectModule } from './project.ts';
import { repoModule } from './repo.ts';
import { restoreModule } from './restore.ts';
import { reportModule } from './report.ts';
import { serveModule } from './serve.ts';
import { specModule } from './spec.ts';
import { statusModule } from './status.ts';
import { targetModule } from './target.ts';
import { taskModule } from './task.ts';
import { waiverModule } from './waiver.ts';
import { workspaceModule } from './workspace.ts';
import { passphraseModule } from './passphrase.ts';
import { serviceModule } from './service.ts';
import { skillModule } from './skill.ts';
import type { CommandModule } from '../types.ts';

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
