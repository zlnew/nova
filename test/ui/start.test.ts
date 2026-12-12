/**
 * Starting an owner decision from the web UI.
 *
 * Starting only prepares a challenge: one `challenges` row, no decision, and a page with the
 * passphrase form that finishes it. Everything that guards a UI commit guards a start too —
 * the host, the origin and the fetch site — because a start writes state as well.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BUILT_IN_DECISION_KINDS } from '../../src/decisions/kinds.ts';
import { PASSPHRASE_RESET_KIND } from '../../src/decisions/names.ts';
import { PASSPHRASE, countRows, uiSandbox, type UiSandbox } from './helpers.ts';
import { KEYS, REPO_ID, SPEC_PATH, SPEC_TEXT_V2, seedStartable } from '../decisions/startable-fixture.ts';

/** The fixture files one past decision so its versions have a foreign key; a start adds none. */
const SEEDED_DECISIONS = 1;

/** A UI listener over a store in which every startable item exists. */
async function startSandbox(): Promise<{ ui: UiSandbox; home: string; dispose(): Promise<void> }> {
  const home = mkdtempSync(join(tmpdir(), 'nova-ui-start-'));
  const ui = await uiSandbox({
    home,
    kinds: BUILT_IN_DECISION_KINDS.filter((kind) => kind.name !== PASSPHRASE_RESET_KIND),
  });
  try {
    seedStartable(ui.db, home);
  } catch (error) {
    await ui.dispose();
    rmSync(home, { recursive: true, force: true });
    throw error;
  }
  return {
    ui,
    home,
    dispose: async () => {
      await ui.dispose();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

test('[FR-804.8] a same-origin start prepares one challenge and shows its passphrase form', async () => {
  const sandbox = await startSandbox();
  try {
    const { ui } = sandbox;
    const answer = await ui.post('/decide/start', { kind: 'task.approve', subject: KEYS.proposed });
    assert.equal(answer.status, 200, answer.text);
    assert.equal(countRows(ui.db, 'challenges'), 1, 'one challenge was prepared');
    assert.equal(countRows(ui.db, 'decisions'), SEEDED_DECISIONS, 'nothing was decided by the start');

    const challenge = ui.db.prepare('SELECT id, kind, subject, digest FROM challenges').get();
    assert.ok(challenge !== undefined);
    assert.equal(challenge['kind'], 'task.approve');
    assert.equal(challenge['subject'], KEYS.proposed);
    assert.match(answer.text, new RegExp(`href="/decide/${String(challenge['id'])}|action="/decide/${String(challenge['id'])}"`), 'the answer is the form of the new challenge');
    assert.match(answer.text, /name="challenge_id"/, 'it carries the token of that challenge');
    assert.ok(answer.text.includes(String(challenge['digest'])), 'it shows the digest the passphrase finishes');
    assert.match(answer.text, /type="password"/, 'the owner types the passphrase there');

    const page = await ui.get(`/decide/${String(challenge['id'])}`);
    assert.equal(page.status, 200);
    assert.equal(page.text.includes(String(challenge['digest'])), true, 'the GET of that challenge is the same page');
  } finally {
    await sandbox.dispose();
  }
});

test('[FR-804.8] a start from another origin or fetch site is refused and writes nothing', async () => {
  const sandbox = await startSandbox();
  try {
    const { ui } = sandbox;
    const form = { kind: 'task.cancel', subject: KEYS.proposed };

    const foreign = await ui.post('/decide/start', form, { origin: 'http://127.0.0.1:1' });
    assert.equal(foreign.status, 403, 'a foreign Origin is refused');

    const crossSite = await ui.post('/decide/start', form, { 'sec-fetch-site': 'cross-site' });
    assert.equal(crossSite.status, 403, 'a cross-site fetch is refused');

    const sameSite = await ui.post('/decide/start', form, { 'sec-fetch-site': 'same-site' });
    assert.equal(sameSite.status, 403, 'a merely same-site fetch is refused too');

    const foreignHost = await ui.post('/decide/start', form, { host: 'evil.example:80', origin: 'http://evil.example:80' });
    assert.equal(foreignHost.status, 403, 'a request naming another host is refused');

    assert.equal(countRows(ui.db, 'challenges'), 0, 'no start wrote a challenge');
    assert.equal(countRows(ui.db, 'decisions'), SEEDED_DECISIONS, 'and none wrote a decision');
  } finally {
    await sandbox.dispose();
  }
});

test('[FR-804.8] a kind the table does not list cannot be started', async () => {
  const sandbox = await startSandbox();
  try {
    const { ui } = sandbox;
    const reset = await ui.post('/decide/start', { kind: PASSPHRASE_RESET_KIND, subject: 'passphrase', at: new Date().toISOString() });
    assert.equal(reset.status, 400, 'a terminal-only decision is not a form');
    assert.match(reset.text, /passphrase.reset/, 'the refusal names the kind it was asked for');

    const unknown = await ui.post('/decide/start', { kind: 'task.destroy', subject: KEYS.proposed });
    assert.equal(unknown.status, 400, 'an unknown kind is refused');

    assert.equal(countRows(ui.db, 'challenges'), 0, 'neither prepared a challenge');
    assert.equal(countRows(ui.db, 'decisions'), SEEDED_DECISIONS, 'and neither decided anything');
  } finally {
    await sandbox.dispose();
  }
});

test('[FR-804.8] a GET to the start path starts nothing', async () => {
  const sandbox = await startSandbox();
  try {
    const { ui } = sandbox;
    const answer = await ui.get('/decide/start');
    assert.equal(answer.status, 405, 'the start path takes a post only');
    assert.equal(countRows(ui.db, 'challenges'), 0);
    assert.equal(countRows(ui.db, 'decisions'), SEEDED_DECISIONS);
  } finally {
    await sandbox.dispose();
  }
});

test('[FR-804.8] a number field is coerced before the decision is prepared', async () => {
  const sandbox = await startSandbox();
  try {
    const { ui } = sandbox;
    const answer = await ui.post('/decide/start', {
      kind: 'waiver.grant',
      subject: `task:${KEYS.needsApproval}`,
      task: KEYS.needsApproval,
      gate: 'config-change',
      rationale: 'checked by hand',
      risk: 'a gate reads WAIVED',
      days: '7',
    });
    assert.equal(answer.status, 200, answer.text);
    const challenge = ui.db.prepare('SELECT shown_blob FROM challenges').get();
    assert.ok(challenge !== undefined);
    const stored = JSON.parse(String(challenge['shown_blob'])) as { shown: { facts: { days: unknown } } };
    assert.equal(stored.shown.facts.days, 7, 'the form string became an integer');
    assert.equal(typeof stored.shown.facts.days, 'number');
  } finally {
    await sandbox.dispose();
  }
});

test('[FR-804.8] starting prepares a challenge the owner can still finish with the passphrase', async () => {
  const sandbox = await startSandbox();
  try {
    const { ui } = sandbox;
    const started = await ui.post('/decide/start', { kind: 'task.unblock', subject: KEYS.blocked });
    assert.equal(started.status, 200, started.text);
    const challenge = ui.db.prepare('SELECT id FROM challenges').get();
    assert.ok(challenge !== undefined);
    const token = String(challenge['id']);

    const recorded = await ui.post(`/decide/${token}`, { challenge_id: token, passphrase: PASSPHRASE });
    assert.equal(recorded.status, 200, recorded.text);
    assert.equal(countRows(ui.db, 'decisions'), SEEDED_DECISIONS + 1, 'the passphrase, not the start, decides');
  } finally {
    await sandbox.dispose();
  }
});

test('[FR-804.8] a changed spec is approved from the project page that lists it', async () => {
  const sandbox = await startSandbox();
  try {
    const { ui, home } = sandbox;
    writeFileSync(join(home, 'app', SPEC_PATH), SPEC_TEXT_V2, 'utf8');

    const project = await ui.get('/projects/app');
    assert.equal(project.status, 200, project.text);
    assert.match(project.text, /Draft changes/i, 'the project lists what its working copy changed');
    assert.match(project.text, /name="kind" value="spec\.approve"/, 'the draft row carries a start form');
    assert.match(project.text, new RegExp(`name="subject" value="${REPO_ID}"`), 'its subject is the repo');
    assert.match(project.text, new RegExp(`name="path" value="${SPEC_PATH.replaceAll('/', '\\/')}"`), 'the path is a hidden value');

    const started = await ui.post('/decide/start', { kind: 'spec.approve', subject: REPO_ID, path: SPEC_PATH });
    assert.equal(started.status, 200, started.text);
    const challenge = ui.db.prepare('SELECT kind, subject, shown_blob FROM challenges').get();
    assert.ok(challenge !== undefined);
    assert.equal(challenge['kind'], 'spec.approve');
    assert.equal(challenge['subject'], REPO_ID);
    const shown = JSON.parse(String(challenge['shown_blob'])) as { shown: { facts: { path: string } } };
    assert.equal(shown.shown.facts.path, SPEC_PATH, 'the approval is about the draft the page showed');
    assert.equal(countRows(ui.db, 'decisions'), SEEDED_DECISIONS, 'starting decided nothing');
  } finally {
    await sandbox.dispose();
  }
});
