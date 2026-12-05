/**
 * Approving a `nova.yaml` version: one owner decision.
 *
 * The kind supplies nothing of its own: the facts are the working copy, the diff and the
 * rule list the owner is shown, and the effect records the version the owner saw.
 */
import type { DecisionKind } from '../decisions/kinds.ts';
import { applyConfigApproval, approvalFacts } from './approved.ts';
import { CONFIG_APPROVE_KIND } from './names.ts';

export { CONFIG_APPROVE_KIND } from './names.ts';

export const configApproveKind: DecisionKind = {
  name: CONFIG_APPROVE_KIND,
  facts: (db, subject, input, env) => approvalFacts(db, subject, input, env),
  effect: (db, decision, env) => applyConfigApproval(db, decision, env),
};
