/**
 * The two reads over the pull requests Nova manages: `pr list` and `pr show`.
 *
 * They answer what C§2 promises an owner can see — the managed pull requests of the repo the
 * command runs in, one by one, or one state at a time — and they answer the same summary an
 * `pr open` or `pr adopt` returns, so a script reads one shape everywhere.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prModule } from '../../src/cli/commands/pr.ts';
import { prReadHandlers, MANAGED_PR_STATES } from '../../src/nontask/reads.ts';
import { isRefused } from '../specs/helpers.ts';
import { nontaskBox, OWNER_MERGES, type NonTaskBox, type PrAnswer } from './helpers.ts';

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
