/**
 * The status line and the merge refusal, run against the API itself.
 *
 * A status is what a person reads on a pull request and what protection reads, so its limits are
 * GitHub's: a description of at most 140 characters, a conditional read whose 304 costs no rate
 * budget, and the two refusal texts a merge gets when the head moved or a required check never
 * passed. The foreign-status check is the other half of the same rule: a `nova/verify` line typed
 * by hand is reported and replaced with the line Nova's own record stands for.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VERIFY_CONTEXT } from '../../src/github/protection.ts';
import { statusObserver } from '../../src/poller/statuses.ts';
import type { OutsideEntry } from '../../src/poller/outside.ts';
import { anchorOf, descriptionOf } from '../../src/publish/description.ts';
import { classicProtection, putClassic, restoreClassic, type Suite } from '../harness.ts';
import { openStore } from '../store.ts';
import type { Check } from './check.ts';

/** The field of an answer that has to be a number. */
function numberOf(body: unknown, field: string): number {
  const value = typeof body === 'object' && body !== null ? (body as Record<string, unknown>)[field] : undefined;
  if (typeof value !== 'number') throw new Error(`the answer named no ${field}`);
  return value;
}

export const STATUS_CHECKS: readonly Check[] = [
  {
    title:
      'T-GH-06 a description of 140 characters is accepted and 141 refused, a 304 costs no rate budget, and a merge is refused with 409 or 405',
    run: async (suite: Suite) => {
      const head = await suite.createHead('codes-head', { 'codes.txt': 'a commit to hang statuses on\n' });

      // The whole line: the trust level, the state and the anchor, cut to the limit GitHub accepts.
      const description = descriptionOf({ trust: 'L1', start: 'x'.repeat(300), seq: 1, hash: 'a'.repeat(64) });
      assert.equal(description.length, 140, 'the product writes a line of exactly the limit');
      assert.notEqual(anchorOf(description), null, 'the anchor survives the cut');

      const accepted = await suite.client.postStatus(head.sha, { state: 'success', context: 'nova/ghs-limit', description });
      assert.equal(accepted.ok, true, `a 140-character description was refused: ${JSON.stringify(accepted)}`);
      assert.equal(accepted.ok && !accepted.notModified ? accepted.body.description : '', description);

      const tooLong = await suite.client.postStatus(head.sha, {
        state: 'success',
        context: 'nova/ghs-limit',
        description: 'y'.repeat(141),
      });
      assert.equal(tooLong.ok, false, '141 characters must be refused');
      assert.equal(tooLong.ok ? 0 : tooLong.status, 422, 'GitHub refuses the extra character as invalid input');

      // A conditional read costs nothing when it changes nothing; the first read of the pair does.
      const before = await suite.rateUsed();
      const first = await suite.client.listStatuses(head.sha);
      assert.equal(first.ok && !first.notModified, true, JSON.stringify(first));
      const etag = (first.ok && !first.notModified ? first.etag : null) ?? '';
      assert.notEqual(etag, '', 'the answer names a version to ask about next time');
      const second = await suite.client.listStatuses(head.sha, etag);
      assert.equal(second.ok && second.notModified, true, 'the same answer comes back as not modified');
      const after = await suite.rateUsed();
      assert.equal(after - before, 1, 'only the reading answer spent a request; the 304 spent none');

      const target = await suite.createBranch('codes-target');
      const pullHead = await suite.createHead('codes-pull-head', { 'codes-pull.txt': 'the change under test\n' });
      const snapshot = await classicProtection(suite, target);
      suite.cleanup.add(`the protection of ${target}`, () => restoreClassic(suite, snapshot));
      const pull = await suite.openPull({ head: pullHead.branch, base: target, title: 'refusals' });

      // A head the pull request no longer holds is not merged.
      const movedHead = await suite.client.mergePull(pull.number, { sha: '0'.repeat(40), merge_method: 'merge' });
      assert.equal(movedHead.ok, false, 'a stale head must be refused');
      assert.equal(movedHead.ok ? 0 : movedHead.status, 409, JSON.stringify(movedHead));
      assert.match(movedHead.ok ? '' : movedHead.cause, /Head branch was modified/i);
      const stillOpen = await suite.client.getPull(pull.number);
      assert.equal(stillOpen.ok && !stillOpen.notModified ? stillOpen.body.merged : true, false, 'a refused merge changed nothing');

      // A required check the head never carried is a refusal too, and GitHub names it. An
      // administrator has to be held to the check, or the merge would be allowed past it.
      await putClassic(suite, target, { contexts: ['nova/ghs-required'], strict: false, enforceAdmins: true });
      const unchecked = await suite.client.mergePull(pull.number, { sha: pullHead.sha, merge_method: 'merge' });
      assert.equal(unchecked.ok, false, 'a missing required check must be refused');
      assert.equal(unchecked.ok ? 0 : unchecked.status, 405, JSON.stringify(unchecked));
      assert.match(unchecked.ok ? '' : unchecked.cause, /required status check|is expected/i);
    },
  },
  {
    title:
      'T-GH-07 a success posted by hand is reported as foreign and replaced with the status the record stands for',
    run: async (suite: Suite) => {
      const head = await suite.createHead('foreign-head', { 'foreign.txt': 'a head to post a line on\n' });
      const root = mkdtempSync(join(tmpdir(), 'nova-ghs-store-'));
      const store = openStore({
        root,
        owner: suite.owner,
        name: suite.name,
        account: suite.account,
        source: head.branch,
        target: suite.defaultBranch,
        number: 1,
        head: head.sha,
        state: 'queued',
      });

      try {
        store.anchor(new Date());

        // A line that claims a verdict, with an anchor that names no event of the chain.
        const handPosted = await suite.request('POST', `/statuses/${head.sha}`, {
          state: 'success',
          context: VERIFY_CONTEXT,
          description: 'L1 verified #999:0123456789ab',
        });
        assert.equal(handPosted.status, 201, `posting the line by hand answered ${String(handPosted.status)}`);
        const foreignId = numberOf(handPosted.body, 'id');

        const listed = await suite.client.listStatuses(head.sha);
        assert.equal(listed.ok && !listed.notModified, true, JSON.stringify(listed));
        const statuses = listed.ok && !listed.notModified ? listed.body : [];
        assert.equal(statuses[0]?.id, foreignId, 'the newest status comes first');

        const found: OutsideEntry[] = [];
        const outcome = await statusObserver(
          { db: store.db, layout: store.layout, env: suite.env, accounts: suite.accounts, limiter: suite.limiter },
          found,
        ).observe({ pullId: store.pullId, repoId: store.repoId, sha: head.sha, statuses, api: suite.client });
        assert.deepEqual(outcome, { outcome: 'consumed' });
        assert.equal(found.length, 1, 'the line is reported as work nobody in Nova did');
        assert.equal(found[0]?.kind, 'foreign_status');

        const rows = store.db.prepare("SELECT data_json FROM events WHERE type = 'outside.found'").all() as Array<
          Record<string, unknown>
        >;
        assert.equal(
          rows.some((row) => String(row['data_json']).includes(`"status_id":"${String(foreignId)}"`)),
          true,
          'the report is keyed on the id the line came back with',
        );

        // The store now holds Nova's own line as posted, and the head carries it as the newest one.
        const recorded = store.db.prepare('SELECT outcome, description FROM statuses WHERE sha = ?').get(head.sha) as
          | Record<string, unknown>
          | undefined;
        assert.equal(recorded?.['outcome'], 'posted', 'the attempt is recorded as posted');
        const own = String(recorded?.['description'] ?? '');
        assert.match(own, /^L0 queued #\d+:[0-9a-f]{12}$/, 'the line is the one the queued state stands for');

        const reread = await suite.client.listStatuses(head.sha);
        assert.equal(reread.ok && !reread.notModified, true, JSON.stringify(reread));
        const newest = (reread.ok && !reread.notModified ? reread.body : []).find((status) => status.context === VERIFY_CONTEXT);
        assert.notEqual(newest, undefined, 'the head carries a nova/verify line');
        assert.notEqual(newest?.id, foreignId, 'its own line was posted rather than the hand-posted one claimed');
        assert.equal(newest?.state, 'pending');
        assert.equal(newest?.description, own);

        // The anchor is what makes the line its own: it names an event of the chain this store holds.
        const anchor = anchorOf(own);
        assert.notEqual(anchor, null, 'the line ends with an anchor');
        const chain = store.db.prepare('SELECT hash FROM events WHERE seq = ?').get(anchor?.seq ?? -1) as
          | Record<string, unknown>
          | undefined;
        assert.equal(String(chain?.['hash'] ?? '').slice(0, 12), anchor?.hash, 'the anchor names an event of the chain');
      } finally {
        store.close();
        rmSync(root, { recursive: true, force: true });
      }
    },
  },
];
