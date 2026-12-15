import { statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { segmentForFtsIndex } from './text.mjs';
import {
  FTS_TOKENIZER_VERSION,
  backfillRecall, commitTierTally, createPairTracker, getRecallSeq, indexTurn, prepareRecall,
  rebuildLaneFtsFromRecallRows, recallState, resetRecall, segmentRecallRowsBatch,
} from './recall.mjs';
import {
  REF_EDGE_TYPES,
  expandRefEdges,
  extractRefsFromText,
  prepareRefEdgeStmts,
  resolveEdgeTargets,
  syncRefEdgesForSource,
} from './ref-edges.mjs';
import { parseStoredCall } from './signal.mjs';
import { canonicalValue as canonical, classifyReplyReceipt } from './handoff-format.mjs';
import {
  beginImmediateWithRetry,
  entryIdFromRelPath,
  execGitAsync,
  fail,
  gitCatFileBatchAsync,
  isEntryRelPath,
  parseCreatedAtMs,
  parseGitEntryMarkdown,
  sha256,
  slimSourceOriginal,
} from './core-helpers.mjs';

export const REF_EDGES_VERSION = '1';

export const indexSyncMethods = {
  _hasLegacyFtsTable() {
    return Boolean(this.indexDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sources_fts'").get());
  },

  _indexDiskBytes() {
    let total = 0;
    for (const p of [this.indexDbPath, `${this.indexDbPath}-wal`, `${this.indexDbPath}-shm`]) {
      try { total += statSync(p).size; } catch {}
    }
    return total;
  },

  /** Rebuild every lane from source_turns (or directly from shared.listSourceRecords when source_turns is empty). */
  async rebuildRecallLanes(options = {}) {
    const sourceTurnsCount = Number(this.indexDb.prepare('SELECT COUNT(*) AS n FROM source_turns').get()?.n || 0);
    const hasSlimOnly = sourceTurnsCount > 0 && Boolean(
      this.indexDb.prepare(
        'SELECT 1 FROM seen_sources s WHERE NOT EXISTS (SELECT 1 FROM source_turns t WHERE t.sourceId = s.sourceId) LIMIT 1',
      ).get(),
    );
    await beginImmediateWithRetry(this.indexDb, this.lockRetry);
    try {
      this._recall = null;
      this._recallCache = {};
      resetRecall(this.indexDb);
      this.indexDb.prepare("INSERT OR REPLACE INTO index_meta (key, value) VALUES ('fts_tokenizer_version', ?)").run(FTS_TOKENIZER_VERSION);
      if (hasSlimOnly) {
        this.indexDb.prepare("INSERT OR REPLACE INTO index_meta (key, value) VALUES ('rebuild_shared_pending', '1')").run();
      } else {
        this.indexDb.prepare("DELETE FROM index_meta WHERE key = 'rebuild_shared_pending'").run();
      }
      this.indexDb.exec('COMMIT');
    } catch (err) {
      try { this.indexDb.exec('ROLLBACK'); } catch {}
      throw err;
    }
    this._recall = prepareRecall(this.indexDb);
    this._pairTracker = createPairTracker();
    if (sourceTurnsCount > 0) {
      return this.backfillRecallLanes(options);
    }
    return this._rebuildRemainingFromShared({ batchSize: options.batchSize ?? 1000, skipInSourceTurns: false });
  },
  async _rebuildRemainingFromShared({ batchSize = 1000, skipInSourceTurns = false } = {}) {
    const started = Date.now();
    await this.shared.syncSources();
    const stmts = this._getSyncStmts();
    const recall = this._recall;
    const tracker = createPairTracker();
    if (!skipInSourceTurns) {
      await beginImmediateWithRetry(this.indexDb, this.lockRetry);
      try {
        this.indexDb.exec('DELETE FROM tool_calls');
        this.indexDb.exec('COMMIT');
      } catch (err) {
        try { this.indexDb.exec('ROLLBACK'); } catch {}
        throw err;
      }
    }
    let after = 0;
    let seq = getRecallSeq(recall);
    let processed = 0;
    const limit = Math.max(1, Math.min(10000, Number(batchSize) || 1000));
    while (true) {
      const page = await this.shared.listSourceRecords({ after, limit });
      if (!page.records.length) break;
      await beginImmediateWithRetry(this.indexDb, this.lockRetry);
      try {
        const tierTally = {};
        for (const { record } of page.records) {
          if (skipInSourceTurns && stmts.hasSource.get(record.sourceId)) continue;
          const agentId = String(record.agentId || record.deviceId || record.sourceSystem || 'tina');
          const channel = String(record.channel || record.sourceSystem || 'chat');
          const sessionId = String(record.sessionId || record.conversationId || 'none');
          const kind = String(record.kind || 'conversation');
          const role = record.role || null;
          const content = String(record.content || '');
          const createdAt = String(record.createdAt ?? record.ts ?? '');
          const createdAtMs = parseCreatedAtMs(createdAt);
          const rowid = ++seq;
          stmts.insertSeenSource.run(record.sourceId);
          const rowObj = {
            sourceId: record.sourceId, agentId, channel, sessionId, kind, role, content,
            legacyScope: record.meta?.legacyScope ?? null, createdAt, createdAtMs,
          };
          const callId = record.original?.item?.call_id;
          let pairedTool = null;
          let pairedCallRowid = null;
          if (kind === 'context' && typeof callId === 'string' && callId && role === 'function_call_output') {
            const tc = recall.getToolCall.get(callId);
            pairedTool = tc?.tool ?? null;
            pairedCallRowid = tc?.callRowid ?? null;
          }
          const posTool = tracker.pair(rowObj);
          if (!pairedTool) pairedTool = posTool;
          const sig = indexTurn(recall, rowid, rowObj, pairedTool, tierTally);
          if (kind === 'context' && typeof callId === 'string' && callId && role === 'function_call') {
            const name = record.original?.item?.name || parseStoredCall(content)?.name;
            if (name) recall.putToolCall.run(callId, String(name), sig.lane ? rowid : null);
          }
          if (pairedCallRowid && pairedTool && classifyReplyReceipt(content) === 'confirmed') {
            recall.markReplyConfirmed.run(pairedCallRowid);
          }
          processed++;
        }
        commitTierTally(recall, tierTally);
        recall.setMeta.run('recall_seq', String(seq));
        recall.setMeta.run('recall_cursor', String(seq));
        after = page.cursor;
        stmts.setMeta.run('source_cursor', String(after));
        if (processed > 0) this._resolvePendingShortEdges(stmts);
        this.indexDb.exec('COMMIT');
      } catch (err) {
        try { this.indexDb.exec('ROLLBACK'); } catch {}
        throw err;
      }
      if (!page.hasMore) break;
    }
    return { processed, cursor: seq, maxRowid: seq, done: true, ms: Date.now() - started };
  },

  /** Online index slimming: preserve seen_sources + monotonic recall_seq, drop legacy sources_fts & wide source_turns, optionally VACUUM. */
  async compactIndex({ vacuum = true } = {}) {
    await this.ensureReady(this.defaultBotId, { syncIndex: false });
    const run = this._indexTail.catch(() => {}).then(async () => {
      if (!this._recall || !recallState(this._recall).live) {
        throw fail('RECALL_NOT_LIVE', 'Complete recall backfill before compacting the index');
      }
      try { this.indexDb.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {}
      const beforeBytes = this._indexDiskBytes();
      let droppedLegacyFts = false;
      let prunedSourceTurns = 0;
      await beginImmediateWithRetry(this.indexDb, this.lockRetry);
      try {
        this.indexDb.exec('INSERT OR IGNORE INTO seen_sources (sourceId) SELECT sourceId FROM source_turns');
        const watermark = getRecallSeq(this._recall);
        this._recall.setMeta.run('recall_seq', String(watermark));
        this._recall.setMeta.run('recall_cursor', String(watermark));
        droppedLegacyFts = this._hasLegacyFtsTable();
        prunedSourceTurns = Number(this.indexDb.prepare('SELECT COUNT(*) AS n FROM source_turns').get()?.n || 0);
        this._syncStmts = null;
        this._recallCache = {};
        this.indexDb.exec('DROP TABLE IF EXISTS sources_fts');
        this.indexDb.exec('DELETE FROM source_turns');
        this.indexDb.exec('COMMIT');
        this.recallOptions.legacyFts = false;
      } catch (err) {
        try { this.indexDb.exec('ROLLBACK'); } catch {}
        throw err;
      }
      if (vacuum !== false) {
        this.indexDb.exec('VACUUM');
        try { this.indexDb.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {}
      }
      this._recall = prepareRecall(this.indexDb);
      this._recallCache = {};
      const afterBytes = this._indexDiskBytes();
      const seenSourcesCount = Number(this.indexDb.prepare('SELECT COUNT(*) AS n FROM seen_sources').get()?.n || 0);
      const recallRowsCount = Number(this.indexDb.prepare('SELECT COUNT(*) AS n FROM recall_rows').get()?.n || 0);
      return {
        beforeBytes,
        afterBytes,
        savedBytes: Math.max(0, beforeBytes - afterBytes),
        droppedLegacyFts,
        prunedSourceTurns,
        seenSourcesCount,
        recallRowsCount,
        live: recallState(this._recall).live,
      };
    });
    this._indexTail = run.catch(() => {});
    return run;
  },

  /** Lane rows that predate the recall index. Resumable; `budgetMs: Infinity` runs to completion. */
  async backfillRecallLanes({ budgetMs = Infinity, batchSize = 1000 } = {}) {
    const res = await backfillRecall(this.indexDb, this._recall, {
      budgetMs,
      batchSize,
      begin: () => beginImmediateWithRetry(this.indexDb, this.lockRetry),
      tracker: this._pairTracker,
    });
    if (res.done && this._recall.getMeta.get('rebuild_shared_pending')?.value === '1') {
      const extra = await this._rebuildRemainingFromShared({ batchSize, skipInSourceTurns: true });
      await beginImmediateWithRetry(this.indexDb, this.lockRetry);
      try {
        this.indexDb.prepare("DELETE FROM index_meta WHERE key = 'rebuild_shared_pending'").run();
        this.indexDb.exec('COMMIT');
      } catch (err) {
        try { this.indexDb.exec('ROLLBACK'); } catch {}
        throw err;
      }
      return {
        processed: res.processed + extra.processed,
        cursor: extra.cursor,
        maxRowid: extra.maxRowid,
        done: true,
        ms: res.ms + extra.ms,
      };
    }
    return res;
  },
  _ensureCreatedAtMs(table, preloadedCols = null) {
    const cols = preloadedCols || this.indexDb.prepare(`PRAGMA table_info(${table})`).all();
    const hadCol = cols.some((c) => c.name === 'createdAtMs');
    if (!hadCol) {
      this.indexDb.exec(`ALTER TABLE ${table} ADD COLUMN createdAtMs INTEGER NOT NULL DEFAULT 0`);
    }
    const triggerName = `trg_${table}_created_at_ms`;
    const hadTrigger = Boolean(
      this.indexDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(triggerName)
    );
    this.indexDb.exec(`
      CREATE TRIGGER IF NOT EXISTS ${triggerName}
      AFTER INSERT ON ${table}
      FOR EACH ROW
      WHEN NEW.createdAtMs = 0 AND NEW.createdAt != '' AND unixepoch(NEW.createdAt, 'subsec') IS NOT NULL
      BEGIN
        UPDATE ${table}
        SET createdAtMs = CAST(ROUND(unixepoch(NEW.createdAt, 'subsec') * 1000.0) AS INTEGER)
        WHERE rowid = NEW.rowid;
      END;
    `);
    if (!hadCol || !hadTrigger) {
      const firstRow = this.indexDb.prepare(`SELECT MIN(rowid) AS r FROM ${table}`).get()?.r;
      if (firstRow !== null && firstRow !== undefined) {
        const boundStmt = this.indexDb.prepare(
          `SELECT MIN(rowid) AS lo, MAX(rowid) AS hi, COUNT(*) AS cnt
           FROM (SELECT rowid FROM ${table} WHERE rowid >= ? ORDER BY rowid ASC LIMIT ?)`
        );
        const updStmt = this.indexDb.prepare(
          `UPDATE ${table}
           SET createdAtMs = CAST(ROUND(unixepoch(createdAt, 'subsec') * 1000.0) AS INTEGER)
           WHERE rowid >= ? AND rowid <= ?
             AND createdAtMs = 0 AND createdAt != '' AND unixepoch(createdAt, 'subsec') IS NOT NULL`
        );
        for (let nextRowid = firstRow; ; ) {
          const { lo, hi, cnt } = boundStmt.get(nextRowid, this.migrationBatchSize);
          if (!cnt || hi === null) break;
          this.indexDb.exec('BEGIN IMMEDIATE');
          try {
            updStmt.run(lo, hi);
            this.indexDb.exec('COMMIT');
          } catch (err) {
            try { this.indexDb.exec('ROLLBACK'); } catch {}
            throw err;
          }
          if (cnt < this.migrationBatchSize) break;
          nextRowid = hi + 1;
        }
      }
    }
    this.indexDb.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_time ON ${table} (createdAtMs)`);
  },

  _getSyncStmts() {
    this._syncStmts ??= {
      getMeta: this.indexDb.prepare('SELECT value FROM index_meta WHERE key = ?'),
      setMeta: this.indexDb.prepare('INSERT OR REPLACE INTO index_meta (key, value) VALUES (?, ?)'),
      hasSeenSource: this.indexDb.prepare('SELECT 1 FROM seen_sources WHERE sourceId = ?'),
      insertSeenSource: this.indexDb.prepare('INSERT OR IGNORE INTO seen_sources (sourceId) VALUES (?)'),
      hasSource: this.indexDb.prepare('SELECT 1 FROM source_turns WHERE sourceId = ?'),
      maxTurn: this.indexDb.prepare(
        'SELECT COALESCE(MAX(turnSeq), 0) AS m FROM source_turns WHERE agentId = ? AND channel = ? AND sessionId = ?'
      ),
      insertSource: this.indexDb.prepare(`
        INSERT INTO source_turns (rowid, sourceId, agentId, channel, sessionId, turnSeq, kind, role, content, reasoning, legacyScope, createdAt, createdAtMs)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      insertSourceFts: this._hasLegacyFtsTable()
        ? this.indexDb.prepare('INSERT INTO sources_fts (sourceId, segText, segReasoning) VALUES (?, ?, ?)')
        : null,
      getEntryRev: this.indexDb.prepare('SELECT rev FROM indexed_entries WHERE entryId = ?'),
      getEntryState: this.indexDb.prepare('SELECT rev, blobOid FROM indexed_entries WHERE entryId = ?'),
      getAllEntryStates: this.indexDb.prepare('SELECT entryId, rev, blobOid FROM indexed_entries'),
      upsertEntry: this.indexDb.prepare(`
        INSERT OR REPLACE INTO indexed_entries (
          entryId, entryKind, level, title, content, previousText, reason, agentId, refsJson, rev, blobOid, createdAt, createdAtMs
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      deleteEntry: this.indexDb.prepare('DELETE FROM indexed_entries WHERE entryId = ?'),
      deleteEntryFts: this.indexDb.prepare('DELETE FROM entries_fts WHERE entryId = ?'),
      insertEntryFts: this.indexDb.prepare('INSERT INTO entries_fts (entryId, segTitle, segContent, segExtra) VALUES (?, ?, ?, ?)'),
      edges: prepareRefEdgeStmts(this.indexDb),
    };
    return this._syncStmts;
  },

  expandRefEdges(ref, opts = {}) {
    return expandRefEdges(this.indexDb, ref, opts);
  },

  _syncEntryEdges(stmts, e, createdAtMs) {
    const id = e.id;
    const edgeType = e.entryKind === 'bookmark' ? REF_EDGE_TYPES.BOOKMARKS : REF_EDGE_TYPES.CITES;
    const explicitRefs = Array.isArray(e.refs) ? e.refs : [];
    const proseRefs = extractRefsFromText(e.content || '');
    const edgeItems = resolveEdgeTargets([...explicitRefs, ...proseRefs], {
      edgeType,
      resolveShortSourceId: (shortId) => this._resolveShortSourceId(shortId),
    });
    syncRefEdgesForSource(stmts.edges, `note:${id}`, edgeItems, createdAtMs || Date.now());
  },

  _syncSelfCanvasEdges(stmts, content, createdAtMs = Date.now()) {
    const text = String(content || '');
    const digest = sha256(text);
    if (stmts.getMeta.get('self_edges_digest')?.value === digest) return false;
    const rawRefs = extractRefsFromText(text);
    const edgeItems = resolveEdgeTargets(rawRefs, {
      edgeType: REF_EDGE_TYPES.CITES,
      resolveShortSourceId: (shortId) => this._resolveShortSourceId(shortId),
    });
    syncRefEdgesForSource(stmts.edges, 'TINA_SELF.md', edgeItems, createdAtMs);
    stmts.setMeta.run('self_edges_digest', digest);
    return true;
  },

  _resolvePendingShortEdges(stmts) {
    const shortRows = stmts.edges.listShortEdges.all();
    if (!shortRows.length) return 0;
    let upgraded = 0;
    for (const row of shortRows) {
      if (!row.dst_ref.startsWith('src:')) continue;
      const shortId = row.dst_ref.slice(4);
      let fullId = null;
      try { fullId = this._resolveShortSourceId(shortId); } catch { fullId = null; }
      if (!fullId) continue;
      const nextType = row.edge_type === REF_EDGE_TYPES.BOOKMARKS_SHORT
        ? REF_EDGE_TYPES.BOOKMARKS
        : REF_EDGE_TYPES.CITES;
      stmts.edges.delExactEdge.run(row.src_ref, row.dst_ref, row.edge_type);
      stmts.edges.insertEdge.run(row.src_ref, `src:${fullId}`, nextType, row.created_at_ms);
      upgraded++;
    }
    return upgraded;
  },

  async _upgradeFtsTokenizer(stmts) {
    const batchSize = Math.max(100, Math.min(1000, Number(this.migrationBatchSize) || 500));

    // Stage 1: Re-tokenize L1 entries_fts and initialize resumable recall_rows upgrade cursor.
    let cursorStr = stmts.getMeta.get('fts_upgrade_cursor')?.value ?? null;
    if (cursorStr === null) {
      const rawEntries = this.indexDb.prepare(
        'SELECT entryId, title, content, previousText, reason, refsJson FROM indexed_entries',
      ).all();
      const segEntries = rawEntries.map((e) => {
        let refs = [];
        try { refs = JSON.parse(e.refsJson || '[]'); } catch {}
        return {
          entryId: e.entryId,
          title: segmentForFtsIndex(e.title || e.entryId).join(' '),
          content: segmentForFtsIndex(e.content || '').join(' '),
          extra: segmentForFtsIndex(`${e.previousText || ''} ${e.reason || ''} ${refs.join(' ')}`).join(' '),
        };
      });

      await beginImmediateWithRetry(this.indexDb, this.lockRetry);
      try {
        if (stmts.getMeta.get('fts_tokenizer_version')?.value === FTS_TOKENIZER_VERSION) {
          this.indexDb.exec('COMMIT');
          return;
        }
        cursorStr = stmts.getMeta.get('fts_upgrade_cursor')?.value ?? null;
        if (cursorStr === null) {
          this._recallCache = {};
          this.indexDb.exec('DELETE FROM entries_fts');
          for (const e of segEntries) {
            stmts.insertEntryFts.run(e.entryId, e.title, e.content, e.extra);
          }
          this.indexDb.exec(`
            INSERT INTO recall_talk (recall_talk) VALUES ('delete-all');
            INSERT INTO recall_work (recall_work) VALUES ('delete-all');
            INSERT INTO recall_bulk (recall_bulk) VALUES ('delete-all');
          `);
          const maxRowid = Number(this.indexDb.prepare('SELECT COALESCE(MAX(rowid), 0) AS m FROM recall_rows').get()?.m || 0);
          stmts.setMeta.run('fts_upgrade_max_rowid', String(maxRowid));
          stmts.setMeta.run('fts_upgrade_cursor', '0');
          cursorStr = '0';
        }
        this.indexDb.exec('COMMIT');
      } catch (err) {
        try { this.indexDb.exec('ROLLBACK'); } catch {}
        throw err;
      }
    }

    // Stage 2: Re-tokenize recall_rows in short resumable batches (tokenization outside write lock).
    const maxRowid = Number(stmts.getMeta.get('fts_upgrade_max_rowid')?.value || 0);
    const pageStmt = this.indexDb.prepare(
      'SELECT rowid, tier, label, text FROM recall_rows WHERE rowid > ? AND rowid <= ? ORDER BY rowid ASC LIMIT ?',
    );
    const insLane = {
      talk: this.indexDb.prepare('INSERT INTO recall_talk (rowid, seg) VALUES (?, ?)'),
      work: this.indexDb.prepare('INSERT INTO recall_work (rowid, seg) VALUES (?, ?)'),
      bulk: this.indexDb.prepare('INSERT INTO recall_bulk (rowid, seg) VALUES (?, ?)'),
    };
    let cursor = Number(cursorStr || 0);
    while (cursor < maxRowid) {
      const rows = pageStmt.all(cursor, maxRowid, batchSize);
      if (!rows.length) break;
      const batchLast = rows[rows.length - 1].rowid;
      const prepared = segmentRecallRowsBatch(rows);

      await beginImmediateWithRetry(this.indexDb, this.lockRetry);
      try {
        if (stmts.getMeta.get('fts_tokenizer_version')?.value === FTS_TOKENIZER_VERSION) {
          this.indexDb.exec('COMMIT');
          return;
        }
        const liveCursor = Number(stmts.getMeta.get('fts_upgrade_cursor')?.value ?? 0);
        if (liveCursor !== cursor) {
          this.indexDb.exec('COMMIT');
          cursor = liveCursor;
          continue;
        }
        for (const item of prepared) {
          insLane[item.lane].run(item.rowid, item.seg);
        }
        stmts.setMeta.run('fts_upgrade_cursor', String(batchLast));
        this.indexDb.exec('COMMIT');
        cursor = batchLast;
      } catch (err) {
        try { this.indexDb.exec('ROLLBACK'); } catch {}
        throw err;
      }
      await new Promise((resolve) => setImmediate(resolve));
    }

    // Stage 3: Legacy sources_fts is only upgraded when explicitly enabled via recallOptions.legacyFts.
    if (this.recallOptions.legacyFts === true && stmts.insertSourceFts) {
      await beginImmediateWithRetry(this.indexDb, this.lockRetry);
      try {
        if (stmts.getMeta.get('fts_tokenizer_version')?.value === FTS_TOKENIZER_VERSION) {
          this.indexDb.exec('COMMIT');
          return;
        }
        this.indexDb.exec('DELETE FROM sources_fts');
        const allTurns = this.indexDb.prepare('SELECT sourceId, agentId, channel, content, reasoning FROM source_turns');
        for (const t of allTurns.iterate()) {
          stmts.insertSourceFts.run(
            t.sourceId,
            segmentForFtsIndex(`${t.agentId} ${t.channel} ${t.content}`).join(' '),
            t.reasoning ? segmentForFtsIndex(t.reasoning).join(' ') : '',
          );
        }
        this.indexDb.exec('COMMIT');
      } catch (err) {
        try { this.indexDb.exec('ROLLBACK'); } catch {}
        throw err;
      }
    }

    // Finalize tokenizer upgrade metadata.
    await beginImmediateWithRetry(this.indexDb, this.lockRetry);
    try {
      this._recallCache = {};
      stmts.setMeta.run('fts_tokenizer_version', FTS_TOKENIZER_VERSION);
      this.indexDb.prepare("DELETE FROM index_meta WHERE key IN ('fts_upgrade_cursor', 'fts_upgrade_max_rowid')").run();
      this.indexDb.exec('COMMIT');
    } catch (err) {
      try { this.indexDb.exec('ROLLBACK'); } catch {}
      throw err;
    }
  },

  async _rebuildRefEdges(stmts) {
    let selfDoc = null;
    try { selfDoc = await this.shared.readSelfCanvas(); } catch {}
    await beginImmediateWithRetry(this.indexDb, this.lockRetry);
    try {
      this.indexDb.exec('DELETE FROM ref_edges');
      stmts.setMeta.run('self_edges_digest', '');
      const allEntries = this.indexDb.prepare(
        'SELECT entryId, entryKind, content, refsJson, createdAtMs FROM indexed_entries',
      );
      for (const row of allEntries.iterate()) {
        let refs = [];
        try { refs = JSON.parse(row.refsJson || '[]'); } catch {}
        this._syncEntryEdges(stmts, {
          id: row.entryId,
          entryKind: row.entryKind,
          content: row.content,
          refs,
        }, row.createdAtMs || Date.now());
      }
      if (selfDoc?.exists) {
        this._syncSelfCanvasEdges(stmts, selfDoc.content);
      }
      stmts.setMeta.run('ref_edges_version', REF_EDGES_VERSION);
      this.indexDb.exec('COMMIT');
    } catch (err) {
      try { this.indexDb.exec('ROLLBACK'); } catch {}
      throw err;
    }
  },

  async _syncDerivedIndex() {
    if (this._pendingSync) return this._pendingSync;
    const next = this._indexTail.catch(() => {}).then(() => {
      if (this._pendingSync === next) this._pendingSync = null;
      return this._updateDerivedIndex();
    });
    this._pendingSync = next;
    this._indexTail = next;
    return next;
  },

  async _updateDerivedIndex() {
    await this.shared.syncSources();
    const stmts = this._getSyncStmts();
    if (stmts.getMeta.get('fts_tokenizer_version')?.value !== FTS_TOKENIZER_VERSION) {
      await this._upgradeFtsTokenizer(stmts);
    }
    let after = Number(stmts.getMeta.get('source_cursor')?.value || 0);
    if (after > 0) {
      const maxRowid = await this.shared.maxSourceRowid();
      if (after > maxRowid) {
        await beginImmediateWithRetry(this.indexDb, this.lockRetry);
        try {
          stmts.setMeta.run('source_cursor', String(maxRowid));
          this.indexDb.exec('COMMIT');
        } catch (err) {
          try { this.indexDb.exec('ROLLBACK'); } catch {}
          throw err;
        }
        after = maxRowid;
      }
    }

    const recall = this._recall;
    while (true) {
      const page = await this.shared.listSourceRecords({ after, limit: 500 });
      if (!page.records.length) break;
      await beginImmediateWithRetry(this.indexDb, this.lockRetry);
      try {
        // Lanes take new rows only while they are caught up; older gaps belong to the backfill.
        let { cursor: laneCursor, maxRowid: laneMax } = recallState(recall);
        const lanesLive = laneCursor >= laneMax;
        const useLegacyFts = this.recallOptions.legacyFts === true;
        const slimWrite = lanesLive && !useLegacyFts;
        let recallSeq = getRecallSeq(recall);
        let seqChanged = false;
        const tierTally = {};
        for (const { record } of page.records) {
          if (stmts.hasSeenSource.get(record.sourceId)) continue;
          if (stmts.hasSource.get(record.sourceId)) {
            stmts.insertSeenSource.run(record.sourceId);
            continue;
          }
          const agentId = String(record.agentId || record.deviceId || record.sourceSystem || 'tina');
          const channel = String(record.channel || record.sourceSystem || 'chat');
          const sessionId = String(record.sessionId || record.conversationId || 'none');
          const kind = String(record.kind || 'conversation');
          const role = record.role || null;
          const content = String(record.content || '');
          const reasoning = typeof record.reasoning === 'string' ? record.reasoning : null;
          const createdAt = String(record.createdAt ?? record.ts ?? '');
          const createdAtMs = parseCreatedAtMs(createdAt);
          const rowid = ++recallSeq;
          seqChanged = true;
          stmts.insertSeenSource.run(record.sourceId);

          // Exact call→output pairing by call_id, so a tool result knows which tool produced it
          // and outward reply calls can be marked replyConfirmed=1 upon delivery receipt.
          const callId = record.original?.item?.call_id;
          let pairedTool = null;
          let pairedCallRowid = null;
          if (kind === 'context' && typeof callId === 'string' && callId && role === 'function_call_output') {
            const tc = recall.getToolCall.get(callId);
            pairedTool = tc?.tool ?? null;
            pairedCallRowid = tc?.callRowid ?? null;
          }

          const rowObj = {
            sourceId: record.sourceId, agentId, channel, sessionId, kind, role, content,
            legacyScope: record.meta?.legacyScope ?? null, createdAt, createdAtMs,
          };

          let indexedLane = null;
          if (slimWrite) {
            const sig = indexTurn(recall, rowid, rowObj, pairedTool, tierTally);
            indexedLane = sig.lane;
            if (pairedCallRowid && pairedTool && classifyReplyReceipt(content) === 'confirmed') {
              recall.markReplyConfirmed.run(pairedCallRowid);
            }
            laneCursor = rowid;
          } else {
            const maxTurn = stmts.maxTurn.get(agentId, channel, sessionId).m;
            stmts.insertSource.run(
              rowid, record.sourceId, agentId, channel, sessionId, maxTurn + 1, kind, role,
              content, reasoning, record.meta?.legacyScope ?? null, createdAt, createdAtMs
            );
            if (lanesLive) {
              const sig = indexTurn(recall, rowid, rowObj, pairedTool, tierTally);
              indexedLane = sig.lane;
              if (pairedCallRowid && pairedTool && classifyReplyReceipt(content) === 'confirmed') {
                recall.markReplyConfirmed.run(pairedCallRowid);
              }
              laneCursor = rowid;
            }
            if (stmts.insertSourceFts && (!lanesLive || useLegacyFts)) {
              stmts.insertSourceFts.run(
                record.sourceId,
                segmentForFtsIndex(`${agentId} ${channel} ${content}`).join(' '),
                reasoning ? segmentForFtsIndex(reasoning).join(' ') : ''
              );
            }
          }

          if (kind === 'context' && typeof callId === 'string' && callId && role === 'function_call') {
            const name = record.original?.item?.name || parseStoredCall(content)?.name;
            if (name) recall.putToolCall.run(callId, String(name), (lanesLive && indexedLane) ? rowid : (!lanesLive ? rowid : null));
          }
        }
        if (seqChanged) {
          recall.setMeta.run('recall_seq', String(recallSeq));
        }
        if (lanesLive) {
          commitTierTally(recall, tierTally);
          recall.setMeta.run('recall_cursor', String(laneCursor));
        }
        after = page.cursor;
        stmts.setMeta.run('source_cursor', String(after));
        if (seqChanged) this._resolvePendingShortEdges(stmts);
        this.indexDb.exec('COMMIT');
      } catch (err) {
        try { this.indexDb.exec('ROLLBACK'); } catch {}
        throw err;
      }
      if (!page.hasMore) break;
    }

    // Online migration of pre-lane rows: a bounded slice per sync, never blocking a tool call for long.
    if (this.recallOptions.backfillBudgetMs > 0 && !recallState(recall).live) {
      await this.backfillRecallLanes({ budgetMs: this.recallOptions.backfillBudgetMs });
    }

    const lastHead = stmts.getMeta.get('git_head')?.value;
    let targetRev = null;
    if (typeof this.shared._head === 'function') {
      try { targetRev = await this.shared._head(); } catch {}
    }
    if (targetRev) {
      if (targetRev !== lastHead) {
        const syncedSelfOnDiff = await this._syncEntriesForHead(stmts, lastHead, targetRev);
        if (!syncedSelfOnDiff && typeof this.shared.readSelfCanvas === 'function') {
          const selfDoc = await this.shared.readSelfCanvas({ rev: targetRev });
          if (selfDoc?.exists) {
            if (this.mirrorSelfPath) this._syncMirrorFile(selfDoc.content);
            await beginImmediateWithRetry(this.indexDb, this.lockRetry);
            try {
              this._syncSelfCanvasEdges(stmts, selfDoc.content);
              this.indexDb.exec('COMMIT');
            } catch (err) {
              try { this.indexDb.exec('ROLLBACK'); } catch {}
              throw err;
            }
          }
        }
      }
    } else {
      const selfDoc = await this.shared.readSelfCanvas();
      if (selfDoc.rev && selfDoc.rev !== lastHead) {
        if (selfDoc.exists) {
          if (this.mirrorSelfPath) this._syncMirrorFile(selfDoc.content);
          await beginImmediateWithRetry(this.indexDb, this.lockRetry);
          try {
            this._syncSelfCanvasEdges(stmts, selfDoc.content);
            this.indexDb.exec('COMMIT');
          } catch (err) {
            try { this.indexDb.exec('ROLLBACK'); } catch {}
            throw err;
          }
        }
        await this._syncEntriesForHead(stmts, lastHead, selfDoc.rev);
      }
    }

    if (stmts.getMeta.get('ref_edges_version')?.value !== REF_EDGES_VERSION) {
      await this._rebuildRefEdges(stmts);
    }
  },

  _applyEntryUpsert(stmts, e, commitRev, blobOid = null) {
    const id = e.id;
    const entryCreatedAt = String(e.createdAt ?? '');
    const createdAtMs = parseCreatedAtMs(entryCreatedAt);
    stmts.upsertEntry.run(
      id, e.entryKind || 'entry', e.level || 'L1', e.title || id, e.content || '',
      e.previousText || null, e.reason || null, e.updatedBy || 'tina',
      JSON.stringify(e.refs || []), commitRev, blobOid, entryCreatedAt, createdAtMs
    );
    stmts.deleteEntryFts.run(id);
    stmts.insertEntryFts.run(
      id,
      segmentForFtsIndex(e.title || id).join(' '),
      segmentForFtsIndex(e.content || '').join(' '),
      segmentForFtsIndex(`${e.previousText || ''} ${e.reason || ''} ${(e.refs || []).join(' ')}`).join(' ')
    );
    this._syncEntryEdges(stmts, e, createdAtMs);
  },

  _applyEntryDelete(stmts, entryId) {
    if (!entryId) return;
    stmts.deleteEntry.run(entryId);
    stmts.deleteEntryFts.run(entryId);
    stmts.edges.delBySrc.run(`note:${entryId}`);
  },

  async _syncEntriesForHead(stmts, lastHead, targetRev) {
    if (lastHead && /^[0-9a-f]{40,64}$/i.test(lastHead)) {
      const diffRes = await execGitAsync(
        this.authorityDir,
        ['diff-tree', '--no-commit-id', '--name-status', '-r', '-z', lastHead, targetRev, '--', 'entries/', 'TINA_SELF.md'],
      );
      if (diffRes.ok) {
        const parts = diffRes.stdout ? diffRes.stdout.split('\0') : [];
        const upsertPaths = new Set();
        const deletePaths = new Set();
        let selfCanvasChanged = false;
        for (let i = 0; i < parts.length; ) {
          const status = parts[i++];
          if (!status) break;
          const code = status[0];
          if (code === 'R' || code === 'C') {
            const oldPath = parts[i++] || '';
            const newPath = parts[i++] || '';
            if (oldPath === 'TINA_SELF.md' || newPath === 'TINA_SELF.md') selfCanvasChanged = true;
            if (code === 'R' && isEntryRelPath(oldPath)) deletePaths.add(oldPath);
            if (isEntryRelPath(newPath)) {
              deletePaths.delete(newPath);
              upsertPaths.add(newPath);
            }
          } else {
            const p = parts[i++] || '';
            if (p === 'TINA_SELF.md') {
              selfCanvasChanged = true;
              continue;
            }
            if (!isEntryRelPath(p)) continue;
            if (code === 'D') {
              upsertPaths.delete(p);
              deletePaths.add(p);
            } else {
              deletePaths.delete(p);
              upsertPaths.add(p);
            }
          }
        }

        const pathsToRead = [...upsertPaths];
        const batch = await gitCatFileBatchAsync(
          this.authorityDir,
          pathsToRead.map((p) => `${targetRev}:${p}`),
        );
        const selfDoc = selfCanvasChanged && typeof this.shared.readSelfCanvas === 'function'
          ? await this.shared.readSelfCanvas({ rev: targetRev })
          : null;
        if (batch.ok) {
          if (selfDoc?.exists && this.mirrorSelfPath) this._syncMirrorFile(selfDoc.content);
          await beginImmediateWithRetry(this.indexDb, this.lockRetry);
          try {
            for (const delPath of deletePaths) {
              this._applyEntryDelete(stmts, entryIdFromRelPath(delPath));
            }
            for (let i = 0; i < pathsToRead.length; i++) {
              const relPath = pathsToRead[i];
              const item = batch.items[i];
              const fallbackId = entryIdFromRelPath(relPath);
              if (!item.ok) {
                this._applyEntryDelete(stmts, fallbackId);
                continue;
              }
              const parsed = parseGitEntryMarkdown(item.text);
              if (!parsed) continue;
              const entryId = parsed.id || fallbackId;
              if (entryId !== fallbackId) this._applyEntryDelete(stmts, fallbackId);
              const prev = stmts.getEntryState.get(entryId);
              if (prev && prev.blobOid && prev.blobOid === item.oid) continue;
              this._applyEntryUpsert(stmts, { ...parsed, id: entryId }, targetRev, item.oid);
            }
            if (selfDoc?.exists) this._syncSelfCanvasEdges(stmts, selfDoc.content);
            stmts.setMeta.run('git_head', targetRev);
            this.indexDb.exec('COMMIT');
            return true;
          } catch (err) {
            try { this.indexDb.exec('ROLLBACK'); } catch {}
            throw err;
          }
        }
      }
    }

    // Full sync fallback: single git ls-tree + single git cat-file --batch for changed/new blobs only
    const treeRes = await execGitAsync(
      this.authorityDir,
      ['ls-tree', '-r', '-z', targetRev, '--', 'entries/'],
    );
    if (treeRes.ok) {
      const existingMap = new Map();
      for (const row of stmts.getAllEntryStates.all()) {
        existingMap.set(row.entryId, row);
      }
      const seenIds = new Set();
      const missingBlobs = [];
      const records = treeRes.stdout ? treeRes.stdout.split('\0').filter(Boolean) : [];
      for (const rec of records) {
        const tab = rec.indexOf('\t');
        if (tab < 0) continue;
        const relPath = rec.slice(tab + 1);
        if (!isEntryRelPath(relPath)) continue;
        const metaParts = rec.slice(0, tab).trim().split(/\s+/);
        const blobOid = metaParts[2];
        if (!blobOid) continue;
        const guessedId = entryIdFromRelPath(relPath);
        seenIds.add(guessedId);
        const prev = existingMap.get(guessedId);
        if (prev && prev.blobOid === blobOid) continue;
        missingBlobs.push({ relPath, guessedId, blobOid });
      }

      const batch = await gitCatFileBatchAsync(
        this.authorityDir,
        missingBlobs.map((b) => b.blobOid),
      );
      if (batch.ok) {
        await beginImmediateWithRetry(this.indexDb, this.lockRetry);
        try {
          for (let i = 0; i < missingBlobs.length; i++) {
            const { guessedId, blobOid } = missingBlobs[i];
            const item = batch.items[i];
            if (!item.ok) continue;
            const parsed = parseGitEntryMarkdown(item.text);
            if (!parsed) continue;
            const entryId = parsed.id || guessedId;
            seenIds.add(entryId);
            this._applyEntryUpsert(stmts, { ...parsed, id: entryId }, targetRev, blobOid);
          }
          for (const oldId of existingMap.keys()) {
            if (!seenIds.has(oldId)) this._applyEntryDelete(stmts, oldId);
          }
          stmts.setMeta.run('git_head', targetRev);
          this.indexDb.exec('COMMIT');
          return;
        } catch (err) {
          try { this.indexDb.exec('ROLLBACK'); } catch {}
          throw err;
        }
      }
    }

    // Ultimate fallback if custom shared mock lacks real git authorityDir
    const allEntries = await this.shared.entries({ rev: targetRev });
    const existingIds = new Set(stmts.getAllEntryStates.all().map((r) => r.entryId));
    const liveIds = new Set();
    await beginImmediateWithRetry(this.indexDb, this.lockRetry);
    try {
      for (const e of allEntries) {
        liveIds.add(e.id);
        const prev = stmts.getEntryRev.get(e.id);
        if (prev && prev.rev === e.rev) continue;
        this._applyEntryUpsert(stmts, e, e.rev, null);
      }
      for (const oldId of existingIds) {
        if (!liveIds.has(oldId)) this._applyEntryDelete(stmts, oldId);
      }
      stmts.setMeta.run('git_head', targetRev);
      this.indexDb.exec('COMMIT');
    } catch (err) {
      try { this.indexDb.exec('ROLLBACK'); } catch {}
      throw err;
    }
  },

  async ingestSource({
    sourceId,
    agentId = this.defaultBotId,
    deviceId,
    sourceSystem,
    sessionId = 'default',
    channel = 'chat',
    role = 'user',
    content,
    reasoning = null,
    createdAt,
    meta = {},
    original,
    kind = 'conversation',
    derived,
    transitional,
    derivedFrom,
  } = {}) {
    await this.ensureReady(agentId);
    const text = String(content ?? '');
    if (!text.trim() && !reasoning && original === undefined) {
      throw fail('EMPTY_SOURCE', 'content, reasoning, or original record is required');
    }
    const cleanAgent = String(agentId || this.defaultBotId);
    const cleanChannel = String(channel || 'chat');
    const cleanSession = String(sessionId || 'default');
    const id = sourceId ? String(sourceId).replace(/^src:/, '') : `${cleanChannel}_${randomUUID()}`;

    let existing;
    try { existing = await this.shared.readSource(id); }
    catch (err) { if (err.code !== 'SOURCE_NOT_FOUND') throw err; }
    const stableTime = createdAt !== undefined ? createdAt : (existing?.createdAt ?? null);

    const storedOriginal = original !== undefined
      ? (this.slimOriginal
        ? slimSourceOriginal({ kind, role, content: text, derivedFrom, original })
        : structuredClone(original))
      : undefined;

    const record = {
      sourceId: id,
      kind,
      sourceSystem: sourceSystem ?? cleanChannel,
      deviceId: deviceId ?? cleanAgent,
      agentId: cleanAgent,
      channel: cleanChannel,
      sessionId: cleanSession,
      role,
      content: text,
      ...(reasoning ? { reasoning } : {}),
      createdAt: stableTime,
      meta,
      ...(storedOriginal !== undefined ? { original: storedOriginal } : {}),
      ...(derived !== undefined ? { derived } : {}),
      ...(transitional !== undefined ? { transitional } : {}),
      ...(derivedFrom !== undefined ? { derivedFrom: structuredClone(derivedFrom) } : {}),
    };

    if (existing && this.slimOriginal && existing.original !== undefined) {
      const normalizedExisting = {
        ...existing,
        original: slimSourceOriginal({
          kind: existing.kind,
          role: existing.role,
          content: existing.content,
          derivedFrom: existing.derivedFrom,
          original: existing.original,
        }),
      };
      if (canonical(normalizedExisting) === canonical(record)) {
        await this._syncDerivedIndex();
        return {
          inserted: false,
          sourceId: id,
          ref: `src:${id}`,
          citation: `[src:${id}]`,
          createdAt: stableTime,
        };
      }
    }

    await this.shared.appendSource(record, { sync: false });
    await this._syncDerivedIndex();

    return {
      inserted: !existing,
      sourceId: id,
      ref: `src:${id}`,
      citation: `[src:${id}]`,
      createdAt: stableTime,
    };
  },

  async ingestSources(items = []) {
    if (!Array.isArray(items)) {
      throw fail('INVALID_SOURCE', 'items must be an array');
    }
    if (!items.length) {
      return { count: 0, inserted: 0, receipts: [] };
    }
    const firstAgent = items[0]?.agentId || this.defaultBotId;
    await this.ensureReady(firstAgent, { syncIndex: false });

    const toAppend = [];
    const receipts = [];
    const seenInBatch = new Map();
    let insertedCount = 0;

    for (const rawItem of items) {
      const {
        sourceId,
        agentId = this.defaultBotId,
        deviceId,
        sourceSystem,
        sessionId = 'default',
        channel = 'chat',
        role = 'user',
        content,
        reasoning = null,
        createdAt,
        meta = {},
        original,
        kind = 'conversation',
        derived,
        transitional,
        derivedFrom,
      } = rawItem || {};
      const text = String(content ?? '');
      if (!text.trim() && !reasoning && original === undefined) {
        throw fail('EMPTY_SOURCE', 'content, reasoning, or original record is required');
      }
      const cleanAgent = String(agentId || this.defaultBotId);
      const cleanChannel = String(channel || 'chat');
      const cleanSession = String(sessionId || 'default');
      const id = sourceId ? String(sourceId).replace(/^src:/, '') : `${cleanChannel}_${randomUUID()}`;

      let existing = seenInBatch.get(id);
      const fromBatch = existing !== undefined;
      if (!fromBatch) {
        try { existing = await this.shared.readSource(id); }
        catch (err) { if (err.code !== 'SOURCE_NOT_FOUND') throw err; }
      }
      const stableTime = createdAt !== undefined ? createdAt : (existing?.createdAt ?? null);

      const storedOriginal = original !== undefined
        ? (this.slimOriginal
          ? slimSourceOriginal({ kind, role, content: text, derivedFrom, original })
          : structuredClone(original))
        : undefined;

      const record = {
        sourceId: id,
        kind,
        sourceSystem: sourceSystem ?? cleanChannel,
        deviceId: deviceId ?? cleanAgent,
        agentId: cleanAgent,
        channel: cleanChannel,
        sessionId: cleanSession,
        role,
        content: text,
        ...(reasoning ? { reasoning } : {}),
        createdAt: stableTime,
        meta,
        ...(storedOriginal !== undefined ? { original: storedOriginal } : {}),
        ...(derived !== undefined ? { derived } : {}),
        ...(transitional !== undefined ? { transitional } : {}),
        ...(derivedFrom !== undefined ? { derivedFrom: structuredClone(derivedFrom) } : {}),
      };

      if (existing) {
        const normalizedExisting = (this.slimOriginal && existing.original !== undefined)
          ? {
              ...existing,
              original: slimSourceOriginal({
                kind: existing.kind,
                role: existing.role,
                content: existing.content,
                derivedFrom: existing.derivedFrom,
                original: existing.original,
              }),
            }
          : existing;
        if (canonical(normalizedExisting) === canonical(record)) {
          receipts.push({
            inserted: false,
            sourceId: id,
            ref: `src:${id}`,
            citation: `[src:${id}]`,
            createdAt: stableTime,
          });
          continue;
        }
        throw fail('SOURCE_CONFLICT', `Immutable source differs: ${id}`);
      }

      seenInBatch.set(id, record);
      toAppend.push(record);
      insertedCount++;
      receipts.push({
        inserted: true,
        sourceId: id,
        ref: `src:${id}`,
        citation: `[src:${id}]`,
        createdAt: stableTime,
      });
    }

    for (let i = 0; i < toAppend.length; i += 1000) {
      await this.shared.appendSources(toAppend.slice(i, i + 1000), { sync: false });
    }
    await this._syncDerivedIndex();

    return {
      count: receipts.length,
      inserted: insertedCount,
      receipts,
    };
  },
};
