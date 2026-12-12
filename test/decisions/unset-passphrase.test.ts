/**
 * What the owner is told when no passphrase is set (FR-803.3).
 *
 * The criterion is about the message the owner sees, not the object a handler throws: with no
 * passphrase set every owner decision is refused in both routes, and the refusal names
 * `nova passphrase set`. So these cases read the terminal's own output from a real command on
 * a real service, and the page the web route answers with, and nothing else.
 *
 * The terminal case also proves the pseudo-terminal echoes what is typed: a wrong digest comes
 * back on the screen, while the passphrase typed at the next prompt does not. Without that,
 * "the passphrase is absent from the output" would only mean the harness prints nothing.
 */
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { prepareDecision } from '../../src/decisions/challenge.ts';
import { createDecisionKinds } from '../../src/decisions/kinds.ts';
import { openDatabase } from '../../src/store/db.ts';
import { startUiListener } from '../../src/ui/listener.ts';
import { passphraseResetKind } from '../../src/ui/passphrase.ts';
import { appFake } from '../access/helpers.ts';
import { configText } from '../config/helpers.ts';
import {
  digestIn,
  novaCommand,
  runNova,
  sandbox,
  startService,
  terminalRun,
  type Sandbox,
  type TerminalRun,
} from '../process/helpers.ts';
import { cloneWithRemote } from '../registry/helpers.ts';
import { memoryLogger, serviceInfo } from '../service/helpers.ts';
import { PROBE_KIND, probeKind } from './probe.ts';

/** What the owner is meant to read: the command that sets a passphrase. */
const NAMES_THE_COMMAND = /nova passphrase set/;

/** A repo with a `nova.yaml` and no passphrase set: every owner decision must refuse. */
interface UnsetOwner {
  readonly box: Sandbox;
  readonly clone: string;
  readonly env: Record<string, string>;
  dispose(): Promise<void>;
}

async function unsetOwner(): Promise<UnsetOwner> {
  const box = sandbox();
  const { fake, env } = await appFake(box.root, 'octocat');
  mkdirSync(box.path('personal'));

  const service = await startService(box.home, { env });
  const workspace = await runNova(box.home, ['workspace', 'add', box.path('personal'), '--name', 'personal', '--json'], { env });
  assert.equal(workspace.code, 0, workspace.stderr);
  const project = await runNova(box.home, ['project', 'add', 'app', '--workspace', 'personal', '--json'], { env });
  assert.equal(project.code, 0, project.stderr);

  const clone = cloneWithRemote(box.root, 'app', 'git@github.com:acme/app.git');
  const added = await runNova(box.home, ['repo', 'add', clone, '--project', 'app', '--account', 'octocat', '--json'], { env });
  assert.equal(added.code, 0, added.stderr);
  writeFileSync(`${clone}/nova.yaml`, configText());

  return {
    box,
    clone,
    env,
    dispose: async () => {
      await service.stop();
      await fake.close();
      box.dispose();
    },
  };
}

/** Counts rows the running service wrote, from its state directory, after the fact. */
function countAt(owner: UnsetOwner, table: 'decisions' | 'challenges' | 'owner_secret'): number {
  const database = openDatabase(join(owner.box.home, 'nova.db'));
  try {
    return Number(database.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get()?.['total'] ?? 0);
  } finally {
    database.close();
  }
}

/** Runs `nova config approve` in a terminal, answering the digest prompt and then the passphrase. */
function approveInTerminal(
  owner: UnsetOwner,
  answer: { readonly digest: string; readonly passphrase: string },
): Promise<TerminalRun> {
  return terminalRun(
    novaCommand(['config', 'approve']),
    { cwd: owner.clone, home: owner.box.home, env: owner.env },
    [
      { wait: /type the digest:/, answer: (seen: string) => (answer.digest === '' ? digestIn(seen) : answer.digest) },
      { wait: /passphrase:/, answer: answer.passphrase },
    ],
    'nova config approve',
  );
}

