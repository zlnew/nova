import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { startService } from '../../src/service/server.ts';
import { VERSION } from '../../src/cli/version.ts';
import { startFakeGitHub, type FakeGitHub } from '../fake/github.ts';
import { syncRepos } from '../fake/git-bridge.ts';
import type { FakeRepo, StatusRecord } from '../fake/state.ts';
import { connectMcp, dataOf } from '../mcp/helpers.ts';
import { waitFor } from '../process/helpers.ts';
import { submitFixture } from '../submit/fixture.ts';

/** The token the fixture's fake `gh` prints; the fake GitHub has to know the same one. */
const TOKEN = 'ghp_plantedAPPFAKE1';

function git(env: Record<string, string>, ...args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

test('M2 a claimed task is disclosed on GitHub: pushed, opened as a pull request, and marked pending then success', async () => {
  const fixture = await submitFixture();
  const remotes = join(fixture.box.root, 'remotes');
  let refresh = (): void => undefined;
  const fake: FakeGitHub = await startFakeGitHub({
    bridge: () => {
      refresh();
    },
  });
  const repo: FakeRepo = fake.state.repo({ owner: 'acme', name: 'app', default_branch: 'main' });
  fake.state.account('octocat', { token: TOKEN });
  fake.state.grant(repo, 'octocat', { admin: true, push: true });
  refresh = () => {
    syncRepos(fake, { remotes, env: fixture.env });
  };

  // The service reads its own state directory from `NOVA_HOME`, which the CLI's environment also
  // carries, so both halves of the test talk about the same home.
  const env: Record<string, string> = { ...fixture.env, NOVA_GITHUB_API: fake.url, NOVA_HOME: fixture.home };
  const service = await startService({ version: VERSION, env, pollIntervalMs: 2_000 });
  const mcp = await connectMcp(fixture.home, env);
  try {
    const lease = String(dataOf(await mcp.call('nova_claim', { task: fixture.taskKey, agent: 'claude' }))['lease_id']);

    // The agent's work belongs on the task's own branch, on top of what the remote holds there.
    git(fixture.env, '-C', fixture.clone, 'checkout', '--quiet', '-B', 'feature/one', 'origin/feature/one');
    const commit = fixture.commit({ add: { 'src/ok.txt': 'the work\n' } });

    const submitted = await mcp.call('nova_submit', { task: fixture.taskKey, lease_id: lease, commit });
    assert.notEqual(submitted.isError, true, JSON.stringify(submitted.content));

    await waitFor(
      async () => dataOf(await mcp.call('nova_status', { task: fixture.taskKey }))['state'] === 'VERIFIED',
      60_000,
      'the task to be verified',
    );

    // The branch GitHub holds is the submitted commit.
    refresh();
    assert.equal(git(fixture.env, '-C', join(remotes, 'app.git'), 'rev-parse', 'refs/heads/feature/one'), commit);

    // Wait for the status the settled run posts; the body's marked section is written with it.
    await waitFor(
      () => (repo.statuses.get(commit) ?? []).some((status) => status.context === 'nova/verify' && status.state === 'success'),
      20_000,
      'the success status on the head',
    );
    refresh();

    // One pull request, opened by Nova, with a body from the task record.
    const pulls = repo.pulls.filter((pull) => pull.head_ref === 'feature/one' && pull.base_ref === 'main');
    assert.equal(pulls.length, 1, 'exactly one pull request for the branch');
    const pull = pulls[0];
    assert.ok(pull !== undefined);
    assert.match(pull.body, new RegExp(fixture.taskKey));
    assert.match(pull.body, /FR-101/);
    assert.match(pull.body, /checks \(unit\): PASS/);
    assert.match(pull.body, /run \S+: verified/);

    // And `nova/verify` on the head: pending while it worked, success once it had.
    const statuses = repo.statuses.get(commit) ?? [];
    const ours = statuses.filter((status: StatusRecord) => status.context === 'nova/verify');
    assert.deepEqual(
      ours.map((status) => status.state),
      ['pending', 'pending', 'success'],
      JSON.stringify(ours.map((status) => [status.state, status.description])),
    );
    assert.match(ours[0]?.description ?? '', /^(L0|L1) queued #\d+:[0-9a-f]{12}$/);
    assert.match(ours[1]?.description ?? '', /^(L0|L1) verifying #\d+:[0-9a-f]{12}$/);
    assert.match(ours[2]?.description ?? '', /^(L0|L1) verified #\d+:[0-9a-f]{12}$/);
  } finally {
    await mcp.close();
    await service.close();
    await fake.close();
    await fixture.dispose();
  }
});
