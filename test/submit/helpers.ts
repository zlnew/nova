import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TaskRow } from '../../src/tasks/store.ts';
import { claimTask, type Claimed } from '../../src/tasks/leases.ts';
import { submitTask, type Submitted } from '../../src/tasks/submit.ts';
import { layoutOf, type StateLayout } from '../../src/service/home.ts';
import type { TaskSandbox } from '../tasks/helpers.ts';

/** The program a fixture's git calls run; the slow wrapper below calls it too. */
function realGit(): string {
  return execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
}

/** The state directory a submit test's clone and blobs live in. */
export function layoutOfBox(box: TaskSandbox): StateLayout {
  return layoutOf(join(box.root, 'nova'));
}

export interface Committed {
  readonly commit: string;
}

/**
 * Commits `files` in the owner's working copy and answers the new commit id.
 *
 * The copy is checked out on `main`; a commit on top of it is a child of the target tip, so a
 * run of it needs no merge. Nothing is pushed: a submission is fetched from the owner's copy,
 * not from the remote.
 */
export function commitIn(box: TaskSandbox, files: Record<string, string>, message = 'work'): string {
  for (const [path, text] of Object.entries(files)) box.write(path, text);
  const git = (args: readonly string[]): string =>
    execFileSync('git', [...args], { cwd: box.clone, env: box.git.env, encoding: 'utf8' });
  git(['add', '-A']);
  git(['-c', 'user.name=Agent', '-c', 'user.email=agent@example.test', 'commit', '--quiet', '--message', message]);
  return git(['rev-parse', 'HEAD']).trim();
}

/**
 * Keeps a commit in the owner's copy without making it reachable from any branch.
 *
 * A commit made in a detached head is in the copy's object store but on no ref, which is what
 * an agent that committed in a temporary branch leaves behind and what a fetch by id reaches.
 */
export function detachedCommit(box: TaskSandbox, files: Record<string, string>): string {
  const git = (args: readonly string[]): string =>
    execFileSync('git', [...args], { cwd: box.clone, env: box.git.env, encoding: 'utf8' });
  git(['checkout', '--quiet', '--detach']);
  const commit = commitIn(box, files, 'detached work');
  return commit;
}

/**
 * An annotated tag of `commit` in the owner's copy, answering the id of the tag object itself.
 *
 * The tag object is a second object that names the commit, so git can reach the commit through
 * the tag's id, and `cat-file` peels it — which is exactly what a submission must not accept.
 */
export function annotatedTag(box: TaskSandbox, name: string, commit: string): string {
  const git = (args: readonly string[]): string =>
    execFileSync('git', [...args], { cwd: box.clone, env: box.git.env, encoding: 'utf8' });
  git([
    '-c',
    'user.name=Agent',
    '-c',
    'user.email=agent@example.test',
    'tag',
    '--annotate',
    '--message',
    `tag ${name}`,
    name,
    commit,
  ]);
  return git(['rev-parse', `refs/tags/${name}`]).trim();
}

/** A tree id in the owner's copy: an object a submission must not accept as a commit. */
export function treeId(box: TaskSandbox, commit: string): string {
  return execFileSync('git', ['rev-parse', `${commit}^{tree}`], { cwd: box.clone, env: box.git.env, encoding: 'utf8' }).trim();
}

export interface SlowGit {
  readonly bin: string;
  readonly marker: string;
}

/**
 * A `git` first on `PATH` that marks its first call and then waits, so a test can change the
 * task while a submission is inside git.
 */
export function slowGit(root: string): SlowGit {
  const bin = join(root, 'bin-slow-git');
  mkdirSync(bin, { recursive: true });
  const marker = join(bin, 'started');
  const quoted = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;
  writeFileSync(
    join(bin, 'git'),
    `#!/bin/sh
if [ ! -f ${quoted(marker)} ]; then
  : > ${quoted(marker)}
  sleep 0.6
fi
exec ${quoted(realGit())} "$@"
`,
    { mode: 0o755 },
  );
  return { bin, marker };
}

export interface SubmittedTask {
  readonly task: TaskRow;
  readonly claimed: Claimed;
  readonly commit: string;
  readonly submitted: Submitted;
}

/** Claims a fresh task, commits a file for it, and submits that commit. */
export async function submitWork(
  box: TaskSandbox,
  options: { readonly agent?: string; readonly files?: Record<string, string>; readonly summary?: string } = {},
): Promise<SubmittedTask> {
  const task = await box.create();
  const claimed = claimTask(box.db, {
    key: task.key,
    agent: options.agent ?? 'claude',
    fallback_agent: 'nova',
    route: 'mcp',
    env: box.env,
  });
  const commit = commitIn(box, options.files ?? { 'src/work.ts': 'export const work = 1;\n' });
  const submitted = await submitTask(box.db, {
    key: task.key,
    lease_id: claimed.lease_id,
    commit,
    summary: options.summary ?? 'add the work',
    route: 'mcp',
    env: box.env,
    layout: layoutOfBox(box),
    git: box.git,
  });
  return { task, claimed, commit, submitted };
}
