import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { TinaSelfMem } from '../src/core.mjs';
import { createSelfMemToolkit, MEM_LIST_DEFAULT_MAX_CHARS } from '../src/tools.mjs';
import { shortRef } from '../src/budget.mjs';

const AGENT = 'tina-main';
const hex = (n) => createHash('sha256').update(`p13-fixture-${n}`).digest('hex');
const iso = (secOffset) => new Date(Date.UTC(2026, 11, 10, 0, 0, secOffset)).toISOString();

async function makeP13Fixture(t, { live = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'w444-p13-'));
  const mem = new TinaSelfMem({
    dataDir: join(root, 'self-mem'),
    defaultBotId: AGENT,
    agentId: AGENT,
    sharedSourcesDb: true,
    recall: { legacyFts: !live },
  });
  t.after(async () => {
    try { await mem.close(); } catch {}
    rmSync(root, { recursive: true, force: true });
  });
  await mem.ensureReady(AGENT);

  const rows = [];
  let seq = 1;

  // 1. 25 'said' utterances (daily)
  for (let i = 1; i <= 25; i++) {
    const sid = `conversation:${hex(seq++)}`;
    rows.push({
      sourceId: sid,
      agentId: AGENT,
      sessionId: i <= 15 ? 's-daily-1' : 's-daily-2',
      channel: i % 2 === 0 ? 'cortico' : 'coodock',
      role: 'user',
      content: `日常对话条目 #${i}：${'今晚讨论浇冰与滑冰细节。'.repeat(6)}`,
      createdAt: iso(i * 10),
    });
  }

  // 2. Outward reply call + delivery receipt output -> replyConfirmed=1 on recall_rows
  const replyCallId = 'call-outward-reply-1';
  const replySrcId = `context:${hex(seq++)}`;
  rows.push({
    sourceId: replySrcId,
    agentId: AGENT,
    sessionId: 's-daily-1',
    channel: 'cortico',
    kind: 'context',
    role: 'function_call',
    content: JSON.stringify({ name: 'console_send', arguments: JSON.stringify({ text: '已确认明天晚上开浇准备。' }) }),
    createdAt: iso(260),
    original: { item: { call_id: replyCallId, name: 'console_send' } },
  });
  rows.push({
    sourceId: `context:${hex(seq++)}`,
    agentId: AGENT,
    sessionId: 's-daily-1',
    channel: 'cortico',
    kind: 'context',
    role: 'function_call_output',
    content: '{"ok":true,"delivered":true}',
    createdAt: iso(261),
    original: { item: { call_id: replyCallId } },
  });

  // 3. 'did' + 'saw' (with wide 24KB payload) + 'sys' automation event (ops)
  const toolCallId = 'call-run-1';
  rows.push({
    sourceId: `context:${hex(seq++)}`,
    agentId: AGENT,
    sessionId: 's-ops-1',
    channel: 'cortico',
    kind: 'context',
    role: 'function_call',
    content: JSON.stringify({ name: 'workspace_run', arguments: JSON.stringify({ script: 'echo check-status' }) }),
    createdAt: iso(300),
    original: { item: { call_id: toolCallId, name: 'workspace_run' } },
  });
  rows.push({
    sourceId: `context:${hex(seq++)}`,
    agentId: AGENT,
    sessionId: 's-ops-1',
    channel: 'cortico',
    kind: 'context',
    role: 'function_call_output',
    content: '宽行工具输出：' + 'X'.repeat(24000),
    createdAt: iso(305),
    original: { item: { call_id: toolCallId } },
  });
  rows.push({
    sourceId: `event:${hex(seq++)}`,
    agentId: AGENT,
    sessionId: 's-ops-1',
    channel: 'system',
    kind: 'event',
    role: null,
    content: '[主脑指令 kind=dispatch task=w444-test] 自动调度事件',
    createdAt: iso(310),
  });

  // 4. Noise rows: 'void' (empty) and 'echo' (mem_search call/output)
  for (let i = 0; i < 40; i++) {
    rows.push({
      sourceId: `conversation:${hex(seq++)}`,
      agentId: AGENT,
      sessionId: 's-noise',
      channel: 'codex',
      role: i % 2 === 0 ? 'trace' : 'user',
      content: i % 2 === 0 ? '' : '   ',
      createdAt: iso(400 + i),
    });
  }
  rows.push({
    sourceId: `context:${hex(seq++)}`,
    agentId: AGENT,
    sessionId: 's-noise',
    channel: 'cortico',
    kind: 'context',
    role: 'function_call',
    content: JSON.stringify({ name: 'mem_search', arguments: '{"query":"echo-test"}' }),
    createdAt: iso(450),
  });
  rows.push({
    sourceId: `context:${hex(seq++)}`,
    agentId: AGENT,
    sessionId: 's-noise',
    channel: 'cortico',
    kind: 'context',
    role: 'function_call_output',
    content: '{"query":"echo-test","totalReturned":1,"hits":[]}',
    createdAt: iso(451),
  });

  // 5. Additional session 's-peer' for recentPulse verification
  rows.push({
    sourceId: `conversation:${hex(seq++)}`,
    agentId: AGENT,
    sessionId: 's-peer',
    channel: 'coodock',
    role: 'user',
    content: '手机端确认会议地点在市民中心北门', // newest timestamp
    createdAt: iso(900),
  });

  await mem.shared.appendSources(rows, { sync: false });
  if (live) {
    await mem._syncDerivedIndex();
    assert.equal(mem.recallStatus().live, true);
  } else {
    await mem._syncDerivedIndex();
    const maxRow = Number(mem.indexDb.prepare('SELECT MAX(rowid) AS m FROM source_turns').get().m || 0);
    mem.indexDb.prepare("INSERT OR REPLACE INTO index_meta (key, value) VALUES ('recall_cursor', '0')").run();
    assert.ok(maxRow > 0);
    assert.equal(mem.recallStatus().live, false);
  }

  // Add a note referencing utterance #1 and a bookmark referencing utterance #2
  await mem.addNote({
    noteId: 'p13-note-1',
    title: '已升格测试备忘',
    content: '引用了第一条日常对话',
    refs: [`src:conversation:${hex(1)}`],
  });
  await mem.addBookmark({
    bookmarkId: 'bm-p13-1',
    title: '待观察书签',
    content: '引用了第二条日常对话',
    refs: [`src:conversation:${hex(2)}`],
  });

  const toolkit = createSelfMemToolkit(mem, { agentId: AGENT });
  return { mem, toolkit, hex };
}

