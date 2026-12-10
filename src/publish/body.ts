/**
 * The body Nova writes on a pull request it manages.
 *
 * Two halves, kept apart on purpose. The part above the markers is generated from the task
 * record — the key, the objective, the requirements it cites with their titles, the rule that
 * governs it, the profile it runs and the trust level of its target — and Nova writes it when it
 * opens the pull request. The part between `<!-- nova -->` and `<!-- /nova -->` holds the gate
 * results, and every run replaces it.
 *
 * A body Nova did not write is never rewritten: on a pull request Nova adopted, only the marked
 * section is added or replaced, so what a person wrote around it stays exactly as it was.
 */

import { oneLine } from './title.ts';

/** The marker the section a run writes starts with. */
export const NOVA_START = '<!-- nova -->';

/** The marker that section ends with. */
export const NOVA_END = '<!-- /nova -->';

/** One requirement a task cites, as the body names it. */
export interface BodyRequirement {
  readonly id: string;
  readonly title: string;
}

/** The rule a pull request matched, as the body states it. */
export interface BodyRule {
  /** Index into the approved rule list, 0-based; -1 when no rule matched. */
  readonly index: number;
  readonly source: readonly string[];
  readonly target: readonly string[];
  readonly merger: string;
  readonly profile: string;
  readonly method: string | null;
}

/**
 * The generated half of a pull request that belongs to no task.
 *
 * There is no task record to write from: what a reader needs is what the pull request is, which
 * branches it joins, the rule that governs it, the profile it is verified with and how far
 * GitHub holds the target. The marked section below it is the same as everywhere else.
 */
export interface PrBodyFacts {
  readonly source: string;
  readonly target: string;
  readonly rule: BodyRule;
  readonly profile: string;
  readonly trust: { readonly level: 'L0' | 'L1'; readonly reason: string };
}

/** Everything the generated half of the body is built from. */
export interface BodyFacts {
  readonly key: string;
  readonly objective: string;
  readonly maintenance_reason: string | null;
  readonly requirements: readonly BodyRequirement[];
  readonly rule: BodyRule;
  readonly profile: string;
  readonly target: string;
  readonly trust: { readonly level: 'L0' | 'L1'; readonly reason: string };
}

/** One gate's result, as the marked section lists it. */
export interface BodyGate {
  readonly gate: string;
  /** The check's own name, or null for a gate that runs no check. */
  readonly check: string | null;
  readonly result: string;
}

export interface SectionInput {
  readonly outcome: string;
  readonly run: string;
  readonly head: string;
  readonly target_tip: string;
  readonly gates: readonly BodyGate[];
}

/** The gate results as the marked section writes them. */
export function novaSection(input: SectionInput): string {
  const lines = [`run ${input.run}: ${input.outcome}`];
  if (input.gates.length === 0) lines.push('- no gate was recorded');
  for (const gate of input.gates) {
    const name = gate.check === null ? gate.gate : `${gate.gate} (${gate.check})`;
    lines.push(`- ${name}: ${gate.result}`);
  }
  lines.push('', `head ${input.head}, target ${input.target_tip}`);
  return lines.join('\n');
}

/**
 * Text the body carries, written so that it cannot be read as part of the body's own structure.
 *
 * Part of the generated half comes from an agent: the objective, the maintenance reason, and the
 * titles of the requirements a task cites. A comment marker or a heading placed there would
 * otherwise forge one of the generated sections, or take the place of the one the markers hold.
 * Both are written as text that reads the same and does neither: a comment loses its opening
 * bracket, and a line that would be a heading loses its `#`.
 */
function readableText(text: string): string {
  return text
    .split('<!--')
    .join('&lt;!--')
    .split('\n')
    .map((line) => (/^[ \t]{0,3}#{1,6}([ \t]|$)/.test(line) ? line.replace('#', '\\#') : line))
    .join('\n');
}

/** The rule as one line: every glob it matched, then who merges and how. */
function ruleLine(rule: BodyRule): string {
  const method = rule.method === null ? 'the target default' : rule.method;
  if (rule.index < 0) return `no rule matched: the owner merges, profile ${rule.profile}, method ${method}`;
  return `rule ${String(rule.index + 1)}: ${rule.source.join(', ')} -> ${rule.target.join(', ')}, merger ${rule.merger}, profile ${rule.profile}, method ${method}`;
}

/** The generated half: everything a reader needs to know what this pull request is. */
function generatedHalf(facts: BodyFacts): string {
  const objective = readableText(facts.objective);
  const lines = [`# ${facts.key}: ${oneLine(objective)}`, '', '## Objective', objective, ''];

  if (facts.maintenance_reason !== null && facts.maintenance_reason.trim() !== '') {
    lines.push('## Maintenance reason', readableText(facts.maintenance_reason), '');
  }

  lines.push('## Requirements');
  if (facts.requirements.length === 0) lines.push('- none cited');
  for (const requirement of facts.requirements) lines.push(`- ${requirement.id} ${readableText(requirement.title)}`);
  lines.push('');

  lines.push('## Rule', ruleLine(facts.rule), '');
  lines.push('## Profile', facts.profile, '');
  lines.push('## Trust', `${facts.trust.level} on ${facts.target}: ${facts.trust.reason}`, '');
  return lines.join('\n');
}

/** A generated body, with the marked section already in place. */
export function composeBody(facts: BodyFacts, section: string | null): string {
  return replaceNovaSection(generatedHalf(facts), section ?? '');
}

/** The generated half of a pull request that belongs to no task. */
function generatedPrHalf(facts: PrBodyFacts): string {
  const lines = [
    `# ${facts.source} -> ${facts.target}`,
    '',
    'This pull request belongs to no task: Nova verifies it with the rule below.',
    '',
    '## Rule',
    ruleLine(facts.rule),
    '',
    '## Profile',
    facts.profile,
    '',
    '## Trust',
    `${facts.trust.level} on ${facts.target}: ${facts.trust.reason}`,
    '',
  ];
  return lines.join('\n');
}

/** A body for a pull request that belongs to no task, with the marked section in place. */
export function composePrBody(facts: PrBodyFacts, section: string | null): string {
  return replaceNovaSection(generatedPrHalf(facts), section ?? '');
}

/**
 * Puts `section` between the markers, adding the markers when the body holds none.
 *
 * The text outside the markers is never touched, which is what makes this safe on a body
 * somebody else wrote: a pull request Nova adopted gains the section at its end and keeps every
 * line it already had.
 */
export function replaceNovaSection(body: string, section: string): string {
  const start = body.indexOf(NOVA_START);
  const end = body.indexOf(NOVA_END);
  const filled = `${NOVA_START}\n${section.trim()}\n${NOVA_END}`;

  if (start !== -1 && end > start) {
    return `${body.slice(0, start)}${filled}${body.slice(end + NOVA_END.length)}`;
  }
  const trimmed = body.trimEnd();
  return trimmed === '' ? `${filled}\n` : `${trimmed}\n\n${filled}\n`;
}
