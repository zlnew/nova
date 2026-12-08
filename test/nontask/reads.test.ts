/**
 * The two reads over the pull requests Nova manages: `pr list` and `pr show`.
 *
 * They answer what C§2 promises an owner can see — the managed pull requests of the repo the
 * command runs in, one by one, or one state at a time — and they answer the same summary an
 * `pr open` or `pr adopt` returns, so a script reads one shape everywhere.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { prModule } from '../../src/cli/commands/pr.ts';
import { prReadHandlers, MANAGED_PR_STATES } from '../../src/nontask/reads.ts';
import { isRefused } from '../specs/helpers.ts';
import { PROJECT_ID } from '../tasks/helpers.ts';
import { nontaskBox, OWNER_MERGES, type NonTaskBox, type PrAnswer } from './helpers.ts';

const OTHER_REPO = 'RP0000000000000000000001';
const OTHER_NUMBER = 4242;

/** The state words a managed pull request holds, as C§10 uses them. */
const ROW_STATES = ['queued', 'verifying', 'failed', 'needs_approval', 'review', 'verified', 'changes_requested', 'blocked', 'merged', 'closed'];

function isNotFound(error: unknown): boolean {
  const failure = error as { exitCode?: number; message?: string };
  if (failure.exitCode !== 3) throw new Error(`expected exit 3, got ${failure.exitCode}: ${failure.message}`);
  return true;
}

interface PrListRow extends PrAnswer {
  readonly repo: string;
  readonly url: string | null;
  readonly task: string | null;
}

interface PrListAnswer {
  readonly repo: string;
  readonly pull_requests: readonly PrListRow[];
}

/** Runs one read the way the command line does: one op, one body, one answer. */
async function read<T>(box: NonTaskBox, op: 'pr.list' | 'pr.show', body: Record<string, unknown>): Promise<T> {
  const handler = prReadHandlers()[op];
  assert.ok(handler !== undefined, `${op} is registered`);
  return (await handler({ op, client: 'cli', version: '9.9.9', body }, box.context())) as T;
}

/** Two managed pull requests in the one repo of the fixture, the second opened last. */
async function twoRows(box: NonTaskBox): Promise<{ readonly first: PrAnswer; readonly second: PrAnswer }> {
  box.branch('topic/one', { 'src/ok.txt': 'ok\n' });
  const first = (await box.ask('pr.open', { repo: box.box.box.repoId, source: 'topic/one', target: 'main' })) as PrAnswer;
  box.branch('topic/two', { 'src/ok.txt': 'ok\n' });
  const second = (await box.ask('pr.open', { repo: box.box.box.repoId, source: 'topic/two', target: 'main' })) as PrAnswer;
  return { first, second };
}

test('FR-703.1 pr list answers every managed pull request of the repo, newest first', async () => {
  const box = await nontaskBox(OWNER_MERGES);
  try {
    const { first, second } = await twoRows(box);
    const listed = await read<PrListAnswer>(box, 'pr.list', { repo: box.box.box.repoId });

    assert.equal(listed.repo, 'acme/app');
    assert.deepEqual(
      listed.pull_requests.map((row) => row.number),
      [second.number, first.number],
      'the most recently managed pull request comes first',
    );
    const row = listed.pull_requests[0] as PrListRow;
    assert.equal(row.id, second.id);
    assert.equal(row.source, 'topic/two');
    assert.equal(row.target, 'main');
    assert.equal(row.state, 'queued');
    assert.equal(row.task, null, 'this pull request belongs to no task');
    assert.equal(row.url, `https://github.com/acme/app/pull/${String(second.number)}`);
    assert.equal(row.merger, 'owner');
  } finally {
    await box.close();
  }
});

test('FR-703.1 pr list narrows to one state, and refuses a word no managed pull request holds', async () => {
  const box = await nontaskBox(OWNER_MERGES);
  try {
    await twoRows(box);

    const queued = await read<PrListAnswer>(box, 'pr.list', { repo: box.box.box.repoId, state: 'queued' });
    assert.equal(queued.pull_requests.length, 2);

    const merged = await read<PrListAnswer>(box, 'pr.list', { repo: box.box.box.repoId, state: 'merged' });
    assert.deepEqual(merged.pull_requests, [], 'nothing has landed in this repo');

    // A state is a word of C§10's table, spelled either way, and anything else is refused.
    const shouted = await read<PrListAnswer>(box, 'pr.list', { repo: box.box.box.repoId, state: 'QUEUED' });
    assert.equal(shouted.pull_requests.length, 2);

    await assert.rejects(
      () => read(box, 'pr.list', { repo: box.box.box.repoId, state: 'done' }),
      (error: unknown) => {
        assert.ok(isRefused(error));
        assert.match((error as Error).message, /done/);
        const hint = (error as { hint?: string }).hint ?? '';
        assert.ok(MANAGED_PR_STATES.every((state) => hint.includes(state)), `the hint names the states: ${hint}`);
        return true;
      },
    );
  } finally {
    await box.close();
  }
});

