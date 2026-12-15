import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { TinaSelfMem } from '../src/core.mjs';

import { TinaSelfMemPersona } from '../src/cortico-bot.mjs';

const AGENT = 'tina-p1-handoff';

function makePersona(t, { mem }) {
  const root = mkdtempSync(join(tmpdir(), 'w443-persona-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const loaded = {
    rootDir: root,
    dataDir: join(root, 'data'),
    memoryDir: join(root, 'memory'),
    config: { selfMem: { agentId: AGENT } },
  };
  const persona = new TinaSelfMemPersona(loaded, [], { mem });
  t.after(() => { try { persona.journal.close(); } catch {} });
  return persona;
}

function makeOriginals(count, { baseMs = Date.parse('2026-12-10T10:00:00.000Z'), textRepeat = 1 } = {}) {
  const originals = [];
  const refs = [];
  for (let i = 1; i <= count; i++) {
    const ref = `src:conversation:${String(i).padStart(64, 'a')}`;
    refs.push(ref);
    originals.push({
      ref,
      entry: {
        createdAt: new Date(baseMs + i * 1000).toISOString(),
        item: {
          type: 'message',
          role: 'user',
          content: `第 ${i} 条对话内容：${'记录当前窗口推进状态。'.repeat(textRepeat)}`,
        },
      },
    });
  }
  return { originals, refs };
}

test('P1-1: buildHandoffNavigation inlines ledger, truncates >2500 chars, respects 8000 budget, prioritizes window notes, and skips empty ledger', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'w443-p11-'));
  const mem = new TinaSelfMem({
    dataDir: join(root, 'self-mem'),
    defaultBotId: AGENT,
    agentId: AGENT,
    sharedSourcesDb: true,
  });
  t.after(async () => {
    try { await mem.close(); } catch {}
    rmSync(root, { recursive: true, force: true });
  });
  await mem.ensureReady(AGENT);
  const persona = makePersona(t, { mem });

  // Check pressureNote format
  const pNote = persona.pressureNote(170_000, 165_000, 200_000);
  assert.match(pNote, /mem_ledger\(action:"set"\)/);
  assert.match(pNote, /mem_note/);
  assert.match(pNote, /mem_recall_unpromoted/);

  // 1. Empty ledger is skipped cleanly
  await mem.patchLedger({ agentId: AGENT, action: 'replace', oldText: '*', newText: '' });
  const { originals: orig1, refs: refs1 } = makeOriginals(3);
  const navEmpty = await persona.buildHandoffNavigation({ expectedWindow: 1, nextWindow: 2, originals: orig1, refs: refs1 });
  assert.ok(!navEmpty.includes(`【本窗任务小账本（bot:${AGENT}）】`), 'empty ledger should be skipped');

  // 2. Normal ledger is inlined completely before dialogue track
  await mem.patchLedger({
    agentId: AGENT,
    action: 'replace',
    oldText: '*',
    newText: '# 任务进度\n- P1-1 小账本随交接已就绪\n- 下一步验收单测',
  });
  const navNormal = await persona.buildHandoffNavigation({ expectedWindow: 2, nextWindow: 3, originals: orig1, refs: refs1 });
  assert.ok(navNormal.includes(`【本窗任务小账本（bot:${AGENT}）】`));
  assert.ok(navNormal.includes('P1-1 小账本随交接已就绪'));
  assert.ok(navNormal.indexOf(`【本窗任务小账本（bot:${AGENT}）】`) < navNormal.indexOf('【本窗真人对话与日常脉络'));

  // 3. Oversized ledger (>2500 chars) keeps tail and includes bot: ref hint
  const longLedger = 'A'.repeat(1800) + '\nTAIL_MARKER_LATEST_STATUS\n' + 'B'.repeat(1200);
  await mem.patchLedger({ agentId: AGENT, action: 'replace', oldText: '*', newText: longLedger });
  const navTrunc = await persona.buildHandoffNavigation({ expectedWindow: 3, nextWindow: 4, originals: orig1, refs: refs1 });
  assert.ok(navTrunc.includes(`mem_read(ref:"bot:${AGENT}")`));
  assert.ok(navTrunc.includes('TAIL_MARKER_LATEST_STATUS'));
  assert.ok(navTrunc.length <= 8000);

  // 4. Window-created/updated notes are prioritized over older notes
  await mem.addNote({
    noteId: 'old-note-1',
    title: '旧窗口备忘',
    content: '这是很久以前的备忘',
    createdAt: '2026-12-01T00:00:00.000Z',
  });
  await mem.addNote({
    noteId: 'win-note-1',
    title: '本窗新建备忘',
    content: '这是本窗口刚写下的结论',
    createdAt: '2026-12-10T10:05:00.000Z',
  });
  const navNotes = await persona.buildHandoffNavigation({ expectedWindow: 4, nextWindow: 5, originals: orig1, refs: refs1 });
  assert.ok(navNotes.includes('【本窗新建或更新备忘】'));
  assert.ok(navNotes.includes('note:win-note-1'));
  assert.ok(!navNotes.includes('note:old-note-1'));

  // 5. Total handoff navigation strictly stays <= 8000 chars even under heavy dialogue + long ledger
  const { originals: origBig, refs: refsBig } = makeOriginals(30, { textRepeat: 25 });
  const navHeavy = await persona.buildHandoffNavigation({ expectedWindow: 5, nextWindow: 6, originals: origBig, refs: refsBig });
  assert.ok(navHeavy.length <= 8000, `Expected <= 8000 chars, got ${navHeavy.length}`);
  assert.ok(navHeavy.includes(`【本窗任务小账本（bot:${AGENT}）】`));

  // 6. Real Cortico entries without inline createdAt still resolve windowStartMs via journal capture-time
  const realRef = `src:conversation:${'c'.repeat(64)}`;
  persona.journal.meta(`capture-time:${realRef.slice(4)}`, '2026-12-10T10:00:00.000Z');
  const realOriginals = [{
    ref: realRef,
    entry: { version: 2, item: { type: 'message', role: 'user', content: '无内联时间戳的真实条目' }, context: {} },
  }];
  const navRealTs = await persona.buildHandoffNavigation({ expectedWindow: 6, nextWindow: 7, originals: realOriginals, refs: [realRef] });
  assert.ok(navRealTs.includes('【本窗新建或更新备忘】'));
  assert.ok(navRealTs.includes('note:win-note-1'));
  assert.ok(!navRealTs.includes('note:old-note-1'));
});
