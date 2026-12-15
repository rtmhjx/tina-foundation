import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { TinaSelfMem, slimSourceOriginal } from '../src/core.mjs';
import { createSelfMemHttpServer, RemoteTinaSelfMemClient } from '../src/http-server.mjs';
import { createMemoryBaseCompat, foundationSourceId, sourceView } from '../src/memorybase-compat.mjs';
import { SharedGitMem } from '../vendor/shared/src/gitmem-shared.mjs';
import {
  collectAgentSources,
  createBoundedNativeIntake,
  createIntakeState,
  normalizeNativeRecord,
} from '../vendor/intake/src/agent-intake.mjs';

const HTTP_SERVER_PATH = fileURLToPath(new URL('../src/http-server.mjs', import.meta.url));

async function makeTempMem(t, opts = {}) {
  const root = mkdtempSync(join(tmpdir(), 'w316-selfmem-'));
  const dataDir = join(root, 'self-mem');
  const mem = new TinaSelfMem({ dataDir, defaultBotId: 'tina-test', ...opts });
  t.after(async () => {
    try { await mem.close(); } catch {}
    rmSync(root, { recursive: true, force: true });
  });
  await mem.ensureReady('tina-test');
  return { root, dataDir, mem };
}

test('P0 intake: normalizeNativeRecord & createBoundedNativeIntake eliminate rawLineBase64 and nativePart.base64 bloat while preserving dialogue 100%', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'w316-intake-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // 1) Codex record with huge base64 screenshot + encrypted_content + user text
  const fakePngBase64 = 'A'.repeat(120_000);
  const fakeEncrypted = 'E'.repeat(80_000);
  const codexTrace = {
    type: 'response_item',
    timestamp: '2026-12-09T01:00:00.000Z',
    payload: {
      type: 'function_call_output',
      id: 'item-trace-1',
      call_id: 'call_1',
      output: `data:image/png;base64,${fakePngBase64}`,
    },
  };
  const rawTraceLine = JSON.stringify(codexTrace);
  const slimTrace = normalizeNativeRecord(codexTrace, {
    format: 'codex',
    line: 1,
    path: '/tmp/session.jsonl',
    originalLineBase64: Buffer.from(rawTraceLine, 'utf8').toString('base64'),
  });
  const legacyTrace = normalizeNativeRecord(codexTrace, {
    format: 'codex',
    line: 1,
    slimOriginal: false,
    originalLineBase64: Buffer.from(rawTraceLine, 'utf8').toString('base64'),
  });

  assert.equal(slimTrace.rawLineBase64, undefined, 'slim mode must omit rawLineBase64');
  assert.match(slimTrace.rawLineSha256, /^[0-9a-f]{64}$/);
  assert.equal(slimTrace.rawLineBytes, Buffer.byteLength(rawTraceLine, 'utf8'));
  assert.equal(slimTrace.sourcePath, '/tmp/session.jsonl');
  assert.equal(slimTrace.originalRecord.payload.output.omitted, true);
  assert.equal(slimTrace.originalRecord.payload.output.reason, 'base64_data_uri');
  const slimTraceBytes = Buffer.byteLength(JSON.stringify(slimTrace), 'utf8');
  const legacyTraceBytes = Buffer.byteLength(JSON.stringify(legacyTrace), 'utf8');
  assert.ok(slimTraceBytes < legacyTraceBytes * 0.05, `expected >95% reduction, got ${slimTraceBytes} vs ${legacyTraceBytes}`);

  // Reasoning record with encrypted_content + readable summary
  const codexReasoning = {
    type: 'response_item',
    timestamp: '2026-12-09T01:00:02.000Z',
    payload: {
      type: 'reasoning',
      id: 'rsn-1',
      summary: [{ text: 'Check storage duplication before pruning.' }],
      encrypted_content: fakeEncrypted,
    },
  };
  const slimReasoning = normalizeNativeRecord(codexReasoning, {
    format: 'codex',
    line: 2,
    includeReasoning: true,
    originalLineBase64: Buffer.from(JSON.stringify(codexReasoning), 'utf8').toString('base64'),
  });
  assert.equal(slimReasoning.role, 'assistant');
  assert.equal(slimReasoning.reasoning, 'Check storage duplication before pruning.');
  assert.equal(slimReasoning.originalRecord.encrypted_content.omitted, true);
  assert.equal(slimReasoning.originalRecord.encrypted_content.bytes, fakeEncrypted.length);
  assert.equal(JSON.stringify(slimReasoning).includes(fakeEncrypted), false);

  // 2) Oversized non-dialogue trace vs oversized real user dialogue in createBoundedNativeIntake
  const ingested = [];
  const mockSink = {
    async ingestConversation(batch) {
      const ids = [];
      for (const m of batch.messages) {
        ingested.push(m);
        ids.push(`src:${m.id}`);
      }
      return { sourceIds: ids, added: ids.length, jobIds: [] };
    },
  };
  const bounded = createBoundedNativeIntake(mockSink, new Set(), { maxPayloadBytes: 4096 });
  const bigTraceMsg = {
    id: 'trace-giant-1',
    role: 'trace',
    text: '',
    authority: 'native_event_record',
    createdAt: '2026-12-09T01:05:00.000Z',
    sourcePath: '/tmp/codex-giant.jsonl',
    originalRecord: { blob: 'Z'.repeat(20_000) },
  };
  const bigUserText = 'Hello real dialogue! ' + 'X'.repeat(6000);
  const bigUserMsg = {
    id: 'user-giant-1',
    role: 'user',
    text: bigUserText,
    authority: 'source_user_message',
    createdAt: '2026-12-09T01:06:00.000Z',
    sourcePath: '/tmp/codex-giant.jsonl',
    rawLineSha256: 'a'.repeat(64),
    rawLineBytes: 9000,
  };
  const rec = await bounded.ingestConversation({
    sourceSystem: 'codex',
    deviceId: 'dev-1',
    conversationId: 'conv-1',
    messages: [bigTraceMsg, bigUserMsg],
  });
  assert.equal(rec.sourceIds.length, 2);
  assert.equal(ingested.some((m) => m.nativePart !== undefined), false, 'must NOT emit nativePart.base64 chunks');

  const traceSummary = ingested.find((m) => m.id === 'trace-giant-1');
  assert.ok(traceSummary?.oversizedTraceSummary);
  assert.equal(traceSummary.oversizedTraceSummary.format, 'tina-native-trace-summary/1');
  assert.equal(traceSummary.oversizedTraceSummary.sourcePath, '/tmp/codex-giant.jsonl');
  assert.ok(JSON.stringify(traceSummary).length < 1024);

  const userSpans = ingested.filter((m) => m.id.startsWith('user-giant-1:native-text:'));
  assert.equal(userSpans.length, 1);
  assert.equal(userSpans[0].text, bigUserText, 'real user dialogue must remain 100% lossless');

  // 3) End-to-end JSONL collection via collectAgentSources preserves slim mode
  const sessionsDir = join(root, 'codex-sessions');
  const state = createIntakeState(join(root, 'state.sqlite'));
  t.after(() => state.close());
  const jsonlPath = join(sessionsDir, 'rollout-1.jsonl');
  const fs = await import('node:fs');
  fs.mkdirSync(sessionsDir, { recursive: true });
  const lines = [
    JSON.stringify({ type: 'session_meta', timestamp: '2026-12-09T01:00:00Z', payload: { id: 'sess-e2e-1' } }),
    JSON.stringify({ type: 'response_item', timestamp: '2026-12-09T01:00:01Z', payload: { type: 'message', id: 'm1', role: 'user', content: [{ type: 'input_text', text: 'Keep every user word intact.' }] } }),
    rawTraceLine,
  ];
  writeFileSync(jsonlPath, lines.join('\n') + '\n', 'utf8');
  const collected = [];
  const report = await collectAgentSources({
    sources: [{ id: 'codex-test', kind: 'codex', root: sessionsDir, originDeviceId: 'codex-dev', includeReasoning: true }],
    sink: {
      async ingestConversation(batch) {
        collected.push(...batch.messages);
        return { sourceIds: batch.messages.map((m) => m.id), added: batch.messages.length, jobIds: [] };
      },
    },
    state,
  });
  assert.equal(report.errors.length, 0);
  assert.equal(collected.length, 3);
  assert.equal(collected.some((m) => m.rawLineBase64 !== undefined), false);
  assert.equal(collected.find((m) => m.role === 'user')?.text, 'Keep every user word intact.');
});

