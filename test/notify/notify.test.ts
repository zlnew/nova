import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { DatabaseSync } from 'node:sqlite';
import type { NeededDecision } from '../../src/decisions/needs.ts';
import { notifyNewDecisions, type Notified } from '../../src/notify/notify.ts';
import { notifySendNotifier, type NotificationText, type Notifier } from '../../src/notify/send.ts';
import { resolveStateLayout } from '../../src/service/home.ts';
import { startService } from '../../src/service/server.ts';
import { buildStatus, type StatusPayload } from '../../src/service/status.ts';
import { openDatabase } from '../../src/store/db.ts';
import { decisionsPage } from '../../src/ui/views.ts';
import { serviceInfo } from '../service/helpers.ts';

/** The instant every fixture is written at; the clock the step reads moves with a test. */
const START = new Date('2026-12-05T00:00:00.000Z');
const AT = START.toISOString();

const INSERT_WORKSPACE = 'INSERT INTO workspaces (id, name, path, created_at) VALUES (?, ?, ?, ?)';
const INSERT_PROJECT =
  'INSERT INTO projects (id, workspace_id, slug, prefix, title, next_seq, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)';
const INSERT_REPO = `INSERT INTO repos (id, project_id, local_path, gh_owner, gh_name, remote_url, account,
  git_identity, rights_json, access, access_cause, status, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, 'active', ?)`;
const INSERT_TASK = `INSERT INTO tasks (id, key, project_id, repo_id, objective, source, target, state, created_at)
  VALUES (?, ?, 'p1', 'r1', 'Do the thing', 'feature/x', 'main', ?, ?)`;

/** A notifier that keeps what it was asked to show, and answers as the desktop did. */
interface Recorder extends Notifier {
  readonly calls: NotificationText[];
}

function recorder(answer: (call: number) => { ok: boolean; cause?: string; unavailable?: boolean } = () => ({ ok: true })): Recorder {
  const calls: NotificationText[] = [];
  return {
    calls,
    send: (text) => {
      calls.push(text);
      const result = answer(calls.length);
      return Promise.resolve({
        ok: result.ok,
        cause: result.cause ?? '',
        unavailable: result.unavailable ?? false,
      });
    },
  };
}

/** One state directory with a file database, so a restart reads what the last run wrote. */
interface Box {
  readonly root: string;
  db: DatabaseSync;
  reopen(): void;
  close(): void;
  readonly at: Date;
  insertRepo(id: string, owner: string, name: string, access?: string): string;
  insertTask(key: string, state: string): string;
}

function box(): Box {
  const root = mkdtempSync(join(tmpdir(), `nova-notify-${String(process.pid)}-`));
  const path = join(root, 'state.db');
  let db = openDatabase(path);
  db.prepare(INSERT_WORKSPACE).run('w1', 'main', '/work/main', AT);
  db.prepare(INSERT_PROJECT).run('p1', 'w1', 'alpha', 'AL', 'Alpha', 1, AT);
  const at = new Date(START.getTime());

  return {
    root,
    get db(): DatabaseSync {
      return db;
    },
    at,
    reopen() {
      db.close();
      db = openDatabase(path);
    },
    close() {
      db.close();
    },
    insertRepo(id, owner, name, access = 'ok') {
      db.prepare(INSERT_REPO).run(
        id,
        'p1',
        `/work/${id}`,
        owner,
        name,
        `git@github.com:${owner}/${name}.git`,
        `${owner}-user`,
        'Owner <owner@example.test>',
        access,
        access === 'ok' ? null : 'the token was refused',
        AT,
      );
      return id;
    },
    insertTask(key, state) {
      const id = `T${key}`;
      db.prepare(INSERT_TASK).run(id, key, state, AT);
      return id;
    },
  };
}

/** The rows of this feature's own record, in the order the table holds them. */
function noticeKeys(db: DatabaseSync): string[] {
  return db
    .prepare("SELECT key FROM notices WHERE substr(key, 1, 7) = 'notify.' ORDER BY key")
    .all()
    .map((row) => String((row as Record<string, unknown>)['key']));
}