test('P1-3: timeline supports daily/ops/all/watchlist, since/until, cursor pagination, and maxChars budget', async (t) => {
  const { mem, toolkit, hex } = await makeP13Fixture(t, { live: true });

  // Verify replyConfirmed was marked on outward reply row
  const confirmedRow = mem.indexDb.prepare('SELECT replyConfirmed FROM recall_rows WHERE sourceId = ?').get(`context:${hex(26)}`);
  assert.equal(confirmedRow?.replyConfirmed, 1);

  // Paginate daily timeline with cursor & budget check
  const seenRefs = [];
  let cursor;
  let pages = 0;
  do {
    const page = await toolkit.call('mem_timeline', {
      notebook: 'daily',
      limit: 10,
      maxChars: 2400,
      ...(cursor ? { cursor } : {}),
    });
    assert.ok(JSON.stringify(page).length <= 2400);
    for (const it of page.items) {
      assert.ok(it.ref.startsWith('src:'));
      assert.ok(it.snippet && it.snippet.length > 0);
      seenRefs.push(it.ref);
    }
    cursor = page.nextCursor;
    pages++;
  } while (cursor && pages < 20);

  assert.ok(pages >= 2);
  assert.equal(new Set(seenRefs).size, seenRefs.length, 'no duplicate refs across pages');
  assert.ok(seenRefs.includes(shortRef(`src:conversation:${hex(25)}`)));
  assert.ok(seenRefs.includes(shortRef(`src:conversation:${hex(1)}`)));
  // Noise rows (void/echo) must never appear in daily
  for (let n = 29; n <= 70; n++) {
    assert.ok(!seenRefs.includes(shortRef(`src:conversation:${hex(n)}`)), `noise row ${n} leaked`);
    assert.ok(!seenRefs.includes(shortRef(`src:context:${hex(n)}`)), `noise context ${n} leaked`);
  }

  // Ops timeline excludes sys by default when excludeAutomation=true, includes sys when false
  const opsNoSys = await mem.timeline({ notebook: 'ops', excludeAutomation: true, limit: 20 });
  assert.ok(opsNoSys.items.length >= 2);
  assert.ok(opsNoSys.items.every((x) => x.kind !== 'sys'));

  const opsWithSys = await mem.timeline({ notebook: 'ops', excludeAutomation: false, limit: 20 });
  assert.ok(opsWithSys.items.some((x) => x.kind === 'sys'));

  // Watchlist & since/until filter
  const wl = await mem.timeline({ notebook: 'watchlist', bookmarkStatus: 'watching', limit: 20 });
  assert.ok(wl.items.some((x) => x.ref === 'note:bm-p13-1'));

  const windowed = await mem.timeline({
    notebook: 'daily',
    since: iso(100),
    until: iso(200),
    limit: 50,
  });
  assert.ok(windowed.items.length > 0);
  for (const it of windowed.items) {
    assert.ok(it.createdAtMs >= Date.parse(iso(100)) && it.createdAtMs <= Date.parse(iso(200)));
  }
});

