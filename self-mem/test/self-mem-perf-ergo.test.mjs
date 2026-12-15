import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  TinaSelfMem,
  clearGitLogCache,
  getGitLogCacheStats,
  gitLogFileAsync,
} from '../src/core.mjs';

function makeTempDir(t, prefix = 'w359-perf-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('W-359 ①: incremental _updateDerivedIndex syncs only changed entries (A/M/D) without re-reading unchanged blobs or rebuilding all FTS, and falls back cleanly on missing/invalid lastHead', async (t) => {
  const root = makeTempDir(t, 'w359-inc-');
  const mem = new TinaSelfMem({
    authorityDir: join(root, 'authority'),
    deviceDir: join(root, 'replica'),
    defaultBotId: 'tina-main',
    sharedSourcesDb: true,
  });
  t.after(async () => { try { await mem.close(); } catch {} });
  await mem.ensureReady('tina-main');

  // Seed 6 baseline notes
  for (let i = 1; i <= 6; i++) {
    await mem.addNote({
      noteId: `base-note-${i}`,
      title: `Baseline Note ${i}`,
      content: `Baseline body content for note ${i} token_base_${i}`,
      horizon: 'operational',
    });
  }

  const ftsRowidsBefore = new Map(
    mem.indexDb.prepare('SELECT rowid, entryId FROM entries_fts').all().map((r) => [r.entryId, r.rowid]),
  );
  assert.equal(ftsRowidsBefore.size, 6);

  // Spy on _applyEntryUpsert, _applyEntryDelete, and legacy full shared.entries()
  const upserted = [];
  const deleted = [];
  let legacyEntriesCalls = 0;
  const origUpsert = mem._applyEntryUpsert.bind(mem);
  const origDelete = mem._applyEntryDelete.bind(mem);
  const origSharedEntries = mem.shared.entries.bind(mem.shared);
  mem._applyEntryUpsert = (stmts, e, rev, oid) => {
    upserted.push(e.id);
    return origUpsert(stmts, e, rev, oid);
  };
  mem._applyEntryDelete = (stmts, id) => {
    deleted.push(id);
    return origDelete(stmts, id);
  };
  mem.shared.entries = (...args) => {
    legacyEntriesCalls++;
    return origSharedEntries(...args);
  };

  // 1) Add 1 new note -> only that 1 entry is upserted; all 6 untouched entries keep exact FTS rowids
  await mem.addNote({
    noteId: 'inc-new-7',
    title: 'Incremental Seventh',
    content: 'Fresh seventh note W359_SEVENTH_TOKEN',
  });
  assert.deepEqual(upserted, ['inc-new-7']);
  assert.deepEqual(deleted, []);
  assert.equal(legacyEntriesCalls, 0);
  for (const [id, oldRowid] of ftsRowidsBefore.entries()) {
    const cur = mem.indexDb.prepare('SELECT rowid FROM entries_fts WHERE entryId = ?').get(id);
    assert.equal(cur?.rowid, oldRowid, `unchanged entry ${id} FTS row must not be deleted/reinserted`);
  }

  // 2) Modify 1 existing note -> only base-note-3 is upserted
  upserted.length = 0;
  await mem.addNote({
    noteId: 'base-note-3',
    title: 'Baseline Note 3 Updated',
    content: 'Updated third note W359_UPDATED_THREE',
  });
  assert.deepEqual(upserted, ['base-note-3']);
  assert.equal(legacyEntriesCalls, 0);
  const hit3 = await mem.search({ query: 'W359_UPDATED_THREE', scope: 'notes' });
  assert.equal(hit3.hits.length, 1);
  assert.equal(hit3.hits[0].ref, 'note:base-note-3');

  // 3) Delete an entry in authority git -> incremental diff-tree 'D' removes it from indexed_entries and entries_fts
  upserted.length = 0;
  deleted.length = 0;
  execFileSync('git', ['-C', mem.authorityDir, 'rm', '-q', 'entries/base-note-2.md']);
  execFileSync('git', [
    '-C', mem.authorityDir,
    '-c', 'user.name=w359-test',
    '-c', 'user.email=w359@local.invalid',
    'commit', '-q', '-m', 'test: delete base-note-2',
  ]);
  await mem._syncDerivedIndex();
  assert.deepEqual(upserted, []);
  assert.deepEqual(deleted, ['base-note-2']);
  assert.equal(mem.indexDb.prepare('SELECT 1 FROM indexed_entries WHERE entryId = ?').get('base-note-2'), undefined);
  const ghostSearch = await mem.search({ query: 'token_base_2', scope: 'notes' });
  assert.equal(ghostSearch.hits.length, 0, 'deleted entry must not remain as ghost in entries_fts');

  // 4) Missing / unreachable lastHead fallback -> ls-tree + blobOid comparison skips unchanged blobs and prunes ghosts
  upserted.length = 0;
  deleted.length = 0;
  mem.indexDb.prepare(
    "INSERT INTO indexed_entries (entryId, entryKind, level, title, content, agentId, refsJson, rev, blobOid, createdAt, createdAtMs) VALUES ('ghost-orphan', 'memo', 'L1', 'Ghost', 'Ghost', 'tina', '[]', 'deadbeef', 'deadbeef', '', 0)"
  ).run();
  mem.indexDb.prepare("INSERT INTO entries_fts (entryId, segTitle, segContent, segExtra) VALUES ('ghost-orphan', 'ghost', 'ghost', '')").run();
  mem.indexDb.prepare("INSERT OR REPLACE INTO index_meta (key, value) VALUES ('git_head', ?)").run('f'.repeat(40));

  await mem._syncDerivedIndex();
  assert.equal(legacyEntriesCalls, 0, 'ls-tree + cat-file --batch fallback must avoid per-file shared.entries()');
  assert.deepEqual(upserted, [], 'unchanged blobOids must be skipped even during full ls-tree fallback');
  assert.ok(deleted.includes('ghost-orphan'), 'ls-tree fallback must prune orphan indexed_entries');
  assert.equal(mem.indexDb.prepare('SELECT 1 FROM indexed_entries WHERE entryId = ?').get('ghost-orphan'), undefined);
});