/** One step run over a box, with the clock the step reads. */
function step(boxed: Box, notifier: Notifier, options: { items?: () => readonly NeededDecision[] } = {}): Promise<Notified[]> {
  return notifyNewDecisions({
    db: boxed.db,
    notifier,
    now: () => new Date(boxed.at.getTime()),
    ...(options.items === undefined ? {} : { items: options.items }),
  });
}

test('FR-805.1 a new item under needs your decision is notified once, naming its kind and its identity', async () => {
  const boxed = box();
  try {
    boxed.insertRepo('r1', 'acme', 'alpha');
    boxed.insertTask('AL-1', 'REVIEW');
    const owner = recorder();

    const told = await step(boxed, owner);
    assert.deepEqual(
      told.map((entry) => [entry.result, entry.kind, entry.subject]),
      [['sent', 'task.review', 'AL-1']],
      'one item was told, and the step says which',
    );
    assert.equal(owner.calls.length, 1, 'one desktop notification for one new item');
    const [call] = owner.calls;
    assert.equal(call?.summary, 'Nova: task.review', 'the notification names the kind');
    assert.equal(call?.body, 'acme/alpha — AL-1', 'and where the item is, by repo and task key');
    assert.deepEqual(noticeKeys(boxed.db), ['notify.sent:task.review:AL-1'], 'the record says it was told');
  } finally {
    boxed.close();
    rmSync(boxed.root, { recursive: true, force: true });
  }
});

