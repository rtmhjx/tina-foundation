import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { TinaSelfMem } from '../src/core.mjs';

function makeTempDir(t, prefix = 'w328-seam01-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function getSourceCursor(mem) {
  const row = mem.indexDb.prepare("SELECT value FROM index_meta WHERE key = 'source_cursor'").get();
  return Number(row?.value || 0);
}

function copySqliteSnapshot(srcPath, dstPath) {
  for (const suffix of ['', '-wal', '-shm']) {
    const src = srcPath + suffix;
    const dst = dstPath + suffix;
    if (existsSync(src)) copyFileSync(src, dst);
    else if (existsSync(dst)) rmSync(dst, { force: true });
  }
}

function canonicalJson(value) {
  return JSON.stringify(value, (_key, item) => (item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
    : item));
}

function seedSparseSourcesUpToRowid(dbPath, targetRowid, authorityDirForSyncState = null) {
  const db = new DatabaseSync(dbPath);
  try {
    const insert = db.prepare('INSERT INTO sources(rowid, sourceId, record, digest) VALUES (?, ?, ?, ?)');
    for (const rid of [1, 50, 120, targetRowid]) {
      const sourceId = `conversation:seed-${rid}`;
      const record = {
        sourceId,
        agentId: 'tina-main',
        sessionId: 'sess-seed',
        channel: 'cortico',
        role: 'user',
        content: `Seed baseline message at rowid ${rid}`,
        createdAt: '2026-12-09T01:00:00.000Z',
      };
      const encoded = canonicalJson(record);
      const digest = createHash('sha256').update(encoded).digest('hex');
      insert.run(rid, sourceId, encoded, digest);
    }
    const hasSync = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sync_state'").get();
    if (hasSync && authorityDirForSyncState) {
      db.prepare('INSERT OR REPLACE INTO sync_state(authority, localCursor, remoteCursor) VALUES (?, ?, ?)')
        .run(authorityDirForSyncState, targetRowid, targetRowid);
    }
  } finally {
    db.close();
  }
}

test('SEAM-01 case 1 (dual-db): rewinds source_cursor on rollback when FTS index is ahead of restored sources.sqlite', async (t) => {
  const root = makeTempDir(t, 'w328-seam01-dual-');
  const authDir = join(root, 'authority');
  const devDir = join(root, 'replica');

  const mem1 = new TinaSelfMem({ authorityDir: authDir, deviceDir: devDir, defaultBotId: 'tina-main', sharedSourcesDb: false });
  await mem1.ensureReady('tina-main');
  await mem1.close();

  // Seed identical sparse rows ending at rowid = 180 in both authority and replica, then sync FTS via ensureReady
  seedSparseSourcesUpToRowid(join(authDir, 'sources.sqlite'), 180);
  seedSparseSourcesUpToRowid(join(devDir, 'sources.sqlite'), 180, authDir);

  const mem2 = new TinaSelfMem({ authorityDir: authDir, deviceDir: devDir, defaultBotId: 'tina-main', sharedSourcesDb: false });
  await mem2.ensureReady('tina-main');
  assert.equal(await mem2.shared.maxSourceRowid(), 180);
  assert.equal(getSourceCursor(mem2), 180);
  await mem2.close();

  // Snapshot pre-P2 sources.sqlite (authority + replica at MAX(rowid)=180)
  const authBak = join(root, 'auth-180.sqlite');
  const repBak = join(root, 'rep-180.sqlite');
  copySqliteSnapshot(join(authDir, 'sources.sqlite'), authBak);
  copySqliteSnapshot(join(devDir, 'sources.sqlite'), repBak);

  // Post-P2: write 2 new records -> rowid 181, 182; source_cursor advances to 182
  const mem3 = new TinaSelfMem({ authorityDir: authDir, deviceDir: devDir, defaultBotId: 'tina-main', sharedSourcesDb: false });
  await mem3.ensureReady('tina-main');
  await mem3.ingestSource({
    sourceId: 'conversation:post-p2-181',
    agentId: 'tina-main',
    sessionId: 'sess-p2',
    channel: 'cortico',
    role: 'user',
    content: 'Post P2 record 181',
    createdAt: '2026-12-09T02:00:00.000Z',
  });
  await mem3.ingestSource({
    sourceId: 'conversation:post-p2-182',
    agentId: 'tina-main',
    sessionId: 'sess-p2',
    channel: 'cortico',
    role: 'user',
    content: 'Post P2 record 182',
    createdAt: '2026-12-09T02:01:00.000Z',
  });
  assert.equal(await mem3.shared.maxSourceRowid(), 182);
  assert.equal(getSourceCursor(mem3), 182);
  await mem3.close();

  // Disaster rollback: restore ONLY authority/sources.sqlite and replica/sources.sqlite back to rowid 180,
  // deliberately leaving selfmem-fts-index.sqlite untouched (source_cursor still 182).
  copySqliteSnapshot(authBak, join(authDir, 'sources.sqlite'));
  copySqliteSnapshot(repBak, join(devDir, 'sources.sqlite'));

  // Reopen TinaSelfMem -> ensureReady detects after(182) > maxRowid(180) and rewinds cursor to 180.
  const mem4 = new TinaSelfMem({ authorityDir: authDir, deviceDir: devDir, defaultBotId: 'tina-main', sharedSourcesDb: false });
  t.after(async () => { try { await mem4.close(); } catch {} });
  await mem4.ensureReady('tina-main');
  assert.equal(getSourceCursor(mem4), 180);

  // New write after rollback gets rowid = 181 and must be indexed & searchable immediately
  await mem4.ingestSource({
    sourceId: 'conversation:post-rollback-181',
    agentId: 'tina-main',
    sessionId: 'sess-rb',
    channel: 'cortico',
    role: 'user',
    content: 'Recovered write SEAM01_POST_ROLLBACK_TOKEN_181',
    createdAt: '2026-12-09T03:00:00.000Z',
  });
  assert.equal(await mem4.shared.maxSourceRowid(), 181);
  assert.equal(getSourceCursor(mem4), 181);

  const searchRes = await mem4.search({ query: 'SEAM01_POST_ROLLBACK_TOKEN_181', scope: 'raw' });
  assert.equal(searchRes.hits.length, 1);
  assert.equal(searchRes.hits[0].ref, 'src:conversation:post-rollback-181');
});

