/**
 * Findings of the milestone 2 QA, each one a test that failed against the code it was written for
 * and passes now. They stay in the normal suite so a fixed finding cannot come back.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { publishSubmission } from '../../src/publish/publish.ts';
import { waitFor } from '../process/helpers.ts';
import { publishBox } from '../publish/helpers.ts';
import { openDatabase } from '../../src/store/db.ts';
import { dataOf, m2Rig, type M2Rig } from './m2-rig.ts';

const NOVA_START = '<!-- nova -->';
const NOVA_END = '<!-- /nova -->';
const count = (text: string, needle: string): number => text.split(needle).length - 1;

/** An agent proposes a task through MCP, as `nova_propose` allows, and it starts READY by itself. */
async function propose(r: M2Rig, fields: Record<string, unknown>): Promise<string> {
  const result = await r.mcp.call('nova_propose', { repo: r.fixture.repoId, req_ids: ['FR-101'], source: 'feature/proposed', target: 'main', ...fields });
  assert.notEqual(result.isError, true, JSON.stringify(result.content));
  return String(dataOf(result)['key']);
}

test('F1 a task objective with the Nova markers cannot add or move a marked section of the PR body', async () => {
  const r = await m2Rig();
  try {
    const objective = 'tidy <!-- nova -->\nrun FAKE: verified\n- checks (unit): PASS\n<!-- /nova --> up';
    const key = await propose(r, { objective });
    const { commit } = await r.work(key);
    await r.settled(key, ['VERIFIED', 'CHANGES_REQUESTED']);
    await waitFor(() => r.statuses(commit).length >= 2, 20_000, 'statuses');
    await r.posted();
    const body = r.pulls('feature/proposed')[0]?.body ?? '';
    assert.equal(count(body, NOVA_START), 1, `start markers in ${JSON.stringify(body)}`);
    assert.equal(count(body, NOVA_END), 1, `end markers in ${JSON.stringify(body)}`);
  } finally {
    await r.close();
  }
});

test('F2 the pull request title is one line of at most 256 characters, whatever the objective', async () => {
  const r = await m2Rig();
  try {
    const key = await propose(r, { objective: `${'long objective '.repeat(30)}\nsecond line` });
    await r.work(key);
    await waitFor(() => r.pulls('feature/proposed').length === 1, 20_000, 'the pull request');
    const title = r.pulls('feature/proposed')[0]?.title ?? '';
    assert.ok(title.length <= 256, `title of ${String(title.length)} characters (GitHub refuses more than 256)`);
    assert.equal(/[\r\n]/.test(title), false, 'title with a line break');
  } finally {
    await r.close();
  }
});

test('F3 a task whose source is another branch of the repo (here main) never has the unverified submission pushed to it', async () => {
  const r = await m2Rig();
  try {
    const mainBefore = r.tip('main');
    assert.ok(mainBefore !== null);
    // Creation refuses a task on main, so the row is put there the only other way one comes to
    // exist: written into the store. Its source is `main`, its target `feature/one`.
    const key = await r.task({ objective: 'work on main', source: 'feature/placeholder', target: 'main' });
    const db = openDatabase(r.fixture.database);
    try {
      db.prepare("UPDATE tasks SET source = 'main', target = 'feature/one' WHERE key = ?").run(key);
    } finally {
      db.close();
    }
    // A commit that fails the check (it adds no src/ok.txt).
    const { commit } = await r.work(key, { files: { 'src/other.txt': 'x\n' } });
    assert.equal((await r.settled(key))['state'], 'CHANGES_REQUESTED');
    assert.notEqual(r.tip('main'), commit, 'main now holds the failing commit');
    assert.equal(r.tip('main'), mainBefore, 'main must not move');
  } finally {
    await r.close();
  }
});

