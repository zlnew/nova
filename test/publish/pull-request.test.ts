import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bareClonePath } from '../../src/runner/paths.ts';
import { NOVA_START } from '../../src/publish/body.ts';
import { publishOutcome, publishSubmission } from '../../src/publish/publish.ts';
import { pushCommit } from '../../src/publish/push.ts';
import type { ServiceLogEntry } from '../../src/service/log.ts';
import { publishBox, type PublishBox, type SubmittedWork } from './helpers.ts';

/** The pull request the fake GitHub holds for one branch and target. */
function pullOf(box: PublishBox) {
  const pulls = box.repo.pulls.filter((pull) => pull.head_ref === 'feature/one' && pull.base_ref === 'main');
  return pulls;
}

/** The part of a body before the marked section: what Nova generates from the task record. */
function generatedPart(body: string): string {
  const at = body.indexOf(NOVA_START);
  return at === -1 ? body : body.slice(0, at);
}

function pushWork(box: PublishBox, work: SubmittedWork) {
  return pushCommit({
    db: box.db,
    clone: bareClonePath(box.layout.clones, box.box.repoId),
    localPath: box.box.clone,
    repoId: box.box.repoId,
    branch: work.task.source,
    commit: work.commit,
    now: new Date(box.clock.now()),
    taskId: work.task.id,
    env: box.env,
  });
}

test('FR-602.1 a pushed task branch gets one pull request whose body comes from the task record', async () => {
  const box = await publishBox();
  try {
    box.trust('main', 'L1');
    const work = await box.work();
    const published = await publishSubmission(box.deps(), work.claimed);
    assert.equal(published.kind, 'published', JSON.stringify(published));

    const pulls = pullOf(box);
    assert.equal(pulls.length, 1);
    const pull = pulls[0];
    assert.ok(pull !== undefined);
    assert.equal(pull.head_ref, 'feature/one');
    assert.equal(pull.base_ref, 'main');
    assert.match(pull.title, new RegExp(work.task.key));

    assert.match(pull.body, new RegExp(work.task.key));
    assert.match(pull.body, /add a widget/);
    assert.match(pull.body, /FR-101 Read requirements/);
    assert.match(pull.body, /feature\/\* -> main/);
    assert.match(pull.body, /merger owner/);
    assert.match(pull.body, /standard/);
    assert.match(pull.body, /L1 on main/);
    assert.ok(pull.body.includes(NOVA_START));

    const row = box.db.prepare('SELECT number FROM managed_prs WHERE task_id = ?').get(work.task.id) as
      | Record<string, unknown>
      | undefined;
    assert.equal(Number(row?.['number']), pull.number);
  } finally {
    await box.close();
  }
});

test('FR-602.1 a retry or a crash between the push and the pull request opens it once, not twice', async () => {
  const box = await publishBox();
  try {
    const work = await box.work();
    // The push landed and the service died before it asked GitHub for a pull request.
    assert.equal((await pushWork(box, work)).kind, 'pushed');
    assert.equal(pullOf(box).length, 0);

    const first = await publishSubmission(box.deps(), work.claimed);
    assert.equal(first.kind, 'published');
    assert.equal(first.kind === 'published' ? first.created : true, true);

    // The same step again, as a restart or a retried cycle would run it.
    const again = await publishSubmission(box.deps(), work.claimed);
    assert.equal(again.kind, 'published');
    assert.equal(again.kind === 'published' ? again.created : true, false, 'the second attempt found it');
    assert.equal(pullOf(box).length, 1, 'one pull request for one branch');
    assert.equal(again.kind === 'published' ? again.number : 0, first.kind === 'published' ? first.number : -1);
  } finally {
    await box.close();
  }
});

test('FR-602.1 after a run the marked section carries the gate results and nothing above it moves', async () => {
  const box = await publishBox();
  try {
    box.trust('main', 'L1');
    const work = await box.work();
    assert.equal((await publishSubmission(box.deps(), work.claimed)).kind, 'published');
    const opened = pullOf(box)[0]?.body ?? '';
    const generated = generatedPart(opened);

    const { finished } = await box.verify(work.claimed);
    assert.equal(finished.kind, 'done');
    const settled = await publishOutcome(box.deps(), work.claimed);
    assert.equal(settled.kind, 'status', JSON.stringify(settled));

    const body = pullOf(box)[0]?.body ?? '';
    assert.equal(generatedPart(body), generated, 'the generated half is what it was');
    assert.match(body, new RegExp(`run ${work.claimed.run.id}: verified`));
    assert.match(body, /allowed-paths: PASS/);
    assert.match(body, /checks \(unit\): PASS/);
    assert.ok(body.endsWith('<!-- /nova -->\n'));
  } finally {
    await box.close();
  }
});

