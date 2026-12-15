import { recallState } from './recall.mjs';
import { isShortSourceId } from './budget.mjs';
import {
  DEFAULT_LEDGER_MAX_CHARS,
  GUIDE_FILE,
  LEDGER_ENTRY,
  SEED_FILE,
  botRelPath,
  charCount,
  computeRevision,
  entryNameArg,
  fail,
  gitLogFileAsync,
  gitShowFileAsync,
  inspectEntryMeta,
  normalizeRev,
  sliceLines1Based,
} from './core-helpers.mjs';

export const readMethods = {
  /**
   * Expand an abbreviated hashed source id (`<kind>:<8..63 hex>`) to the one stored id it prefixes.
   * Returns null when nothing matches; throws when the prefix is ambiguous.
   */
  _resolveShortSourceId(id) {
    if (!isShortSourceId(id)) return null;
    // Hex continuations all sort below 'g', so these are O(log N) range scans on indexed sourceId.
    const hi = `${id}g`;
    const byId = new Map();
    for (const r of this.indexDb.prepare(
      'SELECT sourceId, role, createdAt FROM recall_rows WHERE sourceId >= ? AND sourceId < ? LIMIT 4'
    ).all(id, hi)) {
      byId.set(r.sourceId, r);
    }
    if (byId.size < 4) {
      for (const r of this.indexDb.prepare(
        'SELECT sourceId FROM seen_sources WHERE sourceId >= ? AND sourceId < ? LIMIT 4'
      ).all(id, hi)) {
        if (!byId.has(r.sourceId)) byId.set(r.sourceId, { sourceId: r.sourceId, role: null, createdAt: null });
        if (byId.size >= 4) break;
      }
    }
    if (byId.size < 4) {
      for (const r of this.indexDb.prepare(
        'SELECT sourceId, role, createdAt FROM source_turns WHERE sourceId >= ? AND sourceId < ? LIMIT 4'
      ).all(id, hi)) {
        if (!byId.has(r.sourceId)) byId.set(r.sourceId, r);
        if (byId.size >= 4) break;
      }
    }
    const rows = [...byId.values()];
    if (rows.length > 1) {
      // Rare by construction (12 hex of a SHA-256); the full candidates let the caller pick without another search.
      const candidates = rows.map((r) => `src:${r.sourceId}`);
      throw Object.assign(
        fail('AMBIGUOUS_REF', `Reference "src:${id}" matches ${rows.length === 4 ? 'at least 4' : rows.length} sources; retry with one of the full ids:\n${
          rows.map((r) => `- src:${r.sourceId} (${r.role ?? 'record'} · ${r.createdAt || 'undated'})`).join('\n')}`),
        { candidates },
      );
    }
    return rows.length === 1 ? rows[0].sourceId : null;
  },

  async readRef(ref, {
    includeNeighbors = 3,
    includeReasoning = true,
    rev = 'HEAD',
    startLine,
    endLine,
    tailLines,
    includeAllRevisions = true,
    includeOriginal = true,
    fullNeighbors = true,
  } = {}) {
    const raw = String(ref || '').trim().replace(/^\[|\]$/g, '').replace(/^ref:/, '');
    const isGitOnlyRef = raw === 'guide'
      || raw === 'seed'
      || raw === 'self'
      || raw === 'TINA_SELF.md'
      || raw.startsWith('bot:')
      || raw.startsWith('note:')
      || raw.startsWith('bookmark:')
      || /^L[1-9]\d*:/.test(raw);
    await this.ensureReady(this.defaultBotId, { syncIndex: Boolean(raw) && !isGitOnlyRef });
    if (!raw) {
      throw fail('EMPTY_REF', 'ref is required ("note:...", "src:...", "ref:guide", "ref:seed", "bot:<agentId>", or "TINA_SELF.md")');
    }
    const cleanRev = normalizeRev(rev);
    const applyLineSlice = (obj) => {
      const sliced = sliceLines1Based(obj.content, { startLine, endLine, tailLines });
      if (!sliced.sliced) return { ...obj, totalLines: sliced.totalLines };
      return {
        ...obj,
        content: sliced.content,
        totalLines: sliced.totalLines,
        startLine: sliced.startLine,
        endLine: sliced.endLine,
        sliced: true,
      };
    };

    if (raw === 'guide') {
      const [guideInfo, revisions] = await Promise.all([
        this._guideInfo(cleanRev),
        gitLogFileAsync(this.authorityDir, GUIDE_FILE, 10),
      ]);
      return applyLineSlice({
        type: 'guide',
        ...guideInfo,
        citation: '[ref:guide]',
        revisions,
      });
    }

    if (raw === 'seed') {
      const [seedInfo, revisions] = await Promise.all([
        this._readSeedAsync(cleanRev),
        gitLogFileAsync(this.authorityDir, SEED_FILE, 10),
      ]);
      return applyLineSlice({
        type: 'seed',
        ...seedInfo,
        citation: '[ref:seed]',
        revisions,
      });
    }

    if (raw.startsWith('bot:')) {
      const spec = raw.slice(4);
      const slash = spec.indexOf('/');
      const targetAgentId = this._ledgerAgent(slash < 0 ? spec : spec.slice(0, slash));
      const entryName = entryNameArg(slash < 0 ? '' : spec.slice(slash + 1));
      const relPath = botRelPath(targetAgentId, entryName);
      let exists = false;
      let content = '';
      let commit = null;
      if (entryName === LEDGER_ENTRY) {
        if (this.ledgerMode === 'wal' && cleanRev === 'HEAD') {
          const view = await this._ledgerView(targetAgentId, 'HEAD');
          exists = view.exists;
          content = view.content;
          commit = view.rev;
        } else {
          const entry = await this._readLedgerEntry(targetAgentId, cleanRev);
          exists = entry.exists;
          content = entry.content;
          commit = entry.rev;
        }
      } else {
        const text = await gitShowFileAsync(this.authorityDir, relPath, cleanRev);
        exists = text !== null;
        content = text === null ? '' : String(text).replace(/\r\n/g, '\n');
      }
      const maxChars = this.ledgerMaxChars || DEFAULT_LEDGER_MAX_CHARS;
      const usedChars = charCount(content);
      return applyLineSlice({
        type: 'bot',
        ref: `bot:${targetAgentId}${entryName === LEDGER_ENTRY ? '' : `/${entryName}`}`,
        agentId: targetAgentId,
        entryName,
        path: relPath,
        exists,
        content,
        revision: computeRevision(content),
        chars: usedChars,
        ...(entryName === LEDGER_ENTRY ? { ledger: true, maxChars, usedChars, remainingChars: Math.max(0, maxChars - usedChars) } : {}),
        rev: commit ? String(commit).slice(0, 12) : null,
      });
    }

    if (raw === 'self' || raw === 'TINA_SELF.md') {
      const doc = await this.shared.readSelfCanvas({ rev: cleanRev });
      if (!doc.exists) throw fail('NOT_FOUND', `TINA_SELF.md not found at ${cleanRev}`);
      return applyLineSlice({ type: 'self', ref: 'TINA_SELF.md', content: doc.content, rev: doc.rev.slice(0, 12), stats: await this.stats({ syncIndex: false }) });
    }

    if (raw.startsWith('note:') || raw.startsWith('bookmark:') || /^L[1-9]\d*:/.test(raw)) {
      const id = raw.slice(raw.indexOf(':') + 1);
      const relPath = `entries/${encodeURIComponent(id)}.md`;
      const revLimit = includeAllRevisions ? 20 : 3;
      let entry;
      let rawRevisions;
      if (cleanRev === 'HEAD') {
        const [entryRes, logRes] = await Promise.allSettled([
          this.shared.readEntry({ id, rev: cleanRev }),
          gitLogFileAsync(this.authorityDir, relPath, revLimit),
        ]);
        if (entryRes.status === 'rejected') {
          throw fail('NOT_FOUND', `Note not found: ${raw}`);
        }
        entry = entryRes.value;
        rawRevisions = logRes.status === 'fulfilled' ? logRes.value : [];
      } else {
        try { entry = await this.shared.readEntry({ id, rev: cleanRev }); }
        catch { throw fail('NOT_FOUND', `Note not found: ${raw}`); }
        rawRevisions = await gitLogFileAsync(this.authorityDir, relPath, revLimit);
      }
      const kind = entry.entryKind || 'memo';
      const meta = inspectEntryMeta({ entryId: entry.id, entryKind: kind, title: entry.title, content: entry.content });
      const revisions = includeAllRevisions
        ? rawRevisions
        : rawRevisions.map(({ commit, date, author, subject }) => ({ commit, date, author, subject }));
      return applyLineSlice({
        type: 'note',
        ref: `note:${entry.id}`,
        gitEntryRef: `${entry.level}:${entry.id}`,
        citation: `[note:${entry.id}]`,
        kind,
        horizon: meta.horizon,
        notebook: meta.notebook,
        ...(meta.isBookmark ? { bookmarkStatus: meta.bookmarkStatus, promotedTo: meta.promotedTo } : {}),
        title: entry.title,
        content: entry.content,
        ...(entry.previousText !== undefined ? { previousText: entry.previousText } : {}),
        ...(entry.newText !== undefined ? { newText: entry.newText } : {}),
        ...(entry.reason ? { reason: entry.reason } : {}),
        ...(entry.createdAt !== undefined ? { createdAt: entry.createdAt } : {}),
        refs: entry.refs || [],
        updatedBy: entry.updatedBy,
        status: entry.status,
        rev: entry.rev.slice(0, 12),
        revisions,
      });
    }

    let srcId = raw.startsWith('src:') ? raw.slice(4) : raw;
    let source;
    try { source = await this.shared.readSource(srcId); }
    catch {
      const fullId = this._resolveShortSourceId(srcId);
      if (!fullId) throw fail('NOT_FOUND', `Source not found: ${raw}`);
      srcId = fullId;
      try { source = await this.shared.readSource(srcId); }
      catch { throw fail('NOT_FOUND', `Source not found: ${raw}`); }
    }

    const lanesLive = Boolean(this._recall && recallState(this._recall).live);
    const recallRow = lanesLive
      ? this.indexDb.prepare(
          'SELECT rowid, sourceId, agentId, channel, sessionId, role, text, createdAt FROM recall_rows WHERE sourceId = ?'
        ).get(srcId)
      : null;
    const turnRow = recallRow
      ? null
      : this.indexDb.prepare('SELECT * FROM source_turns WHERE sourceId = ?').get(srcId);
    let neighbors = [];
    let neighborsBefore = 0;
    const formatNeighbor = (r) => {
      const text = String(r.content ?? '');
      if (!fullNeighbors && text.length > 240) {
        return { ref: `src:${r.sourceId}`, role: r.role, content: `${text.slice(0, 239)}…`, contentChars: text.length, truncated: true, createdAt: r.createdAt };
      }
      return { ref: `src:${r.sourceId}`, role: r.role, content: text, createdAt: r.createdAt };
    };
    if (includeNeighbors > 0 && recallRow?.sessionId && recallRow.sessionId !== 'none') {
      const n = Math.min(40, Number(includeNeighbors) || 3);
      const side = (cmp, order) => this.indexDb.prepare(`
        SELECT sourceId, role, text AS content, createdAt, rowid
        FROM recall_rows
        WHERE agentId = ? AND channel = ? AND sessionId = ? AND rowid ${cmp} ? AND text != ''
        ORDER BY rowid ${order} LIMIT ?
      `).all(recallRow.agentId, recallRow.channel, recallRow.sessionId, recallRow.rowid, n);
      const before = side('<', 'DESC').reverse();
      neighborsBefore = before.length;
      neighbors = [...before, ...side('>', 'ASC')].map(formatNeighbor);
    } else if (includeNeighbors > 0 && turnRow?.sessionId && turnRow.sessionId !== 'none') {
      const n = Math.min(40, Number(includeNeighbors) || 3);
      // Nearest turns that actually carry text: streaming traces and bare markers are stored
      // as empty rows and would otherwise use up the whole neighbour window.
      const side = (cmp, order) => this.indexDb.prepare(`
        SELECT sourceId, role, content, createdAt, turnSeq
        FROM source_turns
        WHERE agentId = ? AND channel = ? AND sessionId = ? AND turnSeq ${cmp} ? AND content != ''
        ORDER BY turnSeq ${order} LIMIT ?
      `).all(turnRow.agentId, turnRow.channel, turnRow.sessionId, turnRow.turnSeq, n);
      const before = side('<', 'DESC').reverse();
      neighborsBefore = before.length;
      neighbors = [...before, ...side('>', 'ASC')].map(formatNeighbor);
    }

    const { reasoning: storedReasoning, original: storedOriginal, ...preserved } = source;
    return applyLineSlice({
      ...preserved,
      ...(includeOriginal && storedOriginal !== undefined ? { original: storedOriginal } : {}),
      ...(!includeOriginal && storedOriginal !== undefined ? { originalOmitted: true } : {}),
      type: 'source',
      ref: `src:${source.sourceId}`,
      citation: `[src:${source.sourceId}]`,
      agentId: recallRow?.agentId || turnRow?.agentId || source.agentId || source.deviceId || null,
      channel: recallRow?.channel || turnRow?.channel || source.channel || source.sourceSystem || null,
      sessionId: recallRow?.sessionId || turnRow?.sessionId || source.sessionId || null,
      role: source.role || null,
      content: source.content,
      ...(includeReasoning && storedReasoning ? { reasoning: storedReasoning } : {}),
      createdAt: source.createdAt ?? source.ts ?? null,
      neighbors,
      neighborsBefore,
    });
  },
};
