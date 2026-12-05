import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseConfig } from '../../src/config/parse.ts';
import { STARTER_CONFIG } from '../../src/registry/init.ts';
import { configText, isRefused } from './helpers.ts';

/** The message of a refusal, for matching one problem among several. */
function messageOf(error: unknown): string {
  return String((error as { message?: unknown }).message ?? '');
}

test('NFR-08.3 poll_seconds accepts only 15 to 900', () => {
  for (const seconds of [15, 60, 900]) {
    assert.equal(parseConfig(configText({ poll_seconds: seconds })).poll_seconds, seconds);
  }
  for (const seconds of [0, 14, 901, 3600]) {
    assert.throws(
      () => parseConfig(configText({ poll_seconds: seconds })),
      (error: unknown) => isRefused(error) && /poll_seconds must be from 15 to 900/.test(messageOf(error)),
    );
  }
  assert.throws(
    () => parseConfig(configText({ poll_seconds: 15.5 })),
    (error: unknown) => isRefused(error) && /poll_seconds must be from 15 to 900/.test(messageOf(error)),
  );
});

test('a config that cannot be applied is refused with the line of every problem', () => {
  const text = `version: 1
default_profile: standard
branches:
  main: protected
checks: {}
profiles:
  standard:
    checks: []
rules: []
`;
  assert.throws(
    () => parseConfig(text),
    (error: unknown) => isRefused(error) && /line 3/.test(messageOf(error)) && /branches/.test(messageOf(error)),
  );

  const broken = `version: 1
default_profile: standard
checks: [
profiles: {}
rules: []
`;
  // The parser's own position is the one shown: it knows where the file stopped making sense.
  assert.throws(
    () => parseConfig(broken),
    (error: unknown) => isRefused(error) && /line \d+/.test(messageOf(error)),
  );
});

test('unknown profile and check names are refused, and so is a profile nothing declares', () => {
  assert.throws(
    () => parseConfig(configText({ default_profile: 'full' })),
    (error: unknown) => isRefused(error) && /default_profile names "full"/.test(messageOf(error)),
  );

  const unknownProfile = configText({
    profiles: { standard: { checks: [] }, full: { checks: [] } },
    rules: [{ source: 'feature/*', target: 'develop', merger: 'owner', profile: 'missing' }],
  });
  assert.throws(
    () => parseConfig(unknownProfile),
    (error: unknown) => isRefused(error) && /rule 1 names the profile "missing"/.test(messageOf(error)),
  );

  const unknownCheck = configText({
    profiles: { standard: { checks: ['unit'] } },
  });
  assert.throws(
    () => parseConfig(unknownCheck),
    (error: unknown) => isRefused(error) && /profile "standard" names the check "unit"/.test(messageOf(error)),
  );
});

test('a rule that names Nova without a method is refused', () => {
  const text = configText({
    rules: [{ source: 'feature/*', target: 'develop', merger: 'nova', profile: 'standard' }],
  });
  assert.throws(
    () => parseConfig(text),
    (error: unknown) => isRefused(error) && /rule 1 names Nova/.test(messageOf(error)) && /method/.test(messageOf(error)),
  );

  const known = configText({
    rules: [{ source: 'feature/*', target: 'develop', merger: 'nova', profile: 'standard', method: 'squash' }],
  });
  assert.equal(parseConfig(known).rules[0]?.method, 'squash');

  const nonsense = configText({
    rules: [{ source: 'feature/*', target: 'develop', merger: 'owner', profile: 'standard', method: 'fast-forward' }],
  });
  assert.throws(
    () => parseConfig(nonsense),
    (error: unknown) => isRefused(error) && /method must be merge, squash or rebase/.test(messageOf(error)),
  );
});

test('values outside their allowed range are refused, each named', () => {
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ version: 2 }, /version must be 1/],
    [{ lease_hours: 0 }, /lease_hours must be from 1 to 72/],
    [{ lease_hours: 73 }, /lease_hours must be from 1 to 72/],
    [{ waiver_days: 0 }, /waiver_days must be from 1 to 90/],
    [{ waiver_days: 91 }, /waiver_days must be from 1 to 90/],
    [
      { checks: { unit: { run: 'npm test', timeout_seconds: 0, proves: 'tests pass' } } },
      /timeout_seconds must be from 1 to 7200/,
    ],
    [{ specs: 'docs/specs/*.md' }, /specs must be a list of file globs/],
    [{ checks: { Unit: { run: 'npm test', proves: 'tests pass' } } }, /"Unit" is not a check name/],
    [{ checks: { unit: { run: 'npm test' } } }, /check "unit" proves is required/],
    [
      { checks: { unit: { run: 'npm test', proves: 'tests pass', report: 'tap' } } },
      /report must be junit, go-test-json or none/,
    ],
  ];
  for (const [overrides, pattern] of cases) {
    assert.throws(() => parseConfig(configText(overrides)), (error: unknown) => isRefused(error) && pattern.test(messageOf(error)));
  }
});

test('duplicate check names are refused instead of silently kept', () => {
  const text = `version: 1
default_profile: standard
checks:
  unit:
    run: npm test
    proves: unit tests pass
  unit:
    run: npm test
    proves: unit tests pass again
profiles:
  standard:
    checks: [unit]
rules: []
`;
  assert.throws(
    () => parseConfig(text),
    (error: unknown) => isRefused(error) && /keys must be unique/i.test(messageOf(error)),
  );
});

test('the starter config parses with no rules and a profile that declares no checks', () => {
  const config = parseConfig(STARTER_CONFIG);
  assert.equal(config.version, 1);
  assert.deepEqual(config.specs, []);
  assert.deepEqual(config.rules, []);
  assert.equal(config.default_profile, 'standard');
  assert.deepEqual(Object.keys(config.checks), []);
  assert.deepEqual(config.profiles['standard']?.checks, []);
  assert.equal(config.profiles['standard']?.allowed_paths, null);
  assert.equal(config.poll_seconds, 60);
  assert.equal(config.lease_hours, 4);
  assert.equal(config.waiver_days, 14);
});

test('a rule needs both globs: a missing source or target is named', () => {
  const noTarget = configText({
    rules: [{ source: 'feature/*', merger: 'owner', profile: 'standard' }],
  });
  assert.throws(
    () => parseConfig(noTarget),
    (error: unknown) => isRefused(error) && /rule 1 needs a target glob/.test(messageOf(error)),
  );
  const noSource = configText({
    rules: [{ target: 'develop', merger: 'owner', profile: 'standard' }],
  });
  assert.throws(
    () => parseConfig(noSource),
    (error: unknown) => isRefused(error) && /rule 1 needs a source glob/.test(messageOf(error)),
  );
});
