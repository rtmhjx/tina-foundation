import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { TinaSelfMem } from '../src/core.mjs';
import { createSelfMemHttpServer, RemoteTinaSelfMemClient } from '../src/http-server.mjs';
import { createSelfMemToolkit } from '../src/tools.mjs';

const AGENT = 'tina-p1-write';
const hex = (n) => createHash('sha256').update(`p18-src-${n}`).digest('hex');

async function makeMem(t, opts = {}) {
  const root = mkdtempSync(join(tmpdir(), 'w443-p1wn-'));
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
  return { root, mem };
}

test('P1-6: writes skip automatic workspace clone sync, work when workspaces/ is absent, and explicit sync(botId) still works', async (t) => {
  const { mem } = await makeMem(t);
  const wsDir = join(mem.deviceDir, 'workspaces');

  // Default self-mem writes must not create or advance replica/workspaces/<botId>
  await mem.patchLedger({ agentId: AGENT, action: 'set', section: '进度', newText: '- 完成 P1-6 检查' });
  await mem.addNote({ noteId: 'p16-note', title: 'P1-6 测试', content: '正文内容' });
  await mem.patchSelf({ action: 'promote', heading: '测试', newText: 'P1-6 画布验证', reason: 'p1-6' });
  await mem.addBookmark({ bookmarkId: 'bm-p16', title: 'P1-6 书签', content: '待观察项' });
  assert.equal(existsSync(join(wsDir, AGENT, '.git')), false, 'workspace clone should not be created on normal writes');

  // Remove workspaces dir if present and verify read/write + rev history + botId reads still work without cloning
  rmSync(wsDir, { recursive: true, force: true });
  const selfViaBot = await mem.shared.readSelfCanvas({ botId: AGENT });
  assert.ok(selfViaBot.exists);
  const entryViaBot = await mem.shared.readEntry({ id: 'p16-note', botId: AGENT });
  assert.ok(entryViaBot.content.includes('正文内容'));
  assert.equal(existsSync(join(wsDir, AGENT, '.git')), false, 'readSelfCanvas/readEntry with botId must not clone workspace when syncWorkspaces=false');
  const ledgerAfter = await mem.readLedger({ agentId: AGENT });
  assert.ok(ledgerAfter.content.includes('完成 P1-6 检查'));
  const noteAfter = await mem.readRef('note:p16-note');
  assert.ok(noteAfter.content.includes('正文内容'));
  assert.ok(noteAfter.revisions.length >= 1);
  const noteAtRev = await mem.readRef('note:p16-note', { rev: noteAfter.rev });
  assert.ok(noteAtRev.content.includes('正文内容'));

  // Explicit sync(botId) can still materialize/sync the workspace clone on demand
  const synced = await mem.shared.sync(AGENT);
  assert.equal(synced.workspaceUpdated, true);
  assert.equal(existsSync(join(wsDir, AGENT, '.git')), true);
});