test('P0 compat: memorybase-compat writes foundation-event-row/slim-1 without row.body and stays 100% compatible with legacy foundation-event-row/1', async (t) => {
  const { mem } = await makeTempMem(t);
  const compatSlim = createMemoryBaseCompat({ mem, instance: 'tina-main', ownerId: 'local-owner' });
  const compatLegacy = createMemoryBaseCompat({ mem, instance: 'tina-main', ownerId: 'local-owner', slimOriginal: false });
  t.after(async () => {
    await compatSlim.close();
    await compatLegacy.close();
  });

  // 1) Legacy record written in foundation-event-row/1 format
  const legacyText = 'Legacy message text ' + 'L'.repeat(4000);
  const legacyRes = await compatLegacy.importConversation({
    sourceSystem: 'codex',
    deviceId: 'dev-old',
    conversationId: 'conv-compat',
    messages: [{ id: 'msg-legacy-1', role: 'user', text: legacyText, createdAt: '2026-12-08T10:00:00.000Z' }],
  });
  assert.equal(legacyRes.added, 1);

  // 2) New slim record written in foundation-event-row/slim-1 format
  const slimText = 'Slim message text ' + 'S'.repeat(4000);
  const slimRes = await compatSlim.importConversation({
    sourceSystem: 'codex',
    deviceId: 'dev-new',
    conversationId: 'conv-compat',
    messages: [{
      id: 'msg-slim-1',
      role: 'assistant',
      text: slimText,
      reasoning: 'Reasoning line preserved',
      createdAt: '2026-12-09T01:10:00.000Z',
      rawLineSha256: 'b'.repeat(64),
      rawLineBytes: 4200,
    }],
  });
  assert.equal(slimRes.added, 1);

  const legacySrcId = foundationSourceId(legacyRes.sourceIds[0], 'tina-main', 'local-owner');
  const slimSrcId = foundationSourceId(slimRes.sourceIds[0], 'tina-main', 'local-owner');
  const legacyStored = await mem.shared.readSource(legacySrcId);
  const slimStored = await mem.shared.readSource(slimSrcId);

  assert.equal(legacyStored.original.format, 'foundation-event-row/1');
  assert.equal(typeof legacyStored.original.row.body, 'string');
  assert.equal(slimStored.original.format, 'foundation-event-row/slim-1');
  assert.equal(slimStored.original.row, undefined, 'slim-1 must not nest row.body');
  assert.equal(slimStored.content, slimText);
  assert.equal(slimStored.reasoning, 'Reasoning line preserved');
  assert.ok(
    Buffer.byteLength(JSON.stringify(slimStored), 'utf8') < Buffer.byteLength(JSON.stringify(legacyStored), 'utf8') * 0.65,
    'slim-1 stored record should eliminate the 1:1 row.body duplication',
  );

  // Both formats readable through compatSlim.readSource() and sourceView()
  const legacyView = await compatSlim.readSource(legacyRes.sourceIds[0]);
  assert.equal(legacyView.text, legacyText);
  assert.equal(legacyView.conversationId, 'conv-compat');
  const slimView = await compatSlim.readSource(slimRes.sourceIds[0]);
  assert.equal(slimView.text, slimText);
  assert.equal(slimView.reasoning, 'Reasoning line preserved');
  assert.equal(slimView.sourceSystem, 'codex');
  assert.equal(sourceView(slimStored).contentHash, slimStored.original.payload_hash);

  // Idempotent replay succeeds for both legacy and slim; conflicting content throws 409 EVENT_CONFLICT
  const replayLegacy = await compatSlim.importConversation({
    sourceSystem: 'codex',
    deviceId: 'dev-old',
    conversationId: 'conv-compat',
    messages: [{ id: 'msg-legacy-1', role: 'user', text: legacyText, createdAt: '2026-12-08T10:00:00.000Z' }],
  });
  assert.equal(replayLegacy.added, 0);
  const replaySlim = await compatSlim.importConversation({
    sourceSystem: 'codex',
    deviceId: 'dev-new',
    conversationId: 'conv-compat',
    messages: [{
      id: 'msg-slim-1',
      role: 'assistant',
      text: slimText,
      reasoning: 'Reasoning line preserved',
      createdAt: '2026-12-09T01:10:00.000Z',
      rawLineSha256: 'b'.repeat(64),
      rawLineBytes: 4200,
    }],
  });
  assert.equal(replaySlim.added, 0);

  await assert.rejects(
    () => compatSlim.importConversation({
      sourceSystem: 'codex',
      deviceId: 'dev-new',
      conversationId: 'conv-compat',
      messages: [{ id: 'msg-slim-1', role: 'assistant', text: 'DIFFERENT TEXT', createdAt: '2026-12-09T01:10:00.000Z' }],
    }),
    (err) => err.code === 'EVENT_CONFLICT' && err.status === 409,
  );
});

