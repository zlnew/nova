/**
 * The independent check of the page that starts an owner decision (FR-804.8).
 *
 * The cases are written from the criteria, not from the implementation: a start prepares a
 * challenge and nothing else; a start refused for any reason leaves no challenge behind; the
 * twelve decisions each complete from the page that shows its item, carrying the subject the
 * service's own operation decides; and the new pages keep the guarantees every page carries —
 * no secret, no script, and a changed spec file listed as a draft.
 *
 * The state checks read every table in the store, so an effect a start should never have run
 * cannot hide in a table the test did not think of.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { sha256Hex } from '../../src/core/canonical.ts';
import { BUILT_IN_DECISION_KINDS } from '../../src/decisions/kinds.ts';
import { PASSPHRASE_RESET_KIND } from '../../src/decisions/names.ts';
import { openSubject } from '../../src/nontask/manage.ts';
import { readSecret } from '../../src/ui/passphrase.ts';
import { countRows, PASSPHRASE, send, uiSandbox, type UiSandbox } from './helpers.ts';
import {
  CONFIG_TEXT,
  DECISION_ID,
  KEYS,
  OUTSIDE_ID,
  OPEN_SOURCE,
  OPEN_TARGET,
  REPO_ID,
  REVIEW_PR_ID,
  SPEC_PATH,
  SPEC_TEXT_V2,
  TARGET_PAUSED,
  TARGET_PLAIN,
  WAIVER_ID,
  seedStartable,
} from '../decisions/startable-fixture.ts';

/** The fixture files one past decision so its versions have a foreign key; a start adds none. */
const SEEDED_DECISIONS = 1;

/** The working copy of `nova.yaml` the project page offers to approve. */
const CONFIG_WORKING = `${CONFIG_TEXT}\n# reviewed by hand\n`;

/** An origin the owner allowed with `--allow-origin`, as a tailnet proxy presents it. */
const ALLOWED_ORIGIN = 'https://nova.example.ts.net:7477';
const ALLOWED_HOST = 'nova.example.ts.net:7477';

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

interface StartForm {
  /** The form's own markup, for assertions about its method and action. */
  readonly html: string;
  /** The values a browser would submit for it. */
  readonly fields: Record<string, string>;
}

