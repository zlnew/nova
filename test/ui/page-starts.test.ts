/**
 * Every decision FR-802 lists, except the two terminal ones, starts from the page that shows
 * its item. The page carries the form, the form carries the page's hidden values, and posting it
 * prepares exactly one challenge of that kind and no decision. The passphrase on the page that
 * comes back is what finishes the decision.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BUILT_IN_DECISION_KINDS } from '../../src/decisions/kinds.ts';
import { PASSPHRASE_RESET_KIND } from '../../src/decisions/names.ts';
import { openSubject } from '../../src/nontask/manage.ts';
import { countRows, PASSPHRASE, uiSandbox, type Answer, type UiSandbox } from './helpers.ts';
import {
  CONFIG_TEXT,
  KEYS,
  OUTSIDE_ID,
  OPEN_SOURCE,
  OPEN_TARGET,
  REPO_ID,
  SPEC_PATH,
  SPEC_TEXT_V2,
  TARGET_PAUSED,
  TARGET_PLAIN,
  WAIVER_ID,
  seedStartable,
} from '../decisions/startable-fixture.ts';

/** The fixture file's one past decision; a start never adds to it. */
const SEEDED_DECISIONS = 1;

/** Values a test types into the visible inputs a form declares. */
const TYPED: Readonly<Record<string, string>> = {
  note: 'read it twice',
  rationale: 'checked by hand',
  risk: 'a gate reads WAIVED',
  source: OPEN_SOURCE,
  target: OPEN_TARGET,
};

/** A browser decodes the escaping a server applies to an attribute value. */
function decoded(value: string): string {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

/** One form taken from a served page, with the values a browser would submit. */
function formFor(page: string, kind: string): { readonly html: string; readonly fields: Record<string, string> } {
  const at = page.indexOf(`name="kind" value="${kind}"`);
  assert.ok(at >= 0, `the page carries a ${kind} form`);
  const start = page.lastIndexOf('<form', at);
  const end = page.indexOf('</form>', at);
  assert.ok(start >= 0 && end > at, `the ${kind} form is whole`);
  const html = page.slice(start, end + '</form>'.length);
  const fields: Record<string, string> = {};
  for (const match of html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) {
    fields[match[1] ?? ''] = decoded(match[2] ?? '');
  }
  for (const match of html.matchAll(/<select name="([^"]+)"[^>]*>[\s\S]*?<option value="([^"]+)"/g)) {
    fields[match[1] ?? ''] = decoded(match[2] ?? '');
  }
  for (const match of html.matchAll(/<input name="([^"]+)"[^>]*type="text"/g)) {
    const name = match[1] ?? '';
    fields[name] = TYPED[name] ?? 'text';
  }
  // An optional number is left out, as it is when the owner leaves the input empty.
  return { html, fields };
}

/** Gives the fixture's clone a remote with two different branches, as `existingBranches` reads. */
function seedRemoteBranches(home: string): void {
  const clone = join(home, 'app');
  const bare = join(home, 'origin.git');
  execFileSync('git', ['init', '--quiet', '--bare', bare], { stdio: 'ignore' });
  execFileSync('git', ['init', '--quiet', clone], { stdio: 'ignore' });
  execFileSync('git', ['-C', clone, 'config', 'user.email', 'nova@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', clone, 'config', 'user.name', 'Nova'], { stdio: 'ignore' });
  execFileSync('git', ['-C', clone, 'remote', 'add', 'origin', bare], { stdio: 'ignore' });
  for (const branch of [OPEN_TARGET, OPEN_SOURCE]) {
    writeFileSync(join(clone, 'branch.txt'), `${branch}\n`, 'utf8');
    execFileSync('git', ['-C', clone, 'add', 'branch.txt'], { stdio: 'ignore' });
    execFileSync('git', ['-C', clone, 'commit', '--quiet', '-m', `branch ${branch}`], { stdio: 'ignore' });
    execFileSync('git', ['-C', clone, 'branch', '-M', branch], { stdio: 'ignore' });
    execFileSync('git', ['-C', clone, 'push', '--quiet', 'origin', branch], { stdio: 'ignore' });
  }
}

interface PageStart {
  readonly kind: string;
  readonly page: string;
  /** The one subject a challenge of this kind carries. */
  readonly subject: string;
}

