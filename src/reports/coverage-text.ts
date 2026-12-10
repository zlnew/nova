/**
 * Coverage as text, kept apart from how it is read.
 *
 * The command line prints this view and must not reach a database to do it (FR-701.1), so the
 * rendering lives here, over the view's own shapes and the escaping in `text`, and imports
 * nothing that opens anything. The view itself is built by the service.
 */
import type { CoverageRepo, CoverageView } from './coverage.ts';
import { plain } from './text.ts';
import { trustSentence } from './trust.ts';

/**
 * One repository's coverage as text: one section per branch, each with its trust line, then the
 * domains of that branch, then the requirements and their criteria.
 *
 * Every value is escaped by `plain` before it is written: a requirement title, a domain, a check's
 * `proves` line and a branch name all come out of files somebody else wrote, and none of them may
 * decide the shape of the page. The state words are the five the module fixes, so they are written
 * as they are.
 */
function renderRepo(repo: CoverageRepo): string[] {
  const lines: string[] = [`# ${plain(repo.repo)}`];
  for (const section of repo.targets) {
    const heading = section.target === null ? 'no target has judged these yet' : section.target;
    lines.push('', `## ${plain(heading)}`);
    lines.push(
      section.trust === null
        ? '- trust: no branch judged these, so no level is claimed for them'
        : `- trust: ${trustSentence(section.trust)}`,
    );
    for (const domain of section.domains) {
      lines.push('', `### ${plain(domain.domain)}`);
      for (const requirement of domain.requirements) {
        const flag = requirement.not_reverified ? ', not re-verified' : '';
        lines.push('', `#### ${plain(requirement.id)} ${plain(requirement.title)} — ${requirement.state}${flag}`);
        for (const ac of requirement.acs) {
          const proves = ac.proves.length === 0 ? '' : ` (${ac.proves.map((line) => plain(line)).join('; ')})`;
          lines.push(`- ${plain(ac.id)} ${ac.state}${proves}`);
        }
      }
    }
  }
  return lines;
}

/** The whole view as text. */
export function renderCoverage(view: CoverageView): string {
  const lines: string[] = ['Each requirement is shown by the state of its criteria; there is no single figure.', ''];
  if (view.repos.length === 0) lines.push('no repository has approved requirements yet', '');
  for (const repo of view.repos) lines.push(...renderRepo(repo), '');
  return lines.join('\n');
}
