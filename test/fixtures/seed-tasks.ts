/**
 * The thousand-task store: ten registered repositories, a thousand tasks in every state, five
 * thousand chained events, and three hundred runs with their evidence and reports.
 *
 * It is written straight into the tables, the way an installation that has been used for a year
 * holds them: no git history and no GitHub are needed to write a row, and the working copies it
 * names exist only so an access check has somewhere to run. What the rows say is what a reader
 * of the store reads, so a page or a command timed against this store reads a store of that size.
 *
 * The one repository with an approved config and spec is the one a task can be claimed from: the
 * package a claim hands back is built from the versions that bind, so nothing else would answer.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { stringify } from 'yaml';
import { appendEvent } from '../../src/core/events.ts';
import { createBlobStore, type BlobStore } from '../../src/store/blobs.ts';
import { withTx } from '../../src/store/db.ts';
import { TASK_STATES, type TaskState } from '../../src/tasks/states.ts';

/** Sizes of the seeded store; the defaults are the fixture the responsiveness budgets name. */
export interface SeedTaskSizes {
  /** Registered repositories, one project holding them all. */
  readonly repos: number;
  /** Tasks, spread over every repository and every state. */
  readonly tasks: number;
  /** Chained events. */
  readonly events: number;
  /** Tasks that carry a pull request, a finished run, its evidence and a report. */
  readonly runs: number;
}

/** Ten repos, a thousand tasks, five thousand events, three hundred runs. */
export const SEED_TASK_SIZES: SeedTaskSizes = { repos: 10, tasks: 1_000, events: 5_000, runs: 300 };

/** The instant every seeded row is written at, so two seeds hold the same bytes. */
export const SEEDED_AT = new Date('2026-12-01T00:00:00.000Z');

/** The git identity the sandboxed git calls commit under. */
const GIT_IDENTITY = ['-c', 'user.name=Owner', '-c', 'user.email=owner@example.test'];

/** One registered repository, as the test has to register it with whatever serves its API. */
export interface SeededRepo {
  readonly id: string;
  readonly owner: string;
  readonly name: string;
  /** The owner's clone, which an access check runs in. */
  readonly path: string;
  /** True for the one repo with an approved config and spec, whose tasks can be claimed. */
  readonly claimable: boolean;
}

/** What a test asks the seeded store for. */
export interface SeededTaskStore {
  readonly projectId: string;
  readonly projectSlug: string;
  readonly repos: readonly SeededRepo[];
  /** The repository a task can be claimed from, with its approved config and spec. */
  readonly claimableRepo: SeededRepo;
  /** A READY task of the claimable repo, citing the approved requirement. */
  readonly readyTaskKey: string;
  /** A task that carries a pull request, a run, its evidence and a report. */
  readonly reportedTaskKey: string;
  /** The newest report of `reportedTaskKey`. */
  readonly reportId: string;
  /** Every task key, oldest first. */
  readonly taskKeys: readonly string[];
}

