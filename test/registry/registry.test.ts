import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { verifyChain } from '../../src/core/events.ts';
import { parseRemote, resolveGitHubRemote, sshHostname } from '../../src/registry/remote.ts';
import type { ProjectRow, RepoDetail, RepoRow, WorkspaceRow } from '../../src/registry/types.ts';
import { openDatabase } from '../../src/store/db.ts';
import { accessEnv } from '../access/helpers.ts';
import { startFakeGitHub, type FakeGitHub } from '../fake/github.ts';
import { runNova, sandbox, startService, type Sandbox } from '../process/helpers.ts';
import { cloneWithRemote } from './helpers.ts';

interface Envelope<T> {
  ok: boolean;
  data: T;
}

/** The `data` half of a successful `--json` envelope. */
function dataOf<T>(run: { stdout: string }): T {
  const envelope = JSON.parse(run.stdout) as Envelope<T>;
  assert.equal(envelope.ok, true);
  return envelope.data;
}

/** Creates a directory inside the sandbox and returns its path. */
function mkdirOf(box: { path(...segments: string[]): string }, name: string): string {
  const path = box.path(name);
  mkdirSync(path, { recursive: true });
  return path;
}

/** The dashboard account these tests give `gh`, and the token the fake API accepts for it. */
const ACCOUNT = 'alice';
const TOKEN = 'ghp_plantedREGISTRY1';

/**
 * A fake GitHub holding `acme/app` with one account, and the environment a service under
 * test runs with: the fake git, `gh` and `ssh` first on `PATH`, and the API on loopback.
 */
async function appFake(
  box: Sandbox,
  options: { readonly aliases?: Record<string, string> | undefined } = {},
): Promise<{ fake: FakeGitHub; env: Record<string, string> }> {
  const fake = await startFakeGitHub();
  const repo = fake.state.repo({ owner: 'acme', name: 'app' });
  fake.state.account(ACCOUNT, { token: TOKEN });
  fake.state.grant(repo, ACCOUNT, { admin: true, push: true });
  const access = accessEnv(box.root, fake, {
    accounts: { [ACCOUNT]: TOKEN },
    greeting: ACCOUNT,
    ...(options.aliases === undefined ? {} : { aliases: options.aliases }),
  });
  return { fake, env: access.env };
}

function eventTypes(database: string): string[] {
  const db = openDatabase(database);
  try {
    const rows = db.prepare('SELECT type FROM events ORDER BY seq').all() as Array<{ type: string }>;
    return rows.map((row) => String(row.type));
  } finally {
    db.close();
  }
}

