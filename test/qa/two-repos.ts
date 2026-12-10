import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { configApproveKind } from '../../src/config/kind.ts';
import { CONFIG_APPROVE_KIND } from '../../src/config/names.ts';
import { commitDecision, prepareDecision } from '../../src/decisions/challenge.ts';
import { createDecisionKinds } from '../../src/decisions/kinds.ts';
import { specApproveKind } from '../../src/specs/kind.ts';
import { SPEC_APPROVE_KIND } from '../../src/specs/names.ts';
import { createBlobStore } from '../../src/store/blobs.ts';
import { openDatabase } from '../../src/store/db.ts';
import { createTask } from '../../src/tasks/create.ts';
import type { SubmitFixture } from '../submit/fixture.ts';
import { PROJECT_ID, SPEC_PATH, SPEC_TEXT, configText } from '../tasks/helpers.ts';
import { git } from './helpers.ts';

export interface SecondRepo {
  readonly clone: string;
  readonly repoId: string;
  readonly taskKey: string;
}

/** Registers `acme/lib` in a second project beside the fixture's repo, with one check and one ready task. */
export async function addSecondRepo(fixture: SubmitFixture, checkRun: string): Promise<SecondRepo> {
  const { env, box } = fixture;
  const repoId = 'RP0000000000000000000001';
  const bare = join(box.root, 'remotes', 'lib.git');
  const seed = join(box.root, 'seed-lib');
  mkdirSync(seed, { recursive: true });
  git(env, 'init', '--quiet', '--bare', bare);
  git(env, 'init', '--quiet', '-b', 'main', seed);
  writeFileSync(join(seed, 'README.md'), 'lib\n');
  git(env, '-C', seed, 'add', '-A');
  git(env, '-C', seed, 'commit', '--quiet', '--message', 'one');
  git(env, '-C', seed, 'branch', 'feature/one');
  git(env, '-C', seed, 'push', '--quiet', bare, 'main', 'feature/one');
  git(env, '-C', bare, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  const clone = join(box.root, 'clones', 'lib');
  git(env, 'clone', '--quiet', bare, clone);
  git(env, '-C', clone, 'remote', 'set-url', 'origin', 'git@github.com:acme/lib.git');

  const repo = fixture.fake.state.repo({ owner: 'acme', name: 'lib' });
  fixture.fake.state.grant(repo, 'octocat', { admin: true, push: true });

  const db = openDatabase(fixture.database);
  const projectId = 'PJ0000000000000000000001';
  db.prepare(
    `INSERT INTO projects (id, workspace_id, slug, prefix, title, next_seq, created_at)
     SELECT ?, workspace_id, 'lib', 'LIB', title, 1, created_at FROM projects WHERE id = ?`,
  ).run(projectId, PROJECT_ID);
  db.prepare(
    `INSERT INTO repos (id, project_id, local_path, gh_owner, gh_name, remote_url, account, git_identity,
                        rights_json, access, access_cause, status, created_at)
     SELECT ?, ?, ?, gh_owner, 'lib', 'git@github.com:acme/lib.git', account, git_identity,
            rights_json, access, access_cause, status, created_at FROM repos WHERE id = ?`,
  ).run(repoId, projectId, clone, fixture.repoId);

  writeFileSync(
    join(clone, 'nova.yaml'),
    configText({
      checks: { unit: { run: checkRun, timeout_seconds: 60, proves: 'qa', report: 'none' } },
      profiles: {
        standard: { checks: ['unit'], owner_review: false, allowed_paths: ['**'] },
        narrow: { checks: [], owner_review: false, allowed_paths: ['src/**'] },
        open: { checks: [], owner_review: false, allowed_paths: ['**'] },
      },
    }),
  );
  mkdirSync(join(clone, 'docs', 'specs'), { recursive: true });
  writeFileSync(join(clone, SPEC_PATH), SPEC_TEXT);

  const decisions = { blobs: createBlobStore(join(fixture.home, 'blobs')) };
  const kinds = createDecisionKinds([configApproveKind, specApproveKind]);
  const now = new Date();
  for (const [kind, input] of [
    [CONFIG_APPROVE_KIND, undefined],
    [SPEC_APPROVE_KIND, { path: SPEC_PATH }],
  ] as const) {
    const shown = prepareDecision(
      kinds,
      db,
      input === undefined ? { kind, subject: repoId, now } : { kind, subject: repoId, input, now },
      decisions,
    );
    commitDecision(kinds, db, { challenge_id: shown.challenge_id, route: 'terminal', typed: shown.digest, now }, decisions);
  }

  const task = await createTask(db, {
    repo: repoId,
    cwd: clone,
    objective: 'work in the second repo',
    req_ids: ['FR-101'],
    source: 'feature/one',
    target: 'main',
    actor: 'owner',
    route: 'terminal',
    now,
    env: decisions,
    git: { env, timeoutMs: 30_000 },
  });
  db.close();
  return { clone, repoId, taskKey: task.key };
}
