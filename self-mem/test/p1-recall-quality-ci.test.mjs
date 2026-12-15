import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { TinaSelfMem } from '../src/core.mjs';
import { createSelfMemToolkit, createSelfMemToolkitV2 } from '../src/tools.mjs';
import { shortRef } from '../src/budget.mjs';

const AGENT = 'tina-ci-bench';
const canonicalCall = (name, args) => JSON.stringify({ arguments: JSON.stringify(args), name });
const hex = (tag) => createHash('sha256').update(`p11-ci-${tag}`).digest('hex');

function makeRng(seed = 20261212) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TOPICS = [
  { key: 'glacier_rink', zh: '寒潮浇冰薄层冻实', en: 'glacier_rink_layer', note: '每晚分三次薄浇，等待底层彻底冻实后再找平。' },
  { key: 'copper_valve', zh: '地暖分水器铜阀渗漏', en: 'copper_valve_leak', note: '关闭主回水阀后更换四分生料带并打压复核。' },
  { key: 'quartz_clock', zh: '石英晶振温漂校准', en: 'quartz_clock_drift', note: '低温环境下记录每小时频率偏移并写入补偿表。' },
  { key: 'ceramic_kiln', zh: '陶窑恒温烧结曲线', en: 'ceramic_kiln_ramp', note: '升温速率控制在每分钟三度以内防止釉面开裂。' },
  { key: 'lidar_gimbal', zh: '激光雷达云台减震', en: 'lidar_gimbal_mount', note: '更换硅胶阻尼球后航测点云抖动下降七成。' },
  { key: 'solar_inverter', zh: '离网逆变器浮充策略', en: 'solar_inverter_float', note: '冬季电池组最低保护电压上调至五十二伏。' },
  { key: 'harbor_ferry', zh: '渡口雾天航标巡检', en: 'harbor_ferry_beacon', note: '能见度低于两百米时启用声光双模提示。' },
  { key: 'alpine_coffee', zh: '高海拔手冲萃取水温', en: 'alpine_coffee_brew', note: '沸点下降后适当调细研磨度补偿萃取率。' },
  { key: 'cedar_cabinet', zh: '雪松木定制柜防潮封边', en: 'cedar_cabinet_edge', note: '靠墙背板预留五毫米透气缝并使用中性硅胶。' },
  { key: 'orchid_mist', zh: '温室兰花雾化定时', en: 'orchid_mist_timer', note: '清晨七点喷雾九十秒，午后通风降湿防烂根。' },
  { key: 'tunnel_fan', zh: '隧道射流风机变频', en: 'tunnel_fan_vfd', note: '一氧化碳传感器联动三档变频节省夜间能耗。' },
  { key: 'violin_bridge', zh: '小提琴琴码音柱微调', en: 'violin_bridge_post', note: '冬季干燥期加装保湿管避免面板塌陷。' },
];

