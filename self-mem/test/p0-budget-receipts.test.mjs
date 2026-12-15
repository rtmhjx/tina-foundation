import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { TinaSelfMem } from '../src/core.mjs';
import { createSelfMemHttpServer, RemoteTinaSelfMemClient } from '../src/http-server.mjs';
import { compactTime, dropEmpty, fitToBudget, pageText, shortRef } from '../src/budget.mjs';
import {
  MEM_LIST_DEFAULT_MAX_CHARS, MEM_READ_PAGE_CHARS, MEM_SEARCH_DEFAULT_MAX_CHARS,
  createSelfMemToolkit, enforceSearchCharBudget,
} from '../src/tools.mjs';

const AGENT = 'tina-main';
// Source ids are content hashes in production; fixtures use real digests so abbreviations behave the same way.
const hex = (n) => createHash('sha256').update(`fixture-${n}`).digest('hex');
const size = (value) => JSON.stringify(value).length;

async function makeFixture(t, opts = {}) {
  const root = mkdtempSync(join(tmpdir(), 'w433-budget-'));
  const mem = new TinaSelfMem({ dataDir: join(root, 'self-mem'), defaultBotId: AGENT, agentId: AGENT, sharedSourcesDb: true, ...opts });
  t.after(async () => {
    try { await mem.close(); } catch {}
    rmSync(root, { recursive: true, force: true });
  });
  await mem.ensureReady(AGENT);
  return { mem, toolkit: createSelfMemToolkit(mem, { agentId: AGENT }) };
}

const iso = (i) => new Date(Date.UTC(2026, 11, 1, 0, 0, i)).toISOString();
const utterance = (i, text, over = {}) => ({
  sourceId: `conversation:${hex(i)}`, agentId: AGENT, sessionId: 's-main', channel: 'cortico', role: 'user', content: text, createdAt: iso(i), ...over,
});

test('budget: fitToBudget never exceeds the cap, serialises each item once, and reports what it held back', () => {
  let rng = 7;
  const rand = (n) => { rng = (rng * 1103515245 + 12345) % 2147483648; return rng % n; };
  for (let round = 0; round < 200; round++) {
    const items = Array.from({ length: rand(60) }, (_, i) => ({ ref: `src:x:${i}`, snippet: '字'.repeat(rand(400)) }));
    const budget = 200 + rand(8000);
    const { kept, omitted, value } = fitToBudget(items, budget, (k, o) => ({ returned: k.length, ...(o ? { truncated: true, omitted: o } : {}), hits: k }));
    assert.ok(size(value) <= budget, `round ${round}: ${size(value)} > ${budget}`);
    assert.equal(kept.length + omitted, items.length);
    assert.deepEqual(kept, items.slice(0, kept.length), 'rank order is preserved; only the tail is dropped');
    if (omitted === 0) assert.equal(value.truncated, undefined);
  }
  let stringified = 0;
  const counting = Array.from({ length: 50 }, (_, i) => ({ i, toJSON() { stringified++; return { i }; } }));
  fitToBudget(counting, 100000, (k) => ({ hits: k.map((x) => x.i) }));
  assert.equal(stringified, 50, 'linear: one serialisation per item');

  assert.throws(() => enforceSearchCharBudget({ hits: [] }, 50), { code: 'INVALID_MAX_CHARS' });
  assert.equal(shortRef(`src:context:${hex(255)}`), `src:context:${hex(255).slice(0, 12)}`);
  assert.equal(shortRef(`src:legacy-foundation:event:${'ab'.repeat(32)}`), 'src:legacy-foundation:event:abababababab');
  assert.equal(shortRef('note:memo-123'), 'note:memo-123');
  assert.equal(shortRef('src:asr:coodock:reply-1'), 'src:asr:coodock:reply-1');
  assert.equal(compactTime('2026-12-11T07:04:11.123Z'), '2026-12-11T07:04Z');
  assert.equal(compactTime('2026-12-11T15:04:11+08:00'), '2026-12-11T15:04:11+08:00', 'offset timestamps are left exact');
  assert.deepEqual(dropEmpty({ a: null, b: '', c: [], d: 0, e: false, f: 'x' }, ['e']), { d: 0, f: 'x' });
  assert.deepEqual(pageText('abcdefghij', 4, 3), { text: 'efg', chars: 10, offset: 4, nextOffset: 7 });
});