test('FR-703.1 pr show answers the row by number, and names the list when the repo has none', async () => {
  const box = await nontaskBox(OWNER_MERGES);
  try {
    const { first } = await twoRows(box);
    const shown = await read<PrListRow>(box, 'pr.show', { repo: box.box.box.repoId, number: first.number });

    assert.equal(shown.id, first.id);
    assert.equal(shown.source, first.source);
    assert.equal(shown.target, first.target);
    assert.equal(shown.profile, first.profile);
    assert.equal(shown.state, first.state);
    assert.equal(shown.task, null);

    await assert.rejects(
      () => read(box, 'pr.show', { repo: box.box.box.repoId, number: 9999 }),
      (error: unknown) => {
        assert.ok(isNotFound(error));
        assert.match((error as Error).message, /9999/);
        assert.match((error as { hint?: string }).hint ?? '', /nova pr list/);
        return true;
      },
    );
  } finally {
    await box.close();
  }
});

/** A second registered repo of the same project, holding one managed pull request. */
function addOtherRepo(box: NonTaskBox, clone: string): void {
  box.box.db
    .prepare(
      `INSERT INTO repos (id, project_id, local_path, gh_owner, gh_name, remote_url, account, git_identity,
                          rights_json, access, access_cause, status, created_at)
       VALUES (?, ?, ?, 'acme', 'other', 'git@github.com:acme/other.git', 'octocat', 'octocat <octocat@example.com>',
               '{}', 'ok', NULL, 'active', ?)`,
    )
    .run(OTHER_REPO, PROJECT_ID, clone, new Date().toISOString());
  box.box.db
    .prepare(
      `INSERT INTO managed_prs (id, repo_id, number, source, target, task_id, rule_index, merger, profile, method,
                                state, head_sha, content_head, review_head, adopted, decision_id, pr_etag, status_etag, created_at)
       VALUES ('PR0000000000000000000001', ?, ?, 'dev/other', 'develop', NULL, 0, 'owner', 'standard', 'merge',
               'verified', NULL, NULL, NULL, 0, NULL, NULL, NULL, ?)`,
    )
    .run(OTHER_REPO, OTHER_NUMBER, new Date().toISOString());
}

test('FR-703.1 pr list and pr show answer one repo and never another repo\'s rows', async () => {
  const clone = mkdtempSync(join(tmpdir(), 'nova-other-repo-'));
  const box = await nontaskBox(OWNER_MERGES);
  try {
    addOtherRepo(box, clone);
    const { first, second } = await twoRows(box);

    const before = box.box.db.prepare('SELECT COUNT(*) AS count FROM managed_prs').get() as Record<string, unknown>;

    const mine = await read<PrListAnswer>(box, 'pr.list', { repo: box.box.box.repoId });
    assert.equal(mine.repo, 'acme/app');
    assert.deepEqual(
      mine.pull_requests.map((row) => row.number),
      [second.number, first.number],
      'the list holds this repo\'s rows and nothing else',
    );
    assert.ok(
      mine.pull_requests.every((row) => row.number !== OTHER_NUMBER),
      'a pull request of another repo never appears',
    );

    const theirs = await read<PrListAnswer>(box, 'pr.list', { repo: OTHER_REPO });
    assert.equal(theirs.repo, 'acme/other');
    assert.deepEqual(
      theirs.pull_requests.map((row) => row.number),
      [OTHER_NUMBER],
      'the other repo answers its own row',
    );

    // The same number read against the wrong repo is not found, and each repo answers its own.
    const shown = await read<PrListRow>(box, 'pr.show', { repo: OTHER_REPO, number: OTHER_NUMBER });
    assert.equal(shown.repo, 'acme/other');
    await assert.rejects(
      () => read(box, 'pr.show', { repo: box.box.box.repoId, number: OTHER_NUMBER }),
      (error: unknown) => {
        assert.ok(isNotFound(error));
        assert.match((error as Error).message, /acme\/app/);
        return true;
      },
    );

    const after = box.box.db.prepare('SELECT COUNT(*) AS count FROM managed_prs').get() as Record<string, unknown>;
    assert.equal(Number(after['count']), Number(before['count']), 'a read writes no row');
  } finally {
    await box.close();
    rmSync(clone, { recursive: true, force: true });
  }
});

test('FR-703.1 pr list and pr show are the verbs and the op names C§2 fixes', () => {
  for (const verb of ['list', 'show']) {
    assert.ok(
      prModule.verbs.some((candidate) => candidate.verb === verb),
      `nova pr ${verb} exists`,
    );
  }
  const list = prModule.verbs.find((candidate) => candidate.verb === 'list');
  assert.deepEqual(list?.positionals, []);
  assert.deepEqual(list?.flags.map((flag) => flag.name), ['state']);
  const show = prModule.verbs.find((candidate) => candidate.verb === 'show');
  assert.deepEqual(show?.positionals, ['number']);
  assert.deepEqual(show?.flags, []);

  const handlers = prReadHandlers();
  assert.deepEqual(Object.keys(handlers).sort(), ['pr.list', 'pr.show']);
  assert.deepEqual([...MANAGED_PR_STATES].sort(), [...ROW_STATES].sort(), 'every state a managed pull request can hold is listable');
});