test('SEAM-01 case 2 (sharedSourcesDb: true + empty DB rollback): self-heals without creating replica/sources.sqlite', async (t) => {
  const root = makeTempDir(t, 'w328-seam01-shared-');
  const authDir = join(root, 'authority');
  const devDir = join(root, 'replica');

  const mem1 = new TinaSelfMem({ authorityDir: authDir, deviceDir: devDir, defaultBotId: 'tina-single', sharedSourcesDb: true });
  await mem1.ensureReady('tina-single');
  assert.equal(existsSync(join(devDir, 'sources.sqlite')), false);

  // Snapshot empty authority DB (maxRowid == 0)
  await mem1.close();
  const emptyBak = join(root, 'auth-empty.sqlite');
  copySqliteSnapshot(join(authDir, 'sources.sqlite'), emptyBak);

  // Write 3 rows -> source_cursor advances to 3
  const mem2 = new TinaSelfMem({ authorityDir: authDir, deviceDir: devDir, defaultBotId: 'tina-single', sharedSourcesDb: true });
  await mem2.ensureReady('tina-single');
  for (let i = 1; i <= 3; i += 1) {
    await mem2.ingestSource({
      sourceId: `conversation:shared-pre-${i}`,
      agentId: 'tina-single',
      sessionId: 's1',
      channel: 'cortico',
      role: 'user',
      content: `Shared pre-rollback ${i}`,
      createdAt: `2026-12-09T04:0${i}:00.000Z`,
    });
  }
  assert.equal(getSourceCursor(mem2), 3);
  await mem2.close();

  // Rollback authority to empty DB (maxRowid == 0), leaving FTS index at source_cursor == 3
  copySqliteSnapshot(emptyBak, join(authDir, 'sources.sqlite'));

  const mem3 = new TinaSelfMem({ authorityDir: authDir, deviceDir: devDir, defaultBotId: 'tina-single', sharedSourcesDb: true });
  t.after(async () => { try { await mem3.close(); } catch {} });
  await mem3.ensureReady('tina-single');
  assert.equal(await mem3.shared.maxSourceRowid(), 0);
  assert.equal(getSourceCursor(mem3), 0);

  await mem3.ingestSource({
    sourceId: 'conversation:shared-after-empty-1',
    agentId: 'tina-single',
    sessionId: 's2',
    channel: 'cortico',
    role: 'user',
    content: 'Fresh write after empty rollback SEAM01_SHARED_EMPTY_OK',
    createdAt: '2026-12-09T05:00:00.000Z',
  });
  assert.equal(getSourceCursor(mem3), 1);
  assert.equal(existsSync(join(devDir, 'sources.sqlite')), false, 'replica/sources.sqlite must NOT be created');

  const hits = await mem3.search({ query: 'SEAM01_SHARED_EMPTY_OK', scope: 'raw' });
  assert.equal(hits.hits.length, 1);
});

test('SEAM-01 case 3 (monotonic progression): after <= maxRowid indexes incrementally with zero duplicate source_turns', async (t) => {
  const root = makeTempDir(t, 'w328-seam01-mono-');
  const authDir = join(root, 'authority');
  const devDir = join(root, 'replica');

  const mem = new TinaSelfMem({ authorityDir: authDir, deviceDir: devDir, defaultBotId: 'tina-mono', sharedSourcesDb: true });
  t.after(async () => { try { await mem.close(); } catch {} });
  await mem.ensureReady('tina-mono');

  for (let i = 1; i <= 5; i += 1) {
    await mem.ingestSource({
      sourceId: `conversation:mono-${i}`,
      agentId: 'tina-mono',
      sessionId: 's-mono',
      channel: 'cortico',
      role: 'user',
      content: `Monotonic entry ${i} SEAM01_MONO_${i}`,
      createdAt: `2026-12-09T06:0${i}:00.000Z`,
    });
  }
  // Trigger redundant syncs
  await mem.ensureReady('tina-mono');
  await mem._syncDerivedIndex();

  assert.equal(await mem.shared.maxSourceRowid(), 5);
  assert.equal(getSourceCursor(mem), 5);
  const seenRow = mem.indexDb.prepare('SELECT COUNT(*) AS n FROM seen_sources').get();
  const recallRow = mem.indexDb.prepare('SELECT COUNT(*) AS n FROM recall_rows').get();
  assert.equal(Number(seenRow.n), 5);
  assert.equal(Number(recallRow.n), 5);
  const searchRes = await mem.search({ query: 'SEAM01_MONO_5', scope: 'raw' });
  assert.equal(searchRes.hits.length, 1);
});
