import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { TinaSelfMem } from '../src/core.mjs';
import { TinaSelfMemPersona, createTinaSelfMemBot } from '../src/cortico-bot.mjs';
import { createMemoryBaseCompat } from '../src/memorybase-compat.mjs';
import { SharedGitMem } from '../vendor/shared/src/gitmem-shared.mjs';

const PKG_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

test('P1-9: standalone subprocess import of all public entrypoints succeeds outside host repo', () => {
  const entrypoints = [
    './src/index.mjs',
    './src/cortico-bot.mjs',
    './src/core.mjs',
    './src/http-server.mjs',
    './src/tools.mjs',
  ];
  for (const entry of entrypoints) {
    const out = execFileSync(
      process.execPath,
      ['--input-type=module', '-e', `const m = await import(${JSON.stringify(entry)}); console.log(Object.keys(m).length);`],
      { cwd: PKG_ROOT, encoding: 'utf8' },
    ).trim();
    assert.ok(Number(out) > 0, `expected non-empty exports from ${entry}, got ${out}`);
  }
});

test('P1-9: TinaSelfMemPersona uses built-in default coreSegment/roundSoftHint and honors injected overrides', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-cleanup-persona-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'data'), { recursive: true });

  const makeFakeMem = () => ({
    async readSelfRaw() { return '# Canvas\nhello\n'; },
    async stats() { return { recentPulse: [] }; },
    async getSystemBlock() { return { text: '# Canvas\nhello\n', headCommit: 'abc123', bodyRevision: 'rev1' }; },
    async appendSources() { return { added: 0 }; },
    async status() { return {}; },
    async close() {},
  });

  const loaded = {
    rootDir: dir,
    dataDir: join(dir, 'data'),
    memoryDir: join(dir, 'memory'),
    config: { selfMem: { agentId: 'tina-standalone', rounds: { soft: 6, hard: 10 } } },
  };

  // 1) Default built-in coreSegment & roundSoftHint
  const defaultPersona = new TinaSelfMemPersona(loaded, [], { mem: makeFakeMem() });
  t.after(() => { try { defaultPersona.journal.close(); } catch {} });
  const defaultSegs = await defaultPersona.systemSegments();
  assert.equal(defaultSegs[0].sourceKey, 'tina.core');
  assert.equal(defaultSegs[0].title, '运行规则');
  assert.match(defaultSegs[0].text, /第 6 轮/);
  assert.match(defaultSegs[0].text, /第 10 轮/);
  assert.match(defaultPersona.roundSoftHint(), /第 6 轮/);

  // 2) Explicitly injected coreSegment & roundSoftHint via createTinaSelfMemBot
  const dir2 = mkdtempSync(join(tmpdir(), 'p1-cleanup-persona-inj-'));
  t.after(() => rmSync(dir2, { recursive: true, force: true }));
  mkdirSync(join(dir2, 'data'), { recursive: true });
  const bot = createTinaSelfMemBot({
    mem: makeFakeMem(),
    getCoreDefaults: () => ({ context: {} }),
    coreSegment: ({ rounds }) => ({
      title: 'Injected Core',
      sourceKey: 'custom.core',
      text: `custom-soft=${rounds.soft},hard=${rounds.hard}`,
    }),
    roundSoftHint: ({ soft, hard }) => `custom-hint:${soft}/${hard}`,
  });
  const built = bot.build({
    rootDir: dir2,
    dataDir: join(dir2, 'data'),
    memoryDir: join(dir2, 'memory'),
    config: { selfMem: { agentId: 'tina-injected', rounds: { soft: 5, hard: 9 } } },
  }, []);
  t.after(() => { try { built.persona.journal.close(); } catch {} });
  const injectedSegs = await built.persona.systemSegments();
  assert.equal(injectedSegs[0].sourceKey, 'custom.core');
  assert.equal(injectedSegs[0].title, 'Injected Core');
  assert.equal(injectedSegs[0].text, 'custom-soft=5,hard=9');
  assert.equal(built.persona.roundSoftHint(), 'custom-hint:5/9');
});