test('mem_timeline: a 100-item request stays inside the hard budget and pages on without gaps or repeats', async (t) => {
  const { mem, toolkit } = await makeFixture(t);
  const total = 90;
  await mem.shared.appendSources(
    Array.from({ length: total }, (_, i) => utterance(i + 1, `第 ${i + 1} 条：${'今天聊到很多细节。'.repeat(30)}`)),
    { sync: false },
  );
  await mem._syncDerivedIndex();

  const rawPage = await mem.timeline({ notebook: 'daily', limit: 100 });
  assert.ok(size(rawPage) > 30000, `the unbudgeted core reply is ${size(rawPage)} chars`);

  const seen = [];
  let cursor;
  let pages = 0;
  do {
    const page = await toolkit.call('mem_timeline', { notebook: 'daily', limit: 100, ...(cursor ? { cursor } : {}) });
    assert.ok(size(page) <= MEM_LIST_DEFAULT_MAX_CHARS, `page ${pages} is ${size(page)} chars`);
    assert.ok(page.items.length > 0);
    for (const item of page.items) {
      assert.ok(item.ref.length <= 40, 'abbreviated ref');
      assert.equal(Object.values(item).some((v) => v === null || (Array.isArray(v) && !v.length)), false, 'no empty fields');
      assert.equal('citation' in item || 'createdAtMs' in item || 'layer' in item, false);
      seen.push(item.ref);
    }
    assert.equal(typeof page.nextCursor === 'string' || page.nextCursor === undefined, true, 'one opaque cursor string');
    assert.equal(Boolean(page.hasMore), Boolean(page.nextCursor));
    cursor = page.nextCursor;
    pages++;
  } while (cursor && pages < 50);

  assert.equal(seen.length, total, 'every item is delivered exactly once across pages');
  assert.equal(new Set(seen).size, total);
  assert.deepEqual(seen, Array.from({ length: total }, (_, i) => shortRef(`src:conversation:${hex(total - i)}`)), 'newest first, in order');
  assert.ok(pages > 1);

  const wide = await toolkit.call('mem_timeline', { notebook: 'daily', limit: 100, maxChars: 16000 });
  assert.ok(size(wide) <= 16000 && wide.items.length > seen.length / pages);
  await assert.rejects(toolkit.call('mem_timeline', { cursor: 'not-a-cursor' }), { code: 'INVALID_CURSOR' });
});

test('mem_search / mem_recall_unpromoted: replies honour maxChars and carry only fields the model can act on', async (t) => {
  const { mem, toolkit } = await makeFixture(t);
  await mem.shared.appendSources(
    Array.from({ length: 40 }, (_, i) => utterance(i + 1, `basalt 采样记录 ${i + 1}：${'岩芯编号与层位描述。'.repeat(40)}`, { sessionId: `s-${i % 20}` })),
    { sync: false },
  );
  await mem.addNote({ noteId: 'basalt-summary', title: 'basalt 采样总结', content: 'basalt 岩芯共 40 段。', refs: [`src:conversation:${hex(1)}`] });
  await mem._syncDerivedIndex();

  for (const maxChars of [400, 1500, MEM_SEARCH_DEFAULT_MAX_CHARS, 20000]) {
    const out = await toolkit.call('mem_search', { query: 'basalt 采样', limit: 40, maxChars });
    assert.ok(size(out) <= maxChars, `maxChars=${maxChars}: got ${size(out)}`);
    assert.equal(out.returned, out.hits.length);
    if (out.truncated) assert.equal(out.omitted + out.returned, 40);
  }

  const out = await toolkit.call('mem_search', { query: 'basalt 采样', limit: 12 });
  const note = out.hits.find((h) => h.ref === 'note:basalt-summary');
  assert.deepEqual(Object.keys(note).sort(), ['createdAt', 'refCount', 'ref', 'snippet', 'title'].sort());
  const source = out.hits.find((h) => h.ref.startsWith('src:'));
  assert.deepEqual(Object.keys(source).sort(), ['by', 'channel', 'createdAt', 'ref', 'snippet']);
  assert.equal(source.ref.length, 'src:conversation:'.length + 12);
  assert.match(source.createdAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z$/);
  assert.equal(['totalReturned', 'totalHits', 'returnedHits', 'retrieval', 'recall'].some((k) => k in out), false);

  const full = await toolkit.call('mem_search', { query: 'basalt 采样', limit: 3, compact: false });
  assert.match(full.hits.find((h) => h.type === 'source').ref, /^src:conversation:[0-9a-f]{64}$/, 'compact:false keeps full ids and fields');
  assert.ok('recall' in full);

  // recall_unpromoted: budgeted, cursor continues after the last hit actually returned
  const seen = [];
  let cursor;
  let guard = 0;
  do {
    const page = await toolkit.call('mem_recall_unpromoted', { limit: 40, scanLimit: 200, maxChars: 1200, ...(cursor ? { cursor } : {}) });
    assert.ok(size(page) <= 1200, `recall page is ${size(page)} chars`);
    for (const h of page.hits) {
      assert.deepEqual(Object.keys(h).sort(), ['by', 'channel', 'createdAt', 'ref', 'snippet']);
      seen.push(h.ref);
    }
    cursor = page.nextCursor;
  } while (cursor && ++guard < 60);
  assert.equal(new Set(seen).size, seen.length, 'no hit is returned twice');
  assert.equal(seen.length, 39, 'every utterance except the one a note already references');
});

