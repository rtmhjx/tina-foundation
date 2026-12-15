import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { TinaSelfMem } from '../src/core.mjs';

const sha = (text) => createHash('sha256').update(text).digest('hex');
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
const tracked = (dir, prefix) => git(dir, 'ls-tree', '-r', '--name-only', 'HEAD', '--', prefix).split('\n').filter(Boolean);

test('operation receipts fan out over 256 directories; flat receipts stay replayable and migrate in one commit', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'w433-fanout-'));
  const open = () => new TinaSelfMem({ dataDir: join(root, 'self-mem'), defaultBotId: 'tina-main', agentId: 'tina-main', sharedSourcesDb: true });
  let mem = open();
  t.after(async () => {
    try { await mem.close(); } catch {}
    rmSync(root, { recursive: true, force: true });
  });
  await mem.ensureReady('tina-main');
  const authority = mem.authorityDir;
  await mem.close();

  // A receipt as the previous layout wrote it: one flat file per operation (plus bulk of unrelated ones).
  const legacyOp = 'legacy-operation-1';
  const legacyDigest = sha(JSON.stringify({ botId: 'tina-main', content: '# 旧账本\n', kind: 'bot' }));
  mkdirSync(join(authority, '.operations'), { recursive: true });
  writeFileSync(join(authority, '.operations', `${sha(legacyOp)}.json`),
    `${JSON.stringify({ botId: 'tina-main', operationId: legacyOp, digest: legacyDigest, kind: 'bot', id: 'tina-main', status: 'normal' }, null, 2)}\n`);
  for (let i = 0; i < 300; i++) writeFileSync(join(authority, '.operations', `${sha(`filler-${i}`)}.json`), `{"operationId":"filler-${i}"}\n`);
  git(authority, 'add', '-A');
  git(authority, '-c', 'user.name=seed', '-c', 'user.email=seed@local.invalid', 'commit', '-q', '-m', 'seed flat receipts');
  const flatTreeBytes = Number(git(authority, 'cat-file', '-s', 'HEAD:.operations').trim());

  // The upgraded process starts on a repository that already holds flat receipts.
  mem = open();
  await mem.ensureReady('tina-main');

  // New writes record receipts in commit trailers + coordination SQLite (no new .operations/ tree files)…
  const first = await mem.shared.writeBotEntry({ botId: 'tina-main', operationId: 'new-operation-1', content: '# 新账本\n- a\n' });
  assert.equal(first.replayed, false);
  const h = sha('new-operation-1');
  assert.equal(tracked(authority, '.operations/').includes(`.operations/${h.slice(0, 2)}/${h.slice(2)}.json`), false);
  // …and replay idempotently, as do receipts written flat by the previous layout.
  const again = await mem.shared.writeBotEntry({ botId: 'tina-main', operationId: 'new-operation-1', content: '# 新账本\n- a\n' });
  assert.deepEqual([again.replayed, again.commitId], [true, first.commitId]);
  const legacyReplay = await mem.shared.writeBotEntry({ botId: 'tina-main', operationId: legacyOp, content: '# 旧账本\n' });
  assert.equal(legacyReplay.replayed, true, 'a flat receipt still short-circuits its retry');
  await assert.rejects(mem.shared.writeBotEntry({ botId: 'tina-main', operationId: legacyOp, content: 'different' }), { code: 'OPERATION_CONFLICT' });

  // One-time migration: a single commit, blobs reused, nothing flat left behind.
  const headBefore = git(authority, 'rev-parse', 'HEAD').trim();
  const moved = await mem.shared.shardOperationReceipts();
  assert.equal(moved.moved, 301);
  assert.equal(git(authority, 'rev-list', '--count', `${headBefore}..HEAD`).trim(), '1');
  const after = tracked(authority, '.operations/');
  assert.equal(after.length, 301, '301 moved legacy flat receipts; new P1-5 writes stay out of .operations/');
  assert.ok(after.every((p) => /^\.operations\/[0-9a-f]{2}\/[0-9a-f]{62}\.json$/.test(p)));
  assert.equal(git(authority, 'status', '--porcelain').trim(), '', 'authority worktree is clean after the move');
  assert.deepEqual(await mem.shared.shardOperationReceipts(), { moved: 0, head: moved.head }, 'second run is a no-op');

  const legacyReplayAfter = await mem.shared.writeBotEntry({ botId: 'tina-main', operationId: legacyOp, content: '# 旧账本\n' });
  assert.equal(legacyReplayAfter.replayed, true, 'moved receipts still replay');
  const topTreeBytes = Number(git(authority, 'cat-file', '-s', 'HEAD:.operations').trim());
  assert.ok(topTreeBytes < flatTreeBytes / 3, `top-level receipts tree shrank from ${flatTreeBytes} to ${topTreeBytes} bytes`);

  // The ledger keeps working end to end on the migrated repo.
  const receipt = await mem.patchLedger({ agentId: 'tina-main', mode: 'append', newText: '- after fan-out' });
  assert.equal(receipt.changed, true);
  assert.match((await mem.readLedger({ agentId: 'tina-main' })).content, /- after fan-out/);
});