/** A listener over a store with every item the twelve forms need. */
async function pageSandbox(): Promise<{ ui: UiSandbox; home: string; dispose(): Promise<void> }> {
  const home = mkdtempSync(join(tmpdir(), 'nova-ui-page-starts-'));
  const ui = await uiSandbox({
    home,
    kinds: BUILT_IN_DECISION_KINDS.filter((kind) => kind.name !== PASSPHRASE_RESET_KIND),
  });
  try {
    seedStartable(ui.db, home);
    seedRemoteBranches(home);
    // Two working-copy changes put a spec draft and a config draft on the project page.
    writeFileSync(join(home, 'app', SPEC_PATH), SPEC_TEXT_V2, 'utf8');
    writeFileSync(join(home, 'app', 'nova.yaml'), `${CONFIG_TEXT}\n# reviewed by hand\n`, 'utf8');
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

/** The page a kind's form sits on, and the subject that page supplies. */
const PAGES: readonly PageStart[] = [
  { kind: 'config.approve', page: '/projects/app', subject: REPO_ID },
  { kind: 'spec.approve', page: '/projects/app', subject: REPO_ID },
  { kind: 'task.approve', page: `/tasks/${KEYS.proposed}`, subject: KEYS.proposed },
  { kind: 'task.cancel', page: `/tasks/${KEYS.blocked}`, subject: KEYS.blocked },
  { kind: 'task.review', page: `/tasks/${KEYS.review}`, subject: KEYS.review },
  { kind: 'task.unblock', page: `/tasks/${KEYS.blocked}`, subject: KEYS.blocked },
  { kind: 'waiver.grant', page: `/tasks/${KEYS.needsApproval}`, subject: KEYS.needsApproval },
  { kind: 'waiver.revoke', page: `/tasks/${KEYS.needsApproval}`, subject: WAIVER_ID },
  { kind: 'outside.ack', page: '/projects/app', subject: OUTSIDE_ID },
  { kind: 'target.pause', page: '/projects/app', subject: TARGET_PLAIN },
  { kind: 'target.resume', page: '/projects/app', subject: TARGET_PAUSED },
  { kind: 'pr.open', page: '/projects/app', subject: openSubject(OPEN_SOURCE, OPEN_TARGET) },
];

test('[FR-804.8] each of the twelve decisions starts from the page that shows its item', async () => {
  const sandbox = await pageSandbox();
  try {
    const { ui } = sandbox;
    const pages = new Map<string, Answer>();
    for (const path of new Set(PAGES.map((entry) => entry.page))) {
      const page = await ui.get(path);
      assert.equal(page.status, 200, `${path} answers`);
      pages.set(path, page);
    }

    for (const entry of PAGES) {
      const page = pages.get(entry.page);
      assert.ok(page !== undefined, `${entry.page} was read`);
      const form = formFor(page.text, entry.kind);
      assert.equal(form.fields['kind'], entry.kind, `${entry.kind} form names its kind`);
      // A page that renders a hidden subject names the same item the route derives; a kind that
      // derives its subject renders no hidden field, so there is only one subject to assert.
      if (form.fields['subject'] !== undefined) {
        assert.equal(form.fields['subject'], entry.subject, `${entry.kind} form names the item the page shows`);
      }
      assert.match(form.html, /method="post" action="\/decide\/start"/, `${entry.kind} form goes to the start route`);

      const before = countRows(ui.db, 'challenges');
      const started = await ui.post('/decide/start', form.fields);
      assert.equal(started.status, 200, `${entry.kind}: ${started.text.slice(-300)}`);
      assert.equal(countRows(ui.db, 'challenges'), before + 1, `${entry.kind} prepared one challenge`);
      const challenge = ui.db
        .prepare('SELECT kind, subject FROM challenges ORDER BY rowid DESC LIMIT 1')
        .get();
      assert.equal(challenge?.['kind'], entry.kind, `${entry.kind} was prepared as itself`);
      assert.equal(challenge?.['subject'], entry.subject, `${entry.kind} is about the item on the page`);
    }

    assert.equal(countRows(ui.db, 'decisions'), SEEDED_DECISIONS, 'none of the twelve starts decided anything');
  } finally {
    await sandbox.dispose();
  }
});

test('[FR-804.8] a page starts a decision with no script and the fixed values it already knows', async () => {
  const sandbox = await pageSandbox();
  try {
    const { ui } = sandbox;
    for (const path of ['/projects/app', `/tasks/${KEYS.needsApproval}`]) {
      const page = await ui.get(path);
      assert.equal(page.status, 200);
      assert.doesNotMatch(page.text, /<script/i, `${path} carries no script`);
    }
    const project = await ui.get('/projects/app');
    assert.match(project.text, /name="repo" value="RP0000000000000000000001"/, 'the project supplies the repo id it already knows');
    const task = await ui.get(`/tasks/${KEYS.needsApproval}`);
    assert.match(task.text, /name="task" value="APP-4"/, 'the task supplies its own key to a waiver');
    assert.match(task.text, /name="gate"/, 'and asks for the gate the waiver needs');
    assert.match(task.text, /name="rationale"/, 'and why it is given');
    assert.match(task.text, /name="risk"/, 'and the risk accepted');
    assert.match(task.text, /name="days" type="number" min="1" max="90"/, 'and a bounded number of days');
  } finally {
    await sandbox.dispose();
  }
});

test('[FR-804.8] a committed opening decision carries the subject the pull request operation checks', async () => {
  const sandbox = await pageSandbox();
  try {
    const { ui } = sandbox;
    const project = await ui.get('/projects/app');
    assert.equal(project.status, 200);
    const form = formFor(project.text, 'pr.open');
    const started = await ui.post('/decide/start', form.fields);
    assert.equal(started.status, 200, started.text);
    const challenge = ui.db
      .prepare('SELECT id, subject FROM challenges ORDER BY rowid DESC LIMIT 1')
      .get() as Record<string, unknown>;
    assert.equal(challenge?.['subject'], openSubject(OPEN_SOURCE, OPEN_TARGET), 'the derived subject is what the page starts');

    const committed = await ui.post(`/decide/${String(challenge['id'])}`, {
      challenge_id: String(challenge['id']),
      passphrase: PASSPHRASE,
    });
    assert.equal(committed.status, 200, committed.text);
    const decision = ui.db
      .prepare("SELECT kind, subject FROM decisions WHERE kind = 'pr.open'")
      .get() as Record<string, unknown>;
    assert.equal(decision?.['subject'], openSubject(OPEN_SOURCE, OPEN_TARGET), 'the committed subject is the one the rule checks');
    assert.equal(form.fields['subject'], undefined, 'the opening form carries no hidden subject');
  } finally {
    await sandbox.dispose();
  }
});

test('[FR-804.8] a waiver subject is derived from the posted target, never from the hidden field', async () => {
  const sandbox = await pageSandbox();
  try {
    const { ui } = sandbox;
    const task = await ui.get(`/tasks/${KEYS.needsApproval}`);
    assert.equal(task.status, 200);
    const form = formFor(task.text, 'waiver.grant');
    assert.equal(form.fields['subject'], undefined, 'the waiver form carries no hidden subject');
    const started = await ui.post('/decide/start', { ...form.fields, subject: 'APP-9' });
    assert.equal(started.status, 200, started.text);
    const challenge = ui.db
      .prepare('SELECT id, subject FROM challenges ORDER BY rowid DESC LIMIT 1')
      .get() as Record<string, unknown>;
    assert.equal(challenge?.['subject'], KEYS.needsApproval, 'the task key in the input wins over a typed subject');

    const fromPr = await ui.post('/decide/start', {
      ...form.fields,
      task: '',
      pr: '3',
      repo: REPO_ID,
      subject: KEYS.needsApproval,
    });
    assert.equal(fromPr.status, 200, fromPr.text);
    const prChallenge = ui.db
      .prepare('SELECT id, subject FROM challenges ORDER BY rowid DESC LIMIT 1')
      .get() as Record<string, unknown>;
    assert.equal(prChallenge?.['subject'], 'pr:3', 'a pull request is named by its number');

    const committed = await ui.post(`/decide/${String(prChallenge['id'])}`, {
      challenge_id: String(prChallenge['id']),
      passphrase: PASSPHRASE,
    });
    assert.equal(committed.status, 200, committed.text);
    const decision = ui.db
      .prepare("SELECT subject FROM decisions WHERE kind = 'waiver.grant' ORDER BY rowid DESC LIMIT 1")
      .get() as Record<string, unknown>;
    assert.equal(decision?.['subject'], 'pr:3', 'the committed waiver subject agrees with the waiver it grants');
  } finally {
    await sandbox.dispose();
  }
});

test('[FR-804.8] an empty pull request is absent, so a waiver with neither target is refused', async () => {
  const sandbox = await pageSandbox();
  try {
    const { ui } = sandbox;
    const before = countRows(ui.db, 'challenges');
    const started = await ui.post('/decide/start', { kind: 'waiver.grant', task: '', pr: '' });
    assert.equal(started.status, 400, started.text);
    assert.match(started.text, /needs the task or the pull request/i, 'an empty pr counts as no pull request');
    assert.equal(countRows(ui.db, 'challenges'), before, 'a refusal prepares no challenge');
  } finally {
    await sandbox.dispose();
  }
});
