import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  runTestIntegrityGate,
  type TestIntegrityOptions,
} from '../../src/runner/integrity.ts';
import type { GateEvidence } from '../../src/runner/types.ts';
import type { Fixture } from '../runner/helpers.ts';

/**
 * The gate run straight against a fixture's upstream.
 *
 * A test that judges the gate's findings and not the run around it reads the bare repository
 * the fixture pushes to, by sha, which is the same content a run would read and costs no
 * checkout.
 */
export function integrity(
  f: Fixture,
  head: string,
  base: string,
  options: Partial<TestIntegrityOptions> = {},
): Promise<GateEvidence> {
  return runTestIntegrityGate({
    clone: f.upstream,
    head,
    target_tip: base,
    env: f.env,
    ...options,
  });
}

/** How many base commits the tests of one process have made, so each gets a branch of its own. */
let bases = 0;

/**
 * A base commit holding `files`, on a branch of its own.
 *
 * The fixture's own `main` never moves, so a test that wants a second history to judge starts
 * from the same place as the first.
 */
export function baseWith(f: Fixture, files: Record<string, string>): string {
  bases += 1;
  return f.commit(`base-${String(bases)}`, f.rev('main'), files, 'a base to judge against');
}

/** One committed, pushed change to the fixture's history, made by `change` in the seed clone. */
export function commitChange(
  f: Fixture,
  branch: string,
  from: string,
  message: string,
  change: (seed: string) => void,
): string {
  f.git(f.seed, ['checkout', '--quiet', '-B', branch, from]);
  change(f.seed);
  f.git(f.seed, ['add', '-A']);
  f.git(f.seed, ['commit', '--quiet', '-m', message]);
  f.git(f.seed, ['push', '--quiet', 'origin', branch]);
  return f.git(f.seed, ['rev-parse', 'HEAD']).trim();
}

/** Writes one file under the seed clone. */
export function write(seed: string, path: string, text: string): void {
  const target = join(seed, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text);
}

/** Removes one file from the seed clone. */
export function remove(seed: string, path: string): void {
  rmSync(join(seed, path), { force: true });
}

/** Moves one file inside the seed clone, so git reports a rename. */
export function move(f: Fixture, from: string, to: string): void {
  mkdirSync(dirname(join(f.seed, to)), { recursive: true });
  f.git(f.seed, ['mv', from, to]);
}

/** The `[file, kind]` pairs of one gate's findings, in the order the gate reported them. */
export function pairs(gate: GateEvidence): Array<[string, string]> {
  return gate.findings.map((finding) => [finding.file, finding.kind]);
}

/** The `[line, kind]` pairs of one gate's findings, for a test that is about where they are. */
export function lines(gate: GateEvidence): Array<[number | null, string]> {
  return gate.findings.map((finding) => [finding.line, finding.kind]);
}
