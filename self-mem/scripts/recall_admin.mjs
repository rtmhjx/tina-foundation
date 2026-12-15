#!/usr/bin/env node
/**
 * Operator entry point for the recall index and the receipt fan-out.
 *
 *   node scripts/recall_admin.mjs --dir <memory-dir> status
 *   node scripts/recall_admin.mjs --dir <memory-dir> backfill         # lane every pre-lane row, resumable
 *   node scripts/recall_admin.mjs --dir <memory-dir> rebuild          # drop lanes and re-derive them (classifier/cap change)
 *   node scripts/recall_admin.mjs --dir <memory-dir> compact-index [--no-vacuum]
 *                                                                     # drop legacy sources_fts + wide source_turns, reclaim space
 *   node scripts/recall_admin.mjs --dir <memory-dir> shard-receipts   # one commit: flat .operations/* → .operations/xx/*
 *
 * Safe next to a running service: every step is a short SQLite transaction (or one Git commit under the
 * authority mutex). Pass --shared-sources when the deployment keeps a single sources.sqlite.
 * Note for compact-index: VACUUM rewrites the SQLite file and holds an exclusive lock; when multiple
 * production processes share the same index file, run compact-index with VACUUM during a quiet window
 * or while services are stopped, or pass --no-vacuum to drop legacy tables first and VACUUM later.
 */
import { resolve } from 'node:path';
import { TinaSelfMem } from '../src/core.mjs';

const argv = process.argv.slice(2);
const flag = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const dir = flag('--dir') || process.env.TINA_SELF_MEM_DIR;
const command = argv.find((a) => ['status', 'backfill', 'rebuild', 'compact-index', 'shard-receipts'].includes(a));
if (!dir || !command) {
  console.error('usage: recall_admin.mjs --dir <memory-dir> [--shared-sources] [--no-vacuum] status|backfill|rebuild|compact-index|shard-receipts');
  process.exit(2);
}

const mem = new TinaSelfMem({
  dataDir: resolve(dir),
  sharedSourcesDb: argv.includes('--shared-sources') ? true : undefined,
  recall: { backfillBudgetMs: 0 },
});
try {
  await mem.ensureReady();
  if (command === 'status') {
    console.log(JSON.stringify(mem.recallStatus(), null, 2));
  } else if (command === 'compact-index') {
    const vacuum = !argv.includes('--no-vacuum');
    console.log(JSON.stringify(await mem.compactIndex({ vacuum }), null, 2));
  } else if (command === 'shard-receipts') {
    console.log(JSON.stringify(await mem.shared.shardOperationReceipts()));
  } else {
    const started = Date.now();
    let step = command === 'rebuild' ? await mem.rebuildRecallLanes({ budgetMs: 2000 }) : await mem.backfillRecallLanes({ budgetMs: 2000 });
    while (!step.done) {
      process.stderr.write(`\r${step.cursor}/${step.maxRowid}`);
      step = await mem.backfillRecallLanes({ budgetMs: 2000 });
    }
    process.stderr.write('\n');
    console.log(JSON.stringify({ ...mem.recallStatus(), seconds: Number(((Date.now() - started) / 1000).toFixed(1)) }, null, 2));
  }
} finally {
  await mem.close();
}
