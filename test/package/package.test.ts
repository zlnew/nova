import assert from 'node:assert/strict';
import { test } from 'node:test';
import { configText, SPEC_PATH, taskSandbox, type TaskSandbox } from '../tasks/helpers.ts';
import { commitDecision, prepareDecision } from '../../src/decisions/challenge.ts';
import { canonicalHash } from '../../src/core/canonical.ts';
import { SPEC_APPROVE_KIND } from '../../src/specs/names.ts';
import { createBlobStore } from '../../src/store/blobs.ts';
import { addNote, claimTask, taskContext, type Claimed } from '../../src/tasks/leases.ts';
import { RULES_FOR_AGENTS, latestPackage, type ContextPackage } from '../../src/tasks/package.ts';
import { loadTask } from '../../src/tasks/store.ts';

const HOUR = 3_600_000;

/** A spec file declaring two requirements, so a package has more than one to carry. */
const TWO_REQUIREMENTS = `---
id: app-v1
phase: 1
---

### FR-101 Read requirements from files · business-rule
Source: an owner note
- FR-101.1 WHEN Nova reads a spec folder, it SHALL list every requirement. Verify: auto

### FR-102 Freeze the approved bytes · technical
Source: an owner note
- FR-102.1 WHEN a file is approved, Nova SHALL serve the bytes it approved. Verify: auto
`;

/** The same file after an approval that no longer declares FR-102. */
const ONE_REQUIREMENT = `---
id: app-v1
phase: 1
---

### FR-101 Read requirements from files · business-rule
Source: an owner note
- FR-101.1 WHEN Nova reads a spec folder, it SHALL list every requirement. Verify: auto
`;

/** The same file after the owner edited the working copy, which is not what binds. */
const EDITED_WORKING_COPY = `---
id: app-v1
phase: 1
---

### FR-101 Read requirements from files · business-rule
Source: the working copy was edited after the approval
- FR-101.1 WHEN Nova reads a spec folder, it SHALL list every requirement, at once. Verify: auto

### FR-103 Never approved · technical
Source: a draft
- FR-103.1 WHEN a draft exists, Nova SHALL not serve it. Verify: auto
`;

/** Approves spec bytes the way the owner does in the terminal. */
function approveSpecText(box: TaskSandbox, path: string, text: string): void {
  box.write(path, text);
  const prepared = prepareDecision(
    box.kinds,
    box.db,
    { kind: SPEC_APPROVE_KIND, subject: box.repoId, input: { path }, now: box.now },
    box.env,
  );
  commitDecision(
    box.kinds,
    box.db,
    { challenge_id: prepared.challenge_id, route: 'terminal', typed: prepared.digest, now: box.now },
    box.env,
  );
}

/** One claim, at the sandbox's fixed clock. */
function claimNow(box: TaskSandbox, key: string, agent = 'claude'): Claimed {
  return claimTask(box.db, { key, agent, fallback_agent: 'agent', route: 'mcp', now: box.now, env: box.env });
}

function packageOf(box: TaskSandbox, key: string): ContextPackage {
  return claimNow(box, key).package;
}

/** The `packages` rows of one task, oldest first. */
function packageRows(box: TaskSandbox, taskId: string): Array<Record<string, unknown>> {
  return box.db
    .prepare('SELECT id, task_id, core_hash, blob, created_at FROM packages WHERE task_id = ? ORDER BY created_at, rowid')
    .all(taskId) as Array<Record<string, unknown>>;
}

function approvedConfigDigest(box: TaskSandbox): string {
  const row = box.db.prepare("SELECT digest FROM config_versions WHERE status = 'approved'").get() as
    | { digest?: string }
    | undefined;
  assert.ok(row?.digest !== undefined, 'the sandbox approved a config');
  return row.digest;
}

