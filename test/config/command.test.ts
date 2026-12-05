import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { sha256Hex } from '../../src/core/canonical.ts';
import { childEnv, runNova, sandbox, startService } from '../process/helpers.ts';
import { appFake } from '../access/helpers.ts';
import { cloneWithRemote } from '../registry/helpers.ts';
import { configText } from './helpers.ts';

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

/** Runs `nova config approve` under a pseudo-terminal, answering the digest prompt. */
function approveInTerminal(cwd: string, home: string, env: Record<string, string>): Promise<TerminalRun> {
  const command = `${process.execPath} ${JSON.stringify(CLI_ENTRY)} config approve`;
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
      reject(new Error(`nova config approve did not finish:\n${output}`));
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

test('the owner approves a nova.yaml through the service and the terminal; until then nothing binds', async () => {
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

      const text = configText({
        rules: [{ source: 'feature/*', target: 'develop', merger: 'nova', profile: 'standard', method: 'squash' }],
      });
      writeFileSync(`${clone}/nova.yaml`, text);

      // No version is approved yet: there is nothing to show, and the working copy is draft.
      const missing = await runNova(box.home, ['config', 'show', '--json'], { env, cwd: clone });
      assert.equal(missing.code, 3, missing.stderr);
      const draft = dataOf<{ changed: boolean; approved_digest: string | null; diff: string }>(
        await runNova(box.home, ['config', 'diff', '--json'], { env, cwd: clone }),
      );
      assert.equal(draft.changed, true);
      assert.equal(draft.approved_digest, null);
      assert.match(draft.diff, /^\+/m);

      // Without a terminal the decision is refused and nothing is recorded.
      const noTerminal = await runNova(box.home, ['config', 'approve'], { env, cwd: clone });
      assert.equal(noTerminal.code, 6, noTerminal.stderr);
      assert.match(`${noTerminal.stdout}${noTerminal.stderr}`, /interactive terminal/);

      // In a terminal the owner sees the diff and the rule list, and types the digest back.
      const approved = await approveInTerminal(clone, box.home, env);
      assert.equal(approved.code, 0, approved.output);
      assert.match(approved.output, /Decision: config\.approve/);
      assert.match(approved.output, /new_digest:/);
      assert.match(approved.output, /rules\[0\]\.merger: nova/);
      assert.match(approved.output, /recorded decision /);

      // The bytes are in the state directory's content-addressed store, named by their sha256.
      const digest = sha256Hex(text);
      const stored = join(box.home, 'blobs', 'sha256', digest.slice(0, 2), digest);
      assert.equal(existsSync(stored), true, `approved bytes are filed at ${stored}`);
      assert.equal(readFileSync(stored, 'utf8'), text);

      const shown = dataOf<{ config: string; digest: string; name: string; account: string }>(
        await runNova(box.home, ['config', 'show', '--json'], { env, cwd: clone }),
      );
      assert.equal(shown.config, text);
      assert.equal(shown.digest, digest);
      assert.equal(shown.name, 'acme/app');
      assert.equal(shown.account, 'octocat');

      const clean = dataOf<{ changed: boolean }>(await runNova(box.home, ['config', 'diff', '--json'], { env, cwd: clone }));
      assert.equal(clean.changed, false);

      const detail = dataOf<{ repo: { status: string } }>(await runNova(box.home, ['repo', 'show', '--json'], { env, cwd: clone }));
      assert.equal(detail.repo.status, 'active');
    } finally {
      await service.stop();
    }
  } finally {
    await fake.close();
    box.dispose();
  }
});
