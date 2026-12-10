/**
 * `nova decisions`: everything that waits for the owner.
 *
 * A read, so it needs the service like every other read. Each item names the repo it hangs
 * from and the cause, which is what the owner has to fix: a paused repo is listed here until
 * its git credentials or the account's token work again, and a task is listed while it stands
 * BLOCKED, waits in NEEDS_APPROVAL for a waiver or an approved config version, or waits in REVIEW
 * for the owner to accept the change or ask for another one — with the pull request to read.
 */
import type { NeededDecision } from '../../decisions/needs.ts';
import { table } from '../format.ts';
import { callService } from '../client.ts';
import type { CommandModule } from '../types.ts';

/** Human rendering of the list. */
export function renderDecisions(items: readonly NeededDecision[]): string {
  if (items.length === 0) return 'nothing needs your decision\n';
  return table(
    ['kind', 'repo', 'account', 'access', 'pull request', 'cause'],
    items.map((item) => [item.kind, item.repo, item.account, item.access, item.pr ?? '', item.cause]),
  );
}

export const decisionsModule: CommandModule = {
  name: 'decisions',
  summary: 'Everything waiting for the owner, with its cause',
  verbs: [
    {
      verb: null,
      command: 'decisions.list',
      summary: 'List what needs your decision: a paused repo, and a task only you can move',
      usage: 'nova decisions',
      positionals: [],
      flags: [],
      examples: ['nova decisions', 'nova decisions --json'],
      run: async (context) => {
        const items = await callService<NeededDecision[]>('decisions.list', undefined, {
          env: context.env,
          cwd: context.cwd,
        });
        return { data: items, human: renderDecisions(items) };
      },
    },
  ],
};
