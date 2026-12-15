import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { TinaSelfMem } from '../src/core.mjs';
import { createCorticoSelfMemFacet } from '../src/cortico-adapter.mjs';
import { createSelfMemToolkit, createSelfMemToolkitV2 } from '../src/tools.mjs';

const AGENT = 'tina-v2-test';
const hex = (n) => createHash('sha256').update(`v2-fixture-${n}`).digest('hex');
const iso = (sec) => new Date(Date.UTC(2026, 11, 10, 0, 0, sec)).toISOString();
const size = (v) => JSON.stringify(v).length;

async function makeFixture(t, opts = {}) {
  const root = mkdtempSync(join(tmpdir(), 'w448-v2-'));
  const mem = new TinaSelfMem({
    dataDir: join(root, 'self-mem'),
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
  const v1 = createSelfMemToolkit(mem, { agentId: AGENT });
  const v2 = createSelfMemToolkitV2(mem, { agentId: AGENT });
  return { root, mem, v1, v2 };
}

test('P1-2 schema: v2 exposes 5 tools / 38 params / <= 4000 chars (>50% smaller than v1)', async (t) => {
  const { v1, v2 } = await makeFixture(t);

  assert.equal(v2.declarations.length, 5);
  assert.deepEqual(
    v2.declarations.map((d) => d.name),
    ['mem_search', 'mem_read', 'mem_note', 'mem_ledger', 'self_memory_patch'],
  );

  const paramCount = v2.declarations.reduce(
    (sum, d) => sum + Object.keys(d.parameters?.properties || {}).length,
    0,
  );
  assert.equal(paramCount, 38);

  const v2SchemaChars = JSON.stringify(
    v2.declarations.map(({ name, description, parameters }) => ({ name, description, parameters })),
  ).length;
  const v1SchemaChars = JSON.stringify(
    v1.declarations.map(({ name, description, parameters }) => ({ name, description, parameters })),
  ).length;

  assert.equal(v2.schemaChars, v2SchemaChars);
  assert.ok(v2SchemaChars <= 4000, `v2 schemaChars=${v2SchemaChars} exceeds 4000`);
  assert.ok(v2SchemaChars < v1SchemaChars * 0.5, `expected >50% reduction: v1=${v1SchemaChars}, v2=${v2SchemaChars}`);
});

test('P1-2 mem_search: unreferenced recall with cursor, empty-query timeline browsing & scopes, and query search with time window & budget', async (t) => {
  const { mem, v2 } = await makeFixture(t);

  const sources = [];
  for (let i = 1; i <= 15; i++) {
    sources.push({
      sourceId: `conversation:${hex(i)}`,
      agentId: AGENT,
      sessionId: 's-v2',
      channel: i % 2 === 0 ? 'cortico' : 'coodock',
      role: 'user',
      content: `雪原采样日志 #${i}：${'记录冰层厚度与温度读数。'.repeat(12)}`,
      createdAt: iso(i * 60),
    });
  }
  sources.push({
    sourceId: `context:${hex(101)}`,
    agentId: AGENT,
    sessionId: 's-v2',
    channel: 'cortico',
    kind: 'context',
    role: 'function_call',
    content: JSON.stringify({ name: 'workspace_run', arguments: JSON.stringify({ script: 'echo v2-work' }) }),
    createdAt: iso(16 * 60),
    original: { item: { call_id: 'c-work-1', name: 'workspace_run' } },
  });
  await mem.shared.appendSources(sources, { sync: false });
  await mem.addNote({
    noteId: 'v2-note-1',
    title: '雪原采样汇总',
    content: '已汇总第 1 条雪原采样日志。',
    refs: [`src:conversation:${hex(1)}`],
    createdAt: iso(17 * 60),
  });
  await mem._syncDerivedIndex();

  // 1. unreferenced: true with cursor pagination
  const unrefSeen = [];
  let cursor;
  let guard = 0;
  do {
    const page = await v2.call('mem_search', {
      unreferenced: true,
      limit: 5,
      maxChars: 1400,
      ...(cursor ? { cursor } : {}),
    });
    assert.ok(size(page) <= 1400);
    for (const h of page.hits) unrefSeen.push(h.ref);
    cursor = page.nextCursor;
  } while (cursor && ++guard < 20);
  assert.equal(unrefSeen.length, 14, 'all 15 utterances except the 1 referenced by v2-note-1');
  assert.equal(new Set(unrefSeen).size, 14, 'no duplicate hits across cursor pages');

  // 2. Empty query -> timeline browsing with scope=talk + since/until + cursor pagination
  const talkSeen = [];
  let tCursor;
  guard = 0;
  do {
    const page = await v2.call('mem_search', {
      scope: 'talk',
      since: iso(3 * 60),
      until: iso(12 * 60),
      limit: 4,
      maxChars: 1600,
      ...(tCursor ? { cursor: tCursor } : {}),
    });
    assert.ok(size(page) <= 1600);
    for (const item of page.items) talkSeen.push(item.ref);
    tCursor = page.nextCursor;
  } while (tCursor && ++guard < 20);
  assert.equal(talkSeen.length, 10, 'items #3..#12 inclusive');
  assert.equal(new Set(talkSeen).size, 10, 'no repeats');

  // 3. Empty query with scope=work and scope=notes
  const workPage = await v2.call('mem_search', { scope: 'work', limit: 10 });
  assert.ok(workPage.items.some((it) => it.ref.startsWith('src:context:')));
  const notesPage = await v2.call('mem_search', { scope: 'notes', limit: 10 });
  assert.ok(notesPage.items.some((it) => it.ref === 'note:v2-note-1'));
  assert.ok(notesPage.items.every((it) => it.ref.startsWith('note:')));

  // 4. Non-empty query with since/until filter and hard maxChars budget
  const qRes = await v2.call('mem_search', {
    query: '雪原采样',
    since: iso(10 * 60),
    until: iso(18 * 60),
    limit: 20,
    maxChars: 900,
  });
  assert.ok(size(qRes) <= 900);
  assert.ok(qRes.hits.length > 0);
  for (const h of qRes.hits) {
    assert.ok(Date.parse(h.createdAt) >= Date.parse(iso(10 * 60)));
  }
});

test('P1-2 mem_read: around, offset paging, lines slicing ("2-4", "-3", "5-", invalid), and detail levels', async (t) => {
  const { mem, v2 } = await makeFixture(t);

  const src1 = `conversation:${hex(201)}`;
  const src2 = `conversation:${hex(202)}`;
  const src3 = `conversation:${hex(203)}`;
  await mem.shared.appendSources([
    { sourceId: src1, agentId: AGENT, sessionId: 's-read', channel: 'cortico', role: 'user', content: '前一条上下文', createdAt: iso(10) },
    {
      sourceId: src2,
      agentId: AGENT,
      sessionId: 's-read',
      channel: 'cortico',
      role: 'assistant',
      content: '正文主体内容。' + '长文本段落。'.repeat(1100),
      reasoning: '这是当时保存的内部推理过程',
      original: { customMeta: 'audit-marker-42' },
      createdAt: iso(20),
    },
    { sourceId: src3, agentId: AGENT, sessionId: 's-read', channel: 'cortico', role: 'user', content: '后一条上下文', createdAt: iso(30) },
  ], { sync: false });
  await mem.addNote({
    noteId: 'lines-note',
    title: '多行备忘',
    content: ['L1', 'L2', 'L3', 'L4', 'L5', 'L6', 'L7'].join('\n'),
  });
  await mem._syncDerivedIndex();

  // 1. detail=text (default) omits reasoning & original; around=1 includes neighbors; offset pages body
  const p1 = await v2.call('mem_read', { ref: `src:${src2}`, around: 1 });
  assert.equal(p1.reasoning, undefined);
  assert.equal(p1.original, undefined);
  assert.ok(Array.isArray(p1.neighbors) && p1.neighbors.length === 2);
  assert.ok(typeof p1.nextOffset === 'number' && p1.nextOffset > 0);

  const p2 = await v2.call('mem_read', { ref: `src:${src2}`, offset: p1.nextOffset });
  assert.equal(p2.offset, p1.nextOffset);
  assert.ok(p2.content.length > 0);

  // 2. detail=reasoning includes reasoning, still omits original
  const rReasoning = await v2.call('mem_read', { ref: `src:${src2}`, around: 0, detail: 'reasoning' });
  assert.equal(rReasoning.reasoning, '这是当时保存的内部推理过程');
  assert.equal(rReasoning.original, undefined);

  // 3. detail=audit includes both reasoning and original
  const rAudit = await v2.call('mem_read', { ref: `src:${src2}`, around: 0, detail: 'audit' });
  assert.equal(rAudit.reasoning, '这是当时保存的内部推理过程');
  assert.equal(rAudit.original?.customMeta, 'audit-marker-42');

  // 4. lines slicing: "2-4", "-3", "5-", and invalid format error
  const sRange = await v2.call('mem_read', { ref: 'note:lines-note', lines: '2-4' });
  assert.equal(sRange.content, 'L2\nL3\nL4');
  assert.equal(sRange.startLine, 2);
  assert.equal(sRange.endLine, 4);

  const sTail = await v2.call('mem_read', { ref: 'note:lines-note', lines: '-3' });
  assert.equal(sTail.content, 'L5\nL6\nL7');

  const sFrom = await v2.call('mem_read', { ref: 'note:lines-note', lines: '5-' });
  assert.equal(sFrom.content, 'L5\nL6\nL7');

  await assert.rejects(
    v2.call('mem_read', { ref: 'note:lines-note', lines: 'bad-spec' }),
    { code: 'INVALID_LINES' },
  );
  await assert.rejects(
    v2.call('mem_read', { ref: 'note:lines-note', lines: '5-2' }),
    { code: 'INVALID_LINES' },
  );
});

test('P1-2 mem_note: note create/append/section/keep & todo lifecycle (open->done->dropped) with mem_search status filter', async (t) => {
  const { mem, v2 } = await makeFixture(t);

  // 1. Normal note with keep='long' -> evergreen
  const n1 = await v2.call('mem_note', {
    id: 'v2-card',
    title: '架构备忘',
    content: '## 背景\n初始背景\n\n## 细节\n初始细节',
    keep: 'long',
  });
  assert.equal(n1.ok, true);
  assert.equal(n1.ref, 'note:v2-card');
  assert.equal(n1.horizon, 'evergreen');

  // 2. Append string
  await v2.call('mem_note', { id: 'v2-card', append: '追加段落内容' });
  let doc = await mem.readRef('note:v2-card');
  assert.ok(doc.content.includes('初始背景') && doc.content.includes('追加段落内容'));

  // 3. Section edit & delete
  await v2.call('mem_note', { id: 'v2-card', section: '背景', content: '更新后的背景' });
  doc = await mem.readRef('note:v2-card');
  assert.ok(doc.content.includes('更新后的背景') && !doc.content.includes('初始背景'));

  await v2.call('mem_note', { id: 'v2-card', section: '细节', content: '' });
  doc = await mem.readRef('note:v2-card');
  assert.ok(!doc.content.includes('## 细节'));

  // 4. Conflicting append + section
  await assert.rejects(
    v2.call('mem_note', { id: 'v2-card', append: 'x', section: '背景', content: 'y' }),
    { code: 'CONFLICTING_NOTE_MODE' },
  );

  // 5. Todo lifecycle: open -> append -> done -> dropped, verified via mem_search(scope:'notes', status:...)
  const tOpen = await v2.call('mem_note', {
    id: 'bm-v2-todo',
    kind: 'todo',
    title: '待观察线索',
    content: '初步线索内容',
  });
  assert.equal(tOpen.ok, true);
  assert.equal(tOpen.kind, 'todo');
  assert.equal(tOpen.status, 'open');

  await v2.call('mem_note', {
    id: 'bm-v2-todo',
    kind: 'todo',
    append: '补充进展：已复核',
  });
  const todoRead = await mem.readRef('note:bm-v2-todo');
  assert.ok(todoRead.content.includes('初步线索内容') && todoRead.content.includes('补充进展：已复核'));

  let openList = await v2.call('mem_search', { scope: 'notes', status: 'open' });
  assert.ok(openList.items.some((it) => it.ref === 'note:bm-v2-todo' && it.status === 'open'));

  const tDone = await v2.call('mem_note', { id: 'bm-v2-todo', kind: 'todo', status: 'done' });
  assert.equal(tDone.status, 'done');
  const doneList = await v2.call('mem_search', { scope: 'notes', status: 'done' });
  assert.ok(doneList.items.some((it) => it.ref === 'note:bm-v2-todo' && it.status === 'done'));

  const tDropped = await v2.call('mem_note', { id: 'bm-v2-todo', status: 'dropped' });
  assert.equal(tDropped.status, 'dropped');
  const droppedList = await v2.call('mem_search', { scope: 'notes', status: 'dropped' });
  assert.ok(droppedList.items.some((it) => it.ref === 'note:bm-v2-todo' && it.status === 'dropped'));

  const anyList = await v2.call('mem_search', { scope: 'notes', status: 'any' });
  assert.ok(anyList.items.some((it) => it.ref === 'note:bm-v2-todo'));
});

test('P1-2 mem_ledger: read/set/append/replace work with new text/old parameter names', async (t) => {
  const { v2 } = await makeFixture(t);

  const rSet = await v2.call('mem_ledger', { action: 'set', section: '进度', text: '- 第一步完成' });
  assert.equal(rSet.ok, true);

  let view = await v2.call('mem_ledger', { action: 'read' });
  assert.ok(view.content.includes('## 进度') && view.content.includes('第一步完成'));

  await v2.call('mem_ledger', { action: 'append', text: '- 追加说明' });
  view = await v2.call('mem_ledger', { action: 'read' });
  assert.ok(view.content.includes('追加说明'));

  await v2.call('mem_ledger', { action: 'replace', old: '第一步完成', text: '第一步已验收' });
  view = await v2.call('mem_ledger', { action: 'read' });
  assert.ok(view.content.includes('第一步已验收') && !view.content.includes('第一步完成'));
});

test('P1-2 legacy aliases: mem_timeline / mem_recall_unpromoted / mem_bookmark succeed with migrationHint', async (t) => {
  const { mem, v2 } = await makeFixture(t);

  await mem.shared.appendSources([
    { sourceId: `conversation:${hex(301)}`, agentId: AGENT, sessionId: 's-alias', channel: 'cortico', role: 'user', content: '别名兼容测试原话', createdAt: iso(100) },
  ], { sync: false });
  await mem._syncDerivedIndex();

  const tl = await v2.call('mem_timeline', { notebook: 'daily', limit: 5 });
  assert.ok(Array.isArray(tl.items) && tl.items.length >= 1);
  assert.ok(typeof tl.migrationHint === 'string' && tl.migrationHint.includes('mem_search'));

  const unp = await v2.call('mem_recall_unpromoted', { limit: 5 });
  assert.ok(Array.isArray(unp.hits) && unp.hits.length >= 1);
  assert.ok(typeof unp.migrationHint === 'string' && unp.migrationHint.includes('unreferenced'));

  const bm = await v2.call('mem_bookmark', { title: '旧别名便签', content: '兼容写入测试' });
  assert.equal(bm.ok, true);
  assert.ok(typeof bm.migrationHint === 'string' && bm.migrationHint.includes('mem_note'));
});

test('P1-2 createCorticoSelfMemFacet: toolSurface="v2" exposes 5 tools and returns JSON strings', async (t) => {
  const { mem } = await makeFixture(t);

  const facetV1 = createCorticoSelfMemFacet({ mem, agentId: AGENT });
  assert.equal(facetV1.toolSurface, 'v1');
  assert.equal(facetV1.tools.length, 8);

  const facetV2 = createCorticoSelfMemFacet({ mem, agentId: AGENT, toolSurface: 'v2' });
  assert.equal(facetV2.toolSurface, 'v2');
  assert.equal(facetV2.tools.length, 5);
  assert.deepEqual(
    facetV2.tools.map((tool) => tool.name),
    ['mem_search', 'mem_read', 'mem_note', 'mem_ledger', 'self_memory_patch'],
  );

  const ledgerTool = facetV2.tools.find((tool) => tool.name === 'mem_ledger');
  const rawStr = await ledgerTool.handler({ action: 'set', section: '验证', text: 'facet-v2-ok' });
  assert.equal(typeof rawStr, 'string');
  const parsed = JSON.parse(rawStr);
  assert.equal(parsed.ok, true);
});

test('P1-2 review regressions: todo append preserves done status, default notes search keeps done & hides dropped, query+status over-fetches', async (t) => {
  const { mem, v2 } = await makeFixture(t);

  // 1. Create a todo, mark done, then append without passing status/kind -> status must stay done (not revert to open)
  await v2.call('mem_note', { id: 'bm-keep-done', kind: 'todo', title: '保留完成态测试', content: '初始内容' });
  const doneRes = await v2.call('mem_note', { id: 'bm-keep-done', status: 'done' });
  assert.equal(doneRes.status, 'done');
  const afterAppend = await v2.call('mem_note', { id: 'bm-keep-done', append: '事后补充记录' });
  assert.equal(afterAppend.kind, 'todo');
  assert.equal(afterAppend.status, 'done', 'appending to a done todo without status must preserve done');
  const readBack = await mem.readRef('note:bm-keep-done');
  assert.ok(readBack.content.includes('初始内容') && readBack.content.includes('事后补充记录'));

  // 2. Create a dropped todo and check default scope="notes" timeline keeps done & hides dropped
  await v2.call('mem_note', { id: 'bm-hidden-drop', kind: 'todo', title: '已放弃线索', content: '丢弃内容', status: 'dropped' });
  const defaultNotes = await v2.call('mem_search', { scope: 'notes', limit: 20 });
  assert.ok(defaultNotes.items.some((it) => it.ref === 'note:bm-keep-done' && it.status === 'done'));
  assert.ok(!defaultNotes.items.some((it) => it.ref === 'note:bm-hidden-drop'), 'default search must hide dropped todos');

  // 3. Query + status filter over-fetches past open hits to still find done hit
  for (let i = 1; i <= 5; i++) {
    await v2.call('mem_note', { id: `bm-overfetch-open-${i}`, kind: 'todo', title: `风控巡检-${i}`, content: '风控巡检专项核查项', status: 'open' });
  }
  await v2.call('mem_note', { id: 'bm-overfetch-done', kind: 'todo', title: '风控巡检-已结', content: '风控巡检专项核查项', status: 'done' });
  const foundDone = await v2.call('mem_search', { query: '风控巡检', scope: 'notes', status: 'done', limit: 2 });
  assert.ok(foundDone.hits.some((h) => h.ref === 'note:bm-overfetch-done' && h.status === 'done'), 'over-fetch must find done hit even when limit < open count');

  // 4. Reject section edit on todo instead of silently ignoring
  await assert.rejects(
    v2.call('mem_note', { id: 'bm-keep-done', kind: 'todo', section: '进度', content: 'x' }),
    { code: 'UNSUPPORTED_TODO_SECTION' },
  );
});