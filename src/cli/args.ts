/**
 * Declarative flag grammar and strict argv parsing.
 *
 * Every command declares the flags it accepts; the dispatcher merges the global flags in.
 * Parsing is a pure function over argv plus that declaration, so an unknown flag, a missing
 * value or a repeated flag is a usage error (exit 2) rather than a silent no-op.
 */
import { usageError } from '../core/errors.ts';

/** Value shape of a flag. */
export type FlagKind = 'boolean' | 'string' | 'optional-string' | 'int';

export interface FlagDef {
  /** Long name without the leading `--`. */
  readonly name: string;
  readonly kind: FlagKind;
  /** Single-character alias without the leading `-`. */
  readonly short?: string;
  /** Placeholder shown in help, e.g. `<path|id>`. */
  readonly placeholder?: string;
  /** Smallest accepted value for `int` flags. */
  readonly min?: number;
  /** Largest accepted value for `int` flags. */
  readonly max?: number;
  /** Accepts repeated occurrences; without it a repeat is a usage error. */
  readonly repeatable?: boolean;
  readonly description: string;
}

/** Flags accepted by every command. */
export const GLOBAL_FLAGS: readonly FlagDef[] = [
  {
    name: 'repo',
    kind: 'string',
    placeholder: '<path|id>',
    description: 'Target repo (default: the repo containing the current directory)',
  },
  { name: 'json', kind: 'boolean', description: 'Emit one machine-readable JSON envelope on stdout' },
  { name: 'help', kind: 'boolean', short: 'h', description: 'Scoped help for this command' },
  { name: 'version', kind: 'boolean', description: 'Print the version and exit 0' },
];

interface FlagIndex {
  readonly long: Map<string, FlagDef>;
  readonly short: Map<string, FlagDef>;
}

function indexFlags(defs: readonly FlagDef[]): FlagIndex {
  const long = new Map<string, FlagDef>();
  const short = new Map<string, FlagDef>();
  for (const def of defs) {
    long.set(def.name, def);
    if (def.short !== undefined) short.set(def.short, def);
  }
  return { long, short };
}

export interface RawArgs {
  /** Non-flag tokens, in argv order. */
  readonly positionals: string[];
  /** Flag name to every value supplied; booleans store `'true'`. */
  readonly flags: Map<string, string[]>;
}

function pushFlag(flags: Map<string, string[]>, name: string, value: string): void {
  const existing = flags.get(name);
  if (existing === undefined) flags.set(name, [value]);
  else existing.push(value);
}

function flagLabel(def: FlagDef): string {
  return def.placeholder === undefined ? `--${def.name}` : `--${def.name} ${def.placeholder}`;
}

