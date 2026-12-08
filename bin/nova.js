#!/usr/bin/env node
/**
 * The `nova` executable.
 *
 * An installed package runs the built tree; a checkout without `dist/` runs the TypeScript
 * sources directly, which Node executes by stripping types. Both paths set the exit code
 * themselves. A package that was packed without a build has neither, so say that instead of
 * raising a module error the owner cannot act on.
 */
import { existsSync } from 'node:fs';

const built = new URL('../dist/cli/index.js', import.meta.url);
const source = new URL('../src/cli/index.ts', import.meta.url);

if (existsSync(built)) {
  await import(built.href);
} else if (existsSync(source)) {
  await import(source.href);
} else {
  process.stderr.write(
    'nova: this install has no build output and no sources; the package was packed without a build.\n' +
      'nova: hint: reinstall it with "npm install -g ./nova-<version>.tgz", and pack a release with "npm run build && npm pack".\n',
  );
  process.exitCode = 1;
}
