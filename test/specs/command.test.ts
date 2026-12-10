import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { main } from '../../src/cli/run.ts';
import { sha256Hex } from '../../src/core/canonical.ts';
import { childEnv, runNova, sandbox, startService } from '../process/helpers.ts';
import { appFake } from '../access/helpers.ts';
import { cloneWithRemote } from '../registry/helpers.ts';
import { SPEC_PATH, configText } from './helpers.ts';

/** The program under test, run by Node with its types stripped. */
const CLI_ENTRY = new URL('../../src/cli/index.ts', import.meta.url).pathname;

interface Envelope<T> {
  ok: boolean;
  data: T;
}

function dataOf<T>(run: { stdout: string }): T {
  const envelope = JSON.parse(run.stdout) as Envelope<T>;
  assert.equal(envelope.ok, true);
  return envelope.data;
}

function printedDigest(output: string): string | undefined {
  return output.match(/Digest:\s+([0-9a-f]{8})/)?.[1];
}

interface TerminalRun {
  readonly code: number | null;
  readonly output: string;
}

/** Runs `nova spec approve <path>` under a pseudo-terminal, answering the digest prompt. */
function approveInTerminal(command: string, cwd: string, home: string, env: Record<string, string>): Promise<TerminalRun> {
  const child = spawn('script', ['-q', '-e', '-c', command, '/dev/null'], {
    cwd,
    env: childEnv(home, env),
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  return new Promise((resolve, reject) => {
    let output = '';
    let answered = false;

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`nova spec approve did not finish:\n${output}`));
    }, 30_000);

    const read = (chunk: Buffer): void => {
      output += chunk.toString('utf8');
      if (answered || !output.includes('type the digest:')) return;
      answered = true;
      child.stdin?.write(`${printedDigest(output) ?? ''}\n`);
    };

    child.stdout?.on('data', read);
    child.stderr?.on('data', read);
    child.stdin?.on('error', () => {
      // The child may exit before its answer is read; its exit code is the observation.
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}

const SPEC = `---
id: app-v1
phase: 1
---

### FR-101 Read requirements from files · business-rule
Source: an owner note
- FR-101.1 WHEN Nova reads a spec folder, it SHALL list every requirement. Verify: auto
`;

const SPEC_EDITED = `${SPEC}
### FR-102 Approve a version
- FR-102.1 Nova SHALL store the sha256 of what it approved. Verify: check:unit
`;

test('nova spec approve is an owner decision and refuses --json', async () => {
  const captured = { out: '', err: '' };
  const streams = {
    stdout: (text: string) => {
      captured.out += text;
    },
    stderr: (text: string) => {
      captured.err += text;
    },
  };
  const code = await main(['spec', 'approve', 'docs/specs/requirements.md', '--json'], streams, process.env);
  assert.equal(code, 6);
  assert.match(captured.err, /owner decision/);
  assert.equal(captured.out, '');
});

test('the owner approves a spec file through the service and the terminal; until then nothing binds', async () => {
  const box = sandbox();
  const { fake, env } = await appFake(box.root, 'octocat');
  const workspaceDir = box.path('personal');
  mkdirSync(workspaceDir);

  try {
    const service = await startService(box.home, { env });
    try {
      const workspace = await runNova(box.home, ['workspace', 'add', workspaceDir, '--name', 'personal', '--json'], { env });
      assert.equal(workspace.code, 0, workspace.stderr);
      const project = await runNova(box.home, ['project', 'add', 'app', '--workspace', 'personal', '--json'], { env });
      assert.equal(project.code, 0, project.stderr);

      const clone = cloneWithRemote(box.root, 'app', 'git@github.com:acme/app.git');
      const added = await runNova(box.home, ['repo', 'add', clone, '--project', 'app', '--account', 'octocat', '--json'], { env });
      assert.equal(added.code, 0, added.stderr);

      writeFileSync(`${clone}/nova.yaml`, configText({ specs: [SPEC_PATH] }));
      mkdirSync(`${clone}/docs/specs`, { recursive: true });
      writeFileSync(`${clone}/${SPEC_PATH}`, SPEC);
      const configApproved = await approveInTerminal(
        `${process.execPath} ${JSON.stringify(CLI_ENTRY)} config approve`,
        clone,
        box.home,
        env,
      );
      assert.equal(configApproved.code, 0, configApproved.output);

      // Nothing is approved yet: the folder is listed, the bytes are not.
      const listing = dataOf<{ repo: string; files: Array<{ path: string; changed: boolean; requirements: Array<{ id: string; domain: string | null; acs: Array<{ id: string; verify: string[] }> }> }> }>(
        await runNova(box.home, ['spec', 'list', '--json'], { env, cwd: clone }),
      );
      assert.equal(listing.repo, 'acme/app');
      assert.equal(listing.files.length, 1);
      assert.equal(listing.files[0]?.path, SPEC_PATH);
      assert.equal(listing.files[0]?.changed, true);
      assert.deepEqual(
        listing.files[0]?.requirements.map((requirement) => [requirement.id, requirement.domain, requirement.acs.map((ac) => [ac.id, ac.verify])]),
        [['FR-101', 'business-rule', [['FR-101.1', ['auto']]]]],
      );
      const missing = await runNova(box.home, ['spec', 'show', SPEC_PATH, '--json'], { env, cwd: clone });
      assert.equal(missing.code, 3, missing.stderr);

      // Without a terminal the decision is refused and nothing is recorded.
      const noTerminal = await runNova(box.home, ['spec', 'approve', SPEC_PATH], { env, cwd: clone });
      assert.equal(noTerminal.code, 6, noTerminal.stderr);
      assert.match(`${noTerminal.stdout}${noTerminal.stderr}`, /interactive terminal/);

      // In a terminal the owner sees the diff and types the digest back.
      writeFileSync(`${clone}/${SPEC_PATH}`, SPEC_EDITED);
      const approved = await approveInTerminal(
        `${process.execPath} ${JSON.stringify(CLI_ENTRY)} spec approve ${SPEC_PATH}`,
        clone,
        box.home,
        env,
      );
      assert.equal(approved.code, 0, approved.output);
      assert.match(approved.output, /Decision: spec\.approve/);
      assert.match(approved.output, /new_digest:/);
      assert.match(approved.output, /\+### FR-102 Approve a version/);
      assert.match(approved.output, /recorded decision /);

      // The bytes are in the state directory's content-addressed store, named by their sha256.
      const digest = sha256Hex(SPEC_EDITED);
      const stored = join(box.home, 'blobs', 'sha256', digest.slice(0, 2), digest);
      assert.equal(existsSync(stored), true, `approved bytes are filed at ${stored}`);
      assert.equal(readFileSync(stored, 'utf8'), SPEC_EDITED);

      const shown = dataOf<{ bytes: string; digest: string; path: string }>(
        await runNova(box.home, ['spec', 'show', SPEC_PATH, '--json'], { env, cwd: clone }),
      );
      assert.equal(shown.bytes, SPEC_EDITED);
      assert.equal(shown.digest, digest);
      assert.equal(shown.path, SPEC_PATH);

      const clean = dataOf<{ files: Array<{ changed: boolean; diff: string }> }>(
        await runNova(box.home, ['spec', 'diff', '--json'], { env, cwd: clone }),
      );
      assert.deepEqual(
        clean.files.map((file) => [file.changed, file.diff]),
        [[false, '']],
      );
    } finally {
      await service.stop();
    }
  } finally {
    await fake.close();
    box.dispose();
  }
});
