/**
 * `nova audit`: what the state directory claims, checked against what is outside it.
 *
 * The command is a read and answers with a report, not an error: a chain that no longer matches
 * the anchors it posted, a blob whose bytes are not its name, or a GitHub read that could not be
 * made are all things to show. Only the exit code says whether any of them happened — 0 when the
 * state directory is clean, 4 when something was reported — so a script can gate on it and a
 * person still reads the report.
 */
import { FAILING_KINDS, FINDING_ORDER, type AuditFinding, type AuditReport } from '../../audit/report.ts';
import { AUDIT_OP } from '../../audit/names.ts';
import { detail, orDash } from '../format.ts';
import { callService } from '../client.ts';
import type { CommandModule } from '../types.ts';

/** The exit code a report that reported anything finishes with. */
const REFUSED_EXIT = 4;

function anchorOf(seq: number, hash: string): string {
  return `#${String(seq)}:${hash.slice(0, 12)}`;
}

/** The summary a person reads first: what was checked, and what is outside. */
export function renderAudit(report: AuditReport): string {
  const chain = report.chain;
  const head = chain.head === null ? 'none' : anchorOf(chain.head.seq, chain.head.hash);

  let out = detail([
    [
      'chain',
      chain.ok
        ? `ok, ${String(chain.checked)} events, head ${head}`
        : `${String(chain.problems.length)} problems over ${String(chain.checked)} events, head ${head}`,
    ],
    [
      'anchors',
      `${String(report.heads.checked)} heads read, ${String(report.anchors.matched)} matched, ${String(report.anchors.confirmed)} confirmed`,
    ],
    [
      'restore',
      report.restore === null
        ? 'none recorded'
        : `${anchorOf(report.restore.seq, report.restore.hash)} at ${orDash(report.restore.at)}, recorded ${report.restore.decided_at}`,
    ],
    [
      'blobs',
      report.blobs.files === 0 && report.blobs.orphaned === 0
        ? 'none'
        : `${String(report.blobs.files)} files, ${String(report.blobs.orphaned)} named by no row`,
    ],
  ]);

  if (report.heads.unchecked > 0) out += `unchecked   ${String(report.heads.unchecked)} heads could not be read\n`;
  if (report.findings.length === 0) return `${out}\nnothing to report\n`;

  out += '\nfindings\n';
  for (const kind of FINDING_ORDER) {
    const ofKind = report.findings.filter((finding) => finding.kind === kind);
    if (ofKind.length === 0) continue;
    const mark = FAILING_KINDS.includes(kind) ? '' : ' (listed, not a failure)';
    out += `${kind}${mark}\n`;
    for (const finding of ofKind) out += `  ${finding.subject}  ${finding.detail}\n`;
  }
  return out;
}

/** One line for stderr: what the exit code stands for. */
function summary(report: AuditReport): string {
  const failing = report.findings.filter((finding) => FAILING_KINDS.includes(finding.kind));
  if (failing.length === 0) return '';
  const kinds = [...new Set(failing.map((finding: AuditFinding) => finding.kind))].join(', ');
  return `nova audit reported ${String(failing.length)} findings (${kinds})`;
}

export const auditModule: CommandModule = {
  name: 'audit',
  summary: 'Check the event chain against the anchors posted on GitHub and the blob store',
  verbs: [
    {
      verb: null,
      command: 'audit',
      summary: 'Check the chain, the anchors on GitHub and the blob store; exit 4 if anything is reported',
      usage: 'nova audit',
      positionals: [],
      flags: [],
      examples: ['nova audit', 'nova audit --json'],
      run: async (context) => {
        const report = await callService<AuditReport>(AUDIT_OP, undefined, { env: context.env, cwd: context.cwd });
        const line = summary(report);
        if (line !== '') context.streams.stderr(`nova: ${line}\n`);
        return {
          data: report,
          human: renderAudit(report),
          exitCode: report.ok ? 0 : REFUSED_EXIT,
        };
      },
    },
  ],
};
