import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { TinaSelfMem } from '../src/core.mjs';
import { createSelfMemHttpServer, RemoteTinaSelfMemClient } from '../src/http-server.mjs';
import { CaptureJournal } from '../vendor/capture/journal.mjs';

import { TinaSelfMemPersona } from '../src/cortico-bot.mjs';

const AGENT = 'tina-p1w2';
const sha = (s) => createHash('sha256').update(s).digest('hex');
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
const tracked = (dir, prefix) => git(dir, 'ls-tree', '-r', '--name-only', 'HEAD', '--', prefix).split('\n').filter(Boolean);

async function makeMem(t, opts = {}) {
  const root = mkdtempSync(join(tmpdir(), 'w446-p1w2-'));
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

function withGitCounter(t, work) {
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const shimDir = mkdtempSync(join(tmpdir(), 'w446-git-shim-'));
  const logFile = join(shimDir, 'git-calls.log');
  const shimPath = join(shimDir, 'git');
  writeFileSync(shimPath, `#!/bin/sh\nprintf '%s\n' "$*" >> "${logFile}"\nexec "${realGit}" "$@"\n`, 'utf8');
  chmodSync(shimPath, 0o755);
  const prevPath = process.env.PATH;
  process.env.PATH = `${shimDir}:${prevPath}`;
  const cleanup = () => {
    process.env.PATH = prevPath;
    rmSync(shimDir, { recursive: true, force: true });
  };
  t.after(cleanup);
  const reset = () => writeFileSync(logFile, '', 'utf8');
  const readCalls = () => {
    try { return readFileSync(logFile, 'utf8').split('\n').filter(Boolean); }
    catch { return []; }
  };
  return work({ reset, readCalls, cleanup });
}

test('P1-5: receipts move to commit trailers + SQLite index, cold rebuild works, legacy .operations stay compatible, and lookupSelfCanvasOperation replays', async (t) => {
  const { dataDir, mem } = await makeMem(t);
  const authority = mem.authorityDir;

  // 1. New write puts receipt in commit message trailer, zero files in .operations/
  const w1 = await mem.shared.writeBotEntry({ botId: AGENT, operationId: 'op-trailer-1', content: '# 小账本 v1\n' });
  assert.equal(w1.replayed, false);
  assert.deepEqual(tracked(authority, '.operations/'), [], 'no .operations files created on new writes');
  const rawMsg = git(authority, 'log', '-1', '--format=%B', w1.commitId);
  assert.match(rawMsg, /^Operation-Id: op-trailer-1$/m);
  assert.match(rawMsg, /^Operation-Receipt: \{.+\}$/m);

  // Replay hits SQLite directly
  const w1Replay = await mem.shared.writeBotEntry({ botId: AGENT, operationId: 'op-trailer-1', content: '# 小账本 v1\n' });
  assert.equal(w1Replay.replayed, true);
  assert.equal(w1Replay.commitId, w1.commitId);
  await assert.rejects(
    mem.shared.writeBotEntry({ botId: AGENT, operationId: 'op-trailer-1', content: '# 小账本 tampered\n' }),
    { code: 'OPERATION_CONFLICT' },
  );
  await assert.rejects(
    mem.shared.writeBotEntry({ botId: AGENT, operationId: 'op-bad\nOperation-Id: spoof', content: '# bad\n' }),
    { code: 'INVALID_ID' },
  );
  // 2. Self-canvas write + lookupSelfCanvasOperation
  const canvasDoc = await mem.shared.readSelfCanvas();
  const canvasCmd = { action: 'promote', heading: '测试', newText: 'P1-5 线索' };
  const c1 = await mem.shared.writeSelfCanvas({
    botId: AGENT,
    operationId: 'op-canvas-1',
    baseRev: canvasDoc.rev,
    command: canvasCmd,
    content: `${canvasDoc.content}\n## 测试\n- P1-5 线索\n`,
    message: '[promote] test p1-5',
    result: { action: 'promote' },
  });
  assert.equal(c1.replayed, false);
  const looked = await mem.shared.lookupSelfCanvasOperation({ botId: AGENT, operationId: 'op-canvas-1', command: canvasCmd });
  assert.equal(looked.replayed, true);
  assert.equal(looked.commitId, c1.commitId);
  await assert.rejects(
    mem.shared.lookupSelfCanvasOperation({ botId: AGENT, operationId: 'op-canvas-1', command: { action: 'promote', heading: 'other' } }),
    { code: 'OPERATION_CONFLICT' },
  );

  // 3. Seed legacy flat and 256-sharded .operations/ receipts directly in git, then delete coordination DB for cold rebuild
  await mem.close();
  const flatOp = 'legacy-flat-op-1';
  const shardedOp = 'legacy-sharded-op-1';
  const flatDigest = sha(JSON.stringify({ botId: AGENT, content: '# legacy flat\n', kind: 'bot' }));
  const shardedDigest = sha(JSON.stringify({ botId: AGENT, content: '# legacy sharded\n', kind: 'bot' }));
  const shardedHash = sha(shardedOp);
  mkdirSync(join(authority, '.operations', shardedHash.slice(0, 2)), { recursive: true });
  writeFileSync(
    join(authority, '.operations', `${sha(flatOp)}.json`),
    JSON.stringify({ botId: AGENT, operationId: flatOp, digest: flatDigest, kind: 'bot', id: AGENT, status: 'normal' }) + '\n',
  );
  writeFileSync(
    join(authority, '.operations', shardedHash.slice(0, 2), `${shardedHash.slice(2)}.json`),
    JSON.stringify({ botId: AGENT, operationId: shardedOp, digest: shardedDigest, kind: 'bot', id: AGENT, status: 'normal' }) + '\n',
  );
  git(authority, 'add', '-A');
  git(authority, '-c', 'user.name=seed', '-c', 'user.email=seed@local.invalid', 'commit', '-q', '-m', 'seed legacy receipts');
  rmSync(join(authority, '.gitmem-coordination.sqlite'), { force: true });
  rmSync(join(authority, '.gitmem-coordination.sqlite-wal'), { force: true });
  rmSync(join(authority, '.gitmem-coordination.sqlite-shm'), { force: true });

  // 4. Reopen -> cold rebuild from git trailers + legacy .operations/
  const mem2 = new TinaSelfMem({ dataDir, defaultBotId: AGENT, agentId: AGENT, sharedSourcesDb: true });
  t.after(async () => { try { await mem2.close(); } catch {} });
  await mem2.ensureReady(AGENT);

  const coldTrailerReplay = await mem2.shared.writeBotEntry({ botId: AGENT, operationId: 'op-trailer-1', content: '# 小账本 v1\n' });
  assert.equal(coldTrailerReplay.replayed, true);
  assert.equal(coldTrailerReplay.commitId, w1.commitId);
  await assert.rejects(
    mem2.shared.writeBotEntry({ botId: AGENT, operationId: 'op-trailer-1', content: 'mismatch' }),
    { code: 'OPERATION_CONFLICT' },
  );

  const coldCanvasLookup = await mem2.shared.lookupSelfCanvasOperation({ botId: AGENT, operationId: 'op-canvas-1', command: canvasCmd });
  assert.equal(coldCanvasLookup.replayed, true);
  assert.equal(coldCanvasLookup.commitId, c1.commitId);

  const coldFlatReplay = await mem2.shared.writeBotEntry({ botId: AGENT, operationId: flatOp, content: '# legacy flat\n' });
  assert.equal(coldFlatReplay.replayed, true);
  await assert.rejects(
    mem2.shared.writeBotEntry({ botId: AGENT, operationId: flatOp, content: 'wrong' }),
    { code: 'OPERATION_CONFLICT' },
  );

  const coldShardedReplay = await mem2.shared.writeBotEntry({ botId: AGENT, operationId: shardedOp, content: '# legacy sharded\n' });
  assert.equal(coldShardedReplay.replayed, true);
  await assert.rejects(
    mem2.shared.writeBotEntry({ botId: AGENT, operationId: shardedOp, content: 'wrong' }),
    { code: 'OPERATION_CONFLICT' },
  );
});

test('P1-5 subprocess & scale benchmark: steady-state git subprocesses <= 8, SQLite hit uses 0 git calls, 64k history p50 < 200ms', async (t) => {
  const { mem } = await makeMem(t);
  // Warm up registration & receipt index
  await mem.patchLedger({ agentId: AGENT, mode: 'set', section: '预热', newText: '- warmup' });

  await withGitCounter(t, async ({ reset, readCalls, cleanup }) => {
    // 1. Steady-state writeBotEntry <= 8 git subprocesses (expected 7)
    reset();
    const botReceipt = await mem.shared.writeBotEntry({ botId: AGENT, operationId: 'op-count-1', content: '# count 1\n' });
    const writeBotCalls = readCalls();
    assert.ok(writeBotCalls.length <= 8, `expected writeBotEntry <= 8 git calls, got ${writeBotCalls.length}: ${writeBotCalls.join(' | ')}`);

    // 2. Replay hit from SQLite uses 0 git subprocesses
    reset();
    const replay = await mem.shared.writeBotEntry({ botId: AGENT, operationId: 'op-count-1', content: '# count 1\n' });
    assert.equal(replay.replayed, true);
    assert.equal(replay.commitId, botReceipt.commitId);
    assert.equal(readCalls().length, 0, 'SQLite receipt replay must invoke 0 git subprocesses');

    // 3. Steady-state patchLedger(set) <= 8 git subprocesses
    reset();
    const ledgerReceipt = await mem.patchLedger({ agentId: AGENT, mode: 'set', section: '进度', newText: '- step 1' });
    assert.equal(ledgerReceipt.changed, true);
    const patchLedgerCalls = readCalls();
    assert.ok(patchLedgerCalls.length <= 8, `expected patchLedger(set) <= 8 git calls, got ${patchLedgerCalls.length}: ${patchLedgerCalls.join(' | ')}`);

    cleanup();
  });

  // 4. Scale benchmark: inject 64,000 historical rows into operation_receipts, run 30 real writes, assert p50 < 200ms
  const coord = mem.shared.coordinator;
  const ins = coord.prepare(`
    INSERT OR IGNORE INTO operation_receipts(operation_id,commit_id,bot_id,kind,target_id,digest,receipt_json,created_at)
    VALUES (?,?,?,?,?,?,?,?)
  `);
  coord.exec('BEGIN IMMEDIATE');
  try {
    for (let i = 0; i < 64000; i++) {
      const op = `hist-op-${i}`;
      ins.run(op, 'a'.repeat(40), AGENT, 'bot', AGENT, 'b'.repeat(64), `{"operationId":"${op}"}`, '2026-12-01T00:00:00.000Z');
    }
    coord.exec('COMMIT');
  } catch (err) {
    try { coord.exec('ROLLBACK'); } catch {}
    throw err;
  }
  assert.ok(coord.prepare('SELECT COUNT(*) AS n FROM operation_receipts').get().n >= 64000);

  const latencies = [];
  for (let i = 0; i < 30; i++) {
    const t0 = performance.now();
    await mem.patchLedger({ agentId: AGENT, mode: 'set', section: '规模压测', newText: `- round ${i}` });
    latencies.push(performance.now() - t0);
  }
  latencies.sort((a, b) => a - b);
  const p50 = latencies[Math.floor(latencies.length * 0.5)];
  assert.ok(p50 < 200, `expected p50 < 200ms under 64k receipts, got ${p50.toFixed(1)}ms`);
});

test('P1-7 ingestSources: batch of 100 triggers 1 _syncDerivedIndex (direct + HTTP), preserves idempotency and conflict checks', async (t) => {
  const { mem } = await makeMem(t);

  // Empty batch fast-path: 0 syncs
  let syncCalls = 0;
  const origSync = mem._syncDerivedIndex.bind(mem);
  mem._syncDerivedIndex = async (...args) => { syncCalls++; return origSync(...args); };

  const emptyRes = await mem.ingestSources([]);
  assert.deepEqual(emptyRes, { count: 0, inserted: 0, receipts: [] });
  assert.equal(syncCalls, 0);

  // Direct batch of 100 -> exactly 1 _syncDerivedIndex
  const batch100 = Array.from({ length: 100 }, (_, i) => ({
    sourceId: `conversation:batch-direct-${i}`,
    agentId: AGENT,
    sessionId: 's-batch',
    channel: 'cortico',
    role: 'user',
    content: `批量直连测试条目 #${i}`,
    createdAt: new Date(Date.UTC(2026, 11, 11, 1, 0, i)).toISOString(),
  }));
  const directRes = await mem.ingestSources(batch100);
  assert.equal(directRes.count, 100);
  assert.equal(directRes.inserted, 100);
  assert.equal(directRes.receipts.length, 100);
  assert.equal(syncCalls, 1, '100-item ingestSources must trigger _syncDerivedIndex exactly once');

  // Idempotent duplicate replay + conflict detection
  const dupRes = await mem.ingestSources(batch100.slice(0, 5));
  assert.equal(dupRes.count, 5);
  assert.equal(dupRes.inserted, 0);
  assert.ok(dupRes.receipts.every((r) => r.inserted === false));

  await assert.rejects(
    mem.ingestSources([
      { ...batch100[0], content: 'tampered content causing conflict' },
    ]),
    { code: 'SOURCE_CONFLICT' },
  );

  // HTTP server + RemoteTinaSelfMemClient batch of 100 -> 1 _syncDerivedIndex
  const srv = createSelfMemHttpServer({ mem, token: 'p17-token' });
  t.after(async () => { await srv.close(); });
  const { url } = await srv.listen(0, '127.0.0.1');
  const client = new RemoteTinaSelfMemClient({ baseUrl: url, token: 'p17-token' });

  syncCalls = 0;
  const httpBatch100 = Array.from({ length: 100 }, (_, i) => ({
    sourceId: `conversation:batch-http-${i}`,
    agentId: AGENT,
    sessionId: 's-http-batch',
    channel: 'cortico',
    role: 'user',
    content: `批量HTTP测试条目 #${i}`,
    createdAt: new Date(Date.UTC(2026, 11, 11, 2, 0, i)).toISOString(),
  }));
  const httpRes = await client.ingestSources(httpBatch100);
  assert.equal(httpRes.count, 100);
  assert.equal(httpRes.inserted, 100);
  assert.equal(syncCalls, 1, 'HTTP ingestSources of 100 items must trigger _syncDerivedIndex exactly once');

  // HTTP client auto-chunks large batches to stay under body limits
  syncCalls = 0;
  const bigChunkBatch = Array.from({ length: 12 }, (_, i) => ({
    sourceId: `conversation:batch-http-chunk-${i}`,
    agentId: AGENT,
    sessionId: 's-http-chunk',
    channel: 'cortico',
    role: 'user',
    content: `chunk-${i}-` + 'x'.repeat(20_000),
    createdAt: new Date(Date.UTC(2026, 11, 11, 3, 0, i)).toISOString(),
  }));
  const chunkedRes = await client.ingestSources(bigChunkBatch, { maxBatchBytes: 90_000, maxBatchItems: 10 });
  assert.equal(chunkedRes.count, 12);
  assert.equal(chunkedRes.inserted, 12);
  assert.equal(chunkedRes.receipts.length, 12);
  assert.ok(syncCalls >= 2, `expected chunked HTTP calls to trigger >=2 syncs, got ${syncCalls}`);
});

test('P1-7 CaptureJournal & Persona.flush: zero capture-time meta growth, legacy migration, controlled pruneReplicated, and fast flush < 15ms', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'w446-journal-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // 1. Legacy journal migration (pre-P1-7 schema without captured_at / replicated_at)
  const legacyDbPath = join(root, 'legacy-capture.sqlite');
  const rawDb = new DatabaseSync(legacyDbPath);
  rawDb.exec(`
    CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE captures(source_id TEXT PRIMARY KEY,payload TEXT NOT NULL,digest TEXT NOT NULL);
    CREATE TABLE replicated(source_id TEXT PRIMARY KEY,head TEXT NOT NULL);
    CREATE TABLE prefixes(session_id TEXT PRIMARY KEY,payload TEXT NOT NULL);
    CREATE TABLE blobs(handle TEXT PRIMARY KEY,mime TEXT NOT NULL,data BLOB NOT NULL);
    INSERT INTO meta VALUES ('instance', 'legacy-inst');
    INSERT INTO meta VALUES ('capture-time:conversation:old-1', '2026-11-01T00:00:00.000Z');
    INSERT INTO captures VALUES ('conversation:old-1', '{"sourceId":"conversation:old-1","content":"old"}', 'd1');
    INSERT INTO replicated VALUES ('conversation:old-1', 'head-old');
  `);
  rawDb.close();

  const legacyJournal = new CaptureJournal(legacyDbPath);
  t.after(() => { try { legacyJournal.close(); } catch {} });
  assert.equal(legacyJournal.captureTime('conversation:old-1'), '2026-11-01T00:00:00.000Z');

  // Direct DELETE still fails immutable capture trigger
  assert.throws(() => legacyJournal.db.exec("DELETE FROM captures WHERE source_id='conversation:old-1'"), /immutable capture/);

  // Capture 50 new records -> zero new capture-time:* keys in meta
  const metaBefore = legacyJournal.db.prepare("SELECT COUNT(*) AS n FROM meta WHERE key LIKE 'capture-time:%'").get().n;
  const refs = [];
  for (let i = 0; i < 50; i++) {
    refs.push(legacyJournal.capture({
      kind: 'conversation',
      sessionId: 's-cap',
      key: `k-${i}`,
      raw: { ts: new Date(Date.UTC(2026, 11, 10, 0, 0, i)).toISOString(), text: `msg ${i}` },
      content: `msg ${i}`,
    }));
  }
  const metaAfter = legacyJournal.db.prepare("SELECT COUNT(*) AS n FROM meta WHERE key LIKE 'capture-time:%'").get().n;
  assert.equal(metaAfter, metaBefore, 'capturing 50 records must add 0 capture-time:* rows to meta');
  assert.equal(legacyJournal.captureTime(refs[0]), '2026-12-10T00:00:00.000Z');
  assert.equal(legacyJournal.rows(true)[0].capturedAt, '2026-12-10T00:00:00.000Z');

  // Acknowledge first 25 records, leave last 25 pending; pruneReplicated removes old replicated (old-1) and keeps un-replicated & recent
  const pendingRows = legacyJournal.rows(true);
  legacyJournal.acknowledge(pendingRows.slice(0, 25), 'synced');
  const pruned = legacyJournal.pruneReplicated({ retentionDays: 14, nowMs: Date.parse('2026-12-12T00:00:00.000Z') });
  assert.equal(pruned.pruned, 1, 'only old replicated record (2026-11-01) pruned');
  assert.equal(pruned.remainingCaptures, 50);
  assert.equal(legacyJournal.meta('capture-time:conversation:old-1'), null, 'legacy meta cleaned up on prune');
  // Immutable trigger restored after prune
  assert.throws(() => legacyJournal.db.exec('DELETE FROM captures'), /immutable capture/);

  // 2. Persona.flush({ onlyPending: true }) uses ingestSources, skips stats(), and finishes in < 15ms
  const { mem } = await makeMem(t);
  const personaRoot = join(root, 'persona');
  const persona = new TinaSelfMemPersona({
    rootDir: personaRoot,
    dataDir: join(personaRoot, 'data'),
    memoryDir: join(personaRoot, 'memory'),
    config: { selfMem: { agentId: AGENT } },
  }, [], { mem });
  t.after(() => { try { persona.journal.close(); } catch {} });

  let statsCalls = 0;
  const origStats = mem.stats.bind(mem);
  mem.stats = async (...args) => { statsCalls++; return origStats(...args); };

  // Warm up once
  persona.captureOriginal({ kind: 'conversation', sessionId: 's-fl', key: 'warm', raw: { ts: '2026-12-12T00:00:00.000Z' }, content: 'warmup' });
  await persona.flush({ onlyPending: true });
  assert.equal(statsCalls, 0, 'flush must not call mem.stats()');

  // Measure steady-state flush({ onlyPending: true }) with a realistic turn batch
  const flushTimes = [];
  for (let round = 0; round < 5; round++) {
    for (let j = 0; j < 3; j++) {
      persona.captureOriginal({
        kind: 'conversation',
        sessionId: 's-fl',
        key: `r${round}-${j}`,
        raw: { ts: new Date(Date.UTC(2026, 11, 12, 0, round, j)).toISOString() },
        content: `flush perf round ${round} msg ${j}`,
      });
    }
    const t0 = performance.now();
    await persona.flush({ onlyPending: true });
    flushTimes.push(performance.now() - t0);
  }
  assert.equal(statsCalls, 0, 'flush must never call mem.stats()');
  flushTimes.sort((a, b) => a - b);
  const medianFlushMs = flushTimes[Math.floor(flushTimes.length / 2)];
  assert.ok(medianFlushMs < 15, `expected flush({ onlyPending: true }) < 15ms, got median=${medianFlushMs.toFixed(2)}ms (${flushTimes.map((x) => x.toFixed(1)).join(', ')})`);
  assert.equal(persona.journal.db.prepare("SELECT COUNT(*) AS n FROM meta WHERE key LIKE 'capture-time:%'").get().n, 0);
});
