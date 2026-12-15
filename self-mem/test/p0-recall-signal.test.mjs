import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { TinaSelfMem } from '../src/core.mjs';
import { createPairTracker } from '../src/recall.mjs';
import { classifySignal, looksLikeMemoryToolOutput, parseStoredCall } from '../src/signal.mjs';
import { kwicSnippet, queryTerms, segmentForFts, termCoverage } from '../src/text.mjs';

const canonicalCall = (name, args) => JSON.stringify({ arguments: JSON.stringify(args), name });
const call = (name, args) => ({ kind: 'context', role: 'function_call', content: canonicalCall(name, args) });
const output = (content) => ({ kind: 'context', role: 'function_call_output', content });

async function makeMem(t, opts = {}) {
  const root = mkdtempSync(join(tmpdir(), 'w433-recall-'));
  const mem = new TinaSelfMem({ dataDir: join(root, 'self-mem'), defaultBotId: 'tina-main', sharedSourcesDb: true, ...opts });
  t.after(async () => {
    try { await mem.close(); } catch {}
    rmSync(root, { recursive: true, force: true });
  });
  await mem.ensureReady('tina-main');
  return mem;
}

let seq = 0;
const at = () => new Date(Date.UTC(2026, 11, 10, 3, 0, seq++)).toISOString();
const src = (over) => ({ agentId: 'tina-main', sessionId: 's-main', channel: 'cortico', createdAt: at(), ...over });
const toolCall = (id, name, args, callId) => src({
  sourceId: `context:${id}`, kind: 'context', role: 'function_call', content: canonicalCall(name, args),
  original: { item: { type: 'function_call', name, call_id: callId, arguments: JSON.stringify(args) } },
});
const toolOutput = (id, text, callId) => src({
  sourceId: `context:${id}`, kind: 'context', role: 'function_call_output', content: text,
  original: { item: { type: 'function_call_output', call_id: callId } },
});

test('signal: every stored row shape lands in the tier that matches its recall value', () => {
  const tier = (row, ctx) => classifySignal(row, ctx).tier;

  // People and Tina's delivered words
  assert.equal(tier({ kind: 'conversation', role: 'user', content: '晚上想吃火锅' }), 'said');
  assert.equal(tier({ kind: 'legacy-foundation-event', role: 'assistant', content: 'Here is the plan.' }), 'said');
  const reply = classifySignal(call('pet_say', { text: '我在呢，别担心' }));
  assert.deepEqual([reply.tier, reply.text, reply.speaker, reply.label], ['said', '我在呢，别担心', 'tina', 'reply:pet_say']);
  const framed = classifySignal(output('[手机输入 device_id="phone-1"] 今天好累'), { tool: 'external_event_frame' });
  assert.equal(framed.tier, 'said');
  assert.match(framed.text, /今天好累/);
  assert.doesNotMatch(framed.text, /device_id/, 'transport header is not part of what was said');

  // Work: calls, outputs, automation
  const did = classifySignal(call('workspace_run', { command: 'npm test' }));
  assert.deepEqual([did.tier, did.lane, did.tool, did.text], ['did', 'work', 'workspace_run', '{"command":"npm test"}']);
  assert.equal(tier(output('PASS 23 tests'), { tool: 'workspace_run' }), 'saw');
  assert.equal(tier({ kind: 'context', role: 'tool', content: 'stdout…' }), 'saw');
  assert.equal(tier({ kind: 'event', role: 'external', content: '[空闲自动唤醒 · idle]' }), 'sys');
  const ledger = classifySignal(call('mem_ledger', { action: 'set', section: '进行中', newText: '- w433 审计' }));
  assert.deepEqual([ledger.tier, ledger.text], ['did', '- w433 审计'], 'ledger text is searchable nowhere else, so its writes stay recallable');

  // Echo: copies of memory itself
  for (const name of ['mem_search', 'mem_read', 'mem_timeline', 'mem_recall_unpromoted', 'mem_note', 'mem_bookmark', 'self_memory_patch']) {
    assert.equal(tier(call(name, { query: '火锅', content: '火锅' })), 'echo', `${name} call`);
    assert.equal(tier(output('anything at all'), { tool: name }), 'echo', `${name} output (paired)`);
  }
  assert.equal(tier(call('mem_ledger', { action: 'read' })), 'echo');
  assert.equal(tier(output('{"query":"火锅","totalReturned":3,"hits":[]}')), 'echo', 'unpaired search result is recognised by its envelope');
  assert.equal(tier(output('{"agentId":"tina-main","channel":"cortico","content":"…","type":"source"}')), 'echo');
  assert.equal(tier(output('{"sourceId":"x"…[truncated: 5120 more chars; call mem_read with the same ref and offset=8000]')), 'echo');
  assert.equal(tier({ kind: 'context', role: 'system', content: '# 运行规则\n…' }), 'echo', 'system prompt snapshots');
  assert.equal(tier({ kind: 'conversation', role: 'user', content: 'Current runtime context. This snapshot supersedes earlier runtime-context snapshots.' }), 'echo');
  assert.equal(tier(output('[sent]'), { tool: 'pet_say' }), 'echo', 'delivery receipt of a reply already indexed from its call');

  // Void and bulk
  assert.equal(tier({ kind: 'conversation', role: 'trace', content: '' }), 'void');
  assert.equal(tier(call('end_turn', {})), 'void');
  assert.equal(tier(output('Current turn ended.')), 'void');
  assert.equal(tier({ kind: 'handoff', role: 'user', content: '刚收拢的上一窗口对话脉络…' }), 'bulk');
  assert.equal(tier({ kind: 'legacy-foundation-record', role: null, content: '{"row":1}' }), 'bulk');

  // Ordinary tool output that merely mentions search is not mistaken for memory output
  assert.equal(looksLikeMemoryToolOutput('{"query":"SELECT 1","rows":[]}'), false);
  assert.equal(tier(output('{"query":"SELECT 1","rows":[]}'), { tool: 'workspace_run' }), 'saw');

  assert.deepEqual(parseStoredCall(canonicalCall('workspace_read', { path: 'a.md' })), { name: 'workspace_read', arguments: '{"path":"a.md"}' });
  assert.equal(parseStoredCall('not json'), null);
});

