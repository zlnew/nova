/**
 * `nova spec`: the spec files an approved `nova.yaml` lists.
 *
 * `list` and `diff` answer what the folder holds and how the working copies differ from what
 * binds; `show` answers the approved bytes of any version, by path and digest. `approve` is an
 * owner decision, so it prints the diff in the terminal and reads the digest back. A JSON
 * envelope has no way to carry that, so `--json` refuses the decision instead of pretending to
 * take it.
 */
import { decisionRefusedError, usageError } from '../../core/errors.ts';
import type { RepoRow } from '../../registry/types.ts';
import { SPEC_APPROVE_KIND } from '../../specs/names.ts';
import type { SpecDifferences, SpecListing, SpecShow } from '../../specs/approved.ts';
import { callService } from '../client.ts';
import { decideInTerminal } from '../terminal-decision.ts';
import type { CliContext, CommandModule } from '../types.ts';

/** The repo the command is about, resolved the way `nova repo show` resolves it. */
async function repoOf(context: CliContext): Promise<RepoRow> {
  const shown = await callService<{ repo: RepoRow }>(
    'repo.show',
    { ref: context.options.repo, cwd: context.cwd },
    { env: context.env, cwd: context.cwd },
  );
  return shown.repo;
}

/** What one file's listing says about it, before its requirements. */
function renderHeading(file: SpecListing['files'][number]): string {
  const approved = file.approved_digest === null ? 'no approved version' : `approved ${file.approved_digest.slice(0, 8)}`;
  return `${file.path} (${approved}${file.changed ? ', draft changes' : ''})`;
}

export function renderListing(listing: SpecListing): string {
  if (listing.files.length === 0) return 'the approved nova.yaml lists no spec file\n';
  const lines: string[] = [];
  for (const file of listing.files) {
    lines.push(renderHeading(file));
    for (const problem of file.problems) lines.push(`  ! ${problem}`);
    for (const requirement of file.requirements) {
      lines.push(`  ${requirement.id}  phase ${requirement.phase}  ${requirement.domain ?? '-'}  ${requirement.title}`);
      for (const ac of requirement.acs) {
        // A criterion with no pointer is proven by nothing, and a blank column does not say so.
        const proves = ac.verify.length === 0 ? 'no test' : ac.verify.join('; ');
        lines.push(`    ${ac.id}  ${proves}  ${ac.text}`);
      }
    }
  }
  return `${lines.join('\n')}\n`;
}

function renderDiffs(differences: SpecDifferences): string {
  const changed = differences.files.filter((file) => file.diff !== '');
  if (changed.length === 0) return 'no change from the approved version\n';
  return changed.map((file) => file.diff).join('');
}

export const specModule: CommandModule = {
  name: 'spec',
  summary: 'Read the spec files and approve a version of one',
  verbs: [
    {
      verb: 'list',
      command: 'spec.list',
      summary: 'List the requirements and ACs of the spec files the approved nova.yaml lists',
      usage: 'nova spec list [<path>]',
      positionals: ['path'],
      minPositionals: 0,
      flags: [],
      examples: ['nova spec list', 'nova spec list docs/specs/requirements.md'],
      run: async (context) => {
        const listing = await callService<SpecListing>(
          'spec.list',
          { repo: context.options.repo, cwd: context.cwd, path: context.args.positionals[0] },
          { env: context.env, cwd: context.cwd },
        );
        return { data: listing, human: renderListing(listing) };
      },
    },
    {
      verb: 'diff',
      command: 'spec.diff',
      summary: 'Show how the spec files differ from the versions that bind',
      usage: 'nova spec diff [<path>]',
      positionals: ['path'],
      minPositionals: 0,
      flags: [],
      examples: ['nova spec diff', 'nova spec diff docs/specs/requirements.md'],
      run: async (context) => {
        const differences = await callService<SpecDifferences>(
          'spec.diff',
          { repo: context.options.repo, cwd: context.cwd, path: context.args.positionals[0] },
          { env: context.env, cwd: context.cwd },
        );
        return { data: differences, human: renderDiffs(differences) };
      },
    },
    {
      verb: 'show',
      command: 'spec.show',
      summary: 'Print the approved bytes of a spec file, by path and digest',
      usage: 'nova spec show <path> [--digest <sha>]',
      positionals: ['path'],
      flags: [{ name: 'digest', kind: 'string', placeholder: '<sha>', description: 'A version other than the one that binds' }],
      examples: ['nova spec show docs/specs/requirements.md', 'nova spec show docs/specs/requirements.md --digest 1a2b3c4d'],
      run: async (context) => {
        const shown = await callService<SpecShow>(
          'spec.show',
          {
            repo: context.options.repo,
            cwd: context.cwd,
            path: context.args.positionals[0],
            digest: context.args.get('digest'),
          },
          { env: context.env, cwd: context.cwd },
        );
        return { data: shown, human: shown.bytes };
      },
    },
    {
      verb: 'approve',
      command: 'spec.approve',
      summary: 'Approve the working copy of a spec file as the version that binds; an owner decision',
      usage: 'nova spec approve <path>',
      positionals: ['path'],
      flags: [],
      examples: ['nova spec approve docs/specs/requirements.md'],
      run: async (context) => {
        if (context.options.json) {
          throw decisionRefusedError(
            'An owner decision prints what it decides and reads the digest back in the terminal, so it has no JSON envelope.',
            'Run "nova spec approve <path>" without --json, in your terminal.',
          );
        }
        const path = context.args.positionals[0];
        if (path === undefined) {
          throw usageError(
            'nova spec approve needs the path of one spec file.',
            'Pass the repo-relative path, such as "docs/specs/requirements.md".',
          );
        }
        const repo = await repoOf(context);
        const committed = await decideInTerminal({
          kind: SPEC_APPROVE_KIND,
          subject: repo.id,
          input: { path },
          env: context.env,
          cwd: context.cwd,
        });
        return {
          data: committed,
          human: `approved ${path} for ${repo.gh_owner}/${repo.gh_name}; it binds now\n`,
        };
      },
    },
  ],
};
