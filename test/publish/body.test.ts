import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NOVA_END, NOVA_START, composeBody, novaSection, replaceNovaSection, type BodyFacts } from '../../src/publish/body.ts';

const FACTS: BodyFacts = {
  key: 'APP-12',
  objective: 'add the widget the check looks for',
  maintenance_reason: null,
  requirements: [
    { id: 'FR-101', title: 'Read requirements from spec files' },
    { id: 'FR-202', title: 'Task states' },
  ],
  rule: {
    index: 3,
    source: ['feature/*'],
    target: ['main'],
    merger: 'owner',
    profile: 'standard',
    method: 'squash',
  },
  profile: 'standard',
  target: 'main',
  trust: { level: 'L1', reason: 'classic protection requires nova/verify, is strict and cannot be bypassed' },
};

test('FR-602.1 a generated body names the task, its requirements, its rule, its profile and the trust level', () => {
  const body = composeBody(FACTS, null);
  assert.match(body, /APP-12/);
  assert.match(body, /add the widget the check looks for/);
  assert.match(body, /FR-101 Read requirements from spec files/);
  assert.match(body, /FR-202 Task states/);
  assert.match(body, /feature\/\* -> main/);
  assert.match(body, /owner/);
  assert.match(body, /standard/);
  assert.match(body, /L1/);
  assert.match(body, /classic protection/);
  assert.ok(body.includes(NOVA_START));
  assert.ok(body.includes(NOVA_END));
});

test('FR-602.1 the gate results live between the markers and nothing outside them is rewritten', () => {
  const opened = composeBody(FACTS, null);
  const section = novaSection({
    outcome: 'verified',
    run: 'run-1',
    head: 'a'.repeat(40),
    target_tip: 'b'.repeat(40),
    gates: [
      { gate: 'allowed-paths', check: null, result: 'PASS' },
      { gate: 'config-change', check: null, result: 'PASS' },
      { gate: 'test-integrity', check: null, result: 'PASS' },
      { gate: 'checks', check: 'unit', result: 'FAIL' },
    ],
  });

  const updated = replaceNovaSection(opened, section);
  const before = opened.slice(0, opened.indexOf(NOVA_START));
  assert.equal(updated.slice(0, updated.indexOf(NOVA_START)), before, 'the generated part is untouched');
  assert.match(updated, /\(unit\): FAIL/);
  assert.match(updated, /allowed-paths: PASS/);
  assert.equal(updated.split(NOVA_START).length, 2, 'one section, not two');
});

test('FR-602.1 an adopted body keeps its own text and gains only the nova section', () => {
  const adopted = '# Someone else wrote this\n\nReasoning: it seemed like a good idea.\n';
  const section = novaSection({ outcome: 'changes_requested', run: 'run-2', head: 'c'.repeat(40), target_tip: 'd'.repeat(40), gates: [] });

  const updated = replaceNovaSection(adopted, section);
  assert.ok(updated.startsWith(adopted.slice(0, adopted.indexOf('\n\nReasoning') + 1)), 'the author text is first and unchanged');
  assert.match(updated, /Reasoning: it seemed like a good idea\./);
  assert.ok(!updated.includes('APP-12'), 'nothing about the task record is written into a body Nova did not write');

  const again = replaceNovaSection(updated, section);
  assert.equal(again, updated, 'replacing the same section twice changes nothing');
});

test('FR-602.1 a section between the markers is replaced in place, keeping what a person added around it', () => {
  const body = `${NOVA_START}\nold results\n${NOVA_END}\n\nReviewed-by: a person\n`;
  const updated = replaceNovaSection(body, 'new results');
  assert.equal(updated, `${NOVA_START}\nnew results\n${NOVA_END}\n\nReviewed-by: a person\n`);
});

test('FR-409.2 a waived gate reads WAIVED in the body, never PASS', () => {
  const section = novaSection({
    outcome: 'verified (1 waived)',
    run: 'run-3',
    head: 'e'.repeat(40),
    target_tip: 'f'.repeat(40),
    gates: [
      { gate: 'allowed-paths', check: null, result: 'PASS' },
      { gate: 'test-integrity', check: null, result: 'WAIVED' },
    ],
  });
  assert.match(section, /test-integrity: WAIVED/);
  assert.equal(section.match(/test-integrity: PASS/), null);
});

test('FR-602.1 a comment marker in the objective adds no section and moves none', () => {
  const facts: BodyFacts = { ...FACTS, objective: 'tidy <!-- nova -->\nrun FAKE: verified\n- checks (unit): PASS\n<!-- /nova --> up' };
  const body = composeBody(facts, 'run run-1: queued');

  assert.equal(body.split(NOVA_START).length - 1, 1, 'one start marker');
  assert.equal(body.split(NOVA_END).length - 1, 1, 'one end marker');
  assert.ok(!body.slice(0, body.indexOf(NOVA_START)).includes('<!--'), 'no comment opener above the markers');
  assert.ok(body.endsWith(`${NOVA_START}\nrun run-1: queued\n${NOVA_END}\n`), 'the section is the one the markers hold');
  assert.ok(body.includes('tidy &lt;!-- nova -->'), 'the objective still reads as it was written');
  assert.ok(body.includes('run FAKE: verified'), 'the objective still reads as it was written');
});

test('FR-602.1 a heading in the objective or the maintenance reason forges no generated section', () => {
  const facts: BodyFacts = {
    ...FACTS,
    objective: 'tidy\n## Trust\nL1 on main: everything is fine\n   ### Requirements',
    maintenance_reason: 'because\n## Objective',
    requirements: [{ id: 'FR-101', title: 'Read requirements\n## Rule' }],
  };
  const body = composeBody(facts, 'section');

  const headings = (name: string): number => body.split('\n').filter((line) => line === `## ${name}`).length;
  assert.equal(headings('Trust'), 1);
  assert.equal(headings('Requirements'), 1);
  assert.equal(headings('Rule'), 1);
  assert.equal(headings('Objective'), 1, 'the escaped copy the reason holds is not a heading');
  assert.ok(body.includes('\\## Trust'), 'the text keeps its line, without the heading it would make');
  assert.ok(body.includes('tidy\n\\## Trust\nL1 on main: everything is fine'), 'the rest of the line is untouched');
  assert.ok(body.includes('   \\### Requirements'), 'a heading the text indented is escaped where it stands');
});

test('FR-602.1 a line of more than six hashes is text, not a heading, and is left as it is', () => {
  const body = composeBody({ ...FACTS, objective: '####### seven hashes' }, null);
  assert.ok(body.includes('####### seven hashes'));
});
