import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { sha256Hex } from '../../src/core/canonical.ts';
import { gateResults, outcomeOf } from '../../src/runner/evidence.ts';
import {
  isRepoRelativePath,
  MAX_DIFF_PATHS,
  runStaticGates,
  type GateInputs,
} from '../../src/runner/gates.ts';
import { check, fixture } from '../runner/helpers.ts';

/** The digest of a version this test never approves: only the paths are judged here. */
const NOTHING_APPROVED = sha256Hex('no config version was approved in this test');

function gates(overrides: Partial<GateInputs> = {}): GateInputs {
  return {
    config_digest: NOTHING_APPROVED,
    allowed_paths: [],
    task_allowed_paths: [],
    check_files: [],
    ...overrides,
  };
}

test('FR-407.1 a diff touching a path outside the allowed paths fails and lists the paths', async () => {
  const f = fixture();
  try {
    const base = f.rev('main');
    const head = f.commit('feature/paths', base, { 'src/a.ts': 'a\n', 'docs/notes.md': 'n\n' }, 'work');
    const result = await f.run({
      head,
      targetTip: base,
      checks: [check('unit', 'true')],
      gates: gates({ allowed_paths: ['src/**'] }),
    });

    const decided = result.gates ?? [];
    assert.deepEqual(
      decided.map((gate) => [gate.gate, gate.result]),
      [
        ['allowed-paths', 'FAIL'],
        ['config-change', 'PASS'],
        ['test-integrity', 'PASS'],
      ],
    );
    const refused = decided[0]?.findings ?? [];
    assert.deepEqual(
      refused.map((finding) => [finding.file, finding.kind]),
      [['docs/notes.md', 'path_not_allowed']],
    );
    assert.match(decided[0]?.summary ?? '', /docs\/notes\.md/);

    // The gate is one evidence row, and a path nobody allowed sends the change back to the agent.
    const { rows, verdicts } = gateResults(result, f.blobs);
    const row = rows.find((entry) => entry.gate === 'allowed-paths');
    assert.equal(row?.result, 'FAIL');
    assert.deepEqual(row?.findings.map((finding) => finding.file), ['docs/notes.md']);
    assert.equal(row?.check, null);
    assert.equal(row?.exit_code, null);
    assert.equal(rows.find((entry) => entry.gate === 'checks')?.result, 'PASS', 'the check itself passed');
    assert.equal(outcomeOf(verdicts, false).state, 'CHANGES_REQUESTED');
  } finally {
    f.dispose();
  }
});

test('FR-407.1 a rename is judged on both of its paths', async () => {
  const f = fixture();
  try {
    const identity = ['-c', 'user.name=Owner', '-c', 'user.email=owner@example.test'];
    const content = 'a line that survives the rename unchanged\n';
    // The old path is in the merge base, so git reports the change as a rename of two paths.
    const base = f.commit('main', f.rev('main'), { 'docs/a.md': content }, 'add the doc');
    f.git(f.seed, ['checkout', '--quiet', '-B', 'feature/rename', base]);
    mkdirSync(join(f.seed, 'src'), { recursive: true });
    f.git(f.seed, ['mv', 'docs/a.md', 'src/a.ts']);
    f.git(f.seed, [...identity, 'commit', '--quiet', '--message', 'rename the doc']);
    f.git(f.seed, ['push', '--quiet', 'origin', 'feature/rename']);
    const head = f.git(f.seed, ['rev-parse', 'HEAD']).trim();

    const result = await f.run({ head, targetTip: base, gates: gates({ allowed_paths: ['src/**'] }) });
    const allowed = (result.gates ?? []).find((gate) => gate.gate === 'allowed-paths');
    assert.equal(allowed?.result, 'FAIL', 'the old path is outside the allowed paths');
    assert.deepEqual(
      allowed?.findings.map((finding) => finding.file),
      ['docs/a.md'],
    );
  } finally {
    f.dispose();
  }
});

test('FR-407.1 with no allowed paths declared the gate passes and says so', async () => {
  const f = fixture();
  try {
    const base = f.rev('main');
    const head = f.commit('feature/open', base, { 'anything/at/all.md': 'x\n', 'src/a.ts': 'a\n' }, 'work');
    const result = await f.run({ head, targetTip: base, gates: gates() });

    const allowed = (result.gates ?? []).find((gate) => gate.gate === 'allowed-paths');
    assert.equal(allowed?.result, 'PASS');
    const said = allowed?.findings ?? [];
    assert.deepEqual(
      said.map((finding) => finding.kind),
      ['no_allowed_paths'],
    );
    assert.match(said[0]?.text ?? '', /every path/);
    assert.match(allowed?.summary ?? '', /no allowed paths are declared/);
  } finally {
    f.dispose();
  }
});