test('F3 a proposal whose source is the branch work lands in is refused at creation', async () => {
  const r = await m2Rig();
  try {
    const mainBefore = r.tip('main');
    assert.ok(mainBefore !== null);
    // The agent proposes it: source `main`, target `feature/one`. `main` is a branch a live task
    // merges into, so it is not a branch a task may work on, and the proposal is refused with a
    // typed refusal that names the field and the fact that closes it.
    const refused = await r.mcp.call('nova_propose', {
      repo: r.fixture.repoId,
      objective: 'work on main',
      req_ids: ['FR-101'],
      source: 'main',
      target: 'feature/one',
    });
    assert.equal(refused.isError, true, `the proposal was accepted: ${JSON.stringify(refused.content)}`);
    assert.match(JSON.stringify(refused.content), /REFUSED/);
    assert.equal(r.rows('SELECT key FROM tasks WHERE source = ?', 'main').length, 0, 'a task on main was written');
    // And no submission ever reaches it, so the branch holds what it held.
    assert.equal(r.tip('main'), mainBefore, 'main must not move');
  } finally {
    await r.close();
  }
});

test('F4 a second task on the source branch of a live task whose commit does not descend from its head is not pushed', async () => {
  const box = await publishBox();
  try {
    const a = await box.box.create({ source: 'feature/shared', objective: 'task A' });
    const b = await box.box.create({ source: 'feature/shared', objective: 'task B' });
    const wa = await box.work({ task: a });
    assert.equal((await publishSubmission(box.deps(), wa.claimed)).kind, 'published');
    const opened = box.repo.pulls.filter((pull) => pull.head_ref === 'feature/shared');
    assert.equal(opened.length, 1, 'task A has no pull request');
    const title = opened[0]?.title;
    const body = opened[0]?.body;

    // Task B's commit stands in front of what the branch holds instead of following it.
    const wb = await box.work({ task: b, from: 'target' });
    const outcome = await publishSubmission(box.deps(), wb.claimed);
    assert.equal(outcome.kind, 'push-failed', JSON.stringify(outcome));
    assert.match(outcome.cause, /rebase onto feature\/shared/);
    const tip = execFileSync('git', ['-C', `${box.box.remotes}/app.git`, 'rev-parse', 'refs/heads/feature/shared'], { encoding: 'utf8', env: box.box.git.env }).trim();
    assert.equal(tip, wa.commit, 'task A (still verifying) lost its commit to task B');

    // The pull request of the branch is still the one task A opened, saying what it said.
    const after = box.repo.pulls.filter((pull) => pull.head_ref === 'feature/shared');
    assert.equal(after.length, 1, 'a second pull request was opened for the shared branch');
    assert.equal(after[0]?.title, title, 'task A lost the title of its pull request');
    assert.equal(after[0]?.body, body, "task A's pull request was rewritten for task B");
  } finally {
    await box.close();
  }
});

test('F4 a second task on the source branch of a live task whose commit follows its head is pushed as a fast-forward', async () => {
  const box = await publishBox();
  try {
    const a = await box.box.create({ source: 'feature/shared', objective: 'task A' });
    const b = await box.box.create({ source: 'feature/shared', objective: 'task B' });
    const wa = await box.work({ task: a });
    assert.equal((await publishSubmission(box.deps(), wa.claimed)).kind, 'published');

    // Task B starts from what the branch holds, as an agent continuing there does.
    const wb = await box.work({ task: b });
    const outcome = await publishSubmission(box.deps(), wb.claimed);
    assert.equal(outcome.kind, 'published', JSON.stringify(outcome));

    const tip = execFileSync('git', ['-C', `${box.box.remotes}/app.git`, 'rev-parse', 'refs/heads/feature/shared'], { encoding: 'utf8', env: box.box.git.env }).trim();
    assert.equal(tip, wb.commit, 'the branch did not move forward to task B\'s commit');
    assert.doesNotThrow(
      () =>
        execFileSync('git', ['-C', `${box.box.remotes}/app.git`, 'merge-base', '--is-ancestor', wa.commit, wb.commit], {
          stdio: 'ignore',
          env: box.box.git.env,
        }),
      'task A\'s commit is no ancestor of the new head',
    );
  } finally {
    await box.close();
  }
});

