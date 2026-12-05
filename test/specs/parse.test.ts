import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatProblems, parseSpec } from '../../src/specs/parse.ts';

const VALID = `---
id: app-v1
type: spec
phase: 1
---

# App — requirements

**How to read this file.** Prose above the first requirement is not a requirement.

- Defaults live in the config.

### FR-101 Read requirements from files · business-rule
Source: an owner note
- FR-101.1 WHEN Nova reads a spec folder, it SHALL list every requirement. Verify: auto
- FR-101.2 IF two requirements share an id, Nova SHALL refuse. Verify: check:unit; manual

### FR-102 Approve a version
- FR-102.1 Nova SHALL store the sha256 of what it approved. Verify: T-SPEC-7
`;

test('a spec file is read into requirements and ACs with id, phase, domain and Verify pointers', () => {
  const parsed = parseSpec(VALID);
  assert.deepEqual(parsed.problems, []);
  assert.equal(parsed.requirements.length, 2);

  const [first, second] = parsed.requirements;
  assert.equal(first?.id, 'FR-101');
  assert.equal(first?.title, 'Read requirements from files');
  assert.equal(first?.domain, 'business-rule');
  assert.equal(first?.phase, 1);
  assert.equal(first?.text, 'Source: an owner note');
  assert.equal(first?.line, 13);
  assert.deepEqual(
    first?.acs.map((ac) => [ac.id, ac.requirement, ac.text, [...ac.verify]]),
    [
      ['FR-101.1', 'FR-101', 'WHEN Nova reads a spec folder, it SHALL list every requirement.', ['auto']],
      ['FR-101.2', 'FR-101', 'IF two requirements share an id, Nova SHALL refuse.', ['check:unit', 'manual']],
    ],
  );

  assert.equal(second?.id, 'FR-102');
  assert.equal(second?.title, 'Approve a version');
  assert.equal(second?.domain, null, 'a heading without a domain has none');
  assert.deepEqual(second?.acs.map((ac) => [...ac.verify]), [['T-SPEC-7']]);
});

test('a heading `## Phase <n>` changes the phase for what follows', () => {
  const parsed = parseSpec(`---
phase: 3
---

### FR-101 First
- FR-101.1 One. Verify: auto

## Phase 2

### FR-102 Second
- FR-102.1 Two. Verify: auto
`);
  assert.deepEqual(parsed.problems, []);
  assert.deepEqual(
    parsed.requirements.map((requirement) => [requirement.id, requirement.phase]),
    [
      ['FR-101', 3],
      ['FR-102', 2],
    ],
  );
});

test('a file without a phase in its front matter is phase 1', () => {
  const parsed = parseSpec(`### FR-101 First\n- FR-101.1 One. Verify: auto\n`);
  assert.deepEqual(parsed.problems, []);
  assert.equal(parsed.requirements[0]?.phase, 1);
});

test('an AC without a Verify pointer is a problem, named with its line', () => {
  const parsed = parseSpec(`### FR-101 First
- FR-101.1 One with no pointer.
- FR-101.2 Two with an empty one. Verify:
`);
  assert.equal(parsed.requirements[0]?.acs.length, 2);
  assert.deepEqual(formatProblems(parsed.problems), [
    'line 2: AC FR-101.1 has no Verify pointer',
    'line 3: AC FR-101.2 has no Verify pointer',
  ]);
});

test('a Verify pointer outside the allowed forms is a problem', () => {
  const parsed = parseSpec(`### FR-101 First\n- FR-101.1 One. Verify: probably; check:Unit\n`);
  assert.deepEqual(formatProblems(parsed.problems), [
    'line 2: AC FR-101.1 has a Verify pointer that is not one of auto, manual, exit <text>, check:<name> or a T-id: "probably"',
    'line 2: AC FR-101.1 the check name in "check:Unit" is not a check name',
  ]);
});

test('an AC id must start with its requirement id', () => {
  const parsed = parseSpec(`### FR-101 First\n- FR-102.1 One. Verify: auto\n`);
  assert.deepEqual(formatProblems(parsed.problems), [
    'line 2: AC FR-102.1 does not start with the requirement id FR-101',
  ]);
});

