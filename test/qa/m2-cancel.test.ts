import assert from 'node:assert/strict';
import { test } from 'node:test';
import { waitFor } from '../process/helpers.ts';
import { dataOf, m2Rig, type M2Rig } from './m2-rig.ts';

const writes = (r: M2Rig): string[] =>
  r.proxy.seen.filter((s) => s.method !== 'GET').map((s) => `${s.method} ${s.path} ${s.body}`);

const closes = (r: M2Rig, number: number): number =>
  r.proxy.seen.filter((s) => s.method === 'PATCH' && s.path.endsWith(`/pulls/${String(number)}`) && /"state":"closed"/.test(s.body)).length;

function taskRow(r: M2Rig, key: string): Record<string, unknown> {
  const row = r.rows('SELECT state, lease_id, lease_holder, lease_expires_at FROM tasks WHERE key = ?', key)[0];
  assert.ok(row !== undefined);
  return row;
}

test('M2 cancel in READY, IN_PROGRESS, SUBMITTED and VERIFYING (run going), then VERIFIED: PRs closed, nothing merged, lease ended, idempotent, nothing late', async () => {
  const r = await m2Rig({ gated: true, parallel: 1 });
  try {
    const t1 = r.fixture.taskKey; // VERIFYING with a run going, then cancelled
    const t2 = await r.task({ source: 'feature/two', objective: 'second' }); // SUBMITTED behind t1's run
    const t3 = await r.task({ source: 'feature/three', objective: 'third' }); // IN_PROGRESS
    const t4 = await r.task({ source: 'feature/four', objective: 'fourth' }); // READY
    const t5 = await r.task({ source: 'feature/five', objective: 'fifth' }); // goes all the way to VERIFIED

    // READY: cancelled before anything happened; no PR, no status, no request that writes.
    assert.equal(taskRow(r, t4)['state'], 'READY');
    r.cancel(t4);
    assert.equal(taskRow(r, t4)['state'], 'CANCELLED');

    // IN_PROGRESS: the lease ends with the cancel, and the agent is refused afterwards.
    const lease3 = String(dataOf(await r.mcp.call('nova_claim', { task: t3, agent: 'claude' }))['lease_id']);
    assert.notEqual(taskRow(r, t3)['lease_id'], null);
    r.cancel(t3);
    const cancelled3 = taskRow(r, t3);
    assert.equal(cancelled3['state'], 'CANCELLED');
    assert.equal(cancelled3['lease_id'], null);
    assert.equal(cancelled3['lease_holder'], null);
    assert.equal(cancelled3['lease_expires_at'], null);
    const lateSubmit = await r.mcp.call('nova_submit', { task: t3, lease_id: lease3, commit: r.fixture.main });
    assert.equal(lateSubmit.isError, true, 'a cancelled task takes no submission');

    // VERIFYING: t1's run waits on the gate; its PR is open and says verifying.
    const first = await r.work(t1);
    await waitFor(() => r.statuses(first.commit).some((s) => / verifying #/.test(s.description)), 20_000, 'verifying on t1');
    // SUBMITTED: t2's run is queued behind it (one worker).
    const second = await r.work(t2);
    assert.equal(String(dataOf(await r.mcp.call('nova_status', { task: t2 }))['state']), 'SUBMITTED');
    r.cancel(t2);
    assert.equal(taskRow(r, t2)['state'], 'CANCELLED');

    assert.equal(r.pulls('feature/one').length, 1);
    assert.equal(r.pulls('feature/one')[0]?.state, 'open');
    r.cancel(t1);
    assert.equal(taskRow(r, t1)['lease_id'], null);
    await waitFor(() => r.pulls('feature/one')[0]?.state === 'closed', 20_000, 't1 pull request closed');
    assert.equal(r.pulls('feature/one')[0]?.merged, false);

    // Let the cancelled run finish. Nothing may be written about it afterwards.
    await waitFor(() => r.pulls().every((pull) => pull.state === 'closed'), 20_000, 'every pull request of a cancelled task closed');
    await new Promise((resolve) => setTimeout(resolve, 800));
    const before = writes(r);
    r.open();
    await waitFor(() => r.rows("SELECT * FROM runs WHERE state IN ('queued', 'running')").length === 0, 30_000, 'the queue to drain');
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.deepEqual(writes(r), before, 'no status, body or PR write after the cancel');
    // The poll cycle may already have disclosed the queued task before the cancel landed (it
    // publishes a SUBMITTED task whose pull request has no number); what is required is that
    // none of it is left open, and that nothing was written after the cancel.
    assert.ok(r.pulls('feature/two').every((pull) => pull.state === 'closed' && !pull.merged), 'no open pull request for the cancelled SUBMITTED task');
    void second;
    assert.equal(r.pulls('feature/four').length + r.pulls('feature/three').length, 0);
    assert.equal(r.tip('feature/four'), null);

    // The queue is not wedged by the cancels: a fresh task goes through, then is cancelled in VERIFIED.
    const fifth = await r.work(t5);
    assert.equal((await r.settled(t5))['state'], 'VERIFIED');
    await waitFor(() => r.statuses(fifth.commit).some((s) => s.state === 'success'), 20_000, 'success on t5');
    const pull5 = r.pulls('feature/five')[0];
    assert.ok(pull5 !== undefined);
    r.cancel(t5);
    await waitFor(() => r.pulls('feature/five')[0]?.state === 'closed', 20_000, 't5 pull request closed');
    assert.equal(r.pulls('feature/five')[0]?.merged, false);

    // Idempotent over cycles and over a restart: one close per pull request, no merge, ever.
    await r.restart('SIGKILL');
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.equal(closes(r, 1), 1, 'pull request 1 closed once');
    assert.equal(closes(r, pull5.number), 1, `pull request ${String(pull5.number)} closed once`);
    assert.equal(r.proxy.seen.filter((s) => /\/merge/.test(s.path) || s.method === 'PUT').length, 0, 'no merge call at all');
    assert.ok(r.pulls().every((p) => p.merged === false));
    assert.equal(r.rows("SELECT * FROM managed_prs WHERE state != 'closed' AND number IS NOT NULL").length, 0);
  } finally {
    await r.close();
  }
});

test('M2 cancel in CHANGES_REQUESTED closes the pull request and merges nothing', async () => {
  const r = await m2Rig();
  try {
    const key = r.fixture.taskKey;
    const { commit } = await r.work(key, { files: { 'src/other.txt': 'x\n' } });
    assert.equal((await r.settled(key))['state'], 'CHANGES_REQUESTED');
    await waitFor(() => r.statuses(commit).some((s) => s.state === 'failure'), 20_000, 'failure status');
    assert.equal(r.pulls()[0]?.state, 'open');
    r.cancel(key);
    await waitFor(() => r.pulls()[0]?.state === 'closed', 20_000, 'pull request closed');
    assert.equal(r.pulls()[0]?.merged, false);
    assert.equal(taskRow(r, key)['lease_id'], null);
    const count = writes(r).length;
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.equal(writes(r).length, count);
    assert.equal(r.proxy.seen.filter((s) => /\/merge/.test(s.path)).length, 0);
  } finally {
    await r.close();
  }
});
