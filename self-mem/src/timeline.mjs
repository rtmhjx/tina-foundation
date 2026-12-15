import { recallState } from './recall.mjs';
import { isShortSourceId } from './budget.mjs';
import {
  SKIPPED_SOURCE_KINDS,
  classifyReplyReceipt,
  classifyStoredSource,
  excerptText,
} from './handoff-format.mjs';
import {
  BOOKMARK_STATUSES,
  NOTEBOOK_KINDS,
  fail,
  inspectEntryMeta,
  parseEnumString,
  parseIsoTimestamp,
  parsePositiveInt,
  resolveTimeCursor,
  safeCursorIso,
} from './core-helpers.mjs';

function createKeysetBatchReader(db, { table, columns, baseConds, baseParams, effectiveUpperMs, upperExclusive, batchSize }) {
  let keyset = null;
  let exhausted = false;
  const baseWhere = baseConds.length ? `${baseConds.join(' AND ')} AND ` : '';
  const initialConds = [...baseConds];
  const initialParams = [...baseParams];
  if (effectiveUpperMs !== null) {
    initialConds.push(upperExclusive ? 'createdAtMs < ?' : 'createdAtMs <= ?');
    initialParams.push(effectiveUpperMs);
  }
  const initialSql = `
    SELECT ${columns} FROM ${table}
    ${initialConds.length ? `WHERE ${initialConds.join(' AND ')}` : ''}
    ORDER BY createdAtMs DESC, rowid DESC LIMIT ?
  `;
  const keysetSql = `
    SELECT ${columns} FROM ${table}
    WHERE ${baseWhere}createdAtMs <= ? AND (createdAtMs < ? OR rowid < ?)
    ORDER BY createdAtMs DESC, rowid DESC LIMIT ?
  `;
  let initialStmt = null;
  let keysetStmt = null;
  return (maxRows = batchSize) => {
    if (exhausted || maxRows <= 0) return { rows: [], hasMoreRows: false };
    const fetchCap = Math.min(batchSize, maxRows);
    const rawRows = !keyset
      ? (initialStmt ??= db.prepare(initialSql)).all(...initialParams, fetchCap + 1)
      : (keysetStmt ??= db.prepare(keysetSql)).all(...baseParams, keyset.createdAtMs, keyset.createdAtMs, keyset.rowid, fetchCap + 1);
    const hasMoreRows = rawRows.length > fetchCap;
    const rows = hasMoreRows ? rawRows.slice(0, fetchCap) : rawRows;
    if (rows.length > 0) {
      const last = rows[rows.length - 1];
      keyset = { createdAtMs: last.createdAtMs, rowid: last.rowid };
    }
    if (!hasMoreRows) exhausted = true;
    return { rows, hasMoreRows };
  };
}

function openPeekStream(gen) {
  let buffered = null;
  let exhausted = false;
  return {
    async peek() {
      if (exhausted) return null;
      if (buffered !== null) return buffered;
      const res = await gen.next();
      if (res.done) { exhausted = true; return null; }
      buffered = res.value;
      return buffered;
    },
    async take() {
      const val = await this.peek();
      if (val !== null) buffered = null;
      return val;
    },
    async close() {
      exhausted = true;
      buffered = null;
      await gen.return?.();
    },
  };
}

function insertTopKByRefDesc(topK, item, maxLen) {
  if (maxLen <= 0 || (topK.length >= maxLen && item.ref <= topK[topK.length - 1].ref)) return;
  let lo = 0;
  let hi = topK.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (topK[mid].ref > item.ref) lo = mid + 1;
    else hi = mid;
  }
  topK.splice(lo, 0, item);
  if (topK.length > maxLen) topK.pop();
}


export {
  createKeysetBatchReader,
  openPeekStream,
  insertTopKByRefDesc,
};

