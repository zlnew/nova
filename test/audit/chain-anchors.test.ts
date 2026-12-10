import assert from 'node:assert/strict';
import { test } from 'node:test';
import { eventHash } from '../../src/core/canonical.ts';
import { readChainHead } from '../../src/core/events.ts';
import { auditBox, damageBlob, forgedLine, subjects } from './helpers.ts';

const SHA = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);

test('FR-411.2 a chain whose anchors are all still on GitHub audits clean', async () => {
  const box = await auditBox();
  try {
    box.post({ sha: SHA });
    box.post({ sha: SHA, start: 'verifying', state: 'pending' });
    box.post({ sha: OTHER });

    const report = await box.audit();
    assert.equal(report.ok, true);
    assert.equal(report.chain.ok, true);
    assert.equal(report.chain.checked, 6);
    assert.deepEqual(report.chain.problems, []);
    assert.equal(report.heads.checked, 2);
    assert.equal(report.heads.unchecked, 0);
    assert.equal(report.anchors.confirmed, 3);
    assert.deepEqual(report.findings, []);
  } finally {
    await box.close();
  }
});

test('FR-411.2 a changed event is reported', async () => {
  const box = await auditBox();
  try {
    box.post({ sha: SHA });
    box.tamper((tx) => {
      tx.prepare('UPDATE events SET subject = ? WHERE seq = ?').run('somebody else', 3);
    });

    const report = await box.audit();
    assert.equal(report.ok, false);
    assert.equal(report.chain.ok, false);
    assert.ok(subjects(report, 'chain').includes('event 3'), `expected event 3, got ${subjects(report, 'chain').join(', ')}`);
    const detail = report.findings.find((finding) => finding.kind === 'chain')?.detail ?? '';
    assert.match(detail, /hash/);
  } finally {
    await box.close();
  }
});

test('FR-411.2 a removed event is reported as a gap in the chain', async () => {
  const box = await auditBox();
  try {
    box.post({ sha: SHA });
    box.tamper((tx) => {
      tx.prepare('DELETE FROM events WHERE seq = ?').run(3);
    });

    const report = await box.audit();
    assert.equal(report.ok, false);
    const kinds = report.findings.filter((finding) => finding.kind === 'chain').map((finding) => finding.subject);
    assert.ok(kinds.includes('event 4'), `expected the jump at event 4, got ${kinds.join(', ')}`);
    assert.equal(report.chain.head?.seq, 6);
  } finally {
    await box.close();
  }
});

test('FR-411.2 a reordered event is reported', async () => {
  const box = await auditBox();
  try {
    box.post({ sha: SHA });
    box.tamper((tx) => {
      // Two events trade places: seq 2 holds what happened fourth, seq 4 what happened second.
      tx.prepare('UPDATE events SET seq = -1 WHERE seq = ?').run(2);
      tx.prepare('UPDATE events SET seq = ? WHERE seq = ?').run(2, 4);
      tx.prepare('UPDATE events SET seq = ? WHERE seq = ?').run(4, -1);
    });

    const report = await box.audit();
    assert.equal(report.ok, false);
    const at = (seq: number): string[] =>
      report.chain.problems.filter((problem) => problem.seq === seq).map((problem) => problem.kind);
    // Each moved event sits where the other was: it neither chains from the row before it nor
    // hashes to what is stored under its new position.
    assert.deepEqual(at(2), ['prev_hash', 'hash']);
    assert.deepEqual(at(4), ['prev_hash', 'hash']);
    assert.ok(
      report.findings.some(
        (finding) => finding.kind === 'chain' && finding.subject === 'event 2' && /does not chain/.test(finding.detail),
      ),
      JSON.stringify(report.findings),
    );
  } finally {
    await box.close();
  }
});

test('FR-411.2 a chain truncated under a posted anchor is reported', async () => {
  const box = await auditBox();
  try {
    box.post({ sha: SHA });
    const head = readChainHead(box.db);
    assert.ok(head !== null);
    box.tamper((tx) => {
      tx.prepare('DELETE FROM events WHERE seq > ?').run(4);
    });

    const report = await box.audit();
    assert.equal(report.ok, false);
    assert.ok(subjects(report, 'mismatch').length > 0);
    assert.match(subjects(report, 'mismatch').join(' '), new RegExp(`#${String(head.seq)}`));
    assert.equal(report.chain.head?.seq, 4);
  } finally {
    await box.close();
  }
});

