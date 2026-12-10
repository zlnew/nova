/**
 * The clone every read of a repository's branches and pull requests runs in.
 *
 * The service's bare clone is the one place a read fetches into: a fetch writes the refs of what
 * it read, and the owner's working copy is not Nova's to write into, nor is the `origin` it has
 * configured necessarily the repository's own remote. Both halves of the poll — the branch watch
 * and the read of a managed pull request — ask for the clone here, so the rule is one rule: the
 * bare clone, made from the repository's remote when no run has made it yet.
 *
 * A clone that cannot be made is the answer, not a reason to read somewhere else: a tip nobody
 * could read is not a baseline, and a merge nobody could read is not a landing. The caller leaves
 * what it was reading alone, and the next cycle reads it again.
 *
 * The clone is made under the lane the submissions and runs take it in, so a cycle and a run can
 * never be making or repairing the same clone at once.
 */
import { existsSync } from 'node:fs';
import { ensureBareClone } from '../runner/clone.ts';
import { cloneLocks } from '../runner/lock.ts';
import { bareClonePath } from '../runner/paths.ts';
import type { PollRepoGit } from './git.ts';

/** How the clone is made: where the clones live, and the environment that reaches the remote. */
export interface ServiceCloneDeps {
  readonly layout: { readonly clones: string };
  readonly env: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
}

/** The repo columns making a clone needs: what it is called, and which remote it holds. */
export interface ServiceCloneRepo {
  readonly id: string;
  /** The owner's working copy, whose credentials and keys a remote call uses. */
  readonly local_path: string;
  /** The URL the clone keeps as `origin`, which is the repository's own remote. */
  readonly remote_url: string;
}

/** The clone reads run in, or the reason there is none. */
export type ServiceClone =
  | { readonly ok: true; readonly repo: PollRepoGit }
  | { readonly ok: false; readonly cause: string };

/** The service's bare clone of one repository, made first when no run has made it yet. */
export async function serviceCloneOf(deps: ServiceCloneDeps, repo: ServiceCloneRepo): Promise<ServiceClone> {
  const bare = bareClonePath(deps.layout.clones, repo.id);
  if (existsSync(bare)) return { ok: true, repo: { clone: bare, localPath: repo.local_path } };
  try {
    const clone = await cloneLocks.withClone(bare, () =>
      ensureBareClone({
        clonesDir: deps.layout.clones,
        repoId: repo.id,
        remoteUrl: repo.remote_url,
        localPath: repo.local_path,
        env: deps.env,
        ...(deps.signal === undefined ? {} : { signal: deps.signal }),
        ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
      }),
    );
    return { ok: true, repo: { clone, localPath: repo.local_path } };
  } catch (error) {
    return { ok: false, cause: error instanceof Error ? error.message : String(error) };
  }
}
