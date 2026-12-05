#!/usr/bin/env node
/**
 * The `nova` executable.
 *
 * An installed package runs the built tree; a checkout without `dist/` runs the TypeScript
 * sources directly, which Node executes by stripping types. Both paths set the exit code
 * themselves.
 */
import { existsSync } from 'node:fs';

const built = new URL('../dist/cli/index.js', import.meta.url);
const source = new URL('../src/cli/index.ts', import.meta.url);

await import((existsSync(built) ? built : source).href);