test('two requirements or ACs with one id in a file are refused, naming both lines', () => {
  const requirements = parseSpec(`### FR-101 First
- FR-101.1 One. Verify: auto

### FR-101 Again
- FR-101.1 Two. Verify: auto
`);
  assert.deepEqual(formatProblems(requirements.problems), [
    'line 4: requirement id FR-101 is already declared at line 1',
    'line 5: AC id FR-101.1 is already declared at line 2',
  ]);
});

test('a heading carrying only a requirement id is a requirement without a title', () => {
  const parsed = parseSpec(`### FR-101\n- FR-101.1 One. Verify: auto\n`);
  assert.deepEqual(formatProblems(parsed.problems), ['line 1: requirement FR-101 has no title']);
});

test('front matter YAML that cannot be read is a problem, with the line in the file', () => {
  const broken = parseSpec(`---
phase: 1
phase: 2
---

### FR-101 First
- FR-101.1 One. Verify: auto
`);
  assert.deepEqual(formatProblems(broken.problems), ['line 3: Map keys must be unique']);

  const unterminated = parseSpec(`---
phase: [1
---

### FR-101 First
- FR-101.1 One. Verify: auto
`);
  assert.equal(unterminated.problems.length, 1);
  assert.equal(unterminated.problems[0]?.line, 2);
});

test('a YAML warning is a problem, never a note', () => {
  const parsed = parseSpec(`---
id: app-v1
tag: !!unknown x
phase: 1
---

### FR-101 First
- FR-101.1 One. Verify: auto
`);
  assert.deepEqual(formatProblems(parsed.problems), [
    'line 3: Unresolved tag: tag:yaml.org,2002:unknown',
  ]);
});

test('front matter that is not a mapping, and a phase that is not a whole number, are problems', () => {
  assert.deepEqual(formatProblems(parseSpec('---\n- a\n---\n').problems), [
    'line 2: the front matter must be a mapping of keys to values',
  ]);
  assert.deepEqual(formatProblems(parseSpec(`---\nphase: two\n---\n### FR-101 First\n- FR-101.1 One. Verify: auto\n`).problems), [
    'line 2: phase must be a whole number of 1 or more, not "two"',
  ]);
});

test('an unclosed front matter block is a problem and stops the read', () => {
  const parsed = parseSpec('---\nphase: 1\n\n### FR-101 First\n- FR-101.1 One. Verify: auto\n');
  assert.deepEqual(parsed.requirements, []);
  assert.deepEqual(formatProblems(parsed.problems), ['line 1: the front matter has no closing "---"']);
});

test('a spec file larger than 1 MiB is refused before it is parsed', () => {
  const parsed = parseSpec(`${'x'.repeat(1024 * 1024)}\n### FR-101 First\n- FR-101.1 One. Verify: auto\n`);
  assert.deepEqual(parsed.requirements, []);
  assert.equal(parsed.problems.length, 1);
  assert.match(String(parsed.problems[0]?.message), /larger than 1 MiB/);
});

test('an AC under a sub-heading of its requirement is still that requirement', () => {
  const parsed = parseSpec(`### FR-1 One
#### Acceptance
- FR-1.1 One. Verify: auto
`);
  assert.deepEqual(parsed.problems, []);
  assert.deepEqual(
    parsed.requirements.map((requirement) => [requirement.id, requirement.acs.map((ac) => ac.id)]),
    [['FR-1', ['FR-1.1']]],
  );
});

test('a heading that names a requirement id in another form is a problem, and its ACs are kept', () => {
  const parsed = parseSpec(`### FR-2: Title
- FR-2.1 One. Verify: auto
`);
  assert.deepEqual(formatProblems(parsed.problems), [
    'line 1: requirement FR-2 must be declared by a "### FR-2 <title> · <domain>" heading',
  ]);
  assert.deepEqual(
    parsed.requirements.map((requirement) => [requirement.id, requirement.title, requirement.acs.map((ac) => ac.id)]),
    [['FR-2', 'Title', ['FR-2.1']]],
  );
});