test('NFR-04.3 an anchor on GitHub that names no event of this chain is reported', async () => {
  const box = await auditBox();
  try {
    box.post({ sha: SHA });
    // A line on GitHub nobody in the store recorded: its anchor names event 9, which no chain here holds.
    box.post({ sha: SHA, description: forgedLine(9, 'f'.repeat(12)), record: false });
    // And one that names an event the chain does hold, with a hash it does not have.
    box.post({ sha: SHA, description: forgedLine(2, 'c'.repeat(12)), record: false });

    const report = await box.audit();
    assert.equal(report.ok, false);
    const found = subjects(report, 'mismatch');
    assert.ok(found.includes(`#9:${'f'.repeat(12)}`), `expected the beyond anchor, got ${found.join(', ')}`);
    assert.ok(found.includes(`#2:${'c'.repeat(12)}`), `expected the forged hash, got ${found.join(', ')}`);
  } finally {
    await box.close();
  }
});

test('NFR-04.3 a hand-posted anchor never confirms the chain it matches', async () => {
  const box = await auditBox();
  try {
    const head = readChainHead(box.db);
    assert.ok(head !== null);
    box.managedPull(SHA);
    // A line with a valid anchor, posted by hand: it matches the chain and confirms nothing.
    box.post({ sha: SHA, description: forgedLine(head.seq, head.hash), creator: 'mallory', record: false });

    const report = await box.audit();
    assert.equal(report.heads.checked, 1);
    assert.equal(report.anchors.matched, 1);
    assert.equal(report.anchors.confirmed, 0);
  } finally {
    await box.close();
  }
});

test('NFR-04.3 a status the store recorded that GitHub no longer holds is reported', async () => {
  const box = await auditBox();
  try {
    const posted = box.post({ sha: SHA });
    box.remote.statuses.delete(SHA);

    const report = await box.audit();
    assert.equal(report.ok, false);
    assert.ok(
      report.findings.some((finding) => finding.kind === 'mismatch' && /does not hold/.test(finding.detail)),
      `expected a status GitHub lost, got ${JSON.stringify(report.findings)}`,
    );
    assert.equal(posted.context, 'nova/verify');
  } finally {
    await box.close();
  }
});

test('NFR-04.3 a status recorded without an anchor is reported', async () => {
  const box = await auditBox();
  try {
    const head = readChainHead(box.db);
    assert.ok(head !== null);
    box.remote.status({ sha: SHA, state: 'success', context: 'nova/verify', description: 'L1 verified' });
    box.db
      .prepare(
        `INSERT INTO statuses (id, repo_id, sha, github_id, state, description, chain_seq, chain_hash, outcome, created_at)
         VALUES (?, ?, ?, NULL, 'success', 'L1 verified', ?, ?, 'posted', ?)`,
      )
      .run('status-bare', box.repoId, SHA, head.seq, head.hash, new Date(0).toISOString());

    const report = await box.audit();
    assert.equal(report.ok, false);
    assert.ok(
      report.findings.some((finding) => finding.kind === 'mismatch' && /no anchor/.test(finding.detail)),
      `expected a line with no anchor, got ${JSON.stringify(report.findings)}`,
    );
  } finally {
    await box.close();
  }
});

test('FR-411.2 a GitHub read that cannot be made is reported as not checked, never as clean', async () => {
  const box = await auditBox();
  try {
    box.post({ sha: SHA });
    box.fake.fail({ match: `/commits/${SHA}/statuses`, status: 403 });

    const report = await box.audit();
    assert.equal(report.ok, false);
    assert.equal(report.heads.checked, 0);
    assert.equal(report.heads.unchecked, 1);
    assert.equal(report.anchors.confirmed, 0);
    const found = report.findings.find((finding) => finding.kind === 'unchecked');
    assert.ok(found !== undefined, 'the read that failed was not reported');
    assert.match(found.detail, /not checked/);
    assert.ok(report.counts.unchecked > 0);
  } finally {
    await box.close();
  }
});

