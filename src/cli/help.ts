/**
 * Scoped help rendering.
 *
 * Help goes to `stdout` and exits 0: it is requested output, not a diagnostic.
 */
import { GLOBAL_FLAGS, type FlagDef } from './args.ts';
import type { CommandModule, VerbSpec } from './types.ts';
import { VERSION_LINE } from './version.ts';

const EXIT_CODES: readonly (readonly [string, string])[] = [
  ['0', 'ok'],
  ['1', 'internal error'],
  ['2', 'usage error: unknown command or flag, missing argument'],
  ['3', 'not found'],
  ['4', 'refused: invalid input, wrong state, lease conflict, rule or gate refusal'],
  ['5', 'service not running, or already running'],
  ['6', 'owner decision refused: no TTY, wrong digest, expired or changed challenge'],
];

function flagLine(def: FlagDef): string {
  const short = def.short === undefined ? '' : `-${def.short}, `;
  const value = def.kind === 'boolean' ? '' : ` ${def.placeholder ?? '<value>'}`;
  return `${short}--${def.name}${value}`;
}

function flagBlock(flags: readonly FlagDef[]): string {
  const width = Math.max(...flags.map((def) => flagLine(def).length));
  return flags.map((def) => `  ${flagLine(def).padEnd(width)}  ${def.description}`).join('\n');
}

function exitCodeBlock(): string {
  const width = Math.max(...EXIT_CODES.map(([code]) => code.length));
  return EXIT_CODES.map(([code, meaning]) => `  ${code.padEnd(width)}  ${meaning}`).join('\n');
}

function globalBlock(): string[] {
  return ['Global flags (accepted on every command, in any position):', flagBlock(GLOBAL_FLAGS), ''];
}

/** Global help: command tree, global flags, exit codes. */
export function renderGlobalHelp(modules: readonly CommandModule[]): string {
  const lines: string[] = [VERSION_LINE, ''];
  lines.push('Usage: nova <command> [args] [flags]');
  lines.push('');
  lines.push('Commands:');
  const width = Math.max(...modules.map((module) => module.name.length));
  for (const module of modules) {
    lines.push(`  ${module.name.padEnd(width)}  ${module.summary}`);
  }
  lines.push('');
  lines.push(...globalBlock());
  lines.push('Exit codes:');
  lines.push(exitCodeBlock());
  lines.push('');
  lines.push('Run "nova <command> --help" for flags and examples.');
  return `${lines.join('\n')}\n`;
}

/** Module-level help: every verb with its usage line. */
export function renderModuleHelp(module: CommandModule): string {
  const lines: string[] = [VERSION_LINE, ''];
  lines.push(module.summary);
  lines.push('');
  lines.push(`Usage: nova ${module.name} <verb> [args] [flags]`);
  lines.push('');
  lines.push('Verbs:');
  const width = Math.max(...module.verbs.map((verb) => verb.command.length));
  for (const verb of module.verbs) {
    lines.push(`  ${verb.command.padEnd(width)}  ${verb.summary}`);
  }
  lines.push('');
  lines.push(...globalBlock());
  lines.push('Exit codes:');
  lines.push(exitCodeBlock());
  lines.push('');
  lines.push(`Run "nova ${module.name} <verb> --help" for flags and examples.`);
  return `${lines.join('\n')}\n`;
}

/** Verb-level help: usage, arguments, flags, examples, exit codes. */
export function renderVerbHelp(verb: VerbSpec): string {
  const lines: string[] = [VERSION_LINE, ''];
  lines.push(verb.summary);
  lines.push('');
  lines.push(`Usage: ${verb.usage}`);

  if (verb.positionals.length > 0) {
    lines.push('');
    lines.push('Arguments:');
    const width = Math.max(...verb.positionals.map((name) => name.length));
    const required = verb.minPositionals ?? verb.positionals.length;
    for (const [index, name] of verb.positionals.entries()) {
      lines.push(`  ${name.padEnd(width)}  ${index < required ? 'required' : 'optional'}`);
    }
  }

  if (verb.flags.length > 0) {
    lines.push('');
    lines.push('Flags:');
    lines.push(flagBlock(verb.flags));
  }

  lines.push('');
  lines.push(...globalBlock());

  if (verb.examples !== undefined && verb.examples.length > 0) {
    lines.push('Examples:');
    for (const example of verb.examples) lines.push(`  ${example}`);
    lines.push('');
  }

  lines.push('Exit codes:');
  lines.push(exitCodeBlock());
  return `${lines.join('\n')}\n`;
}