test('P1-3: recallUnpromoted skips void/echo and already-referenced sources with cursor pagination', async (t) => {
  const { toolkit, hex } = await makeP13Fixture(t, { live: true });
  const collected = [];
  let cursor;
  let guard = 0;
  do {
    const res = await toolkit.call('mem_recall_unpromoted', {
      limit: 8,
      scanLimit: 100,
      maxChars: MEM_LIST_DEFAULT_MAX_CHARS,
      ...(cursor ? { cursor } : {}),
    });
    assert.ok(JSON.stringify(res).length <= MEM_LIST_DEFAULT_MAX_CHARS);
    for (const h of res.hits) {
      collected.push(h.ref);
    }
    cursor = res.nextCursor;
    guard++;
  } while (cursor && guard < 15);

  assert.ok(collected.length >= 20);
  assert.equal(new Set(collected).size, collected.length, 'no duplicate hits across recall_unpromoted pages');
  // Promoted (#1) and bookmarked (#2) must be excluded
  assert.ok(!collected.includes(shortRef(`src:conversation:${hex(1)}`)));
  assert.ok(!collected.includes(shortRef(`src:conversation:${hex(2)}`)));
});

test('P1-3: _recentPulse uses recall_rows fast path, excludes current session, and live=false falls back cleanly', async (t) => {
  const liveCtx = await makeP13Fixture(t, { live: true });
  const pulse = liveCtx.mem._recentPulse({ excludeAgent: AGENT, excludeSession: 's-daily-1', limit: 5 });
  assert.ok(pulse.length >= 2);
  assert.ok(!pulse.some((p) => p.sessionId === 's-daily-1'));
  assert.equal(pulse[0].sessionId, 's-peer');
  assert.ok(pulse[0].preview.includes('市民中心北门'));

  const fallbackCtx = await makeP13Fixture(t, { live: false });
  const fbPulse = fallbackCtx.mem._recentPulse({ excludeAgent: AGENT, excludeSession: 's-daily-1', limit: 5 });
  assert.ok(fbPulse.length >= 1);
  const fbTimeline = await fallbackCtx.mem.timeline({ notebook: 'daily', limit: 10 });
  assert.ok(fbTimeline.items.length > 0);
  const fbUnpromoted = await fallbackCtx.mem.recallUnpromoted({ limit: 10, scanLimit: 100 });
  assert.ok(fbUnpromoted.hits.length > 0);
});

