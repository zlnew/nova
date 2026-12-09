/**
 * The kill points: a real service, stopped at each row of the recovery table, started again.
 *
 * Every test here arms one point, starts `bin/nova.js` as a child process with it, waits for the
 * signal it died of, starts the service again without one, and asserts the state that restart
 * leaves. A point that was only simulated by calling the recovery function would prove nothing,
 * so nothing here imports the recovery code: the service is the real program and the outside
 * world is the fake GitHub.
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { callService } from '../../src/cli/client.ts';
import { good, rig, type Rig } from './rig.ts';

/** The runs of one head, oldest first. */
function runsOf(box: Rig, commit: string): Array<Record<string, unknown>> {
  return box.rows('SELECT id, state, outcome, published, merge_result FROM runs WHERE head = ? ORDER BY rowid', commit);
}

/** The evidence rows of one run. */
function evidenceOf(box: Rig, runId: string): Array<Record<string, unknown>> {
  return box.rows('SELECT id, gate, check_name, result, tests_blob FROM evidence WHERE run_id = ? ORDER BY rowid', runId);
}

/** Every file under a directory, as paths. */
function filesUnder(directory: string): string[] {
  if (!existsSync(directory)) return [];
  const found: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) found.push(...filesUnder(path));
    else if (entry.isFile()) found.push(path);
  }
  return found;
}

/** The branch a bare remote holds, or null when it holds none. */
function remoteTip(box: Rig, branch: string): string | null {
  try {
    return box.hub('rev-parse', '--verify', '--quiet', `refs/heads/${branch}`);
  } catch {
    return null;
  }
}

/** The database as the service must leave it: `integrity_check` says nothing is damaged. */
function assertIntact(box: Rig): void {
  assert.deepEqual(box.integrity(), ['ok']);
}

test(
  'FR-701.3 NFR-10.1 K01 a run killed after its row is running is interrupted and the change verified again',
  { timeout: 420_000 },
  async () => {
    const box = await rig();
    try {
      const prepared = await box.prepare(good());
      await box.arm('K01');
      await box.submit(prepared);
      assert.equal((await box.killed()).signal, 'SIGKILL');

      // What the stopped service left: a running row, no verdict, nothing recorded of it.
      const killed = runsOf(box, prepared.commit);
      assert.equal(killed.length, 1);
      assert.equal(killed[0]?.['state'], 'running');
      assert.equal(killed[0]?.['outcome'], null);
      assert.deepEqual(evidenceOf(box, String(killed[0]?.['id'])), []);

      await box.start();
      await box.waitState(prepared.key, 'COMPLETED', 180_000);

      const after = runsOf(box, prepared.commit);
      assert.deepEqual(
        after.map((run) => [run['state'], run['outcome']]),
        [
          ['interrupted', null],
          ['done', 'verified'],
        ],
        'the run a crash cut short judged nothing, and the run that followed verified the head',
      );
      // One evidence set per completed run, and none for the run that was cut short.
      assert.deepEqual(evidenceOf(box, String(after[0]?.['id'])), []);
      assert.ok(evidenceOf(box, String(after[1]?.['id'])).length > 0);
      // No verification is lost: the change reached its target once.
      assert.equal(box.pulls().filter((pull) => pull.merged).length, 1);
      assertIntact(box);
    } finally {
      await box.close();
    }
  },
);

test(
  'FR-701.3 NFR-10.1 K02 a checkout a killed run left is removed at the next start, and the work is judged again',
  { timeout: 420_000 },
  async () => {
    const box = await rig();
    try {
      const prepared = await box.prepare(good());
      await box.arm('K02');
      await box.submit(prepared);
      assert.equal((await box.killed()).signal, 'SIGKILL');

      // The folder the run owned is still there, with the checkout a check would have run in.
      const runsDir = join(box.home, 'runs');
      const left = readdirSync(runsDir);
      assert.equal(left.length, 1, 'the killed run left its folder');
      const folder = join(runsDir, String(left[0]));
      assert.equal(statSync(join(folder, 'wt')).isDirectory(), true, 'the checkout outlived the service');
      const clone = box.bareClone();
      assert.ok(box.git('-C', clone, 'worktree', 'list', '--porcelain').includes(join(folder, 'wt')), 'the clone still holds it');

      await box.start();

      // The next start removes it before anything is bound, and the clone forgets the worktree.
      await box.waitFor(() => readdirSync(runsDir).length === 0, 60_000, 'the folders of the killed run to be removed');
      assert.equal(box.git('-C', clone, 'worktree', 'list', '--porcelain').includes(join(folder, 'wt')), false);

      // Nothing was lost with the folder: the head is verified again and lands.
      await box.waitState(prepared.key, 'COMPLETED', 180_000);
      assert.deepEqual(
        runsOf(box, prepared.commit).map((run) => run['state']),
        ['interrupted', 'done'],
      );
      assertIntact(box);
    } finally {
      await box.close();
    }
  },
);