test('FR-301.1 a package carries the task, each cited requirement at its approved version, the config digest, the profile and the allowed paths', async () => {
  const box = taskSandbox();
  try {
    approveSpecText(box, SPEC_PATH, TWO_REQUIREMENTS);
    const task = await box.create({ req_ids: ['FR-101', 'FR-102'], allowed_paths: ['src/**'] });
    const built = packageOf(box, task.key);

    assert.equal(built.format, 'nova.package/1');
    assert.deepEqual(built.core.task, {
      key: task.key,
      objective: 'add a widget',
      maintenance_reason: null,
      source: 'feature/one',
      target: 'main',
      allowed_paths: ['src/**'],
    });

    assert.deepEqual(
      built.core.requirements.map((requirement) => requirement.id),
      ['FR-101', 'FR-102'],
    );
    const [first, second] = built.core.requirements;
    assert.ok(first !== undefined && second !== undefined);
    assert.deepEqual(
      [first.title, first.domain, first.phase, first.spec_path, first.text],
      ['Read requirements from files', 'business-rule', 1, SPEC_PATH, 'Source: an owner note'],
    );
    assert.deepEqual(first.acs, [
      { id: 'FR-101.1', text: 'WHEN Nova reads a spec folder, it SHALL list every requirement.', verify: 'auto' },
    ]);
    assert.deepEqual(
      second.acs.map((ac) => [ac.id, ac.text, ac.verify]),
      [['FR-102.1', 'WHEN a file is approved, Nova SHALL serve the bytes it approved.', 'auto']],
    );
    const approvedSpec = box.db
      .prepare("SELECT digest FROM spec_versions WHERE path = ? AND status = 'approved'")
      .get(SPEC_PATH) as { digest?: string } | undefined;
    assert.equal(first.spec_digest, approvedSpec?.digest);

    assert.equal(built.core.config_digest, approvedConfigDigest(box));
    assert.deepEqual(built.core.profile, { name: 'standard', owner_review: false, checks: [] });
    assert.equal(built.core.last_failure, null);
    assert.match(built.core_hash, /^[0-9a-f]{64}$/);
  } finally {
    box.close();
  }
});

test('FR-301.1 the package lists the profile check names, and carries no check command and no test file', async () => {
  const box = taskSandbox();
  try {
    box.approveConfig({
      checks: {
        unit: {
          run: 'npm test -- --json',
          setup: 'npm ci',
          proves: 'the unit tests pass',
          report: 'junit',
          files: ['test/**'],
        },
      },
      profiles: {
        standard: { checks: ['unit'], owner_review: true, allowed_paths: ['src/**', 'docs/**'] },
        narrow: { checks: [], owner_review: false, allowed_paths: ['src/core/**'] },
        open: { checks: [], owner_review: false },
      },
    });
    const task = await box.create();
    const built = packageOf(box, task.key);

    assert.deepEqual(built.core.profile, {
      name: 'standard',
      owner_review: true,
      checks: [{ name: 'unit', proves: 'the unit tests pass', report: 'junit' }],
    });

    const serialized = JSON.stringify(built);
    for (const notIncluded of [
      'npm test -- --json',
      'npm ci',
      'test/**',
      '"run"',
      '"setup"',
      '"files"',
      '"timeout_seconds"',
      '"env"',
    ]) {
      assert.equal(serialized.includes(notIncluded), false, `the package must not carry ${notIncluded}`);
    }
  } finally {
    box.close();
  }
});

test('FR-301.2 the package tells an agent not to push or merge and that allowed paths are checked after submission', async () => {
  const box = taskSandbox();
  try {
    const task = await box.create();
    const built = packageOf(box, task.key);
    assert.equal(built.core.rules_for_agents, RULES_FOR_AGENTS);
    assert.match(built.core.rules_for_agents, /do not push or merge/i);
    assert.match(built.core.rules_for_agents, /allowed paths are checked after submission/i);
  } finally {
    box.close();
  }
});

test('FR-302.1 Nova stores every input of the package and its core hash', async () => {
  const box = taskSandbox();
  try {
    const task = await box.create();
    const built = packageOf(box, task.key);

    const rows = packageRows(box, task.id);
    assert.equal(rows.length, 1, 'one package row per claim');
    const row = rows[0];
    assert.ok(row !== undefined);
    assert.equal(row['core_hash'], built.core_hash);

    const stored = Buffer.from(createBlobStore(box.blobsRoot).get(String(row['blob']))).toString('utf8');
    const core = JSON.parse(stored) as Record<string, unknown>;
    assert.deepEqual(Object.keys(core).sort(), [
      'config_digest',
      'last_failure',
      'profile',
      'requirements',
      'rules_for_agents',
      'task',
    ]);
    assert.deepEqual(core, JSON.parse(JSON.stringify(built.core)));
    assert.equal(canonicalHash(core), built.core_hash, 'the hash covers the stored inputs, as canonical JSON');
  } finally {
    box.close();
  }
});

test('FR-302.2 the core hash recomputed from the stored inputs equals the stored hash, whatever the working copy now holds', async () => {
  const box = taskSandbox();
  try {
    const task = await box.create();
    const claimed = claimNow(box, task.key);
    const [row] = packageRows(box, task.id);
    assert.ok(row !== undefined);

    const recomputed = latestPackage(box.db, box.env, task.id);
    assert.ok(recomputed !== undefined);
    assert.equal(recomputed.core_hash, String(row['core_hash']));
    assert.equal(recomputed.core_hash, canonicalHash(recomputed.core));

    // The owner edits the working copy after the approval; what binds, and what the package
    // was built from, is still the approved bytes in the store.
    box.write(SPEC_PATH, EDITED_WORKING_COPY);
    const again = taskContext(box.db, {
      key: task.key,
      lease_id: claimed.lease_id,
      now: new Date(box.now.getTime() + HOUR),
      env: box.env,
    });
    assert.equal(again.core_hash, claimed.package.core_hash, 'unchanged inputs give the same core hash');
    assert.equal(again.core.requirements[0]?.text, 'Source: an owner note');
    assert.deepEqual(
      again.core.requirements[0]?.acs.map((ac) => ac.text),
      ['WHEN Nova reads a spec folder, it SHALL list every requirement.'],
    );
    assert.deepEqual(
      again.core.requirements.map((requirement) => requirement.id),
      ['FR-101'],
      'the unapproved file is not a source of requirements',
    );
  } finally {
    box.close();
  }
});

