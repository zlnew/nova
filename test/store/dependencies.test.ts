import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

interface PackageJson {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

const pkg = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
) as PackageJson;

/** Allowed runtime packages; adding one needs a decision record and approval first. */
const RUNTIME_DEPENDENCIES = ['@modelcontextprotocol/sdk', 'yaml'];

/** Allowed development packages. */
const DEV_DEPENDENCIES = ['@types/node', 'typescript'];

test('NFR-11.3 runtime dependencies are only yaml and @modelcontextprotocol/sdk', () => {
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies'] as const) {
    const unsupported = Object.keys(pkg[field] ?? {}).filter((name) => !RUNTIME_DEPENDENCIES.includes(name));
    assert.deepEqual(unsupported, [], `${field} holds only approved packages`);
  }
});

test('development dependencies are only typescript and @types/node', () => {
  assert.deepEqual(Object.keys(pkg.devDependencies ?? {}).sort(), DEV_DEPENDENCIES);
});
