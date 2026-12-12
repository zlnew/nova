import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { sha256Hex } from '../../src/core/canonical.ts';
import { renderFacts } from '../../src/decisions/render.ts';
import {
  approvedRequirements,
  approvedVersionOf,
  showSpec,
  specDraftChanges,
  specList,
  versionsOf,
} from '../../src/specs/approved.ts';
import { parseSpec } from '../../src/specs/parse.ts';
import {
  SPEC_PATH,
  approveConfig,
  approveSpec,
  commit,
  isRefused,
  kinds,
  prepareSpec,
  row,
  specSandbox,
} from './helpers.ts';

const V1 = `---
id: app-v1
type: spec
phase: 1
---

# App requirements

### FR-101 Read requirements from files · business-rule
Source: an owner note
- FR-101.1 WHEN Nova reads a spec folder, it SHALL list every requirement. Verify: auto
- FR-101.2 IF two requirements share an id, Nova SHALL refuse. Verify: check:unit
`;

const V2 = `---
id: app-v1
type: spec
phase: 1
---

# App requirements

### FR-101 Read requirements from files · business-rule
Source: an owner note, reworded
- FR-101.1 WHEN Nova reads a spec folder, it SHALL list every requirement and AC. Verify: auto
- FR-101.2 IF two requirements share an id, Nova SHALL refuse and name both. Verify: check:unit

### FR-102 Approve a version
- FR-102.1 Nova SHALL store the sha256 of what it approved. Verify: auto
`;

test('FR-102.1 an approval stores the digest and the bytes, and supersedes the version before it', () => {
  const box = specSandbox();
  try {
    approveConfig(box);
    box.write(SPEC_PATH, V1);
    const first = approveSpec(box, SPEC_PATH);

    const digest = sha256Hex(V1);
    const version = row(box.db, 'SELECT * FROM spec_versions WHERE path = ?', SPEC_PATH);
    assert.equal(version['digest'], digest);
    assert.equal(version['blob'], digest, 'the row keeps the sha256, not the bytes');
    assert.equal(version['status'], 'approved');
    assert.equal(version['decision_id'], first.decision_id);
    const filed = join(box.blobsRoot, 'sha256', digest.slice(0, 2), digest);
    assert.equal(existsSync(filed), true, `the bytes are filed at ${filed}`);
    assert.equal(readFileSync(filed, 'utf8'), V1);

    // The requirements and ACs the version declares are recorded with it.
    const requirement = row(box.db, 'SELECT * FROM requirements WHERE spec_version_id = ?', String(version['id']));
    assert.equal(requirement['req_id'], 'FR-101');
    assert.equal(requirement['title'], 'Read requirements from files');
    assert.equal(requirement['domain'], 'business-rule');
    assert.equal(requirement['phase'], 1);
    assert.equal(requirement['text'], 'Source: an owner note');
    const criteria = box.db
      .prepare('SELECT ac_id, verify_json FROM acs WHERE spec_version_id = ? ORDER BY rowid')
      .all(String(version['id'])) as Array<Record<string, unknown>>;
    assert.deepEqual(
      criteria.map((ac) => [ac['ac_id'], JSON.parse(String(ac['verify_json']))]),
      [
        ['FR-101.1', ['auto']],
        ['FR-101.2', ['check:unit']],
      ],
    );

    const event = row(box.db, "SELECT * FROM events WHERE type = 'spec.approved' ORDER BY seq DESC LIMIT 1");
    assert.equal(event['actor'], 'owner');
    assert.equal(event['route'], 'terminal');
    assert.equal(event['subject'], SPEC_PATH);
    assert.equal(JSON.parse(String(event['data_json']))['digest'], digest);

    // Approving again supersedes the version that bound before; exactly one version binds.
    box.write(SPEC_PATH, V2);
    approveSpec(box, SPEC_PATH);
    const versions = versionsOf(box.db, box.repoId, SPEC_PATH);
    assert.deepEqual(
      versions.map((candidate) => [candidate.digest, candidate.status]),
      [
        [sha256Hex(V1), 'superseded'],
        [sha256Hex(V2), 'approved'],
      ],
    );
    assert.equal(approvedVersionOf(box.db, box.repoId, SPEC_PATH)?.digest, sha256Hex(V2));
  } finally {
    box.close();
  }
});

