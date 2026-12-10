import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderListing } from '../../src/cli/commands/spec.ts';
import type { SpecListing } from '../../src/specs/approved.ts';

/** A listing of one file whose criteria split the way a pointer can: none, and one. */
const LISTING: SpecListing = {
  repo: 'acme/app',
  files: [
    {
      path: 'docs/specs/requirements.md',
      digest: 'a'.repeat(64),
      approved_digest: null,
      changed: true,
      problems: [],
      requirements: [
        {
          id: 'FR-101',
          title: 'Read requirements from files',
          domain: null,
          phase: 1,
          text: '',
          line: 1,
          acs: [
            { id: 'FR-101.1', requirement: 'FR-101', text: 'One needs no test.', verify: [], line: 2 },
            { id: 'FR-101.2', requirement: 'FR-101', text: 'Two is proven.', verify: ['auto'], line: 3 },
          ],
        },
      ],
    },
  ],
};

test('FR-101.3 the listing says no test for a criterion with no pointer, not a blank column', () => {
  assert.equal(
    renderListing(LISTING),
    [
      'docs/specs/requirements.md (no approved version, draft changes)',
      '  FR-101  phase 1  -  Read requirements from files',
      '    FR-101.1  no test  One needs no test.',
      '    FR-101.2  auto  Two is proven.',
      '',
    ].join('\n'),
  );
});