test('P0 Cortico live dedup: tool_output, event, and handoff drop 1:1 duplicate payloads while readRef/search remain lossless', async (t) => {
  const { mem } = await makeTempMem(t);

  const bigToolOut = '{"ok":true,"output":"' + 'TOOL_LINE_DATA_'.repeat(1500) + '"}';
  await mem.ingestSource({
    sourceId: 'context:tool-out-1',
    agentId: 'tina-main',
    sessionId: 'main',
    channel: 'cortico',
    kind: 'context',
    role: 'function_call_output',
    content: bigToolOut,
    createdAt: '2026-12-09T02:00:00.000Z',
    original: {
      version: 1,
      context: { ts: '2026-12-09T02:00:00.000Z' },
      item: { type: 'function_call_output', id: 'fco_1', call_id: 'call_abc', status: 'completed', output: bigToolOut },
    },
  });

  const eventText = '[手机输入] ' + 'EVENT_BODY_'.repeat(600);
  await mem.ingestSource({
    sourceId: 'event:ev-1',
    agentId: 'tina-main',
    sessionId: 'main',
    channel: 'cortico',
    kind: 'event',
    role: 'external',
    content: eventText,
    createdAt: '2026-12-09T02:01:00.000Z',
    original: { source: 'coodock', cursor: 42, origin: 'external', ts: '2026-12-09T02:01:00.000Z', text: eventText },
  });

  const handoffRefs = Array.from({ length: 200 }, (_, i) => `src:context:${String(i).padStart(64, '0')}`);
  await mem.ingestSource({
    sourceId: 'handoff:ho-1',
    agentId: 'tina-main',
    sessionId: 'main',
    channel: 'cortico',
    kind: 'handoff',
    role: 'user',
    content: '刚收拢的上一窗口对话脉络：关键主题 W316_HANDOFF_MARKER',
    createdAt: '2026-12-09T02:02:00.000Z',
    derived: true,
    transitional: true,
    derivedFrom: handoffRefs,
    original: { method: 'cortico-handoff', operationId: 'op-1', expectedWindow: 5, nextWindow: 6, refs: handoffRefs },
  });

  const storedTool = await mem.shared.readSource('context:tool-out-1');
  assert.equal(storedTool.content, bigToolOut);
  assert.equal(storedTool.original.item.output, undefined, 'duplicate original.item.output must be stripped');
  assert.equal(storedTool.original.item.call_id, 'call_abc', 'call_id must be preserved for receipt pairing');
  assert.equal(storedTool.original.item.outputChars, bigToolOut.length);
  assert.match(storedTool.original.item.outputDigest, /^[0-9a-f]{64}$/);

  const storedEvent = await mem.shared.readSource('event:ev-1');
  assert.equal(storedEvent.content, eventText);
  assert.equal(storedEvent.original.text, undefined, 'duplicate original.text must be stripped');
  assert.equal(storedEvent.original.textChars, eventText.length);
  assert.equal(storedEvent.original.cursor, 42);

  const storedHandoff = await mem.shared.readSource('handoff:ho-1');
  assert.deepEqual(storedHandoff.derivedFrom, handoffRefs);
  assert.equal(storedHandoff.original.refs, undefined, 'duplicate original.refs must be stripped');
  assert.equal(storedHandoff.original.refsCount, handoffRefs.length);

  // Verify readRef & search return full lossless content & derivedFrom
  const readTool = await mem.readRef('src:context:tool-out-1', { includeNeighbors: 0, includeOriginal: true });
  assert.equal(readTool.content, bigToolOut);
  assert.equal(readTool.original.item.call_id, 'call_abc');

  const readHandoff = await mem.readRef('src:handoff:ho-1', { includeNeighbors: 0 });
  assert.deepEqual(readHandoff.derivedFrom, handoffRefs);
  assert.match(readHandoff.content, /W316_HANDOFF_MARKER/);

  const searchHit = await mem.search({ query: 'W316_HANDOFF_MARKER', scope: 'raw' });
  assert.ok(searchHit.hits.some((h) => h.ref === 'src:handoff:ho-1'));

  // Helper sanity: non-matching text is NOT stripped
  const kept = slimSourceOriginal({ kind: 'event', content: 'A', original: { text: 'B' } });
  assert.equal(kept.text, 'B');
});

