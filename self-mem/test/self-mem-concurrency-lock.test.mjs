import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { TinaSelfMem } from '../src/core.mjs';
import { isSqliteBusyError } from '../vendor/shared/src/gitmem-shared.mjs';

function makeTempDir(t, prefix = 'w318-lock-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('isSqliteBusyError recognizes SQLITE_BUSY / database is locked errors accurately', () => {
  assert.equal(isSqliteBusyError({ errcode: 5, message: 'database is locked' }), true);
  assert.equal(isSqliteBusyError({ errcode: 6, message: 'database table is locked' }), true);
  assert.equal(isSqliteBusyError(new Error('SQLITE_BUSY: database is locked')), true);
  assert.equal(isSqliteBusyError(new Error('ENOENT: no such file')), false);
  assert.equal(isSqliteBusyError(null), false);
});

test('authority coordinator & indexDb retry cleanly on transient SQLITE_BUSY instead of failing immediately', async (t) => {
  const root = makeTempDir(t, 'w318-retry-');
  const authorityDir = join(root, 'authority');
  const deviceDir = join(root, 'replica');

  const mem = new TinaSelfMem({
    authorityDir,
    deviceDir,
    defaultBotId: 'tina-main',
    lockRetry: { maxAttempts: 8, baseDelayMs: 40, maxDelayMs: 120 },
  });
  t.after(async () => { try { await mem.close(); } catch {} });
  await mem.ensureReady('tina-main');

  // Shrink SQLite native busy_timeout to 40ms so the external lock deterministically triggers SQLITE_BUSY
  // and exercises our JS jittered-backoff retry layer.
  mem.shared.coordinator.exec('PRAGMA busy_timeout=40');
  mem.indexDb.exec('PRAGMA busy_timeout=40');

  // 1) Hold an external write lock on .gitmem-coordination.sqlite for 180ms (> 40ms busy_timeout)
  const extCoord = new DatabaseSync(join(authorityDir, '.gitmem-coordination.sqlite'));
  t.after(() => { try { extCoord.close(); } catch {} });
  extCoord.exec('BEGIN IMMEDIATE');
  const releaseCoord = setTimeout(() => { try { extCoord.exec('COMMIT'); } catch {} }, 180);
  t.after(() => clearTimeout(releaseCoord));

  const noteRes = await mem.addNote({
    noteId: 'w318-coord-retry-note',
    title: 'Coord retry test',
    content: 'Written after transient coordinator SQLITE_BUSY cleared.',
    agentId: 'tina-main',
  });
  assert.equal(noteRes.noteId, 'w318-coord-retry-note');

  // 2) Hold an external write lock on selfmem-fts-index.sqlite for 180ms during ingestSource -> _syncDerivedIndex
  const extIdx = new DatabaseSync(join(deviceDir, 'selfmem-fts-index.sqlite'));
  t.after(() => { try { extIdx.close(); } catch {} });
  extIdx.exec('BEGIN IMMEDIATE');
  const releaseIdx = setTimeout(() => { try { extIdx.exec('COMMIT'); } catch {} }, 180);
  t.after(() => clearTimeout(releaseIdx));

  const srcRes = await mem.ingestSource({
    sourceId: 'conversation:w318-idx-retry-1',
    agentId: 'tina-main',
    sessionId: 'sess-retry',
    channel: 'cortico',
    role: 'user',
    content: 'Index retry unique token W318_IDX_RETRY_OK',
    createdAt: '2026-12-09T07:30:00.000Z',
  });
  assert.equal(srcRes.inserted, true);

  const searchRes = await mem.search({ query: 'W318_IDX_RETRY_OK', scope: 'raw' });
  assert.equal(searchRes.hits.length, 1);
});

test('multi-instance concurrent addNote + ingestSource + new bot registration + _syncDerivedIndex produces 0 database is locked errors', async (t) => {
  const root = makeTempDir(t, 'w318-concurrent-');
  const authorityDir = join(root, 'authority');
  const deviceDir = join(root, 'replica');

  // Two independent TinaSelfMem instances sharing the same authorityDir & deviceDir
  // (mirrors tina-main + 8896 HTTP server concurrently writing to the same SQLite files).
  const memMain = new TinaSelfMem({
    authorityDir,
    deviceDir,
    defaultBotId: 'tina-main',
    lockRetry: { maxAttempts: 8, baseDelayMs: 30, maxDelayMs: 250 },
  });
  const memHttp = new TinaSelfMem({
    authorityDir,
    deviceDir,
    defaultBotId: 'tina-worker-carbon',
    lockRetry: { maxAttempts: 8, baseDelayMs: 30, maxDelayMs: 250 },
  });
  t.after(async () => {
    try { await memMain.close(); } catch {}
    try { await memHttp.close(); } catch {}
  });

  await memMain.ensureReady('tina-main');
  await memHttp.ensureReady('tina-worker-carbon');

  // Simultaneously register new bot workspaces (triggers git clone outside authority mutex),
  // write notes, patch ledger, and ingest sources from both instances.
  const tasks = [
    memMain.addNote({ noteId: 'w318-c-note-1', title: 'Main Note 1', content: 'Concurrent main note 1', agentId: 'tina-main' }),
    memHttp.patchLedger({ agentId: 'tina-worker-carbon', mode: 'replace', newText: '# carbon ledger v1', summary: 'init carbon' }),
    memMain.addNote({ noteId: 'w318-c-note-2', title: 'Main Note 2', content: 'Concurrent main note 2', agentId: 'tina-main' }),
    memHttp.addNote({ noteId: 'w318-c-note-3', title: 'Worker Note 3', content: 'Concurrent worker note 3', agentId: 'tina-worker-new' }),
    memMain.ingestSource({
      sourceId: 'conversation:w318-c-src-1',
      agentId: 'tina-main',
      sessionId: 's1',
      channel: 'cortico',
      role: 'user',
      content: 'Concurrent source 1 W318_CONC_SRC_1',
      createdAt: '2026-12-09T07:31:00.000Z',
    }),
    memHttp.ingestSource({
      sourceId: 'conversation:w318-c-src-2',
      agentId: 'tina-worker-carbon',
      sessionId: 's2',
      channel: 'cortico',
      role: 'assistant',
      content: 'Concurrent source 2 W318_CONC_SRC_2',
      createdAt: '2026-12-09T07:31:01.000Z',
    }),
  ];

  const results = await Promise.all(tasks);
  assert.equal(results.length, 6);

  // Verify all notes, ledger, and sources are readable and indexed without error
  const [n1, n2, n3, ledger, s1, s2] = await Promise.all([
    memMain.readRef('note:w318-c-note-1'),
    memHttp.readRef('note:w318-c-note-2'),
    memMain.readRef('note:w318-c-note-3'),
    memMain.readLedger({ agentId: 'tina-worker-carbon' }),
    memHttp.search({ query: 'W318_CONC_SRC_1', scope: 'raw' }),
    memMain.search({ query: 'W318_CONC_SRC_2', scope: 'raw' }),
  ]);
  assert.match(n1.content, /Concurrent main note 1/);
  assert.match(n2.content, /Concurrent main note 2/);
  assert.match(n3.content, /Concurrent worker note 3/);
  assert.match(ledger.content, /# carbon ledger v1/);
  assert.equal(s1.hits.length, 1);
  assert.equal(s2.hits.length, 1);
});
