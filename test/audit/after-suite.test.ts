import assert from 'node:assert/strict';
import { test } from 'node:test';
import { postVerifyStatus } from '../../src/publish/status.ts';
import { AT, auditBox } from './helpers.ts';

const SHA = 'a'.repeat(40);
const NEXT = 'b'.repeat(40);

/** What `PRAGMA integrity_check` answers: `ok` in one row, or one row per problem. */
function integrity(db: { prepare(sql: string): { all(): unknown[] } }): string[] {
  return (db.prepare('PRAGMA integrity_check').all() as Array<Record<string, unknown>>).map((row) =>
    String(row['integrity_check']),
  );
}

test('NFR-10.2 after a run the database passes integrity_check and the audit', async () => {
  const box = await auditBox();
  try {
    box.commit(SHA);
    const api = box.api();
    const first = await postVerifyStatus({
      db: box.db,
      api,
      repoId: box.repoId,
      sha: SHA,
      state: 'verifying',
      trust: 'L1',
      now: new Date(AT),
    });
    assert.equal(first.kind, 'posted');

    const second = await postVerifyStatus({
      db: box.db,
      api,
      repoId: box.repoId,
      sha: SHA,
      state: 'verified',
      trust: 'L1',
      now: new Date(AT + 30_000),
    });
    assert.equal(second.kind, 'posted');

    // The work a run leaves behind: evidence bytes in the store, and the events of the run.
    box.blob('{"tests": 3}');
    box.event('run.finished');

    assert.deepEqual(integrity(box.db), ['ok']);
    const report = await box.audit();
    assert.equal(report.ok, true, JSON.stringify(report.findings));
    assert.equal(report.chain.ok, true);
    assert.equal(report.heads.checked, 1);
    assert.equal(report.anchors.confirmed, 2);
    assert.ok(!report.findings.some((finding) => finding.kind === 'orphaned'));
  } finally {
    await box.close();
  }
});

test('NFR-10.2 the database stays clean as the chain and the store grow', async () => {
  const box = await auditBox();
  try {
    const api = box.api();
    for (const sha of [SHA, NEXT]) box.commit(sha);
    for (const [index, sha] of [SHA, NEXT].entries()) {
      const posted = await postVerifyStatus({
        db: box.db,
        api,
        repoId: box.repoId,
        sha,
        state: 'verifying',
        trust: 'L0',
        now: new Date(AT + index * 60_000),
      });
      assert.equal(posted.kind, 'posted');
      box.event('status.posted');
      assert.deepEqual(integrity(box.db), ['ok']);
      const report = await box.audit();
      assert.equal(report.ok, true, JSON.stringify(report.findings));
    }

    const report = await box.audit();
    assert.equal(report.chain.checked, 8);
    assert.equal(report.heads.checked, 2);
    assert.equal(report.anchors.confirmed, 2);
    assert.deepEqual(report.findings, []);
  } finally {
    await box.close();
  }
});