test('P1-9: createMemoryBaseCompat fixes /v1/note, /v1/sources/ingest (single & batch), and removes /v1/sync', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-cleanup-compat-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const mem = new TinaSelfMem({ dataDir: join(dir, 'self-mem'), defaultBotId: 'compat-bot', sharedSourcesDb: true });
  t.after(async () => { try { await mem.close(); } catch {} });
  await mem.ensureReady('compat-bot');

  const compat = createMemoryBaseCompat({ mem, instance: 'compat-bot' });
  const addr = await compat.listen(0, '127.0.0.1');
  t.after(async () => { try { await compat.close(); } catch {} });

  const baseUrl = `http://127.0.0.1:${addr.port}`;

  // POST /v1/note -> mem.addNote
  const noteRes = await fetch(`${baseUrl}/v1/note`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Compat Note', content: 'Written via /v1/note' }),
  });
  assert.equal(noteRes.status, 200);
  const noteJson = await noteRes.json();
  assert.ok(noteJson.ref?.startsWith('note:'), `expected note ref, got ${JSON.stringify(noteJson)}`);

  // POST /v1/sources/ingest (single)
  const singleRes = await fetch(`${baseUrl}/v1/sources/ingest`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      sourceId: 'compat-single-1',
      agentId: 'compat-bot',
      sessionId: 's1',
      channel: 'compat',
      role: 'user',
      content: 'Single ingest payload',
    }),
  });
  assert.equal(singleRes.status, 200);
  const singleJson = await singleRes.json();
  assert.equal(singleJson.sourceId, 'compat-single-1');

  // POST /v1/sources/ingest (batch via sources array)
  const batchRes = await fetch(`${baseUrl}/v1/sources/ingest`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      sources: [
        { sourceId: 'compat-batch-1', agentId: 'compat-bot', sessionId: 's1', channel: 'compat', role: 'user', content: 'Batch item one' },
        { sourceId: 'compat-batch-2', agentId: 'compat-bot', sessionId: 's1', channel: 'compat', role: 'assistant', content: 'Batch item two' },
      ],
    }),
  });
  assert.equal(batchRes.status, 200);
  const batchJson = await batchRes.json();
  assert.equal(batchJson.inserted, 2);
  assert.equal(batchJson.count, 2);

  // POST /v1/sync -> 404 NOT_FOUND (no TypeError)
  const syncRes = await fetch(`${baseUrl}/v1/sync`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pull: true, push: true }),
  });
  assert.equal(syncRes.status, 404);
  const syncJson = await syncRes.json();
  assert.equal(syncJson.code, 'NOT_FOUND');
});

test('P1-9: SharedGitMem no longer exposes removed legacy methods while core read/write stays intact', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-cleanup-shared-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const shared = new SharedGitMem({
    authorityDir: join(dir, 'authority'),
    deviceDir: join(dir, 'replica'),
    sharedSourcesDb: true,
    syncWorkspaces: false,
  });
  t.after(async () => { try { await shared.close(); } catch {} });

  assert.equal(typeof shared.search, 'undefined');
  assert.equal(typeof SharedGitMem.prototype.search, 'undefined');
  assert.equal(typeof shared.buildSystemPrefix, 'undefined');
  assert.equal(typeof SharedGitMem.prototype.buildSystemPrefix, 'undefined');

  await shared.init();
  await shared.appendSource({ sourceId: 'sg-1', role: 'user', content: 'SharedGitMem core still works' });
  const got = await shared.readSource('sg-1');
  assert.equal(got.content, 'SharedGitMem core still works');
});

test('P1-9: TinaSelfMem.search ignores legacyScope/retrieval without throwing and uses lexical channel', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'p1-cleanup-search-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const mem = new TinaSelfMem({ dataDir: join(dir, 'self-mem'), defaultBotId: 'search-bot', sharedSourcesDb: true });
  t.after(async () => { try { await mem.close(); } catch {} });
  await mem.ensureReady('search-bot');

  await mem.ingestSource({
    sourceId: 'lex-1',
    agentId: 'search-bot',
    sessionId: 's1',
    channel: 'cortico',
    role: 'user',
    content: 'Quantum pineapple lexical search verification token',
  });

  const res = await mem.search({
    query: 'Quantum pineapple',
    retrieval: 'legacy',
    legacyScope: 'all',
  });
  assert.equal(res.retrieval?.mode, 'lexical');
  assert.ok(res.hits.some((h) => h.ref === 'src:lex-1'), `expected src:lex-1 in hits, got ${JSON.stringify(res.hits)}`);
});