import assert from 'node:assert/strict';
import { test } from 'node:test';
import { waitFor } from '../process/helpers.ts';
import { writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { m2Rig, sh, whereIs } from './m2-rig.ts';

const NOVA_START = '<!-- nova -->';
const NOVA_END = '<!-- /nova -->';

function marked(body: string): string {
  const start = body.indexOf(NOVA_START);
  const end = body.indexOf(NOVA_END);
  assert.ok(start !== -1 && end > start, `a marked section in ${JSON.stringify(body)}`);
  return body.slice(start + NOVA_START.length, end);
}

const ANCHORED = /^(L0|L1) .* #\d+:[0-9a-f]{12}$/;

test('M2 the whole loop over the real service: claim, submit, verify, push, one PR, pending then success, secrets nowhere', async () => {
  const r = await m2Rig();
  try {
    const key = r.fixture.taskKey;
    const { commit } = await r.work(key, { files: { 'src/ok.txt': 'the work\n', 'src/more.txt': 'more\n' } });
    assert.equal((await r.settled(key))['state'], 'VERIFIED');
    await waitFor(() => r.statuses(commit).some((s) => s.state === 'success'), 20_000, 'the success status');

    // The branch holds exactly the submitted commit.
    assert.equal(r.tip('feature/one'), commit);
    assert.equal(sh(r.fixture.env, '-C', r.bare, 'rev-list', '--count', `${r.fixture.main}..${commit}`) !== '', true);

    // One pull request, from the task's branch to its target.
    const pulls = r.pulls();
    assert.equal(pulls.length, 1);
    const pull = pulls[0];
    assert.ok(pull !== undefined);
    assert.equal(pull.head_ref, 'feature/one');
    assert.equal(pull.base_ref, 'main');
    assert.equal(pull.state, 'open');
    assert.equal(pull.merged, false);
    assert.equal(pull.head_sha, commit);
    assert.ok(pull.title.startsWith(`${key}: `));

    // The body: task key, requirement with its title, gates between exactly one pair of markers.
    assert.ok(pull.body.includes(key));
    assert.match(pull.body, /FR-101 Read requirements from files/);
    assert.equal(pull.body.split(NOVA_START).length, 2, 'one start marker');
    assert.equal(pull.body.split(NOVA_END).length, 2, 'one end marker');
    const section = marked(pull.body);
    assert.match(section, /run \S+: verified/);
    assert.match(section, /checks \(unit\): PASS/);
    assert.match(section, new RegExp(`head ${commit}`));

    // The statuses on the head: pending (queued), pending (verifying), success, in that order.
    const ours = r.statuses(commit);
    assert.deepEqual(
      ours.map((s) => s.state),
      ['pending', 'pending', 'success'],
      JSON.stringify(ours.map((s) => [s.state, s.description])),
    );
    for (const status of ours) {
      assert.ok(status.description.length <= 140);
      assert.match(status.description, ANCHORED);
    }
    assert.match(ours[0]?.description ?? '', / queued #/);
    assert.match(ours[1]?.description ?? '', / verifying #/);
    assert.match(ours[2]?.description ?? '', / verified #/);

    // Nothing was merged and nothing was asked of the merge route.
    assert.equal(r.proxy.seen.filter((s) => /\/merge/.test(s.path)).length, 0);
    await r.posted();
    // Local rows agree with GitHub: one posted row per status, no failed row.
    const rows = r.rows("SELECT state, outcome FROM statuses WHERE sha = ? ORDER BY rowid", commit);
    assert.deepEqual(rows.map((row) => row['outcome']), ['posted', 'posted', 'posted']);
    // NFR-09.2 over the real process: no two content-creating requests closer than a second.
    const creating = r.proxy.seen.filter((s) => s.method !== 'GET').map((s) => s.at);
    assert.ok(creating.length >= 5, `${String(creating.length)} writes seen`);
    for (let index = 1; index < creating.length; index += 1) {
      assert.ok((creating[index] as number) - (creating[index - 1] as number) >= 950, `writes ${String(index - 1)} and ${String(index)} ${String((creating[index] as number) - (creating[index - 1] as number))} ms apart`);
    }
    // The fake token never reached any place Nova writes.
    assert.deepEqual(await whereIs(r, r.token), []);
    // And the probe is not blind: a token planted in the state directory is found.
    const planted = join(r.fixture.home, 'planted.txt');
    writeFileSync(planted, `x ${r.token} y`);
    assert.ok((await whereIs(r, r.token)).some((place) => place.includes('planted.txt')));
    rmSync(planted);
    // The service really sent the token to the API (the probe is not blind).
    assert.ok(r.proxy.seen.some((s) => s.authorization === `Bearer ${r.token}`));
  } finally {
    await r.close();
  }
});

test('M2 a failing check gives a failure status and a failure section, and the PR stays open and unmerged', async () => {
  const r = await m2Rig();
  try {
    const key = r.fixture.taskKey;
    // The check wants src/ok.txt; this commit does not add it.
    const { commit } = await r.work(key, { files: { 'src/other.txt': 'x\n' } });
    assert.equal((await r.settled(key))['state'], 'CHANGES_REQUESTED');
    await waitFor(() => r.statuses(commit).some((s) => s.state === 'failure'), 20_000, 'the failure status');
    const ours = r.statuses(commit);
    assert.deepEqual(ours.map((s) => s.state), ['pending', 'pending', 'failure'], JSON.stringify(ours.map((s) => [s.state, s.description])));
    assert.match(ours[2]?.description ?? '', /^(L0|L1) changes_requested #\d+:[0-9a-f]{12}$/);
    const pull = r.pulls()[0];
    assert.ok(pull !== undefined);
    assert.equal(pull.state, 'open');
    assert.equal(pull.merged, false);
    assert.match(marked(pull.body), /checks \(unit\): FAIL/);
    assert.equal(r.tip('feature/one'), commit);
  } finally {
    await r.close();
  }
});
