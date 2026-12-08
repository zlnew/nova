/**
 * The dispatcher.
 *
 * In order: honour `--version` and `--help`, tokenize argv against the whole flag surface,
 * resolve the command, bind and validate its flags, run it, and map the outcome to an
 * envelope and an exit code. Nothing here reads `stdin`, and nothing exits: the caller owns
 * the process.
 */
import { tokenize, GLOBAL_FLAGS, bindArgs, type BoundArgs, type FlagDef, type RawArgs } from './args.ts';
import { COMMAND_MODULES, findModule } from './commands/index.ts';
import { renderGlobalHelp, renderModuleHelp, renderVerbHelp } from './help.ts';
import { processStreams, writeFailure, writeSuccess, type Streams } from './output.ts';
import { VERSION_LINE } from './version.ts';
import { usageError, type NovaError } from '../core/errors.ts';
import type { CliContext, CommandModule, GlobalOptions, VerbSpec } from './types.ts';

/** Every flag the binary understands, used for the first tokenizing pass. */
const ALL_FLAGS: readonly FlagDef[] = (() => {
  const flags: FlagDef[] = [...GLOBAL_FLAGS];
  for (const module of COMMAND_MODULES) {
    for (const verb of module.verbs) {
      for (const flag of verb.flags) flags.push(flag);
    }
  }
  return flags;
})();

interface Requested {
  readonly version: boolean;
  readonly help: boolean;
  readonly json: boolean;
  readonly strippedArgv: string[];
}

/** Reads the meta flags before full validation, respecting `--` and value-taking flags. */
function requested(argv: readonly string[]): Requested {
  const long = new Map<string, FlagDef>();
  const short = new Map<string, FlagDef>();
  for (const def of ALL_FLAGS) {
    long.set(def.name, def);
    if (def.short !== undefined) short.set(def.short, def);
  }

  let version = false;
  let help = false;
  let json = false;
  const strippedArgv: string[] = [];

  for (let cursor = 0; cursor < argv.length; cursor += 1) {
    const token = argv[cursor] as string;
    if (token === '--') {
      strippedArgv.push(...argv.slice(cursor));
      break;
    }
    if (token.startsWith('--')) {
      const body = token.slice(2);
      const equals = body.indexOf('=');
      const name = equals === -1 ? body : body.slice(0, equals);
      if (name === 'version') version = true;
      else if (name === 'help') {
        help = true;
        continue;
      } else if (name === 'json') json = true;

      strippedArgv.push(token);
      const def = long.get(name);
      if (equals === -1 && def !== undefined && (def.kind === 'string' || def.kind === 'int')) {
        const next = argv[cursor + 1];
        if (next !== undefined) {
          strippedArgv.push(next);
          cursor += 1;
        }
      } else if (equals === -1 && def?.kind === 'optional-string') {
        const next = argv[cursor + 1];
        if (next !== undefined && next !== '--' && !next.startsWith('-')) {
          strippedArgv.push(next);
          cursor += 1;
        }
      }
      continue;
    }
    if (token.startsWith('-') && token !== '-') {
      const body = token.slice(1);
      const equals = body.indexOf('=');
      const name = equals === -1 ? body : body.slice(0, equals);
      if (name === 'h') {
        help = true;
        continue;
      }
      strippedArgv.push(token);
      const def = name.length === 1 ? short.get(name) : undefined;
      if (equals === -1 && def !== undefined && (def.kind === 'string' || def.kind === 'int')) {
        const next = argv[cursor + 1];
        if (next !== undefined) {
          strippedArgv.push(next);
          cursor += 1;
        }
      } else if (equals === -1 && def?.kind === 'optional-string') {
        const next = argv[cursor + 1];
        if (next !== undefined && next !== '--' && !next.startsWith('-')) {
          strippedArgv.push(next);
          cursor += 1;
        }
      }
      continue;
    }
    strippedArgv.push(token);
  }

  return { version, help, json, strippedArgv };
}

type VerbResolution = { readonly verb: VerbSpec; readonly rest: string[] } | { readonly error: NovaError; readonly command: string };