test('P1-3 regression: pre-P1-3 schema migration + coodock_use replyConfirmed filtering', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const { ensureRecallSchema, prepareRecall } = await import('../src/recall.mjs');

  // 1. Pre-P1-3 P0 schema (without replyConfirmed / callRowid) must migrate cleanly
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE source_turns (rowid INTEGER PRIMARY KEY, sourceId TEXT, agentId TEXT, channel TEXT, sessionId TEXT, kind TEXT, role TEXT, legacyScope TEXT, createdAt TEXT, createdAtMs INTEGER, content TEXT);
    CREATE TABLE index_meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE recall_rows (
      rowid INTEGER PRIMARY KEY, sourceId TEXT NOT NULL, agentId TEXT NOT NULL, channel TEXT NOT NULL,
      sessionId TEXT NOT NULL, role TEXT, tier TEXT NOT NULL, tool TEXT, label TEXT NOT NULL,
      legacyScope TEXT, createdAt TEXT NOT NULL, createdAtMs INTEGER NOT NULL DEFAULT 0, text TEXT NOT NULL
    );
    CREATE TABLE tool_calls (callId TEXT PRIMARY KEY, tool TEXT NOT NULL) WITHOUT ROWID;
  `);
  ensureRecallSchema(db);
  const rcCols = db.prepare('PRAGMA table_info(recall_rows)').all().map((c) => c.name);
  const tcCols = db.prepare('PRAGMA table_info(tool_calls)').all().map((c) => c.name);
  assert.ok(rcCols.includes('replyConfirmed'), 'recall_rows must have replyConfirmed column');
  assert.ok(tcCols.includes('callRowid'), 'tool_calls must have callRowid column');
  assert.doesNotThrow(() => prepareRecall(db));
  db.close();

  // 2. coodock_use(reply) confirmed vs failed filtering in daily timeline & recallUnpromoted
  const { mem, hex } = await makeP13Fixture(t, { live: true });
  const okCallId = 'call-coodock-ok';
  const okSrcId = `context:${hex(901)}`;
  const failCallId = 'call-coodock-fail';
  const failSrcId = `context:${hex(902)}`;
  await mem.shared.appendSources([
    {
      sourceId: okSrcId,
      agentId: AGENT,
      sessionId: 's-coodock',
      channel: 'cortico',
      kind: 'context',
      role: 'function_call',
      content: JSON.stringify({
        name: 'coodock_use',
        arguments: JSON.stringify({ action: 'reply', argsJson: JSON.stringify({ device_id: 'dev1', text: '已送达的手机私聊回复' }) }),
      }),
      createdAt: iso(950),
      original: { item: { call_id: okCallId, name: 'coodock_use' } },
    },
    {
      sourceId: `context:${hex(903)}`,
      agentId: AGENT,
      sessionId: 's-coodock',
      channel: 'cortico',
      kind: 'context',
      role: 'function_call_output',
      content: JSON.stringify({ id: 'reply-ok-1', server_seq: 1001, state: 'queued_for_phone' }),
      createdAt: iso(951),
      original: { item: { call_id: okCallId } },
    },
    {
      sourceId: failSrcId,
      agentId: AGENT,
      sessionId: 's-coodock',
      channel: 'cortico',
      kind: 'context',
      role: 'function_call',
      content: JSON.stringify({
        name: 'coodock_use',
        arguments: JSON.stringify({ action: 'reply', argsJson: JSON.stringify({ device_id: 'dev1', text: '发送失败的手机私聊回复' }) }),
      }),
      createdAt: iso(960),
      original: { item: { call_id: failCallId, name: 'coodock_use' } },
    },
    {
      sourceId: `context:${hex(904)}`,
      agentId: AGENT,
      sessionId: 's-coodock',
      channel: 'cortico',
      kind: 'context',
      role: 'function_call_output',
      content: JSON.stringify({ ok: false, error: 'DEVICE_OFFLINE' }),
      createdAt: iso(961),
      original: { item: { call_id: failCallId } },
    },
  ], { sync: false });
  await mem._syncDerivedIndex();

  const okRow = mem.indexDb.prepare('SELECT replyConfirmed FROM recall_rows WHERE sourceId = ?').get(okSrcId);
  const failRow = mem.indexDb.prepare('SELECT replyConfirmed FROM recall_rows WHERE sourceId = ?').get(failSrcId);
  assert.equal(okRow?.replyConfirmed, 1, 'confirmed coodock_use reply must have replyConfirmed=1');
  assert.equal(failRow?.replyConfirmed, 0, 'failed coodock_use reply must stay replyConfirmed=0');

  const daily = await mem.timeline({ notebook: 'daily', limit: 20 });
  const dailyRefs = daily.items.map((it) => it.ref);
  assert.ok(dailyRefs.includes(`src:${okSrcId}`), 'confirmed coodock_use reply appears in daily timeline');
  assert.ok(!dailyRefs.includes(`src:${failSrcId}`), 'failed coodock_use reply must be excluded from daily timeline');

  const unp = await mem.recallUnpromoted({ limit: 20, scanLimit: 100, excludeAutomation: true });
  const unpRefs = unp.hits.map((h) => h.ref);
  assert.ok(unpRefs.includes(`src:${okSrcId}`), 'confirmed coodock_use reply appears in recallUnpromoted');
  assert.ok(!unpRefs.includes(`src:${failSrcId}`), 'failed coodock_use reply must be excluded from recallUnpromoted');
});