test('FR-805.1 a pull request item is named by its repo and its number, and nothing it carries is told', async () => {
  const boxed = box();
  try {
    boxed.insertRepo('r1', 'acme', 'alpha');
    boxed.db
      .prepare(
        `INSERT INTO managed_prs (id, repo_id, number, source, target, rule_index, merger, profile, method, state, created_at)
         VALUES ('PR1', 'r1', 12, 'feature/x', 'main', 1, 'owner', 'standard', 'merge', 'review', ?)`,
      )
      .run(AT);
    const owner = recorder();

    await step(boxed, owner);
    assert.equal(owner.calls.length, 1, 'one notification');
    assert.equal(owner.calls[0]?.summary, 'Nova: pr.review', 'the kind is named');
    assert.equal(owner.calls[0]?.body, 'acme/alpha — PR #12', 'the repo and the pull request number only');
    for (const text of [owner.calls[0]?.summary ?? '', owner.calls[0]?.body ?? '']) {
      assert.doesNotMatch(text, /read .* into /, 'the cause the list carries is not told');
      assert.doesNotMatch(text, /\.\.\.|https?:\/\//, 'no link, no cause, no detail');
    }
  } finally {
    boxed.close();
    rmSync(boxed.root, { recursive: true, force: true });
  }
});

test('FR-805.2 an item that stays listed is not told again, not even after a restart', async () => {
  const boxed = box();
  try {
    boxed.insertRepo('r1', 'acme', 'alpha');
    boxed.insertTask('AL-1', 'REVIEW');
    const first = recorder();
    await step(boxed, first);
    assert.equal(first.calls.length, 1, 'told once');

    // A second cycle of the same service, and then a second process over the same state.
    assert.deepEqual(await step(boxed, first), [], 'nothing new is told in the next cycle');
    assert.equal(first.calls.length, 1, 'still one notification');
    boxed.reopen();
    const second = recorder();
    assert.deepEqual(await step(boxed, second), [], 'a restart reads the record and stays quiet');
    assert.equal(second.calls.length, 0, 'no notification after the restart');
    assert.deepEqual(noticeKeys(boxed.db), ['notify.sent:task.review:AL-1'], 'the record survives the restart');
  } finally {
    boxed.close();
    rmSync(boxed.root, { recursive: true, force: true });
  }
});

test('FR-805.2 an item that was resolved and appears again is told again', async () => {
  const boxed = box();
  try {
    boxed.insertRepo('r1', 'acme', 'alpha');
    const id = boxed.insertTask('AL-1', 'REVIEW');
    const owner = recorder();
    await step(boxed, owner);
    assert.equal(owner.calls.length, 1, 'told the first time');

    boxed.db.prepare('UPDATE tasks SET state = ? WHERE id = ?').run('IN_PROGRESS', id);
    assert.deepEqual(await step(boxed, owner), [], 'a resolved item is not told');
    assert.deepEqual(noticeKeys(boxed.db), [], 'and its record is dropped, so it can be told again');

    boxed.db.prepare('UPDATE tasks SET state = ? WHERE id = ?').run('REVIEW', id);
    await step(boxed, owner);
    assert.equal(owner.calls.length, 2, 'the same item, listed again, is told again');
    assert.deepEqual(owner.calls[1], owner.calls[0], 'with the same text');
  } finally {
    boxed.close();
    rmSync(boxed.root, { recursive: true, force: true });
  }
});

test('FR-805.3 a notification that cannot be sent is not recorded as sent, is shown in nova status, and is not retried every cycle', async () => {
  const boxed = box();
  try {
    boxed.insertRepo('r1', 'acme', 'alpha');
    boxed.insertTask('AL-1', 'REVIEW');
    const broken = recorder(() => ({ ok: false, cause: 'Cannot autolaunch D-Bus without X11 $DISPLAY' }));

    const told = await step(boxed, broken);
    assert.deepEqual(
      told.map((entry) => [entry.result, entry.kind, entry.subject]),
      [['failed', 'task.review', 'AL-1']],
      'the failure is reported, not thrown',
    );
    assert.deepEqual(
      boxed.db
        .prepare("SELECT key FROM notices WHERE substr(key, 1, 13) = 'notify.sent:'")
        .all(),
      [],
      'no row claims it was sent',
    );
    const status: StatusPayload = buildStatus(boxed.db, { ...serviceInfo(), settings: { ui_port: 7477, parallel: 2, notify: true } });
    assert.deepEqual(
      status.notices.map((notice) => notice.key),
      ['notify.failed:task.review:AL-1: Cannot autolaunch D-Bus without X11 $DISPLAY'],
      'nova status carries the cause, which is why the row is a prefix and the cause after it',
    );

    // One cycle later the item is still listed, and the desktop is still broken: no flood.
    boxed.at.setTime(boxed.at.getTime() + 60_000);
    assert.deepEqual(await step(boxed, broken), [], 'the failed send waits instead of retrying every cycle');
    assert.equal(broken.calls.length, 1, 'one attempt');

    // After the wait the cycle tries once more, and this time it works.
    boxed.at.setTime(boxed.at.getTime() + 16 * 60_000);
    const working = recorder();
    const later = await step(boxed, working);
    assert.deepEqual(later.map((entry) => entry.result), ['sent'], 'the item is tried again, and told');
    assert.deepEqual(noticeKeys(boxed.db), ['notify.sent:task.review:AL-1'], 'the failure is forgotten once it is sent');
    assert.deepEqual(
      buildStatus(boxed.db, serviceInfo()).notices.map((notice) => notice.key),
      [],
      'and status lists no notice for an item that was told: the row is this feature\u2019s memory',
    );
  } finally {
    boxed.close();
    rmSync(boxed.root, { recursive: true, force: true });
  }
});

test('FR-805.3 a hanging notify-send is a failure, and the cycle is not held by it', async () => {
  const root = mkdtempSync(join(tmpdir(), `nova-notify-hang-${String(process.pid)}-`));
  const previous = process.env['PATH'];
  try {
    const bin = join(root, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'notify-send'), '#!/bin/sh\nsleep 30\n', { mode: 0o755 });
    chmodSync(join(bin, 'notify-send'), 0o755);
    process.env['PATH'] = `${bin}:${previous ?? ''}`;
    const boxed = box();
    try {
      boxed.insertRepo('r1', 'acme', 'alpha');
      boxed.insertTask('AL-1', 'REVIEW');
      const started = Date.now();
      const told = await notifyNewDecisions({
        db: boxed.db,
        notifier: notifySendNotifier({ env: process.env, timeoutMs: 200 }),
        now: () => new Date(boxed.at.getTime()),
      });
      const spent = Date.now() - started;
      assert.deepEqual(told.map((entry) => entry.result), ['failed'], 'a hung notify-send is a failure');
      assert.match(told[0]?.cause ?? '', /timed out|did not answer/, `the cause names the wait: ${told[0]?.cause ?? ''}`);
      assert.ok(spent < 5_000, `the step returned on its own timeout, in ${String(spent)} ms`);
      assert.deepEqual(
        noticeKeys(boxed.db),
        ['notify.failed:task.review:AL-1: notify-send did not answer within 200 ms'],
        'the cause is recorded, and nothing claims it was sent',
      );
    } finally {
      boxed.close();
      rmSync(boxed.root, { recursive: true, force: true });
    }
  } finally {
    if (previous === undefined) delete process.env['PATH'];
    else process.env['PATH'] = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

/** A fake `notify-send` that appends each argument on its own line, one call per block. */
function fakeNotifySend(root: string, options: { exit?: number } = {}): { readonly bin: string; readonly file: string } {
  const bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  const file = join(root, 'calls.txt');
  const script = `#!/bin/sh
{
  echo '--- call'
  for arg in "$@"; do
    printf '%s\\n' "$arg"
  done
} >> '${file}'
exit ${String(options.exit ?? 0)}
`;
  writeFileSync(join(bin, 'notify-send'), script, { mode: 0o755 });
  chmodSync(join(bin, 'notify-send'), 0o755);
  return { bin, file };
}

test('FR-805.1 a notification runs with an argument vector: the stored text can be neither an option nor markup', async () => {
  const root = mkdtempSync(join(tmpdir(), `nova-notify-argv-${String(process.pid)}-`));
  try {
    const fake = fakeNotifySend(root);
    const boxed = box();
    try {
      boxed.insertRepo('r1', '--urgency=critical', 'alpha<b>');
      boxed.insertTask('AL-1', 'REVIEW');

      const told = await notifyNewDecisions({
        db: boxed.db,
        notifier: notifySendNotifier({ env: { ...process.env, PATH: `${fake.bin}:${process.env['PATH'] ?? ''}` } }),
        now: () => new Date(boxed.at.getTime()),
      });
      assert.deepEqual(told.map((entry) => entry.result), ['sent'], 'the stub answered, so it was a real call');

      const lines = readFileSync(fake.file, 'utf8').split('\n');
      assert.equal(lines[0], '--- call', 'one call');
      const args = lines.slice(1).filter((line) => line !== '');
      const text = args.slice(3);
      assert.deepEqual(args.slice(0, 3), ['--app-name', 'Nova', '--'], 'the options come first, and the text after them');
      assert.equal(text.length, 2, 'a summary and one line under it');
      assert.equal(text[0], 'Nova: task.review', 'the summary names the kind, and is this build\u2019s own text');
      assert.match(text[1] ?? '', /^--urgency=critical\/alpha/, 'the repo arrives whole, dashes and all, after the separator');
      assert.match(text[1] ?? '', /AL-1$/, 'and the task key');
      for (const line of text) {
        assert.doesNotMatch(line, /[<>]/, `no markup reaches the notification server: ${line}`);
        assert.doesNotMatch(line, /[\u0000-\u001f]/, 'one line');
      }
    } finally {
      boxed.close();
      rmSync(boxed.root, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('FR-805.1 draft changes never notify', async () => {
  const boxed = box();
  try {
    boxed.insertRepo('r1', 'acme', 'alpha');
    const owner = recorder();
    const draft: NeededDecision = {
      kind: 'draft changes',
      subject: 'docs/requirements.md',
      repo: 'acme/alpha',
      path: '/work/r1',
      account: 'acme-user',
      access: 'ok',
      cause: 'docs/requirements.md moved since it was approved',
    };
    const told = await step(boxed, owner, { items: () => [draft] });
    assert.deepEqual(told, [], 'a draft is something to read, not news');
    assert.equal(owner.calls.length, 0, 'no notification');
  } finally {
    boxed.close();
    rmSync(boxed.root, { recursive: true, force: true });
  }
});

test('FR-805.2 the same item with a different cause is not told again', async () => {
  const boxed = box();
  try {
    boxed.insertRepo('r1', 'acme', 'alpha');
    const id = boxed.insertTask('AL-1', 'BLOCKED');
    const owner = recorder();
    await step(boxed, owner);
    assert.equal(owner.calls.length, 1, 'told once');

    // The item is the same task; what the list says about it moved.
    boxed.db.prepare('UPDATE tasks SET failures = 2 WHERE id = ?').run(id);
    assert.deepEqual(await step(boxed, owner), [], 'a moved cause is not news');
    assert.equal(owner.calls.length, 1, 'still one notification');
    assert.deepEqual(noticeKeys(boxed.db), ['notify.sent:task.blocked:AL-1'], 'and the record still names the item once');
  } finally {
    boxed.close();
    rmSync(boxed.root, { recursive: true, force: true });
  }
});

test('FR-805.2 the same items in another order are not told again', async () => {
  const boxed = box();
  try {
    boxed.insertRepo('r1', 'acme', 'alpha');
    boxed.insertTask('AL-1', 'REVIEW');
    boxed.insertTask('AL-2', 'REVIEW');
    const owner = recorder();
    await step(boxed, owner);
    assert.deepEqual(
      owner.calls.map((call) => call.body),
      ['acme/alpha — AL-1', 'acme/alpha — AL-2'],
      'both told, in the order the list holds them',
    );

    // The list is ordered oldest first, and what it is ordered by can move.
    boxed.db.prepare('UPDATE tasks SET created_at = ? WHERE key = ?').run('2026-12-06T00:00:00.000Z', 'AL-1');
    assert.deepEqual(await step(boxed, owner), [], 'the same items, read in another order, are not news');
    assert.equal(owner.calls.length, 2, 'no second notification for either');
  } finally {
    boxed.close();
    rmSync(boxed.root, { recursive: true, force: true });
  }
});

test('FR-805.1 two items that differ only in kind are both told', async () => {
  const boxed = box();
  try {
    boxed.insertRepo('r1', 'acme', 'alpha');
    const owner = recorder();
    const item = (kind: string): NeededDecision => ({
      kind,
      subject: 'AL-1',
      repo: 'acme/alpha',
      path: '/work/r1',
      account: 'acme-user',
      access: 'ok',
      cause: 'two things wait on the same task',
      task: 'AL-1',
    });
    const told = await step(boxed, owner, { items: () => [item('task.review'), item('task.needs_approval')] });
    assert.deepEqual(
      told.map((entry) => `${entry.kind}:${entry.subject}`),
      ['task.review:AL-1', 'task.needs_approval:AL-1'],
      'the kind is part of what an item is',
    );
    assert.equal(owner.calls.length, 2, 'both are told');
  } finally {
    boxed.close();
    rmSync(boxed.root, { recursive: true, force: true });
  }
});

test('FR-805.2 a decision list that cannot be read tells nobody and deletes no row', async () => {
  const boxed = box();
  try {
    boxed.insertRepo('r1', 'acme', 'alpha');
    boxed.insertTask('AL-1', 'REVIEW');
    const owner = recorder();
    await step(boxed, owner);
    assert.deepEqual(noticeKeys(boxed.db), ['notify.sent:task.review:AL-1'], 'the item was told');

    await assert.rejects(
      step(boxed, owner, {
        items: () => {
          throw new Error('the store is busy');
        },
      }),
      /the store is busy/,
      'the failure reaches the cycle, which reports it and carries on',
    );
    assert.equal(owner.calls.length, 1, 'and nothing is sent from a list nobody read');
    assert.deepEqual(noticeKeys(boxed.db), ['notify.sent:task.review:AL-1'], 'no row is deleted on a read that failed');
  } finally {
    boxed.close();
    rmSync(boxed.root, { recursive: true, force: true });
  }
});

test('FR-805.2 a list longer than the one a person reads is read whole, so no waiting item is told twice', async () => {
  const boxed = box();
  try {
    boxed.insertRepo('r1', 'acme', 'alpha');
    // One more item than the list a CLI or a page returns, so the last one sits outside it.
    for (let index = 1; index <= 201; index += 1) boxed.insertTask(`AL-${String(index)}`, 'REVIEW');
    const owner = recorder();
    await step(boxed, owner);
    assert.equal(owner.calls.length, 201, 'every new item is told once');
    assert.equal(noticeKeys(boxed.db).length, 201, 'and every one of them is recorded');

    assert.deepEqual(await step(boxed, owner), [], 'a second cycle tells none of them');
    assert.equal(owner.calls.length, 201, 'still one each');

    // One item resolves, so the last item moves inside the cap: an item that still waits is not
    // resolved, and reading a cut list would forget it here and tell it again below.
    boxed.db.prepare('UPDATE tasks SET state = ? WHERE key = ?').run('IN_PROGRESS', 'AL-1');
    await step(boxed, owner);
    assert.equal(noticeKeys(boxed.db).length, 200, 'only the resolved item is forgotten');
    assert.deepEqual(await step(boxed, owner), [], 'the item that moved inside the cap is not told again');
    assert.equal(owner.calls.length, 201, 'no notification for it');

    boxed.db.prepare('UPDATE tasks SET state = ? WHERE key = ?').run('REVIEW', 'AL-1');
    await step(boxed, owner);
    assert.equal(owner.calls.length, 202, 'the resolved item, listed again, is told again');
    assert.deepEqual(
      owner.calls.at(-1)?.body,
      'acme/alpha — AL-1',
      'and it is the one that came back',
    );
  } finally {
    boxed.close();
    rmSync(boxed.root, { recursive: true, force: true });
  }
});

test('another feature keeps its notices: only this one is read, written and deleted', async () => {
  const boxed = box();
  try {
    boxed.insertRepo('r1', 'acme', 'alpha');
    const id = boxed.insertTask('AL-1', 'REVIEW');
    boxed.db.prepare('INSERT INTO notices (key, sent_at, created_at) VALUES (?, ?, ?)').run(`report.failed:${id}`, AT, AT);
    boxed.db.prepare('INSERT INTO notices (key, sent_at, created_at) VALUES (?, ?, ?)').run('decision:1', AT, AT);
    const owner = recorder();
    await step(boxed, owner);
    assert.deepEqual(
      boxed.db.prepare('SELECT key FROM notices ORDER BY key').all().map((row) => String((row as Record<string, unknown>)['key'])),
      ['decision:1', `report.failed:${id}`, 'notify.sent:task.review:AL-1'].sort(),
      'the other rows are untouched',
    );

    boxed.db.prepare('UPDATE tasks SET state = ? WHERE id = ?').run('IN_PROGRESS', id);
    await step(boxed, owner);
    assert.deepEqual(
      boxed.db.prepare('SELECT key FROM notices ORDER BY key').all().map((row) => String((row as Record<string, unknown>)['key'])),
      ['decision:1', `report.failed:${id}`],
      'a resolved item drops this feature row only',
    );
  } finally {
    boxed.close();
    rmSync(boxed.root, { recursive: true, force: true });
  }
});

/** Seeds the rows one decision item is read from: a repo, and a task waiting for a review. */
async function seedItem(db: DatabaseSync): Promise<void> {
  db.prepare(INSERT_WORKSPACE).run('w1', 'main', '/work/main', AT);
  db.prepare(INSERT_PROJECT).run('p1', 'w1', 'alpha', 'AL', 'Alpha', 1, AT);
  db.prepare(INSERT_REPO).run(
    'r1',
    'p1',
    '/work/r1',
    'acme',
    'alpha',
    'git@github.com:acme/alpha.git',
    'acme-user',
    'Owner <owner@example.test>',
    'ok',
    null,
    AT,
  );
  db.prepare(INSERT_TASK).run('TAL-1', 'AL-1', 'REVIEW', AT);
}

/** Waits, without a timer of the test runner's, for the cycle to do its work. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Waits until `ready` holds, or gives up; the cycle runs on its own timer. */
async function until(ready: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (ready()) return;
    await sleep(25);
  }
}

test('FR-805.3 a told item is not listed as a notice, and a failed one is shown as what it is', async () => {
  const boxed = box();
  try {
    boxed.insertRepo('r1', 'acme', 'alpha');
    boxed.insertTask('AL-1', 'REVIEW');
    await step(boxed, recorder());
    boxed.insertTask('AL-2', 'REVIEW');
    await step(boxed, recorder(() => ({ ok: false, cause: 'no session bus' })));

    assert.deepEqual(
      buildStatus(boxed.db, serviceInfo()).notices.map((notice) => notice.key),
      ['notify.failed:task.review:AL-2: no session bus'],
      'status lists the item that could not be told, and not the one that was',
    );

    const page = decisionsPage({ db: boxed.db, env: {}, info: serviceInfo(), now: new Date(boxed.at.getTime()) });
    assert.match(page, /notify\.failed:task\.review:AL-2: no session bus/, 'the cause reaches the page');
    assert.doesNotMatch(page, /notify\.sent:/, 'an item the owner was told about is not listed again');
    assert.match(page, /could not be told/, 'and the row says the send failed');
    assert.doesNotMatch(page, /told you once at/, 'nothing on the page claims a notification that was not sent');
  } finally {
    boxed.close();
    rmSync(boxed.root, { recursive: true, force: true });
  }
});

test('FR-805.1 the service tells the owner of a new item within one poll interval, and not again after a restart', async () => {
  const root = mkdtempSync(join(tmpdir(), `nova-notify-service-${String(process.pid)}-`));
  const home = join(root, 'home');
  const owner = recorder();
  let told = 0;
  try {
    const layout = resolveStateLayout({ env: { NOVA_HOME: home }, cwd: root });
    const first = await startService({
      layout,
      version: '9.9.9',
      settings: { ui_port: 0, parallel: 1, notify: true },
      notifier: owner,
      pollIntervalMs: 50,
    });
    try {
      await seedItem(first.db);
      // The cycle that finds a repository unreachable lists it too, so the test waits for the
      // item it seeded and lets the others be whatever this host's access check found.
      const review = (): NotificationText[] => owner.calls.filter((call) => call.summary === 'Nova: task.review');
      await until(() => review().length > 0);
      assert.deepEqual(
        review().map((call) => [call.summary, call.body]),
        [['Nova: task.review', 'acme/alpha — AL-1']],
        'one notification, within a poll interval',
      );
    } finally {
      await first.close();
    }
    told = owner.calls.length;
    assert.ok(told >= 1, 'the first service told the owner something');

    const second = await startService({
      layout,
      version: '9.9.9',
      settings: { ui_port: 0, parallel: 1, notify: true },
      notifier: owner,
      pollIntervalMs: 50,
    });
    try {
      // Two cycles are enough for a service that forgot it had told the owner.
      await sleep(300);
      assert.equal(owner.calls.length, told, 'a restart does not tell the owner the same item again');
    } finally {
      await second.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('FR-805.3 the service sends none when desktop notifications are off, as --no-notify starts it', async () => {
  const root = mkdtempSync(join(tmpdir(), `nova-notify-off-${String(process.pid)}-`));
  const owner = recorder();
  try {
    const layout = resolveStateLayout({ env: { NOVA_HOME: join(root, 'home') }, cwd: root });
    const service = await startService({
      layout,
      version: '9.9.9',
      settings: { ui_port: 0, parallel: 1, notify: false },
      notifier: owner,
      pollIntervalMs: 50,
    });
    try {
      await seedItem(service.db);
      await sleep(300);
      assert.equal(owner.calls.length, 0, 'not one notification');
      assert.deepEqual(noticeKeys(service.db), [], 'and nothing is recorded');
      const status = buildStatus(service.db, service.info);
      assert.equal(status.service.settings.notify, false, 'status says notifications are off');
      assert.equal(status.notices.length, 0, 'with no notice about them either');
    } finally {
      await service.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** Runs one short `nova` invocation in a child and reports its exit code and streams. */
function nova(args: readonly string[], env: NodeJS.ProcessEnv, cwd: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [new URL('../../src/cli/index.ts', import.meta.url).pathname, ...args], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('FR-805.3 --no-notify on nova serve sends nothing, while the same home without it does', async () => {
  const root = mkdtempSync(join(tmpdir(), `nova-notify-flag-${String(process.pid)}-`));
  // Every service started here, so a failed assertion cannot leave one running and hang the file.
  const services: ChildProcess[] = [];
  try {
    const home = join(root, 'home');
    const layout = resolveStateLayout({ env: { NOVA_HOME: home }, cwd: root });
    // The state is seeded by a service of its own, which is then stopped: a real start reads it.
    const seeder = await startService({
      layout,
      version: '9.9.9',
      settings: { ui_port: 0, parallel: 1, notify: false },
      pollIntervalMs: 60_000,
    });
    try {
      await seedItem(seeder.db);
    } finally {
      await seeder.close();
    }

    const env: NodeJS.ProcessEnv = {
      PATH: process.env['PATH'],
      HOME: join(root, 'owner-home'),
      LANG: 'C',
      NOVA_HOME: home,
    };

    for (const [label, args, sends] of [
      ['off', ['--ui-port', '0', '--no-notify'], false],
      ['on', ['--ui-port', '0'], true],
    ] as const) {
      const fake = fakeNotifySend(join(root, label));
      const child = spawn(process.execPath, [new URL('../../src/cli/index.ts', import.meta.url).pathname, 'serve', ...args], {
        cwd: root,
        env: { ...env, PATH: `${fake.bin}:${env.PATH ?? ''}` },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      services.push(child);
      let said = '';
      child.stderr.on('data', (chunk: Buffer) => (said += chunk.toString('utf8')));
      const exited = new Promise<number | null>((resolve) => child.once('close', (code) => resolve(code)));

      // Wait for the service to answer, so the run below is a cycle and not a start-up race, and
      // for its first cycle to finish telling what it found.
      // A fixed pause is not enough on a loaded machine: ask until it answers or the time is up.
      let ready = await nova(['status', '--json'], env, root);
      for (const deadline = Date.now() + 15_000; ready.code !== 0 && Date.now() < deadline; ) {
        await sleep(100);
        ready = await nova(['status', '--json'], env, root);
      }
      assert.equal(ready.code, 0, `nova serve ${label} was up: ${ready.stderr}${said}`);
      const calls = (): number => {
        try {
          return readFileSync(fake.file, 'utf8').split('\n').filter((line) => line === '--- call').length;
        } catch {
          return 0;
        }
      };
      if (sends) await until(() => calls() > 0, 10_000);
      else await sleep(1_500);
      // Still answering after the wait, so what was read is the service's own doing.
      assert.equal((await nova(['status', '--json'], env, root)).code, 0, `nova serve ${label} kept serving`);

      child.kill('SIGTERM');
      assert.equal(await exited, 0, `nova serve ${label} stopped on the signal: ${said}`);

      if (sends) {
        assert.match(readFileSync(fake.file, 'utf8'), /Nova: task\.review/, 'the item is told when notifications are on');
      } else {
        assert.equal(calls(), 0, `nova serve with notifications ${label} made ${String(calls())} calls`);
      }
    }
  } finally {
    for (const service of services) {
      if (service.exitCode === null && service.signalCode === null) service.kill('SIGKILL');
    }
    rmSync(root, { recursive: true, force: true });
  }
});