export const timelineMethods = {
  _createOutwardReplyReceiptResolver() {
    const selectReplyOutputsStmt = this.indexDb.prepare(`
      SELECT sourceId, turnSeq, content
      FROM source_turns
      WHERE agentId = ? AND channel = ? AND sessionId = ?
        AND turnSeq > ? AND turnSeq <= ?
        AND kind = 'context' AND role = 'function_call_output'
      ORDER BY turnSeq ASC
    `);
    const callIdCache = new Map();
    const getCallId = async (sourceId) => {
      if (callIdCache.has(sourceId)) return callIdCache.get(sourceId);
      let cid = null;
      try { cid = (await this.shared.readSource(sourceId))?.original?.item?.call_id ?? null; }
      catch { /* synthetic source without original */ }
      callIdCache.set(sourceId, cid);
      return cid;
    };
    return async (row) => {
      const candidates = selectReplyOutputsStmt.all(row.agentId, row.channel, row.sessionId, row.turnSeq, row.turnSeq + 16);
      if (!candidates.length) return 'unconfirmed';
      const callId = await getCallId(row.sourceId);
      if (callId) {
        for (const outRow of candidates) {
          if (await getCallId(outRow.sourceId) === callId) return classifyReplyReceipt(outRow.content);
        }
        return 'unconfirmed';
      }
      const nextOut = candidates.find((o) => o.turnSeq === row.turnSeq + 1);
      return !nextOut || await getCallId(nextOut.sourceId) ? 'unconfirmed' : classifyReplyReceipt(nextOut.content);
    };
  },

  async recallUnpromoted({
    limit = 15,
    scanLimit = 300,
    channel = null,
    agentId = null,
    excludeAutomation = true,
    beforeCreatedAt = null,
    beforeRowid = null,
    beforeCreatedAtMs = null,
  } = {}) {
    await this.ensureReady();
    const cap = Math.max(1, Math.min(100, Number(limit) || 15));
    const scanCap = Math.max(1, Math.min(2000, Number(scanLimit) || 300));
    const cleanAgent = agentId || null;
    const cleanChannel = channel || null;
    const skipAutomation = excludeAutomation !== false;

    const parsedMs = resolveTimeCursor({ beforeCreatedAt, beforeCreatedAtMs });
    const parsedRowid = parsePositiveInt(beforeRowid, { field: 'beforeRowid', code: 'INVALID_CURSOR' });

    const shortEdges = this.indexDb.prepare(
      "SELECT dst_ref, edge_type FROM ref_edges WHERE edge_type IN ('cites_short', 'bookmarks_short')",
    ).all();
    const promotedPrefixes = [];
    const bookmarkPrefixes = [];
    for (const e of shortEdges) {
      if (!e.dst_ref.startsWith('src:')) continue;
      const prefix = e.dst_ref.slice(4);
      if (e.edge_type === 'bookmarks_short') bookmarkPrefixes.push(prefix);
      else promotedPrefixes.push(prefix);
    }

    const lanesLive = Boolean(this._recall && recallState(this._recall).live);
    const resolveReceipt = (!lanesLive && skipAutomation) ? this._createOutwardReplyReceiptResolver() : null;

    let scanned = 0;
    let alreadyReferenced = 0;
    let triagedByBookmark = 0;
    let lastRow = null;
    let hasMore = false;
    const unpromoted = [];

    let keysetMs = parsedMs;
    let keysetRowid = parsedRowid;
    let hasKeysetTie = parsedMs !== null && parsedRowid !== null;
    const batchTarget = shortEdges.length === 0 ? Math.min(scanCap, cap) : Math.min(scanCap, Math.max(cap * 2, 64));

    while (scanned < scanCap) {
      const remainingScan = scanCap - scanned;
      const fetchCap = shortEdges.length === 0 && lanesLive
        ? Math.min(remainingScan, cap - unpromoted.length)
        : Math.min(remainingScan, Math.max(batchTarget, cap - unpromoted.length));
      if (fetchCap <= 0) break;

      const conds = [];
      const params = [];
      if (lanesLive) {
        conds.push(
          skipAutomation
            ? "r.tier = 'said' AND (r.replyConfirmed IS NULL OR r.replyConfirmed = 1)"
            : "r.tier IN ('said', 'did', 'saw', 'sys')",
        );
      } else {
        conds.push("r.content != ''");
      }
      if (cleanAgent) { conds.push('r.agentId = ?'); params.push(cleanAgent); }
      if (cleanChannel) { conds.push('r.channel = ?'); params.push(cleanChannel); }
      if (keysetMs !== null && keysetRowid !== null && hasKeysetTie) {
        conds.push('r.createdAtMs <= ? AND (r.createdAtMs < ? OR r.rowid < ?)');
        params.push(keysetMs, keysetMs, keysetRowid);
      } else if (keysetMs !== null) {
        conds.push('r.createdAtMs < ?');
        params.push(keysetMs);
      } else if (keysetRowid !== null) {
        conds.push('r.rowid < ?');
        params.push(keysetRowid);
      }
      conds.push(`NOT EXISTS (
        SELECT 1 FROM ref_edges e
        WHERE e.dst_ref = 'src:' || r.sourceId
          AND e.edge_type IN ('cites', 'bookmarks')
      )`);

      const rawRows = lanesLive
        ? this.indexDb.prepare(`
            SELECT r.rowid, r.sourceId, r.agentId, r.channel, r.sessionId, r.role, r.tier, r.text, r.createdAt, r.createdAtMs, r.replyConfirmed
            FROM recall_rows r
            WHERE ${conds.join(' AND ')}
            ORDER BY r.createdAtMs DESC, r.rowid DESC
            LIMIT ?
          `).all(...params, fetchCap + 1)
        : this.indexDb.prepare(`
            SELECT r.rowid, r.sourceId, r.agentId, r.channel, r.sessionId, r.turnSeq, r.kind, r.role, r.content, r.createdAt, r.createdAtMs
            FROM source_turns r
            WHERE ${conds.join(' AND ')}
            ORDER BY r.createdAtMs DESC, r.rowid DESC
            LIMIT ?
          `).all(...params, fetchCap + 1);

      const batchHasMore = rawRows.length > fetchCap;
      const rows = rawRows.slice(0, fetchCap);
      if (!rows.length) break;

      let stoppedFull = false;
      for (const r of rows) {
        let snippet;
        if (lanesLive) {
          snippet = excerptText(r.text, 180) || null;
        } else {
          if (SKIPPED_SOURCE_KINDS.has(r.kind) || r.role === 'trace') {
            scanned++;
            lastRow = r;
            continue;
          }
          snippet = skipAutomation
            ? (await classifyStoredSource(r, { skipAutomation: true, allowDaily: true, resolveReceipt }))?.snippet ?? null
            : excerptText(r.content, 180) || null;
        }
        if (!snippet) {
          scanned++;
          lastRow = r;
          continue;
        }

        const inPromoted = promotedPrefixes.length > 0 && promotedPrefixes.some((p) => r.sourceId.startsWith(p));
        const inBookmark = bookmarkPrefixes.length > 0 && bookmarkPrefixes.some((p) => r.sourceId.startsWith(p));
        if (inPromoted || inBookmark) {
          scanned++;
          alreadyReferenced++;
          if (!inPromoted && inBookmark) triagedByBookmark++;
          lastRow = r;
          continue;
        }

        if (unpromoted.length >= cap) {
          hasMore = true;
          stoppedFull = true;
          break;
        }

        scanned++;
        lastRow = r;
        unpromoted.push({
          ref: `src:${r.sourceId}`,
          citation: `[src:${r.sourceId}]`,
          channel: r.channel,
          role: r.role,
          createdAt: r.createdAt || null,
          snippet,
          sessionId: r.sessionId,
          cursor: { beforeCreatedAtMs: r.createdAtMs, beforeRowid: r.rowid },
        });
      }

      if (stoppedFull) break;
      if (batchHasMore) {
        if (unpromoted.length >= cap || scanned >= scanCap) {
          hasMore = true;
          break;
        }
        const tail = rows[rows.length - 1];
        keysetMs = tail.createdAtMs;
        keysetRowid = tail.rowid;
        hasKeysetTie = true;
        continue;
      }
      break;
    }

    const nextCursor = hasMore && lastRow
      ? {
          beforeCreatedAt: safeCursorIso(lastRow.createdAt, lastRow.createdAtMs),
          beforeCreatedAtMs: lastRow.createdAtMs,
          beforeRowid: lastRow.rowid,
        }
      : null;

    return {
      scanned,
      alreadyReferenced,
      triagedByBookmark,
      unpromotedCount: unpromoted.length,
      hasMore,
      nextCursor,
      hits: unpromoted,
    };
  },

  _classifyEntryForTimeline(r, { notebookFilter, bookmarkStatusFilter }) {
    const meta = inspectEntryMeta(r);
    if (notebookFilter !== 'all' && meta.notebook !== notebookFilter) return null;
    if (meta.notebook === 'watchlist' && bookmarkStatusFilter !== 'all' && (meta.bookmarkStatus ?? 'watching') !== bookmarkStatusFilter) {
      return null;
    }
    let refs = [];
    try { refs = JSON.parse(r.refsJson || '[]'); } catch {}
    return {
      notebook: meta.notebook,
      layer: 'L1',
      ref: `note:${r.entryId}`,
      citation: `[note:${r.entryId}]`,
      kind: r.entryKind,
      horizon: meta.horizon,
      bookmarkStatus: meta.bookmarkStatus,
      promotedTo: meta.promotedTo,
      title: r.title || null,
      channel: null,
      role: null,
      refs,
      createdAt: r.createdAt || null,
      createdAtMs: r.createdAtMs,
      snippet: excerptText(meta.cleanBody || r.title || '', 200),
      agentId: r.agentId || null,
    };
  },

  async timeline({
    notebook = 'all',
    includeSources = true,
    includeNotes = true,
    excludeAutomation = null,
    bookmarkStatus = 'watching',
    includeUndated = false,
    maxScanSources = 10000,
    since = null,
    until = null,
    beforeCreatedAt = null,
    beforeCreatedAtMs = null,
    beforeRef = null,
    agentId = null,
    channel = null,
    limit = 20,
  } = {}) {
    await this.ensureReady();

    const cleanNotebook = parseEnumString(notebook, ['all', ...NOTEBOOK_KINDS], 'notebook', 'INVALID_TIMELINE_FILTER');
    const cleanBookmarkStatus = parseEnumString(bookmarkStatus, ['all', ...BOOKMARK_STATUSES], 'bookmarkStatus', 'INVALID_TIMELINE_FILTER');
    if (excludeAutomation !== null && excludeAutomation !== undefined && typeof excludeAutomation !== 'boolean') {
      throw fail('INVALID_TIMELINE_FILTER', 'excludeAutomation must be a boolean or null');
    }
    const skipAutomation = excludeAutomation ?? (cleanNotebook === 'daily');
    if (typeof includeUndated !== 'boolean') throw fail('INVALID_TIMELINE_FILTER', 'includeUndated must be a boolean');

    const cap = parsePositiveInt(limit, { fallback: 20, max: 100, field: 'limit', code: 'INVALID_TIMELINE_FILTER' });
    const scanCap = parsePositiveInt(maxScanSources, { fallback: 10000, max: 50000, field: 'maxScanSources', code: 'INVALID_TIMELINE_FILTER' });

    const sinceMs = parseIsoTimestamp(since, 'since', 'INVALID_TIMELINE_FILTER');
    const untilMs = parseIsoTimestamp(until, 'until', 'INVALID_TIMELINE_FILTER');
    if (sinceMs !== null && untilMs !== null && sinceMs > untilMs) {
      throw fail('INVALID_TIMELINE_FILTER', 'since must not be after until');
    }

    const cursorMs = resolveTimeCursor({ beforeCreatedAt, beforeCreatedAtMs });
    let cursorRef = null;
    if (beforeRef !== null && beforeRef !== undefined && beforeRef !== '') {
      if (typeof beforeRef !== 'string') throw fail('INVALID_CURSOR', 'beforeRef must be a string');
      cursorRef = beforeRef.trim() || null;
      if (cursorRef && cursorMs === null) throw fail('INVALID_CURSOR', 'beforeRef requires beforeCreatedAt or beforeCreatedAtMs');
    }

    const cleanAgent = agentId || null;
    const cleanChannel = channel || null;
    const wantNotes = includeNotes !== false;
    const wantSources = includeSources !== false && cleanNotebook !== 'watchlist';
    const allowDaily = cleanNotebook === 'all' || cleanNotebook === 'daily';

    const effectiveUpperMs = untilMs !== null && cursorMs !== null ? Math.min(untilMs, cursorMs) : (untilMs ?? cursorMs);
    const upperExclusive = cursorRef === null && cursorMs !== null && effectiveUpperMs === cursorMs;
    const batchSize = Math.min(256, Math.max(cap * 4, 64));

    const passesCursor = (item) => (
      cursorMs === null || item.createdAtMs < cursorMs || (item.createdAtMs === cursorMs && cursorRef !== null && item.ref < cursorRef)
    );
    const appendLowerTimeBounds = (conds, params) => {
      if (!includeUndated && (sinceMs === null || sinceMs <= 0)) conds.push('createdAtMs > 0');
      else if (sinceMs !== null) { conds.push('createdAtMs >= ?'); params.push(sinceMs); }
    };

    const self = this;
    async function* noteStream() {
      if (!wantNotes) return;
      const baseConds = [];
      const baseParams = [];
      if (cleanAgent) { baseConds.push('agentId = ?'); baseParams.push(cleanAgent); }
      appendLowerTimeBounds(baseConds, baseParams);
      const readNextBatch = createKeysetBatchReader(self.indexDb, {
        table: 'indexed_entries',
        columns: 'rowid, entryId, entryKind, title, content, agentId, refsJson, rev, createdAt, createdAtMs',
        baseConds, baseParams, effectiveUpperMs, upperExclusive, batchSize,
      });
      while (true) {
        const { rows, hasMoreRows } = readNextBatch();
        if (!rows.length) break;
        for (const r of rows) {
          if (cursorMs !== null && r.createdAtMs === cursorMs && (cursorRef === null || `note:${r.entryId}` >= cursorRef)) continue;
          const item = self._classifyEntryForTimeline(r, { notebookFilter: cleanNotebook, bookmarkStatusFilter: cleanBookmarkStatus });
          if (item && passesCursor(item)) yield item;
        }
        if (!hasMoreRows) break;
      }
    }

    const lanesLive = Boolean(this._recall && recallState(this._recall).live);
    const s0State = { scannedSources: 0, truncated: false, stopMs: null, lastScannedRow: null };
    async function* sourceStream() {
      if (!wantSources) return;
      if (lanesLive) {
        const baseConds = [];
        if (cleanNotebook === 'daily') {
          baseConds.push("tier = 'said'", "(replyConfirmed IS NULL OR replyConfirmed = 1)");
        } else if (cleanNotebook === 'ops') {
          baseConds.push(skipAutomation ? "tier IN ('did', 'saw')" : "tier IN ('did', 'saw', 'sys')");
        } else {
          baseConds.push(skipAutomation ? "tier IN ('said', 'did', 'saw')" : "tier IN ('said', 'did', 'saw', 'sys')");
          baseConds.push("(tier != 'said' OR replyConfirmed IS NULL OR replyConfirmed = 1)");
        }
        const baseParams = [];
        if (cleanAgent) { baseConds.push('agentId = ?'); baseParams.push(cleanAgent); }
        if (cleanChannel) { baseConds.push('channel = ?'); baseParams.push(cleanChannel); }
        appendLowerTimeBounds(baseConds, baseParams);
        const readNextBatch = createKeysetBatchReader(self.indexDb, {
          table: 'recall_rows',
          columns: 'rowid, sourceId, agentId, channel, sessionId, role, tier, tool, text, createdAt, createdAtMs, replyConfirmed',
          baseConds, baseParams, effectiveUpperMs, upperExclusive, batchSize,
        });
        while (true) {
          const remainingBudget = scanCap - s0State.scannedSources;
          if (remainingBudget <= 0) break;
          const { rows, hasMoreRows } = readNextBatch(remainingBudget);
          if (!rows.length) break;
          for (const r of rows) {
            s0State.scannedSources++;
            s0State.lastScannedRow = r;
            if (cursorMs !== null && r.createdAtMs === cursorMs && (cursorRef === null || `src:${r.sourceId}` >= cursorRef)) continue;
            const snippet = excerptText(r.text, 200);
            if (!snippet) continue;
            const nb = r.tier === 'said' ? 'daily' : 'ops';
            if (cleanNotebook !== 'all' && nb !== cleanNotebook) continue;
            const item = {
              notebook: nb,
              layer: 'L0',
              ref: `src:${r.sourceId}`,
              citation: `[src:${r.sourceId}]`,
              kind: r.tier,
              horizon: null,
              bookmarkStatus: null,
              promotedTo: null,
              title: null,
              channel: r.channel || null,
              role: r.role || null,
              refs: [],
              createdAt: r.createdAt || null,
              createdAtMs: r.createdAtMs,
              snippet,
              agentId: r.agentId || null,
              sessionId: r.sessionId || null,
              ...(r.replyConfirmed !== null && r.replyConfirmed !== undefined ? { replyConfirmed: Boolean(r.replyConfirmed) } : {}),
            };
            if (passesCursor(item)) yield item;
          }
          if (s0State.scannedSources >= scanCap) {
            if (hasMoreRows) { s0State.truncated = true; s0State.stopMs = s0State.lastScannedRow.createdAtMs; }
            break;
          }
          if (!hasMoreRows) break;
        }
        return;
      }
      const baseConds = ["content != ''"];
      const baseParams = [];
      if (cleanAgent) { baseConds.push('agentId = ?'); baseParams.push(cleanAgent); }
      if (cleanChannel) { baseConds.push('channel = ?'); baseParams.push(cleanChannel); }
      appendLowerTimeBounds(baseConds, baseParams);
      const readNextBatch = createKeysetBatchReader(self.indexDb, {
        table: 'source_turns',
        columns: "rowid, sourceId, agentId, channel, sessionId, turnSeq, kind, role, CASE WHEN kind IN ('handoff', 'checkpoint', 'legacy-foundation-record') OR role = 'trace' THEN '' ELSE content END AS content, createdAt, createdAtMs",
        baseConds, baseParams, effectiveUpperMs, upperExclusive, batchSize,
      });
      const resolveReceipt = allowDaily ? self._createOutwardReplyReceiptResolver() : null;
      while (true) {
        const remainingBudget = scanCap - s0State.scannedSources;
        if (remainingBudget <= 0) break;
        const { rows, hasMoreRows } = readNextBatch(remainingBudget);
        if (!rows.length) break;
        for (const r of rows) {
          s0State.scannedSources++;
          s0State.lastScannedRow = r;
          if (cursorMs !== null && r.createdAtMs === cursorMs && (cursorRef === null || `src:${r.sourceId}` >= cursorRef)) continue;
          const classified = await classifyStoredSource(r, { skipAutomation, allowDaily, resolveReceipt });
          if (!classified || (cleanNotebook !== 'all' && classified.notebook !== cleanNotebook)) continue;
          const item = {
            notebook: classified.notebook,
            layer: 'L0',
            ref: `src:${r.sourceId}`,
            citation: `[src:${r.sourceId}]`,
            kind: r.kind,
            horizon: null,
            bookmarkStatus: null,
            promotedTo: null,
            title: null,
            channel: r.channel || null,
            role: r.role || null,
            refs: [],
            createdAt: r.createdAt || null,
            createdAtMs: r.createdAtMs,
            snippet: classified.snippet,
            agentId: r.agentId || null,
            sessionId: r.sessionId || null,
          };
          if (passesCursor(item)) yield item;
        }
        if (s0State.scannedSources >= scanCap) {
          if (hasMoreRows) { s0State.truncated = true; s0State.stopMs = s0State.lastScannedRow.createdAtMs; }
          break;
        }
        if (!hasMoreRows) break;
      }
    }

    const s1 = openPeekStream(noteStream());
    const s0 = openPeekStream(sourceStream());
    const collected = [];
    let hasMoreLookahead = false;
    try {
      while (collected.length <= cap) {
        const p1 = await s1.peek();
        const p0 = await s0.peek();
        if (!p1 && !p0) break;
        if (!p0 && s0State.truncated && p1 && p1.createdAtMs <= s0State.stopMs) break;
        if (collected.length === cap) { hasMoreLookahead = true; break; }
        const targetMs = p1 && p0 ? Math.max(p1.createdAtMs, p0.createdAtMs) : (p1 ? p1.createdAtMs : p0.createdAtMs);
        const keepCap = (cap - collected.length) + 1;
        const topK = [];
        while (true) {
          const h0 = await s0.peek();
          if (!h0 || h0.createdAtMs !== targetMs) break;
          insertTopKByRefDesc(topK, await s0.take(), keepCap);
        }
        const s0HitCapInTargetMs = s0State.truncated && s0State.stopMs === targetMs && (collected.length + topK.length) <= cap;
        if (!s0HitCapInTargetMs) {
          while (true) {
            const h1 = await s1.peek();
            if (!h1 || h1.createdAtMs !== targetMs) break;
            insertTopKByRefDesc(topK, await s1.take(), keepCap);
          }
        }
        collected.push(...topK);
        if (s0HitCapInTargetMs) break;
      }
    } finally {
      await s1.close();
      await s0.close();
    }

    const items = collected.slice(0, cap);
    const counts = { daily: 0, ops: 0, watchlist: 0 };
    for (const item of items) {
      if (Object.hasOwn(counts, item.notebook)) counts[item.notebook]++;
    }
    const lastItem = items.at(-1) || null;
    const lastScannedPoint = s0State.lastScannedRow
      ? {
          createdAt: s0State.lastScannedRow.createdAt || null,
          createdAtMs: s0State.lastScannedRow.createdAtMs,
          ref: `src:${s0State.lastScannedRow.sourceId}`,
        }
      : null;
    const pickOlderPoint = (a, b) => {
      if (!a) return b;
      if (!b) return a;
      return a.createdAtMs !== b.createdAtMs ? (a.createdAtMs < b.createdAtMs ? a : b) : (a.ref <= b.ref ? a : b);
    };

    const truncatedByScanCap = s0State.truncated;
    const hasMore = collected.length > cap || hasMoreLookahead || (truncatedByScanCap && Boolean(lastScannedPoint || lastItem));
    const cursorPoint = !hasMore ? null
      : (collected.length > cap || hasMoreLookahead) ? lastItem
      : pickOlderPoint(lastItem, lastScannedPoint);
    const nextCursor = cursorPoint
      ? {
          beforeCreatedAt: safeCursorIso(cursorPoint.createdAt, cursorPoint.createdAtMs),
          beforeCreatedAtMs: cursorPoint.createdAtMs,
          beforeRef: cursorPoint.ref,
        }
      : null;

    return {
      notebook: cleanNotebook,
      totalReturned: items.length,
      counts,
      scannedSources: s0State.scannedSources,
      truncatedByScanCap,
      hasMore,
      nextCursor,
      items,
    };
  },
};