test('FR-702.1 a workspace records its folder, a project belongs to one workspace and links repos, and a repo without a GitHub remote is refused', async () => {
  const box = sandbox();
  const { fake, env } = await appFake(box, { aliases: { 'github.office': 'github.com' } });
  const workspaceDir = box.path('personal');
  mkdirSync(workspaceDir);

  try {
    const service = await startService(box.home, { env });
    try {
      const added = await runNova(box.home, ['workspace', 'add', workspaceDir, '--name', 'personal', '--json'], { env });
      assert.equal(added.code, 0, added.stderr);
      const workspace = dataOf<WorkspaceRow>(added);
      assert.equal(workspace.name, 'personal');
      assert.equal(workspace.path, realpathSync(workspaceDir));

      const listed = await runNova(box.home, ['workspace', 'list', '--json'], { env });
      assert.equal(listed.code, 0, listed.stderr);
      assert.deepEqual(dataOf<WorkspaceRow[]>(listed).map((entry) => entry.name), ['personal']);

      // A project belongs to exactly one workspace, and that workspace must exist.
      const noWorkspace = await runNova(box.home, ['project', 'add', 'app', '--json'], { env });
      assert.equal(noWorkspace.code, 2);
      const unknownWorkspace = await runNova(box.home, ['project', 'add', 'app', '--workspace', 'nope', '--json'], { env });
      assert.equal(unknownWorkspace.code, 3);

      const projectRun = await runNova(box.home, ['project', 'add', 'app', '--workspace', 'personal', '--json'], { env });
      assert.equal(projectRun.code, 0, projectRun.stderr);
      const project = dataOf<ProjectRow & { workspace: string }>(projectRun);
      assert.equal(project.slug, 'app');
      assert.equal(project.workspace, 'personal');
      assert.match(project.prefix, /^[A-Z][A-Z0-9]{1,7}$/);

      // The SSH alias is resolved through ssh -G, so this clone is a GitHub repo.
      const clone = cloneWithRemote(box.root, 'app', 'git@github.office:acme/app.git');
      const repoRun = await runNova(
        box.home,
        ['repo', 'add', clone, '--project', 'app', '--account', 'alice', '--json'],
        { env },
      );
      assert.equal(repoRun.code, 0, repoRun.stderr);
      const detail = dataOf<RepoDetail>(repoRun);
      assert.equal(detail.repo.gh_owner, 'acme');
      assert.equal(detail.repo.gh_name, 'app');
      assert.equal(detail.repo.remote_url, 'git@github.office:acme/app.git');
      assert.equal(detail.repo.local_path, realpathSync(clone));
      assert.equal(detail.repo.account, 'alice');
      assert.equal(detail.repo.status, 'inactive');
      assert.equal(detail.project.slug, 'app');
      assert.equal(detail.workspace.name, 'personal');

      // A different API account makes the repo inactive until its config is approved again.
      const changed = await runNova(box.home, ['repo', 'account', detail.repo.id, 'bob', '--json'], { env });
      assert.equal(changed.code, 0, changed.stderr);
      assert.equal(dataOf<RepoRow>(changed).account, 'bob');
      assert.equal(dataOf<RepoRow>(changed).status, 'inactive');

      // A folder that is not a git clone is refused.
      const plain = box.path('plain');
      mkdirSync(plain);
      const notGit = await runNova(box.home, ['repo', 'add', plain, '--project', 'app', '--json'], { env });
      assert.equal(notGit.code, 4);
      assert.match(notGit.stderr, /origin/i);

      // A clone whose remote is a local path has no GitHub remote.
      const localClone = cloneWithRemote(box.root, 'local', join(box.root, 'remotes', 'local.git'));
      const localRemote = await runNova(box.home, ['repo', 'add', localClone, '--project', 'app', '--json'], { env });
      assert.equal(localRemote.code, 4);
      assert.match(localRemote.stderr, /GitHub/);

      // A clone on another host has no GitHub remote either.
      const foreignClone = cloneWithRemote(box.root, 'foreign', 'https://gitlab.example/acme/app.git');
      const foreign = await runNova(box.home, ['repo', 'add', foreignClone, '--project', 'app', '--json'], { env });
      assert.equal(foreign.code, 4);
      assert.match(foreign.stderr, /GitHub/);

      // A workspace holding projects cannot be removed.
      const remove = await runNova(box.home, ['workspace', 'remove', 'personal', '--json'], { env });
      assert.equal(remove.code, 4);
      assert.match(remove.stderr, /project/i);

      const repos = await runNova(box.home, ['repo', 'list', '--json'], { env });
      assert.equal(repos.code, 0, repos.stderr);
      assert.equal(dataOf<RepoRow[]>(repos).length, 1, 'a refused repo is not recorded');
    } finally {
      await service.stop();
    }

    // Each change and its event committed together, and every refused registration left none.
    assert.deepEqual(eventTypes(join(box.home, 'nova.db')), [
      'workspace.added',
      'project.added',
      'repo.added',
      'repo.account_changed',
    ]);
    const db = openDatabase(join(box.home, 'nova.db'));
    try {
      assert.equal(verifyChain(db).ok, true);
    } finally {
      db.close();
    }
  } finally {
    await fake.close();
    box.dispose();
  }
});

test('FR-702.2 the CLI inside a registered repo resolves its workspace, project and repo from the current folder', async () => {
  const box = sandbox();
  const { fake, env } = await appFake(box);
  const workspaceDir = box.path('personal');
  mkdirSync(workspaceDir);
  const clone = cloneWithRemote(box.root, 'app', 'https://github.com/acme/app.git');
  const nested = join(clone, 'src', 'deep');
  mkdirSync(nested, { recursive: true });

  try {
    const service = await startService(box.home, { env });
    try {
      assert.equal((await runNova(box.home, ['workspace', 'add', workspaceDir, '--name', 'personal'], { env })).code, 0);
      assert.equal((await runNova(box.home, ['project', 'add', 'app', '--workspace', 'personal'], { env })).code, 0);
      const added = await runNova(box.home, ['repo', 'add', clone, '--project', 'app', '--json'], { env });
      assert.equal(added.code, 0, added.stderr);
      const repoId = dataOf<RepoDetail>(added).repo.id;

      const shown = await runNova(box.home, ['repo', 'show', '--json'], { cwd: nested, env });
      assert.equal(shown.code, 0, shown.stderr);
      const detail = dataOf<RepoDetail>(shown);
      assert.equal(detail.repo.id, repoId);
      assert.equal(detail.project.slug, 'app');
      assert.equal(detail.workspace.name, 'personal');

      const human = await runNova(box.home, ['repo', 'show'], { cwd: clone, env });
      assert.equal(human.code, 0, human.stderr);
      assert.match(human.stdout, /project:\s+app/);
      assert.match(human.stdout, /workspace:\s+personal/);

      const outside = await runNova(box.home, ['repo', 'show', '--json'], { cwd: mkdirOf(box, 'outside'), env });
      assert.equal(outside.code, 3);
    } finally {
      await service.stop();
    }
  } finally {
    await fake.close();
    box.dispose();
  }
});

