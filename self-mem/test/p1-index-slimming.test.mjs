import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { TinaSelfMem } from '../src/core.mjs';
import { shortRef } from '../src/budget.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const ADMIN_SCRIPT = join(REPO_ROOT, 'scripts/recall_admin.mjs');
const AGENT = 'tina-p14-slim';
const hex = (n) => createHash('sha256').update(`p14-slim-${n}`).digest('hex');
const iso = (sec) => new Date(Date.UTC(2026, 11, 11, 0, 0, sec)).toISOString();
const canonicalCall = (name, args) => JSON.stringify({ arguments: JSON.stringify(args), name });

async function makeMem(t, opts = {}) {
  const root = mkdtempSync(join(tmpdir(), 'w449-p14-'));
  const dataDir = join(root, 'self-mem');
  const mem = new TinaSelfMem({
    dataDir,
    defaultBotId: AGENT,
    agentId: AGENT,
    sharedSourcesDb: true,
    ...opts,
  });
  t.after(async () => {
    try { await mem.close(); } catch {}
    rmSync(root, { recursive: true, force: true });
  });
  await mem.ensureReady(AGENT);
  return { root, dataDir, mem };
}

test('P1-4 default slim mode: legacyFts=false skips sources_fts and source_turns, preserves seen_sources, _counts, short refs, and recall_rows neighbors', async (t) => {
  const { mem } = await makeMem(t);

  assert.equal(mem.recallOptions.legacyFts, false);
  const hasLegacyFts = mem.indexDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sources_fts'").get();
  assert.equal(hasLegacyFts, undefined, 'fresh default DB must not create sources_fts');

  const idPrefix = 'ab'.repeat(6);
  const idSaid1 = `conversation:${hex(1)}`;
  const idTrace = `conversation:${hex(2)}`;
  const idEchoCall = `context:${hex(3)}`;
  const idEchoOut = `context:${hex(4)}`;
  const idSaid2 = `conversation:${hex(5)}`;
  const idSaid3 = `conversation:${hex(6)}`;
  const idAmbA = `conversation:${idPrefix}${'0'.repeat(52)}`;
  const idAmbB = `conversation:${idPrefix}${'f'.repeat(52)}`;

  await mem.shared.appendSources([
    { sourceId: idSaid1, agentId: AGENT, sessionId: 's-nb', channel: 'cortico', role: 'user', content: '第一句有效对话：测试极光索引', createdAt: iso(10) },
    { sourceId: idTrace, agentId: AGENT, sessionId: 's-nb', channel: 'cortico', role: 'trace', content: '', createdAt: iso(11) },
    {
      sourceId: idEchoCall, agentId: AGENT, sessionId: 's-nb', channel: 'cortico',
      kind: 'context', role: 'function_call', content: canonicalCall('mem_search', { query: '极光索引' }),
      createdAt: iso(12), original: { item: { call_id: 'c-echo-1', name: 'mem_search' } },
    },
    {
      sourceId: idEchoOut, agentId: AGENT, sessionId: 's-nb', channel: 'cortico',
      kind: 'context', role: 'function_call_output', content: '{"query":"极光索引","hits":[]}',
      createdAt: iso(13), original: { item: { call_id: 'c-echo-1' } },
    },
    { sourceId: idSaid2, agentId: AGENT, sessionId: 's-nb', channel: 'cortico', role: 'assistant', content: '第二句有效回复：极光索引在默认瘦身模式下正常', createdAt: iso(14) },
    { sourceId: idSaid3, agentId: AGENT, sessionId: 's-nb', channel: 'cortico', role: 'user', content: '第三句有效追问：邻居查询跳过空行和回声', createdAt: iso(15) },
    { sourceId: idAmbA, agentId: AGENT, sessionId: 's-amb', channel: 'cortico', role: 'trace', content: '', createdAt: iso(16) },
    { sourceId: idAmbB, agentId: AGENT, sessionId: 's-amb', channel: 'cortico', role: 'user', content: '歧义测试第二条', createdAt: iso(17) },
  ], { sync: false });
  await mem._syncDerivedIndex();

  assert.equal(mem.indexDb.prepare('SELECT COUNT(*) AS n FROM source_turns').get().n, 0, 'slim mode must not write wide source_turns');
  assert.equal(mem.indexDb.prepare('SELECT COUNT(*) AS n FROM seen_sources').get().n, 8, 'all 8 sources tracked in seen_sources');
  assert.equal(mem.indexDb.prepare('SELECT COUNT(*) AS n FROM recall_rows').get().n, 4, 'only non-void non-echo rows enter recall_rows');
  assert.equal((await mem.stats({ syncIndex: false })).sourceCount, 8, '_counts().sourceCount reflects seen_sources');

  // Short ref resolves for said (recall_rows), void (seen_sources), and echo (seen_sources)
  const readSaid = await mem.readRef(shortRef(`src:${idSaid2}`), { includeNeighbors: 2 });
  assert.equal(readSaid.ref, `src:${idSaid2}`);
  assert.deepEqual(
    readSaid.neighbors.map((n) => n.ref),
    [`src:${idSaid1}`, `src:${idSaid3}`],
    'neighbors resolved from recall_rows skip empty trace and echo rows',
  );
  assert.equal(readSaid.neighborsBefore, 1);

  const readTrace = await mem.readRef(shortRef(`src:${idTrace}`), { includeNeighbors: 0 });
  assert.equal(readTrace.ref, `src:${idTrace}`);

  const readEcho = await mem.readRef(shortRef(`src:${idEchoCall}`), { includeNeighbors: 0 });
  assert.equal(readEcho.ref, `src:${idEchoCall}`);

  // Ambiguous short ref across seen_sources + recall_rows still throws AMBIGUOUS_REF
  await assert.rejects(
    mem.readRef(`src:conversation:${idPrefix}`),
    (err) => err.code === 'AMBIGUOUS_REF' && err.candidates.includes(`src:${idAmbA}`) && err.candidates.includes(`src:${idAmbB}`),
  );
});

