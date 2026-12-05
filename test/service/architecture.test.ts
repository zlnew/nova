import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const SRC = fileURLToPath(new URL('../../src/', import.meta.url));
const CLI_ENTRY = join(SRC, 'cli', 'run.ts');
/** The one module that hosts the service inside the `nova` binary. */
const SERVICE_HOST = join(SRC, 'service', 'server.ts');

const IMPORT_STATEMENT = /(?:^|\n)\s*(?:import|export)\s+([^;'"]*?)\s+from\s+'([^']+)'/g;

/** A clause that only names types is erased at run time and cannot open anything. */
function isTypeOnly(clause: string): boolean {
  const trimmed = clause.trim();
  if (/^type\s/.test(trimmed)) return true;
  const braces = trimmed.match(/^\{([^}]*)\}$/);
  if (braces === null) return false;
  const names = (braces[1] ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
  return names.length > 0 && names.every((name) => /^type\s/.test(name));
}

/** Imported files that exist at run time, resolved and absolute. */
function runtimeImports(file: string): string[] {
  const source = readFileSync(file, 'utf8');
  const files: string[] = [];
  for (const match of source.matchAll(IMPORT_STATEMENT)) {
    const clause = match[1] ?? '';
    const specifier = match[2] ?? '';
    if (!specifier.startsWith('.') || isTypeOnly(clause)) continue;
    const target = resolve(dirname(file), specifier);
    if (existsSync(target)) files.push(target);
  }
  return files;
}

function sourceFiles(directory: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) found.push(...sourceFiles(path));
    else if (entry.name.endsWith('.ts')) found.push(path);
  }
  return found;
}

test('FR-701.1 apart from the serve command, the CLI cannot reach the database', () => {
  const seen = new Set<string>();
  const queue = [CLI_ENTRY];
  const offenders: string[] = [];

  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (seen.has(file) || file === SERVICE_HOST) continue;
    seen.add(file);

    const source = readFileSync(file, 'utf8');
    const opensDatabase = source.includes("'node:sqlite'");
    const isStore = file === join(SRC, 'store', 'db.ts') || file === join(SRC, 'store', 'migrations.ts');
    if (opensDatabase || isStore) offenders.push(relative(SRC, file));

    queue.push(...runtimeImports(file));
  }

  assert.ok(seen.size > 5, 'the walk must cover the CLI module graph');
  assert.deepEqual(offenders, [], 'only the service host may open the database');
});

test('FR-701.1 only the serve command imports the service host', () => {
  const importers = sourceFiles(join(SRC, 'cli'))
    .filter((file) => runtimeImports(file).includes(SERVICE_HOST))
    .map((file) => relative(SRC, file));

  assert.deepEqual(importers, [join('cli', 'commands', 'serve.ts')]);
});