/** One form taken from a served page, with the values a browser would submit. */
function formFor(page: string, kind: string): StartForm {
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

interface PageBox {
  readonly ui: UiSandbox;
  readonly home: string;
  /** Reads one serving page and returns it, failing if it was not answered. */
  page(path: string): Promise<string>;
  dispose(): Promise<void>;
}

/**
 * A listener over a store with every item the twelve forms need, and a working copy that has
 * moved since the config and the spec were approved, so both draft forms are on the page.
 */
async function pageBox(options: { readonly branches?: boolean } = {}): Promise<PageBox> {
  const home = mkdtempSync(join(tmpdir(), 'nova-ui-starts-'));
  const ui = await uiSandbox({
    home,
    kinds: BUILT_IN_DECISION_KINDS.filter((kind) => kind.name !== PASSPHRASE_RESET_KIND),
  });
  try {
    seedStartable(ui.db, home);
    if (options.branches === true) seedRemoteBranches(home);
    writeFileSync(join(home, 'app', SPEC_PATH), SPEC_TEXT_V2, 'utf8');
    writeFileSync(join(home, 'app', 'nova.yaml'), CONFIG_WORKING, 'utf8');
  } catch (error) {
    await ui.dispose();
    rmSync(home, { recursive: true, force: true });
    throw error;
  }
  return {
    ui,
    home,
    page: async (path) => {
      const answer = await ui.get(path);
      assert.equal(answer.status, 200, `${path}: ${answer.text.slice(-400)}`);
      return answer.text;
    },
    dispose: async () => {
      await ui.dispose();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

/** One of the twelve decisions: the page that shows its item, and the subject of the decision. */
interface Startable {
  readonly kind: string;
  readonly page: string;
  readonly subject: string;
}

/**
 * The twelve forms in the order they are committed below, so that no one effect disturbs the
 * state the next challenge is prepared against.
 */
const STARTS: readonly Startable[] = [
  { kind: 'config.approve', page: '/projects/app', subject: REPO_ID },
  { kind: 'spec.approve', page: '/projects/app', subject: REPO_ID },
  { kind: 'task.approve', page: `/tasks/${KEYS.proposed}`, subject: KEYS.proposed },
  { kind: 'task.unblock', page: `/tasks/${KEYS.blocked}`, subject: KEYS.blocked },
  { kind: 'task.review', page: `/tasks/${KEYS.review}`, subject: KEYS.review },
  { kind: 'waiver.grant', page: `/tasks/${KEYS.needsApproval}`, subject: KEYS.needsApproval },
  { kind: 'waiver.revoke', page: `/tasks/${KEYS.needsApproval}`, subject: WAIVER_ID },
  { kind: 'task.cancel', page: `/tasks/${KEYS.needsApproval}`, subject: KEYS.needsApproval },
  { kind: 'outside.ack', page: '/projects/app', subject: OUTSIDE_ID },
  { kind: 'target.resume', page: '/projects/app', subject: TARGET_PAUSED },
  { kind: 'target.pause', page: '/projects/app', subject: TARGET_PLAIN },
  { kind: 'pr.open', page: '/projects/app', subject: openSubject(OPEN_SOURCE, OPEN_TARGET) },
];

/** Starts one decision from its page, through the form the page rendered. */
async function startFromPage(box: PageBox, entry: Startable): Promise<{ challengeId: string; started: string }> {
  const form = formFor(await box.page(entry.page), entry.kind);
  assert.match(form.html, /method="post" action="\/decide\/start"/, `${entry.kind} posts to the start route`);
  const before = countRows(box.ui.db, 'challenges');
  const answer = await box.ui.post('/decide/start', form.fields);
  assert.equal(answer.status, 200, `${entry.kind}: ${answer.text.slice(-400)}`);
  assert.equal(countRows(box.ui.db, 'challenges'), before + 1, `${entry.kind} prepared one challenge`);
  const row = box.ui.db
    .prepare('SELECT id, kind, subject FROM challenges ORDER BY rowid DESC LIMIT 1')
    .get() as Record<string, unknown>;
  assert.equal(row['kind'], entry.kind, `${entry.kind} was prepared as itself`);
  assert.equal(row['subject'], entry.subject, `${entry.kind} is about the item its page shows`);
  return { challengeId: String(row['id']), started: answer.text };
}

/** Every table in the store, read as rows, so a write to any of them shows up in a diff. */
function dumpStore(db: DatabaseSync, except: readonly string[]): Record<string, readonly unknown[]> {
  const names = (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<
      Record<string, unknown>
    >
  )
    .map((row) => String(row['name']))
    .filter((name) => !except.includes(name));
  const dump: Record<string, readonly unknown[]> = {};
  for (const name of names) dump[name] = db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all();
  return dump;
}

/** The rows of one table changed by a decision, as a test reads them. */
function rowsOf(db: DatabaseSync, sql: string, ...params: ReadonlyArray<string | number>): Array<Record<string, unknown>> {
  return db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
}

test('[FR-804.8] a page start prepares a challenge and writes nothing else, in any table', async () => {
  const box = await pageBox({ branches: true });
  try {
    const { ui } = box;
    const before = dumpStore(ui.db, ['challenges']);

    const started: Array<{ kind: string; challengeId: string }> = [];
    for (const entry of STARTS) {
      const form = formFor(await box.page(entry.page), entry.kind);
      const answer = await ui.post('/decide/start', form.fields);
      assert.equal(answer.status, 200, `${entry.kind}: ${answer.text.slice(-400)}`);
      const row = ui.db.prepare('SELECT id FROM challenges ORDER BY rowid DESC LIMIT 1').get() as Record<string, unknown>;
      started.push({ kind: entry.kind, challengeId: String(row['id']) });
      // Nothing is decided by the request that started it: every one of them is still open.
      assert.equal(
        ui.db.prepare('SELECT COUNT(*) AS total FROM challenges WHERE used_at IS NOT NULL').get()?.['total'],
        0,
        `${entry.kind} consumed no challenge`,
      );
    }

    // Every table but `challenges` is byte for byte what it was: no decision row, no effect on a
    // task, a target, a waiver, a config or spec version, no event, and no verified marker.
    assert.deepEqual(dumpStore(ui.db, ['challenges']), before, 'a start wrote nothing beside a challenge row');

    const challenges = rowsOf(ui.db, 'SELECT kind, used_at FROM challenges ORDER BY rowid');
    assert.deepEqual(
      challenges.map((row) => row['kind']),
      STARTS.map((entry) => entry.kind),
      'the twelve starts left the twelve challenges, in the order they were asked for',
    );
    for (const row of challenges) assert.equal(row['used_at'], null, 'every challenge is open');
    assert.equal(countRows(ui.db, 'decisions'), SEEDED_DECISIONS, 'no start decided anything');
    assert.equal(
      Number(ui.db.prepare("SELECT COUNT(*) AS total FROM events WHERE type = 'decision.committed'").get()?.['total']),
      0,
      'not one committed-decision event was written',
    );

    // The challenge a page started is the one the passphrase form finishes, and it is reachable
    // from the list the owner reads.
    const list = await box.page('/decisions');
    for (const entry of started) assert.match(list, new RegExp(`href="/decide/${entry.challengeId}"`), `${entry.kind} appears in the open forms`);
  } finally {
    await box.dispose();
  }
});

test('[FR-804.8] a start refused for any reason leaves no challenge row and no decision', async () => {
  const box = await pageBox({ branches: true });
  try {
    const { ui } = box;
    const decisions = countRows(ui.db, 'decisions');
    const events = Number(ui.db.prepare("SELECT COUNT(*) AS total FROM events WHERE type = 'decision.committed'").get()?.['total']);

    interface Refusal {
      readonly why: string;
      readonly form: Record<string, string>;
      readonly headers?: Record<string, string | undefined>;
      readonly method?: string;
    }

    const refused: readonly Refusal[] = [
      { why: 'an origin that is not the UI', form: { kind: 'task.approve', subject: KEYS.proposed }, headers: { origin: 'http://127.0.0.1:1' } },
      { why: 'a cross-site fetch', form: { kind: 'task.approve', subject: KEYS.proposed }, headers: { 'sec-fetch-site': 'cross-site' } },
      { why: 'a host that is not the UI', form: { kind: 'task.approve', subject: KEYS.proposed }, headers: { host: 'evil.example:80', origin: 'http://evil.example:80' } },
      { why: 'a read of the start path', form: {}, method: 'GET' },
      { why: 'a kind the table does not list', form: { kind: 'task.destroy', subject: KEYS.proposed } },
      { why: 'the passphrase reset', form: { kind: PASSPHRASE_RESET_KIND, subject: 'passphrase' } },
      { why: 'the restore record', form: { kind: 'restore.record', subject: 'chain' } },
      { why: 'approving a task that is not proposed', form: { kind: 'task.approve', subject: KEYS.blocked } },
      { why: 'unblocking a task that is not blocked', form: { kind: 'task.unblock', subject: KEYS.proposed } },
      { why: 'reviewing a task that is not in review', form: { kind: 'task.review', subject: KEYS.proposed, decision: 'accept' } },
      { why: 'asking for changes without the note', form: { kind: 'task.review', subject: KEYS.review, decision: 'changes', note: '' } },
      { why: 'cancelling a completed task', form: { kind: 'task.cancel', subject: KEYS.completed } },
      { why: 'pausing a target that is already paused', form: { kind: 'target.pause', subject: TARGET_PAUSED, repo: REPO_ID } },
      { why: 'resuming a target that is not paused', form: { kind: 'target.resume', subject: TARGET_PLAIN, repo: REPO_ID } },
      { why: 'a target decision with no repo', form: { kind: 'target.pause', subject: TARGET_PLAIN } },
      { why: 'a waiver about a task and a pull request at once', form: { kind: 'waiver.grant', task: KEYS.needsApproval, pr: '3', repo: REPO_ID, gate: 'config-change', rationale: 'checked', risk: 'a gate reads WAIVED' } },
      { why: 'a waiver about nothing', form: { kind: 'waiver.grant', gate: 'config-change', rationale: 'checked', risk: 'a gate reads WAIVED' } },
      { why: 'a gate no owner may pass', form: { kind: 'waiver.grant', task: KEYS.needsApproval, gate: 'allowed-path', rationale: 'checked', risk: 'a gate reads WAIVED' } },
      { why: 'a waiver shorter than the range', form: { kind: 'waiver.grant', task: KEYS.needsApproval, gate: 'config-change', rationale: 'checked', risk: 'a gate reads WAIVED', days: '0' } },
      { why: 'a waiver longer than the range', form: { kind: 'waiver.grant', task: KEYS.needsApproval, gate: 'config-change', rationale: 'checked', risk: 'a gate reads WAIVED', days: '999' } },
      { why: 'a days field that is not a number', form: { kind: 'waiver.grant', task: KEYS.needsApproval, gate: 'config-change', rationale: 'checked', risk: 'a gate reads WAIVED', days: 'seven' } },
      { why: 'revoking a waiver that does not exist', form: { kind: 'waiver.revoke', subject: 'WVnotawaiver' } },
      { why: 'acknowledging outside work that does not exist', form: { kind: 'outside.ack', subject: 'OWnotoutside' } },
      { why: 'approving a config version of a repo that does not exist', form: { kind: 'config.approve', subject: 'RPnotarepo' } },
      { why: 'approving a spec with no path', form: { kind: 'spec.approve', subject: REPO_ID } },
      { why: 'approving a spec file the config does not list', form: { kind: 'spec.approve', subject: REPO_ID, path: 'docs/specs/unlisted.md' } },
      { why: 'opening a pull request with no branches', form: { kind: 'pr.open', repo: REPO_ID } },
      { why: 'opening a pull request from a branch onto itself', form: { kind: 'pr.open', repo: REPO_ID, source: TARGET_PLAIN, target: TARGET_PLAIN } },
      { why: 'opening a pull request from a branch the repo does not have', form: { kind: 'pr.open', repo: REPO_ID, source: 'no/such-branch', target: TARGET_PLAIN } },
      { why: 'a pull request number that is not a number', form: { kind: 'pr.open', repo: REPO_ID, source: OPEN_SOURCE, target: OPEN_TARGET, number: 'seven' } },
      { why: 'a form larger than the route reads', form: { kind: 'waiver.grant', task: KEYS.needsApproval, gate: 'config-change', rationale: 'x'.repeat(9000), risk: 'a gate reads WAIVED' } },
    ];

    for (const refusal of refused) {
      const answer =
        refusal.method === undefined
          ? await ui.post('/decide/start', refusal.form, refusal.headers)
          : await ui.get('/decide/start', refusal.headers);
      assert.ok(answer.status >= 400 && answer.status < 500, `${refusal.why} is refused, not answered ${answer.status}: ${answer.text.slice(-300)}`);
      assert.equal(countRows(ui.db, 'challenges'), 0, `${refusal.why} prepared no challenge`);
      assert.equal(countRows(ui.db, 'decisions'), decisions, `${refusal.why} decided nothing`);
      assert.equal(
        Number(ui.db.prepare("SELECT COUNT(*) AS total FROM events WHERE type = 'decision.committed'").get()?.['total']),
        events,
        `${refusal.why} wrote no committed decision event`,
      );
    }

    // The same valid form, answered by the UI itself, does start: every refusal above was the
    // reason it names, never a form the route could not read.
    const control = await ui.post('/decide/start', { kind: 'task.approve', subject: KEYS.proposed });
    assert.equal(control.status, 200, control.text.slice(-300));
    assert.equal(countRows(ui.db, 'challenges'), 1, 'a valid start still prepares its challenge');
    assert.equal(countRows(ui.db, 'decisions'), decisions, 'and still decides nothing');
  } finally {
    await box.dispose();
  }
});

test('[FR-804.8] every decision the pages start commits with the subject its own operation decides', async () => {
  const box = await pageBox({ branches: true });
  try {
    const { ui } = box;

    for (const [index, entry] of STARTS.entries()) {
      const form = formFor(await box.page(entry.page), entry.kind);
      const started = await ui.post('/decide/start', form.fields);
      assert.equal(started.status, 200, `${entry.kind}: ${started.text.slice(-400)}`);
      assert.equal(countRows(ui.db, 'decisions'), SEEDED_DECISIONS + index, `${entry.kind}: the start decided nothing`);

      const challenge = ui.db
        .prepare('SELECT id, subject FROM challenges ORDER BY rowid DESC LIMIT 1')
        .get() as Record<string, unknown>;
      const token = String(challenge['id']);
      assert.equal(challenge['subject'], entry.subject, `${entry.kind} is prepared about the page's item`);

      // The page the start answered with is the form the passphrase finishes.
      assert.match(started.text, new RegExp(`action="/decide/${token}"`), `${entry.kind} answers with its own passphrase form`);
      const recorded = await ui.post(`/decide/${token}`, { challenge_id: token, passphrase: PASSPHRASE });
      assert.equal(recorded.status, 200, `${entry.kind} committed: ${recorded.text.slice(-400)}`);
      assert.match(recorded.text, /Decision recorded/i, `${entry.kind} says the decision was recorded`);
      assert.equal(countRows(ui.db, 'decisions'), SEEDED_DECISIONS + index + 1, `${entry.kind}: the passphrase decided it`);
    }

    // The fixture's own decision is a `config.approve` made in the terminal; every row made here
    // is beside it, one per kind, about the subject the operation of that kind decides.
    const made = rowsOf(ui.db, 'SELECT kind, subject, route FROM decisions WHERE id != ? ORDER BY rowid', DECISION_ID);
    assert.equal(made.length, STARTS.length, 'one decision for each of the twelve');
    const byKind = new Map(made.map((row) => [String(row['kind']), row]));
    assert.equal(byKind.size, STARTS.length, 'no kind was decided twice');
    for (const entry of STARTS) {
      const row = byKind.get(entry.kind);
      assert.ok(row !== undefined, `${entry.kind} is a recorded decision`);
      assert.equal(row['subject'], entry.subject, `${entry.kind} was recorded about the subject its operation decides`);
      assert.equal(row['route'], 'ui', `${entry.kind} was recorded as a UI decision`);
    }

    // The effect of each decision is the one its kind applies: a start that decided nothing and a
    // commit that changed nothing would look the same in the decision row alone.
    const state = (key: string): Record<string, unknown> =>
      ui.db.prepare('SELECT state, failures FROM tasks WHERE key = ?').get(key) as Record<string, unknown>;
    assert.equal(state(KEYS.proposed)['state'], 'READY', 'the approved task may start');
    assert.equal(state(KEYS.blocked)['state'], 'READY', 'the unblocked task may start again');
    assert.equal(state(KEYS.blocked)['failures'], 0, 'with a fresh budget of three');
    assert.equal(state(KEYS.review)['state'], 'VERIFIED', 'the accepted review passed the gate');
    assert.equal(state(KEYS.needsApproval)['state'], 'CANCELLED', 'the cancelled task is history');
    assert.equal(
      (ui.db.prepare('SELECT review_head FROM managed_prs WHERE id = ?').get(REVIEW_PR_ID) as Record<string, unknown>)['review_head'],
      '2'.repeat(40),
      'the review is bound to the head it accepted',
    );

    const targets = new Map(
      rowsOf(ui.db, 'SELECT branch, paused FROM targets ORDER BY branch').map((row) => [String(row['branch']), Number(row['paused'])]),
    );
    assert.equal(targets.get(TARGET_PLAIN), 1, 'merges into the paused target stopped');
    assert.equal(targets.get(TARGET_PAUSED), 0, 'the resumed target merges again');

    const outside = ui.db.prepare('SELECT ack_decision_id FROM outside_work WHERE id = ?').get(OUTSIDE_ID) as Record<string, unknown>;
    assert.equal(typeof outside['ack_decision_id'], 'string', 'the outside work carries the decision that acknowledged it');

    const revoked = ui.db.prepare('SELECT revoked_decision_id FROM waivers WHERE id = ?').get(WAIVER_ID) as Record<string, unknown>;
    assert.equal(typeof revoked['revoked_decision_id'], 'string', 'the revoked waiver names its decision');
    const granted = rowsOf(ui.db, 'SELECT gate, decision_id, rationale FROM waivers WHERE id != ?', WAIVER_ID);
    assert.equal(granted.length, 1, 'the grant wrote one waiver');
    assert.equal(granted[0]?.['gate'], 'config-change');
    assert.equal(granted[0]?.['rationale'], TYPED['rationale']);
    assert.equal(typeof granted[0]?.['decision_id'], 'string');

    const approvedConfig = rowsOf(ui.db, "SELECT digest FROM config_versions WHERE repo_id = ? AND status = 'approved'", REPO_ID);
    assert.deepEqual(approvedConfig.map((row) => row['digest']), [sha256Hex(CONFIG_WORKING)], 'the config the page showed is what binds');
    const approvedSpec = rowsOf(ui.db, "SELECT path, digest FROM spec_versions WHERE repo_id = ? AND status = 'approved'", REPO_ID);
    assert.deepEqual(
      approvedSpec.map((row) => `${String(row['path'])}:${String(row['digest'])}`),
      [`${SPEC_PATH}:${sha256Hex(SPEC_TEXT_V2)}`],
      'the spec version the page showed is the one approved',
    );

    const opened = rowsOf(ui.db, "SELECT source, target, task_id, decision_id FROM managed_prs WHERE source = ? AND target = ?", OPEN_SOURCE, OPEN_TARGET);
    assert.equal(opened.length, 1, 'the opening decision wrote the row the service works from');
    assert.equal(opened[0]?.['source'], OPEN_SOURCE);
    assert.equal(opened[0]?.['target'], OPEN_TARGET);
    assert.equal(opened[0]?.['task_id'], null, 'a pull request that is no task');
    assert.equal(typeof opened[0]?.['decision_id'], 'string', 'and it names the decision that opened it');
  } finally {
    await box.dispose();
  }
});

test('[NFR-02.4] no secret reaches a page, an event, a log line or a challenge on the start path', async () => {
  const box = await pageBox({ branches: true });
  try {
    const { ui } = box;
    const secret = readSecret(ui.db);
    assert.ok(secret !== undefined, 'the sandbox set a passphrase');

    const bodies: string[] = [];
    for (const entry of STARTS) {
      const form = formFor(await box.page(entry.page), entry.kind);
      const answer = await ui.post('/decide/start', form.fields);
      assert.equal(answer.status, 200, `${entry.kind}: ${answer.text.slice(-300)}`);
      bodies.push(answer.text);
      const row = ui.db.prepare('SELECT id FROM challenges ORDER BY rowid DESC LIMIT 1').get() as Record<string, unknown>;
      const page = await box.page(`/decide/${String(row['id'])}`);
      bodies.push(page);
    }

    const stored = JSON.stringify([
      rowsOf(ui.db, 'SELECT * FROM challenges'),
      rowsOf(ui.db, 'SELECT * FROM events'),
      (ui.context.log as unknown as { readonly entries: ReadonlyArray<Record<string, unknown>> }).entries,
      bodies,
    ]);
    for (const [what, value] of [
      ['the passphrase', PASSPHRASE],
      ['the stored hash', String(secret.hash)],
      ['the salt', String(secret.salt)],
    ] as const) {
      assert.equal(stored.includes(value), false, `${what} is nowhere on the start path`);
    }
  } finally {
    await box.dispose();
  }
});

test('[NFR-02.4] an undeclared passphrase posted to a start is ignored, not stored or echoed', async () => {
  const box = await pageBox();
  try {
    const { ui } = box;
    // A sentinel that cannot occur by accident: it is not the real passphrase, its hash or salt,
    // and none of the form's declared values contain it.
    const sentinel = 'LEAK-SENTINEL-9f3c2a7e-4d18b6-undeclared-passphrase';

    // One declared field (`decision`), one declared text field (`note`), and an extra `passphrase`
    // the form does not carry. The start still prepares, from the declared fields alone.
    const answer = await ui.post('/decide/start', {
      kind: 'task.review',
      subject: KEYS.review,
      decision: 'accept',
      note: 'checked by hand',
      passphrase: sentinel,
    });
    assert.equal(answer.status, 200, answer.text.slice(-400));
    assert.equal(countRows(ui.db, 'challenges'), 1, 'the start prepared its challenge');

    const challenges = rowsOf(ui.db, 'SELECT * FROM challenges');
    assert.equal(challenges.length, 1);
    const row = challenges[0] as Record<string, unknown>;
    assert.equal(row['kind'], 'task.review');
    assert.equal(row['subject'], KEYS.review);

    const stored = JSON.parse(String(row['shown_blob'])) as {
      shown: { facts: { decision: string; note: string } };
      input: Record<string, unknown>;
    };
    assert.equal(stored.shown.facts.decision, 'accept', 'the declared field reached the challenge');
    assert.equal(stored.shown.facts.note, 'checked by hand', 'the declared text field reached the challenge');
    assert.equal('passphrase' in stored.input, false, 'the undeclared field is not stored in the input');

    const rendered = await box.page(`/decide/${String(row['id'])}`);
    const surfaces: ReadonlyArray<readonly [string, string]> = [
      ['the challenge row, including every blob column', JSON.stringify(challenges)],
      ['the events', JSON.stringify(rowsOf(ui.db, 'SELECT * FROM events'))],
      ['the answer the start rendered', answer.text],
      ['the rendered answer', rendered],
    ];
    for (const [what, text] of surfaces) {
      assert.equal(text.includes(sentinel), false, `${what} carries no undeclared passphrase`);
    }
  } finally {
    await box.dispose();
  }
});

test('[FR-804.7] no page the start path serves carries a script', async () => {
  const box = await pageBox({ branches: true });
  try {
    const { ui } = box;
    const pages: Array<{ readonly path: string; readonly text: string }> = [];
    for (const path of ['/decisions', '/projects/app', `/tasks/${KEYS.proposed}`, `/tasks/${KEYS.blocked}`, `/tasks/${KEYS.review}`, `/tasks/${KEYS.needsApproval}`]) {
      pages.push({ path, text: await box.page(path) });
    }

    for (const [path, kind] of [
      ['/projects/app', 'config.approve'],
      ['/tasks/' + KEYS.proposed, 'task.approve'],
    ] as const) {
      const answer = await ui.post('/decide/start', formFor(await box.page(path), kind).fields);
      assert.equal(answer.status, 200, `${kind}: ${answer.text.slice(-300)}`);
      pages.push({ path: `/decide/start for ${kind}`, text: answer.text });
    }

    const challenge = ui.db.prepare('SELECT id FROM challenges ORDER BY rowid DESC LIMIT 1').get() as Record<string, unknown>;
    const token = String(challenge['id']);
    pages.push({ path: `/decide/${token}`, text: await box.page(`/decide/${token}`) });

    for (const page of pages) {
      assert.doesNotMatch(page.text, /<script/i, `${page.path} carries no script`);
      assert.doesNotMatch(page.text, /\son[a-z]+\s*=/i, `${page.path} carries no inline handler`);
      assert.doesNotMatch(page.text, /javascript:/i, `${page.path} carries no script URL`);
      assert.match(page.text, /<link rel="manifest"/i, `${page.path} links the manifest`);
    }
  } finally {
    await box.dispose();
  }
});

test('[FR-804.8] a page start from an allowed origin prepares a challenge, and one that names another origin does not', async () => {
  const home = mkdtempSync(join(tmpdir(), 'nova-ui-starts-origin-'));
  const ui = await uiSandbox({
    home,
    allowedOrigins: [ALLOWED_ORIGIN],
    kinds: BUILT_IN_DECISION_KINDS.filter((kind) => kind.name !== PASSPHRASE_RESET_KIND),
  });
  try {
    seedStartable(ui.db, home);
    const body = new URLSearchParams({ kind: 'task.approve', subject: KEYS.proposed }).toString();
    const post = (headers: Record<string, string>) =>
      send(ui.port, '/decide/start', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body });

    // The page was opened through the allowed origin, so its start is a same-origin start.
    const allowed = await post({ host: ALLOWED_HOST, origin: ALLOWED_ORIGIN, 'sec-fetch-site': 'same-origin' });
    assert.equal(allowed.status, 200, allowed.text.slice(-300));
    assert.equal(countRows(ui.db, 'challenges'), 1, 'the allowed origin prepared the challenge');
    assert.equal(countRows(ui.db, 'decisions'), SEEDED_DECISIONS, 'and decided nothing');

    const refused: ReadonlyArray<readonly [string, Record<string, string>]> = [
      ['the allowed host with the UI own origin', { host: ALLOWED_HOST, origin: `http://127.0.0.1:${ui.port}` }],
      ['an origin nobody allowed', { host: 'other.example.ts.net:7477', origin: 'https://other.example.ts.net:7477' }],
      ['the allowed origin that says cross-site', { host: ALLOWED_HOST, origin: ALLOWED_ORIGIN, 'sec-fetch-site': 'cross-site' }],
    ];
    for (const [why, headers] of refused) {
      const answer = await post(headers);
      assert.equal(answer.status, 403, `${why} is refused:\n${answer.text}`);
      assert.equal(countRows(ui.db, 'challenges'), 1, `${why} prepared no challenge`);
    }
    assert.equal(countRows(ui.db, 'decisions'), SEEDED_DECISIONS, 'no refused start decided anything');
  } finally {
    await ui.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});

test('[FR-103.2] a changed spec file waits under "needs your decision", and approving it from the page clears it', async () => {
  const box = await pageBox();
  try {
    const { ui } = box;
    const list = await box.page('/decisions');
    assert.match(list, /draft changes/, 'the item is listed as draft changes');
    assert.match(list, new RegExp(SPEC_PATH.replaceAll('/', '\\/')), 'the item names the file that moved');
    assert.match(list, /acme\/app/, 'and the repo it belongs to');

    const project = await box.page('/projects/app');
    assert.match(project, /Draft changes/i, 'the project page lists the draft it can approve');
    assert.match(project, /name="kind" value="spec\.approve"/, 'beside the form that approves it');

    const started = await ui.post('/decide/start', { kind: 'spec.approve', subject: REPO_ID, path: SPEC_PATH });
    assert.equal(started.status, 200, started.text);
    const token = String((ui.db.prepare('SELECT id FROM challenges').get() as Record<string, unknown>)['id']);
    const recorded = await ui.post(`/decide/${token}`, { challenge_id: token, passphrase: PASSPHRASE });
    assert.equal(recorded.status, 200, recorded.text);

    const after = await box.page('/decisions');
    assert.doesNotMatch(after, /draft changes/, 'the approved file is no longer a draft');
    assert.doesNotMatch(await box.page('/projects/app'), /name="kind" value="spec\.approve"/, 'and the form is gone from the page');
  } finally {
    await box.dispose();
  }
});

test('[NFR-03.4] every refused attempt on a challenge a page started is recorded, and the fifth locks it', async () => {
  const box = await pageBox();
  try {
    const { ui } = box;
    const { challengeId, started } = await startFromPage(box, STARTS[3] as Startable);
    assert.match(started, /type="password"/, 'the start answered with the passphrase form');

    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const answer = await ui.post(`/decide/${challengeId}`, { challenge_id: challengeId, passphrase: `guess ${attempt}` });
      assert.equal(answer.status, 403, `attempt ${attempt} is refused`);
    }

    assert.equal(readSecret(ui.db)?.failedAttempts.length, 5, 'every attempt was counted');
    const events = rowsOf(ui.db, "SELECT route, subject, data_json FROM events WHERE type = 'ui.passphrase.rejected' ORDER BY seq");
    assert.equal(events.length, 5, 'and every attempt is on the chain');
    for (const row of events) {
      assert.equal(row['route'], 'ui');
      assert.equal(row['subject'], KEYS.blocked, 'the event names the item the page started');
      assert.match(String(row['data_json']), /"reason":"wrong"/);
    }

    const locked = await ui.post(`/decide/${challengeId}`, { challenge_id: challengeId, passphrase: PASSPHRASE });
    assert.equal(locked.status, 403, 'the right passphrase does not open a locked UI');
    assert.match(locked.text, /lock/i);
    assert.equal(countRows(ui.db, 'decisions'), SEEDED_DECISIONS, 'nothing was decided through the started challenge');
    assert.equal(
      (ui.db.prepare('SELECT used_at FROM challenges WHERE id = ?').get(challengeId) as Record<string, unknown>)['used_at'],
      null,
      'the challenge is still open, so the owner loses no attempt but the lockout',
    );
    const attempts = JSON.stringify(rowsOf(ui.db, 'SELECT * FROM events'));
    assert.equal(attempts.includes(PASSPHRASE), false, 'no attempt record holds the passphrase');
  } finally {
    await box.dispose();
  }
});

test('[FR-804.8] a start whose own facts refuse writes no challenge even with an open one before it', async () => {
  const box = await pageBox();
  try {
    const { ui } = box;
    // One start prepares a real challenge; the next, refused for its facts, must leave that one
    // as it was rather than a new row half written.
    const first = await ui.post('/decide/start', { kind: 'task.unblock', subject: KEYS.blocked });
    assert.equal(first.status, 200, first.text);
    const before = rowsOf(ui.db, 'SELECT id, kind, shown_blob, used_at FROM challenges ORDER BY rowid');

    const refused = await ui.post('/decide/start', { kind: 'task.unblock', subject: KEYS.proposed });
    assert.equal(refused.status, 403, 'a task that is not blocked cannot be unblocked');
    assert.deepEqual(rowsOf(ui.db, 'SELECT id, kind, shown_blob, used_at FROM challenges ORDER BY rowid'), before, 'the refused start left the store as it was');

    // The challenge the first start prepared still commits: a refused start beside it costs nothing.
    const firstId = String(before[0]?.['id']);
    const recorded = await ui.post(`/decide/${firstId}`, { challenge_id: firstId, passphrase: PASSPHRASE });
    assert.equal(recorded.status, 200, recorded.text);
    assert.equal(countRows(ui.db, 'decisions'), SEEDED_DECISIONS + 1);
  } finally {
    await box.dispose();
  }
});

test('[FR-804.3] the token a start answers with is the only one that finishes that challenge', async () => {
  const box = await pageBox();
  try {
    const { ui } = box;
    const first = await startFromPage(box, STARTS[2] as Startable);
    const second = await startFromPage(box, STARTS[7] as Startable);
    assert.notEqual(first.challengeId, second.challengeId, 'the two starts issued two challenges');

    // The form of the first challenge, posted to the path of the second: the token and the path
    // disagree, so neither is finished and neither challenge is spent.
    const crossed = await ui.post(`/decide/${second.challengeId}`, {
      challenge_id: first.challengeId,
      passphrase: PASSPHRASE,
    });
    assert.equal(crossed.status, 403, crossed.text);
    assert.match(crossed.text, /token of another decision/i);
    assert.equal(countRows(ui.db, 'decisions'), SEEDED_DECISIONS, 'a crossed token decided nothing');
    for (const id of [first.challengeId, second.challengeId]) {
      assert.equal(
        (ui.db.prepare('SELECT used_at FROM challenges WHERE id = ?').get(id) as Record<string, unknown>)['used_at'],
        null,
        'both challenges are still open',
      );
    }

    for (const entry of [first, second]) {
      const answer = await ui.post(`/decide/${entry.challengeId}`, { challenge_id: entry.challengeId, passphrase: PASSPHRASE });
      assert.equal(answer.status, 200, answer.text);
    }
    assert.equal(countRows(ui.db, 'decisions'), SEEDED_DECISIONS + 2, 'each page finishes its own challenge');
  } finally {
    await box.dispose();
  }
});