test('short refs: abbreviated ids resolve everywhere a ref is accepted and are stored in full', async (t) => {
  const { mem, toolkit } = await makeFixture(t);
  const idA = `conversation:${'a1'.repeat(6)}${'0'.repeat(52)}`;
  const idB = `conversation:${'a1'.repeat(6)}${'f'.repeat(52)}`; // shares the first 12 hex with idA
  const idC = `conversation:${'c3'.repeat(32)}`;
  await mem.shared.appendSources([
    utterance(1, '第一条', { sourceId: idA }),
    utterance(2, '第二条', { sourceId: idB }),
    utterance(3, '约好周六去看海', { sourceId: idC }),
  ], { sync: false });
  await mem._syncDerivedIndex();

  const short = shortRef(`src:${idC}`);
  assert.equal(short, 'src:conversation:c3c3c3c3c3c3');
  const read = await toolkit.call('mem_read', { ref: short, includeNeighbors: 0 });
  assert.equal(read.content, '约好周六去看海');
  assert.equal(read.ref, short);
  assert.equal((await mem.readRef(short, { includeNeighbors: 0 })).ref, `src:${idC}`, 'the core always answers with the full id');
  assert.equal((await toolkit.call('mem_read', { ref: `[${short}]`, includeNeighbors: 0 })).content, '约好周六去看海');

  await assert.rejects(toolkit.call('mem_read', { ref: shortRef(`src:${idA}`) }), (err) => {
    assert.equal(err.code, 'AMBIGUOUS_REF');
    assert.deepEqual(err.candidates.sort(), [`src:${idA}`, `src:${idB}`], 'the error names the full candidates so the caller can pick');
    assert.match(err.message, new RegExp(`src:${idB}`));
    return true;
  });
  assert.equal((await toolkit.call('mem_read', { ref: `src:${idA.slice(0, 'conversation:'.length + 14)}`, includeNeighbors: 0 })).content, '第一条', 'two more characters disambiguate');
  await assert.rejects(toolkit.call('mem_read', { ref: 'src:conversation:deadbeefdead' }), { code: 'NOT_FOUND' });

  // Notes and the canvas accept the short form; the archive stores the exact id.
  const noteReceipt = await toolkit.call('mem_note', { noteId: 'sea-trip', title: '看海', content: '周六看海的约定', refs: [short] });
  assert.deepEqual(noteReceipt, { ok: true, ref: 'note:sea-trip', rev: noteReceipt.rev });
  assert.deepEqual((await mem.readRef('note:sea-trip')).refs, [`src:${idC}`]);
  await assert.rejects(mem.addNote({ title: 'x', content: 'y', refs: ['src:conversation:deadbeefdead'], allowUnverifiedRefs: false }), { code: 'UNVERIFIED_SOURCE_REF' });

  const patch = await toolkit.call('self_memory_patch', { action: 'promote', heading: '约定', newText: '周六一起去看海', sourceRef: short, reason: '日常约定' });
  assert.deepEqual(Object.keys(patch).sort(), ['action', 'ok', 'rev', 'used']);
  assert.match(patch.used, /^\d+\/16000$/);
  assert.match(await mem.readSelfRaw(), new RegExp(`周六一起去看海 \\[${short}\\]`));

  // …and a short ref on the canvas counts as "already promoted".
  const unpromoted = await mem.recallUnpromoted({ limit: 10 });
  assert.equal(unpromoted.hits.some((h) => h.ref === `src:${idC}`), false);
  assert.equal(unpromoted.hits.length, 2);
});

