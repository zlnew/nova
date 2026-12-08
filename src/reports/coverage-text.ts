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

/** One repository's coverage as text: the trust line, then each domain and its requirements. */
function renderRepo(repo: CoverageRepo): string[] {
  const lines: string[] = [`# ${repo.repo}`];
  lines.push(repo.trust === null ? '- trust: no target has been read' : `- trust: ${trustSentence(repo.trust)}`);
  for (const domain of repo.domains) {
    lines.push('', `## ${plain(domain.domain)}`);
    for (const requirement of domain.requirements) {
      const flag = requirement.not_reverified ? ', not re-verified' : '';
      lines.push('', `### ${plain(requirement.id)} ${requirement.title} — ${requirement.state}${flag}`);
      for (const ac of requirement.acs) {
        const proves = ac.proves.length === 0 ? '' : ` (${ac.proves.map((line) => plain(line)).join('; ')})`;
        lines.push(`- ${plain(ac.id)} ${ac.state}${proves}`);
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