test('text: keyword-in-context snippets show the match instead of the first N characters', () => {
  const terms = queryTerms('handoff 预算 决定');
  assert.deepEqual(terms, ['handoff', '预算', '决定']);
  const long = `${'铺垫'.repeat(400)} 我们上周的决定：handoff 预算设为 8000 字符。${'收尾'.repeat(400)}`;
  const snippet = kwicSnippet(long, terms, 120);
  assert.ok(snippet.length <= 120, `snippet length ${snippet.length}`);
  assert.equal(termCoverage(snippet.toLowerCase(), terms), 1, 'all three terms are visible in the window');
  assert.ok(snippet.startsWith('…') && snippet.endsWith('…'));
  assert.equal(termCoverage(long.slice(0, 120).toLowerCase(), terms), 0, 'the old leading-slice snippet would have shown none of them');

  assert.equal(kwicSnippet('  short\n text ', terms, 120), 'short text');
  assert.equal(kwicSnippet('x'.repeat(500), terms, 50).length, 50);
  const emoji = `${'a'.repeat(100)}😀😀😀 预算 ${'b'.repeat(300)}`;
  assert.doesNotThrow(() => encodeURIComponent(kwicSnippet(emoji, terms, 40)), 'never cuts through a surrogate pair');
  assert.deepEqual(segmentForFts('交接 handoff_v2'), ['交接', '交', '接', 'handoff_v2', 'handoff', 'v2']);
  assert.deepEqual(segmentForFts('交接 handoff_v2 交接', { forQuery: true }), ['交接', 'handoff_v2', 'handoff', 'v2']);
});

