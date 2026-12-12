/**
 * Starting a pull-request decision from the project page (FR-804.8).
 *
 * The page knows only a number for an adoption: the branches a typed form would supply are not
 * evidence, so the start route reads them from the pull request on GitHub, the same read the
 * terminal route makes before it asks. Both paths then carry the subject the operation checks.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BUILT_IN_DECISION_KINDS } from '../../src/decisions/kinds.ts';
import { PASSPHRASE_RESET_KIND } from '../../src/decisions/names.ts';
import { adoptSubject } from '../../src/nontask/manage.ts';
import type { ServiceContext } from '../../src/service/context.ts';
import { nontaskBox } from '../nontask/helpers.ts';
import { countRows, PASSPHRASE, uiSandbox, type UiSandbox } from './helpers.ts';

test('[FR-804.8] an adoption started from a page uses GitHub branches and the adopted subject', async () => {
  const box = await nontaskBox();
  let ui: UiSandbox | undefined;
  try {
    box.branch('release/one', { 'src/ok.txt': 'ok\n' });
    const pull = box.box.repo.pull({ head: 'release/one', base: 'main', title: 'adopt me', body: 'text\n' });
    const background = box.context();
    // The pages read approved bytes through info.home; the publish fixture files them at its root.
    const context: ServiceContext = { ...background, info: { ...background.info, home: box.box.box.root } };
    ui = await uiSandbox({
      context,
      kinds: BUILT_IN_DECISION_KINDS.filter((kind) => kind.name !== PASSPHRASE_RESET_KIND),
    });

    const project = await ui.get('/projects/app');
    assert.equal(project.status, 200, project.text.slice(-300));
    assert.match(project.text, /name="kind" value="pr.open"/, 'the project page carries the form');

    // Typed branches are deliberately wrong: only the number is meant to be typed.
    const started = await ui.post('/decide/start', {
      kind: 'pr.open',
      subject: 'typed -> subject',
      repo: box.box.box.repoId,
      source: 'typed/source',
      target: 'typed/target',
      number: String(pull.number),
    });
    assert.equal(started.status, 200, started.text);
    const challenge = ui.db
      .prepare('SELECT id, kind, subject FROM challenges ORDER BY rowid DESC LIMIT 1')
      .get() as Record<string, unknown>;
    assert.equal(challenge['kind'], 'pr.open');
    assert.equal(challenge['subject'], adoptSubject(pull.number), 'the subject is the pull request, not typed text');

    const committed = await ui.post(`/decide/${String(challenge['id'])}`, {
      challenge_id: String(challenge['id']),
      passphrase: PASSPHRASE,
    });
    assert.equal(committed.status, 200, committed.text);
    const decision = ui.db
      .prepare("SELECT id, subject FROM decisions WHERE kind = 'pr.open'")
      .get() as Record<string, unknown>;
    assert.equal(decision['subject'], adoptSubject(pull.number), 'the committed subject is the one the operation checks');
    const row = ui.db
      .prepare('SELECT source, target, number FROM managed_prs WHERE decision_id = ?')
      .get(String(decision['id'])) as Record<string, unknown>;
    assert.equal(row['source'], 'release/one', 'the source came from GitHub');
    assert.equal(row['target'], 'main', 'and so did the target');
    assert.equal(row['number'], pull.number);
  } finally {
    if (ui !== undefined) await ui.dispose();
    await box.close();
  }
});

test('[FR-804.8] a start for a merged pull request writes no challenge and no decision', async () => {
  const box = await nontaskBox();
  let ui: UiSandbox | undefined;
  try {
    box.branch('release/one', { 'src/ok.txt': 'ok\n' });
    const pull = box.box.repo.pull({ head: 'release/one', base: 'main', title: 'already merged', body: 'text\n' });
    pull.merged = true;
    const background = box.context();
    const context: ServiceContext = { ...background, info: { ...background.info, home: box.box.box.root } };
    ui = await uiSandbox({ context, kinds: BUILT_IN_DECISION_KINDS.filter((kind) => kind.name !== PASSPHRASE_RESET_KIND) });

    const before = countRows(ui.db, 'challenges');
    const decisions = countRows(ui.db, 'decisions');
    const started = await ui.post('/decide/start', {
      kind: 'pr.open',
      repo: box.box.box.repoId,
      source: 'release/one',
      target: 'main',
      number: String(pull.number),
    });
    assert.equal(started.status, 403, started.text);
    assert.match(started.text, /merged/i, 'the start refuses the merged pull request');
    assert.equal(countRows(ui.db, 'challenges'), before, 'a refused start prepares no challenge');
    assert.equal(countRows(ui.db, 'decisions'), decisions, 'and writes no decision');
  } finally {
    if (ui !== undefined) await ui.dispose();
    await box.close();
  }
});

test('[FR-804.8] a start for a branch the repository does not have is refused', async () => {
  const box = await nontaskBox();
  let ui: UiSandbox | undefined;
  try {
    const background = box.context();
    const context: ServiceContext = { ...background, info: { ...background.info, home: box.box.box.root } };
    ui = await uiSandbox({ context, kinds: BUILT_IN_DECISION_KINDS.filter((kind) => kind.name !== PASSPHRASE_RESET_KIND) });

    const before = countRows(ui.db, 'challenges');
    const decisions = countRows(ui.db, 'decisions');
    const started = await ui.post('/decide/start', {
      kind: 'pr.open',
      repo: box.box.box.repoId,
      source: 'no/such-branch',
      target: 'main',
    });
    assert.equal(started.status, 403, started.text);
    assert.match(started.text, /no branch/i, 'the start names the branch the repository does not have');
    assert.equal(countRows(ui.db, 'challenges'), before, 'a refused start prepares no challenge');
    assert.equal(countRows(ui.db, 'decisions'), decisions, 'and writes no decision');
  } finally {
    if (ui !== undefined) await ui.dispose();
    await box.close();
  }
});