function buildSyntheticCorpus() {
  const rng = makeRng(20261212);
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];
  const sources = [];
  const echoIds = new Set();
  const baseMs = Date.UTC(2026, 11, 1, 0, 0, 0);
  let seq = 0;
  const nextIso = () => new Date(baseMs + (++seq) * 5000).toISOString();

  // Target ~1,800 rows matching §1.1 production proportions:
  // void ~80% (1440), said ~10% (180), did ~3% (54), saw ~3% (54), echo ~1.5% (27), sys ~1% (18), bulk ~1.5% (27)
  // 1. 1,440 void rows (empty streaming traces & end_turn markers)
  for (let i = 0; i < 1440; i++) {
    const sid = i % 20 === 0 ? `context:${hex(`void-end-${i}`)}` : `conversation:${hex(`void-tr-${i}`)}`;
    if (i % 20 === 0) {
      sources.push({
        sourceId: sid, agentId: AGENT, sessionId: `s-tr-${i % 12}`, channel: 'codex',
        kind: 'context', role: 'function_call', content: canonicalCall('end_turn', {}), createdAt: nextIso(),
      });
    } else {
      sources.push({
        sourceId: sid, agentId: AGENT, sessionId: `s-tr-${i % 12}`, channel: i % 2 === 0 ? 'codex' : 'dsh',
        kind: 'conversation', role: 'trace', content: '', createdAt: nextIso(),
      });
    }
  }

  // 2. 180 said rows (user messages + outward replies + assistant replies across all 12 topics)
  const saidByTopic = new Map();
  for (let i = 0; i < 180; i++) {
    const topic = TOPICS[i % TOPICS.length];
    const sid = i % 3 === 1 ? `context:${hex(`said-reply-${i}`)}` : `conversation:${hex(`said-msg-${i}`)}`;
    if (!saidByTopic.has(topic.key)) saidByTopic.set(topic.key, []);
    saidByTopic.get(topic.key).push(sid);
    if (i % 3 === 1) {
      const cid = `call-reply-${i}`;
      sources.push({
        sourceId: sid, agentId: AGENT, sessionId: `s-chat-${topic.key}-${i % 4}`, channel: 'coodock',
        kind: 'context', role: 'function_call',
        content: canonicalCall('pet_say', { text: `关于 ${topic.zh}（${topic.en}）第 ${i} 轮复核：${topic.note}` }),
        createdAt: nextIso(),
        original: { item: { call_id: cid, name: 'pet_say' } },
      });
    } else {
      sources.push({
        sourceId: sid, agentId: AGENT, sessionId: `s-chat-${topic.key}-${i % 4}`,
        channel: i % 2 === 0 ? 'cortico' : 'coodock',
        kind: 'conversation', role: i % 3 === 0 ? 'user' : 'assistant',
        content: `讨论 ${topic.zh} 与 ${topic.en} 方案 #${i}：${topic.note}`,
        createdAt: nextIso(),
      });
    }
  }

  // 3. 54 did + 54 saw paired tool calls/outputs (workspace_run / workspace_edit)
  for (let i = 0; i < 54; i++) {
    const topic = TOPICS[i % TOPICS.length];
    const callId = `call-work-${i}`;
    const toolName = i % 2 === 0 ? 'workspace_run' : 'workspace_edit';
    sources.push({
      sourceId: `context:${hex(`did-${i}`)}`, agentId: AGENT, sessionId: `s-work-${i % 6}`, channel: 'cortico',
      kind: 'context', role: 'function_call',
      content: canonicalCall(toolName, { script: `run_diag --topic ${topic.en} --step ${i}`, note: topic.zh }),
      createdAt: nextIso(),
      original: { item: { call_id: callId, name: toolName } },
    });
    sources.push({
      sourceId: `context:${hex(`saw-${i}`)}`, agentId: AGENT, sessionId: `s-work-${i % 6}`, channel: 'cortico',
      kind: 'context', role: 'function_call_output',
      content: `EXIT=0 topic=${topic.en} ${topic.zh} step=${i} detail=${'诊断日志输出行记录参数。'.repeat(120)}`,
      createdAt: nextIso(),
      original: { item: { call_id: callId } },
    });
  }

  // 4. 27 echo rows (mem_search calls + outputs loaded with exact topic keywords + reply delivery receipts)
  for (let i = 0; i < 12; i++) {
    const topic = TOPICS[i % TOPICS.length];
    const cid = `call-echo-${i}`;
    const callSid = `context:${hex(`echo-call-${i}`)}`;
    const outSid = `context:${hex(`echo-out-${i}`)}`;
    echoIds.add(`src:${callSid}`);
    echoIds.add(`src:${outSid}`);
    sources.push({
      sourceId: callSid, agentId: AGENT, sessionId: 's-echo', channel: 'cortico',
      kind: 'context', role: 'function_call',
      content: canonicalCall('mem_search', { query: `${topic.zh} ${topic.en}`, limit: 12 }),
      createdAt: nextIso(),
      original: { item: { call_id: cid, name: 'mem_search' } },
    });
    sources.push({
      sourceId: outSid, agentId: AGENT, sessionId: 's-echo', channel: 'cortico',
      kind: 'context', role: 'function_call_output',
      content: `回声包裹 ${topic.zh} ${topic.en} ${topic.zh} ${topic.en} 重复命中文本`,
      createdAt: nextIso(),
      original: { item: { call_id: cid } },
    });
  }
  for (let i = 0; i < 3; i++) {
    const sid = `context:${hex(`echo-sys-${i}`)}`;
    echoIds.add(`src:${sid}`);
    sources.push({
      sourceId: sid, agentId: AGENT, sessionId: 's-echo', channel: 'cortico',
      kind: 'context', role: 'system',
      content: `# 运行规则\n系统提示快照包含 ${TOPICS[i].zh} ${TOPICS[i].en}`,
      createdAt: nextIso(),
    });
  }

  // 5. 18 sys automation rows
  for (let i = 0; i < 18; i++) {
    const topic = pick(TOPICS);
    sources.push({
      sourceId: `event:${hex(`sys-${i}`)}`, agentId: AGENT, sessionId: 's-sys', channel: 'system',
      kind: 'event', role: 'external',
      content: `[空闲自动唤醒 · idle] 巡检任务 ${topic.en} 队列状态正常`,
      createdAt: nextIso(),
    });
  }

  // 6. 27 bulk rows (large legacy imports / documents / handoff digests)
  for (let i = 0; i < 27; i++) {
    const topic = TOPICS[i % TOPICS.length];
    const kind = i % 3 === 0 ? 'legacy-foundation-record' : (i % 3 === 1 ? 'document' : 'handoff');
    sources.push({
      sourceId: `bulk:${hex(`bulk-${i}`)}`, agentId: AGENT, sessionId: 's-bulk', channel: 'import',
      kind, role: kind === 'handoff' ? 'user' : null,
      content: `历史归档卷宗 #${i} ${topic.en} ${topic.zh}：` + `归档原文批量导入正文片段(${topic.key})。`.repeat(450),
      createdAt: nextIso(),
    });
  }

  // 7. 35 notes across horizons + bookmarks
  const horizons = ['evergreen', 'daily', 'operational', 'ephemeral'];
  const notes = [];
  for (let i = 0; i < 30; i++) {
    const topic = TOPICS[i % TOPICS.length];
    const refId = saidByTopic.get(topic.key)?.[0];
    notes.push({
      noteId: `ci-note-${String(i + 1).padStart(2, '0')}`,
      title: `${topic.zh}（${topic.en}）结论卡 #${i + 1}`,
      content: `针对 ${topic.zh} 与 ${topic.en} 的实测结论：${topic.note} 归档批次 #${i + 1}。`,
      horizon: horizons[i % horizons.length],
      refs: refId ? [`src:${refId}`] : [],
      createdAt: nextIso(),
    });
  }
  const bookmarks = [];
  for (let i = 0; i < 5; i++) {
    const topic = TOPICS[i];
    bookmarks.push({
      bookmarkId: `bm-ci-${i + 1}`,
      title: `待观察：${topic.zh}`,
      content: `待复核线索 ${topic.en}：${topic.note}`,
      status: i === 4 ? 'dismissed' : 'watching',
      createdAt: nextIso(),
    });
  }

  return { sources, notes, bookmarks, echoIds, saidByTopic };
}