test('an AC with another marker, indented, or with none is a problem naming its line', () => {
  const parsed = parseSpec(`### FR-3 One
* FR-3.2 Two. Verify: auto
  - FR-3.3 Three. Verify: auto
1. FR-8.1 One. Verify: auto
FR-3.4 Four. Verify: auto
- FR-3.5 Five. Verify: auto
`);
  assert.deepEqual(formatProblems(parsed.problems), [
    'line 2: AC FR-3.2 must be declared by a "- " bullet at the left margin, under its requirement heading',
    'line 3: AC FR-3.3 must be declared by a "- " bullet at the left margin, under its requirement heading',
    'line 4: AC FR-8.1 must be declared by a "- " bullet at the left margin, under its requirement heading',
    'line 5: AC FR-3.4 must be declared by a "- " bullet at the left margin, under its requirement heading',
  ]);
  assert.deepEqual(parsed.requirements[0]?.acs.map((ac) => ac.id), ['FR-3.5']);
});

test('an AC line with no requirement heading above it is a problem, not a silent drop', () => {
  const parsed = parseSpec(`- FR-1.1 One. Verify: auto

### FR-1 One
- FR-1.2 Two. Verify: auto
`);
  assert.deepEqual(formatProblems(parsed.problems), ['line 1: AC FR-1.1 is not under a requirement heading']);
  assert.deepEqual(parsed.requirements[0]?.acs.map((ac) => ac.id), ['FR-1.2']);
});

test('a line that continues an AC is a problem, not lost text', () => {
  const parsed = parseSpec(`### FR-1 One
- FR-1.1 One. Verify: auto
  and this continues it.
`);
  assert.deepEqual(formatProblems(parsed.problems), [
    'line 3: this line follows AC FR-1.1 and is not part of it; an AC ends at the end of its line',
  ]);
});

test('headings and AC lines inside a fenced block are not read', () => {
  const parsed = parseSpec(`### FR-1 One

\`\`\`md
### FR-9 Not a requirement
- FR-9.1 Not an AC. Verify: auto
\`\`\`

- FR-1.1 One. Verify: auto
`);
  assert.deepEqual(parsed.problems, []);
  assert.deepEqual(
    parsed.requirements.map((requirement) => [requirement.id, requirement.acs.map((ac) => ac.id)]),
    [['FR-1', ['FR-1.1']]],
  );
});

test('an AC hidden behind markup is a problem, never a silent drop', () => {
  for (const line of [
    '- **FR-1.1** One. Verify: auto',
    '- `FR-1.1` One. Verify: auto',
    '- [ ] FR-1.1 One. Verify: auto',
    '> - FR-1.1 One. Verify: auto',
    '| FR-1.1 | One. | auto |',
  ]) {
    const parsed = parseSpec(`### FR-1 One\n${line}\n`);
    assert.deepEqual(
      formatProblems(parsed.problems),
      ['line 2: AC FR-1.1 must be declared by a "- " bullet at the left margin, under its requirement heading'],
      line,
    );
  }
});

test('a fence that is never closed is a problem, so what follows it is not lost silently', () => {
  const parsed = parseSpec('### FR-1 One\n- FR-1.1 One. Verify: auto\n```\n- FR-1.2 Two. Verify: auto\n');
  assert.deepEqual(formatProblems(parsed.problems), ['line 3: this code fence is never closed, so nothing after it is read']);
});

test('prose that merely looks like an id declares nothing', () => {
  const parsed = parseSpec(`## SHA-256 and storage

- UTF-8 text, no BOM.
ISO-8601 times are used.

### FR-1 One
Hashes use SHA-256.
- FR-1.1 One, as FR-2.1 does. Verify: auto
`);
  assert.deepEqual(parsed.problems, []);
  assert.deepEqual(
    parsed.requirements.map((requirement) => [requirement.id, requirement.acs.map((ac) => ac.id)]),
    [['FR-1', ['FR-1.1']]],
  );
});
