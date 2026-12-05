import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

/** Files on the client path: every command except `serve` runs through them. */
const CLIENT_FILES = [
  'client.ts',
  'output.ts',
  'args.ts',
  'format.ts',
  'help.ts',
  'types.ts',
  'version.ts',
  'commands/status.ts',
];

const FORBIDDEN = ['node:sqlite', 'store/db.ts', 'store/migrations.ts', 'service/server.ts'];

test('FR-701.1 the client half of the CLI drags in no store code', () => {
  for (const file of CLIENT_FILES) {
    const source = readFileSync(new URL(`../../src/cli/${file}`, import.meta.url), 'utf8');
    for (const forbidden of FORBIDDEN) {
      assert.ok(!source.includes(forbidden), `src/cli/${file} references ${forbidden}; only the service may open the database`);
    }
  }
});