test('[FR-803.3] with no passphrase set the terminal refuses and the owner is told to run `nova passphrase set`', async () => {
  const owner = await unsetOwner();
  try {
    assert.equal(countAt(owner, 'owner_secret'), 0, 'this state directory has no passphrase');

    const passphrase = 'never-set-passphrase';
    const run = await approveInTerminal(owner, { digest: '', passphrase });
    assert.equal(run.code, 6, run.output);
    assert.match(run.output, NAMES_THE_COMMAND, 'the owner is told which command sets one');
    assert.match(run.output, /No passphrase is set/, 'and why the decision was refused');
    assert.equal(run.output.includes(passphrase), false, 'the passphrase is typed with no echo');
    // Two typed inputs and no more: the digest, then the passphrase (NFR-13.1).
    assert.equal((run.output.match(/type the digest:/g) ?? []).length, 1);
    assert.equal((run.output.match(/passphrase:/g) ?? []).length, 1);

    // The same prompts, answered with a digest that is not the one printed: the echo the run
    // above relies on is real, so the absent passphrase above is not the harness silencing it.
    const echoed = await approveInTerminal(owner, { digest: 'c0ffee42', passphrase });
    assert.equal(echoed.code, 6, echoed.output);
    assert.match(echoed.output, /c0ffee42/, 'the terminal echoes what is typed at a prompt');
    assert.equal(echoed.output.includes(passphrase), false, 'while the passphrase prompt does not');

    assert.equal(countAt(owner, 'decisions'), 0, 'nothing is decided without a passphrase');
    const open = openDatabase(join(owner.box.home, 'nova.db'));
    try {
      const challenges = open.prepare('SELECT used_at FROM challenges').all();
      assert.ok(challenges.length >= 2, 'both runs prepared a decision for the owner to look at');
      for (const challenge of challenges) assert.equal(challenge['used_at'], null, 'neither challenge was spent');
    } finally {
      open.close();
    }
    const shown = await runNova(owner.box.home, ['config', 'show', '--json'], { env: owner.env, cwd: owner.clone });
    assert.equal(shown.code, 3, 'and no config version is approved');
  } finally {
    await owner.dispose();
  }
});

test('[FR-803.3] with no passphrase set the web route refuses and names the same command on the page', async () => {
  const now = new Date('2026-12-05T09:00:00.000Z');
  const db = openDatabase(':memory:');
  const kinds = createDecisionKinds([probeKind(), passphraseResetKind]);
  const context = { db, log: memoryLogger(), info: serviceInfo() };
  // Nothing is written to `owner_secret`: no passphrase is set.
  const listener = await startUiListener({ context, kinds, port: 0, now: () => now, allowedOrigins: [] });
  try {
    const prepared = prepareDecision(kinds, db, { kind: PROBE_KIND, subject: 'probe-subject', now });
    const typed = 'typed-into-the-page';
    const answer = await postForm(listener.port, `/decide/${prepared.challenge_id}`, {
      challenge_id: prepared.challenge_id,
      passphrase: typed,
    });

    assert.equal(answer.status, 403, answer.text);
    assert.match(answer.text, NAMES_THE_COMMAND, 'the page names the command that sets one');
    assert.equal(answer.text.includes(typed), false, 'the page does not echo what was typed');
    assert.equal(rowTotal(db, 'decisions'), 0, 'nothing is decided');
    assert.equal(db.prepare('SELECT used_at FROM challenges WHERE id = ?').get(prepared.challenge_id)?.['used_at'], null);
    assert.equal(rowTotal(db, 'owner_secret'), 0);
  } finally {
    await listener.close();
    db.close();
  }
});

/** Posts one HTML form to the UI listener, as the page's own form does. */
function postForm(
  port: number,
  path: string,
  form: Record<string, string>,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const body = new URLSearchParams(form).toString();
    const call = request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'POST',
        agent: false,
        headers: {
          host: `127.0.0.1:${port}`,
          origin: `http://127.0.0.1:${port}`,
          'content-type': 'application/x-www-form-urlencoded',
          'content-length': String(Buffer.byteLength(body)),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    call.on('error', reject);
    call.end(body);
  });
}

function rowTotal(db: ReturnType<typeof openDatabase>, table: 'decisions' | 'challenges' | 'owner_secret'): number {
  return Number(db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get()?.['total'] ?? 0);
}