function parseIntegerValue(def: FlagDef, raw: string): number {
  const minimum = def.min ?? Number.MIN_SAFE_INTEGER;
  const maximum = def.max ?? Number.MAX_SAFE_INTEGER;
  if (!/^-?[0-9]+$/.test(raw)) {
    throw usageError(`Flag ${flagLabel(def)} expects an integer, got ${JSON.stringify(raw)}.`, `Pass a whole number for --${def.name}.`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw usageError(
      `Flag ${flagLabel(def)} must be an integer from ${minimum} to ${maximum}, got ${JSON.stringify(raw)}.`,
      `Pass a whole number in that range for --${def.name}.`,
    );
  }
  return value;
}

/**
 * Splits argv into positionals and flag values.
 *
 * `defs` must hold every flag the binary understands; declining a declaration there is the
 * parser's only unknown-flag signal.
 */
export function tokenize(argv: readonly string[], defs: readonly FlagDef[]): RawArgs {
  const index = indexFlags(defs);
  const positionals: string[] = [];
  const flags = new Map<string, string[]>();

  for (let cursor = 0; cursor < argv.length; cursor += 1) {
    const token = argv[cursor] as string;

    if (token === '--') {
      positionals.push(...argv.slice(cursor + 1));
      break;
    }

    if (token.startsWith('--')) {
      const body = token.slice(2);
      const equals = body.indexOf('=');
      const name = equals === -1 ? body : body.slice(0, equals);
      const inline = equals === -1 ? undefined : body.slice(equals + 1);
      const def = index.long.get(name);
      if (def === undefined) {
        throw usageError(`Unknown flag "--${name}".`, 'Run "nova <command> --help" to see the flags it accepts.');
      }
      if (def.kind === 'boolean') {
        if (inline !== undefined) {
          throw usageError(`Flag "--${name}" does not take a value.`, `Pass "--${name}" on its own.`);
        }
        pushFlag(flags, name, 'true');
        continue;
      }
      if (def.kind === 'optional-string') {
        if (inline !== undefined) {
          pushFlag(flags, name, inline);
          continue;
        }
        const next = argv[cursor + 1];
        if (next !== undefined && next !== '--' && !next.startsWith('-')) {
          pushFlag(flags, name, next);
          cursor += 1;
        } else {
          pushFlag(flags, name, '');
        }
        continue;
      }
      let value = inline;
      if (value === undefined) {
        const next = argv[cursor + 1];
        if (next === undefined) {
          throw usageError(`Flag ${flagLabel(def)} requires a value.`, `Pass a value after --${def.name}.`);
        }
        value = next;
        cursor += 1;
      }
      pushFlag(flags, name, def.kind === 'int' ? String(parseIntegerValue(def, value)) : value);
      continue;
    }

    if (token.startsWith('-') && token !== '-') {
      const body = token.slice(1);
      const equals = body.indexOf('=');
      const name = equals === -1 ? body : body.slice(0, equals);
      const inline = equals === -1 ? undefined : body.slice(equals + 1);
      const def = name.length === 1 ? index.short.get(name) : undefined;
      if (def === undefined) {
        throw usageError(`Unknown flag "-${name}".`, 'Run "nova <command> --help" to see the flags it accepts.');
      }
      if (def.kind === 'boolean') {
        if (inline !== undefined) {
          throw usageError(`Flag "-${name}" does not take a value.`, `Pass "-${name}" on its own.`);
        }
        pushFlag(flags, def.name, 'true');
        continue;
      }
      let value = inline;
      if (value === undefined) {
        const next = argv[cursor + 1];
        if (next === undefined) {
          throw usageError(`Flag -${name} ${def.placeholder ?? '<value>'} requires a value.`, `Pass a value after -${name}.`);
        }
        value = next;
        cursor += 1;
      }
      pushFlag(flags, def.name, def.kind === 'int' ? String(parseIntegerValue(def, value)) : value);
      continue;
    }

    positionals.push(token);
  }

  return { positionals, flags };
}

/** Typed view of the flags one command actually accepts. */
export interface BoundArgs {
  readonly positionals: readonly string[];
  has(name: string): boolean;
  get(name: string): string | undefined;
  getAll(name: string): string[];
  int(name: string): number | undefined;
}

/**
 * Rejects flags that belong to another command, repeats a non-repeatable flag, and returns
 * typed accessors for the rest.
 */
export function bindArgs(
  raw: RawArgs,
  positionals: readonly string[],
  allowed: readonly FlagDef[],
  command: string,
): BoundArgs {
  const byName = new Map(allowed.map((def) => [def.name, def]));

  for (const [name, values] of raw.flags) {
    const def = byName.get(name);
    if (def === undefined) {
      throw usageError(
        `Unknown flag "--${name}" for command "${command}".`,
        `Accepted flags for ${command}: ${allowed.map((entry) => `--${entry.name}`).join(', ')}.`,
      );
    }
    if (def.repeatable !== true && values.length > 1) {
      throw usageError(`Flag "--${name}" was given ${values.length} times.`, `Pass --${name} at most once for ${command}.`);
    }
  }

  const valuesOf = (name: string): string[] => raw.flags.get(name) ?? [];

  return {
    positionals,
    has: (name) => raw.flags.has(name),
    get: (name) => valuesOf(name)[0],
    getAll: (name) => valuesOf(name),
    int: (name) => {
      const value = valuesOf(name)[0];
      return value === undefined ? undefined : Number(value);
    },
  };
}

/** Fails exit 2 when a required flag is absent. */
export function requireFlag(args: BoundArgs, name: string, command: string): string {
  const value = args.get(name);
  if (value === undefined) {
    throw usageError(
      `Missing required flag "--${name}" for ${command}.`,
      `Pass --${name} <value>; "nova ${command.split('.').join(' ')} --help" shows the full usage.`,
    );
  }
  return value;
}

/** Splits `a,b` and repeated values into a trimmed, non-empty list. */
export function splitList(values: readonly string[]): string[] {
  const items: string[] = [];
  for (const value of values) {
    for (const part of value.split(',')) {
      const trimmed = part.trim();
      if (trimmed !== '') items.push(trimmed);
    }
  }
  return items;
}