test('FR-411.2 a repository whose GitHub access is paused is reported as not checked', async () => {
  const box = await auditBox();
  try {
    box.post({ sha: SHA });
    box.db.prepare("UPDATE repos SET access = 'api_failed', access_cause = ? WHERE id = ?").run('the token was refused', box.repoId);

    const report = await box.audit();
    assert.equal(report.ok, false);
    assert.equal(report.heads.unchecked, 1);
    assert.match(subjects(report, 'unchecked').join(' '), /^.{12}$/);
    // The paused repo was not called at all.
    assert.deepEqual(
      box.fake.requests.filter((request) => request.path.includes('/statuses')),
      [],
    );
  } finally {
    await box.close();
  }
});

test('FR-411.2 a blob whose bytes do not hash to its name is reported', async () => {
  const box = await auditBox();
  try {
    const digest = box.blob('approved bytes', { named: false });
    damageBlob(box, digest);

    const report = await box.audit();
    assert.equal(report.ok, false);
    assert.deepEqual(subjects(report, 'damaged'), [digest]);
  } finally {
    await box.close();
  }
});

test('FR-411.2 a blob no row names is listed, and the run is unclean because it was reported', async () => {
  const box = await auditBox();
  try {
    const stray = box.blob('bytes that landed before the row did', { named: false });
    const named = box.blob('bytes a row names');

    const report = await box.audit();
    assert.equal(report.ok, false, JSON.stringify(report.findings));
    assert.deepEqual(subjects(report, 'orphaned'), [stray]);
    assert.equal(report.blobs.files, 2);
    assert.equal(report.blobs.orphaned, 1);
    assert.equal(report.counts.orphaned, 1);
    assert.ok(!subjects(report, 'damaged').includes(named));
  } finally {
    await box.close();
  }
});

test('FR-411.2 the audit writes nothing', async () => {
  const box = await auditBox();
  try {
    box.post({ sha: SHA });
    const tables = ['events', 'statuses', 'managed_prs', 'restores', 'challenges', 'decisions'];
    const before = tables.map((table) => [table, Number(box.db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get()?.['total'])]);

    // A connection that refuses every write: an audit that wrote anything could not finish.
    box.db.exec('PRAGMA query_only = 1');
    const report = await box.audit();
    box.db.exec('PRAGMA query_only = 0');

    assert.equal(report.ok, true);
    const after = tables.map((table) => [table, Number(box.db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get()?.['total'])]);
    assert.deepEqual(after, before);
  } finally {
    await box.close();
  }
});

/** Statuses of another context, so a head carries more than one page of them. */
function fillPages(box: Awaited<ReturnType<typeof auditBox>>, sha: string, count: number): void {
  for (let index = 0; index < count; index += 1) {
    box.remote.status({ sha, state: 'success', context: 'ci/build', description: `build ${String(index)}` });
  }
}

test('NFR-04.3 an anchor GitHub lists past its first page is still checked', async () => {
  const box = await auditBox();
  try {
    // The line Nova recorded is the oldest on the head, so GitHub lists it on a later page.
    box.post({ sha: SHA });
    fillPages(box, SHA, 150);

    const report = await box.audit();
    assert.equal(report.heads.checked, 1);
    assert.equal(report.heads.unchecked, 0);
    // The read went past the page GitHub held the recorded line on.
    assert.ok(
      box.fake.requests.some((request) => request.path.includes('page=2')),
      `only one page was read: ${box.fake.requests.map((request) => request.path).join(', ')}`,
    );
    assert.equal(report.anchors.confirmed, 1, JSON.stringify(report.findings));
    assert.deepEqual(subjects(report, 'mismatch'), []);
    assert.equal(report.ok, true, JSON.stringify(report.findings));
  } finally {
    await box.close();
  }
});

test('FR-411.2 a head whose status pages cannot all be read is not checked', async () => {
  const box = await auditBox();
  try {
    box.post({ sha: SHA });
    fillPages(box, SHA, 150);
    box.fake.fail({ match: 'page=2', status: 403 });

    const report = await box.audit();
    assert.equal(report.heads.checked, 0);
    assert.equal(report.heads.unchecked, 1);
    assert.equal(report.anchors.confirmed, 0);
    assert.equal(report.ok, false);
    assert.match(subjects(report, 'unchecked').join(' '), /^.{12}$/);
    assert.ok(
      box.fake.requests.some((request) => request.path.includes('page=2')),
      `the second page was never asked for: ${box.fake.requests.map((request) => request.path).join(', ')}`,
    );
  } finally {
    await box.close();
  }
});

