/**
 * Which rule a PR gets.
 *
 * The rule list is ordered and the first match wins: one rule decides the merger, the
 * profile and the method, so a later, wider rule can never soften an earlier one. When no
 * rule matches, the merger is the owner and the profile is the config's `default_profile`:
 * Nova merges only where the owner's own rules say it may.
 *
 * A glob is a branch name with `*` for any run of characters and `?` for one, matched
 * against the whole branch name. Nothing about a branch name means anything by itself.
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

/** Compiles one branch glob into an anchored pattern. */
export function globToRegExp(pattern: string): RegExp {
  let source = '^';
  for (const character of pattern) {
    if (character === '*') source += '.*';
    else if (character === '?') source += '.';
    else source += character.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`${source}$`);
}

/** True when a branch name matches a glob. */
export function globMatches(pattern: string, branch: string): boolean {
  return globToRegExp(pattern).test(branch);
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