test('P1-8: mem_note supports append and section edits locally, via tools, and over HTTP client with slim receipts', async (t) => {
  const { mem } = await makeMem(t);
  const toolkit = createSelfMemToolkit(mem, { agentId: AGENT });

  const src1 = `conversation:${hex(1)}`;
  const src2 = `conversation:${hex(2)}`;
  await mem.shared.appendSources([
    { sourceId: src1, agentId: AGENT, sessionId: 's1', channel: 'cortico', role: 'user', content: '第一条原文', createdAt: '2026-12-10T01:00:00.000Z' },
    { sourceId: src2, agentId: AGENT, sessionId: 's1', channel: 'cortico', role: 'user', content: '第二条原文', createdAt: '2026-12-10T01:01:00.000Z' },
  ], { sync: false });
  await mem._syncDerivedIndex();

  // 1. Initial note
  const r1 = await mem.addNote({
    noteId: 'p18-card',
    title: 'P1-8 卡片',
    content: '## 概览\n初始概览\n\n## 细节\n第一条细节',
    refs: [`src:${src1}`],
    tags: ['p1', 'alpha'],
    horizon: 'operational',
  });
  assert.equal(r1.noteId, 'p18-card');

  // 2. Append preserves body and merges refs/tags (including short ref dedup)
  await mem.addNote({
    noteId: 'p18-card',
    append: true,
    content: '追加的新段落',
    refs: [`src:conversation:${hex(1).slice(0, 12)}`, `src:${src2}`],
    tags: ['beta', 'p1'],
  });
  let doc = await mem.readRef('note:p18-card');
  assert.ok(doc.content.includes('初始概览'));
  assert.ok(doc.content.includes('追加的新段落'));
  assert.ok(doc.content.includes('<!-- tags: p1, alpha, beta -->'));
  assert.deepEqual(doc.refs.sort(), [`src:${src1}`, `src:${src2}`].sort());

  // 3. Section: edit existing, add new, delete section
  await mem.addNote({ noteId: 'p18-card', section: '概览', content: '更新后的概览' });
  doc = await mem.readRef('note:p18-card');
  assert.ok(doc.content.includes('更新后的概览'));
  assert.ok(!doc.content.includes('初始概览'));
  assert.ok(doc.content.includes('第一条细节'));

  await mem.addNote({ noteId: 'p18-card', section: '结论', content: '新增结论节' });
  doc = await mem.readRef('note:p18-card');
  assert.ok(doc.content.includes('## 结论\n新增结论节'));

  await mem.addNote({ noteId: 'p18-card', section: '细节', content: '' });
  doc = await mem.readRef('note:p18-card');
  assert.ok(!doc.content.includes('## 细节'));
  assert.ok(doc.content.includes('## 结论'));

  // 4. New note created directly with section
  await mem.addNote({ noteId: 'p18-new-sec', title: '新节卡片', section: '起点', content: '第一段' });
  const newSecDoc = await mem.readRef('note:p18-new-sec');
  assert.ok(newSecDoc.content.includes('## 起点\n第一段'));

  // 5. Conflict & duplicate heading errors
  await assert.rejects(
    mem.addNote({ noteId: 'p18-card', append: true, section: '概览', content: 'bad' }),
    { code: 'CONFLICTING_NOTE_MODE' },
  );
  await mem.addNote({ noteId: 'p18-dup', title: '重名测试', content: '## 重复\na\n\n## 重复\nb' });
  await assert.rejects(
    mem.addNote({ noteId: 'p18-dup', section: '重复', content: 'c' }),
    { code: 'AMBIGUOUS_MATCH' },
  );

  // 6. Toolkit slim receipt (<140 chars) + HTTP loopback roundtrip (direct client & remote toolkit)
  const toolReceipt = await toolkit.call('mem_note', {
    noteId: 'p18-card',
    append: true,
    content: '工具追加段落',
  });
  assert.equal(toolReceipt.ok, true);
  assert.ok(JSON.stringify(toolReceipt).length < 140, `receipt too large: ${JSON.stringify(toolReceipt)}`);

  const srv = createSelfMemHttpServer({ mem, token: 'p1-test-token' });
  t.after(async () => { await srv.close(); });
  const { url } = await srv.listen(0, '127.0.0.1');
  const client = new RemoteTinaSelfMemClient({ baseUrl: url, token: 'p1-test-token' });

  await client.addNote({ noteId: 'p18-card', section: '结论', content: 'HTTP 远程更新结论' });
  let afterHttp = await mem.readRef('note:p18-card');
  assert.ok(afterHttp.content.includes('HTTP 远程更新结论'));

  const remoteKit = createSelfMemToolkit(client, { agentId: AGENT });
  const remoteAppendReceipt = await remoteKit.call('mem_note', {
    noteId: 'p18-card',
    append: true,
    content: '远程工具追加段落',
  });
  assert.equal(remoteAppendReceipt.ok, true);
  assert.ok(JSON.stringify(remoteAppendReceipt).length < 140, `remote receipt too large: ${JSON.stringify(remoteAppendReceipt)}`);
  afterHttp = await mem.readRef('note:p18-card');
  assert.ok(afterHttp.content.includes('远程工具追加段落'));

  await assert.rejects(
    client.addNote({ noteId: 'p18-card', append: true, section: '结论', content: 'conflict' }),
    { code: 'CONFLICTING_NOTE_MODE' },
  );
});
