import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { approvedConfig, configDiff, showConfig } from '../../src/config/approved.ts';
import { configApproveKind } from '../../src/config/kind.ts';
import { CONFIG_APPROVE_KIND } from '../../src/config/names.ts';
import { matchRule } from '../../src/config/rules.ts';
import { main } from '../../src/cli/run.ts';
import { sha256Hex } from '../../src/core/canonical.ts';
import { commitDecision, prepareDecision, type PreparedChallenge } from '../../src/decisions/challenge.ts';
import { createDecisionKinds, type DecisionKinds } from '../../src/decisions/kinds.ts';
import { renderFacts } from '../../src/decisions/render.ts';
import { configSandbox, configText, isRefused, type ConfigSandbox } from './helpers.ts';

function kinds(): DecisionKinds {
  return createDecisionKinds([configApproveKind]);
}

function prepare(box: ConfigSandbox): PreparedChallenge {
  return prepareDecision(kinds(), box.db, { kind: CONFIG_APPROVE_KIND, subject: box.repoId }, box.env);
}

function commit(box: ConfigSandbox, challenge: PreparedChallenge): { decision_id: string } {
  return commitDecision(
    kinds(),
    box.db,
    {
      challenge_id: challenge.challenge_id,
      route: 'terminal',
      typed: challenge.digest,
    },
    box.env,
  );
}

function approve(box: ConfigSandbox): { decision_id: string } {
  return commit(box, prepare(box));
}

function row(db: DatabaseSync, sql: string, ...params: string[]): Record<string, unknown> {
  const found = db.prepare(sql).get(...params);
  assert.ok(found !== undefined, `expected a row from: ${sql}`);
  return found as Record<string, unknown>;
}

test('FR-105.1 only an approved nova.yaml version binds', () => {
  const box = configSandbox();
  try {
    // Nothing approved: no version can be shown, no rule applies and the repo stays inactive.
    assert.equal(approvedConfig(box.db, box.env, box.repoId), undefined);
    assert.throws(
      () => showConfig(box.db, box.env, box.repoId),
      (error: unknown) => (error as { exitCode: number }).exitCode === 3,
    );
    assert.equal(row(box.db, 'SELECT status FROM repos WHERE id = ?', box.repoId)['status'], 'inactive');

    const first = configText({
      rules: [{ source: 'feature/*', target: 'develop', merger: 'nova', profile: 'standard', method: 'squash' }],
    });
    box.write(first);
    approve(box);

    assert.equal(row(box.db, 'SELECT status FROM repos WHERE id = ?', box.repoId)['status'], 'active');
    const approved = approvedConfig(box.db, box.env, box.repoId);
    assert.equal(approved?.version.digest, sha256Hex(first));
    assert.equal(approved === undefined ? '' : matchRule(approved.config, 'feature/x', 'develop').merger, 'nova');

    // A working copy that changed after approval is a draft: the approved bytes keep binding.
    const second = configText({
      rules: [{ source: 'feature/*', target: 'develop', merger: 'owner', profile: 'standard', method: 'merge' }],
    });
    box.write(second);
    const stillApproved = approvedConfig(box.db, box.env, box.repoId);
    assert.equal(stillApproved?.version.digest, sha256Hex(first));
    assert.equal(stillApproved === undefined ? '' : matchRule(stillApproved.config, 'feature/x', 'develop').merger, 'nova');
    assert.equal(showConfig(box.db, box.env, box.repoId).config, first);

    const draft = configDiff(box.db, box.env, box.repoId);
    assert.equal(draft.changed, true);
    assert.equal(draft.approved_digest, sha256Hex(first));
    assert.equal(draft.working_digest, sha256Hex(second));
    assert.match(draft.diff, /-.*merger: nova/);
    assert.match(draft.diff, /\+.*merger: owner/);

    // Approving the draft supersedes the old version; only the new one binds.
    approve(box);
    const versions = box.db
      .prepare('SELECT digest, status FROM config_versions WHERE repo_id = ? ORDER BY created_at, rowid')
      .all(box.repoId) as Array<Record<string, unknown>>;
    assert.equal(versions.length, 2);
    assert.equal(versions[0]?.['status'], 'superseded');
    assert.equal(versions[1]?.['status'], 'approved');
    assert.equal(versions[1]?.['digest'], sha256Hex(second));
    const current = approvedConfig(box.db, box.env, box.repoId);
    assert.equal(current === undefined ? '' : matchRule(current.config, 'feature/x', 'develop').merger, 'owner');
  } finally {
    box.close();
  }
});