test('mem_read: long originals page by content offset as valid objects; neighbours skip empty trace rows', async (t) => {
  const { mem, toolkit } = await makeFixture(t);
  const longText = Array.from({ length: 2500 }, (_, i) => `行${i}：内容`).join('\n');
  const rows = [];
  for (let i = 1; i <= 6; i++) {
    rows.push(utterance(i * 10, `上文 ${i} ${'细节'.repeat(200)}`));
    for (let k = 1; k <= 5; k++) rows.push(utterance(i * 10 + k, '', { role: 'trace' }));
  }
  rows.push(utterance(100, longText, { sourceId: `conversation:${'ee'.repeat(32)}`, reasoning: '当时的推理过程'.repeat(50) }));
  for (let i = 1; i <= 6; i++) {
    for (let k = 1; k <= 5; k++) rows.push(utterance(100 + i * 10 + k, '', { role: 'trace' }));
    rows.push(utterance(100 + i * 10 + 9, `下文 ${i} ${'细节'.repeat(200)}`));
  }
  await mem.shared.appendSources(rows, { sync: false });
  await mem._syncDerivedIndex();
  const ref = `src:conversation:${'ee'.repeat(32)}`;

  const first = await toolkit.call('mem_read', { ref });
  assert.equal(typeof first, 'object', 'a truncated reply is still a well-formed object, not a sliced JSON string');
  assert.ok(size(first) <= MEM_READ_PAGE_CHARS + 200, `first page is ${size(first)} chars`);
  assert.equal(first.chars, longText.length);
  assert.equal(first.neighbors.length, 6, 'three real turns on each side');
  assert.ok(first.neighbors.every((n) => /^(上文|下文) \d/.test(n.content)), 'no empty trace rows among the neighbours');
  assert.deepEqual(first.neighbors.map((n) => n.content.slice(0, 4)), ['上文 4', '上文 5', '上文 6', '下文 1', '下文 2', '下文 3']);
  assert.equal('reasoning' in first, false, 'reasoning is opt-in');
  assert.equal(['meta', 'original', 'sourceId', 'citation', 'deviceId', 'sourceSystem'].some((k) => k in first), false);

  let text = first.content;
  let next = first.nextOffset;
  let pages = 1;
  while (next !== undefined) {
    const page = await toolkit.call('mem_read', { ref, offset: next });
    assert.ok(size(page) <= MEM_READ_PAGE_CHARS);
    assert.equal('neighbors' in page, false, 'context is sent once, on the first page');
    text += page.content;
    next = page.nextOffset;
    pages++;
  }
  assert.equal(text, longText, 'pages concatenate to the exact original');
  assert.ok(pages >= 3);

  const withReasoning = await toolkit.call('mem_read', { ref, includeReasoning: true, includeNeighbors: 0 });
  assert.match(withReasoning.reasoning, /当时的推理过程/);

  // A wide neighbour window is trimmed farthest-first instead of blowing the budget.
  const wide = await toolkit.call('mem_read', { ref: `src:conversation:${hex(60)}`, includeNeighbors: 40, fullNeighbors: true });
  assert.ok(size(wide) <= MEM_READ_PAGE_CHARS + 200, `wide read is ${size(wide)} chars`);
  assert.ok(wide.neighborsOmitted > 0);

  const self = await toolkit.call('mem_read', { ref: 'TINA_SELF.md' });
  assert.deepEqual(Object.keys(self).sort(), ['chars', 'content', 'ref', 'rev', 'used']);
});

