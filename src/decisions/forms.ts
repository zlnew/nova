/**
 * The forms that start an owner decision from a page.
 *
 * This is data only: one entry per startable kind, the visible fields each one asks for, and the
 * fixed values the page supplies as hidden inputs. It holds no HTML and imports nothing that
 * reaches the database, so the pages and the tests read the same table the listener validates
 * against. The server renders the fields from it; a field name that drifts from what a kind's
 * `facts()` reads is caught by the drift-guard test.
 *
 * `subject` is the category of the thing being decided. The hidden `subject` value a form sends
 * is the actual record — a task key, a repo id, a branch, a waiver id — which the page that shows
 * the item knows. `fixed` names the other input keys the page already knows, so the owner is
 * never asked for something the page can supply itself.
 */
export type DecisionFieldType = 'text' | 'number' | 'choice';

/** One visible input of a start form. */
export interface DecisionField {
  readonly name: string;
  readonly label: string;
  readonly type: DecisionFieldType;
  readonly required: boolean;
  /** The values a `choice` input offers. */
  readonly choices?: readonly string[];
  /** Bounds a `number` input accepts. */
  readonly min?: number;
  readonly max?: number;
  /** Another field whose chosen value makes this one necessary (`note` after `changes`). */
  readonly requiredWith?: string;
}

/** The category of record a decision is about. */
export type DecisionSubject = 'task' | 'repo' | 'branch' | 'waiver' | 'outside' | 'pr' | 'spec';

/** One kind the web UI may start from the page that shows the item. */
export interface StartableKind {
  readonly kind: string;
  readonly label: string;
  readonly subject: DecisionSubject;
  readonly fields: readonly DecisionField[];
  readonly fixed: readonly string[];
}

/**
 * The eleven decision items of FR-802, with pause and resume as two forms, minus the two that
 * are terminal only (the passphrase reset and the restore record). The order is the order a
 * reader meets them on the pages, not an order of importance.
 */
export const STARTABLE_KINDS: readonly StartableKind[] = [
  {
    kind: 'config.approve',
    label: 'Approve this config version',
    subject: 'repo',
    fields: [],
    fixed: [],
  },
  {
    kind: 'spec.approve',
    label: 'Approve this spec version',
    subject: 'spec',
    fields: [],
    // The spec path comes from the draft row the form sits beside, not from the owner.
    fixed: ['path'],
  },
  {
    kind: 'task.approve',
    label: 'Approve this task',
    subject: 'task',
    fields: [],
    fixed: [],
  },
  {
    kind: 'task.cancel',
    label: 'Cancel this task',
    subject: 'task',
    fields: [],
    fixed: [],
  },
  {
    kind: 'task.review',
    label: 'Record this review',
    subject: 'task',
    fields: [
      { name: 'decision', label: 'Decision', type: 'choice', required: true, choices: ['accept', 'changes'] },
      { name: 'note', label: 'Note for the next holder', type: 'text', required: false, requiredWith: 'changes' },
    ],
    fixed: [],
  },
  {
    kind: 'task.unblock',
    label: 'Unblock this task',
    subject: 'task',
    fields: [],
    fixed: [],
  },
  {
    kind: 'waiver.grant',
    label: 'Grant a waiver',
    subject: 'task',
    fields: [
      { name: 'gate', label: 'Gate', type: 'choice', required: true, choices: ['config-change', 'test-integrity'] },
      { name: 'rationale', label: 'Why this gate may fail', type: 'text', required: true },
      { name: 'risk', label: 'What accepting it risks', type: 'text', required: true },
      { name: 'days', label: 'Days', type: 'number', required: false, min: 1, max: 90 },
    ],
    // One of `task` or `pr` names the target; the page supplies the one it shows.
    fixed: ['task'],
  },
  {
    kind: 'waiver.revoke',
    label: 'Revoke this waiver',
    subject: 'waiver',
    fields: [],
    fixed: [],
  },
  {
    kind: 'outside.ack',
    label: 'Acknowledge this outside work',
    subject: 'outside',
    fields: [],
    fixed: [],
  },
  {
    kind: 'target.pause',
    label: 'Pause merges into this target',
    subject: 'branch',
    fields: [],
    fixed: ['repo'],
  },
  {
    kind: 'target.resume',
    label: 'Resume merges into this target',
    subject: 'branch',
    fields: [],
    fixed: ['repo'],
  },
  {
    kind: 'pr.open',
    label: 'Open or adopt a pull request',
    subject: 'pr',
    fields: [
      { name: 'source', label: 'Source branch', type: 'text', required: true },
      { name: 'target', label: 'Target branch', type: 'text', required: true },
      { name: 'number', label: 'Pull request number, to adopt rather than open', type: 'number', required: false, min: 1 },
    ],
    fixed: ['repo'],
  },
];

/** The one table entry named by a kind, or undefined when the kind is not startable from a page. */
export function startableKindOf(kind: string): StartableKind | undefined {
  return STARTABLE_KINDS.find((entry) => entry.kind === kind);
}