test('P1 sharedSourcesDb: single-host mode avoids replica/sources.sqlite, short-circuits _rawSync, keeps FTS/read/write/close green, and preserves default dual-db mode', async (t) => {
  // 1) sharedSourcesDb: true
  const rootShared = mkdtempSync(join(tmpdir(), 'w316-shared-'));
  t.after(() => rmSync(rootShared, { recursive: true, force: true }));
  const authDir = join(rootShared, 'authority');
  const devDir = join(rootShared, 'replica');

  const memShared = new TinaSelfMem({
    authorityDir: authDir,
    deviceDir: devDir,
    defaultBotId: 'tina-single',
    sharedSourcesDb: true,
  });
  t.after(async () => { try { await memShared.close(); } catch {} });
  await memShared.ensureReady('tina-single');

  assert.equal(memShared.sharedSourcesDb, true);
  assert.equal(memShared.shared.raw, memShared.shared.authorityRaw);
  assert.equal(existsSync(join(authDir, 'sources.sqlite')), true);
  assert.equal(existsSync(join(devDir, 'sources.sqlite')), false, 'replica/sources.sqlite must NOT be created in sharedSourcesDb mode');

  const ingestRes = await memShared.ingestSource({
    sourceId: 'conversation:shared-1',
    agentId: 'tina-single',
    sessionId: 'sess-1',
    channel: 'cortico',
    role: 'user',
    content: 'Single host shared sources unique token W316_SHARED_OK',
    createdAt: '2026-12-09T03:00:00.000Z',
  });
  assert.equal(ingestRes.inserted, true);

  const syncRes = await memShared.shared.syncSources();
  assert.deepEqual(syncRes, { uploaded: 0, downloaded: 0 });

  const [readBack, searchRes] = await Promise.all([
    memShared.readRef('src:conversation:shared-1', { includeNeighbors: 0 }),
    memShared.search({ query: 'W316_SHARED_OK', scope: 'raw' }),
  ]);
  assert.equal(readBack.content, 'Single host shared sources unique token W316_SHARED_OK');
  assert.equal(searchRes.hits.length, 1);
  assert.equal(existsSync(join(devDir, 'sources.sqlite')), false, 'replica/sources.sqlite must still not exist after writes/syncs');

  await memShared.close();
  assert.equal(memShared.closed, true);
  assert.equal(memShared.shared.closed, true);

  // 2) Default dual-db mode (sharedSourcesDb: false) stays 100% backward compatible
  const rootDual = mkdtempSync(join(tmpdir(), 'w316-dual-'));
  t.after(() => rmSync(rootDual, { recursive: true, force: true }));
  const dualAuth = join(rootDual, 'authority');
  const dualDev = join(rootDual, 'replica');
  const memDual = new TinaSelfMem({ authorityDir: dualAuth, deviceDir: dualDev, defaultBotId: 'tina-dual', sharedSourcesDb: false });
  t.after(async () => { try { await memDual.close(); } catch {} });
  await memDual.ensureReady('tina-dual');
  await memDual.ingestSource({
    sourceId: 'conversation:dual-1',
    agentId: 'tina-dual',
    sessionId: 'sess-2',
    channel: 'cortico',
    role: 'user',
    content: 'Dual db mode check',
    createdAt: '2026-12-09T03:05:00.000Z',
  });
  assert.equal(existsSync(join(dualAuth, 'sources.sqlite')), true);
  assert.equal(existsSync(join(dualDev, 'sources.sqlite')), true);
  assert.notEqual(memDual.shared.raw, memDual.shared.authorityRaw);
  await memDual.close();

  // 3) Environment variable TINA_SELF_MEM_SHARED_SOURCES=1 fallback
  const prevEnv = process.env.TINA_SELF_MEM_SHARED_SOURCES;
  process.env.TINA_SELF_MEM_SHARED_SOURCES = '1';
  try {
    const rootEnv = mkdtempSync(join(tmpdir(), 'w316-env-'));
    t.after(() => rmSync(rootEnv, { recursive: true, force: true }));
    const memEnv = new TinaSelfMem({ dataDir: join(rootEnv, 'sm'), defaultBotId: 'tina-env' });
    t.after(async () => { try { await memEnv.close(); } catch {} });
    await memEnv.ensureReady('tina-env');
    assert.equal(memEnv.sharedSourcesDb, true);
    assert.equal(existsSync(join(rootEnv, 'sm', 'replica', 'sources.sqlite')), false);
    await memEnv.close();
  } finally {
    if (prevEnv === undefined) delete process.env.TINA_SELF_MEM_SHARED_SOURCES;
    else process.env.TINA_SELF_MEM_SHARED_SOURCES = prevEnv;
  }
});