test('recall: default search keeps every note and utterance on the page, caps tool rows, and never returns memory echo', async (t) => {
  const mem = await makeMem(t);
  const topic = 'zeolite';

  await mem.shared.appendSources([
    src({ sourceId: 'conversation:u1', role: 'user', content: `想聊聊 ${topic} 吸附实验的安排` }),
    toolCall('reply1', 'pet_say', { text: `${topic} 的实验我排在周四下午` }, 'call_reply1'),
    toolOutput('reply1-out', '[sent]', 'call_reply1'),
    src({ sourceId: 'conversation:a1', role: 'assistant', channel: 'codex', sessionId: 's-codex', content: `${topic} pipeline finished without errors` }),
    // tool work about the same topic
    ...Array.from({ length: 8 }, (_, i) => toolCall(`run${i}`, 'workspace_run', { command: `python ${topic}_fit.py --trial ${i}` }, `call_run${i}`)),
    ...Array.from({ length: 8 }, (_, i) => toolOutput(`run${i}-out`, `${topic} fit trial ${i}: rmse=0.0${i}`, `call_run${i}`)),
    // memory echo about the same topic: earlier retrievals and a note write
    ...Array.from({ length: 6 }, (_, i) => toolCall(`echo${i}`, 'mem_search', { query: `${topic} 实验`, limit: 8 }, `call_echo${i}`)),
    ...Array.from({ length: 6 }, (_, i) => toolOutput(`echo${i}-out`, `custom wrapper ${i}: ${topic} ${topic} ${topic}`, `call_echo${i}`)),
    toolCall('notewrite', 'mem_note', { title: `${topic} 结论`, content: `${topic} 吸附量随温度下降` }, 'call_note'),
    toolOutput('notewrite-out', `{"noteId":"n1","ref":"note:n1"}`, 'call_note'),
    src({ sourceId: 'handoff:h1', kind: 'handoff', role: 'user', content: `刚收拢的上一窗口对话脉络：${topic} 实验排期` }),
    src({ sourceId: 'conversation:t1', role: 'trace', content: '' }),
    toolCall('end', 'end_turn', {}, 'call_end'),
    src({ sourceId: 'event:idle1', kind: 'event', role: 'external', content: `[空闲自动唤醒 · ${topic}]` }),
  ], { sync: false });
  await mem.addNote({ noteId: 'zeolite-findings', title: `${topic} 吸附结论`, content: `${topic} 吸附量随温度下降，周四复测。` });
  await mem._syncDerivedIndex();

  const status = mem.recallStatus();
  assert.equal(status.live, true, 'a fresh index lanes every row as it arrives');
  assert.equal(status.tiers.echo, 6 + 6 + 2 + 1, 'retrieval calls, their paired outputs, the note write + receipt, the reply receipt');
  assert.equal(status.tiers.did, 8);
  assert.equal(status.tiers.saw, 8);
  assert.equal(status.tiers.said, 3);
  assert.equal(status.tiers.void, 2);

  const all = await mem.search({ query: topic, limit: 6 });
  const refs = all.hits.map((h) => h.ref);
  assert.equal(all.recall.path, 'lanes');
  assert.equal(refs.some((r) => /context:echo|context:notewrite|reply1-out/.test(r)), false, 'no memory echo in results');
  assert.ok(refs.includes('note:zeolite-findings'));
  for (const said of ['src:conversation:u1', 'src:context:reply1', 'src:conversation:a1']) assert.ok(refs.includes(said), `${said} is on the page`);
  const work = all.hits.filter((h) => ['did', 'saw', 'sys'].includes(h.tier));
  assert.equal(work.length, 2, 'tool rows fill only their one-third share while signal lanes can fill the page');
  assert.ok(work.every((h) => h.tier === 'did'), 'calls outrank outputs');
  assert.ok(all.hits[0].type === 'note' || all.hits[0].tier === 'said', 'a note or speech leads');
  assert.equal(all.hits.filter((h) => h.type === 'note' || h.tier === 'said').length, 4, 'every matching note and utterance made the page');
  const tinaReply = all.hits.find((h) => h.ref === 'src:context:reply1');
  assert.equal(tinaReply.label, 'reply:pet_say');
  assert.equal(tinaReply.snippet, `${topic} 的实验我排在周四下午`, 'a delivered reply is shown as its text, not as call JSON');

  // The quota is a share, not a wall: with nothing else to show, tool rows fill the page.
  const onlyWork = await mem.search({ query: 'rmse', limit: 6 });
  assert.equal(onlyWork.hits.length, 6);
  assert.ok(onlyWork.hits.every((h) => h.tier === 'saw'));

  const scoped = async (scope, extra = {}) => (await mem.search({ query: topic, scope, limit: 30, ...extra })).hits;
  assert.ok((await scoped('talk')).every((h) => h.tier === 'said'));
  assert.equal((await scoped('talk')).length, 3);
  const workHits = await scoped('work');
  assert.deepEqual([...new Set(workHits.map((h) => h.tier))].sort(), ['did', 'saw', 'sys']);
  assert.ok((await scoped('work', { excludeAutomation: true })).every((h) => h.tier !== 'sys'));
  assert.deepEqual((await scoped('archive')).map((h) => h.ref), ['src:handoff:h1']);
  assert.ok((await scoped('notes')).every((h) => h.type === 'note'));
  for (const scope of ['all', 'talk', 'work', 'raw', 'archive']) {
    assert.equal((await scoped(scope)).some((h) => /context:echo|context:notewrite/.test(h.ref)), false, `scope=${scope} never returns echo`);
  }
  assert.ok((await scoped('raw')).some((h) => h.ref === 'src:handoff:h1'), 'raw still reaches every recallable lane');
  assert.ok((await scoped('talk', { channel: 'codex' })).every((h) => h.channel === 'codex'));

  // Empty-query browse lists recent recallable rows only.
  const browse = await mem.search({ query: '', scope: 'raw', limit: 50 });
  assert.equal(browse.hits.some((h) => /context:echo|context:end|conversation:t1/.test(h.ref)), false);
  assert.ok(browse.hits.length >= 20);
});