test(
  'FR-701.3 NFR-10.1 K03 a merge cut short before and after the call is made once, and its result sha recorded',
  { timeout: 420_000 },
  async () => {
    const box = await rig();
    try {
      // Before the call: the intent is committed and GitHub was never asked.
      const before = await box.prepare(good('sums'));
      await box.arm('K03');
      await box.submit(before);
      assert.equal((await box.killed()).signal, 'SIGKILL');

      const calling = box.rows("SELECT state, attempt, result_sha FROM merge_queue WHERE attempt = 'calling'");
      assert.equal(calling.length, 1, 'the merge intent was committed before the call');
      assert.equal(box.pulls().filter((pull) => pull.merged).length, 0, 'GitHub holds no merge');

      await box.start();
      await box.waitState(before.key, 'COMPLETED', 180_000);
      const mergedOnce = box.pulls().filter((pull) => pull.merged);
      assert.equal(mergedOnce.length, 1, 'the pull request was merged, and not twice');
      const recorded = box.rows("SELECT state, attempt, result_sha FROM merge_queue WHERE result_sha IS NOT NULL");
      assert.deepEqual(
        recorded.map((entry) => [entry['state'], entry['attempt'], entry['result_sha']]),
        [['done', 'done', mergedOnce[0]?.merge_commit_sha]],
        'the entry records the merge commit GitHub made',
      );

      // After the call: GitHub merged it and the answer was never recorded.
      const after = await box.prepare(good('more'));
      await box.arm('K03b');
      await box.submit(after);
      assert.equal((await box.killed()).signal, 'SIGKILL');
      const mergedBeforeRestart = box.pulls().filter((pull) => pull.merged);
      assert.equal(mergedBeforeRestart.length, 2, 'the second call landed before the stop');
      assert.equal(
        box.row("SELECT attempt FROM merge_queue WHERE attempt = 'calling' AND result_sha IS NULL")?.['attempt'],
        'calling',
      );

      await box.start();
      await box.waitState(after.key, 'COMPLETED', 180_000);
      // The landing is recognised early in a cycle and the cut-short call is settled later in it,
      // so the task can read completed first. Both checks below are about the settled call.
      await box.waitFor(
        () => box.rows("SELECT 1 FROM merge_queue WHERE attempt = 'calling'").length === 0,
        180_000,
        'the cut-short merge call is settled',
      );
      const merged = box.pulls().filter((pull) => pull.merged);
      assert.equal(merged.length, 2, 'no pull request was merged a second time');
      const second = box.row(
        "SELECT result_sha FROM merge_queue q JOIN managed_prs p ON p.id = q.pr_id WHERE p.source = ?",
        after.branch,
      );
      assert.equal(second?.['result_sha'], merged[1]?.merge_commit_sha, 'the result the call made is recorded');
      assertIntact(box);
    } finally {
      await box.close();
    }
  },
);

