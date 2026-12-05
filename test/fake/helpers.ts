import type { TestContext } from 'node:test';
import { startFakeGitHub, type FakeGitHub } from './github.ts';
import type { FakeRepo, Protection, RulesetInput } from './state.ts';

export interface SandboxOptions {
  visibility?: 'public' | 'private';
  protection?: Protection;
  ruleset?: RulesetInput;
}

export interface Sandbox {
  fake: FakeGitHub;
  repo: FakeRepo;
  /** Token of the account with admin and push rights. */
  owner: string;
  /** Token of an account that may read but not write. */
  outsider: string;
  base: string;
  head: string;
}

const BASE = 'base-one';
const HEAD = 'head-one';

/**
 * A fake holding one repository, one admin account and one account without rights.
 *
 * The repository starts with a target branch at `base-one`, a feature branch at `head-one`
 * one commit ahead of it (both commits recorded, so ancestry is known), and no protection; a
 * caller asks for the protection it wants. The fake is closed when the test ends.
 */
export async function sandbox(t: TestContext, options: SandboxOptions = {}): Promise<Sandbox> {
  const fake = await startFakeGitHub();
  t.after(() => fake.close());

  const repo = fake.state.repo({
    owner: 'acme',
    name: 'widgets',
    ...(options.visibility === undefined ? {} : { visibility: options.visibility }),
  });
  const owner = fake.state.account('owner-one');
  const outsider = fake.state.account('outsider');
  fake.state.grant(repo, 'owner-one', { admin: true, push: true });

  repo.branch(repo.default_branch, BASE);
  repo.commit({ sha: BASE, parents: [], tree: 'tree-base' });
  repo.branch('feature/one', HEAD);
  repo.commit({ sha: HEAD, parents: [BASE], tree: 'tree-head' });
  if (options.protection !== undefined) repo.protect(repo.default_branch, options.protection);
  if (options.ruleset !== undefined) repo.ruleset(options.ruleset);

  return { fake, repo, owner, outsider, base: BASE, head: HEAD };
}
