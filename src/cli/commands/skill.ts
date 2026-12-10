/**
 * `nova skill`: the agent guide, installed where a harness reads it.
 *
 * Nothing here talks to the service: the guide is a file next to the binary, and installing it
 * is a local write to the owner's own directories. Anything the owner already put in those
 * paths is left exactly as it is.
 */
import { installSkill, skillStatus, type InstallReport, type StatusReport, type TargetReport } from '../../skills/installer.ts';
import { HARNESS_IDS } from '../../skills/harnesses.ts';
import { resolveSkillRoot } from '../../skills/root.ts';
import { VERSION } from '../version.ts';
import type { CommandModule, VerbSpec } from '../types.ts';

const AGENT_FLAG = {
  name: 'agent',
  kind: 'string',
  placeholder: `[${HARNESS_IDS.join('|')}|auto]`,
  description: 'Harnesses to install for; default: the ones whose config directory already exists',
} as const;

function targetLine(report: TargetReport): string {
  const version = report.version === null ? '-' : report.version;
  return `  ${report.harness.padEnd(7)}${report.state.padEnd(10)}${version.padEnd(9)}${report.path}`;
}

function installText(report: InstallReport): string {
  const lines = [`nova skill: installed ${report.version} at ${report.canonical.path}`];
  if (report.targets.length === 0) {
    lines.push('  no harness was selected; pass --agent claude or --agent pi to link one');
  }
  for (const target of report.targets) lines.push(targetLine(target));
  return `${lines.join('\n')}\n`;
}

function statusText(report: StatusReport): string {
  const state = report.version_match ? 'up to date' : report.installed ? 'out of date' : 'not installed';
  const lines = [`nova skill: ${report.root} ${state} (${report.version})`];
  for (const target of report.targets) lines.push(targetLine(target));
  return `${lines.join('\n')}\n`;
}

const installVerb: VerbSpec = {
  verb: 'install',
  command: 'skill.install',
  summary: 'Copy the agent guide to ~/.agents/skills/nova and link it for each harness',
  usage: 'nova skill install [--agent claude|pi]',
  positionals: [],
  flags: [AGENT_FLAG],
  examples: ['nova skill install --agent claude', 'nova skill install --agent claude,pi', 'nova skill install'],
  run: (context) => {
    const report = installSkill({
      root: resolveSkillRoot(context.env),
      agent: context.args.get('agent'),
      version: VERSION,
      now: context.now,
    });
    return { data: report, human: installText(report) };
  },
};

const statusVerb: VerbSpec = {
  verb: 'status',
  command: 'skill.status',
  summary: 'Report the installed agent guide and the health of each harness link',
  usage: 'nova skill status',
  positionals: [],
  flags: [],
  examples: ['nova skill status', 'nova skill status --json'],
  run: (context) => {
    const report = skillStatus({ root: resolveSkillRoot(context.env), version: VERSION });
    return { data: report, human: statusText(report) };
  },
};

export const skillModule: CommandModule = {
  name: 'skill',
  summary: 'Install the agent guide where Claude Code and pi read it, and report what is installed',
  verbs: [installVerb, statusVerb],
};