test('P1 HTTP server & CLI --shared-sources: end-to-end ingest, search, /v1/health, and zero replica/sources.sqlite', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'w316-http-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const authDir = join(root, 'authority');
  const devDir = join(root, 'replica');

  // Direct API check
  const srv = createSelfMemHttpServer({ authorityDir: authDir, deviceDir: devDir, sharedSourcesDb: true, token: 'w316-tok' });
  t.after(async () => { await srv.close(); });
  const { url } = await srv.listen(0, '127.0.0.1');
  const client = new RemoteTinaSelfMemClient({ baseUrl: url, token: 'w316-tok' });

  const health = await client.health();
  assert.equal(health.ok, true);
  await client.ingestSource({
    sourceId: 'conversation:http-shared-1',
    agentId: 'http-bot',
    sessionId: 's-http',
    channel: 'cortico',
    role: 'user',
    content: 'HTTP sharedSourcesDb verified W316_HTTP_MARKER',
    createdAt: '2026-12-09T03:10:00.000Z',
  });
  const sr = await client.search({ query: 'W316_HTTP_MARKER', scope: 'raw' });
  assert.equal(sr.hits.length, 1);
  assert.equal(existsSync(join(authDir, 'sources.sqlite')), true);
  assert.equal(existsSync(join(devDir, 'sources.sqlite')), false);
  await srv.close();

  // Real CLI --shared-sources check
  const cliRoot = mkdtempSync(join(tmpdir(), 'w316-cli-'));
  t.after(() => rmSync(cliRoot, { recursive: true, force: true }));
  const cliAuth = join(cliRoot, 'authority');
  const cliDev = join(cliRoot, 'replica');
  const child = spawn(
    process.execPath,
    [HTTP_SERVER_PATH, '--authority-dir', cliAuth, '--device-dir', cliDev, '--host', '127.0.0.1', '--port', '0', '--shared-sources'],
    { env: { ...process.env, TINA_SELF_MEM_TOKEN: '' }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  t.after(() => { try { child.kill('SIGTERM'); } catch {} });

  const listenUrl = await new Promise((resolveUrl, rejectUrl) => {
    let out = '';
    let err = '';
    const timer = setTimeout(() => rejectUrl(new Error(`CLI startup timeout: ${out} ${err}`)), 10_000);
    child.stdout.on('data', (chunk) => {
      out += chunk.toString('utf8');
      const m = /listening on (http:\/\/[^\s]+)/.exec(out);
      if (m) { clearTimeout(timer); resolveUrl(m[1]); }
    });
    child.stderr.on('data', (chunk) => { err += chunk.toString('utf8'); });
    child.on('exit', (code) => { clearTimeout(timer); rejectUrl(new Error(`CLI exited early (${code}): ${err}`)); });
  });

  const cliClient = new RemoteTinaSelfMemClient({ baseUrl: listenUrl });
  const cliHealth = await cliClient.health();
  assert.equal(cliHealth.ok, true);
  await cliClient.ingestSource({
    sourceId: 'conversation:cli-shared-1',
    agentId: 'cli-bot',
    sessionId: 's-cli',
    channel: 'cortico',
    role: 'user',
    content: 'CLI --shared-sources verified',
    createdAt: '2026-12-09T03:15:00.000Z',
  });
  assert.equal(existsSync(join(cliAuth, 'sources.sqlite')), true);
  assert.equal(existsSync(join(cliDev, 'sources.sqlite')), false, 'CLI --shared-sources must not create replica/sources.sqlite');
  child.kill('SIGTERM');
  await new Promise((r) => child.once('exit', r));
});
