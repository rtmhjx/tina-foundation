import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { TinaSelfMem } from '../src/core.mjs';
import { TinaSelfMemPersona } from '../src/cortico-bot.mjs';
import { createSelfMemHttpServer, RemoteTinaSelfMemClient } from '../src/http-server.mjs';
import { WindowLedgerStore } from '../src/ledger-wal.mjs';
import { extractRefsFromText } from '../src/ref-edges.mjs';
import { buildFtsQuery, segmentForFts } from '../src/text.mjs';
import { createSelfMemToolkit, createSelfMemToolkitV2, MEM_LIST_DEFAULT_MAX_CHARS } from '../src/tools.mjs';

const AGENT = 'tina-w531';
const hex = (tag) => createHash('sha256').update(`w531-${tag}`).digest('hex');
const iso = (secOffset) => new Date(Date.UTC(2026, 11, 14, 0, 0, secOffset)).toISOString();

function makeTempDir(t, prefix = 'w531-delta-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function makeMem(t, opts = {}) {
  const root = makeTempDir(t);
  const mem = new TinaSelfMem({
    dataDir: join(root, 'self-mem'),
    defaultBotId: AGENT,
    agentId: AGENT,
    sharedSourcesDb: true,
    ...opts,
  });
  t.after(async () => { try { await mem.close(); } catch {} });
  await mem.ensureReady(AGENT);
  return { root, mem };
}

