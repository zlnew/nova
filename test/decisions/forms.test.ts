/**
 * The drift guard for the table of startable forms.
 *
 * Every entry must carry the field names the decision's `facts()` actually reads. Preparing it
 * with exactly the declared required fields (and the fixed values its page supplies) is enough
 * to prove that: a renamed field leaves the kind without a value it needs, and the prepare
 * refuses instead of returning a digest.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareDecision } from '../../src/decisions/challenge.ts';
import { BUILT_IN_DECISION_KINDS, createDecisionKinds, type DecisionValues } from '../../src/decisions/kinds.ts';
import { STARTABLE_KINDS, type StartableKind } from '../../src/decisions/forms.ts';
import { openSubject } from '../../src/nontask/manage.ts';
import {
  KEYS,
  OPEN_SOURCE,
  OPEN_TARGET,
  OUTSIDE_ID,
  REPO_ID,
  SPEC_PATH,
  TARGET_PAUSED,
  TARGET_PLAIN,
  WAIVER_ID,
  startableBox,
} from './startable-fixture.ts';

/** The subject value a page supplies for one entry. */
function subjectOf(entry: StartableKind): string {
  switch (entry.kind) {
    case 'config.approve':
    case 'spec.approve':
      return REPO_ID;
    case 'task.approve':
      return KEYS.proposed;
    case 'task.cancel':
      return KEYS.proposed;
    case 'task.review':
      return KEYS.review;
    case 'task.unblock':
      return KEYS.blocked;
    case 'waiver.grant':
      return KEYS.needsApproval;
    case 'waiver.revoke':
      return WAIVER_ID;
    case 'outside.ack':
      return OUTSIDE_ID;
    case 'target.pause':
      return TARGET_PLAIN;
    case 'target.resume':
      return TARGET_PAUSED;
    case 'pr.open':
      return openSubject(OPEN_SOURCE, OPEN_TARGET);
    default:
      throw new Error(`no subject is seeded for ${entry.kind}`);
  }
}

/** Values the page supplies as hidden inputs, by input name. */
const FIXED: Readonly<Record<string, string>> = {
  path: SPEC_PATH,
  task: KEYS.needsApproval,
  repo: REPO_ID,
};

/** One value for each declared field, so a required one is always present. */
const FIELDS: Readonly<Record<string, string | number>> = {
  decision: 'accept',
  note: 'read it twice',
  gate: 'config-change',
  rationale: 'checked by hand',
  risk: 'a gate reads WAIVED',
  days: 7,
  source: OPEN_SOURCE,
  target: OPEN_TARGET,
  number: 12,
};

/** The input one form sends: its fixed values and every field it declares. */
function inputOf(entry: StartableKind): DecisionValues {
  const input: DecisionValues = {};
  for (const key of entry.fixed) input[key] = FIXED[key];
  for (const field of entry.fields) {
    if (!field.required && field.requiredWith === undefined) continue;
    const value = FIELDS[field.name];
    if (value === undefined) throw new Error(`no value is seeded for ${entry.kind} field "${field.name}"`);
    input[field.name] = value;
  }
  return input;
}

test('[FR-804.8] every startable kind prepares with its declared required fields', () => {
  const box = startableBox();
  try {
    const kinds = createDecisionKinds(BUILT_IN_DECISION_KINDS);
    assert.equal(STARTABLE_KINDS.length, 12, 'the table holds the eleven items of FR-802, with pause and resume apart');
    const names = STARTABLE_KINDS.map((entry) => entry.kind);
    assert.equal(new Set(names).size, names.length, 'no kind is listed twice');

    for (const entry of STARTABLE_KINDS) {
      const prepared = prepareDecision(
        kinds,
        box.db,
        { kind: entry.kind, subject: subjectOf(entry), input: inputOf(entry) },
        box.env,
      );
      assert.match(prepared.digest, /^[0-9a-f]{8}$/, `${entry.kind} returns the digest of what the owner will see`);
      assert.equal(prepared.shown.kind, entry.kind, `${entry.kind} prepares as itself`);
      assert.equal(prepared.shown.subject, subjectOf(entry), `${entry.kind} is about the page's item`);
    }
    const pr = STARTABLE_KINDS.find((entry) => entry.kind === 'pr.open');
    assert.ok(pr !== undefined);
    assert.equal(
      openSubject(OPEN_SOURCE, OPEN_TARGET),
      `${OPEN_SOURCE} -> ${OPEN_TARGET}`,
      'the opening subject is the one the pull request operation checks',
    );
  } finally {
    box.dispose();
  }
});

test('[FR-804.8] the table names only the kinds this build serves', () => {
  const kinds = createDecisionKinds(BUILT_IN_DECISION_KINDS);
  for (const entry of STARTABLE_KINDS) {
    assert.ok(kinds.get(entry.kind) !== undefined, `${entry.kind} is registered in the service`);
  }
});
