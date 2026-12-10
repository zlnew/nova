import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

interface PackageJson {
  private?: boolean;
  type?: string;
  engines?: { node?: string };
  scripts?: Record<string, string>;
}

const root = new URL('../../', import.meta.url);
const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8')) as PackageJson;

test('the package declares the build, lint, prepack, test and typecheck scripts', () => {
  assert.deepEqual(Object.keys(pkg.scripts ?? {}).sort(), ['build', 'lint', 'prepack', 'test', 'typecheck']);
  assert.match(pkg.scripts?.typecheck ?? '', /tsc/);
  assert.match(pkg.scripts?.lint ?? '', /tsc/);
  assert.equal(pkg.scripts?.test, 'node --test');
  assert.match(pkg.scripts?.build ?? '', /tsc/);
});

test('the package is ESM on Node 24 and keeps its lockfile', () => {
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.engines?.node, '>=24.0.0');
  assert.equal(pkg.private, undefined);
  assert.equal(existsSync(new URL('package-lock.json', root)), true);
});

test('the build output is not tracked by git, and the lockfile is', () => {
  const ignore = readFileSync(new URL('.gitignore', root), 'utf8').split('\n');
  assert.ok(ignore.includes('node_modules/'), 'node_modules is ignored');
  assert.ok(ignore.includes('dist/'), 'dist is ignored');
  assert.equal(ignore.includes('package-lock.json'), false, 'the lockfile is tracked');
});