test('W-531 (1): segmentForFts preserves TF, splits camelCase/PascalCase/snake_case subwords, fixes BM25 ranking, and auto-upgrades legacy index', async (t) => {
  // 1) Tokenizer unit behavior
  const idx = segmentForFts('quartz quartz quartz alpha');
  assert.equal(idx.filter((tok) => tok === 'quartz').length, 3, 'index side must preserve TF');
  assert.deepEqual(segmentForFts('quartz quartz alpha', { forQuery: true }), ['quartz', 'alpha']);
  assert.deepEqual(segmentForFts('world_operator'), ['world_operator', 'world', 'operator']);
  assert.deepEqual(segmentForFts('getWorkspaceSpecs'), ['getworkspacespecs', 'get', 'workspace', 'specs']);
  assert.deepEqual(segmentForFts('HTTPServerRetry'), ['httpserverretry', 'http', 'server', 'retry']);
  const spam = segmentForFts('echo '.repeat(200), { maxTermFreq: 16 });
  assert.equal(spam.length, 16, 'per-doc TF cap must prevent keyword stuffing');

  // 2) End-to-end TinaSelfMem FTS5 BM25 ranking (high-TF rich doc strictly outranks single-mention short doc)
  const { mem } = await makeMem(t);
  const t0 = 1000;
  await mem.shared.appendSources([
    {
      sourceId: `conversation:${hex('bm25-short')}`,
      agentId: AGENT,
      sessionId: 's-bm25-a',
      channel: 'cortico',
      role: 'user',
      content: 'quartz note today',
      createdAt: iso(t0 + 1),
    },
    {
      sourceId: `conversation:${hex('bm25-rich')}`,
      agentId: AGENT,
      sessionId: 's-bm25-b',
      channel: 'cortico',
      role: 'user',
      content: 'quartz cache invalidation note: quartz index and quartz compaction with quartz quartz quartz quartz quartz tuning',
      createdAt: iso(t0),
    },
    {
      sourceId: `conversation:${hex('ident-src')}`,
      agentId: AGENT,
      sessionId: 's-ident',
      channel: 'cortico',
      role: 'assistant',
      content: 'Call getWorkspaceSpecs before world_operator mount; handle WORKSPACE_CONFLICT via HTTPServer retry',
      createdAt: iso(t0 + 2),
    },
  ], { sync: false });

  await mem.addNote({
    noteId: 'bm25-note-short',
    title: 'Short Quartz',
    content: 'quartz reminder',
    createdAt: iso(t0 + 10),
  });
  await mem.addNote({
    noteId: 'bm25-note-rich',
    title: 'Quartz Deep Dive',
    content: 'quartz oscillator quartz drift quartz calibration quartz stability quartz thermal quartz curve',
    createdAt: iso(t0 + 9),
  });
  await mem.addNote({
    noteId: 'ident-note-1',
    title: 'Operator Hook',
    content: 'Use getWorkspaceSpecs and snake_case world_operator when mounting',
    createdAt: iso(t0 + 11),
  });
  await mem._syncDerivedIndex();

  const srcRank = await mem.search({ query: 'quartz', scope: 'talk', limit: 5 });
  assert.equal(srcRank.hits[0].ref, `src:conversation:${hex('bm25-rich')}`, 'high-TF L0 source must outrank 1x mention');

  const noteRank = await mem.search({ query: 'quartz', scope: 'notes', limit: 5 });
  assert.equal(noteRank.hits[0].ref, 'note:bm25-note-rich', 'high-TF note must outrank 1x mention');

  // Subword hits across both L0 and L1 notes
  for (const q of ['workspace specs', 'world operator', 'http server', 'workspace conflict']) {
    const res = await mem.search({ query: q, scope: 'all', limit: 10 });
    assert.ok(
      res.hits.some((h) => h.ref === `src:conversation:${hex('ident-src')}`),
      `subword query "${q}" must hit L0 identifier doc`,
    );
  }
  for (const q of ['workspace specs', 'world operator']) {
    const res = await mem.search({ query: q, scope: 'notes', limit: 10 });
    assert.ok(
      res.hits.some((h) => h.ref === 'note:ident-note-1'),
      `subword query "${q}" must hit L1 identifier note`,
    );
  }
  assert.equal(
    buildFtsQuery('world_operator world', 'AND'),
    '("world_operator" OR ("world" AND "operator")) AND "world"',
  );
  assert.equal(
    buildFtsQuery('getWorkspaceSpecs deploy', 'OR'),
    '("getworkspacespecs" OR ("get" AND "workspace" AND "specs")) OR "deploy"',
  );

  // 3) Smooth upgrade of pre-W531 index missing fts_tokenizer_version & ref_edges_version
  const upgradeRoot = makeTempDir(t, 'w531-upgrade-');
  const upgradeDir = join(upgradeRoot, 'self-mem');
  const m1 = new TinaSelfMem({ dataDir: upgradeDir, defaultBotId: AGENT, agentId: AGENT, sharedSourcesDb: true });
  await m1.ensureReady(AGENT);
  await m1.addNote({
    noteId: 'legacy-ident-note',
    title: 'LegacyPreUpgrade',
    content: 'Contains legacyCamelCaseToken and legacy_snake_token',
  });
  await m1.shared.appendSources([
    {
      sourceId: `conversation:${hex('legacy-up-src')}`,
      agentId: AGENT,
      sessionId: 's-up',
      channel: 'cortico',
      role: 'user',
      content: 'legacyCamelCaseSrc and legacy_snake_src',
      createdAt: iso(2000),
    },
  ], { sync: false });
  await m1._syncDerivedIndex();

  // Downgrade index_meta and FTS tables to simulate a pre-W531 index on disk
  m1.indexDb.exec(`
    DELETE FROM index_meta WHERE key IN ('fts_tokenizer_version', 'ref_edges_version');
    DELETE FROM entries_fts;
    INSERT INTO entries_fts (entryId, segTitle, segContent, segExtra)
      VALUES ('legacy-ident-note', 'legacypreupgrade', 'legacycamelcasetoken legacy_snake_token', '');
    DROP TABLE IF EXISTS recall_talk;
    CREATE VIRTUAL TABLE recall_talk USING fts5(seg, content='');
    INSERT INTO recall_talk (rowid, seg)
      SELECT rowid, 'user legacycamelcasesrc legacy_snake_src' FROM recall_rows;
    DELETE FROM ref_edges;
  `);
  await m1.close();

  const m2 = new TinaSelfMem({ dataDir: upgradeDir, defaultBotId: AGENT, agentId: AGENT, sharedSourcesDb: true });
  t.after(async () => { try { await m2.close(); } catch {} });
  await m2.ensureReady(AGENT);

  assert.equal(m2.indexDb.prepare("SELECT value FROM index_meta WHERE key = 'fts_tokenizer_version'").get()?.value, '2');
  assert.equal(m2.indexDb.prepare("SELECT value FROM index_meta WHERE key = 'ref_edges_version'").get()?.value, '1');
  const upNoteHit = await m2.search({ query: 'camel case token', scope: 'notes', limit: 5 });
  assert.ok(upNoteHit.hits.some((h) => h.ref === 'note:legacy-ident-note'), 'upgraded entries_fts must hit camelCase subwords');
  const upSrcHit = await m2.search({ query: 'camel case src', scope: 'talk', limit: 5 });
  assert.ok(upSrcHit.hits.some((h) => h.ref === `src:conversation:${hex('legacy-up-src')}`), 'upgraded recall_talk must hit camelCase subwords');
});

