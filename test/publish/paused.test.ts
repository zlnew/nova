import assert from 'node:assert/strict';
import { test } from 'node:test';
import { publishSubmission, publishVerifying, resumePublishing } from '../../src/publish/publish.ts';
import { buildStatus } from '../../src/service/status.ts';
import type { ServiceInfo } from '../../src/service/context.ts';
import { DEFAULT_SETTINGS } from '../../src/service/settings.ts';
import { publishBox, type PublishBox } from './helpers.ts';

/** The payload `nova status` answers with, for a service on this box. */
function statusOf(box: PublishBox) {
  const info: ServiceInfo = {
    version: '0.0.0-test',
    pid: process.pid,
    started_at: new Date(box.clock.now()).toISOString(),
    home: box.layout.home,
    socket: box.layout.socket,
    database: box.layout.database,
    log: box.layout.logFile,
    settings: DEFAULT_SETTINGS,
  };
  return buildStatus(box.db, info, new Date(box.clock.now()));
}

test('FR-702.5 a repo whose GitHub half failed is paused: no push, no pull request, no status', async () => {
  const box = await publishBox();
  try {
    const cause = 'api: no token for "octocat": gh exited 1';
    box.db.prepare("UPDATE repos SET access = 'api_failed', access_cause = ? WHERE id = ?").run(cause, box.box.repoId);

    const work = await box.work();
    const requestsBefore = box.fake.requests.length;
    const published = await publishSubmission(box.deps(), work.claimed);
    assert.equal(published.kind, 'paused');
    assert.match(published.kind === 'paused' ? published.cause : '', /no token/);
    assert.equal(box.fake.requests.length, requestsBefore, 'not one call reached GitHub');

    const verifying = await publishVerifying(box.deps(), work.claimed);
    assert.equal(verifying.kind, 'paused');

    // The push is a GitHub action too, so the branch is still where it was.
    const tip = box.git(['--git-dir', `${box.box.remotes}/app.git`, 'rev-parse', '--verify', '--quiet', 'refs/heads/feature/one'], {
      cwd: box.box.remotes,
    });
    assert.notEqual(tip, work.commit, 'the submission was not pushed');

    // Local work goes on: the run judges the change it has in the clone.
    const { finished } = await box.verify(work.claimed);
    assert.equal(finished.kind, 'done');
    assert.equal(finished.kind === 'done' ? finished.outcome : '', 'verified');

    // And the pause is what `nova status` shows, with its cause (NFR-09.4).
    const status = statusOf(box);
    const repo = status.repos.find((entry) => entry.id === box.box.repoId);
    assert.ok(repo !== undefined);
    assert.equal(repo.access, 'api_failed');
    assert.match(repo.access_cause ?? '', /no token for "octocat"/);
  } finally {
    await box.close();
  }
});

test('FR-702.5 a token that cannot be read at publish time pauses the action without failing the run', async () => {
  const box = await publishBox();
  try {
    const work = await box.work();
    // The repo's own record is fine; the account is not. `gh` cannot print a token for it.
    box.db.prepare('UPDATE repos SET account = ? WHERE id = ?').run('ghost', box.box.repoId);

    const published = await publishSubmission(box.deps(), work.claimed);
    assert.equal(published.kind, 'unauthenticated', JSON.stringify(published));
    assert.match(published.kind === 'unauthenticated' ? published.cause : '', /no token for "ghost"/);

    const { finished } = await box.verify(work.claimed);
    assert.equal(finished.kind, 'done');
    assert.equal(finished.kind === 'done' ? finished.outcome : '', 'verified');
  } finally {
    await box.close();
  }
});

test('FR-702.5 a paused push is retried on the next cycle, and lands once the access is back', async () => {
  const box = await publishBox();
  try {
    const cause = 'api: no token for "octocat": gh exited 1';
    box.db.prepare("UPDATE repos SET access = 'api_failed', access_cause = ? WHERE id = ?").run(cause, box.box.repoId);

    const work = await box.work();
    assert.equal((await publishSubmission(box.deps(), work.claimed)).kind, 'paused');
    const { finished } = await box.verify(work.claimed);
    assert.equal(finished.kind === 'done' ? finished.outcome : '', 'verified');
    assert.equal(box.repo.pulls.length, 0, 'nothing was opened while the repo was paused');

    // A cycle with the pause still on does nothing at all.
    const requestsWhilePaused = box.fake.requests.length;
    const stillPaused = await resumePublishing(box.deps());
    assert.deepEqual(
      stillPaused.map((outcome) => outcome.kind),
      ['paused'],
    );
    assert.equal(box.fake.requests.length, requestsWhilePaused);

    // The owner fixed the access, and the next cycle discloses what the run already did.
    box.db.prepare("UPDATE repos SET access = 'ok', access_cause = NULL WHERE id = ?").run(box.box.repoId);
    const resumed = await resumePublishing(box.deps());
    assert.deepEqual(
      resumed.map((outcome) => outcome.kind),
      ['published', 'status'],
      JSON.stringify(resumed),
    );

    assert.equal(box.repo.pulls.length, 1, 'the pull request was opened on the retry');
    assert.equal(
      box.git(['--git-dir', `${box.box.remotes}/app.git`, 'rev-parse', 'refs/heads/feature/one'], { cwd: box.box.remotes }),
      work.commit,
      'the submission reached the branch on the retry',
    );

    // The head carries the status the run came to, and a third cycle has nothing left to do.
    const posted = box.repo.statuses.get(work.commit) ?? [];
    assert.deepEqual(
      posted.map((status) => status.state),
      ['pending', 'success'],
      'the queued status while it published, then success for the run that had already passed',
    );
    assert.deepEqual(await resumePublishing(box.deps()), []);
  } finally {
    await box.close();
  }
});
