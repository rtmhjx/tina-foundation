import { randomUUID } from 'node:crypto';
import { segmentForFts } from './text.mjs';
import { recallBrowse, recallSearch, recallState, SEARCH_SCOPES } from './recall.mjs';
import { excerptText } from './handoff-format.mjs';
import {
  BOOKMARK_STATUSES,
  NOTE_HORIZONS,
  TAGS_COMMENT_GLOBAL_RE,
  fail,
  inspectEntryMeta,
  normalizeHorizonFilter,
  parseBookmarkStatus,
  parseCreatedAtMs,
  parseNoteHorizon,
  resolveCreatedAtIso,
  resolveNoteHorizon,
  sanitizeId,
  setMarkdownSection,
  sha256,
  stripEntryMeta,
} from './core-helpers.mjs';

export const notesMethods = {
  async _verifyRefs(rawRefs = [], allowUnverified = this.allowUnverifiedRefs) {
    const normalized = [];
    const unverified = [];
    for (const raw of rawRefs) {
      if (!raw || !String(raw).trim()) continue;
      const r = String(raw).trim().replace(/^\[|\]$/g, '');
      if (r.startsWith('src:')) {
        let srcId = r.slice(4);
        try {
          await this.shared.readSource(srcId);
          normalized.push(`src:${srcId}`);
        } catch {
          // Abbreviated refs (as shown by the tools) are stored in full so they stay exact forever.
          const fullId = this._resolveShortSourceId(srcId);
          if (fullId) {
            normalized.push(`src:${fullId}`);
            continue;
          }
          let syncedOk = false;
          if (!this.sharedSourcesDb) {
            try {
              await this.shared.syncSources();
              await this.shared.readSource(srcId);
              syncedOk = true;
            } catch {}
          }
          if (syncedOk) {
            normalized.push(`src:${srcId}`);
          } else {
            if (!allowUnverified) throw fail('UNVERIFIED_SOURCE_REF', `Source "${r}" not found in L0. Check sourceId via mem_search first.`);
            unverified.push(`src:${srcId}`);
            normalized.push(`src:${srcId}`);
          }
        }
      } else if (r.startsWith('note:') || r.startsWith('bookmark:') || /^L[1-9]\d*:/.test(r)) {
        const entryId = r.slice(r.indexOf(':') + 1);
        try {
          const entry = await this.shared.readEntry({ id: entryId });
          normalized.push(`${entry.level}:${entry.id}`);
        } catch {
          if (!allowUnverified) throw fail('UNVERIFIED_SOURCE_REF', `Note "${r}" not found in archive. Check via mem_search first.`);
          unverified.push(r);
          normalized.push(r.startsWith('note:') || r.startsWith('bookmark:') ? `L1:${entryId}` : r);
        }
      } else {
        throw fail('INVALID_REF', `Invalid reference "${r}". Expected src:<id>, note:<id>, bookmark:<id>, or L1:<id>.`);
      }
    }
    return { refs: [...new Set(normalized)], unverified };
  },

  async addNote({
    noteId,
    kind = 'memo',
    title,
    content,
    append = false,
    section = null,
    reason = '',
    agentId = this.defaultBotId,
    refs = [],
    tags = [],
    horizon = null,
    allowUnverifiedRefs = true,
    createdAt = null,
    operationId = randomUUID(),
  } = {}) {
    const cleanAgent = sanitizeId(agentId) || this.defaultBotId;
    await this.ensureReady(cleanAgent, { syncIndex: false });

    const useAppend = Boolean(append);
    const cleanSection = section === null || section === undefined ? '' : String(section).trim();
    if (useAppend && cleanSection) {
      throw fail('CONFLICTING_NOTE_MODE', 'append and section cannot be used together');
    }

    const rawContent = String(content ?? '').replace(/\r\n/g, '\n').trim();
    if (!rawContent && !cleanSection) throw fail('EMPTY_NOTE', 'Note content cannot be empty');

    const id = noteId
      ? sanitizeId(String(noteId).replace(/^(?:note|L\d+):/, ''))
      : `memo-${sha256(`${cleanAgent}\n${operationId}`).slice(0, 24)}`;

    let existing = null;
    if (noteId && (useAppend || cleanSection)) {
      try {
        existing = await this.shared.readEntry({ id });
      } catch (err) {
        if (err.code !== 'ENTRY_NOT_FOUND') throw err;
      }
    }

    let cleanHorizon = null;
    if (horizon !== null && horizon !== undefined && String(horizon).trim() !== '') {
      const normalized = String(horizon).trim().toLowerCase();
      if (!NOTE_HORIZONS.includes(normalized)) {
        throw fail('INVALID_HORIZON', `Invalid horizon "${horizon}". Expected one of: ${NOTE_HORIZONS.join(', ')}`);
      }
      cleanHorizon = normalized;
    }

    const existingTags = [];
    if (existing?.content) {
      for (const m of String(existing.content).matchAll(TAGS_COMMENT_GLOBAL_RE)) {
        for (const t of m[1].split(',').map((s) => s.trim()).filter(Boolean)) {
          if (!existingTags.includes(t)) existingTags.push(t);
        }
      }
    }
    const mergedTags = [...new Set([...existingTags, ...(Array.isArray(tags) ? tags.map((t) => String(t).trim()).filter(Boolean) : [])])];

    let cleanContent = rawContent;
    if (mergedTags.length) cleanContent = cleanContent.replace(/<!--\s*tags:\s*[^>\n]*-->/gi, '');
    if (cleanHorizon) cleanContent = cleanContent.replace(/<!--\s*horizon:\s*[^>\n]*-->/gi, '');
    cleanContent = cleanContent.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

    let finalBody = cleanContent;
    if (useAppend) {
      if (!cleanContent) throw fail('EMPTY_NOTE', 'Note content cannot be empty');
      const prevBody = existing ? stripEntryMeta(existing.content || '').trim() : '';
      finalBody = prevBody ? `${prevBody}\n\n${cleanContent}` : cleanContent;
    } else if (cleanSection) {
      if (!existing && !cleanContent) throw fail('EMPTY_NOTE', 'Note content cannot be empty');
      const prevBody = existing ? stripEntryMeta(existing.content || '') : '';
      finalBody = setMarkdownSection(prevBody, cleanSection, cleanContent, '备忘').trim();
    } else if (!finalBody) {
      throw fail('EMPTY_NOTE', 'Note content cannot be empty');
    }

    const cleanTitle = String(title || '').trim() || existing?.title || (finalBody || cleanSection).slice(0, 36);
    const resolvedCreatedAt = resolveCreatedAtIso(createdAt);
    const mergedRawRefs = existing && (useAppend || cleanSection)
      ? [...new Set([...(existing.refs || []), ...(Array.isArray(refs) ? refs : [])])]
      : refs;
    const verified = await this._verifyRefs(mergedRawRefs, allowUnverifiedRefs);
    const dedupedRefs = [...new Set(verified.refs)];
    const effectiveHorizon = cleanHorizon ?? (existing ? parseNoteHorizon(existing.content || '') : null);
    const metaComments = [
      ...(mergedTags.length ? [`<!-- tags: ${mergedTags.join(', ')} -->`] : []),
      ...(effectiveHorizon ? [`<!-- horizon: ${effectiveHorizon} -->`] : []),
    ];
    const bodyWithMeta = metaComments.length
      ? (finalBody ? `${finalBody}\n\n${metaComments.join('\n')}` : metaComments.join('\n'))
      : finalBody;

    const receipt = await this.shared.writeEntry({
      botId: cleanAgent,
      id,
      level: 'L1',
      title: cleanTitle,
      content: bodyWithMeta,
      refs: dedupedRefs,
      operationId,
      entryKind: kind,
      reason,
      createdAt: resolvedCreatedAt,
    });
    await this._syncDerivedIndex();

    return {
      noteId: id,
      ref: `note:${id}`,
      gitEntryRef: `L1:${id}`,
      citation: `[note:${id}]`,
      title: cleanTitle,
      horizon: cleanHorizon ?? resolveNoteHorizon({ content: bodyWithMeta, title: cleanTitle, entryId: id }),
      commitId: receipt.commitId.slice(0, 12),
      previousRev: receipt.result?.previousRev?.slice(0, 12) ?? null,
      status: receipt.status,
      createdAt: resolvedCreatedAt,
      ...(verified.unverified.length ? { unverifiedRefs: verified.unverified } : {}),
    };
  },

  async addBookmark({
    bookmarkId,
    title,
    content,
    refs,
    status = 'watching',
    promotedTo = null,
    tags = [],
    agentId = this.defaultBotId,
    allowUnverifiedRefs = this.allowUnverifiedRefs,
    createdAt = null,
    operationId = randomUUID(),
  } = {}) {
    const cleanAgent = sanitizeId(agentId) || this.defaultBotId;
    await this.ensureReady(cleanAgent, { syncIndex: false });

    const cleanStatus = status === undefined ? 'watching' : String(status ?? '').trim().toLowerCase();
    if (!BOOKMARK_STATUSES.includes(cleanStatus)) {
      throw fail('INVALID_BOOKMARK_STATUS', `Invalid bookmark status "${status}". Expected one of: ${BOOKMARK_STATUSES.join(', ')}`);
    }

    const cleanPromotedTo = promotedTo === null || promotedTo === undefined
      ? null
      : (String(promotedTo).replace(/[\r\n>]+/g, ' ').trim() || null);
    if (cleanPromotedTo && cleanStatus !== 'promoted') {
      throw fail('INVALID_BOOKMARK_STATUS', 'promotedTo is only allowed when status is "promoted"');
    }

    const strippedId = bookmarkId ? sanitizeId(String(bookmarkId).trim().replace(/^(?:bookmark|note|L\d+):/i, '')) : '';
    const id = strippedId || `bm-${sha256(`${cleanAgent}\n${operationId}`).slice(0, 20)}`;

    let existing = null;
    if (strippedId) {
      try { existing = await this.shared.readEntry({ id }); }
      catch (err) { if (err.code !== 'ENTRY_NOT_FOUND') throw err; }
    }
    if (existing && existing.entryKind !== 'bookmark') {
      throw fail('NOT_A_BOOKMARK', `Entry "${id}" has kind "${existing.entryKind || 'entry'}" and cannot be overwritten as a bookmark`);
    }

    const rawContent = String((content !== undefined ? content : existing?.content) ?? '').replace(/\r\n/g, '\n').trim();
    if (!rawContent) throw fail('EMPTY_NOTE', 'Bookmark content cannot be empty');

    let cleanContent = rawContent.replace(/<!--\s*(?:horizon|notebook|bookmark-status|promoted-to):\s*[^>]*-->/gi, '');
    if (tags?.length) cleanContent = cleanContent.replace(/<!--\s*tags:\s*[^>\n]*-->/gi, '');
    cleanContent = cleanContent.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    if (!cleanContent) throw fail('EMPTY_NOTE', 'Bookmark content cannot be empty');

    const cleanTitle = String((title !== undefined ? title : existing?.title) || '').trim() || excerptText(cleanContent, 36);

    const hasExplicitCreatedAt = createdAt !== null && createdAt !== undefined && !(typeof createdAt === 'string' && !createdAt.trim());
    let resolvedCreatedAt;
    if (hasExplicitCreatedAt) {
      resolvedCreatedAt = resolveCreatedAtIso(createdAt);
    } else if (existing) {
      try { resolvedCreatedAt = resolveCreatedAtIso(existing.createdAt); }
      catch { resolvedCreatedAt = new Date().toISOString(); }
    } else {
      resolvedCreatedAt = resolveCreatedAtIso(null);
    }

    const finalRefs = refs === undefined
      ? (existing ? [...(existing.refs || [])] : [])
      : (await this._verifyRefs(refs, allowUnverifiedRefs)).refs;

    const metaComments = [
      ...(tags?.length ? [`<!-- tags: ${tags.join(', ')} -->`] : []),
      '<!-- notebook: watchlist -->',
      `<!-- bookmark-status: ${cleanStatus} -->`,
      ...(cleanPromotedTo ? [`<!-- promoted-to: ${cleanPromotedTo} -->`] : []),
    ];
    const bodyWithMeta = `${cleanContent}\n\n${metaComments.join('\n')}`;

    const receipt = await this.shared.writeEntry({
      botId: cleanAgent,
      id,
      level: 'L1',
      title: cleanTitle,
      content: bodyWithMeta,
      refs: finalRefs,
      operationId,
      entryKind: 'bookmark',
      reason: cleanPromotedTo ? `bookmark:${cleanStatus} -> ${cleanPromotedTo}` : `bookmark:${cleanStatus}`,
      createdAt: resolvedCreatedAt,
    });
    await this._syncDerivedIndex();

    return {
      bookmarkId: id,
      ref: `note:${id}`,
      gitEntryRef: `L1:${id}`,
      citation: `[note:${id}]`,
      notebook: 'watchlist',
      status: cleanStatus,
      promotedTo: cleanPromotedTo,
      title: cleanTitle,
      refs: finalRefs,
      commitId: receipt.commitId.slice(0, 12),
      previousRev: receipt.result?.previousRev?.slice(0, 12) ?? null,
      createdAt: resolvedCreatedAt,
    };
  },

  async search({ retrieval = 'auto', legacyScope = null, ...args } = {}) {
    normalizeHorizonFilter(args.horizon);
    normalizeHorizonFilter(args.excludeHorizon);
    const query = String(args.query || '').trim();
    const result = await this._lexicalSearch(args);
    return {
      ...result,
      retrieval: { requested: retrieval, mode: 'lexical', reason: !query ? 'browse' : args.scope === 'notes' ? 'notes-only' : undefined },
    };
  },

  _buildNoteSearchHit(r, noteHorizon, { snippetMax = 300, score } = {}) {
    const meta = inspectEntryMeta(r, noteHorizon);
    const rawContent = String(r.content ?? '');
    const snippetSource = meta.cleanBody || rawContent;
    return {
      type: 'note',
      ref: `note:${r.entryId}`,
      citation: `[note:${r.entryId}]`,
      kind: r.entryKind,
      horizon: meta.horizon,
      notebook: meta.notebook,
      ...(r.entryKind === 'bookmark' ? { bookmarkStatus: meta.bookmarkStatus, promotedTo: meta.promotedTo } : {}),
      title: r.title,
      snippet: snippetSource.length > snippetMax ? `${snippetSource.slice(0, snippetMax)}${snippetMax > 300 ? '…' : ''}` : snippetSource,
      agentId: r.agentId,
      refs: JSON.parse(r.refsJson),
      rev: r.rev.slice(0, 12),
      createdAt: r.createdAt,
      ...(score !== undefined ? { score } : {}),
    };
  },

  async _lexicalSearch({
    query = '',
    scope = 'all',
    includeReasoning = false,
    limit = 12,
    agentId = null,
    channel = null,
    legacyScope = null,
    horizon = null,
    excludeHorizon = null,
    excludeAutomation = false,
    entryKind = null,
    excludeKind = null,
    includeDismissed = false,
  } = {}) {
    await this.ensureReady();
    const q = String(query || '').trim();
    const cap = Math.max(1, Math.min(50, Number(limit) || 12));
    const cleanScope = SEARCH_SCOPES.includes(scope) ? scope : 'all';
    const horizonFilter = normalizeHorizonFilter(horizon);
    const excludeHorizonFilter = normalizeHorizonFilter(excludeHorizon);
    const cleanEntryKind = entryKind || null;
    const cleanExcludeKind = excludeKind || null;
    const allowDismissed = Boolean(includeDismissed);
    const needPostFilterNotes = Boolean(horizonFilter || excludeHorizonFilter)
      || (!allowDismissed && cleanExcludeKind !== 'bookmark' && (!cleanEntryKind || cleanEntryKind === 'bookmark'));
    agentId ||= null;
    channel ||= null;
    const filters = { agentId, channel, legacyScope, excludeAutomation: Boolean(excludeAutomation) };
    const env = {
      db: this.indexDb,
      cache: this._recallCache,
      lanesLive: recallState(this._recall).live,
      legacyFts: this.recallOptions.legacyFts === true,
    };
    const wantNotes = cleanScope === 'all' || cleanScope === 'notes';

    const collectNotes = (iter, targetCount, snippetMax, ranked = false) => {
      const out = [];
      for (const r of iter) {
        if (!allowDismissed && r.entryKind === 'bookmark' && parseBookmarkStatus(r.content) === 'dismissed') continue;
        const noteHorizon = resolveNoteHorizon({ content: r.content, title: r.title, entryId: r.entryId });
        if (horizonFilter && !horizonFilter.has(noteHorizon)) continue;
        if (excludeHorizonFilter && excludeHorizonFilter.has(noteHorizon)) continue;
        const hit = this._buildNoteSearchHit(r, noteHorizon, {
          snippetMax,
          ...(ranked ? { score: Number((-r.rank).toFixed(3)) } : {}),
        });
        // Ranker inputs; stripped again before the hit leaves recallSearch.
        if (ranked) {
          Object.assign(hit, {
            _body: stripEntryMeta(r.content),
            _extra: `${r.previousText || ''} ${r.reason || ''} ${hit.refs.join(' ')}`,
            _bm25: -r.rank,
          });
        }
        out.push(hit);
        if (targetCount && out.length >= targetCount) break;
      }
      return out;
    };

    if (!q) {
      const notes = wantNotes && legacyScope === null
        ? (() => {
            const stmt = this.indexDb.prepare(`
              SELECT entryId, entryKind, title, content, agentId, refsJson, rev, createdAt FROM indexed_entries
              WHERE (? IS NULL OR agentId = ?) AND (? IS NULL OR entryKind = ?) AND (? IS NULL OR entryKind != ?)
              ORDER BY createdAtMs DESC, rowid DESC ${needPostFilterNotes ? '' : 'LIMIT ?'}
            `);
            const args = [agentId, agentId, cleanEntryKind, cleanEntryKind, cleanExcludeKind, cleanExcludeKind];
            return collectNotes(needPostFilterNotes ? stmt.iterate(...args) : stmt.all(...args, cap), cap, 300);
          })()
        : [];
      const sources = recallBrowse(env, { scope: cleanScope, cap, filters });
      const hits = [...notes, ...sources]
        .sort((a, b) => parseCreatedAtMs(b.createdAt) - parseCreatedAtMs(a.createdAt))
        .slice(0, cap);
      return { query: '', totalReturned: hits.length, hits };
    }

    this._searchStmts ??= {
      entriesFts: this.indexDb.prepare(`
        WITH fts_top AS MATERIALIZED (
          SELECT entryId, rank
          FROM entries_fts
          WHERE entries_fts MATCH ? AND rank MATCH 'bm25(0.0, 3.0, 1.8, 1.2)'
          ORDER BY rank ASC
          LIMIT ?
        )
        SELECT e.entryId, e.entryKind, e.title, e.content, e.previousText, e.reason, e.agentId, e.refsJson, e.rev, e.createdAt, e.createdAtMs, f.rank AS rank
        FROM fts_top f
        JOIN indexed_entries e ON e.entryId = f.entryId
        WHERE (? IS NULL OR e.agentId = ?) AND (? IS NULL OR e.entryKind = ?) AND (? IS NULL OR e.entryKind != ?)
        ORDER BY f.rank ASC, e.createdAtMs DESC, e.rowid DESC
      `),
    };

    // Two-phase note candidates: full-term (AND) matches first, single-term (OR) matches as backfill.
    const noteCandidates = ({ andExpr, orExpr, target }) => {
      const hasNoteSqlFilter = Boolean(agentId || cleanEntryKind || cleanExcludeKind || needPostFilterNotes);
      const noteLimit = hasNoteSqlFilter ? 4096 : Math.max(target * 2, 80);
      const seen = new Set();
      const out = [];
      for (const expr of [andExpr, orExpr]) {
        if (!expr || out.length >= target) continue;
        const rows = this._searchStmts.entriesFts.all(
          expr, noteLimit, agentId, agentId, cleanEntryKind, cleanEntryKind, cleanExcludeKind, cleanExcludeKind,
        ).filter((r) => !seen.has(r.entryId));
        for (const hit of collectNotes(rows, target - out.length, 360, true)) {
          seen.add(hit.ref.slice(5));
          out.push(hit);
        }
      }
      return out;
    };

    const { hits, diag } = recallSearch({ ...env, noteCandidates }, {
      query: q, scope: cleanScope, cap, includeReasoning: Boolean(includeReasoning), filters,
    });
    return { query: q, totalReturned: hits.length, hits, recall: diag };
  },
};
