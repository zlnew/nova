import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseConfig } from '../../src/config/parse.ts';
import { globMatches, matchRule } from '../../src/config/rules.ts';
import { STARTER_CONFIG } from '../../src/registry/init.ts';
import { configText } from './helpers.ts';

const RULES = configText({
  profiles: {
    standard: { checks: [] },
    full: { checks: [], owner_review: true },
  },
  rules: [
    { source: 'feature/*', target: 'dev/*', merger: 'nova', profile: 'standard', method: 'squash' },
    { source: 'feature/*', target: 'dev/*', merger: 'owner', profile: 'full', method: 'merge' },
    { source: 'hotfix/*', target: ['develop', 'staging', 'release/*'], merger: 'owner', profile: 'full', method: 'merge' },
  ],
});

test('FR-605.1 the first rule whose source and target globs match decides merger, profile and method', () => {
  const config = parseConfig(RULES);

  // Two rules match; the first one alone decides, even though the second names a wider profile.
  const first = matchRule(config, 'feature/login', 'dev/ui');
  assert.equal(first.rule_index, 0);
  assert.equal(first.merger, 'nova');
  assert.equal(first.profile, 'standard');
  assert.equal(first.method, 'squash');

  // A list of target globs matches any of its entries.
  const listed = matchRule(config, 'hotfix/typo', 'release/2.0');
  assert.equal(listed.rule_index, 2);
  assert.equal(listed.merger, 'owner');
  assert.equal(listed.profile, 'full');
  assert.equal(listed.method, 'merge');

  // Globs are anchored and may not match a prefix only.
  assert.equal(globMatches('feature/*', 'feature/login'), true);
  assert.equal(globMatches('feature/*', 'featurex/login'), false);
  assert.equal(globMatches('feature/*', 'xfeature/login'), false);
  assert.equal(globMatches('release/?', 'release/2'), true);
  assert.equal(globMatches('release/?', 'release/20'), false);
});

test('FR-605.2 with no matching rule the merger is the owner and the profile is default_profile', () => {
  const config = parseConfig(RULES);
  for (const [source, target] of [
    ['feature/login', 'main'],
    ['chore/deps', 'develop'],
    ['hotfix/x', 'dev/ui'],
  ] as const) {
    const selection = matchRule(config, source, target);
    assert.equal(selection.rule_index, -1, `${source} -> ${target} matches no rule`);
    assert.equal(selection.merger, 'owner');
    assert.equal(selection.profile, 'standard');
    assert.equal(selection.method, null);
  }
});

test('FR-605.3 nothing is built in: no branch names, rules or profile names, and nova init writes no rules', () => {
  // The starter config is a profile with no checks and no rules at all.
  assert.match(STARTER_CONFIG, /^rules: \[\]$/m);
  const starter = parseConfig(STARTER_CONFIG);
  assert.deepEqual(starter.rules, []);
  assert.deepEqual(starter.profiles['standard']?.checks, []);

  // Branches get meaning only from the config: 'main', 'develop' and 'feature/x' fall through
  // to the owner on a config that declares no rule for them.
  for (const [source, target] of [
    ['feature/x', 'main'],
    ['feature/x', 'develop'],
    ['main', 'feature/x'],
    ['trunk', 'production'],
  ] as const) {
    assert.equal(matchRule(starter, source, target).rule_index, -1);
    assert.equal(matchRule(starter, source, target).merger, 'owner');
  }

  // A config is free to name its own branches and profiles, and then those decide.
  const own = parseConfig(
    configText({
      default_profile: 'billing',
      profiles: { billing: { checks: [] }, audit: { checks: [] } },
      rules: [{ source: 'trunk', target: 'production', merger: 'nova', profile: 'audit', method: 'rebase' }],
    }),
  );
  const selection = matchRule(own, 'trunk', 'production');
  assert.equal(selection.rule_index, 0);
  assert.equal(selection.merger, 'nova');
  assert.equal(selection.profile, 'audit');
  assert.equal(selection.method, 'rebase');
  assert.equal(matchRule(own, 'feature/x', 'main').profile, 'billing');
});

test('no source file carries a built-in branch, rule or profile list', () => {
  const names = ['main', 'master', 'develop', 'development', 'release', 'feature', 'hotfix'];
  for (const file of ['parse.ts', 'rules.ts', 'model.ts']) {
    const source = readFileSync(new URL(`../../src/config/${file}`, import.meta.url), 'utf8');
    for (const name of names) {
      assert.equal(
        new RegExp(`['"\`]${name}['"\`]`).test(source),
        false,
        `${file} must not name the branch "${name}"`,
      );
    }
  }
});

test('a glob full of stars cannot stall the service', () => {
  // A regex built by turning each '*' into '.*' backtracks exponentially on this pair; a
  // glob matcher that walks the string stays bounded.
  const pattern = `${'*a'.repeat(30)}b`;
  const branch = 'a'.repeat(40);
  const started = performance.now();
  assert.equal(globMatches(pattern, branch), false);
  assert.equal(globMatches(`${'*a'.repeat(4)}b`, 'a'.repeat(20)), false);
  assert.equal(globMatches(`${'*a'.repeat(4)}`, 'a'.repeat(20)), true);
  assert.ok(performance.now() - started < 500, 'glob matching is not exponential');
});