function resolveVerb(module: CommandModule, positionals: readonly string[]): VerbResolution {
  const sole = module.verbs.find((candidate) => candidate.verb === null);
  if (sole !== undefined) return { verb: sole, rest: positionals.slice(1) };

  const candidate = positionals[1];
  if (candidate === undefined) {
    const fallback =
      module.defaultVerb === undefined ? undefined : module.verbs.find((verb) => verb.verb === module.defaultVerb);
    if (fallback !== undefined) return { verb: fallback, rest: [] };
    return {
      error: usageError(
        `Missing verb for "${module.name}".`,
        `Available verbs: ${module.verbs.map((verb) => verb.verb).join(', ')}.`,
      ),
      command: module.name,
    };
  }

  const verb = module.verbs.find((entry) => entry.verb === candidate);
  if (verb === undefined) {
    return {
      error: usageError(
        `Unknown verb "${candidate}" for "${module.name}".`,
        `Available verbs: ${module.verbs.map((entry) => entry.verb).join(', ')}.`,
      ),
      command: `${module.name}.${candidate}`,
    };
  }
  return { verb, rest: positionals.slice(2) };
}

/** Enforces the declared positional arity before the command runs. */
function checkPositionals(verb: VerbSpec, rest: readonly string[]): void {
  const min = verb.minPositionals ?? verb.positionals.length;
  const max = verb.positionals.length;
  if (rest.length < min) {
    throw usageError(
      `Missing required argument ${verb.positionals[rest.length] ?? '<argument>'} for ${verb.command}.`,
      `Usage: ${verb.usage}`,
    );
  }
  if (rest.length > max) {
    throw usageError(`Unexpected argument "${rest[max]}".`, `Usage: ${verb.usage}`);
  }
}

/**
 * Runs one invocation and returns its exit code. Never throws, never reads `stdin`, and
 * writes at most one JSON envelope per stream.
 */
export async function main(
  argv: readonly string[] = process.argv.slice(2),
  streams: Streams = processStreams,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const wants = requested(argv);

  if (wants.version) {
    streams.stdout(`${VERSION_LINE}\n`);
    return 0;
  }

  const effectiveArgv = wants.help ? wants.strippedArgv : [...argv];

  let raw: RawArgs;
  try {
    raw = tokenize(effectiveArgv, ALL_FLAGS);
  } catch (error) {
    if (wants.help) {
      streams.stdout(renderGlobalHelp(COMMAND_MODULES));
      return 0;
    }
    return writeFailure(error, { json: wants.json }, streams);
  }

  const positionals = raw.positionals;
  if (positionals.length === 0) {
    streams.stdout(renderGlobalHelp(COMMAND_MODULES));
    return 0;
  }

  const module = findModule(positionals[0] as string);
  if (module === undefined) {
    return writeFailure(
      usageError(`Unknown command "${positionals[0]}".`, 'Run "nova --help" to see the command tree.'),
      { json: wants.json },
      streams,
    );
  }

  if (wants.help && positionals.length === 1) {
    const sole = module.verbs.find((verb) => verb.verb === null);
    streams.stdout(sole === undefined ? renderModuleHelp(module) : renderVerbHelp(sole));
    return 0;
  }

  const resolution = resolveVerb(module, positionals);
  if ('error' in resolution) {
    if (wants.help) {
      streams.stdout(renderModuleHelp(module));
      return 0;
    }
    return writeFailure(resolution.error, { json: wants.json }, streams);
  }

  const { verb, rest } = resolution;
  if (wants.help) {
    streams.stdout(renderVerbHelp(verb));
    return 0;
  }

  let bound: BoundArgs;
  try {
    bound = bindArgs(raw, rest, [...GLOBAL_FLAGS, ...verb.flags], verb.command);
    checkPositionals(verb, rest);
  } catch (error) {
    return writeFailure(error, { json: wants.json }, streams);
  }

  const options: GlobalOptions = {
    repo: bound.get('repo'),
    json: bound.has('json') || wants.json,
  };

  const context: CliContext = {
    command: verb.command,
    args: bound,
    options,
    env,
    cwd: process.cwd(),
    now: new Date(),
    streams,
  };

  try {
    const result = await verb.run(context);
    if (result.silent !== true) writeSuccess(result, options, streams);
    return result.exitCode ?? 0;
  } catch (error) {
    return writeFailure(error, { json: options.json }, streams);
  }
}