test('recall: all-term matches outrank partial ones and one session cannot flood the page', async (t) => {
  const mem = await makeMem(t);
  await mem.shared.appendSources([
    ...Array.from({ length: 12 }, (_, i) => src({ sourceId: `conversation:flood${i}`, sessionId: 's-flood', role: 'user', content: `quartz quartz filler line ${i}` })),
    src({ sourceId: 'conversation:both', sessionId: 's-a', role: 'user', content: 'the quartz oscillator drifts when the nebula probe heats up' }),
    src({ sourceId: 'conversation:phrase', sessionId: 's-b', role: 'user', content: 'notes on quartz nebula calibration' }),
    src({ sourceId: 'conversation:other', sessionId: 's-c', role: 'user', content: 'nebula only, different session' }),
  ], { sync: false });
  await mem._syncDerivedIndex();

  const { hits } = await mem.search({ query: 'quartz nebula', scope: 'talk', limit: 6 });
  assert.equal(hits[0].ref, 'src:conversation:phrase', 'exact phrase first');
  assert.equal(hits[1].ref, 'src:conversation:both', 'then all terms');
  const flood = hits.filter((h) => h.ref.includes('flood')).length;
  assert.ok(flood <= 3, `one session holds at most 3 of 6 slots while others can fill the page (got ${flood})`);
  assert.ok(hits.some((h) => h.ref === 'src:conversation:other'));
});