test('P1-4 compactIndex: guards non-live DB, reclaims disk space, preserves monotonic rowid without FTS collision, and supports rebuildRecallLanes from shared', async (t) => {
  const { dataDir, mem } = await makeMem(t, { recall: { legacyFts: true, backfillBudgetMs: 0 } });

  // Insert legacy source_turns without running backfill yet -> live=false
  const seedRows = [];
  for (let i = 1; i <= 120; i++) {
    seedRows.push({
      sourceId: `conversation:${hex(100 + i)}`,
      agentId: AGENT,
      sessionId: 's-legacy',
      channel: 'cortico',
      role: i % 5 === 0 ? 'user' : 'trace',
      content: i % 5 === 0 ? `老库对话 #${i}：冰面压实与浇水记录` : '',
      createdAt: iso(100 + i),
    });
  }
  for (let i = 1; i <= 12; i++) {
    seedRows.push({
      sourceId: `legacy:bulk-${hex(300 + i)}`,
      agentId: AGENT,
      sessionId: 's-bulk',
      channel: 'import',
      kind: 'legacy-foundation-record',
      role: null,
      content: `历史归档大文档 #${i} ` + '冗余存档段落内容测试磁盘回收效果。'.repeat(500),
      createdAt: iso(300 + i),
    });
  }
  seedRows.push(
    {
      sourceId: `context:${hex(401)}`,
      agentId: AGENT,
      sessionId: 's-ops',
      channel: 'cortico',
      kind: 'context',
      role: 'function_call',
      content: canonicalCall('workspace_run', { script: 'echo compact-check' }),
      createdAt: iso(401),
      original: { item: { call_id: 'c-work-compact', name: 'workspace_run' } },
    },
    {
      sourceId: `context:${hex(402)}`,
      agentId: AGENT,
      sessionId: 's-ops',
      channel: 'cortico',
      kind: 'context',
      role: 'function_call_output',
      content: 'compact-check output ok',
      createdAt: iso(402),
      original: { item: { call_id: 'c-work-compact' } },
    },
    {
      sourceId: `context:${hex(403)}`,
      agentId: AGENT,
      sessionId: 's-ops',
      channel: 'cortico',
      kind: 'context',
      role: 'function_call',
      content: canonicalCall('console_send', { text: '已确认冰面冻实' }),
      createdAt: iso(403),
      original: { item: { call_id: 'c-reply-compact', name: 'console_send' } },
    },
    {
      sourceId: `context:${hex(404)}`,
      agentId: AGENT,
      sessionId: 's-ops',
      channel: 'cortico',
      kind: 'context',
      role: 'function_call_output',
      content: '{"ok":true,"delivered":true}',
      createdAt: iso(404),
      original: { item: { call_id: 'c-reply-compact' } },
    },
  );

  await mem.shared.appendSources(seedRows, { sync: false });
  await mem._syncDerivedIndex();

  // Force non-live state to verify RECALL_NOT_LIVE guard
  mem.indexDb.prepare("INSERT OR REPLACE INTO index_meta (key, value) VALUES ('recall_cursor', '0')").run();
  assert.equal(mem.recallStatus().live, false);
  await assert.rejects(mem.compactIndex(), { code: 'RECALL_NOT_LIVE' });

  // Complete backfill so live=true
  await mem.rebuildRecallLanes({ budgetMs: Infinity });
  assert.equal(mem.recallStatus().live, true);
  const preMaxRowid = mem.recallStatus().maxRowid;
  const preSearch = await mem.search({ query: '冰面压实', scope: 'all', limit: 10 });
  assert.ok(preSearch.hits.length > 0);

  // Compact with VACUUM
  const report = await mem.compactIndex({ vacuum: true });
  assert.equal(report.droppedLegacyFts, true);
  assert.equal(report.prunedSourceTurns, seedRows.length);
  assert.equal(report.seenSourcesCount, seedRows.length);
  assert.equal(report.live, true);
  assert.ok(report.afterBytes < report.beforeBytes, `expected compaction savings: ${JSON.stringify(report)}`);
  assert.equal(mem.indexDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sources_fts'").get(), undefined);
  assert.equal(mem.indexDb.prepare('SELECT COUNT(*) AS n FROM source_turns').get().n, 0);

  // Post-compact writes must get strictly greater rowids and never collide with contentless FTS5
  await mem.ingestSource({
    sourceId: `conversation:${hex(501)}`,
    agentId: AGENT,
    sessionId: 's-legacy',
    channel: 'cortico',
    role: 'trace',
    content: '',
    original: { item: { type: 'trace' } },
    createdAt: iso(501),
  });
  await mem.ingestSource({
    sourceId: `conversation:${hex(502)}`,
    agentId: AGENT,
    sessionId: 's-legacy',
    channel: 'cortico',
    role: 'user',
    content: '瘦身后新增对话：冰面压实二期验收',
    createdAt: iso(502),
  });
  assert.equal(mem.indexDb.prepare('SELECT COUNT(*) AS n FROM source_turns').get().n, 0);
  assert.equal(mem.indexDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sources_fts'").get(), undefined);
  const newRow = mem.indexDb.prepare('SELECT rowid FROM recall_rows WHERE sourceId = ?').get(`conversation:${hex(502)}`);
  assert.ok(newRow && newRow.rowid > preMaxRowid, `new rowid ${newRow?.rowid} must exceed watermark ${preMaxRowid}`);

  const afterWriteSearch = await mem.search({ query: '冰面压实', scope: 'talk', limit: 30 });
  assert.ok(afterWriteSearch.hits.some((h) => h.ref === `src:conversation:${hex(502)}`));
  assert.ok(afterWriteSearch.hits.some((h) => h.ref === `src:conversation:${hex(105)}`));

  // Rebuild recall lanes when source_turns is empty -> lossless rebuild from shared.listSourceRecords
  const rebuilt = await mem.rebuildRecallLanes();
  assert.equal(rebuilt.done, true);
  assert.equal(mem.recallStatus().live, true);
  const postRebuildSearch = await mem.search({ query: '冰面压实', scope: 'talk', limit: 30 });
  assert.equal(postRebuildSearch.hits.length, afterWriteSearch.hits.length);
  const workSearch = await mem.search({ query: 'compact-check', scope: 'work', limit: 10 });
  assert.ok(workSearch.hits.some((h) => h.label === 'call:workspace_run'));
  assert.ok(workSearch.hits.some((h) => h.label === 'result:workspace_run'));
  const replyRow = mem.indexDb.prepare('SELECT replyConfirmed FROM recall_rows WHERE sourceId = ?').get(`context:${hex(403)}`);
  assert.equal(replyRow?.replyConfirmed, 1, 'rebuild from shared preserves replyConfirmed');

  // Verify recall_admin.mjs compact-index --no-vacuum CLI works cleanly
  await mem.close();
  const cliOut = execFileSync(process.execPath, [ADMIN_SCRIPT, '--dir', dataDir, '--shared-sources', '--no-vacuum', 'compact-index'], {
    encoding: 'utf8',
  });
  const cliJson = JSON.parse(cliOut);
  assert.equal(cliJson.live, true);
  assert.equal(cliJson.droppedLegacyFts, false);
  assert.equal(cliJson.prunedSourceTurns, 0);
});

test('P1-4 review regression: sliced rebuild on mixed DB (legacy source_turns + new slim rows) preserves all slim rows and never infinite-loops', async (t) => {
  const { mem } = await makeMem(t, { recall: { legacyFts: true, backfillBudgetMs: 0 } });

  // Phase 1: seed legacy rows into source_turns & backfill
  const legacyRows = [];
  for (let i = 1; i <= 6; i++) {
    legacyRows.push({
      sourceId: `conversation:${hex(700 + i)}`,
      agentId: AGENT,
      sessionId: 's-mixed',
      channel: 'cortico',
      role: 'user',
      content: `混合库旧行 #${i} mixed_legacy_tok`,
      createdAt: iso(700 + i),
    });
  }
  await mem.shared.appendSources(legacyRows, { sync: false });
  await mem._syncDerivedIndex();
  await mem.backfillRecallLanes({ budgetMs: Infinity });
  assert.equal(mem.recallStatus().live, true);

  // Phase 2: switch to slim mode (legacyFts=false) without compactIndex yet, and add slim-only rows
  mem.recallOptions.legacyFts = false;
  await mem.ingestSource({
    sourceId: `conversation:${hex(799)}`,
    agentId: AGENT,
    sessionId: 's-mixed',
    channel: 'cortico',
    role: 'user',
    content: '混合库新增瘦身行 mixed_slim_only_tok',
    createdAt: iso(799),
  });
  assert.equal(mem.indexDb.prepare('SELECT COUNT(*) AS n FROM source_turns').get().n, 6, 'new slim row is not in source_turns');

  // Phase 3: run sliced rebuild (budgetMs=0, batchSize=2) just like recall_admin.mjs rebuild
  let step = await mem.rebuildRecallLanes({ budgetMs: 0, batchSize: 2 });
  let guard = 0;
  while (!step.done && ++guard < 20) {
    step = await mem.backfillRecallLanes({ budgetMs: 0, batchSize: 2 });
  }
  assert.equal(step.done, true, 'sliced rebuild must terminate without infinite loop');
  assert.equal(mem.recallStatus().live, true);
  assert.equal((await mem.search({ query: 'mixed_legacy_tok', scope: 'talk', limit: 10 })).hits.length, 6);
  assert.equal((await mem.search({ query: 'mixed_slim_only_tok', scope: 'talk', limit: 10 })).hits.length, 1, 'slim-only row must survive sliced rebuild');

  // Phase 4: guard against stuck cursor when recall_seq > turnMax and source_turns has no further rows
  mem.indexDb.prepare("INSERT OR REPLACE INTO index_meta (key, value) VALUES ('recall_cursor', '6')").run();
  mem.indexDb.prepare("INSERT OR REPLACE INTO index_meta (key, value) VALUES ('recall_seq', '99')").run();
  const finish = await mem.backfillRecallLanes({ budgetMs: 0, batchSize: 2 });
  assert.equal(finish.done, true);
  assert.equal(mem.recallStatus().live, true);
});