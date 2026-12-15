import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  TinaSelfMem,
  gitShowFileAsync,
  gitLogFileAsync,
} from '../src/core.mjs';
import { createSelfMemToolkit } from '../src/tools.mjs';
import {
  createSelfMemHttpServer,
  RemoteTinaSelfMemClient,
  isBearerAuthorized,
  isLoopbackHost,
} from '../src/http-server.mjs';

const HTTP_SERVER_BIN = fileURLToPath(new URL('../src/http-server.mjs', import.meta.url));

async function makeFixture(t, opts = {}) {
  const root = mkdtempSync(join(tmpdir(), 'w311-selfmem-'));
  const dataDir = join(root, 'data');
  const mem = new TinaSelfMem({ dataDir, ...opts });
  await mem.readSelfRaw();
  const toolkit = createSelfMemToolkit(mem, { agentId: 'w311-agent' });
  t.after(async () => {
    try { await mem.close(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
  return { root, dataDir, mem, toolkit };
}

async function rawJson(url, { method = 'GET', headers = {}, body } = {}) {
  const reqHeaders = { accept: 'application/json', ...headers };
  if (body !== undefined && !reqHeaders['content-type']) {
    reqHeaders['content-type'] = 'application/json';
  }
  const res = await fetch(url, {
    method,
    headers: reqHeaders,
    body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  });
  const data = await res.json();
  return { status: res.status, data };
}

test('timingSafeEqual Bearer auth: helper + HTTP server responses across missing/wrong-len/same-len/non-Bearer headers', async (t) => {
  const secret = 's3cr3t-token-2026-w311';

  // Pure helper unit assertions
  assert.equal(isBearerAuthorized(undefined, ''), true, 'empty expected token allows requests');
  assert.equal(isBearerAuthorized(`Bearer ${secret}`, secret), true);
  assert.equal(isBearerAuthorized(`bearer   ${secret}  `, secret), true);
  assert.equal(isBearerAuthorized(undefined, secret), false);
  assert.equal(isBearerAuthorized('', secret), false);
  assert.equal(isBearerAuthorized('Bearer short', secret), false, 'different length must return false without RangeError');
  assert.equal(isBearerAuthorized('Bearer ' + 'x'.repeat(256), secret), false, 'longer token must not throw');
  assert.equal(isBearerAuthorized('Bearer s3cr3t-token-2026-w312', secret), false, 'same length wrong token');
  assert.equal(isBearerAuthorized(`Basic ${secret}`, secret), false, 'non-Bearer scheme rejected');
  assert.equal(isBearerAuthorized(`Bearer ${secret} extra`, secret), false, 'trailing tokens rejected');

  // Live HTTP server integration
  const { mem } = await makeFixture(t);
  const srv = createSelfMemHttpServer({ mem, token: secret });
  t.after(async () => { await srv.close(); });
  const { url } = await srv.listen(0, '127.0.0.1');

  const okRes = await rawJson(`${url}/v1/health`, { headers: { authorization: `Bearer ${secret}` } });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.data.ok, true);

  const noHeader = await rawJson(`${url}/v1/health`);
  assert.equal(noHeader.status, 401);
  assert.equal(noHeader.data.error, 'UNAUTHORIZED');

  const wrongLen = await rawJson(`${url}/v1/health`, { headers: { authorization: 'Bearer tiny' } });
  assert.equal(wrongLen.status, 401);

  const sameLenWrong = await rawJson(`${url}/v1/health`, { headers: { authorization: 'Bearer s3cr3t-token-2026-w310' } });
  assert.equal(sameLenWrong.status, 401);

  const nonBearer = await rawJson(`${url}/v1/health`, { headers: { authorization: `Token ${secret}` } });
  assert.equal(nonBearer.status, 401);
});

test('non-loopback fail-closed binding: 0.0.0.0 without token throws INSECURE_REMOTE_BIND; token/allowInsecureRemote/loopback succeed + CLI entry check', async (t) => {
  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('127.0.1.1'), true);
  assert.equal(isLoopbackHost('127.255.255.254'), true);
  assert.equal(isLoopbackHost('localhost'), true);
  assert.equal(isLoopbackHost('LOCALHOST'), true);
  assert.equal(isLoopbackHost('::1'), true);
  assert.equal(isLoopbackHost('[::1]'), true);
  assert.equal(isLoopbackHost('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackHost('0.0.0.0'), false);
  assert.equal(isLoopbackHost('::'), false);
  assert.equal(isLoopbackHost('192.168.1.10'), false);
  assert.equal(isLoopbackHost('127.999.0.1'), false);
  assert.equal(isLoopbackHost(''), false);

  const { mem, root } = await makeFixture(t);

  // 1) 0.0.0.0 without token -> rejected with INSECURE_REMOTE_BIND
  const unsafeSrv = createSelfMemHttpServer({ mem, token: '' });
  t.after(async () => { await unsafeSrv.close(); });
  await assert.rejects(
    () => unsafeSrv.listen(0, '0.0.0.0'),
    (err) => err && err.code === 'INSECURE_REMOTE_BIND',
  );

  // 2) 0.0.0.0 with token -> allowed
  const authedRemoteSrv = createSelfMemHttpServer({ mem, token: 'lan-token-ok' });
  t.after(async () => { await authedRemoteSrv.close(); });
  const boundAuthed = await authedRemoteSrv.listen(0, '0.0.0.0');
  assert.ok(boundAuthed.port > 0);
  await authedRemoteSrv.close();

  // 3) 0.0.0.0 without token + allowInsecureRemote: true -> allowed
  const explicitInsecureSrv = createSelfMemHttpServer({ mem, token: '', allowInsecureRemote: true });
  t.after(async () => { await explicitInsecureSrv.close(); });
  const boundExplicit = await explicitInsecureSrv.listen(0, '0.0.0.0');
  assert.ok(boundExplicit.port > 0);
  await explicitInsecureSrv.close();

  // 4) Loopback 127.0.0.1 without token -> allowed
  const localSrv = createSelfMemHttpServer({ mem, token: '' });
  t.after(async () => { await localSrv.close(); });
  const boundLocal = await localSrv.listen(0, '127.0.0.1');
  assert.equal(boundLocal.host, '127.0.0.1');
  assert.ok(boundLocal.port > 0);
  await localSrv.close();

  // 5) CLI entrypoint fail-closed on --host 0.0.0.0 without token
  const cliExit = await new Promise((resolveExit) => {
    const child = spawn(process.execPath, [HTTP_SERVER_BIN, '--dir', join(root, 'cli-data'), '--host', '0.0.0.0', '--port', '0'], {
      env: { ...process.env, TINA_SELF_MEM_TOKEN: '', TINA_SELF_MEM_ALLOW_INSECURE_REMOTE: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    child.on('close', (code) => resolveExit({ code, stderr }));
  });
  assert.notEqual(cliExit.code, 0);
  assert.match(cliExit.stderr, /INSECURE_REMOTE_BIND/);
});

test('HTTP timeouts, GET /v1/health without path leak, and POST /v1/rollback confirm & allowRollback guardrails', async (t) => {
  const { mem, root, dataDir } = await makeFixture(t);

  // Default timeout guardrails + custom overrides
  const defaultSrv = createSelfMemHttpServer({ mem, token: 'health-tok' });
  t.after(async () => { await defaultSrv.close(); });
  assert.equal(defaultSrv.server.headersTimeout, 15_000);
  assert.equal(defaultSrv.server.requestTimeout, 60_000);
  assert.equal(defaultSrv.server.keepAliveTimeout, 15_000);

  const customTimeoutSrv = createSelfMemHttpServer({
    mem,
    headersTimeout: 12_000,
    requestTimeout: 45_000,
    keepAliveTimeout: 10_000,
  });
  t.after(async () => { await customTimeoutSrv.close(); });
  assert.equal(customTimeoutSrv.server.headersTimeout, 12_000);
  assert.equal(customTimeoutSrv.server.requestTimeout, 45_000);
  assert.equal(customTimeoutSrv.server.keepAliveTimeout, 10_000);

  const { url } = await defaultSrv.listen(0, '127.0.0.1');
  const client = new RemoteTinaSelfMemClient({ baseUrl: url, token: 'health-tok' });

  // /v1/health requires auth when token is configured, returns minimal metadata without directory leaks
  const unauthHealth = await rawJson(`${url}/v1/health`);
  assert.equal(unauthHealth.status, 401);

  const health = await client.health();
  assert.equal(health.ok, true);
  assert.equal(health.service, 'tina-self-mem');
  assert.equal(typeof health.pid, 'number');
  assert.equal(typeof health.uptimeSec, 'number');
  assert.deepEqual(Object.keys(health).sort(), ['ok', 'pid', 'service', 'uptimeSec']);
  const healthText = JSON.stringify(health);
  assert.equal(healthText.includes(root), false, 'health payload must not leak root path');
  assert.equal(healthText.includes(dataDir), false, 'health payload must not leak dataDir');

  // Create canvas commits to test rollback
  const initialHistory = await client.history(5);
  assert.ok(initialHistory.length >= 1);
  const initialCommit = initialHistory[0].commit;
  const initialSelf = await client.readSelfRaw();

  await client.patchSelf({
    action: 'promote',
    newText: 'W-311 Rollback Test Section: Temporary line to roll back.',
    reason: 'w311_rollback_fixture',
  });
  assert.match(await client.readSelfRaw(), /W-311 Rollback Test Section/);

  // Raw POST /v1/rollback without confirm: true -> 400 ROLLBACK_CONFIRM_REQUIRED
  const noConfirm = await rawJson(`${url}/v1/rollback`, {
    method: 'POST',
    headers: { authorization: 'Bearer health-tok' },
    body: { commit: initialCommit },
  });
  assert.equal(noConfirm.status, 400);
  assert.equal(noConfirm.data.error, 'ROLLBACK_CONFIRM_REQUIRED');
  assert.match(await client.readSelfRaw(), /W-311 Rollback Test Section/, 'canvas must remain untouched when confirm is missing');

  // Explicit confirm: false via client -> 400 ROLLBACK_CONFIRM_REQUIRED
  await assert.rejects(
    () => client.rollback(initialCommit, { confirm: false }),
    (err) => err.code === 'ROLLBACK_CONFIRM_REQUIRED',
  );

  // Default RemoteTinaSelfMemClient.rollback(commit) automatically supplies confirm: true for backward compatibility
  const rolled = await client.rollback(initialCommit, { reason: 'verify_client_compat' });
  assert.equal(rolled.rolledBackTo, initialCommit);
  assert.equal(await client.readSelfRaw(), initialSelf);

  // Server with allowRollback: false -> 403 ROLLBACK_DISABLED even with confirm: true
  const noRollbackSrv = createSelfMemHttpServer({ mem, allowRollback: false });
  t.after(async () => { await noRollbackSrv.close(); });
  const { url: urlNoRb } = await noRollbackSrv.listen(0, '127.0.0.1');
  const clientNoRb = new RemoteTinaSelfMemClient({ baseUrl: urlNoRb });
  await assert.rejects(
    () => clientNoRb.rollback(initialCommit),
    (err) => err.code === 'ROLLBACK_DISABLED',
  );
  const rawDisabled = await rawJson(`${urlNoRb}/v1/rollback`, {
    method: 'POST',
    body: { commit: initialCommit, confirm: true },
  });
  assert.equal(rawDisabled.status, 403);
  assert.equal(rawDisabled.data.error, 'ROLLBACK_DISABLED');
});

test('gitShowFileAsync / gitLogFileAsync: concurrent reads of TINA_SELF.md, notes, custom bot entry, historical commits, and non-blocking event loop', async (t) => {
  const { mem } = await makeFixture(t, { includeSeedByDefault: true, includeGuideByDefault: true, includeLedgerByDefault: true });

  // Produce multiple canvas & note revisions
  await mem.patchSelf({ action: 'promote', newText: 'Async Git v1: First update.', reason: 'async_v1' });
  const histAfterV1 = await mem.history(5);
  const v1Commit = histAfterV1[0].fullCommit;

  await mem.patchSelf({ action: 'promote', newText: 'Async Git v2: Second update.', reason: 'async_v2' });

  for (let i = 1; i <= 4; i++) {
    await mem.addNote({
      noteId: 'async-git-card',
      title: `Async Note v${i}`,
      content: `Line 1 of v${i}\nLine 2 of v${i}\nLine 3 of v${i}`,
      horizon: 'operational',
    });
  }

  // Commit a secondary bot entry (bots/w311-agent/scratch.md) in the temp authority repo to exercise readRef non-ledger gitShowFileAsync branch
  const botDir = join(mem.authorityDir, 'bots', 'w311-agent');
  mkdirSync(botDir, { recursive: true });
  writeFileSync(join(botDir, 'scratch.md'), 'Custom bot entry line 1\nline 2\n', 'utf8');
  execFileSync('git', ['-C', mem.authorityDir, 'add', 'bots/w311-agent/scratch.md']);
  execFileSync('git', [
    '-C', mem.authorityDir,
    '-c', 'user.name=w311-test',
    '-c', 'user.email=w311@local.invalid',
    'commit', '-m', 'test: add custom bot scratch entry',
  ]);

  // Direct helper parity checks
  const selfAtV1 = await gitShowFileAsync(mem.authorityDir, 'TINA_SELF.md', v1Commit);
  assert.ok(selfAtV1 && selfAtV1.includes('Async Git v1') && !selfAtV1.includes('Async Git v2'));
  const missingFile = await gitShowFileAsync(mem.authorityDir, 'entries/does-not-exist.md', 'HEAD');
  assert.equal(missingFile, null);

  const selfLog = await gitLogFileAsync(mem.authorityDir, 'TINA_SELF.md', 10);
  assert.ok(selfLog.length >= 3);
  assert.ok(selfLog[0].fullCommit && selfLog[0].commit && selfLog[0].date);

  const noteLog = await gitLogFileAsync(mem.authorityDir, 'entries/async-git-card.md', 10);
  assert.equal(noteLog.length, 4);

  // Reject option-injection rev
  await assert.rejects(
    () => gitShowFileAsync(mem.authorityDir, 'TINA_SELF.md', '--output=/tmp/evil'),
    (err) => err.code === 'INVALID_REV',
  );

  // Event-loop responsiveness during 24 concurrent git-backed reads
  let ticks = 0;
  const timer = setInterval(() => { ticks += 1; }, 2);
  let results;
  try {
    const tasks = [];
    for (let i = 0; i < 6; i++) {
      tasks.push(mem.readRef('TINA_SELF.md', { rev: v1Commit }));
      tasks.push(mem.readRef('note:async-git-card', { includeAllRevisions: true }));
      tasks.push(mem.readRef('bot:w311-agent/scratch.md'));
      tasks.push(mem.readRef('ref:guide'));
      tasks.push(mem.readRef('ref:seed'));
      tasks.push(mem.history(10));
    }
    results = await Promise.all(tasks);
  } finally {
    clearInterval(timer);
  }

  assert.ok(ticks >= 1, `expected event loop timer to tick during concurrent async git reads, got ticks=${ticks}`);
  assert.equal(results.length, 36);
  assert.ok(results[0].content.includes('Async Git v1') && !results[0].content.includes('Async Git v2'));
  assert.equal(results[1].revisions.length, 4);
  assert.equal(results[2].exists, true);
  assert.match(results[2].content, /Custom bot entry line 1/);
  assert.equal(results[3].type, 'guide');
  assert.equal(results[4].type, 'seed');
  assert.ok(Array.isArray(results[5]) && results[5].length >= 3);

  // getSystemBlock parallel _readSeedAsync + _guideInfo + _ledgerView
  const sysBlock = await mem.getSystemBlock({ agentId: 'w311-agent', includeSeed: true, includeGuide: true, includeLedger: true });
  assert.equal(sysBlock.seed.exists, true);
  assert.equal(sysBlock.seed.source, 'authority');
  assert.ok(sysBlock.seed.chars > 0);
  assert.match(sysBlock.text, /人格与关系种子/);
});

test('W-305 ergonomics regression check: readRef startLine/endLine slicing, /v1/read remote pass-through, and mem_ledger usagePct', async (t) => {
  const { mem, toolkit } = await makeFixture(t, { ledgerMaxChars: 1000 });

  const tenLines = Array.from({ length: 10 }, (_, idx) => `L${idx + 1}: content-${idx + 1}`).join('\n');
  for (let rev = 1; rev <= 5; rev++) {
    await mem.addNote({
      noteId: 'w305-compat-note',
      title: `Compat v${rev}`,
      content: `${tenLines}\nrev=${rev}`,
    });
  }

  await toolkit.call('mem_ledger', {
    action: 'replace',
    newText: '# W-311 Ledger\n- step 1: done\n- step 2: active\n- step 3: pending\n',
  });
  const ledgerRead = await toolkit.call('mem_ledger', { action: 'read', startLine: 2, endLine: 3 });
  // The tool receipt is the slim model-facing view: line window + "used/max", no duplicated bookkeeping.
  assert.equal(ledgerRead.startLine, 2);
  assert.equal(ledgerRead.endLine, 3);
  assert.equal(ledgerRead.content, '- step 1: done\n- step 2: active');
  assert.match(ledgerRead.used, /^\d+\/1000$/);
  const ledgerUsedChars = Number(ledgerRead.used.split('/')[0]);
  assert.ok(ledgerUsedChars > 0 && ledgerUsedChars < 1000);

  const srv = createSelfMemHttpServer({ mem, token: 'w305-pass-tok' });
  t.after(async () => { await srv.close(); });
  const { url } = await srv.listen(0, '127.0.0.1');
  const remote = new RemoteTinaSelfMemClient({ baseUrl: url, token: 'w305-pass-tok' });

  // /v1/read remote pass-through of startLine/endLine + short revisions
  const remoteNoteSlice = await remote.readRef('note:w305-compat-note', {
    startLine: 4,
    endLine: 6,
    includeAllRevisions: false,
  });
  assert.equal(remoteNoteSlice.sliced, true);
  assert.equal(remoteNoteSlice.startLine, 4);
  assert.equal(remoteNoteSlice.endLine, 6);
  assert.equal(remoteNoteSlice.content, 'L4: content-4\nL5: content-5\nL6: content-6');
  assert.equal(remoteNoteSlice.revisions.length, 3);
  assert.equal('fullCommit' in remoteNoteSlice.revisions[0], false);

  const remoteNoteAllRevs = await remote.readRef('note:w305-compat-note', { includeAllRevisions: true });
  assert.equal(remoteNoteAllRevs.revisions.length, 5);
  assert.equal(typeof remoteNoteAllRevs.revisions[0].fullCommit, 'string');

  const remoteSelfSlice = await remote.readRef('TINA_SELF.md', { startLine: 1, endLine: 2 });
  assert.equal(remoteSelfSlice.type, 'self');
  assert.equal(remoteSelfSlice.sliced, true);

  const remoteLedger = await remote.readLedger({ agentId: 'w311-agent', tailLines: 2 });
  assert.equal(remoteLedger.content, '- step 2: active\n- step 3: pending');
  assert.equal(remoteLedger.usedChars, ledgerUsedChars);
  assert.equal(remoteLedger.usagePct, Number(((ledgerUsedChars / 1000) * 100).toFixed(1)));
});