test('write receipts: say what changed and how full the document is — never echo the payload', async (t) => {
  const { mem, toolkit } = await makeFixture(t, { ledgerMaxChars: 2000 });
  const body = '# 小账本\n\n## 进行中\n- w433 审计：读源码\n\n## 已完成\n- w431 交付\n';

  const replaced = await toolkit.call('mem_ledger', { action: 'replace', newText: body, summary: '初始化' });
  assert.deepEqual(Object.keys(replaced).sort(), ['changed', 'commit', 'ok', 'ref', 'revision', 'used']);
  assert.equal(replaced.used, `${Array.from(body).length}/2000`);
  assert.ok(size(replaced) < 160, `ledger receipt is ${size(replaced)} chars`);

  // set: only the changed section travels
  const set = await toolkit.call('mem_ledger', { action: 'set', section: '进行中', newText: '- w433 审计：原型已跑通\n- w434 待启动' });
  assert.equal(set.changed, true);
  assert.equal((await mem.readLedger({ agentId: AGENT })).content,
    '# 小账本\n\n## 进行中\n- w433 审计：原型已跑通\n- w434 待启动\n\n## 已完成\n- w431 交付\n');

  await toolkit.call('mem_ledger', { action: 'set', section: '避坑', newText: '- 生产库只读' });
  assert.match((await mem.readLedger({ agentId: AGENT })).content, /## 已完成\n- w431 交付\n\n## 避坑\n- 生产库只读\n$/, 'a missing section is created at the end');

  await toolkit.call('mem_ledger', { action: 'set', section: '已完成', newText: '' });
  assert.equal((await mem.readLedger({ agentId: AGENT })).content, '# 小账本\n\n## 进行中\n- w433 审计：原型已跑通\n- w434 待启动\n\n## 避坑\n- 生产库只读\n');

  const unchanged = await toolkit.call('mem_ledger', { action: 'set', section: '避坑', newText: '- 生产库只读' });
  assert.deepEqual(unchanged, { ok: true, ref: `bot:${AGENT}`, changed: false, revision: unchanged.revision, used: unchanged.used });
  await assert.rejects(toolkit.call('mem_ledger', { action: 'set', newText: 'x' }), { code: 'SECTION_REQUIRED' });
  await toolkit.call('mem_ledger', { action: 'append', newText: '## 避坑\n- 重名标题' });
  await assert.rejects(toolkit.call('mem_ledger', { action: 'set', section: '避坑', newText: 'x' }), { code: 'AMBIGUOUS_MATCH' });

  const read = await toolkit.call('mem_ledger', { action: 'read' });
  assert.deepEqual(Object.keys(read).sort(), ['content', 'ref', 'revision', 'used']);

  const filler = '- 很长的一行\n'.repeat(220);
  const nearFull = await toolkit.call('mem_ledger', { action: 'replace', newText: filler });
  assert.match(nearFull.note, /接近上限/);

  const note = await toolkit.call('mem_note', { noteId: 'w433-note', title: '审计结论', content: '很长的正文。'.repeat(300), horizon: 'operational' });
  assert.deepEqual(Object.keys(note).sort(), ['horizon', 'ok', 'ref', 'rev']);
  assert.ok(size(note) < 120, `note receipt is ${size(note)} chars`);
  const noteAgain = await toolkit.call('mem_note', { noteId: 'w433-note', title: '审计结论', content: '第二版。' });
  assert.equal(noteAgain.updated, true);

  const bookmark = await toolkit.call('mem_bookmark', { content: '待观察：回执是否还能再短' });
  assert.deepEqual(Object.keys(bookmark).sort(), ['ok', 'ref', 'rev', 'status']);

  // The same toolkit over HTTP (remote windows): section edits and slim receipts behave identically.
  const srv = createSelfMemHttpServer({ mem, token: 'w433-tok' });
  t.after(async () => { await srv.close(); });
  const { url } = await srv.listen(0, '127.0.0.1');
  const remoteKit = createSelfMemToolkit(new RemoteTinaSelfMemClient({ baseUrl: url, token: 'w433-tok' }), { agentId: 'remote-window' });
  await remoteKit.call('mem_ledger', { action: 'replace', newText: '## 进行中\n- a\n\n## 备忘\n- b\n' });
  const remoteSet = await remoteKit.call('mem_ledger', { action: 'set', section: '进行中', newText: '- a 已完成' });
  assert.deepEqual(Object.keys(remoteSet).sort(), ['changed', 'commit', 'ok', 'ref', 'revision', 'used']);
  assert.equal((await remoteKit.call('mem_ledger', { action: 'read' })).content, '## 进行中\n- a 已完成\n\n## 备忘\n- b\n');
});