test('FR-204.1 a note is in the next context package, and notes are outside the core hash', async () => {
  const box = taskSandbox();
  try {
    const task = await box.create();
    const claimed = claimNow(box, task.key);

    addNote(box.db, {
      key: task.key,
      lease_id: claimed.lease_id,
      text: 'the parser is half done',
      now: box.now,
      env: box.env,
    });
    addNote(box.db, { key: task.key, text: 'an owner remark', now: box.now, env: box.env });

    const next = taskContext(box.db, {
      key: task.key,
      lease_id: claimed.lease_id,
      now: new Date(box.now.getTime() + HOUR),
      env: box.env,
    });

    assert.deepEqual(
      next.notes.map((note) => [note.author, note.text]),
      [
        ['agent:claude', 'the parser is half done'],
        ['owner', 'an owner remark'],
      ],
    );
    assert.equal(next.notes[0]?.at, box.now.toISOString());
    assert.equal(next.core_hash, claimed.package.core_hash, 'notes are not part of the core hash');
  } finally {
    box.close();
  }
});

test('a package is built once per claim and found again by its task', async () => {
  const box = taskSandbox();
  try {
    const task = await box.create();
    claimNow(box, task.key);
    const stored = latestPackage(box.db, box.env, task.id);
    assert.ok(stored !== undefined);
    assert.equal(packageRows(box, task.id).length, 1);

    const other = await box.create({ objective: 'another objective' });
    assert.equal(latestPackage(box.db, box.env, other.id), undefined, 'a task that was never claimed has no package');
  } finally {
    box.close();
  }
});

test('a config edited without being approved never reaches a package', async () => {
  const box = taskSandbox();
  try {
    box.write(
      'nova.yaml',
      configText({
        profiles: {
          standard: { checks: [], owner_review: true, allowed_paths: ['src/**', 'docs/**'] },
          narrow: { checks: [], owner_review: false, allowed_paths: ['src/core/**'] },
          open: { checks: [], owner_review: false },
        },
      }),
    );
    const task = await box.create();
    const built = packageOf(box, task.key);
    assert.equal(built.core.profile.owner_review, false, 'the approved profile binds, not the file on disk');
  } finally {
    box.close();
  }
});

test('FR-301.1 a claim is refused when a cited requirement has no approved text any more', async () => {
  const box = taskSandbox();
  try {
    approveSpecText(box, SPEC_PATH, TWO_REQUIREMENTS);
    const task = await box.create({ req_ids: ['FR-101', 'FR-102'] });
    // A later approval declares only one of the two the task cites.
    approveSpecText(box, SPEC_PATH, ONE_REQUIREMENT);

    assert.throws(
      () => claimNow(box, task.key),
      (error: unknown) => {
        const failure = error as { exitCode?: number; message?: string; hint?: string };
        assert.equal(failure.exitCode, 4);
        assert.match(failure.message ?? '', /FR-102/, 'the refusal names the id with no approved text');
        assert.doesNotMatch(failure.message ?? '', /FR-101/, 'and not the ids that are still approved');
        assert.match(failure.hint ?? '', /approve|new task/i, 'the refusal says what to do about it');
        return true;
      },
    );

    const untouched = loadTask(box.db, task.key);
    assert.equal(untouched.state, 'READY', 'a refused claim leaves the state as it was');
    assert.equal(untouched.lease_id, null, 'no lease was granted');
    assert.equal(untouched.lease_holder, null);
    assert.equal(untouched.lease_expires_at, null);
    assert.equal(packageRows(box, task.id).length, 0, 'and no package was stored');
    assert.equal(
      Number(
        (box.db
          .prepare("SELECT COUNT(*) AS total FROM events WHERE subject = ? AND type = 'task.transition'")
          .get(task.key) as { total?: number }).total ?? 0,
      ),
      2,
      'and no transition was recorded',
    );

    // The id it does cite is enough once the task cites nothing else: a task created for the
    // requirement that still binds can be claimed.
    const smaller = await box.create({ objective: 'the other task', req_ids: ['FR-101'] });
    const claimed = claimNow(box, smaller.key);
    assert.deepEqual(
      claimed.package.core.requirements.map((requirement) => requirement.id),
      ['FR-101'],
    );
  } finally {
    box.close();
  }
});
