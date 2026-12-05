/**
 * `nova target`: the branches Nova merges into, and how far GitHub holds them.
 *
 * A target is one of the branches an approved rule names. Reading it asks GitHub — classic
 * protection and rulesets both — and records the answer, so the same answer is in `nova
 * status` afterwards. Nothing here changes a protection setting.
 */
import type { TargetRow } from '../../registry/targets.ts';
import { callService } from '../client.ts';
import { orDash, table, yesNo } from '../format.ts';
import type { CommandModule } from '../types.ts';

/** Human rendering of the trust table; the reason column is what an L0 has to explain. */
export function renderTargets(targets: readonly TargetRow[]): string {
  if (targets.length === 0) return 'no merge target: no approved rule names a branch the remote has\n';
  return table(
    ['repo', 'branch', 'trust', 'paused', 'queue', 'reason'],
    targets.map((target) => [
      target.repo,
      target.branch,
      target.trust,
      yesNo(target.paused),
      String(target.queue),
      orDash(target.reason),
    ]),
  );
}

export const targetModule: CommandModule = {
  name: 'target',
  summary: 'The branches Nova merges into and the trust level of each',
  verbs: [
    {
      verb: 'list',
      command: 'target.list',
      summary: 'Read each merge target protection and show its trust level with the reason',
      usage: 'nova target list',
      positionals: [],
      flags: [],
      examples: ['nova target list', 'nova target list --json'],
      run: async (context) => {
        const targets = await callService<TargetRow[]>('target.list', undefined, {
          env: context.env,
          cwd: context.cwd,
        });
        return { data: targets, human: renderTargets(targets) };
      },
    },
  ],
};