test('FR-411.2 an event rewritten with every later hash recomputed is reported', async () => {
  const box = await auditBox();
  try {
    box.post({ sha: SHA });
    const posted = readChainHead(box.db);
    assert.ok(posted !== null);

    // A forgery that is consistent from the inside: one event's detail is rewritten and every
    // hash after it is computed again, so the chain verifies against itself.
    box.tamper((tx) => {
      tx.prepare('UPDATE events SET data_json = ? WHERE seq = ?').run('{"rewritten":true}', 3);
      let previous = String((tx.prepare('SELECT hash FROM events WHERE seq = ?').get(2) as Record<string, unknown>)['hash']);
      for (const seq of [3, 4, 5, 6]) {
        const row = tx.prepare('SELECT seq, at, actor, route, type, subject, data_json FROM events WHERE seq = ?').get(seq) as Record<
          string,
          unknown
        >;
        const hash = eventHash(previous, {
          seq: Number(row['seq']),
          at: String(row['at']),
          actor: String(row['actor']),
          route: String(row['route']),
          type: String(row['type']),
          subject: String(row['subject']),
          data: JSON.parse(String(row['data_json'])) as Record<string, unknown>,
        });
        tx.prepare('UPDATE events SET prev_hash = ?, hash = ? WHERE seq = ?').run(previous, hash, seq);
        previous = hash;
      }
    });
    const report = await box.audit();
    // The chain agrees with itself, and the heads it recorded outside it do not agree with it.
    assert.equal(report.chain.problems.some((problem) => problem.kind === 'anchor' && problem.seq === posted.seq), true);
    assert.equal(
      report.findings.some((finding) => finding.kind === 'mismatch' && finding.subject === `#${String(posted.seq)}:${posted.hash.slice(0, 12)}`),
      true,
      JSON.stringify(report.findings),
    );
    assert.equal(report.ok, false);
  } finally {
    await box.close();
  }
});

test('FR-411.2 a status row deleted together with its events is reported from the anchor outside', async () => {
  const box = await auditBox();
  try {
    const head = readChainHead(box.db);
    assert.ok(head !== null);
    const status = box.post({ sha: SHA });
    box.managedPull(SHA);

    // The row and the events it anchored are removed together, so nothing in the store names the
    // head any more; the pull request's head is the one thing left to read it through.
    box.tamper((tx) => {
      tx.prepare('DELETE FROM statuses WHERE sha = ?').run(SHA);
      tx.prepare('DELETE FROM events WHERE seq > ?').run(4);
    });

    const report = await box.audit();
    assert.equal(report.chain.ok, true, 'what is left of the chain still links up');
    assert.equal(report.heads.checked, 1);
    assert.equal(report.ok, false);
    assert.deepEqual(subjects(report, 'mismatch'), [`#${String(head.seq)}:${head.hash.slice(0, 12)}`]);
    assert.equal(report.anchors.confirmed, 0);
    assert.equal(status.context, 'nova/verify');
  } finally {
    await box.close();
  }
});

test('NFR-04.3 a mismatch says whose line it is when the store never recorded it', async () => {
  const box = await auditBox();
  try {
    box.managedPull(SHA);
    box.post({ sha: SHA, description: forgedLine(99, 'f'.repeat(12)), creator: 'mallory', record: false });

    const report = await box.audit();
    const finding = report.findings.find((entry) => entry.kind === 'mismatch');
    assert.ok(finding !== undefined, 'the forged anchor was not reported');
    assert.match(finding.detail, /not one this store recorded/);
    assert.match(finding.detail, /mallory/);
    assert.equal(report.ok, false);
  } finally {
    await box.close();
  }
});

test('NFR-04.3 a mismatch on a line the store did record says so, and names no author', async () => {
  const box = await auditBox();
  try {
    box.post({ sha: SHA, creator: 'mallory' });
    // The event the line anchors is stored under another hash than the one that was posted.
    box.tamper((tx) => {
      tx.prepare('UPDATE events SET hash = ? WHERE seq = ?').run('a'.repeat(64), 6);
    });

    const report = await box.audit();
    const finding = report.findings.find((entry) => entry.kind === 'mismatch');
    assert.ok(finding !== undefined, 'the broken anchor was not reported');
    assert.match(finding.detail, /the store recorded this status as posted/);
    assert.doesNotMatch(finding.detail, /not one this store recorded/);
  } finally {
    await box.close();
  }
});