test('recall: an index built before the lanes is searched through the legacy path, migrated online, then served from lanes', async (t) => {
  const mem = await makeMem(t, { recall: { legacyFts: true, backfillBudgetMs: 0 } });
  const insertTurn = mem.indexDb.prepare(`
    INSERT INTO source_turns (sourceId, agentId, channel, sessionId, turnSeq, kind, role, content, reasoning, legacyScope, createdAt, createdAtMs)
    VALUES (?, 'tina-main', 'cortico', 's-old', ?, ?, ?, ?, NULL, NULL, ?, ?)
  `);
  const insertFts = mem.indexDb.prepare('INSERT INTO sources_fts (sourceId, segText, segReasoning) VALUES (?, ?, ?)');
  const legacy = [
    ['conversation:old-user', 'conversation', 'user', '旧窗口里聊过 obsidian 镜片的抛光'],
    ['context:old-search', 'context', 'function_call', canonicalCall('mem_search', { query: 'obsidian 抛光' })],
    // paired only by position: nothing in this text says it is a search result
    ['context:old-search-out', 'context', 'function_call_output', 'wrapped result about obsidian obsidian obsidian'],
    ['context:old-run', 'context', 'function_call', canonicalCall('workspace_run', { command: 'grep -r obsidian notes/' })],
    ['context:old-run-out', 'context', 'function_call_output', 'notes/lens.md: obsidian polish log'],
    ['conversation:old-trace', 'conversation', 'trace', ''],
  ];
  legacy.forEach(([id, kind, role, content], i) => {
    const iso = new Date(Date.UTC(2026, 10, 1, 0, 0, i)).toISOString();
    insertTurn.run(id, i + 1, kind, role, content, iso, Date.parse(iso));
    insertFts.run(id, segmentForFts(`tina-main cortico ${content}`).join(' '), '');
  });

  assert.deepEqual({ live: mem.recallStatus().live, pending: mem.recallStatus().pending }, { live: false, pending: 6 });

  const before = await mem.search({ query: 'obsidian', scope: 'raw', limit: 10 });
  assert.equal(before.recall.path, 'legacy');
  assert.deepEqual(before.hits.map((h) => h.ref).sort(), ['src:context:old-run', 'src:context:old-run-out', 'src:context:old-search-out', 'src:conversation:old-user'].sort(),
    'legacy path already drops the retrieval call; the unpaired wrapper output is only caught once the backfill pairs it');
  assert.equal(before.hits[0].ref, 'src:conversation:old-user');

  // Resumable: each slice commits its own progress.
  const slice = await mem.backfillRecallLanes({ budgetMs: 0, batchSize: 2 });
  assert.deepEqual({ processed: slice.processed, done: slice.done, cursor: slice.cursor }, { processed: 2, done: false, cursor: 2 });
  const rest = await mem.backfillRecallLanes({ batchSize: 2 });
  assert.equal(rest.done, true);
  assert.equal(mem.recallStatus().live, true);
  assert.deepEqual(mem.recallStatus().tiers, { said: 1, echo: 2, did: 1, saw: 1, void: 1 });

  const after = await mem.search({ query: 'obsidian', scope: 'raw', limit: 10 });
  assert.equal(after.recall.path, 'lanes');
  assert.deepEqual(after.hits.map((h) => h.ref), ['src:conversation:old-user', 'src:context:old-run', 'src:context:old-run-out']);
  assert.equal(after.hits[1].label, 'call:workspace_run');
  assert.equal(after.hits[2].label, 'result:workspace_run', 'positional pairing names the tool behind a legacy output');

  // New rows now go straight into the lanes, and the pre-lane table is still written for rollback safety.
  await mem.ingestSource({ sourceId: 'conversation:new-user', agentId: 'tina-main', sessionId: 's-new', channel: 'cortico', role: 'user', content: 'obsidian 镜片今天到货', createdAt: at() });
  const fresh = await mem.search({ query: 'obsidian', scope: 'talk' });
  assert.deepEqual(fresh.hits.map((h) => h.ref).sort(), ['src:conversation:new-user', 'src:conversation:old-user']);
  assert.equal(mem.indexDb.prepare("SELECT COUNT(*) AS n FROM sources_fts WHERE sourceId = 'conversation:new-user'").get().n, 1);

  // A full rebuild reproduces the same lanes.
  const rebuilt = await mem.rebuildRecallLanes();
  assert.equal(rebuilt.done, true);
  assert.deepEqual((await mem.search({ query: 'obsidian', scope: 'talk' })).hits.map((h) => h.ref).sort(), ['src:conversation:new-user', 'src:conversation:old-user']);
});

test('recall: positional pairing resets per round and never leaks across sessions', () => {
  const tracker = createPairTracker();
  const row = (sessionId, role, name) => ({ agentId: 'a', channel: 'c', sessionId, kind: 'context', role, content: name ? canonicalCall(name, {}) : 'out' });
  assert.equal(tracker.pair(row('s1', 'function_call', 'mem_search')), null);
  assert.equal(tracker.pair(row('s1', 'function_call', 'workspace_run')), null);
  assert.equal(tracker.pair(row('s2', 'function_call_output')), null, 'another session has no pending call');
  assert.equal(tracker.pair(row('s1', 'function_call_output')), 'mem_search');
  assert.equal(tracker.pair(row('s1', 'function_call_output')), 'workspace_run');
  assert.equal(tracker.pair(row('s1', 'function_call_output')), null, 'an extra output is left unpaired');
  // a call whose output never arrived must not shift the next round
  tracker.pair(row('s1', 'function_call', 'lost_call'));
  tracker.pair(row('s1', 'function_call_output'));
  tracker.pair(row('s1', 'function_call', 'workspace_read'));
  assert.equal(tracker.pair(row('s1', 'function_call_output')), 'workspace_read');
  assert.equal(tracker.pair({ agentId: 'a', channel: 'c', sessionId: 's1', kind: 'conversation', role: 'user', content: 'hi' }), null);
});