test('FR-105.2 approval shows the diff and the whole ordered rule list with merger, profile and method', () => {
  const box = configSandbox();
  try {
    const before = configText();
    box.write(before);
    approve(box);

    const after = configText({
      checks: { unit: { run: 'npm test', timeout_seconds: 600, proves: 'unit tests pass' } },
      profiles: {
        standard: { checks: ['unit'] },
        full: { checks: ['unit'], owner_review: true },
      },
      rules: [
        { source: 'feature/*', target: ['develop', 'staging'], merger: 'nova', profile: 'standard', method: 'squash' },
        { source: 'release/*', target: 'main', merger: 'owner', profile: 'full', method: 'merge' },
        { source: '*', target: '*', merger: 'owner', profile: 'standard', method: 'merge' },
      ],
    });
    box.write(after);

    const challenge = prepare(box);
    const facts = challenge.shown.facts;
    assert.equal(facts['source'], 'working copy');
    assert.equal(facts['previous_digest'], sha256Hex(before));
    assert.equal(facts['new_digest'], sha256Hex(after));
    assert.equal((facts['api_account'] as { login?: string }).login, 'octocat');
    assert.equal(facts['git_identity'], 'octocat <octocat@example.com>');
    assert.match(String(facts['binds']), /every PR of this repo/);

    // The diff: both sides are there, so the owner sees what changes.
    const diff = String(facts['diff']);
    assert.match(diff, /^--- /m);
    assert.match(diff, /^\+\+\+ /m);
    assert.match(diff, /^-checks: \{\}$/m);
    assert.match(diff, /^\+    timeout_seconds: 600$/m);

    // The full ordered rule list, each rule with its merger, profile and method.
    assert.deepEqual(facts['rules'], [
      { index: 1, source: ['feature/*'], target: ['develop', 'staging'], merger: 'nova', profile: 'standard', method: 'squash' },
      { index: 2, source: ['release/*'], target: ['main'], merger: 'owner', profile: 'full', method: 'merge' },
      { index: 3, source: ['*'], target: ['*'], merger: 'owner', profile: 'standard', method: 'merge' },
    ]);
    const shown = renderFacts(challenge.shown);
    for (const fragment of [
      'rules[0].merger: nova',
      'rules[0].profile: standard',
      'rules[0].method: squash',
      'rules[1].merger: owner',
      'rules[1].profile: full',
      'rules[1].method: merge',
      'rules[2].target[0]: *',
    ]) {
      assert.ok(shown.includes(fragment), `the terminal view shows ${fragment}`);
    }

    const committed = commit(box, challenge);
    const version = row(box.db, "SELECT * FROM config_versions WHERE repo_id = ? AND status = 'approved'", box.repoId);
    assert.equal(version['blob'], sha256Hex(after));
    assert.equal(version['digest'], sha256Hex(after));
    assert.equal(version['source'], 'working copy');
    assert.equal(version['account'], 'octocat');
    assert.equal(version['git_identity'], 'octocat <octocat@example.com>');
    assert.equal(version['status'], 'approved');
    assert.equal(version['decision_id'], committed.decision_id);

    const event = row(box.db, "SELECT * FROM events WHERE type = 'config.approved' ORDER BY seq DESC LIMIT 1");
    assert.equal(event['actor'], 'owner');
    assert.equal(event['route'], 'terminal');
    assert.equal(JSON.parse(String(event['data_json']))['digest'], sha256Hex(after));
  } finally {
    box.close();
  }
});

