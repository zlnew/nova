/**
 * The five views the UI serves.
 *
 * The pages are rendered on the server from the store, so a test seeds rows and reads the
 * answer: what each view says, that nothing a stranger wrote is taken as markup, that no page
 * grows past its budget, and that no page offers a merge.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LARGE, SEEDED_AT, seedStore, SMALL, type Seeded, type SeedSizes } from './views-fixture.ts';
import { PASSPHRASE, send, uiSandbox, type Answer, type UiSandbox } from './helpers.ts';

/** The most one page may weigh (NFR-13.2), and the size every view is measured against. */
const PAGE_LIMIT = 100 * 1024;

interface Sandbox {
  readonly ui: UiSandbox;
  readonly seeded: Seeded;
  get(path: string): Promise<Answer>;
  dispose(): Promise<void>;
}

/** A listener over a temporary state directory with one seeded repo. */
async function seededSandbox(sizes: SeedSizes = SMALL): Promise<Sandbox> {
  const home = mkdtempSync(join(tmpdir(), 'nova-ui-views-'));
  const ui = await uiSandbox({ home, now: new Date(SEEDED_AT) });
  let seeded: Seeded;
  try {
    seeded = seedStore(ui.db, home, sizes);
  } catch (error) {
    await ui.dispose();
    rmSync(home, { recursive: true, force: true });
    throw error;
  }
  return {
    ui,
    seeded,
    get: (path) => ui.get(path),
    dispose: async () => {
      await ui.dispose();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

/** Every route one view answers on, in the order a reader opens them. */
function views(seeded: Seeded): Array<{ name: string; path: string }> {
  return [
    { name: 'needs your decision', path: '/decisions' },
    { name: 'workspaces', path: '/workspaces' },
    { name: 'projects', path: `/projects/${seeded.project}` },
    { name: 'tasks', path: '/tasks' },
    { name: 'one task', path: `/tasks/${seeded.taskKey}` },
    { name: 'reports', path: '/reports' },
    { name: 'one report', path: `/reports/${seeded.reportId}` },
  ];
}

/** Every `href` on a page, as written. */
function hrefs(page: string): string[] {
  return [...page.matchAll(/href="([^"]*)"/g)].map((match) => match[1] ?? '');
}

test('the UI serves five views, each one page rendered from the store', async () => {
  const sandbox = await seededSandbox();
  try {
    const { seeded } = sandbox;

    const decisions = await sandbox.get('/decisions');
    assert.equal(decisions.status, 200);
    assert.match(decisions.text, /needs your decision/i, 'the decision list is what waits for the owner');
    assert.match(decisions.text, /github\.refused|merge|waiver/i, 'an item says what kind of decision it is');

    const workspaces = await sandbox.get('/workspaces');
    assert.equal(workspaces.status, 200);
    assert.match(workspaces.text, /personal/, 'the workspace the store holds is on the page');
    assert.match(workspaces.text, new RegExp(`href="/projects/${seeded.project}"`), 'and its project is one click away');

    const project = await sandbox.get(`/projects/${seeded.project}`);
    assert.equal(project.status, 200);
    assert.match(project.text, /owner\/app/, 'the repo is named as GitHub names it');
    assert.match(project.text, /nova@example\.test/, 'the git identity is shown');
    assert.match(project.text, /ssh said no/, 'and why its GitHub actions are paused');
    assert.match(project.text, /L0/, 'each merge target carries the trust level GitHub holds it at');
    assert.match(project.text, /feature\/\*/, 'the approved rules are listed');
    assert.match(project.text, /spec_versions|spec versions|requirements/i, 'the spec versions are listed');
    assert.match(project.text, /config/i, 'and the config versions');
    assert.match(project.text, /main/, 'the merge queue is per target');
    assert.match(project.text, /outside/i, 'and the outside work is there');

    const tasks = await sandbox.get('/tasks');
    assert.equal(tasks.status, 200);
    assert.match(tasks.text, new RegExp(seeded.taskKey), 'the tasks of every state are listed');
    assert.match(tasks.text, /https:\/\/github\.com\/owner\/app\/pull\/1/, 'with a link to the pull request');

    const task = await sandbox.get(`/tasks/${seeded.taskKey}`);
    assert.equal(task.status, 200);
    assert.match(task.text, /timeline/i, 'one task adds its timeline');
    assert.match(task.text, /checks/, 'and the evidence of its last run');

    const reports = await sandbox.get('/reports');
    assert.equal(reports.status, 200);
    assert.match(reports.text, new RegExp(`href="/reports/${seeded.reportId}"`), 'the report index links to each report');

    const newest = /href="\/reports\/RE0000000000000000000001"/g;
    assert.equal(
      (reports.text.match(newest) ?? []).length,
      1,
      'a subject with more than one report row is listed once, as the newest one',
    );
    assert.doesNotMatch(reports.text, /RE000000000000000000ZZZ1/, 'and the older row of the same subject is not listed');

    const report = await sandbox.get(`/reports/${seeded.reportId}`);
    assert.equal(report.status, 200);
    assert.match(report.text, /Report of APP-1/, 'the report says what the report says');

    for (const view of views(seeded)) {
      const answer = await sandbox.get(view.path);
      assert.equal(answer.status, 200, `${view.name} answers`);
      assert.match(String(answer.headers['content-type']), /^text\/html; charset=utf-8$/);
      assert.match(answer.text, /^<!doctype html>/, 'the page is a whole document');
      assert.match(answer.text, /<h1>/, 'with a heading a reader lands on');
      assert.doesNotMatch(answer.text, /<script/i, 'and no script');
    }
  } finally {
    await sandbox.dispose();
  }
});

test('NFR-13.2 every view stays under 100 KB, asks for nothing outside itself and says what it left out', async () => {
  const sandbox = await seededSandbox(LARGE);
  try {
    const { seeded } = sandbox;

    for (const view of views(seeded)) {
      const answer = await sandbox.get(view.path);
      assert.equal(answer.status, 200, `${view.name} answers with a large store`);
      const bytes = Buffer.byteLength(answer.text, 'utf8');
      assert.ok(bytes <= PAGE_LIMIT, `${view.name} weighs ${String(bytes)} bytes, over the 100 KB a view may weigh`);

      assert.doesNotMatch(answer.text, /<script/i, 'no script');
      assert.doesNotMatch(answer.text, /\ssrc\s*=/i, 'no source to fetch');
      assert.doesNotMatch(answer.text, /<link\b(?![^>]*\brel="(?:manifest|apple-touch-icon|icon)")/i, 'no stylesheet to fetch: the manifest and the icons are the only links the head carries (FR-804.7)');
      assert.doesNotMatch(answer.text, /@import|url\(/i, 'and the inline sheet fetches nothing');
      assert.doesNotMatch(answer.text, /<iframe|<object|<embed/i, 'nothing is embedded from elsewhere');
      // A link the reader may follow is the only place a URL appears; the page itself asks
      // for no file, so nothing remains once the links are taken out.
      const withoutLinks = answer.text.replace(/href="[^"]*"/g, '');
      assert.doesNotMatch(withoutLinks, /https?:\/\//i, `${view.name} names a URL outside its links`);
      for (const head of answer.text.matchAll(/<link\b[^>]*>/gi)) {
        assert.match(head[0], /\bhref="\/(?!\/)/, `${view.name}: a link in the head points at this listener, not elsewhere`);
      }

      assert.match(String(answer.headers['content-security-policy']), /default-src 'none'/, 'the page is served with no way to load anything');
    }

    const tasks = await sandbox.get('/tasks');
    assert.match(tasks.text, /[0-9]+ more not shown/, 'a list that was cut says how much is not shown');

    const report = await sandbox.get(`/reports/${seeded.reportId}`);
    assert.match(report.text, /not shown/, 'a report longer than the page is cut and says so');
  } finally {
    await sandbox.dispose();
  }
});

test('every value a page shows is escaped, and a link is never a non-http scheme', async () => {
  const sandbox = await seededSandbox();
  try {
    const { seeded } = sandbox;
    for (const view of views(seeded)) {
      const answer = await sandbox.get(view.path);
      assert.equal(answer.status, 200);
      assert.doesNotMatch(answer.text, /<script/i, `${view.name} carries no markup from the store`);
      assert.doesNotMatch(answer.text, /<img|onerror=|onload=/i, `${view.name} carries no injected attribute`);

      for (const href of hrefs(answer.text)) {
        assert.match(
          href,
          /^(?:https:\/\/github\.com\/|\/)/,
          `${view.name} links to ${href}, which is not a path or an https link`,
        );
      }
    }

    const tasks = await sandbox.get('/tasks');
    assert.match(tasks.text, /&lt;script&gt;/, 'the objective a task carries is escaped');
    assert.doesNotMatch(tasks.text, /javascript:/i, 'a branch named as a script URL is not a link');

    const project = await sandbox.get(`/projects/${seeded.project}`);
    assert.match(project.text, /&lt;script&gt;/, 'the cause a repo records is escaped');
    assert.match(project.text, /Subject &lt;script&gt;/, 'so is the subject of a commit somebody else pushed');
  } finally {
    await sandbox.dispose();
  }
});

test('a report page shows a report as text, never as markup', async () => {
  const sandbox = await seededSandbox();
  try {
    const answer = await sandbox.get(`/reports/${sandbox.seeded.reportId}`);
    assert.equal(answer.status, 200);
    assert.doesNotMatch(answer.text, /<script/i, 'the report cannot inject a script');
    assert.match(answer.text, /&lt;script&gt;/, 'what the report said is shown as the text it is');
    assert.doesNotMatch(answer.text, /<p>Report of/, 'the stored HTML of the report is not served as markup');
  } finally {
    await sandbox.dispose();
  }
});

test('no view offers a merge action', async () => {
  const sandbox = await seededSandbox();
  try {
    const { seeded } = sandbox;
    for (const view of views(seeded)) {
      const answer = await sandbox.get(view.path);
      assert.doesNotMatch(answer.text, /<form[^>]*action="[^"]*(?:merge|approve)/i, `${view.name} offers no merge`);
      for (const form of answer.text.matchAll(/<form[^>]*>/g)) {
        const tag = form[0];
        const reads = /method="get"/i.test(tag);
        const starts = /method="post"/i.test(tag) && /action="\/decide\/start"/.test(tag);
        assert.ok(reads || starts, `${view.name}: a form either filters the list or starts a decision, not merge: ${tag}`);
      }
    }

    const challenge = sandbox.ui.prepare('test.probe', 'probe-subject');
    const decisions = await sandbox.get('/decisions');
    const task = await sandbox.get(`/tasks/${seeded.taskKey}`);
    assert.doesNotMatch(task.text, /merge this|merge now|approve this change/i, 'a task page names no merge action');
    assert.match(
      decisions.text,
      new RegExp(`/decide/${challenge.challenge_id}`),
      'a decision is reached through its own form, which is not on this page',
    );
  } finally {
    await sandbox.dispose();
  }
});

test('a page shows no passphrase and no stored secret', async () => {
  const sandbox = await seededSandbox();
  try {
    const secret = sandbox.ui.db.prepare('SELECT salt, hash FROM owner_secret').get() as
      | Record<string, unknown>
      | undefined;
    assert.ok(secret !== undefined, 'the sandbox set a passphrase');
    for (const view of views(sandbox.seeded)) {
      const answer = await sandbox.get(view.path);
      assert.equal(answer.status, 200);
      assert.doesNotMatch(answer.text, new RegExp(PASSPHRASE), `${view.name} shows no passphrase`);
      assert.doesNotMatch(answer.text, new RegExp(String(secret['hash'])), `${view.name} shows no passphrase hash`);
      assert.doesNotMatch(answer.text, new RegExp(String(secret['salt'])), `${view.name} shows no salt`);
    }
  } finally {
    await sandbox.dispose();
  }
});

test('every view checks the host it was asked for, and only the decision form takes a post', async () => {
  const sandbox = await seededSandbox();
  try {
    for (const view of views(sandbox.seeded)) {
      const foreign = await sandbox.ui.get(view.path, { host: 'evil.example:80' });
      assert.equal(foreign.status, 403, `${view.name} refuses a request naming another host`);

      const posted = await sandbox.ui.post(view.path, {});
      assert.equal(posted.status, 405, `${view.name} takes no post`);
    }

    const badFilter = await sandbox.get('/tasks?state=BOGUS');
    assert.equal(badFilter.status, 400, 'a filter no task state answers is refused as a bad request');
    assert.match(badFilter.text, /BOGUS/);

    const filtered = await sandbox.get('/tasks?state=REVIEW&project=personal');
    assert.equal(filtered.status, 200);
    assert.match(filtered.text, /APP-1/, 'a filter narrows the list');
    assert.doesNotMatch(filtered.text, /APP-3/, 'and leaves out the state it did not name');

    const unknown = await sandbox.get('/nowhere');
    assert.equal(unknown.status, 404);
    assert.match(unknown.text, /\/decisions/, 'a page nobody serves names the ones that exist');
  } finally {
    await sandbox.dispose();
  }
});

test('a view that names nothing in the store answers with the next step', async () => {
  const sandbox = await seededSandbox();
  try {
    const project = await sandbox.get('/projects/no-such-project');
    assert.equal(project.status, 404);
    assert.match(project.text, /no-such-project/);

    const task = await sandbox.get('/tasks/APP-999');
    assert.equal(task.status, 404);
    assert.match(task.text, /APP-999/);

    const report = await sandbox.get('/reports/NOSUCHREPORT');
    assert.equal(report.status, 404);

    const projectWithoutId = await sandbox.get('/projects');
    assert.equal(projectWithoutId.status, 404, 'a view is named, not guessed');
  } finally {
    await sandbox.dispose();
  }
});

test('the decision list links to the open form of a challenge, and that form still guards itself', async () => {
  const sandbox = await seededSandbox();
  try {
    const challenge = sandbox.ui.prepare('test.probe', 'probe-subject');
    const list = await sandbox.get('/decisions');
    assert.equal(list.status, 200);
    assert.match(list.text, new RegExp(`href="/decide/${challenge.challenge_id}"`), 'the open challenge is one click away');

    const form = await sandbox.get(`/decide/${challenge.challenge_id}`);
    assert.equal(form.status, 200);
    const refused = await send(sandbox.ui.port, `/decide/${challenge.challenge_id}`, {
      method: 'POST',
      headers: {
        host: `127.0.0.1:${sandbox.ui.port}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ challenge_id: challenge.challenge_id, passphrase: PASSPHRASE }).toString(),
    });
    assert.equal(refused.status, 403, 'a post from another origin is still refused');
  } finally {
    await sandbox.dispose();
  }
});

test('FR-804.8 a damaged approved config explains itself instead of taking the project page down', async () => {
  const sandbox = await seededSandbox();
  try {
    const { ui, seeded } = sandbox;
    ui.db
      .prepare("UPDATE config_versions SET blob = ? WHERE repo_id = ? AND status = 'approved'")
      .run('missing-blob', seeded.repoId);
    const answer = await sandbox.get(`/projects/${seeded.project}`);
    assert.equal(answer.status, 200, answer.text.slice(-400));
    assert.match(answer.text, /unreadable/, 'the page says the approved config could not be read');
    assert.doesNotMatch(answer.text, /Something went wrong/, 'and no 500 takes the page down');
  } finally {
    await sandbox.dispose();
  }
});

test('FR-202.3 the cancel form is offered only where a cancel is allowed', async () => {
  const sandbox = await seededSandbox();
  try {
    const { ui, seeded } = sandbox;
    const path = `/tasks/${seeded.taskKey}`;
    const before = await sandbox.get(path);
    assert.equal(before.status, 200);
    assert.match(before.text, /name="kind" value="task.cancel"/, 'a cancellable task offers the form');

    for (const state of ['COMPLETED', 'CANCELLED']) {
      ui.db.prepare('UPDATE tasks SET state = ? WHERE key = ?').run(state, seeded.taskKey);
      const answer = await sandbox.get(path);
      assert.equal(answer.status, 200);
      assert.doesNotMatch(answer.text, /name="kind" value="task.cancel"/, `a ${state} task offers no dead cancel button`);
    }
  } finally {
    await sandbox.dispose();
  }
});