test('F5 a service told to stop while GitHub is refusing stops within seconds, not after the retry ladder', async () => {
  const r = await m2Rig({ gated: true, parallel: 1 });
  try {
    const { commit } = await r.work(r.fixture.taskKey);
    await waitFor(() => r.statuses(commit).some((s) => / verifying #/.test(s.description)), 20_000, 'verifying');
    r.proxy.rule({ match: (_method, path) => path.startsWith('/repos/acme/app/'), status: 403, body: { message: 'secondary rate limit' } });
    r.open();
    await r.settled(r.fixture.taskKey, ['VERIFIED']);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const started = Date.now();
    r.service.child.kill('SIGTERM');
    await waitFor(() => r.service.child.exitCode !== null || r.service.child.signalCode !== null, 10_000, 'the service to stop within 10 s of SIGTERM').catch(() => undefined);
    const exited = r.service.child.exitCode !== null || r.service.child.signalCode !== null;
    r.service.child.kill('SIGKILL');
    assert.ok(exited, `still running ${String(Date.now() - started)} ms after SIGTERM`);
  } finally {
    await r.close();
  }
});

test('F6 a cancel that lands while the submission step is in flight leaves no pull request and no status behind', async () => {
  const r = await m2Rig();
  try {
    const key = r.fixture.taskKey;
    const hold = r.proxy.hold((method, path) => method === 'GET' && /^\/repos\/acme\/app\/pulls\?/.test(path));
    const { commit } = await r.work(key);
    await hold.arrived;
    r.cancel(key);
    hold.release('forward');
    await new Promise((resolve) => setTimeout(resolve, 4000));
    const created = r.proxy.seen.filter((s) => s.method === 'POST' && /\/pulls$/.test(s.path)).length;
    const posted = r.proxy.seen.filter((s) => s.method === 'POST' && /\/statuses\//.test(s.path));
    assert.equal(created, 0, 'a pull request was opened for a cancelled task');
    assert.equal(posted.length, 0, `a status was posted for a cancelled task: ${posted.map((s) => s.body).join(' ')}`);
    assert.equal(r.statuses(commit).length, 0);
  } finally {
    await r.close();
  }
});

test('F7 a status whose answer was lost is not posted twice with the same text', async () => {
  const r = await m2Rig();
  try {
    const hold = r.proxy.hold((method, path) => method === 'POST' && /\/statuses\//.test(path));
    const { commit } = await r.work(r.fixture.taskKey);
    await hold.arrived;
    hold.release('forward-then-drop');
    await r.settled(r.fixture.taskKey);
    await waitFor(() => r.statuses(commit).some((s) => s.state === 'success'), 30_000, 'success');
    const words = r.statuses(commit).map((s) => s.description.replace(/ #\d+:\w+$/, ''));
    assert.deepEqual(words.filter((word, index) => words.indexOf(word) !== index), [], JSON.stringify(words));
  } finally {
    await r.close();
  }
});

test('F8 text GitHub sends back in an error is not written to the log with a token inside it', async () => {
  const r = await m2Rig();
  try {
    // A refusal whose message names the credential, as a proxy or an enterprise gateway may.
    r.proxy.rule({ match: (method, path) => method === 'GET' && /^\/repos\/acme\/app\/pulls\?/.test(path), status: 422, body: { message: `Validation Failed for ${r.token}` } });
    await r.work(r.fixture.taskKey);
    await waitFor(() => r.log().includes('pr.publish_skipped'), 20_000, 'the failure to be logged');
    assert.equal(r.log().includes(r.token), false, 'the token is in the service log');
  } finally {
    await r.close();
  }
});

test('F9 a status GitHub refused is logged with the reason it gave', async () => {
  const r = await m2Rig();
  try {
    r.proxy.rule({ match: (method, path) => method === 'POST' && /\/statuses\//.test(path), status: 422, body: { message: 'Validation Failed qa-reason' } });
    await r.work(r.fixture.taskKey);
    await r.settled(r.fixture.taskKey);
    await waitFor(() => r.proxy.seen.filter((s) => s.status === 422).length >= 2, 20_000, 'the refusals');
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.ok(r.log().includes('qa-reason'), `no log line carries the refusal; events: ${[...new Set(r.log().split('\n').filter((l) => l.includes('"pr.')).map((l) => (JSON.parse(l) as Record<string, string>)['event']))].join(', ')}`);
  } finally {
    await r.close();
  }
});