test(
  'FR-701.3 NFR-10.1 K04 a push intent cut short puts the branch at the sha once, and the run publishes it',
  { timeout: 420_000 },
  async () => {
    const box = await rig();
    try {
      const prepared = await box.prepare(good());
      await box.arm('K04');
      await box.submit(prepared);
      assert.equal((await box.killed()).signal, 'SIGKILL');

      // The intent was committed and git was never asked to send anything.
      const intents = box.rows("SELECT branch, sha, state FROM pushes WHERE branch = ?", prepared.branch);
      assert.deepEqual(
        intents.map((entry) => [entry['sha'], entry['state']]),
        [[prepared.commit, 'intent']],
      );
      assert.equal(remoteTip(box, prepared.branch), null, 'the branch GitHub holds was never moved');

      await box.start();
      await box.waitState(prepared.key, 'COMPLETED', 180_000);

      assert.equal(remoteTip(box, prepared.branch), prepared.commit, 'the branch holds the submitted commit');
      const history = box.hub('rev-list', prepared.branch).split('\n').filter((line) => line === prepared.commit);
      assert.equal(history.length, 1, 'the branch holds the commit once');
      const done = runsOf(box, prepared.commit).filter((run) => run['state'] === 'done');
      assert.equal(done.length, 1);
      assert.equal(done[0]?.['published'], prepared.commit, 'the run names what it published');
      assert.equal(box.pulls().length, 1, 'one pull request, and not a second for the same branch');
      assertIntact(box);
    } finally {
      await box.close();
    }
  },
);

test(
  'FR-701.3 NFR-10.1 K04b a merge-result push cut short leaves the branch at that result once, and the run publishes it',
  { timeout: 420_000 },
  async () => {
    // The owner merges, so a passing run leaves its pull request open: the target can move under
    // it, which is what makes the next run's merge result a commit of its own.
    const box = await rig({ config: { merger: 'owner' } });
    try {
      const prepared = await box.prepare(good());
      await box.submit(prepared);
      await box.waitState(prepared.key, 'VERIFIED', 180_000);

      // The target moves while nothing is verifying. The run that follows merges it in, and the
      // commit it comes to is what that run publishes to the task branch.
      await box.stop('SIGTERM');
      box.push('main', { 'NOTES.md': 'the target moved\n' });

      await box.arm('K04b');
      assert.equal((await box.killed()).signal, 'SIGKILL');

      const merging = box.row(
        'SELECT id, state, outcome, merge_result, published FROM runs WHERE head = ? ORDER BY rowid DESC LIMIT 1',
        prepared.commit,
      );
      assert.equal(merging?.['state'], 'done', 'the verdict was written before the push');
      assert.equal(merging?.['published'], null, 'and the run never recorded what it published');
      const result = String(merging?.['merge_result']);
      assert.notEqual(result, prepared.commit, 'the merge result is a commit of its own');
      assert.deepEqual(
        box.rows("SELECT sha, state FROM pushes WHERE branch = ? AND state = 'intent'", prepared.branch).map((entry) => [
          entry['sha'],
          entry['state'],
        ]),
        [[result, 'intent']],
        'the push intent was committed before git was asked',
      );
      assert.equal(remoteTip(box, prepared.branch), prepared.commit, 'nothing was sent');

      await box.start();

      // The next cycle settles the run on what the branch holds: the push happens, once.
      await box.waitFor(
        () => box.row('SELECT published FROM runs WHERE id = ?', String(merging?.['id'] ?? ''))?.['published'] === result,
        120_000,
        'the run to record what it published',
      );
      assert.equal(remoteTip(box, prepared.branch), result, 'the branch holds the merge result');
      assert.equal(
        box.rows("SELECT id FROM pushes WHERE branch = ? AND sha = ? AND state = 'done'", prepared.branch, result).length,
        1,
        'one push of the merge result, and not a second',
      );
      assertIntact(box);
    } finally {
      await box.close();
    }
  },
);

