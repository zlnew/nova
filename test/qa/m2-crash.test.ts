import assert from 'node:assert/strict';
import { test } from 'node:test';
import { waitFor } from '../process/helpers.ts';
import { m2Rig } from './m2-rig.ts';

const listPulls = (method: string, path: string): boolean => method === 'GET' && /^\/repos\/acme\/app\/pulls\?/.test(path);
const postStatus = (method: string, path: string): boolean => method === 'POST' && /^\/repos\/acme\/app\/statuses\//.test(path);
const createPull = (method: string, path: string): boolean => method === 'POST' && /^\/repos\/acme\/app\/pulls$/.test(path);

test('M2 SIGKILL between the push and the PR open: after the restart one PR, the right final status, the verdict kept', async () => {
  const r = await m2Rig();
  try {
    const key = r.fixture.taskKey;
    const hold = r.proxy.hold(listPulls);
    const { commit } = await r.work(key);
    await hold.arrived;
    // The push has landed, the pull request does not exist yet.
    assert.equal(r.tip('feature/one'), commit);
    assert.equal(r.pulls().length, 0);
    await r.service.stop('SIGKILL');
    hold.release('drop');

    await r.restart('SIGKILL');
    assert.equal((await r.settled(key))['state'], 'VERIFIED');
    await waitFor(() => r.statuses(commit).some((s) => s.state === 'success'), 20_000, 'the success status after the restart');

    assert.equal(r.pulls('feature/one').length, 1, 'exactly one pull request');
    const ours = r.statuses(commit);
    assert.equal(ours.at(-1)?.state, 'success');
    assert.match(ours.at(-1)?.description ?? '', / verified #\d+:[0-9a-f]{12}$/);
    // No two neighbours say the same thing, and the row log agrees with GitHub.
    for (let index = 1; index < ours.length; index += 1) {
      assert.notEqual(ours[index]?.description.replace(/ #\d+:\w+$/, ''), ours[index - 1]?.description.replace(/ #\d+:\w+$/, ''), JSON.stringify(ours.map((s) => s.description)));
    }
    await r.posted();
    assert.equal(Number(r.rows('SELECT COUNT(DISTINCT run_id) AS n FROM evidence')[0]?.['n']), 1, 'one evidence set, from the run that judged');
    assert.equal(r.rows("SELECT * FROM runs WHERE state = 'done' AND outcome = 'verified'").length, 1);
    // One evidence set per settled run; the first run left none.
    assert.equal(r.rows("SELECT * FROM runs WHERE state IN ('queued', 'running')").length, 0);
    assert.equal(r.tip('feature/one'), commit);
    assert.equal(r.proxy.seen.filter((s) => createPull(s.method, s.path) && s.status === 201).length, 1, 'one successful create');
  } finally {
    await r.close();
  }
});

test('M2 SIGKILL between the PR open and the status post: one PR, one queued status at most, the right final status', async () => {
  const r = await m2Rig();
  try {
    const key = r.fixture.taskKey;
    const hold = r.proxy.hold(postStatus);
    const { commit } = await r.work(key);
    await hold.arrived;
    // The pull request is open; the status was not sent on.
    assert.equal(r.pulls('feature/one').length, 1);
    assert.equal(r.statuses(commit).length, 0);
    await r.service.stop('SIGKILL');
    hold.release('drop');

    await r.restart('SIGKILL');
    assert.equal((await r.settled(key))['state'], 'VERIFIED');
    await waitFor(() => r.statuses(commit).some((s) => s.state === 'success'), 20_000, 'the success status after the restart');

    assert.equal(r.pulls('feature/one').length, 1, 'still exactly one pull request');
    const ours = r.statuses(commit);
    assert.equal(ours.at(-1)?.state, 'success');
    const starts = ours.map((s) => s.description.replace(/^L[01] /, '').replace(/ #\d+:\w+$/, ''));
    assert.equal(starts.filter((word) => word === 'queued').length <= 1, true, JSON.stringify(starts));
    await r.posted();
    assert.equal(Number(r.rows('SELECT COUNT(DISTINCT run_id) AS n FROM evidence')[0]?.['n']), 1, 'one evidence set, from the run that judged');
    assert.equal(r.rows("SELECT * FROM runs WHERE state = 'done' AND outcome = 'verified'").length, 1);
    assert.equal(r.proxy.seen.filter((s) => createPull(s.method, s.path) && s.status === 201).length, 1);
  } finally {
    await r.close();
  }
});

test('M2 SIGKILL while the run is going, with queued and verifying already posted: restart gives one PR and a success, never a stale final', async () => {
  const r = await m2Rig({ gated: true });
  try {
    const key = r.fixture.taskKey;
    const { commit } = await r.work(key);
    await waitFor(() => r.statuses(commit).some((s) => / verifying #/.test(s.description)), 20_000, 'the verifying status');
    await r.service.stop('SIGKILL');
    r.open();
    await r.restart('SIGKILL');
    assert.equal((await r.settled(key))['state'], 'VERIFIED');
    await waitFor(() => r.statuses(commit).some((s) => s.state === 'success'), 20_000, 'the success status');
    assert.equal(r.pulls('feature/one').length, 1);
    const ours = r.statuses(commit);
    assert.equal(ours.at(-1)?.state, 'success');
    // A restart that leaves a verifying status behind a success would be a stale final.
    const last = ours.map((s) => s.state);
    assert.equal(last.lastIndexOf('success'), last.length - 1, JSON.stringify(ours.map((s) => s.description)));
    await r.posted();
  } finally {
    await r.close();
  }
});
