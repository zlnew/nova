/**
 * Which rule a PR gets.
 *
 * The rule list is ordered and the first match wins: one rule decides the merger, the
 * profile and the method, so a later, wider rule can never soften an earlier one. When no
 * rule matches, the merger is the owner and the profile is the config's `default_profile`:
 * Nova merges only where the owner's own rules say it may.
 *
 * A glob is a branch name with `*` for any run of characters and `?` for one, matched
 * against the whole branch name. Matching walks the two names with one remembered star
 * position, so a pattern of many stars stays bounded; building a regular expression from a
 * pattern would let an owner's own rule list stall the service. Nothing about a branch name
 * means anything by itself.
 */
import type { Config, MergeMethod, Merger } from './model.ts';

/** What one PR's source and target branches resolve to. */
export interface RuleSelection {
  /** Index into the config's rule list; -1 when no rule matched. */
  readonly rule_index: number;
  /** The matched rule's source globs; empty when none matched. */
  readonly source: readonly string[];
  /** The matched rule's target globs; empty when none matched. */
  readonly target: readonly string[];
  readonly merger: Merger;
  readonly profile: string;
  readonly method: MergeMethod | null;
}

/**
 * True when a branch name matches a glob.
 *
 * On a mismatch the scan resumes one character after the last star, which is what keeps the
 * worst case at the product of the two lengths: no step is ever taken twice for one star.
 */
export function globMatches(pattern: string, branch: string): boolean {
  let p = 0;
  let b = 0;
  let star = -1;
  let resume = 0;

  while (b < branch.length) {
    if (p < pattern.length && (pattern[p] === '?' || pattern[p] === branch[b])) {
      p += 1;
      b += 1;
      continue;
    }
    if (p < pattern.length && pattern[p] === '*') {
      star = p;
      resume = b;
      p += 1;
      continue;
    }
    if (star === -1) return false;
    p = star + 1;
    resume += 1;
    b = resume;
  }

  while (p < pattern.length && pattern[p] === '*') p += 1;
  return p === pattern.length;
}

function anyMatches(globs: readonly string[], branch: string): boolean {
  return globs.some((glob) => globMatches(glob, branch));
}

/** The first rule matching both branches, or the owner's fallback when none does. */
export function matchRule(config: Config, source: string, target: string): RuleSelection {
  for (const [index, rule] of config.rules.entries()) {
    if (!anyMatches(rule.source, source)) continue;
    if (!anyMatches(rule.target, target)) continue;
    return {
      rule_index: index,
      source: rule.source,
      target: rule.target,
      merger: rule.merger,
      profile: rule.profile,
      method: rule.method,
    };
  }
  return {
    rule_index: -1,
    source: [],
    target: [],
    merger: 'owner',
    profile: config.default_profile,
    method: null,
  };
}