test('a second task on a shared branch keeps the pull request text the first task wrote', async () => {
  const box = await publishBox();
  try {
    const first = await box.box.create({ source: 'feature/shared', objective: 'task A' });
    const second = await box.box.create({ source: 'feature/shared', objective: 'task B' });
    const logged: ServiceLogEntry[] = [];
    const deps = box.deps({ log: { path: '', write: (entry) => logged.push(entry), close: () => undefined } });

    const one = await box.work({ task: first });
    assert.equal((await publishSubmission(deps, one.claimed)).kind, 'published');
    const opened = box.repo.pulls.filter((pull) => pull.head_ref === 'feature/shared');
    assert.equal(opened.length, 1);
    const shared = opened[0];
    assert.ok(shared !== undefined);
    const title = shared.title;
    const body = shared.body;

    // The second task's commit descends from what the branch holds, so it is pushed; the pull
    // request it finds is the one the first task opened and is being verified on.
    const two = await box.work({ task: second });
    const published = await publishSubmission(deps, two.claimed);
    assert.equal(published.kind, 'published', JSON.stringify(published));

    const after = box.repo.pulls.filter((pull) => pull.head_ref === 'feature/shared');
    assert.equal(after.length, 1, 'one pull request for the shared branch');
    assert.equal(after[0]?.title, title, "the first task's title stays");
    assert.equal(after[0]?.body, body, "the first task's body stays");
    assert.equal(shared.number, published.kind === 'published' ? published.number : null, 'the second task records the same number');

    // The second task still says what it is doing, on its own head.
    const statuses = box.repo.statuses.get(two.commit) ?? [];
    assert.ok(
      statuses.some((status) => status.context === 'nova/verify'),
      `no status on the second head: ${JSON.stringify(statuses)}`,
    );
    assert.ok(
      logged.some((entry) => entry['event'] === 'pr.shared'),
      `no line saying the pull request is shared: ${JSON.stringify(logged.map((entry) => entry['event']))}`,
    );
  } finally {
    await box.close();
  }
});

test('FR-602.1 an adopted pull request keeps its own text and gains only the nova section', async () => {
  const box = await publishBox();
  try {
    const work = await box.work();
    box.sync();
    // The owner opened this pull request by hand, before Nova managed it.
    const theirs = box.repo.pull({
      head: 'feature/one',
      base: 'main',
      title: 'my own pull request',
      body: 'Why I opened this\n\nIt seemed like a good idea.\n',
    });
    box.db.prepare('UPDATE managed_prs SET adopted = 1, number = ? WHERE task_id = ?').run(theirs.number, work.task.id);

    const published = await publishSubmission(box.deps(), work.claimed);
    assert.equal(published.kind, 'published');
    assert.equal(published.kind === 'published' ? published.created : true, false, 'it was adopted, not opened');

    const body = theirs.body;
    assert.match(body, /Why I opened this/);
    assert.match(body, /It seemed like a good idea\./);
    assert.ok(body.includes(NOVA_START));
    assert.equal(body.match(/<!-- nova -->/g)?.length, 1);
    assert.ok(!body.includes(work.task.key), 'nothing of the task record is written into a body somebody else wrote');

    const { finished } = await box.verify(work.claimed);
    assert.equal(finished.kind, 'done');
    await publishOutcome(box.deps(), work.claimed);
    const after = theirs.body;
    assert.match(after, /Why I opened this/);
    assert.match(after, /checks \(unit\): PASS/);
    assert.equal(after.match(/<!-- nova -->/g)?.length, 1);
  } finally {
    await box.close();
  }
});

test('FR-602.1 a body that already holds the current section is not written again', async () => {
  const box = await publishBox();
  try {
    const work = await box.work();
    assert.equal((await publishSubmission(box.deps(), work.claimed)).kind, 'published');
    const { finished } = await box.verify(work.claimed);
    assert.equal(finished.kind, 'done');

    await publishOutcome(box.deps(), work.claimed);
    const patches = box.fake.requests.filter((entry) => entry.method === 'PATCH').length;
    assert.equal(patches, 1, 'the run rewrote the body once');

    await publishOutcome(box.deps(), work.claimed);
    assert.equal(
      box.fake.requests.filter((entry) => entry.method === 'PATCH').length,
      patches,
      'a second pass over the same run writes nothing',
    );
  } finally {
    await box.close();
  }
});
