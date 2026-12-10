import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

test('the package is publishable under its settled public name', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.name, '@zlnew/nova');
  assert.equal(pkg.private, undefined);
  assert.equal(pkg.publishConfig?.access, 'public');
});