test('W-531 (2): ref_edges incremental sync (CRUD + TINA_SELF.md + bookmarks), 10k+ recallUnpromoted latency & cursor pagination', async (t) => {
  // 1) Prose ref extraction helper skips code blocks
  assert.deepEqual(
    extractRefsFromText('Refs: [src:conv-1], L1:memo-7, `src:fake-inline`, ```\nsrc:fake-block\n```, bot:tina-main.'),
    ['src:conv-1', 'note:memo-7', 'bot:tina-main'],
  );

  const { mem } = await makeMem(t);
  const toolkit = createSelfMemToolkit(mem, { agentId: AGENT });
  const v2 = createSelfMemToolkitV2(mem, { agentId: AGENT });

  // Seed 10,050 L0 turns (10,000 said + 50 sys/did) cleanly in batches
  const totalSaid = 10_000;
  const baseMs = Date.UTC(2026, 11, 1, 0, 0, 0);
  const allSources = [];
  for (let i = 1; i <= totalSaid; i++) {
    allSources.push({
      sourceId: `conversation:${hex(`u-${i}`)}`,
      agentId: AGENT,
      sessionId: `sess-${i % 20}`,
      channel: i % 3 === 0 ? 'coodock' : 'cortico',
      role: 'user',
      content: `合成原话样本 #${i}：讨论实验参数与日常细节。`,
      createdAt: new Date(baseMs + i * 1000).toISOString(),
    });
  }
  for (let i = 1; i <= 50; i++) {
    allSources.push({
      sourceId: `event:${hex(`sys-${i}`)}`,
      agentId: AGENT,
      sessionId: 'sess-sys',
      channel: 'system',
      kind: 'event',
      role: 'external',
      content: `[空闲自动唤醒 · idle] 巡检 #${i}`,
      createdAt: new Date(baseMs + (totalSaid + i) * 1000).toISOString(),
    });
  }
  for (let i = 0; i < allSources.length; i += 1000) {
    await mem.shared.appendSources(allSources.slice(i, i + 1000), { sync: false });
  }
  await mem._syncDerivedIndex();

  // Reference the newest 9,950 said turns via 200 notes + TINA_SELF.md + 1 bookmark,
  // leaving the oldest 50 said turns (#1..#50) unreferenced!
  // Wait: let's reference #51..#10000 so unreferenced #1..#50 sit at the OLDEST tail,
  // forcing recallUnpromoted to skip 9,950 newer cited rows via ref_edges index!
  const noteBatchRefs = [];
  for (let i = 51; i <= 9990; i++) {
    noteBatchRefs.push(`src:conversation:${hex(`u-${i}`)}`);
  }
  for (let b = 0; b < 100; b++) {
    const chunk = noteBatchRefs.slice(b * 100, (b + 1) * 100);
    if (!chunk.length) break;
    await mem.addNote({
      noteId: `bulk-cite-${b}`,
      title: `批量引用卡 ${b}`,
      content: `引用一批原话 (batch ${b})`,
      refs: chunk,
      createdAt: iso(3000 + b),
    });
  }
  // Cite #9991..#9995 via bookmark
  await mem.addBookmark({
    bookmarkId: 'bm-cite-tail',
    title: '观察尾部 5 条',
    content: '待观察尾部原话',
    refs: [9991, 9992, 9993, 9994, 9995].map((i) => `src:conversation:${hex(`u-${i}`)}`),
  });
  // Cite #9996..#10000 via TINA_SELF.md (including short ref form!)
  await mem.patchSelf({
    action: 'promote',
    heading: '主线引用',
    newText: [
      `主线记忆 [src:conversation:${hex('u-9996').slice(0, 12)}]`,
      `与 [src:conversation:${hex('u-9997')}]`,
      `[src:conversation:${hex('u-9998')}]`,
      `[src:conversation:${hex('u-9999')}]`,
      `[src:conversation:${hex('u-10000')}]`,
    ].join(' '),
    reason: 'w531 canvas citation test',
  });

  // Measure recallUnpromoted latency across 20 runs on 10,050 rows
  const latencies = [];
  let sweep;
  for (let k = 0; k < 20; k++) {
    const t0 = performance.now();
    sweep = await mem.recallUnpromoted({ limit: 20, excludeAutomation: true });
    latencies.push(performance.now() - t0);
  }
  latencies.sort((a, b) => a - b);
  const p50 = latencies[Math.floor(latencies.length * 0.5)];
  const p95 = latencies[Math.floor(latencies.length * 0.95)];
  t.diagnostic(`recallUnpromoted (10,050 rows, 9,950 newer cited worst-case scan) p50=${p50.toFixed(2)}ms p95=${p95.toFixed(2)}ms`);
  assert.ok(p95 < 80, `expected 10k+ recallUnpromoted p95 < 80ms, got ${p95.toFixed(2)}ms`);

  // Also measure 10k index head-hit latency starting near an unpromoted window
  const headLatencies = [];
  for (let k = 0; k < 20; k++) {
    const t0 = performance.now();
    await mem.recallUnpromoted({ limit: 20, excludeAutomation: true, beforeCreatedAt: new Date(baseMs + 51 * 1000).toISOString() });
    headLatencies.push(performance.now() - t0);
  }
  headLatencies.sort((a, b) => a - b);
  t.diagnostic(`recallUnpromoted (10,050 rows, unpromoted window head) p50=${headLatencies[10].toFixed(2)}ms p95=${headLatencies[19].toFixed(2)}ms`);

  // Verify the oldest 50 turns (#50 down to #1) are returned cleanly with cursor pagination & maxChars budget
  const seenRefs = [];
  let cursor;
  let pages = 0;
  do {
    const page = await toolkit.call('mem_recall_unpromoted', {
      limit: 15,
      maxChars: MEM_LIST_DEFAULT_MAX_CHARS,
      ...(cursor ? { cursor } : {}),
    });
    assert.ok(JSON.stringify(page).length <= MEM_LIST_DEFAULT_MAX_CHARS);
    for (const h of page.hits) seenRefs.push(h.ref);
    cursor = page.nextCursor;
    pages++;
  } while (cursor && pages < 15);
  assert.equal(seenRefs.length, 50, 'must recover all 50 unreferenced turns across cursor pages');
  assert.equal(new Set(seenRefs).size, 50, 'zero duplicate hits across pages');
  assert.equal(seenRefs[0], `src:conversation:${hex('u-50').slice(0, 12)}`);
  assert.equal(seenRefs[49], `src:conversation:${hex('u-1').slice(0, 12)}`);

  // v2 mem_search(unreferenced: true) parity + excludeAutomation: false includes sys
  const v2Page = await v2.call('mem_search', { unreferenced: true, limit: 10 });
  assert.equal(v2Page.hits.length, 10);
  const withSys = await mem.recallUnpromoted({ limit: 20, excludeAutomation: false });
  assert.ok(withSys.hits.some((h) => h.ref.startsWith('src:event:')));

  // Verify ref_edges update & delete synchronization:
  // 1) Update note to remove u-51 and add u-1 -> u-51 becomes unpromoted, u-1 becomes promoted
  await mem.addNote({
    noteId: 'bulk-cite-0',
    title: '批量引用卡 0 (已修订)',
    content: '去掉 u-51 改为引用 u-1',
    refs: [
      `src:conversation:${hex('u-1')}`,
      ...Array.from({ length: 99 }, (_, j) => `src:conversation:${hex(`u-${52 + j}`)}`),
    ],
  });
  const afterUpdate = await mem.recallUnpromoted({ limit: 100, excludeAutomation: true });
  assert.ok(afterUpdate.hits.some((h) => h.ref === `src:conversation:${hex('u-51')}`), 'removed ref must reappear as unpromoted');
  assert.ok(!afterUpdate.hits.some((h) => h.ref === `src:conversation:${hex('u-1')}`), 'newly cited ref must be excluded');

  // 2) Git entry deletion removes its ref_edges
  execFileSync('git', ['-C', mem.authorityDir, 'rm', '-q', 'entries/bm-cite-tail.md']);
  execFileSync('git', [
    '-C', mem.authorityDir,
    '-c', 'user.name=w531-test',
    '-c', 'user.email=w531@local.invalid',
    'commit', '-q', '-m', 'test: delete bm-cite-tail',
  ]);
  await mem._syncDerivedIndex();
  const afterDel = await mem.recallUnpromoted({ limit: 100, excludeAutomation: true });
  assert.ok(afterDel.hits.some((h) => h.ref === `src:conversation:${hex('u-9991')}`), 'deleted bookmark refs must become unpromoted');

  // 3) 1-hop graph expansion query
  const hop = mem.expandRefEdges(`src:conversation:${hex('u-1')}`, { direction: 'inbound' });
  assert.equal(hop.inboundCount, 1);
  assert.equal(hop.inbound[0].ref, 'note:bulk-cite-0');
});