/** The environment the fixture's own git calls run with: confined, never the owner's config. */
function gitEnv(root: string): NodeJS.ProcessEnv {
  return {
    HOME: join(root, 'owner-home'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(root, 'owner-home', 'gitconfig'),
  };
}

/** The `nova.yaml` the claimable repository binds: no checks, one rule, one profile. */
export function seedConfigText(): string {
  return stringify(
    {
      version: 1,
      specs: ['docs/specs/*.md'],
      default_profile: 'standard',
      lease_hours: 4,
      checks: {},
      profiles: {
        standard: { checks: [], owner_review: false },
      },
      rules: [{ source: ['feature/*'], target: ['main'], merger: 'owner', profile: 'standard', method: 'squash' }],
    },
    { lineWidth: 0 },
  );
}

/** The spec the claimable repository binds: one requirement with one criterion. */
export function seedSpecText(): string {
  return [
    '---',
    'id: app-v1',
    'phase: 1',
    '---',
    '',
    '### FR-101 Read the tasks a service keeps · business-rule',
    'Source: an owner note',
    '- FR-101.1 WHEN Nova reads the store, it SHALL list every task it holds. Verify: auto',
    '',
  ].join('\n');
}

/**
 * A bare remote and a clone of it for one repository, with nothing fetched afterwards.
 *
 * The clone's `origin` is the GitHub URL, so the access check reaches it through whatever
 * transport the test put on `PATH`; the branch it holds is the one its tasks target.
 */
function seedRemote(root: string, name: string): string {
  const bare = join(root, 'remotes', `${name}.git`);
  mkdirSync(dirname(bare), { recursive: true });
  const env = gitEnv(root);
  execFileSync('git', ['init', '--bare', '--quiet', bare], { stdio: 'ignore', env });

  const seed = join(root, 'seeds', name);
  mkdirSync(seed, { recursive: true });
  execFileSync('git', ['init', '--quiet', '-b', 'main', seed], { stdio: 'ignore', env });
  writeFileSync(join(seed, 'README.md'), `# ${name}\n`);
  execFileSync('git', ['-C', seed, ...GIT_IDENTITY, 'add', 'README.md'], { stdio: 'ignore', env });
  execFileSync('git', ['-C', seed, ...GIT_IDENTITY, 'commit', '--quiet', '--message', 'seed'], { stdio: 'ignore', env });
  execFileSync('git', ['-C', seed, 'push', '--quiet', bare, 'main'], { stdio: 'ignore', env });
  execFileSync('git', ['-C', bare, 'symbolic-ref', 'HEAD', 'refs/heads/main'], { stdio: 'ignore', env });

  const clone = join(root, 'clones', name);
  mkdirSync(dirname(clone), { recursive: true });
  execFileSync('git', ['clone', '--quiet', bare, clone], { stdio: 'ignore', env });
  execFileSync('git', ['-C', clone, 'remote', 'set-url', 'origin', `git@github.com:acme/${name}.git`], {
    stdio: 'ignore',
    env,
  });
  return clone;
}

function insert(db: DatabaseSync, table: string, values: Record<string, string | number | null>): void {
  const names = Object.keys(values);
  db.prepare(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(
    ...names.map((name) => values[name] as string | number | null),
  );
}

/** A fixed-width identifier, so two seeds of the same sizes write the same keys. */
function idOf(prefix: string, index: number, width = 22): string {
  return `${prefix}${String(index).padStart(width, '0')}`;
}

/** A task key, its state, and whether a run backs it. */
interface SeededTask {
  readonly id: string;
  readonly key: string;
  readonly repoId: string;
  readonly state: TaskState;
  /** True when a pull request, a run, its evidence and a report are written for it. */
  readonly backed: boolean;
}

/** The states a task with a pull request may hold: no other one queues a run at a service start. */
const RUN_STATES: readonly TaskState[] = ['VERIFIED', 'REVIEW', 'COMPLETED', 'CHANGES_REQUESTED', 'CANCELLED'];

/** The outcome a finished run records for the task state that stands beside it. */
function outcomeOf(state: TaskState): string {
  switch (state) {
    case 'REVIEW':
      return 'review';
    case 'CHANGES_REQUESTED':
      return 'changes_requested';
    default:
      return 'verified';
  }
}

/**
 * Writes the whole store and answers the ids a bench needs: the claimable repo and its READY
 * task, a task that carries a report, and that report.
 */
export function seedTaskStore(
  db: DatabaseSync,
  home: string,
  root: string,
  sizes: SeedTaskSizes = SEED_TASK_SIZES,
): SeededTaskStore {
  const blobs: BlobStore = createBlobStore(join(home, 'blobs'));
  const at = SEEDED_AT.toISOString();
  const workspaceId = idOf('WS', 1);
  const projectId = idOf('PJ', 1);
  const projectSlug = 'personal';

  insert(db, 'decisions', {
    id: idOf('DEC', 1),
    kind: 'config.approve',
    subject: idOf('RP', 1),
    route: 'terminal',
    shown_digest: 'a'.repeat(64),
    note: null,
    created_at: at,
  });
  insert(db, 'workspaces', { id: workspaceId, name: projectSlug, path: join(root, 'workspace'), created_at: at });
  insert(db, 'projects', {
    id: projectId,
    workspace_id: workspaceId,
    slug: projectSlug,
    prefix: 'APP',
    title: 'A year of work',
    next_seq: sizes.tasks + 1,
    created_at: at,
  });

  const repos: SeededRepo[] = [];
  for (let index = 1; index <= sizes.repos; index += 1) {
    const id = idOf('RP', index);
    const name = `app-${String(index)}`;
    const path = seedRemote(root, name);
    const claimable = index === 1;
    insert(db, 'repos', {
      id,
      project_id: projectId,
      local_path: path,
      gh_owner: 'acme',
      gh_name: name,
      remote_url: `git@github.com:acme/${name}.git`,
      account: 'octocat',
      git_identity: 'octocat <octocat@example.test>',
      rights_json: JSON.stringify({ admin: true, push: true }),
      access: 'ok',
      access_cause: null,
      status: 'inactive',
      created_at: at,
    });
    repos.push({ id, owner: 'acme', name, path, claimable });
  }

  const claimableRepo = repos[0] as SeededRepo;
  // The approved config and spec of the claimable repo, filed as the bytes they are approved as.
  const configBytes = Buffer.from(seedConfigText(), 'utf8');
  const configDigest = blobs.put(configBytes);
  insert(db, 'config_versions', {
    id: idOf('CF', 1),
    repo_id: claimableRepo.id,
    digest: configDigest,
    blob: configDigest,
    source: 'working copy',
    account: 'octocat',
    git_identity: 'octocat <octocat@example.test>',
    status: 'approved',
    decision_id: idOf('DEC', 1),
    created_at: at,
  });
  writeFileSync(join(claimableRepo.path, 'nova.yaml'), configBytes);

  const specPath = 'docs/specs/requirements.md';
  const specBytes = Buffer.from(seedSpecText(), 'utf8');
  const specDigest = blobs.put(specBytes);
  insert(db, 'spec_versions', {
    id: idOf('SP', 1),
    repo_id: claimableRepo.id,
    path: specPath,
    digest: specDigest,
    blob: specDigest,
    status: 'approved',
    decision_id: idOf('DEC', 1),
    created_at: at,
  });
  mkdirSync(dirname(join(claimableRepo.path, specPath)), { recursive: true });
  writeFileSync(join(claimableRepo.path, specPath), specBytes);
  insert(db, 'requirements', {
    spec_version_id: idOf('SP', 1),
    req_id: 'FR-101',
    title: 'Read the tasks a service keeps',
    domain: 'business-rule',
    phase: 1,
    text: 'WHEN Nova reads the store, it SHALL list every task it holds.',
    created_at: at,
  });
  insert(db, 'acs', {
    spec_version_id: idOf('SP', 1),
    ac_id: 'FR-101.1',
    req_id: 'FR-101',
    text: 'WHEN Nova reads the store, it SHALL list every task it holds.',
    verify_json: JSON.stringify(['auto']),
    created_at: at,
  });

  // Every repository holds every state in turn, so a command or a page that filters by state has
  // work to read in each of them. No task of the claimable repo carries a pull request: a run is
  // what a verification queues, and a bench that times reads must not set runs going.
  const tasks: SeededTask[] = [];
  let backedSoFar = 0;
  for (let index = 1; index <= sizes.tasks; index += 1) {
    const repoIndex = (index - 1) % repos.length;
    const repo = repos[repoIndex] as SeededRepo;
    const backed = repoIndex !== 0 && backedSoFar < sizes.runs;
    const turn = Math.floor((index - 1) / repos.length);
    const state = backed
      ? (RUN_STATES[backedSoFar % RUN_STATES.length] as TaskState)
      : (TASK_STATES[turn % TASK_STATES.length] as TaskState);
    if (backed) backedSoFar += 1;
    tasks.push({ id: idOf('TSK', index), key: `APP-${String(index)}`, repoId: repo.id, state, backed });
  }

  for (const task of tasks) {
    const inProgress = task.state === 'IN_PROGRESS' || task.state === 'SUBMITTED';
    insert(db, 'tasks', {
      id: task.id,
      key: task.key,
      project_id: projectId,
      repo_id: task.repoId,
      objective: `Task ${task.key} keeps the service answering under a year of work`,
      maintenance_reason: null,
      // The one repo with an approved spec is the one whose tasks can cite a requirement.
      req_ids_json: task.repoId === claimableRepo.id ? '["FR-101"]' : '[]',
      source: `feature/${task.key.toLowerCase()}`,
      source_base: null,
      target: 'main',
      allowed_paths_json: '["src/**"]',
      state: task.state,
      prior_state: inProgress ? 'READY' : null,
      failures: task.state === 'BLOCKED' ? 3 : 0,
      approved_decision_id: null,
      lease_id: inProgress ? `${task.id}-lease` : null,
      lease_holder: inProgress ? 'agent' : null,
      // A lease that only runs out a century from now, so a start sweeps nothing back.
      lease_expires_at: inProgress ? '2126-01-01T00:00:00.000Z' : null,
      pr_id: null,
      landing: task.state === 'COMPLETED' ? 'verified' : null,
      created_at: at,
    });
  }

  // The claimable repo holds the tasks a bench claims, and one of them is READY. A store of no
  // tasks is the idle one a footprint is read from: it has repositories and nothing to do.
  const readyTask = tasks.find((task) => task.repoId === claimableRepo.id && task.state === 'READY');
  if (readyTask === undefined && tasks.length > 0) {
    throw new Error('the seeded store holds no READY task in the claimable repo');
  }

  const reportBytes = Buffer.from('The report of one task, as the store keeps it.\n', 'utf8');
  const reportDigest = blobs.put(reportBytes);
  const htmlDigest = blobs.put(Buffer.from('<p>The report of one task, as the store keeps it.</p>', 'utf8'));
  let reportedTaskKey = '';
  let reportId = '';

  const backedTasks = tasks.filter((task) => task.backed);
  for (let index = 1; index <= backedTasks.length; index += 1) {
    const task = backedTasks[index - 1] as SeededTask;
    const prId = idOf('PR', index);
    const runId = idOf('RUN', index);
    const head = index.toString(16).padStart(40, '0');
    const tip = 'f'.repeat(40);

    insert(db, 'managed_prs', {
      id: prId,
      repo_id: task.repoId,
      number: index,
      source: `feature/${task.key.toLowerCase()}`,
      target: 'main',
      task_id: task.id,
      rule_index: 0,
      merger: 'owner',
      profile: 'standard',
      method: 'squash',
      state: 'open',
      head_sha: head,
      content_head: head,
      review_head: null,
      adopted: 0,
      decision_id: null,
      pr_etag: null,
      status_etag: null,
      created_at: at,
    });
    db.prepare('UPDATE tasks SET pr_id = ? WHERE id = ?').run(prId, task.id);

    insert(db, 'runs', {
      id: runId,
      pr_id: prId,
      head,
      published: head,
      target_tip: tip,
      merge_result: head,
      merge_tree: 'e'.repeat(40),
      spec_digests_json: '{}',
      config_digest: configDigest,
      state: 'done',
      outcome: outcomeOf(task.state),
      created_at: at,
    });

    const passed = task.state !== 'CHANGES_REQUESTED';
    const gates = [
      ['allowed-paths', null],
      ['config-change', null],
      ['test-integrity', null],
      ['checks', 'unit'],
    ] as const;
    for (let gateIndex = 0; gateIndex < gates.length; gateIndex += 1) {
      const [gate, checkName] = gates[gateIndex] as readonly [string, string | null];
      insert(db, 'evidence', {
        id: idOf('EV', index * 10 + gateIndex, 20),
        run_id: runId,
        gate,
        check_name: checkName,
        command: checkName === null ? null : 'npm test',
        exit_code: checkName === null ? null : passed ? 0 : 1,
        result: passed ? 'PASS' : gate === 'checks' ? 'FAIL' : 'PASS',
        findings_json: '[]',
        tests_blob: null,
        artifacts_json: '[]',
        started_at: at,
        ended_at: at,
        created_at: at,
      });
    }

    const id = idOf('RE', index);
    insert(db, 'reports', {
      id,
      task_id: task.id,
      pr_id: prId,
      md_blob: reportDigest,
      html_blob: htmlDigest,
      created_at: at,
    });
    if (index === 1) {
      reportedTaskKey = task.key;
      reportId = id;
    }
  }

  // One transition per task, then the rest spread over the oldest ones, in one chained history.
  const seeded = tasks.slice();
  withTx(db, (tx) => {
    const total = Math.max(sizes.events, tasks.length);
    for (let index = 0; index < total; index += 1) {
      const task = seeded[index % seeded.length] as SeededTask;
      appendEvent(tx, {
        actor: index % 2 === 0 ? 'owner' : 'service',
        route: index % 2 === 0 ? 'terminal' : 'service',
        type: 'task.transition',
        subject: task.key,
        data: { from: null, to: 'PROPOSED', by: 'owner', seq: index },
        at: new Date(SEEDED_AT.getTime() + index * 1000).toISOString(),
        now: new Date(SEEDED_AT.getTime() + index * 1000),
      });
    }
  });

  return {
    projectId,
    projectSlug,
    repos,
    claimableRepo,
    readyTaskKey: readyTask?.key ?? '',
    reportedTaskKey,
    reportId,
    taskKeys: tasks.map((task) => task.key),
  };
}
