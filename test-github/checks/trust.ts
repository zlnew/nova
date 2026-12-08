/**
 * The trust test, run against the API itself.
 *
 * A target is trusted at the level GitHub's own protection earns it, so what these checks read
 * is GitHub's answer rather than a fixture's: classic protection requiring the status Nova
 * posts, a ruleset requiring it where classic protection holds nothing, and the bypass setting
 * that decides whether the account Nova borrows could merge unverified content anyway.
 */
import assert from 'node:assert/strict';
import { VERIFY_CONTEXT, readTrust, type TrustDecision } from '../../src/github/protection.ts';
import { classicProtection, createRuleset, putClassic, restoreClassic, type Suite } from '../harness.ts';
import type { Check } from './check.ts';

/** How long one wait for a protection read to settle may take. */
const SETTLE_STEPS = 15;
const SETTLE_WAIT_MS = 2_000;

/** The trust one branch decides, as the product decides it. */
function trustOfBranch(suite: Suite, branch: string): Promise<TrustDecision> {
  return readTrust(
    { owner: suite.owner, name: suite.name, branch, account: suite.account, admin: true },
    { env: suite.env, accounts: suite.accounts },
  );
}

/**
 * The trust a branch decides, read again while GitHub is still settling on a change.
 *
 * Classic protection and rulesets answer their own calls immediately, but the branch rules
 * GitHub computes from them are not always there on the next read, so a read that has not seen
 * the change yet is repeated rather than asserted on.
 */
async function trustWhen(
  suite: Suite,
  branch: string,
  settle: (decision: TrustDecision) => boolean,
): Promise<TrustDecision> {
  let last = await trustOfBranch(suite, branch);
  for (let step = 0; step < SETTLE_STEPS && !settle(last); step += 1) {
    await new Promise((done) => setTimeout(done, SETTLE_WAIT_MS));
    last = await trustOfBranch(suite, branch);
  }
  return last;
}

/** A branch of this suite's own, left unprotected, whose protection is put back at the end. */
async function bareBranch(suite: Suite, label: string): Promise<string> {
  const branch = await suite.createBranch(label);
  const before = await classicProtection(suite, branch);
  suite.cleanup.add(`the protection of ${branch}`, () => restoreClassic(suite, before));
  return branch;
}

export const TRUST_CHECKS: readonly Check[] = [
  {
    title:
      'T-GH-01 classic protection is L1 only while nova/verify is required, branches are strict and administrators cannot bypass',
    run: async (suite) => {
      const branch = await bareBranch(suite, 'trust-classic');

      await putClassic(suite, branch, { contexts: [VERIFY_CONTEXT], strict: true, enforceAdmins: true });
      const held = await trustWhen(suite, branch, (decision) => decision.level === 'L1');
      assert.equal(held.level, 'L1', JSON.stringify(held));
      assert.match(held.reason, /classic protection requires nova\/verify, is strict and cannot be bypassed/);

      // The status Nova posts stops being required: the target holds unverified content.
      await putClassic(suite, branch, { contexts: ['something/else'], strict: true, enforceAdmins: true });
      const wrongContext = await trustWhen(suite, branch, (decision) => decision.level === 'L0');
      assert.equal(wrongContext.level, 'L0', JSON.stringify(wrongContext));
      assert.equal(wrongContext.reason, 'nova/verify not required');

      // A required status that a head passes before the target moved is not a gate either.
      await putClassic(suite, branch, { contexts: [VERIFY_CONTEXT], strict: false, enforceAdmins: true });
      const loose = await trustWhen(suite, branch, (decision) => decision.reason === 'not strict');
      assert.equal(loose.level, 'L0', JSON.stringify(loose));
      assert.equal(loose.reason, 'not strict');

      // And the owner's own token can push past the check unless administrators are enforced.
      await putClassic(suite, branch, { contexts: [VERIFY_CONTEXT], strict: true, enforceAdmins: false });
      const bypassed = await trustWhen(suite, branch, (decision) => decision.reason === 'admins bypass');
      assert.equal(bypassed.level, 'L0', JSON.stringify(bypassed));
      assert.equal(bypassed.reason, 'admins bypass');
    },
  },
  {
    title:
      'T-GH-02 a branch protected only by a ruleset is L1 through its required check and current_user_can_bypass',
    run: async (suite) => {
      const branch = await bareBranch(suite, 'trust-ruleset');

      const id = await createRuleset(suite, { branch, context: VERIFY_CONTEXT, strict: true, bypass: false });
      const held = await trustWhen(suite, branch, (decision) => decision.level === 'L1');
      assert.equal(held.level, 'L1', JSON.stringify(held));
      assert.match(
        held.reason,
        new RegExp(`ruleset ".+" \\(#${String(id)}\\) requires nova/verify, is strict and cannot be bypassed`),
      );

      // The same ruleset, with an actor allowed to bypass it, is not a gate for the account it names.
      const bypassedBranch = await bareBranch(suite, 'trust-ruleset-bypass');
      await createRuleset(suite, { branch: bypassedBranch, context: VERIFY_CONTEXT, strict: true, bypass: true });
      const bypassed = await trustWhen(suite, bypassedBranch, (decision) => decision.reason === 'admins bypass');
      assert.equal(bypassed.level, 'L0', JSON.stringify(bypassed));
      assert.equal(bypassed.reason, 'admins bypass');
    },
  },
];