test(
  'FR-701.3 NFR-10.1 K05 a status intent cut short is posted once the service is back, and only once per state',
  { timeout: 420_000 },
  async () => {
    const box = await rig();
    try {
      const prepared = await box.prepare(good());
      await box.arm('K05');
      await box.submit(prepared);
      assert.equal((await box.killed()).signal, 'SIGKILL');

      const intents = box.rows('SELECT state, outcome FROM statuses WHERE sha = ? ORDER BY rowid', prepared.commit);
      assert.deepEqual(
        intents.map((entry) => [entry['state'], entry['outcome']]),
        [['pending', 'intent']],
        'the status was recorded before GitHub was called',
      );
      assert.deepEqual(box.statuses(prepared.commit), [], 'nothing reached GitHub');

      await box.start();
      await box.waitState(prepared.key, 'COMPLETED', 180_000);

      // Each line the pull request carries is one row: the anchor changes with the chain, the text
      // before it does not, and a line posted again is the same row taken over rather than a new
      // one. The head is not told the same thing twice.
      const stored = box.rows('SELECT state, outcome, description FROM statuses WHERE sha = ? ORDER BY rowid', prepared.commit);
      assert.ok(stored.length >= 1);
      const lines = new Map<string, number>();
      for (const entry of stored) {
        const text = String(entry['description']).replace(/\s*#\d+:[0-9a-f]{12}$/, '');
        const key = `${String(entry['state'])} ${text}`;
        lines.set(key, (lines.get(key) ?? 0) + 1);
      }
      for (const [key, count] of lines) assert.equal(count, 1, `one row for the ${key} status`);
      assert.equal(stored[0]?.['outcome'], 'posted', 'the intent the crash left was taken over and posted');
      assert.ok(
        box.statuses(prepared.commit).some((line) => line.startsWith('pending')),
        'the queued status reached GitHub',
      );
      assertIntact(box);
    } finally {
      await box.close();
    }
  },
);

test(
  'FR-701.3 NFR-10.1 K06 a pull request opened before the stop is adopted, and no second one is opened',
  { timeout: 420_000 },
  async () => {
    const box = await rig();
    try {
      const prepared = await box.prepare(good());
      await box.arm('K06');
      await box.submit(prepared);
      assert.equal((await box.killed()).signal, 'SIGKILL');

      const open = box.pulls().filter((pull) => pull.state === 'open');
      assert.equal(open.length, 1, 'GitHub holds the pull request the stopped service opened');
      const unnamed = box.rows('SELECT number FROM managed_prs WHERE source = ?', prepared.branch);
      assert.deepEqual(
        unnamed.map((entry) => entry['number']),
        [null],
        'the row does not name it yet',
      );

      await box.start();
      await box.waitState(prepared.key, 'COMPLETED', 180_000);

      const forBranch = box.pulls().filter((pull) => pull.head_ref === prepared.branch);
      assert.equal(forBranch.length, 1, 'still exactly one pull request for the branch');
      assert.equal(forBranch[0]?.merged, true, 'and it is the one that landed');
      assert.equal(
        box.row('SELECT number FROM managed_prs WHERE source = ?', prepared.branch)?.['number'],
        open[0]?.number,
        'the row adopted the number GitHub gave',
      );
      assertIntact(box);
    } finally {
      await box.close();
    }
  },
);

test(
  'FR-701.3 NFR-10.1 K07 a lease left live is put back where it was taken from once it runs out',
  { timeout: 420_000 },
  async () => {
    const box = await rig();
    try {
      const made = await box.create('leased');
      const before = await box.state(made.key);
      assert.equal(before, 'READY');

      await box.arm('K07');
      const claimed = box.claim(made.key);
      assert.equal((await box.killed()).signal, 'SIGKILL');
      await claimed.catch(() => undefined);

      const held = box.row('SELECT state, prior_state, lease_id, lease_expires_at FROM tasks WHERE key = ?', made.key);
      assert.equal(held?.['state'], 'IN_PROGRESS');
      assert.equal(held?.['prior_state'], 'READY');
      assert.notEqual(held?.['lease_id'], null);

      // The lease runs out while the service is down: what the sweep needs is the clock, not the
      // service, so the row says what a machine that was away for a day would show.
      const store = box.db();
      try {
        store.prepare('UPDATE tasks SET lease_expires_at = ? WHERE key = ?').run('2000-01-01T00:00:00.000Z', made.key);
      } finally {
        store.close();
      }

      await box.start();
      await box.waitFor(async () => (await box.state(made.key)) === 'READY', 60_000, 'the task to be put back');
      const after = box.row('SELECT state, prior_state, lease_id, lease_holder, lease_expires_at FROM tasks WHERE key = ?', made.key);
      assert.deepEqual(
        [after?.['state'], after?.['prior_state'], after?.['lease_id'], after?.['lease_holder'], after?.['lease_expires_at']],
        ['READY', null, null, null, null],
      );
      assertIntact(box);
    } finally {
      await box.close();
    }
  },
);

test(
  'FR-701.3 NFR-10.1 K08 a submission recorded without its run is queued once at the next start',
  { timeout: 420_000 },
  async () => {
    const box = await rig();
    try {
      const prepared = await box.prepare(good());
      await box.arm('K08');
      await box.submit(prepared);
      assert.equal((await box.killed()).signal, 'SIGKILL');

      const submissions = box.rows('SELECT commit_sha FROM submissions WHERE task_id = (SELECT id FROM tasks WHERE key = ?)', prepared.key);
      assert.deepEqual(
        submissions.map((entry) => entry['commit_sha']),
        [prepared.commit],
        'the submission was recorded',
      );
      assert.deepEqual(runsOf(box, prepared.commit), [], 'and no run was queued for it');

      await box.start();
      await box.waitState(prepared.key, 'COMPLETED', 180_000);

      const runs = runsOf(box, prepared.commit);
      assert.deepEqual(
        runs.map((run) => [run['state'], run['outcome']]),
        [['done', 'verified']],
        'exactly one run was queued, and it verified the submission',
      );
      assert.equal(
        box.rows('SELECT id FROM submissions WHERE task_id = (SELECT id FROM tasks WHERE key = ?)', prepared.key).length,
        1,
      );
      assertIntact(box);
    } finally {
      await box.close();
    }
  },
);

test(
  'FR-701.3 NFR-10.1 K09 a run stopped after its evidence is settled from what the evidence says',
  { timeout: 420_000 },
  async () => {
    const box = await rig();
    try {
      const prepared = await box.prepare(good());
      await box.arm('K09');
      await box.submit(prepared);
      assert.equal((await box.killed()).signal, 'SIGKILL');

      const running = runsOf(box, prepared.commit);
      assert.deepEqual(
        running.map((run) => [run['state'], run['outcome']]),
        [['running', null]],
      );

      await box.start();
      await box.waitState(prepared.key, 'COMPLETED', 180_000);

      // The outcome the run that settled the head recorded is the one its own evidence supports:
      // every gate it stored came to PASS, so the change is verified.
      const done = runsOf(box, prepared.commit).filter((run) => run['state'] === 'done');
      assert.equal(done.length, 1);
      const evidence = evidenceOf(box, String(done[0]?.['id']));
      assert.ok(evidence.length > 0);
      const failed = evidence.filter((entry) => entry['result'] !== 'PASS');
      assert.deepEqual(
        failed.map((entry) => [entry['gate'], entry['result']]),
        [],
        'nothing the run recorded failed, so verified is what the evidence says',
      );
      assert.equal(done[0]?.['outcome'], 'verified');
      assert.deepEqual(evidenceOf(box, String(running[0]?.['id'])), [], 'the cut-short run has no evidence');
      assertIntact(box);
    } finally {
      await box.close();
    }
  },
);

test(
  'FR-701.3 NFR-10.1 K10 a landing read before the task completes is recognised once, and completes it once',
  { timeout: 420_000 },
  async () => {
    const box = await rig({ config: { merger: 'owner' } });
    try {
      const prepared = await box.prepare(good());
      await box.submit(prepared);
      await box.waitState(prepared.key, 'VERIFIED', 180_000);

      // The owner merges on GitHub while the service is down, so the read that recognises the
      // landing is the first thing the next start does.
      await box.stop('SIGTERM');
      const pull = box.pulls().find((entry) => entry.head_ref === prepared.branch);
      assert.notEqual(pull, undefined);
      const mergeCommit = await box.ownerMerge(Number(pull?.number), 'squash');

      await box.arm('K10');
      assert.equal((await box.killed()).signal, 'SIGKILL');
      assert.deepEqual(
        box.rows('SELECT pr_id FROM landings'),
        [],
        'nothing was written of the landing before the stop',
      );
      assert.equal(box.row('SELECT state FROM tasks WHERE key = ?', prepared.key)?.['state'], 'VERIFIED', 'the task did not complete');

      await box.start();
      await box.waitState(prepared.key, 'COMPLETED', 180_000);

      const landings = box.rows('SELECT pr_id, merge_commit_sha, verdict FROM landings');
      assert.deepEqual(
        landings.map((entry) => [entry['merge_commit_sha'], entry['verdict']]),
        [[mergeCommit, 'verified']],
        'one landing, recognised once',
      );
      assert.equal(
        box.row("SELECT COUNT(*) AS count FROM events WHERE type = 'landing.recognised'")?.['count'],
        1,
        'the landing was recorded once',
      );
      // The report step runs in the cycle that recognises the landing, and it writes one report
      // for the completed task: a restart or a later cycle finds the task's report already there.
      await box.waitFor(
        () => Number(box.row('SELECT COUNT(*) AS count FROM reports')?.['count'] ?? 0) > 0,
        180_000,
        'the report of the completed task',
      );
      assert.equal(
        box.row(
          `SELECT COUNT(*) AS count FROM events
            WHERE type = 'task.transition' AND subject = ? AND data_json LIKE '%"to":"COMPLETED"%'`,
          prepared.key,
        )?.['count'],
        1,
        'the task completed once',
      );
      assert.equal(
        box.row('SELECT COUNT(*) AS count FROM reports WHERE task_id = (SELECT id FROM tasks WHERE key = ?)', prepared.key)?.[
          'count'
        ],
        1,
        'one report for the completed task',
      );
      assertIntact(box);
    } finally {
      await box.close();
    }
  },
);

test(
  'FR-701.3 NFR-10.1 K11 a blob renamed before its row commits is left for the owner, and the run is redone',
  { timeout: 420_000 },
  async () => {
    const box = await rig();
    try {
      const prepared = await box.prepare(good());
      await box.arm('K11');
      await box.submit(prepared);
      assert.equal((await box.killed()).signal, 'SIGKILL');

      const blobs = filesUnder(join(box.home, 'blobs', 'sha256'));
      assert.ok(blobs.length > 0, 'the bytes were filed under their name');
      const orphan = blobs[0] as string;
      assert.deepEqual(
        box.rows('SELECT id FROM evidence WHERE tests_blob = ?', orphan.slice(orphan.lastIndexOf('/') + 1)),
        [],
        'no row names the file yet',
      );
      assert.equal(runsOf(box, prepared.commit)[0]?.['state'], 'running');

      await box.start();
      await box.waitState(prepared.key, 'COMPLETED', 180_000);

      // The orphan is left where it is — nothing deletes what it cannot explain — and the work is
      // done again: the run that settled the head filed its evidence.
      assert.equal(existsSync(orphan), true, 'the orphan was left alone');
      const done = runsOf(box, prepared.commit).filter((run) => run['state'] === 'done');
      assert.equal(done.length, 1);
      assert.ok(
        evidenceOf(box, String(done[0]?.['id'])).some((entry) => entry['tests_blob'] !== null),
        'the run that settled the head names the blob it filed',
      );
      // `nova audit` is not built, so the listing of that orphan cannot be asserted here.
      assert.deepEqual(box.integrity(), ['ok']);
    } finally {
      await box.close();
    }
  },
);

test(
  'FR-701.3 NFR-10.1 K12 a challenge left open expires at the next start, and a decision with it is refused',
  { timeout: 420_000 },
  async () => {
    const box = await rig();
    try {
      const before = Number(box.row('SELECT COUNT(*) AS count FROM decisions')?.['count']);

      await box.arm('K12');
      const approving = await box.owner(['config', 'approve']);
      assert.notEqual(approving.code, 0, 'the service stopped while the decision was being prepared');
      assert.equal((await box.killed()).signal, 'SIGKILL');

      const open = box.row('SELECT id, digest, expires_at, used_at FROM challenges WHERE used_at IS NULL');
      assert.notEqual(open, undefined, 'the challenge the stopped service issued is there');
      assert.equal(open?.['used_at'], null);

      await box.start();

      const expired = box.row('SELECT expires_at, used_at FROM challenges WHERE id = ?', String(open?.['id']));
      assert.equal(expired?.['used_at'], null, 'the challenge was expired, not consumed');
      assert.ok(Date.parse(String(expired?.['expires_at'])) <= Date.now(), 'it can no longer be used');

      // The digest the owner was shown is still the one stored; committing it is refused anyway.
      await assert.rejects(
        () =>
          callService(
            'decision.commit',
            { challenge_id: String(open?.['id']), route: 'terminal', typed: String(open?.['digest']) },
            { env: box.env },
          ),
        /expired/,
      );
      assert.equal(Number(box.row('SELECT COUNT(*) AS count FROM decisions')?.['count']), before, 'no decision was written');
      assertIntact(box);
    } finally {
      await box.close();
    }
  },
);