test('W-531 (3): window_ledgers WAL mode CAS, concurrency, restart recovery, sub-ms benchmark, handoff snapshot export, and mem_read(bot:)', async (t) => {
  const root = makeTempDir(t, 'w531-ledger-wal-');
  const authorityDir = join(root, 'authority');
  const deviceDir = join(root, 'replica');

  const mem = new TinaSelfMem({
    authorityDir,
    deviceDir,
    defaultBotId: AGENT,
    agentId: AGENT,
    sharedSourcesDb: true,
    ledgerMode: 'wal',
    ledgerMaxChars: 4000,
  });
  t.after(async () => { try { await mem.close(); } catch {} });
  await mem.ensureReady(AGENT);

  // 1) Set / append / replace / expectedRevision conflict / commandId idempotency / section CAS
  const rInit = await mem.patchLedger({
    agentId: AGENT,
    mode: 'replace',
    oldText: '*',
    newText: '# W-531 任务小账本\n\n## 进度\n- 初始化 WAL 小账本\n\n## 避坑\n- 禁改生产目录\n',
  });
  assert.equal(rInit.ledgerMode, 'wal');
  assert.equal(rInit.commit, null, 'WAL write must not create a Git commit');
  assert.equal(rInit.changed, true);

  const rApp = await mem.patchLedger({
    agentId: AGENT,
    mode: 'append',
    newText: '- 追加记录条目',
    expectedRevision: rInit.revision,
  });
  assert.equal(rApp.changed, true);
  assert.match(rApp.content, /追加记录条目/);

  // Stale expectedRevision rejects with LEDGER_REVISION_CONFLICT
  await assert.rejects(
    mem.patchLedger({
      agentId: AGENT,
      mode: 'set',
      section: '进度',
      newText: '- stale overwrite',
      expectedRevision: rInit.revision,
    }),
    (err) => err.code === 'LEDGER_REVISION_CONFLICT' && err.currentRevision === rApp.revision,
  );

  // Replace snippet works & rejects NOT_FOUND
  const rRep = await mem.patchLedger({
    agentId: AGENT,
    mode: 'replace',
    oldText: '初始化 WAL 小账本',
    newText: 'WAL 小账本已就绪',
    expectedRevision: rApp.revision,
  });
  assert.match(rRep.content, /WAL 小账本已就绪/);

  // Section-level CAS + commandId idempotency
  const secBefore = await mem.readLedgerSection({ agentId: AGENT, section: '进度' });
  const rSec = await mem.setLedgerSection({
    agentId: AGENT,
    section: '进度',
    body: '- 阶段 1 完成\n- 阶段 2 进行中',
    expectedVersion: secBefore.version,
    commandId: 'cmd-sec-1',
  });
  assert.equal(rSec.sectionVersion, secBefore.version + 1);
  assert.equal(rSec.replayed, false);

  const rSecReplay = await mem.setLedgerSection({
    agentId: AGENT,
    section: '进度',
    body: '- 阶段 1 完成\n- 阶段 2 进行中',
    expectedVersion: secBefore.version,
    commandId: 'cmd-sec-1',
  });
  assert.equal(rSecReplay.replayed, true);
  assert.equal(rSecReplay.revision, rSec.revision);

  await assert.rejects(
    mem.setLedgerSection({
      agentId: AGENT,
      section: '进度',
      body: '- tampered payload',
      expectedVersion: secBefore.version + 1,
      commandId: 'cmd-sec-1',
    }),
    { code: 'ID_PAYLOAD_CONFLICT' },
  );

  await assert.rejects(
    mem.setLedgerSection({
      agentId: AGENT,
      section: '进度',
      body: '- stale section version',
      expectedVersion: secBefore.version,
    }),
    (err) => err.code === 'LEDGER_SECTION_CONFLICT' && err.currentVersion === secBefore.version + 1,
  );

  // 2) Concurrent independent-section updates across two TinaSelfMem instances sharing authorityDir & deviceDir
  const memPeer = new TinaSelfMem({
    authorityDir,
    deviceDir,
    defaultBotId: AGENT,
    agentId: AGENT,
    sharedSourcesDb: true,
    ledgerMode: 'wal',
    ledgerMaxChars: 4000,
  });
  t.after(async () => { try { await memPeer.close(); } catch {} });
  await memPeer.ensureReady(AGENT);

  const [c1, c2, c3] = await Promise.all([
    mem.setLedgerSection({ agentId: AGENT, section: '并发A', body: '- A1' }),
    memPeer.setLedgerSection({ agentId: AGENT, section: '并发B', body: '- B1' }),
    mem.setLedgerSection({ agentId: AGENT, section: '并发C', body: '- C1' }),
  ]);
  assert.equal(c1.ok && c2.ok && c3.ok, true);
  const afterConc = await memPeer.readLedger({ agentId: AGENT });
  assert.match(afterConc.content, /## 并发A\n- A1/);
  assert.match(afterConc.content, /## 并发B\n- B1/);
  assert.match(afterConc.content, /## 并发C\n- C1/);

  // 3) Simulate abrupt restart (close WAL handle directly WITHOUT flushing to Git) -> reopen recovers 100%
  mem._ledgerStore.close();
  mem._ledgerStore = null;
  memPeer._ledgerStore.close();
  memPeer._ledgerStore = null;

  // Verify Git still does NOT have the uncommitted WAL sections yet!
  const gitBeforeFlush = await mem.shared.readBotEntry({ targetBotId: AGENT });
  assert.equal(gitBeforeFlush.content.includes('并发A'), false, 'before flush, Git should still hold pre-WAL template');

  const memRestarted = new TinaSelfMem({
    authorityDir,
    deviceDir,
    defaultBotId: AGENT,
    agentId: AGENT,
    sharedSourcesDb: true,
    ledgerMode: 'wal',
    ledgerMaxChars: 4000,
  });
  t.after(async () => { try { await memRestarted.close(); } catch {} });
  await memRestarted.ensureReady(AGENT);

  const recovered = await memRestarted.readLedger({ agentId: AGENT });
  assert.match(recovered.content, /## 并发A\n- A1/);
  assert.match(recovered.content, /## 并发B\n- B1/);
  assert.equal(recovered.dirty, true);

  // mem_read(ref:"bot:<agentId>") reads live WAL content at HEAD even before Git flush
  const readBotLive = await memRestarted.readRef(`bot:${AGENT}`);
  assert.equal(readBotLive.content, recovered.content);
  assert.equal(readBotLive.ledger, true);

  // 4) Sub-millisecond WAL CAS benchmark (200 consecutive section updates)
  const walLatencies = [];
  for (let i = 0; i < 200; i++) {
    const secName = `压测-${i % 5}`;
    const curSec = await memRestarted.readLedgerSection({ agentId: AGENT, section: secName });
    const t0 = performance.now();
    await memRestarted.setLedgerSection({
      agentId: AGENT,
      section: secName,
      body: `- iter=${i} status=ok`,
      expectedVersion: curSec.version,
      commandId: `bench-cmd-${i}`,
    });
    walLatencies.push(performance.now() - t0);
  }
  walLatencies.sort((a, b) => a - b);
  const walP50 = walLatencies[Math.floor(walLatencies.length * 0.5)];
  const walP95 = walLatencies[Math.floor(walLatencies.length * 0.95)];
  t.diagnostic(`window_ledgers WAL section CAS (200 writes) p50=${walP50.toFixed(3)}ms p95=${walP95.toFixed(3)}ms`);
  assert.ok(walP50 < 1.0, `expected WAL section CAS p50 < 1ms, got ${walP50.toFixed(3)}ms`);
  assert.ok(walP95 < 5.0, `expected WAL section CAS p95 < 5ms, got ${walP95.toFixed(3)}ms`);

  // Baseline comparison: Git-mode patchLedger (10 writes)
  const gitBaseDir = join(makeTempDir(t, 'w531-ledger-git-bench-'), 'self-mem');
  const memGit = new TinaSelfMem({ dataDir: gitBaseDir, defaultBotId: AGENT, agentId: AGENT, ledgerMode: 'git' });
  await memGit.ensureReady(AGENT);
  const gitLatencies = [];
  for (let i = 0; i < 10; i++) {
    const t0 = performance.now();
    await memGit.patchLedger({ agentId: AGENT, mode: 'set', section: `压测-${i % 5}`, newText: `- git=${i}` });
    gitLatencies.push(performance.now() - t0);
  }
  await memGit.close();
  gitLatencies.sort((a, b) => a - b);
  t.diagnostic(`git-mode patchLedger (10 writes) p50=${gitLatencies[Math.floor(gitLatencies.length * 0.5)].toFixed(2)}ms p95=${gitLatencies[gitLatencies.length - 1].toFixed(2)}ms`);

  // Clean up benchmark sections before handoff check
  for (let k = 0; k < 5; k++) {
    await memRestarted.patchLedger({ agentId: AGENT, mode: 'set', section: `压测-${k}`, newText: '' });
  }

  // 5) Handoff integration: Persona.onHandoff flushes WAL -> Markdown + Git,
  //    buildHandoffNavigation inlines latest ledger, and mem_read(bot:...) works at HEAD & rev
  const personaRoot = makeTempDir(t, 'w531-persona-wal-');
  const persona = new TinaSelfMemPersona({
    rootDir: personaRoot,
    dataDir: join(personaRoot, 'data'),
    memoryDir: join(personaRoot, 'memory'),
    config: { selfMem: { agentId: AGENT, ledgerMode: 'wal' } },
  }, [], { mem: memRestarted });
  t.after(() => { try { persona.journal.close(); } catch {} });

  // Confirm persona.onHandoff flushes WAL to Git and includes latest ledger in handoff navigation
  const snapshot = [
    {
      item: { type: 'message', id: 'm1', role: 'user', content: '确认 WAL 小账本交接导出是否完整' },
      context: {},
      createdAt: iso(5000),
    },
  ];
  await persona.onHandoff(snapshot);

  const onDiskLedger = readFileSync(join(authorityDir, 'bots', AGENT, '记忆库.md'), 'utf8');
  const expectedContent = (await memRestarted.readLedger({ agentId: AGENT })).content;
  assert.equal(onDiskLedger, expectedContent, 'handoff must flush exact WAL ledger Markdown to bots/<agentId>/记忆库.md');
  assert.equal((await memRestarted.readLedger({ agentId: AGENT })).dirty, false, 'dirty flag cleared after handoff flush');
  assert.ok(persona.handoff?.content.includes(`【本窗任务小账本（bot:${AGENT}）】`), 'handoff navigation must inline ledger');
  assert.ok(persona.handoff?.content.includes('## 并发A'), 'handoff navigation must reflect latest WAL sections');

  const v2Kit = createSelfMemToolkitV2(memRestarted, { agentId: AGENT });
  const toolReadBot = await v2Kit.call('mem_read', { ref: `bot:${AGENT}` });
  assert.equal(toolReadBot.content, expectedContent);

  // 6) Standalone WindowLedgerStore atomic Markdown snapshot + HTTP flush endpoint
  const snapFile = join(root, 'standalone-snap.md');
  const standaloneStore = new WindowLedgerStore(join(root, 'standalone-ledger.sqlite'), { maxChars: 2000 });
  standaloneStore.setSection({ agentId: 'snap-agent', heading: '结论', body: '- OK', expectedVersion: 0 });
  const snap = standaloneStore.exportMarkdownSnapshot('snap-agent', { targetPath: snapFile, nowIso: '2026-12-15T00:00:00Z' });
  assert.equal(existsSync(snapFile), true);
  assert.equal(readFileSync(snapFile, 'utf8'), snap.markdown);
  standaloneStore.close();

  const srv = createSelfMemHttpServer({ mem: memRestarted, token: 'w531-tok' });
  t.after(async () => { await srv.close(); });
  const { url } = await srv.listen(0, '127.0.0.1');
  const remote = new RemoteTinaSelfMemClient({ baseUrl: url, token: 'w531-tok' });
  await remote.patchLedger({ agentId: AGENT, mode: 'set', section: 'HTTP段', newText: '- remote wal ok' });
  const flushedHttp = await remote.flushLedger({ agentId: AGENT });
  assert.equal(flushedHttp.flushed, true);
  assert.match(readFileSync(join(authorityDir, 'bots', AGENT, '记忆库.md'), 'utf8'), /remote wal ok/);
});

test('W-531 (4): batched _upgradeFtsTokenizer resumes from fts_upgrade_cursor and skips legacy sources_fts when legacyFts=false', async (t) => {
  const root = makeTempDir(t, 'w531-batch-upgrade-');
  const dataDir = join(root, 'self-mem');

  // Seed a legacy-like DB that still has a physical sources_fts table and >100 recall_rows
  const m1 = new TinaSelfMem({
    dataDir,
    defaultBotId: AGENT,
    agentId: AGENT,
    sharedSourcesDb: true,
    recall: { legacyFts: true },
  });
  await m1.ensureReady(AGENT);
  const batch = [];
  for (let i = 1; i <= 260; i++) {
    batch.push({
      sourceId: `conversation:${hex(`batch-up-${i}`)}`,
      agentId: AGENT,
      sessionId: 's-batch',
      channel: 'cortico',
      role: 'user',
      content: `row_${i} batchCamelToken_${i} and batch_snake_token_${i}`,
      createdAt: iso(10_000 + i * 1000),
    });
  }
  await m1.shared.appendSources(batch, { sync: false });
  await m1._syncDerivedIndex();

  // Record sentinel in legacy sources_fts & simulate interrupted upgrade mid-way
  m1.indexDb.exec(`
    DELETE FROM index_meta WHERE key = 'fts_tokenizer_version';
    INSERT OR REPLACE INTO index_meta (key, value) VALUES ('fts_upgrade_cursor', '0');
    INSERT OR REPLACE INTO index_meta (key, value) VALUES ('fts_upgrade_max_rowid', (SELECT CAST(MAX(rowid) AS TEXT) FROM recall_rows));
    INSERT INTO recall_talk (recall_talk) VALUES ('delete-all');
    INSERT INTO recall_work (recall_work) VALUES ('delete-all');
    INSERT INTO recall_bulk (recall_bulk) VALUES ('delete-all');
    DELETE FROM sources_fts;
    INSERT INTO sources_fts (sourceId, segText, segReasoning) VALUES ('sentinel-keep', 'untouched_legacy_sentinel', '');
  `);
  await m1.close();

  // Re-open with default legacyFts=false and small migrationBatchSize=100
  const m2 = new TinaSelfMem({
    dataDir,
    defaultBotId: AGENT,
    agentId: AGENT,
    sharedSourcesDb: true,
    migrationBatchSize: 100,
  });
  t.after(async () => { try { await m2.close(); } catch {} });
  await m2.ensureReady(AGENT);

  assert.equal(m2.indexDb.prepare("SELECT value FROM index_meta WHERE key = 'fts_tokenizer_version'").get()?.value, '2');
  assert.equal(m2.indexDb.prepare("SELECT value FROM index_meta WHERE key = 'fts_upgrade_cursor'").get(), undefined);
  assert.equal(m2.indexDb.prepare("SELECT value FROM index_meta WHERE key = 'fts_upgrade_max_rowid'").get(), undefined);

  // Legacy sources_fts must remain untouched (sentinel still intact, not rebuilt)
  const sentinel = m2.indexDb.prepare("SELECT COUNT(*) AS n FROM sources_fts WHERE sourceId = 'sentinel-keep'").get()?.n;
  assert.equal(sentinel, 1, 'legacyFts=false must skip rebuilding physical sources_fts table');

  // All 260 rows must be searchable via subword tokens across multiple batches
  const hitFirst = await m2.search({ query: 'batch camel token 1', scope: 'talk', limit: 5 });
  const hitLast = await m2.search({ query: 'batch snake token 260', scope: 'talk', limit: 5 });
  assert.ok(hitFirst.hits.some((h) => h.ref === `src:conversation:${hex('batch-up-1')}`), 'first batch row indexed');
  assert.ok(hitLast.hits.some((h) => h.ref === `src:conversation:${hex('batch-up-260')}`), 'last batch row indexed');
});
