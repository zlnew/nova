/**
 * Approving a spec version: one owner decision.
 *
 * The kind supplies nothing of its own: the facts are the working copy of the file, the diff
 * against the version that binds now, and the digests of both, and the effect records the
 * version the owner saw. Preparing the facts is also where the file is checked: a file whose
 * ids collide within the project, or that names a check the approved `nova.yaml` does not
 * declare, cannot reach the owner at all. A criterion that writes no pointer is approved: it is
 * shown as "no test" rather than refused, so one such line does not stop the whole file.
 */
import type { DecisionKind } from '../decisions/kinds.ts';
import { applySpecApproval, approvalFacts } from './approved.ts';
import { SPEC_APPROVE_KIND } from './names.ts';

export { SPEC_APPROVE_KIND } from './names.ts';

export const specApproveKind: DecisionKind = {
  name: SPEC_APPROVE_KIND,
  facts: (db, subject, input, env) => approvalFacts(db, subject, input, env),
  effect: (db, decision, env) => applySpecApproval(db, decision, env),
};