test('FR-407.1 a task narrows the profile paths and never widens them', async () => {
  const f = fixture();
  try {
    const base = f.rev('main');
    const head = f.commit('feature/narrow', base, { 'src/core/db.ts': 'db\n', 'src/other.ts': 'o\n' }, 'work');

    // The task's own list is the narrower one: only the file outside it is refused.
    const narrowed = await f.run({
      head,
      targetTip: base,
      gates: gates({ allowed_paths: ['src/**'], task_allowed_paths: ['src/core/**'] }),
    });
    const narrowedGate = (narrowed.gates ?? []).find((gate) => gate.gate === 'allowed-paths');
    assert.equal(narrowedGate?.result, 'FAIL');
    assert.deepEqual(
      narrowedGate?.findings.map((finding) => [finding.file, finding.text]),
      [['src/other.ts', "the task's allowed paths do not match this path"]],
    );

    // A task list wider than the profile's widens nothing: the profile still refuses.
    const widened = await f.run({
      head,
      targetTip: base,
      gates: gates({ allowed_paths: ['src/core/**'], task_allowed_paths: ['**'] }),
    });
    const widenedGate = (widened.gates ?? []).find((gate) => gate.gate === 'allowed-paths');
    assert.equal(widenedGate?.result, 'FAIL');
    assert.deepEqual(
      widenedGate?.findings.map((finding) => [finding.file, finding.text]),
      [['src/other.ts', "the profile's allowed paths do not match this path"]],
    );
  } finally {
    f.dispose();
  }
});

test('FR-407.1 a path that is not repo-relative is never matched by an allowed glob', () => {
  for (const path of ['/src/a.ts', '../src/a.ts', 'src/../a.ts', 'src\\a.ts', '']) {
    assert.equal(isRepoRelativePath(path), false, path);
  }
  for (const path of ['src/a.ts', 'src', 'src/core/db.ts', '.github/workflows/ci.yml']) {
    assert.equal(isRepoRelativePath(path), true, path);
  }
});

test('FR-407.1 a diff naming more than the bound is a finding, not a hang', async () => {
  assert.equal(MAX_DIFF_PATHS, 10_000);
  const f = fixture();
  try {
    const base = f.rev('main');
    const files: Record<string, string> = {};
    for (let index = 0; index < 7; index += 1) files[`src/file-${String(index)}.ts`] = `${String(index)}\n`;
    const head = f.commit('feature/many', base, files, 'many files');

    // The bound a real run uses is 10,000; a tighter one is passed here so the test stays quick.
    const started = Date.now();
    const decided = await runStaticGates({
      clone: f.upstream,
      head,
      target_tip: base,
      merge: head,
      inputs: gates({ allowed_paths: ['src/**'] }),
      blobs: f.blobs,
      env: f.env,
      maxPaths: 5,
    });

    assert.deepEqual(
      decided.map((gate) => [gate.gate, gate.result]),
      [
        ['allowed-paths', 'INCONCLUSIVE'],
        ['config-change', 'INCONCLUSIVE'],
      ],
    );
    assert.match(decided[0]?.summary ?? '', /more than 5 paths/);
    assert.deepEqual(
      decided[0]?.findings.map((finding) => finding.kind),
      ['diff_too_large'],
    );
    assert.ok(Date.now() - started < 30_000, 'the read stops at the bound');
  } finally {
    f.dispose();
  }
});

test('FR-407.1 a diff that could not be read because the run was stopped is not called too large', async () => {
  const f = fixture();
  try {
    const base = f.rev('main');
    const head = f.commit('feature/stopped', base, { 'src/a.ts': 'a\n' }, 'one file');
    const stopped = new AbortController();
    stopped.abort();

    const decided = await runStaticGates({
      clone: f.upstream,
      head,
      target_tip: base,
      merge: head,
      inputs: gates({ allowed_paths: ['src/**'] }),
      blobs: f.blobs,
      env: f.env,
      signal: stopped.signal,
    });

    assert.equal(decided[0]?.result, 'INCONCLUSIVE');
    assert.deepEqual(
      decided[0]?.findings.map((finding) => finding.kind),
      ['diff_unreadable'],
    );
  } finally {
    f.dispose();
  }
});
