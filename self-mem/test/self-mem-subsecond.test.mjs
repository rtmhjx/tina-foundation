import assert from 'node:assert/strict';
import { ChildProcess, execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  TinaSelfMem,
  clearGitLogCache,
} from '../src/core.mjs';

const SANDBOX_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function makeTempDir(t, prefix = 'w371-subsec-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function gitOut(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

test('W-371 ①: incremental _materializeDelta keeps authority & replica worktrees/indexes 100% clean across addNote/patchSelf/updateLedger, and falls back to full _materialize on external/cross-process divergence or delta error', async (t) => {
  const root = makeTempDir(t, 'w371-mat-');
  const authorityDir = join(root, 'authority');
  const deviceDir = join(root, 'replica');

  const mem1 = new TinaSelfMem({
    authorityDir,
    deviceDir,
    defaultBotId: 'tina-main',
    sharedSourcesDb: true,
    syncWorkspaces: true,
  });
  t.after(async () => { try { await mem1.close(); } catch {} });
  await mem1.ensureReady('tina-main');

  let fullMatCalls = 0;
  let deltaMatCalls = 0;
  const origFull = mem1.shared._materialize.bind(mem1.shared);
  const origDelta = mem1.shared._materializeDelta.bind(mem1.shared);
  mem1.shared._materialize = async (...args) => {
    fullMatCalls++;
    return origFull(...args);
  };
  mem1.shared._materializeDelta = async (...args) => {
    deltaMatCalls++;
    return origDelta(...args);
  };

  const assertRepoCleanAndAligned = (expectedHead) => {
    const actualHead = gitOut(authorityDir, ['rev-parse', 'HEAD']);
    if (expectedHead) assert.equal(actualHead, expectedHead);
    assert.equal(mem1.shared.materializedHead, actualHead, 'materializedHead must match authority HEAD');
    assert.equal(
      gitOut(authorityDir, ['status', '--porcelain', '--untracked-files=all']),
      '',
      'authority git status --porcelain must be empty',
    );
    assert.equal(
      gitOut(authorityDir, ['diff-index', 'HEAD']),
      '',
      'authority default .git/index must match HEAD tree bit-for-bit',
    );
    const wsDir = join(deviceDir, 'workspaces', 'tina-main');
    assert.equal(gitOut(wsDir, ['rev-parse', 'HEAD']), actualHead, 'bot workspace HEAD must match authority HEAD');
    assert.equal(gitOut(wsDir, ['symbolic-ref', 'HEAD']), 'refs/heads/main', 'bot workspace HEAD must stay on branch main');
    assert.equal(
      gitOut(wsDir, ['status', '--porcelain', '--untracked-files=all']),
      '',
      'bot workspace git status --porcelain must be empty',
    );
    return actualHead;
  };

  // 1) Sequential same-parent writes: addNote -> patchSelf (promote + rewrite with extraEntry) -> updateLedger
  const note1 = await mem1.addNote({
    noteId: 'w371-note-alpha',
    title: 'Alpha v1',
    content: 'Alpha disk body v1 W371_ALPHA_V1',
  });
  assert.equal(fullMatCalls, 0, 'same-parent addNote must not run full read-tree --reset -u');
  assert.equal(deltaMatCalls, 1, 'same-parent addNote must run _materializeDelta exactly once');
  assertRepoCleanAndAligned();
  assert.match(readFileSync(join(authorityDir, 'entries', 'w371-note-alpha.md'), 'utf8'), /W371_ALPHA_V1/);
  assert.equal(note1.previousRev, null);

  await mem1.patchSelf({
    action: 'promote',
    heading: '亚秒级验证',
    newText: '第一版常驻认知条目',
    reason: 'w371 promote test',
  });
  const patchRewrite = await mem1.patchSelf({
    action: 'rewrite',
    oldText: '第一版常驻认知条目',
    newText: '第二版常驻认知条目（含演进卡）',
    reason: 'w371 rewrite test',
  });
  assert.equal(fullMatCalls, 0, 'patchSelf with extraEntries must also use incremental _materializeDelta');
  assert.equal(deltaMatCalls, 3);
  assertRepoCleanAndAligned();
  assert.match(readFileSync(join(authorityDir, 'TINA_SELF.md'), 'utf8'), /第二版常驻认知条目（含演进卡）/);
  const revEntryId = patchRewrite.revisionNoteRef.replace(/^note:/, '');
  assert.equal(existsSync(join(authorityDir, 'entries', `${revEntryId}.md`)), true);

  const ledgerRes = await mem1.updateLedger({
    agentId: 'tina-main',
    mode: 'replace',
    newText: '# W-371 任务小账本\n- 增量物化正常\n',
    summary: 'init w371 ledger',
  });
  assert.equal(ledgerRes.changed, true);
  assert.equal(fullMatCalls, 0);
  assert.equal(deltaMatCalls, 4);
  assertRepoCleanAndAligned(ledgerRes.fullCommit);
  assert.equal(
    readFileSync(join(authorityDir, 'bots', 'tina-main', '记忆库.md'), 'utf8'),
    '# W-371 任务小账本\n- 增量物化正常\n',
  );

  // Update existing note & verify previousRev tracking remains intact
  const note1v2 = await mem1.addNote({
    noteId: 'w371-note-alpha',
    title: 'Alpha v2',
    content: 'Alpha disk body v2 W371_ALPHA_V2',
  });
  assert.equal(note1v2.previousRev, note1.commitId);
  assert.equal(fullMatCalls, 0);
  assert.equal(deltaMatCalls, 5);
  assertRepoCleanAndAligned();
  assert.match(readFileSync(join(authorityDir, 'entries', 'w371-note-alpha.md'), 'utf8'), /W371_ALPHA_V2/);

  // Idempotent operation replay when materializedHead === HEAD must trigger 0 extra materializations
  const opId = 'w371-idempotent-op-1';
  const fixedTs = '2026-12-10T00:30:00.000Z';
  await mem1.addNote({ noteId: 'w371-idem', title: 'Idem', content: 'Idem content', createdAt: fixedTs, operationId: opId });
  const fullBeforeReplay = fullMatCalls;
  const deltaBeforeReplay = deltaMatCalls;
  await mem1.addNote({ noteId: 'w371-idem', title: 'Idem', content: 'Idem content', createdAt: fixedTs, operationId: opId });
  assert.equal(fullMatCalls, fullBeforeReplay, 'replayed operation at current HEAD must skip full _materialize');
  assert.equal(deltaMatCalls, deltaBeforeReplay, 'replayed operation must not re-commit');

  // 2) Cross-process / second-instance write advances authority HEAD so mem1.shared.materializedHead !== parent
  const mem2 = new TinaSelfMem({
    authorityDir,
    deviceDir: join(root, 'replica-2'),
    defaultBotId: 'tina-worker',
    sharedSourcesDb: true,
  });
  t.after(async () => { try { await mem2.close(); } catch {} });
  await mem2.ensureReady('tina-worker');
  await mem2.addNote({
    noteId: 'w371-cross-proc-note',
    title: 'Cross Process Note',
    content: 'Written by mem2 W371_CROSS_PROC',
    agentId: 'tina-worker',
  });

  const headAfterMem2 = gitOut(authorityDir, ['rev-parse', 'HEAD']);
  assert.notEqual(
    mem1.shared.materializedHead,
    headAfterMem2,
    'mem1 materializedHead is now stale relative to mem2 commit',
  );

  // Next write on mem1 sees materializedHead !== parent -> falls back to full _materialize exactly once (not twice!)
  const fullBeforeFallback = fullMatCalls;
  const deltaBeforeFallback = deltaMatCalls;
  await mem1.addNote({
    noteId: 'w371-after-cross',
    title: 'After Cross',
    content: 'Written by mem1 after cross-process advance W371_AFTER_CROSS',
  });
  assert.equal(
    fullMatCalls - fullBeforeFallback,
    1,
    'stale materializedHead must fall back to full _materialize exactly once (and _receipt must NOT double-call it)',
  );
  assert.equal(deltaMatCalls, deltaBeforeFallback, 'must not use _materializeDelta when materializedHead !== parent');
  assertRepoCleanAndAligned();
  assert.match(readFileSync(join(authorityDir, 'entries', 'w371-cross-proc-note.md'), 'utf8'), /W371_CROSS_PROC/);
  assert.match(readFileSync(join(authorityDir, 'entries', 'w371-after-cross.md'), 'utf8'), /W371_AFTER_CROSS/);

  // 3) Direct external git commit on authority + dirty untracked/modified file recovery via fallback
  writeFileSync(join(authorityDir, 'entries', 'w371-ext-cli.md'), [
    '---',
    JSON.stringify({
      id: 'w371-ext-cli',
      level: 'L1',
      entryKind: 'memo',
      title: 'External CLI Commit',
      refs: [],
      updatedBy: 'cli',
      status: 'normal',
      createdAt: '2026-12-10T01:00:00.000Z',
    }, null, 2),
    '---',
    'Committed externally via git CLI W371_EXT_CLI',
  ].join('\n'));
  execFileSync('git', ['-C', authorityDir, 'add', 'entries/w371-ext-cli.md']);
  execFileSync('git', [
    '-C', authorityDir,
    '-c', 'user.name=ext',
    '-c', 'user.email=ext@local.invalid',
    'commit', '-q', '-m', 'external cli commit',
  ]);

  const fullBeforeExt = fullMatCalls;
  await mem1.updateLedger({
    agentId: 'tina-main',
    mode: 'append',
    newText: '- 跨进程回退校验通过\n',
  });
  assert.equal(fullMatCalls - fullBeforeExt, 1, 'external git commit must trigger single full _materialize fallback');
  assertRepoCleanAndAligned();
  assert.match(readFileSync(join(authorityDir, 'entries', 'w371-ext-cli.md'), 'utf8'), /W371_EXT_CLI/);

  // 4) Error inside _materializeDelta (e.g. bad pathspec) & empty paths both safely fall back to full _materialize
  writeFileSync(join(authorityDir, 'entries', 'w371-note-alpha.md'), 'corrupted working tree file before fallback\n');
  const fullBeforeErrDelta = fullMatCalls;
  const currentHead = gitOut(authorityDir, ['rev-parse', 'HEAD']);
  await mem1.shared._materializeDelta(currentHead, ['entries/__nonexistent_pathspec_triggers_fallback__.md']);
  assert.equal(fullMatCalls - fullBeforeErrDelta, 1, 'failed delta checkout must fall back to full _materialize');
  assertRepoCleanAndAligned(currentHead);
  assert.match(readFileSync(join(authorityDir, 'entries', 'w371-note-alpha.md'), 'utf8'), /W371_ALPHA_V2/);

  const fullBeforeEmptyDelta = fullMatCalls;
  await mem1.shared._materializeDelta(currentHead, []);
  assert.equal(fullMatCalls - fullBeforeEmptyDelta, 1);
  assertRepoCleanAndAligned(currentHead);
});

test('W-371 ②: call-count & freshness contract — zero double _materialize, zero _syncDerivedIndex on non-index reads/ledger writes, single post-write sync on addNote/addBookmark/patchSelf, parallel readRef(note:), and 100% fresh readRef(src:)/search', async (t) => {
  const root = makeTempDir(t, 'w371-counts-');
  const authorityDir = join(root, 'authority');
  const deviceDir = join(root, 'replica');

  // Verify cold-start initialization via a syncIndex:false method still initializes & runs initial _syncDerivedIndex once
  const mem = new TinaSelfMem({
    authorityDir,
    deviceDir,
    defaultBotId: 'tina-main',
    sharedSourcesDb: true,
  });
  t.after(async () => { try { await mem.close(); } catch {} });

  let syncCalls = 0;
  let fullMatCalls = 0;
  let deltaMatCalls = 0;
  const origSync = mem._syncDerivedIndex.bind(mem);
  const origFullMat = mem.shared._materialize.bind(mem.shared);
  const origDeltaMat = mem.shared._materializeDelta.bind(mem.shared);
  mem._syncDerivedIndex = async (...args) => {
    syncCalls++;
    return origSync(...args);
  };
  mem.shared._materialize = async (...args) => {
    fullMatCalls++;
    return origFullMat(...args);
  };
  mem.shared._materializeDelta = async (...args) => {
    deltaMatCalls++;
    return origDeltaMat(...args);
  };

  // Cold-start via readLedger() -> initializes once (syncCalls === 1)
  const initialLedger = await mem.readLedger({ agentId: 'tina-main' });
  assert.equal(initialLedger.ok, true);
  assert.equal(syncCalls, 1, 'cold start must still run initial _syncDerivedIndex once');

  const resetCounters = () => {
    syncCalls = 0;
    fullMatCalls = 0;
    deltaMatCalls = 0;
  };

  // 1) addNote: 1 _syncDerivedIndex (post-write only), 0 full _materialize, 1 _materializeDelta, immediately searchable
  resetCounters();
  const nRes = await mem.addNote({
    noteId: 'w371-count-note',
    title: 'Count Note',
    content: 'Unique token W371_COUNT_NOTE_BODY',
  });
  assert.equal(syncCalls, 1, 'addNote must invoke _syncDerivedIndex exactly once (after commit)');
  assert.equal(fullMatCalls, 0, 'addNote on aligned parent must invoke full _materialize 0 times');
  assert.equal(deltaMatCalls, 1, 'addNote on aligned parent must invoke _materializeDelta 1 time');

  // 2) addBookmark: 1 _syncDerivedIndex, 0 full _materialize, 1 _materializeDelta
  resetCounters();
  const bmRes = await mem.addBookmark({
    bookmarkId: 'bm-w371-watch',
    title: 'Watch item',
    content: 'Bookmark watch token W371_BM_TOKEN',
    status: 'watching',
  });
  assert.equal(bmRes.ref, 'note:bm-w371-watch');
  assert.equal(syncCalls, 1, 'addBookmark must invoke _syncDerivedIndex exactly once');
  assert.equal(fullMatCalls, 0);
  assert.equal(deltaMatCalls, 1);

  // 3) patchSelf: 1 _syncDerivedIndex, 0 full _materialize, 1 _materializeDelta
  resetCounters();
  await mem.patchSelf({
    action: 'promote',
    heading: 'Count Check',
    newText: 'Canvas line W371_CANVAS_LINE',
    reason: 'verify single sync on patchSelf',
  });
  assert.equal(syncCalls, 1, 'patchSelf must invoke _syncDerivedIndex exactly once');
  assert.equal(fullMatCalls, 0);
  assert.equal(deltaMatCalls, 1);

  // 4) updateLedger / patchLedger: 0 _syncDerivedIndex, 0 full _materialize, 1 _materializeDelta
  resetCounters();
  await mem.updateLedger({
    agentId: 'tina-main',
    mode: 'replace',
    newText: '# Ledger fast write\n- zero index sync\n',
  });
  assert.equal(syncCalls, 0, 'updateLedger must not trigger _syncDerivedIndex');
  assert.equal(fullMatCalls, 0);
  assert.equal(deltaMatCalls, 1);

  // 5) Non-index reads: readLedger, readSelfRaw, headCommit, history, readRef(note:/bookmark:/L1:/bot:/guide/seed/TINA_SELF.md)
  resetCounters();
  const [rLedger, rSelfRaw, rHead, rHist, rNote, rBm, rL1, rBot, rGuide, rSeed, rCanvas] = await Promise.all([
    mem.readLedger({ agentId: 'tina-main' }),
    mem.readSelfRaw(),
    mem.headCommit(),
    mem.history(5),
    mem.readRef('note:w371-count-note'),
    mem.readRef('bookmark:bm-w371-watch'),
    mem.readRef('L1:w371-count-note'),
    mem.readRef('bot:tina-main'),
    mem.readRef('ref:guide'),
    mem.readRef('ref:seed'),
    mem.readRef('TINA_SELF.md'),
  ]);
  assert.equal(syncCalls, 0, 'all Git-only read paths must invoke _syncDerivedIndex 0 times');
  assert.match(rLedger.content, /zero index sync/);
  assert.match(rSelfRaw, /W371_CANVAS_LINE/);
  assert.equal(typeof rHead, 'string');
  assert.ok(rHist.length >= 2);
  assert.match(rNote.content, /W371_COUNT_NOTE_BODY/);
  assert.ok(rNote.revisions.length >= 1);
  assert.equal(rBm.bookmarkStatus, 'watching');
  assert.equal(rL1.ref, 'note:w371-count-note');
  assert.equal(rBot.exists, true);
  assert.equal(rGuide.type, 'guide');
  assert.equal(rSeed.type, 'seed');
  assert.equal(rCanvas.type, 'self');

  // 6) Verify parallel execution in readRef('note:...') at HEAD & exact NOT_FOUND semantics
  clearGitLogCache();
  let inFlightReadEntry = false;
  let overlappedWithReadEntry = false;
  const origReadEntry = mem.shared.readEntry.bind(mem.shared);
  mem.shared.readEntry = async (...args) => {
    inFlightReadEntry = true;
    try {
      await new Promise((r) => setTimeout(r, 25));
      return await origReadEntry(...args);
    } finally {
      inFlightReadEntry = false;
    }
  };
  try {
    // Warm check: gitLogFileAsync starts before awaiting readEntry completion
    const p = mem.readRef('note:w371-count-note');
    await new Promise((r) => setTimeout(r, 5));
    overlappedWithReadEntry = inFlightReadEntry;
    const parallelOut = await p;
    assert.equal(overlappedWithReadEntry, true);
    assert.equal(parallelOut.ref, 'note:w371-count-note');
    assert.ok(parallelOut.revisions.length >= 1);
  } finally {
    mem.shared.readEntry = origReadEntry;
  }

  await assert.rejects(
    () => mem.readRef('note:does-not-exist-w371'),
    (err) => err.code === 'NOT_FOUND',
  );
  await assert.rejects(
    () => mem.readRef('note:does-not-exist-w371', { rev: nRes.commitId }),
    (err) => err.code === 'NOT_FOUND',
  );
  await assert.rejects(
    () => mem.readRef('   '),
    (err) => err.code === 'EMPTY_REF',
  );

  // 7) Freshness guarantee for readRef('src:...') and search() when new L0 sources or external notes arrive
  await mem.shared.appendSources([
    {
      sourceId: 'conversation:w371-raw-1',
      agentId: 'tina-main',
      sessionId: 'sess-fresh',
      channel: 'cortico',
      role: 'user',
      content: 'First neighbor turn W371_NEIGHBOR_1',
      createdAt: '2026-12-10T02:00:00.000Z',
    },
    {
      sourceId: 'conversation:w371-raw-2',
      agentId: 'tina-main',
      sessionId: 'sess-fresh',
      channel: 'cortico',
      role: 'assistant',
      content: 'Second target turn W371_TARGET_2',
      createdAt: '2026-12-10T02:00:01.000Z',
    },
  ], { sync: false });

  resetCounters();
  const srcRead = await mem.readRef('src:conversation:w371-raw-2', { includeNeighbors: 2 });
  assert.equal(syncCalls, 1, 'readRef(src:...) must sync derived index so source_turns neighbors are fresh');
  assert.equal(srcRead.content, 'Second target turn W371_TARGET_2');
  assert.equal(srcRead.neighbors.length, 1);
  assert.equal(srcRead.neighbors[0].ref, 'src:conversation:w371-raw-1');

  // Fallback bare sourceId without src: prefix must also sync
  await mem.shared.appendSources([
    {
      sourceId: 'conversation:w371-raw-3',
      agentId: 'tina-main',
      sessionId: 'sess-fresh',
      channel: 'cortico',
      role: 'user',
      content: 'Third bare source turn W371_BARE_3',
      createdAt: '2026-12-10T02:00:02.000Z',
    },
  ], { sync: false });
  resetCounters();
  const bareRead = await mem.readRef('conversation:w371-raw-3', { includeNeighbors: 2 });
  assert.equal(syncCalls, 1, 'bare sourceId fallback in readRef must also sync derived index');
  assert.equal(bareRead.neighbors.length, 2);

  const noteSearch = await mem.search({ query: 'W371_COUNT_NOTE_BODY', scope: 'notes' });
  assert.equal(noteSearch.hits.length, 1);
  assert.equal(noteSearch.hits[0].ref, 'note:w371-count-note');

  const rawSearch = await mem.search({ query: 'W371_BARE_3', scope: 'raw' });
  assert.equal(rawSearch.hits.length, 1);
  assert.equal(rawSearch.hits[0].ref, 'src:conversation:w371-raw-3');
});

test('W-371 ③: realistic >=1,200 entries + .operations benchmark (2,600+ tracked files) vs 3b234a2 baseline verifies major git subprocess & latency reductions', async (t) => {
  const root = makeTempDir(t, 'w371-bench-');
  const ENTRY_COUNT = 1250;

  // Check if historical baseline commit 3b234a2 exists in this git checkout
  try {
    execFileSync('git', ['-C', SANDBOX_ROOT, 'cat-file', '-e', '3b234a2:src/core.mjs'], { stdio: 'ignore' });
  } catch {
    t.skip('baseline commit 3b234a2 is not present in standalone/public checkout');
    return;
  }
  // Build an isolated copy of baseline 3b234a2 code from git history for direct apples-to-apples comparison
  const baselineCodeDir = join(root, 'baseline-3b234a2');
  cpSync(SANDBOX_ROOT, baselineCodeDir, {
    recursive: true,
    filter: (src) => !src.includes('/.git') && !src.endsWith('/.git') && !src.includes('/test/'),
  });
  writeFileSync(join(baselineCodeDir, 'src/core.mjs'), execFileSync('git', ['-C', SANDBOX_ROOT, 'show', '3b234a2:src/core.mjs']));
  writeFileSync(
    join(baselineCodeDir, 'vendor/shared/src/gitmem-shared.mjs'),
    execFileSync('git', ['-C', SANDBOX_ROOT, 'show', '3b234a2:vendor/shared/src/gitmem-shared.mjs']),
  );

  const baselineMod = await import(pathToFileURL(join(baselineCodeDir, 'src/core.mjs')).href);
  const optimizedMod = await import(pathToFileURL(join(SANDBOX_ROOT, 'src/core.mjs')).href);

  // Seed a template authority repository with 1,250 entries + 1,250 .operations (2,500+ tracked files) once
  const templateDir = join(root, 'template');
  const templateAuthDir = join(templateDir, 'authority');
  const seedMem = new TinaSelfMem({
    authorityDir: templateAuthDir,
    deviceDir: join(templateDir, 'replica'),
    defaultBotId: 'tina-main',
    sharedSourcesDb: true,
  });
  await seedMem.ensureReady('tina-main');
  mkdirSync(join(templateAuthDir, 'entries'), { recursive: true });
  mkdirSync(join(templateAuthDir, '.operations'), { recursive: true });
  for (let i = 0; i < ENTRY_COUNT; i++) {
    const id = `seed-entry-${String(i).padStart(4, '0')}`;
    const body = [
      '---',
      JSON.stringify({
        id,
        level: 'L1',
        entryKind: 'memo',
        title: `Seed Entry ${i}`,
        refs: [],
        updatedBy: 'tina-main',
        operationId: `seed-op-${i}`,
        status: 'normal',
        createdAt: '2026-12-10T00:00:00.000Z',
      }, null, 2),
      '---',
      `Realistic memo payload for entry ${i} simulating production authority working tree scale.`,
      '',
    ].join('\n');
    writeFileSync(join(templateAuthDir, 'entries', `${id}.md`), body);
    writeFileSync(join(templateAuthDir, '.operations', `seed-op-${String(i).padStart(4, '0')}.json`), `{"id":"${id}"}\n`);
  }
  execFileSync('git', ['-C', templateAuthDir, 'add', '.']);
  execFileSync('git', [
    '-C', templateAuthDir,
    '-c', 'user.name=seed',
    '-c', 'user.email=seed@local.invalid',
    'commit', '-q', '-m', `seed ${ENTRY_COUNT} entries and operations`,
  ]);
  await seedMem.shared.appendSources([
    {
      sourceId: 'conversation:bench-src-1',
      agentId: 'tina-main',
      sessionId: 's-bench',
      channel: 'cortico',
      role: 'user',
      content: 'Bench source turn',
      createdAt: '2026-12-10T00:01:00.000Z',
    },
  ], { sync: false });
  await seedMem.close();

  let gitSpawnCount = 0;
  const origSpawn = ChildProcess.prototype.spawn;
  ChildProcess.prototype.spawn = function patchedSpawn(options) {
    if (options?.file && (options.file === 'git' || options.file.endsWith('/git'))) {
      gitSpawnCount++;
    }
    return origSpawn.call(this, options);
  };
  t.after(() => {
    ChildProcess.prototype.spawn = origSpawn;
  });

  async function runBenchmarkForModule(Mod, targetDir) {
    Mod.clearGitLogCache();
    const authorityDir = join(targetDir, 'authority');
    const deviceDir = join(targetDir, 'replica');
    cpSync(templateAuthDir, authorityDir, { recursive: true });
    const mem = new Mod.TinaSelfMem({
      authorityDir,
      deviceDir,
      defaultBotId: 'tina-main',
      sharedSourcesDb: true,
    });
    try {
      await mem.ensureReady('tina-main');

      // Warm 1 write so filesystem caches & git index stat cache are equally primed
      await mem.addNote({ noteId: 'warm-note', title: 'Warm', content: 'Warm note body' });
      const writeLedger = (i) => (typeof mem.updateLedger === 'function'
        ? mem.updateLedger({ agentId: 'tina-main', mode: 'replace', newText: `# Bench Ledger ${i}\n- step ${i}\n` })
        : mem.patchLedger({ agentId: 'tina-main', mode: 'replace', newText: `# Bench Ledger ${i}\n- step ${i}\n` }));
      await writeLedger('warm');

      const measure = async (iters, fn) => {
        const times = [];
        const gitCounts = [];
        for (let i = 0; i < iters; i++) {
          gitSpawnCount = 0;
          const t0 = performance.now();
          await fn(i);
          times.push(performance.now() - t0);
          gitCounts.push(gitSpawnCount);
        }
        return {
          medianMs: Number(median(times).toFixed(2)),
          medianGitSpawns: median(gitCounts),
        };
      };

      const addNote = await measure(5, (i) =>
        mem.addNote({ noteId: `bench-note-${i}`, title: `Bench ${i}`, content: `Bench note content ${i}` }),
      );
      const updateLedger = await measure(5, (i) => writeLedger(i));
      const readRefNoteCold = await measure(5, (i) => {
        Mod.clearGitLogCache();
        return mem.readRef(`note:bench-note-${i}`);
      });
      // Prime per-HEAD git log cache for bench-note-0..4, then measure warm readRef('note:...')
      for (let i = 0; i < 5; i++) await mem.readRef(`note:bench-note-${i}`);
      const readRefNoteWarm = await measure(5, (i) => mem.readRef(`note:bench-note-${i}`));
      const readLedger = await measure(5, () => mem.readLedger({ agentId: 'tina-main' }));

      const wsDir = join(deviceDir, 'workspaces', 'tina-main');
      assert.equal(gitOut(wsDir, ['rev-parse', 'HEAD']), gitOut(authorityDir, ['rev-parse', 'HEAD']));

      return { addNote, updateLedger, readRefNoteCold, readRefNoteWarm, readLedger };
    } finally {
      await mem.close();
    }
  }

  const baseStats = await runBenchmarkForModule(baselineMod, join(root, 'run-base'));
  const optStats = await runBenchmarkForModule(optimizedMod, join(root, 'run-opt'));

  t.diagnostic(`W-371 Benchmark (${ENTRY_COUNT} entries + ${ENTRY_COUNT} ops = ${ENTRY_COUNT * 2}+ files):`);
  t.diagnostic(`  baseline 3b234a2: ${JSON.stringify(baseStats)}`);
  t.diagnostic(`  optimized w371  : ${JSON.stringify(optStats)}`);

  // Deterministic git subprocess reduction assertions
  assert.ok(
    optStats.addNote.medianGitSpawns <= 18 && optStats.addNote.medianGitSpawns < baseStats.addNote.medianGitSpawns * 0.55,
    `expected addNote git spawns to drop by >45% (<=18), got ${optStats.addNote.medianGitSpawns} vs baseline ${baseStats.addNote.medianGitSpawns}`,
  );
  assert.ok(
    optStats.updateLedger.medianGitSpawns <= 16 && optStats.updateLedger.medianGitSpawns < baseStats.updateLedger.medianGitSpawns * 0.65,
    `expected updateLedger git spawns to drop by >35% (<=16), got ${optStats.updateLedger.medianGitSpawns} vs baseline ${baseStats.updateLedger.medianGitSpawns}`,
  );
  assert.equal(
    optStats.readRefNoteCold.medianGitSpawns,
    2,
    `expected cold readRef(note:...) to spawn exactly 2 parallel git commands, got ${optStats.readRefNoteCold.medianGitSpawns} (baseline ${baseStats.readRefNoteCold.medianGitSpawns})`,
  );
  assert.equal(
    optStats.readRefNoteWarm.medianGitSpawns,
    1,
    `expected warm readRef(note:...) to spawn exactly 1 git command, got ${optStats.readRefNoteWarm.medianGitSpawns} (baseline ${baseStats.readRefNoteWarm.medianGitSpawns})`,
  );
  assert.equal(
    optStats.readLedger.medianGitSpawns,
    1,
    `expected readLedger to spawn exactly 1 git command, got ${optStats.readLedger.medianGitSpawns} (baseline ${baseStats.readLedger.medianGitSpawns})`,
  );

  // Subsecond median latency & speedup assertions
  assert.ok(optStats.addNote.medianMs < 1000 && optStats.addNote.medianMs < baseStats.addNote.medianMs,
    `expected addNote medianMs (${optStats.addNote.medianMs}) < baseline (${baseStats.addNote.medianMs}) and < 1000ms`);
  assert.ok(optStats.updateLedger.medianMs < 1000 && optStats.updateLedger.medianMs < baseStats.updateLedger.medianMs,
    `expected updateLedger medianMs (${optStats.updateLedger.medianMs}) < baseline (${baseStats.updateLedger.medianMs}) and < 1000ms`);
  assert.ok(optStats.readRefNoteCold.medianMs < baseStats.readRefNoteCold.medianMs,
    `expected cold readRef(note:) medianMs (${optStats.readRefNoteCold.medianMs}) < baseline (${baseStats.readRefNoteCold.medianMs})`);
  assert.ok(optStats.readRefNoteWarm.medianMs < baseStats.readRefNoteWarm.medianMs,
    `expected warm readRef(note:) medianMs (${optStats.readRefNoteWarm.medianMs}) < baseline (${baseStats.readRefNoteWarm.medianMs})`);
  assert.ok(optStats.readLedger.medianMs < 100,
    `expected readLedger medianMs (${optStats.readLedger.medianMs}) < 100ms`);
});