test('P1-11 CI quality regression gate: 0% echo, >=80% top-3 signal, hard budgets, compactIndex shrinkage & 100% equivalence + lossless rebuild', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'w449-ci-quality-'));
  const mem = new TinaSelfMem({
    dataDir: join(root, 'self-mem'),
    defaultBotId: AGENT,
    agentId: AGENT,
    sharedSourcesDb: true,
    recall: { legacyFts: true, backfillBudgetMs: 0 },
  });
  t.after(async () => {
    try { await mem.close(); } catch {}
    rmSync(root, { recursive: true, force: true });
  });
  await mem.ensureReady(AGENT);

  const { sources, notes, bookmarks, echoIds, saidByTopic } = buildSyntheticCorpus();
  assert.equal(sources.length, 1800);
  for (let i = 0; i < sources.length; i += 500) {
    await mem.shared.appendSources(sources.slice(i, i + 500), { sync: false });
  }
  for (const n of notes) await mem.addNote(n);
  for (const b of bookmarks) await mem.addBookmark(b);
  await mem._syncDerivedIndex();

  // Backfill lanes completely before measuring baseline
  const bf = await mem.backfillRecallLanes({ budgetMs: Infinity });
  assert.equal(bf.done, true);
  assert.equal(mem.recallStatus().live, true);

  const v1 = createSelfMemToolkit(mem, { agentId: AGENT });
  const v2 = createSelfMemToolkitV2(mem, { agentId: AGENT });

  // 26 representative queries across default(all), raw, work, archive, and browse
  const queries = [
    ...TOPICS.map((tp) => ({ id: `default-zh-${tp.key}`, query: tp.zh, scope: 'all', limit: 6 })),
    ...TOPICS.slice(0, 6).map((tp) => ({ id: `default-en-${tp.key}`, query: tp.en, scope: 'all', limit: 6 })),
    { id: 'raw-glacier', query: 'glacier_rink_layer', scope: 'raw', limit: 8 },
    { id: 'raw-copper', query: 'copper_valve_leak', scope: 'raw', limit: 8 },
    { id: 'work-diag-1', query: 'run_diag glacier_rink_layer', scope: 'work', limit: 6 },
    { id: 'work-diag-2', query: 'run_diag lidar_gimbal_mount', scope: 'work', limit: 6 },
    { id: 'archive-bulk-1', query: '历史归档卷宗 glacier_rink_layer', scope: 'archive', limit: 6 },
    { id: 'archive-bulk-2', query: '历史归档卷宗 ceramic_kiln_ramp', scope: 'archive', limit: 6 },
    { id: 'browse-talk', query: '', scope: 'talk', limit: 8 },
    { id: 'browse-notes', query: '', scope: 'notes', limit: 8 },
  ];
  assert.ok(queries.length >= 25);

  async function evaluateSuite() {
    let echoHits = 0;
    let totalChecked = 0;
    let top3Total = 0;
    let top3Signal = 0;
    const snapshots = {};

    for (const q of queries) {
      const res = await mem.search({ query: q.query, scope: q.scope, limit: q.limit });
      snapshots[q.id] = res.hits.map((h) => h.ref);
      assert.ok(res.hits.length > 0, `query ${q.id} returned 0 hits`);

      if (q.scope === 'all' || q.scope === 'raw') {
        for (const h of res.hits) {
          totalChecked++;
          if (h.tier === 'echo' || echoIds.has(h.ref)) echoHits++;
        }
      }
      if (q.scope === 'all') {
        const top3 = res.hits.slice(0, 3);
        for (const h of top3) {
          top3Total++;
          if (h.type === 'note' || h.tier === 'said') top3Signal++;
        }
      }
      if (q.scope === 'work') {
        assert.ok(res.hits.every((h) => ['did', 'saw', 'sys'].includes(h.tier)), `work query ${q.id} leaked non-work tier`);
      }
      if (q.scope === 'archive') {
        assert.ok(res.hits.every((h) => h.tier === 'bulk'), `archive query ${q.id} leaked non-bulk tier`);
      }
    }

    const echoRate = totalChecked ? echoHits / totalChecked : 0;
    const top3SignalRate = top3Total ? top3Signal / top3Total : 0;
    assert.equal(echoRate, 0, `echo rate must be 0%, got ${echoHits}/${totalChecked}`);
    assert.ok(top3SignalRate >= 0.8, `top-3 note/said signal rate must be >= 80%, got ${(top3SignalRate * 100).toFixed(1)}%`);
    return { echoRate, top3SignalRate, snapshots };
  }

  const baseline = await evaluateSuite();

  // Verify strict maxChars budget on both v1 and v2 read tools + short ref mem_read
  for (const budget of [600, 1500, 6000]) {
    const rV1 = await v1.call('mem_search', { query: '寒潮浇冰薄层冻实', limit: 20, maxChars: budget });
    const rV2 = await v2.call('mem_search', { query: '寒潮浇冰薄层冻实', limit: 20, maxChars: budget });
    assert.ok(JSON.stringify(rV1).length <= budget, `v1 exceeded maxChars=${budget}`);
    assert.ok(JSON.stringify(rV2).length <= budget, `v2 exceeded maxChars=${budget}`);
  }
  const sampleSaidId = saidByTopic.get('glacier_rink')[0];
  const shortReadBefore = await v2.call('mem_read', { ref: shortRef(`src:${sampleSaidId}`), around: 1 });
  assert.ok(shortReadBefore.content.includes('glacier_rink_layer'));

  // Run compactIndex({ vacuum: true }) and verify shrinkage + 100% query equivalence
  const compact = await mem.compactIndex({ vacuum: true });
  assert.ok(
    compact.afterBytes < compact.beforeBytes * 0.65,
    `expected afterBytes < 0.65 * beforeBytes, got before=${compact.beforeBytes}, after=${compact.afterBytes}`,
  );
  assert.equal(compact.droppedLegacyFts, true);
  assert.equal(mem.indexDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sources_fts'").get(), undefined);
  assert.equal(mem.indexDb.prepare('SELECT COUNT(*) AS n FROM source_turns').get().n, 0);
  assert.equal(mem.recallStatus().live, true);

  const afterCompact = await evaluateSuite();
  assert.deepEqual(afterCompact.snapshots, baseline.snapshots, 'all 26 queries must match 100% after compactIndex');

  // Verify post-compaction writes (empty trace + human utterance + tool call)
  const watermarkBefore = mem.recallStatus().maxRowid;
  const postTraceId = `conversation:${hex('post-trace-unique')}`;
  const postSaidId = `conversation:${hex('post-said-unique')}`;
  const postSaidNbId = `conversation:${hex('post-said-nb-unique')}`;
  const postWorkId = `context:${hex('post-work-unique')}`;
  const postT0 = Date.UTC(2026, 10, 1, 0, 0, 0); // older timestamp so browse-talk baseline top-8 stays untouched
  await mem.shared.appendSources([
    { sourceId: postTraceId, agentId: AGENT, sessionId: 's-post-ci', channel: 'cortico', role: 'trace', content: '', createdAt: new Date(postT0 + 1000).toISOString() },
    { sourceId: postSaidId, agentId: AGENT, sessionId: 's-post-ci', channel: 'cortico', role: 'user', content: '瘦身后唯一增量验证词 postcompact_alpha_991', createdAt: new Date(postT0 + 2000).toISOString() },
    { sourceId: postSaidNbId, agentId: AGENT, sessionId: 's-post-ci', channel: 'cortico', role: 'assistant', content: '瘦身后邻居增量验证词 postcompact_beta_992', createdAt: new Date(postT0 + 3000).toISOString() },
    {
      sourceId: postWorkId, agentId: AGENT, sessionId: 's-post-ci', channel: 'cortico',
      kind: 'context', role: 'function_call', content: canonicalCall('workspace_run', { script: 'echo postcompact_work_993' }),
      createdAt: new Date(postT0 + 4000).toISOString(), original: { item: { call_id: 'c-post-993', name: 'workspace_run' } },
    },
  ], { sync: false });
  await mem._syncDerivedIndex();

  assert.equal(mem.indexDb.prepare('SELECT COUNT(*) AS n FROM source_turns').get().n, 0, 'empty trace & new rows stay out of source_turns');
  assert.equal(mem.indexDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sources_fts'").get(), undefined);
  const postRow = mem.indexDb.prepare('SELECT rowid FROM recall_rows WHERE sourceId = ?').get(postSaidId);
  assert.ok(postRow && postRow.rowid > watermarkBefore, 'post-compact rowid must strictly increase');

  const postRead = await v2.call('mem_read', { ref: shortRef(`src:${postSaidId}`), around: 1 });
  assert.ok(postRead.content.includes('postcompact_alpha_991'));
  assert.ok(postRead.neighbors?.some((n) => n.ref === shortRef(`src:${postSaidNbId}`)));

  const postWorkSearch = await mem.search({ query: 'postcompact_work_993', scope: 'work', limit: 5 });
  assert.equal(postWorkSearch.hits.length, 1);

  // Rebuild recall lanes from shared with source_turns empty -> 100% lossless
  const rebuilt = await mem.rebuildRecallLanes();
  assert.equal(rebuilt.done, true);
  assert.equal(mem.recallStatus().live, true);

  const afterRebuild = await evaluateSuite();
  assert.deepEqual(afterRebuild.snapshots, baseline.snapshots, 'all 26 queries must match 100% after lossless rebuild from shared');
  assert.equal((await mem.search({ query: 'postcompact_alpha_991', scope: 'talk', limit: 5 })).hits.length, 1);
});