test('a draft that does not validate is refused before the owner is asked', () => {
  const box = configSandbox();
  try {
    box.write('version: 1\ndefault_profile: whole\nchecks: {}\nprofiles: {}\nrules: []\n');
    assert.throws(
      () => prepare(box),
      (error: unknown) => isRefused(error) && /line 2/.test(String((error as Error).message)) && /whole/.test(String((error as Error).message)),
    );
  } finally {
    box.close();
  }
});

test('a repo with no nova.yaml cannot be approved', () => {
  const box = configSandbox();
  try {
    box.write(null);
    assert.throws(
      () => prepare(box),
      (error: unknown) => isRefused(error) && /no nova\.yaml/.test(String((error as Error).message)),
    );
  } finally {
    box.close();
  }
});

test('a file that moves between the challenge and the commit is refused', () => {
  const box = configSandbox();
  try {
    const challenge = prepare(box);
    box.write(configText({ poll_seconds: 30 }));
    assert.throws(
      () => commit(box, challenge),
      (error: unknown) => (error as { exitCode?: number }).exitCode === 6,
    );
  } finally {
    box.close();
  }
});

test('nova config approve is an owner decision and refuses --json', async () => {
  const captured = { out: '', err: '' };
  const streams = {
    stdout: (text: string) => {
      captured.out += text;
    },
    stderr: (text: string) => {
      captured.err += text;
    },
  };
  const code = await main(['config', 'approve', '--json'], streams, process.env);
  assert.equal(code, 6);
  assert.match(captured.err, /owner decision/);
  assert.equal(captured.out, '');
});

test('the approved bytes live in the content-addressed store, and reading them checks the address', () => {
  const box = configSandbox();
  try {
    const text = configText({ poll_seconds: 45 });
    box.write(text);
    approve(box);

    const digest = sha256Hex(text);
    const version = row(box.db, "SELECT * FROM config_versions WHERE repo_id = ? AND status = 'approved'", box.repoId);
    assert.equal(version['blob'], digest, 'the row keeps the sha256 of the bytes, not the bytes');
    assert.equal(version['digest'], digest);

    const path = join(box.blobsRoot, 'sha256', digest.slice(0, 2), digest);
    assert.equal(existsSync(path), true, `the bytes are filed at ${path}`);
    assert.equal(readFileSync(path, 'utf8'), text);
    assert.equal(showConfig(box.db, box.env, box.repoId).config, text);

    // Bytes that do not hash to the name they are filed under are never returned.
    writeFileSync(path, configText({ poll_seconds: 50 }));
    assert.throws(
      () => showConfig(box.db, box.env, box.repoId),
      (error: unknown) => (error as { exitCode?: number }).exitCode === 1,
    );

    // Nor is a version whose bytes are gone.
    rmSync(path);
    assert.throws(
      () => approvedConfig(box.db, box.env, box.repoId),
      (error: unknown) => (error as { exitCode?: number }).exitCode === 1,
    );
  } finally {
    box.close();
  }
});

test('a nova.yaml that is a symbolic link is refused, never followed', () => {
  const box = configSandbox();
  try {
    const outside = join(box.root, 'outside.yaml');
    writeFileSync(outside, configText({ poll_seconds: 30 }));
    rmSync(join(box.clone, 'nova.yaml'));
    symlinkSync(outside, join(box.clone, 'nova.yaml'));
    assert.throws(
      () => prepare(box),
      (error: unknown) => isRefused(error) && /symbolic link/.test(String((error as Error).message)),
    );
  } finally {
    box.close();
  }
});

test('a nova.yaml that is not valid UTF-8 is refused', () => {
  const box = configSandbox();
  try {
    writeFileSync(
      join(box.clone, 'nova.yaml'),
      Buffer.concat([Buffer.from(configText(), 'utf8'), Buffer.from([0x23, 0x20, 0xff, 0x0a])]),
    );
    assert.throws(
      () => prepare(box),
      (error: unknown) => isRefused(error) && /not valid UTF-8/.test(String((error as Error).message)),
    );
  } finally {
    box.close();
  }
});