test('FR-702.3 nova init writes a starter nova.yaml with a default profile and no rules', async () => {
  const box = sandbox();
  const repoDir = box.path('repo');
  mkdirSync(repoDir);

  try {
    const first = await runNova(box.home, ['init', '--json'], { cwd: repoDir });
    assert.equal(first.code, 0, first.stderr);
    assert.equal(dataOf<{ path: string }>(first).path, join(repoDir, 'nova.yaml'));

    const text = readFileSync(join(repoDir, 'nova.yaml'), 'utf8');
    assert.match(text, /^version: 1$/m);
    assert.match(text, /^default_profile: standard$/m);
    assert.match(text, /^rules: \[\]$/m);
    assert.match(text, /^ {2}standard:$/m);
    assert.match(text, /^ {4}checks: \[\]$/m);
    assert.doesNotMatch(text, /rules:\s*\n\s+- /);

    const second = await runNova(box.home, ['init', '--json'], { cwd: repoDir });
    assert.equal(second.code, 4);
    assert.equal(readFileSync(join(repoDir, 'nova.yaml'), 'utf8'), text, 'an existing nova.yaml is left alone');
  } finally {
    box.dispose();
  }
});

test('FR-702.1 the GitHub remote forms are accepted and an SSH alias is resolved through ssh -G', async () => {
  assert.deepEqual(parseRemote('git@github.com:acme/app.git'), {
    kind: 'ssh',
    host: 'github.com',
    owner: 'acme',
    name: 'app',
  });
  assert.deepEqual(parseRemote('ssh://git@github.office/acme/app.git'), {
    kind: 'ssh',
    host: 'github.office',
    owner: 'acme',
    name: 'app',
  });
  assert.deepEqual(parseRemote('https://github.com/acme/app'), {
    kind: 'https',
    host: 'github.com',
    owner: 'acme',
    name: 'app',
  });
  assert.equal(parseRemote('/srv/git/app.git'), null);
  assert.equal(parseRemote(''), null);

  const queried: string[] = [];
  const ssh = (host: string): string => {
    queried.push(host);
    return 'user git\nhostname github.com\nidentityfile none\n';
  };

  assert.deepEqual(await resolveGitHubRemote('git@github.office:acme/app.git', ssh), {
    host: 'github.com',
    owner: 'acme',
    name: 'app',
  });
  assert.deepEqual(queried, ['github.office'], 'the SSH host is resolved, not assumed');
  await assert.rejects(
    resolveGitHubRemote('git@work.example:acme/app.git', () => 'hostname gitlab.example\n'),
    /github\.com/,
  );
  await assert.rejects(resolveGitHubRemote('https://gitlab.example/acme/app.git', ssh), /GitHub/);
  assert.equal(sshHostname('user git\nhostname github.com\n'), 'github.com');
  assert.equal(sshHostname('user git\n'), null);
});

test('FR-702.1 a host that would reach ssh as an option is not a GitHub remote', () => {
  for (const url of ['git@-oHostname=github.com:acme/app', 'ssh://-oProxyCommand=x/acme/app', 'ssh://git@-V/acme/app']) {
    assert.equal(parseRemote(url), null, url);
  }
});

test('FR-702.1 a clone that would push anywhere but its GitHub repository is refused', async () => {
  const box = sandbox();
  const { fake, env } = await appFake(box);
  const workspaceDir = mkdirOf(box, 'personal');
  try {
    const service = await startService(box.home, { env });
    try {
      assert.equal((await runNova(box.home, ['workspace', 'add', workspaceDir, '--name', 'personal'], { env })).code, 0);
      assert.equal((await runNova(box.home, ['project', 'add', 'app', '--workspace', 'personal'], { env })).code, 0);

      const clone = cloneWithRemote(box.root, 'app', 'git@github.com:acme/app.git');
      for (const pushUrl of ['git@evil.example:acme/app.git', 'git@github.com:acme/other.git']) {
        execFileSync('git', ['-C', clone, 'config', 'remote.origin.pushurl', pushUrl], { env });
        const run = await runNova(box.home, ['repo', 'add', clone, '--project', 'app'], { env });
        assert.equal(run.code, 4, `${pushUrl}: ${run.stderr}`);
      }

      execFileSync('git', ['-C', clone, 'config', 'remote.origin.pushurl', 'ssh://git@github.com/acme/app.git'], { env });
      assert.equal((await runNova(box.home, ['repo', 'add', clone, '--project', 'app'], { env })).code, 0);
    } finally {
      await service.stop();
    }
  } finally {
    await fake.close();
    box.dispose();
  }
});