test('W-359 ②: two-stage FTS5 _lexicalSearch prioritizes AND intersection, backfills with OR without duplicates, and preserves filtered accuracy', async (t) => {
  const root = makeTempDir(t, 'w359-fts-');
  const mem = new TinaSelfMem({
    authorityDir: join(root, 'authority'),
    deviceDir: join(root, 'replica'),
    defaultBotId: 'tina-main',
    sharedSourcesDb: true,
    recall: { legacyFts: true },
  });
  t.after(async () => { try { await mem.close(); } catch {} });
  await mem.ensureReady('tina-main');

  // Explain query plan on the prepared sourcesFts statement to prove zero FTS5 TEMP B-TREE
  await mem.search({ query: 'warmup', scope: 'raw' });
  const ftsSubPlan = mem.indexDb.prepare(`
    EXPLAIN QUERY PLAN
    SELECT sourceId, rank FROM sources_fts
    WHERE sources_fts MATCH ? AND rank MATCH 'bm25(0.0, 2.0, 1.0)'
    ORDER BY rank ASC LIMIT ?
  `).all('segText : ("alpha" OR "beta")', 80);
  assert.equal(
    ftsSubPlan.some((row) => String(row.detail).includes('TEMP B-TREE')),
    false,
    `FTS5 inner top-K scan must use native rM3 rank stream without TEMP B-TREE, got: ${JSON.stringify(ftsSubPlan)}`,
  );

  // Populate 60 noise/other-channel records matching single token 'quartz' + automation noise,
  // 2 exact AND records matching both 'quartz' and 'nebula', and 3 OR-only records on target channel.
  const batch = [];
  for (let i = 1; i <= 50; i++) {
    batch.push({
      sourceId: `conversation:other-chan-${i}`,
      agentId: 'other-bot',
      sessionId: 's-other',
      channel: 'other-chan',
      role: 'user',
      content: `quartz quartz quartz repeated high frequency filler ${i}`,
      createdAt: `2026-12-09T01:${String(i % 60).padStart(2, '0')}:00.000Z`,
    });
  }
  for (let i = 1; i <= 30; i++) {
    batch.push({
      sourceId: `context:auto-noise-${i}`,
      agentId: 'tina-main',
      sessionId: 's-main',
      channel: 'cortico',
      kind: 'context',
      role: 'user',
      content: `[系统] 你刚才卡住了 2 次 quartz nebula automation noise ${i}`,
      createdAt: `2026-12-09T02:${String(i % 60).padStart(2, '0')}:00.000Z`,
    });
  }
  batch.push(
    {
      sourceId: 'conversation:and-hit-1',
      agentId: 'tina-main',
      sessionId: 's-main',
      channel: 'cortico',
      role: 'user',
      content: 'Discussion about quartz and also nebula architecture',
      createdAt: '2026-12-09T03:01:00.000Z',
    },
    {
      sourceId: 'conversation:and-hit-2',
      agentId: 'tina-main',
      sessionId: 's-main',
      channel: 'cortico',
      role: 'assistant',
      content: 'Confirmed nebula optimization for quartz pipeline',
      createdAt: '2026-12-09T03:02:00.000Z',
    },
    {
      sourceId: 'conversation:or-hit-1',
      agentId: 'tina-main',
      sessionId: 's-main',
      channel: 'cortico',
      role: 'user',
      content: 'Only mentions quartz once in cortico',
      createdAt: '2026-12-09T03:03:00.000Z',
    },
    {
      sourceId: 'conversation:or-hit-2',
      agentId: 'tina-main',
      sessionId: 's-main',
      channel: 'cortico',
      role: 'user',
      content: 'Only mentions nebula once in cortico',
      createdAt: '2026-12-09T03:04:00.000Z',
    },
  );
  await mem.shared.appendSources(batch, { sync: false });
  await mem._syncDerivedIndex();

  // Filtered multi-term search (limit=5): 2 AND hits must rank at top, followed by 2 OR backfill hits, 0 duplicates, 0 automation/other-chan
  const filtered = await mem.search({
    query: 'quartz nebula',
    scope: 'raw',
    agentId: 'tina-main',
    channel: 'cortico',
    excludeAutomation: true,
    limit: 5,
  });
  const refs = filtered.hits.map((h) => h.ref);
  assert.equal(refs.length, 4);
  assert.equal(new Set(refs).size, 4, 'AND + OR phases must deduplicate sourceIds');
  assert.deepEqual(new Set(refs.slice(0, 2)), new Set(['src:conversation:and-hit-1', 'src:conversation:and-hit-2']));
  assert.deepEqual(new Set(refs.slice(2, 4)), new Set(['src:conversation:or-hit-1', 'src:conversation:or-hit-2']));

  // Unfiltered multi-term search also puts exact AND matches ahead of single-term OR filler
  const unfiltered = await mem.search({
    query: 'quartz nebula',
    scope: 'raw',
    limit: 5,
  });
  const unfilteredNoAuto = await mem.search({
    query: 'quartz nebula',
    scope: 'raw',
    excludeAutomation: true,
    limit: 5,
  });
  assert.ok(unfiltered.hits.length === 5);
  assert.deepEqual(
    new Set(unfilteredNoAuto.hits.slice(0, 2).map((h) => h.ref)),
    new Set(['src:conversation:and-hit-1', 'src:conversation:and-hit-2']),
  );
  const tightAnd = await mem.search({
    query: 'quartz nebula',
    scope: 'raw',
    excludeAutomation: true,
    limit: 2,
  });
  assert.equal(tightAnd.hits.length, 2);
  assert.deepEqual(
    new Set(tightAnd.hits.map((h) => h.ref)),
    new Set(['src:conversation:and-hit-1', 'src:conversation:and-hit-2']),
  );
});