test('FR-102.2 an approval shows the diff from the previously approved version', () => {
  const box = specSandbox();
  try {
    approveConfig(box);
    box.write(SPEC_PATH, V1);
    approveSpec(box, SPEC_PATH);
    box.write(SPEC_PATH, V2);

    const challenge = prepareSpec(box, SPEC_PATH);
    const facts = challenge.shown.facts;
    assert.equal(facts['repo'], 'acme/app');
    assert.equal(facts['path'], SPEC_PATH);
    assert.equal(facts['new_digest'], sha256Hex(V2));
    assert.equal(facts['previous_digest'], sha256Hex(V1));
    assert.ok(!('no_test' in facts), 'a spec where every criterion has a pointer carries no notice');

    const diff = String(facts['diff']);
    assert.match(diff, new RegExp(`^--- ${SPEC_PATH} \\(approved ${sha256Hex(V1).slice(0, 8)}\\)$`, 'm'));
    assert.match(diff, new RegExp(`^\\+\\+\\+ ${SPEC_PATH} \\(working copy ${sha256Hex(V2).slice(0, 8)}\\)$`, 'm'));
    assert.match(diff, /^-Source: an owner note$/m);
    assert.match(diff, /^\+Source: an owner note, reworded$/m);
    assert.match(diff, /^\+### FR-102 Approve a version$/m);

    // The terminal view carries the same diff, so the owner reads it before typing the digest.
    assert.ok(renderFacts(challenge.shown).includes('-Source: an owner note'), 'the diff is shown line by line');
    assert.ok(renderFacts(challenge.shown).includes('+### FR-102 Approve a version'));

    commit(kinds(), box, challenge);
    assert.equal(approvedVersionOf(box.db, box.repoId, SPEC_PATH)?.digest, sha256Hex(V2));
  } finally {
    box.close();
  }
});

test('FR-102.3 an approved version is served by path and digest after the file changed', () => {
  const box = specSandbox();
  try {
    approveConfig(box);
    box.write(SPEC_PATH, V1);
    approveSpec(box, SPEC_PATH);
    box.write(SPEC_PATH, V2);
    approveSpec(box, SPEC_PATH);

    // The version that binds now, and the one before it, are both still there.
    assert.equal(showSpec(box.db, box.env, box.repoId, SPEC_PATH).bytes, V2);
    const older = showSpec(box.db, box.env, box.repoId, SPEC_PATH, sha256Hex(V1));
    assert.equal(older.bytes, V1);
    assert.equal(older.status, 'superseded');
    assert.equal(showSpec(box.db, box.env, box.repoId, SPEC_PATH, sha256Hex(V1).slice(0, 8)).bytes, V1);

    // The working copy is rewritten and then removed: the approved bytes do not move.
    box.write(SPEC_PATH, '# rewritten\n');
    assert.equal(showSpec(box.db, box.env, box.repoId, SPEC_PATH, sha256Hex(V1)).bytes, V1);
    assert.equal(showSpec(box.db, box.env, box.repoId, SPEC_PATH).bytes, V2);
    box.write(SPEC_PATH, null);
    assert.equal(showSpec(box.db, box.env, box.repoId, SPEC_PATH, sha256Hex(V1)).bytes, V1);

    // A digest no version has is not found, not a guess.
    assert.throws(
      () => showSpec(box.db, box.env, box.repoId, SPEC_PATH, sha256Hex('nothing')),
      (error: unknown) => (error as { exitCode?: number }).exitCode === 3,
    );
  } finally {
    box.close();
  }
});

test('FR-101.2 an id another file of the project already declares is refused, naming both places', () => {
  const box = specSandbox();
  try {
    approveConfig(box);
    box.write(SPEC_PATH, V1);
    approveSpec(box, SPEC_PATH);

    // The same requirement id in another file of the same project.
    box.write(
      'docs/specs/decisions.md',
      '### FR-101 A second declaration\n- FR-101.5 One. Verify: auto\n',
    );
    assert.throws(
      () => prepareSpec(box, 'docs/specs/decisions.md'),
      (error: unknown) =>
        isRefused(error) &&
        /line 1: requirement id FR-101 is already declared in docs\/specs\/requirements.md line 9/.test(String((error as Error).message)),
    );

    // An AC id another file declares, reported at the AC's own line.
    box.write('docs/specs/decisions.md', '### FR-200 Other\n- FR-101.1 One. Verify: auto\n');
    assert.throws(
      () => prepareSpec(box, 'docs/specs/decisions.md'),
      (error: unknown) =>
        isRefused(error) &&
        /line 2: AC id FR-101.1 is already declared in docs\/specs\/requirements.md line 11/.test(String((error as Error).message)),
    );

    // Ids are unique per project, so another repo of the project counts too.
    seedApprovedSpec(box, 'ordinal', 'docs/specs/other.md', '### FR-777 Elsewhere\n- FR-777.1 Nine. Verify: auto\n');
    box.write('docs/specs/decisions.md', '### FR-777 A third declaration\n- FR-777.1 One. Verify: auto\n');
    assert.throws(
      () => prepareSpec(box, 'docs/specs/decisions.md'),
      (error: unknown) =>
        isRefused(error) &&
        /line 1: requirement id FR-777 is already declared in docs\/specs\/other.md line 1/.test(String((error as Error).message)) &&
        /line 2: AC id FR-777.1 is already declared in docs\/specs\/other.md line 2/.test(String((error as Error).message)),
    );
  } finally {
    box.close();
  }
});

test('FR-101.2 an AC id declared twice is refused even when one of them writes no pointer', () => {
  const box = specSandbox();
  try {
    approveConfig(box);
    box.write(
      SPEC_PATH,
      `### FR-101 Read requirements · product
- FR-101.1 WHEN Nova reads a file, it SHALL list it. Verify: auto
- FR-101.1 Nova SHALL not appear twice.
`,
    );
    assert.throws(
      () => prepareSpec(box, SPEC_PATH),
      (error: unknown) =>
        isRefused(error) &&
        /line 3: AC id FR-101\.1 is already declared at line 2/.test(String((error as Error).message)),
    );
    assert.equal(versionsOf(box.db, box.repoId).length, 0, 'a refused approval records nothing');
  } finally {
    box.close();
  }
});

test('FR-101.3 an AC whose Verify marker is in another form is refused, so no check name escapes the check', () => {
  const box = specSandbox();
  try {
    approveConfig(box);
    box.write(SPEC_PATH, '### FR-101 Read requirements · product\n- FR-101.1 One. **Verify:** check:missing\n');
    assert.throws(
      () => prepareSpec(box, SPEC_PATH),
      (error: unknown) =>
        isRefused(error) &&
        /line 2: AC FR-101\.1 has a Verify marker that is not written `Verify: <pointer>`/.test(
          String((error as Error).message),
        ),
    );
    assert.equal(versionsOf(box.db, box.repoId).length, 0, 'a refused approval records nothing');
  } finally {
    box.close();
  }
});

test('FR-101.3 an AC with no Verify pointer, or an empty one, is approved and stored with none', () => {
  const box = specSandbox();
  try {
    approveConfig(box);
    box.write(
      SPEC_PATH,
      `### FR-101 Read requirements · product
- FR-101.1 WHEN Nova reads a file, it SHALL list it.
- FR-101.2 IF the owner asked, Nova SHALL show it. Verify:
- FR-101.3 Nova SHALL do the third thing. Verify: check:unit
`,
    );
    const prepared = prepareSpec(box, SPEC_PATH);
    // The criteria it approves with no pointer are said out loud, before the digest is typed,
    // so a marker the reader did not recognise costs the owner nothing silently.
    assert.deepEqual(prepared.shown.facts['no_test'], ['FR-101.1 (line 2)', 'FR-101.2 (line 3)']);
    assert.ok(
      renderFacts(prepared.shown).includes('no_test[0]: FR-101.1 (line 2)'),
      'the notice is part of what the owner is shown',
    );
    commit(kinds(), box, prepared);

    const stored = box.db
      .prepare("SELECT ac_id, verify_json FROM acs WHERE req_id = 'FR-101' ORDER BY ac_id")
      .all() as Array<Record<string, unknown>>;
    assert.deepEqual(
      stored.map((entry) => [entry['ac_id'], entry['verify_json']]),
      [
        ['FR-101.1', '[]'],
        ['FR-101.2', '[]'],
        ['FR-101.3', '["check:unit"]'],
      ],
      'a criterion that writes no pointer is stored with an empty list',
    );

    // One pointer-less criterion does not keep the ones beside it out, and a row that holds no
    // pointer reads back as no pointer rather than as a row that cannot be read.
    const carried = approvedRequirements(box.db, box.repoId, ['FR-101']);
    assert.deepEqual(
      carried.flatMap((requirement) => requirement.acs.map((ac) => [ac.id, ac.text, ac.verify])),
      [
        ['FR-101.1', 'WHEN Nova reads a file, it SHALL list it.', ''],
        ['FR-101.2', 'IF the owner asked, Nova SHALL show it.', ''],
        ['FR-101.3', 'Nova SHALL do the third thing.', 'check:unit'],
      ],
    );
  } finally {
    box.close();
  }
});

test('FR-101.3 an AC naming a check the approved nova.yaml does not declare is refused and listed', () => {
  const box = specSandbox();
  try {
    approveConfig(box);
    box.write(
      SPEC_PATH,
      `### FR-101 Read requirements · product
- FR-101.1 WHEN Nova reads a file, it SHALL list it.
- FR-101.2 IF something else, Nova SHALL refuse. Verify: check:missing
- FR-101.3 Nova SHALL do the third thing. Verify: check:unit
`,
    );
    assert.throws(
      () => prepareSpec(box, SPEC_PATH),
      (error: unknown) =>
        isRefused(error) &&
        /line 3: AC FR-101\.2 names the check "missing", which the approved nova\.yaml does not declare/.test(
          String((error as Error).message),
        ) &&
        // A criterion with no pointer is not a refusal any more, so it is not named here.
        !/FR-101\.1/.test(String((error as Error).message)) &&
        !/FR-101\.3/.test(String((error as Error).message)),
    );
    assert.equal(versionsOf(box.db, box.repoId).length, 0, 'a refused approval records nothing');
  } finally {
    box.close();
  }
});

test('a check name only the object prototype has is not a declared check', () => {
  const box = specSandbox();
  try {
    approveConfig(box);
    box.write(SPEC_PATH, '### FR-101 Read requirements · product\n- FR-101.1 One. Verify: check:constructor\n');
    assert.throws(
      () => prepareSpec(box, SPEC_PATH),
      (error: unknown) =>
        isRefused(error) && /names the check "constructor", which the approved nova\.yaml does not declare/.test(String((error as Error).message)),
    );
  } finally {
    box.close();
  }
});

test('FR-103.1 the requirements a package carries come from the approved version, never the working copy', () => {
  const box = specSandbox();
  try {
    approveConfig(box);
    box.write(SPEC_PATH, V1);
    approveSpec(box, SPEC_PATH);
    box.write(SPEC_PATH, V2);

    const requirements = approvedRequirements(box.db, box.repoId);
    assert.deepEqual(
      requirements.map((requirement) => requirement.id),
      ['FR-101'],
      'the working copy adds FR-102 and it does not appear',
    );
    const [first] = requirements;
    assert.equal(first?.text, 'Source: an owner note', 'the approved text, not the reworded one');
    assert.equal(first?.spec_path, SPEC_PATH);
    assert.equal(first?.spec_digest, sha256Hex(V1));
    assert.deepEqual(
      first?.acs.map((ac) => [ac.id, ac.text, ac.verify]),
      [
        ['FR-101.1', 'WHEN Nova reads a spec folder, it SHALL list every requirement.', 'auto'],
        ['FR-101.2', 'IF two requirements share an id, Nova SHALL refuse.', 'check:unit'],
      ],
    );

    // After approving the draft, the package carries what was approved then.
    approveSpec(box, SPEC_PATH);
    assert.deepEqual(
      approvedRequirements(box.db, box.repoId).map((requirement) => [requirement.id, requirement.spec_digest]),
      [
        ['FR-101', sha256Hex(V2)],
        ['FR-102', sha256Hex(V2)],
      ],
    );
  } finally {
    box.close();
  }
});

test('FR-103.2 a spec file that moved since its approval is listed as draft changes', () => {
  const box = specSandbox();
  try {
    approveConfig(box);
    box.write(SPEC_PATH, V1);
    approveSpec(box, SPEC_PATH);
    assert.deepEqual(specDraftChanges(box.db, box.env, box.repoId), [], 'the approved version is the working copy');

    box.write(SPEC_PATH, V2);
    assert.deepEqual(specDraftChanges(box.db, box.env, box.repoId), [
      {
        kind: 'draft changes',
        repo_id: box.repoId,
        repo: 'acme/app',
        path: SPEC_PATH,
        approved_digest: sha256Hex(V1),
        working_digest: sha256Hex(V2),
      },
    ]);

    // A file the config lists that was never approved is a draft too: nothing about it binds.
    box.write('docs/specs/decisions.md', '### FR-200 Drafted\n- FR-200.1 One. Verify: auto\n');
    assert.deepEqual(
      specDraftChanges(box.db, box.env, box.repoId).map((draft) => [draft.path, draft.approved_digest]),
      [
        ['docs/specs/decisions.md', null],
        [SPEC_PATH, sha256Hex(V1)],
      ],
    );

    approveSpec(box, SPEC_PATH);
    assert.deepEqual(
      specDraftChanges(box.db, box.env, box.repoId).map((draft) => draft.path),
      ['docs/specs/decisions.md'],
    );
  } finally {
    box.close();
  }
});

test('a path the approved nova.yaml does not list cannot be approved', () => {
  const box = specSandbox();
  try {
    approveConfig(box);
    box.write('notes/why.md', '### FR-101 One\n- FR-101.1 One. Verify: auto\n');
    assert.throws(
      () => prepareSpec(box, 'notes/why.md'),
      (error: unknown) => isRefused(error) && /is not one of the spec files/.test(String((error as Error).message)),
    );
    assert.throws(
      () => prepareSpec(box, '../outside.md'),
      (error: unknown) => isRefused(error) && /outside the repo/.test(String((error as Error).message)),
    );
  } finally {
    box.close();
  }
});

test('a spec file that moves between the challenge and the commit is refused', () => {
  const box = specSandbox();
  try {
    approveConfig(box);
    box.write(SPEC_PATH, V1);
    const challenge = prepareSpec(box, SPEC_PATH);
    box.write(SPEC_PATH, V2);
    assert.throws(
      () => commit(kinds(), box, challenge),
      (error: unknown) => (error as { exitCode?: number }).exitCode === 6,
    );
    assert.equal(versionsOf(box.db, box.repoId).length, 0);
  } finally {
    box.close();
  }
});

/** A second repo of the same project with one approved version of a file, rows written directly. */
function seedApprovedSpec(box: ReturnType<typeof specSandbox>, name: string, path: string, text: string): void {
  const at = '2026-12-05T00:00:00.000Z';
  const repoId = `RP-${name}`;
  box.db
    .prepare(
      `INSERT INTO repos (id, project_id, local_path, gh_owner, gh_name, remote_url, account, git_identity,
                          rights_json, access, access_cause, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      repoId,
      box.projectId,
      join(box.root, name),
      'acme',
      name,
      `git@github.com:acme/${name}.git`,
      'octocat',
      'octocat <octocat@example.com>',
      '{}',
      'ok',
      null,
      'active',
      at,
    );
  const digest = sha256Hex(text);
  box.env.blobs?.put(Buffer.from(text, 'utf8'));
  box.db
    .prepare('INSERT INTO decisions (id, kind, subject, route, shown_digest, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(`DC-${name}`, 'spec.approve', repoId, 'terminal', '00000000', null, at);
  box.db
    .prepare(
      `INSERT INTO spec_versions (id, repo_id, path, digest, blob, status, decision_id, created_at)
       VALUES (?, ?, ?, ?, ?, 'approved', ?, ?)`,
    )
    .run(`SV-${name}`, repoId, path, digest, digest, `DC-${name}`, at);
  for (const requirement of parseSpec(text).requirements) {
    box.db
      .prepare('INSERT INTO requirements (spec_version_id, req_id, title, domain, phase, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(`SV-${name}`, requirement.id, requirement.title, requirement.domain, requirement.phase, requirement.text, at);
    for (const ac of requirement.acs) {
      box.db
        .prepare('INSERT INTO acs (spec_version_id, ac_id, req_id, text, verify_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(`SV-${name}`, ac.id, ac.requirement, ac.text, JSON.stringify(ac.verify), at);
    }
  }
}

test('a spec file that is a symbolic link is neither listed nor approved', () => {
  const box = specSandbox();
  try {
    approveConfig(box);
    writeFileSync(join(box.clone, 'outside.md'), '### FR-101 Outside\n- FR-101.1 One. Verify: auto\n');
    mkdirSync(join(box.clone, 'docs/specs'), { recursive: true });
    symlinkSync(join(box.clone, 'outside.md'), join(box.clone, SPEC_PATH));

    // The folder is walked over real files only, so a link is not a spec file at all.
    assert.deepEqual(specList(box.db, box.env, box.repoId).files, []);
    assert.throws(
      () => prepareSpec(box, SPEC_PATH),
      (error: unknown) => isRefused(error) && /symbolic link/.test(String((error as Error).message)),
    );
    assert.equal(versionsOf(box.db, box.repoId).length, 0);
  } finally {
    box.close();
  }
});

test('a spec file that is not valid UTF-8 is refused, and nothing is stored', () => {
  const box = specSandbox();
  try {
    approveConfig(box);
    box.writeBytes(
      SPEC_PATH,
      Buffer.concat([
        Buffer.from('### FR-101 One\n# ', 'utf8'),
        Buffer.from([0xff, 0xfe]),
        Buffer.from('\n- FR-101.1 One. Verify: auto\n', 'utf8'),
      ]),
    );
    assert.throws(
      () => prepareSpec(box, SPEC_PATH),
      (error: unknown) => isRefused(error) && /not valid UTF-8/.test(String((error as Error).message)),
    );
    assert.equal(versionsOf(box.db, box.repoId).length, 0);
  } finally {
    box.close();
  }
});

test('FR-102.3 a version whose bytes were approved more than once is served by its full digest', () => {
  const box = specSandbox();
  try {
    approveConfig(box);
    box.write(SPEC_PATH, V1);
    approveSpec(box, SPEC_PATH);
    box.write(SPEC_PATH, V2);
    approveSpec(box, SPEC_PATH);
    box.write(SPEC_PATH, V1);
    approveSpec(box, SPEC_PATH);

    // The same bytes approved twice are one version of the file, not two to choose between.
    const shown = showSpec(box.db, box.env, box.repoId, SPEC_PATH, sha256Hex(V1));
    assert.equal(shown.bytes, V1);
    assert.equal(shown.status, 'approved');
    assert.equal(showSpec(box.db, box.env, box.repoId, SPEC_PATH, sha256Hex(V1).slice(0, 8)).bytes, V1);
    assert.equal(showSpec(box.db, box.env, box.repoId, SPEC_PATH, sha256Hex(V2)).bytes, V2);
  } finally {
    box.close();
  }
});

test('a digest prefix that names more than one version is refused', () => {
  const box = specSandbox();
  try {
    approveConfig(box);
    // Two versions whose digests share their first eight characters cannot be told apart.
    for (const [index, digest] of [`${'a'.repeat(63)}1`, `${'a'.repeat(63)}2`].entries()) {
      const at = `2026-12-0${index + 1}T00:00:00.000Z`;
      box.db
        .prepare('INSERT INTO decisions (id, kind, subject, route, shown_digest, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(`DC-v${index}`, 'spec.approve', box.repoId, 'terminal', '00000000', null, at);
      box.db
        .prepare(
          `INSERT INTO spec_versions (id, repo_id, path, digest, blob, status, decision_id, created_at)
           VALUES (?, ?, ?, ?, ?, 'approved', ?, ?)`,
        )
        .run(`SV-v${index}`, box.repoId, SPEC_PATH, digest, digest, `DC-v${index}`, at);
    }
    assert.throws(
      () => showSpec(box.db, box.env, box.repoId, SPEC_PATH, 'aaaaaaaa'),
      (error: unknown) => isRefused(error) && /more than one version/.test(String((error as Error).message)),
    );
  } finally {
    box.close();
  }
});