test('W-359 ③: _syncDerivedIndex coalesces concurrent waiters, sharedSourcesDb skips _authority mutex on syncSources, and gitLogFileAsync caches per HEAD', async (t) => {
  const root = makeTempDir(t, 'w359-ergo-');
  const mem = new TinaSelfMem({
    authorityDir: join(root, 'authority'),
    deviceDir: join(root, 'replica'),
    defaultBotId: 'tina-main',
    sharedSourcesDb: true,
  });
  t.after(async () => { try { await mem.close(); } catch {} });
  await mem.ensureReady('tina-main');

  // 1) Shared sources fast-path: syncSources() must not acquire _authority SQLite transaction lock
  let authorityLockCalls = 0;
  const origAuthority = mem.shared._authority.bind(mem.shared);
  mem.shared._authority = (...args) => {
    authorityLockCalls++;
    return origAuthority(...args);
  };
  const syncOut = await mem.shared.syncSources();
  assert.deepEqual(syncOut, { uploaded: 0, downloaded: 0 });
  assert.equal(authorityLockCalls, 0, 'syncSources() with sharedSourcesDb must short-circuit before _authority lock');

  // 2) _syncDerivedIndex in-flight coalescing: 12 concurrent calls while 1 update is running -> at most 2 _updateDerivedIndex runs (1 active + 1 coalesced)
  let updateRuns = 0;
  const origUpdate = mem._updateDerivedIndex.bind(mem);
  mem._updateDerivedIndex = async () => {
    updateRuns++;
    await new Promise((r) => setTimeout(r, 40));
    return origUpdate();
  };
  await Promise.all(Array.from({ length: 12 }, () => mem._syncDerivedIndex()));
  assert.ok(updateRuns <= 2, `Expected 12 concurrent _syncDerivedIndex calls to coalesce into <=2 runs, got ${updateRuns}`);
  mem._updateDerivedIndex = origUpdate;

  // 3) gitLogFileAsync same-HEAD LRU cache hit & automatic invalidation on HEAD advance
  await mem.addNote({
    noteId: 'cache-card',
    title: 'Cache Card v1',
    content: 'Version 1 body',
  });
  clearGitLogCache();
  const s0 = getGitLogCacheStats();
  assert.equal(s0.hits, 0);
  assert.equal(s0.misses, 0);

  const r1 = await mem.readRef('note:cache-card', { includeAllRevisions: false });
  const s1 = getGitLogCacheStats();
  assert.equal(s1.misses, 1);
  assert.equal(s1.hits, 0);
  assert.equal(r1.revisions.length, 1);

  // Mutate returned revision object to verify defensive clone
  r1.revisions[0].subject = 'MUTATED_BY_CALLER';

  const r2 = await mem.readRef('note:cache-card', { includeAllRevisions: false });
  const r3 = await gitLogFileAsync(mem.authorityDir, 'entries/cache-card.md', 3);
  const s2 = getGitLogCacheStats();
  assert.equal(s2.misses, 1, 'Repeated reads at same HEAD must not fork git log again');
  assert.equal(s2.hits, 2);
  assert.notEqual(r2.revisions[0].subject, 'MUTATED_BY_CALLER');
  assert.equal(r3.length, 1);

  // Advance HEAD by updating the note -> cache invalidates automatically and sees 2 revisions
  await mem.addNote({
    noteId: 'cache-card',
    title: 'Cache Card v2',
    content: 'Version 2 body',
  });
  const rAfterCommit = await mem.readRef('note:cache-card', { includeAllRevisions: false });
  const s3 = getGitLogCacheStats();
  assert.equal(rAfterCommit.revisions.length, 2);
  assert.equal(s3.misses, 2, 'HEAD advancement must invalidate old HEAD cache and fetch fresh revisions');
});
