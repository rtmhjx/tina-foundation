import { canonical, digest } from '../vendor/capture/journal.mjs';
import { shortRef } from './budget.mjs';
import {
  classifyReplyReceipt,
  collapseSystemEntries,
  excerptText,
  formatHandoffEntry,
  isDshRuntimeBoilerplate,
  isPollutedAssistantRecord,
  textOf,
} from './handoff-format.mjs';
import { nativeMaintenanceMarker, normalizeEvent } from './capture.mjs';

export const handoffError = (code, message = code) => Object.assign(new Error(message), { code });

let cachedCorticoHelpers = null;
async function loadCorticoHelpers() {
  if (cachedCorticoHelpers) return cachedCorticoHelpers;
  try {
    const [{ rebuildTail }, { estimateMessagesTokens }] = await Promise.all([
      import('cortico/core/truncate.ts'),
      import('cortico/core/util.ts'),
    ]);
    cachedCorticoHelpers = { rebuildTail, estimateMessagesTokens };
    return cachedCorticoHelpers;
  } catch {
    const estimateMessagesTokens = (records) => {
      let total = 0;
      for (const entry of records) {
        const text = JSON.stringify(entry?.item ?? '');
        total += 8 + Math.ceil(text.length * 0.45);
      }
      return total;
    };
    const rebuildTail = (tail, budgetTokens, estimate = estimateMessagesTokens) => {
      const list = Array.isArray(tail) ? tail : [];
      let total = 0;
      let start = list.length;
      for (let i = list.length - 1; i >= 0; i--) {
        const tok = estimate([list[i]]);
        if (total + tok > budgetTokens && total > 0) break;
        total += tok;
        start = i;
      }
      while (start < list.length && list[start]?.item?.type === 'function_call_output') start++;
      return list.slice(start);
    };
    cachedCorticoHelpers = { rebuildTail, estimateMessagesTokens };
    return cachedCorticoHelpers;
  }
}

const sanitizeHandoffTailCandidates = (records, maxRecords = 48) => {
  const list = Array.isArray(records) ? records : [];
  const badCallIds = new Set();
  for (const entry of list) {
    const item = entry?.item;
    if (!item) continue;
    if (item.type === 'function_call' && item.call_id) {
      try {
        JSON.parse(item.arguments || '{}');
      } catch {
        badCallIds.add(item.call_id);
      }
    } else if (item.type === 'function_call_output' && item.call_id) {
      const out = textOf(entry).trim();
      if (/^\[tool failed\]\s*arguments are not valid JSON\b/i.test(out)) {
        badCallIds.add(item.call_id);
      }
    }
  }
  const filtered = list.filter((entry) => {
    const item = entry?.item;
    if (!item) return false;
    if ((item.type === 'function_call' || item.type === 'function_call_output') && item.call_id && badCallIds.has(item.call_id)) {
      return false;
    }
    if (isPollutedAssistantRecord(entry)) return false;
    if (item.type === 'message' && item.role === 'user' && isDshRuntimeBoilerplate(textOf(entry))) return false;
    return true;
  });
  return filtered.length > maxRecords ? filtered.slice(-maxRecords) : filtered;
};

export { loadCorticoHelpers, sanitizeHandoffTailCandidates };

export const handoffNavMethods = {
  /** Optional short guidance for native context compaction; source text is not copied here. */
  contextCompactionInstruction({ sessionId, snapshot, signal } = {}) {
    signal?.throwIfAborted();
    return '请用原语言整理，只保留原文中存在的身份与关系、场景与情绪连续性、说话习惯、用户边界和未完成事项；区分事实、推断与尚未确认的内容，保留必要的来源线索。不要回填完整人格设定或整段原文。';
  },

  /** Prepare source captures and a navigation index, without changing the
   * active window. Source coverage is not a semantic summary or permission to
   * clear the native surface. The coordinator owns the latter decision. */
  async prepareContextHandoff({ operationId, generation, snapshot } = {}) {
    if (typeof operationId !== 'string' || !operationId.trim()) throw handoffError('HANDOFF_OPERATION_REQUIRED');
    if (!['string', 'number'].includes(typeof generation) || (typeof generation === 'number' && !Number.isSafeInteger(generation))
      || generation === '') throw handoffError('HANDOFF_GENERATION_REQUIRED');
    if (!Array.isArray(snapshot)) throw handoffError('HANDOFF_SNAPSHOT_REQUIRED');
    const sessionId = this.sourceSessionId;
    this.loadSessionHandoffState(sessionId);
    const generationKey = canonical(generation);
    const snapshotDigest = digest(canonical(snapshot));
    const existing = this.journal.db.prepare('SELECT * FROM handoff_operations WHERE session_id=? AND operation_id=?')
      .get(sessionId, operationId);
    if (existing) {
      const payload = JSON.parse(existing.payload);
      if (existing.session_id !== sessionId || existing.generation !== generationKey || payload.snapshotDigest !== snapshotDigest)
        throw handoffError('HANDOFF_OPERATION_CONFLICT');
      return { ...payload, phase: existing.phase, retainedTail: structuredClone(snapshot) };
    }

    const expectedWindow = this.window;
    const originals = [];
    const seenRefs = new Set();
    const seenSeqs = new Set();
    const seqRefs = new Map();
    let complete = true;
    for (const entry of snapshot) {
      if (!entry?.item) { complete = false; continue; }
      if (entry.context?.head) continue;
      const origin = entry.context?.native;
      const seq = origin?.event?.seq ?? origin?.seq ?? entry.context?.nativeSeq;
      if (entry.context?.ephemeral && !nativeMaintenanceMarker(entry)) {
        if (seq !== undefined) complete = false;
        continue;
      }
      const candidates = [origin?.event?.seq, origin?.seq, entry.context?.nativeSeq].filter(value => value !== undefined);
      const stable = Number.isSafeInteger(seq) && seq >= 0 && !candidates.some(value => value !== seq)
        && origin?.sessionId === sessionId && Number.isSafeInteger(origin?.event?.seq);
      if (!stable) complete = false;
      const ref = this.captureRecord(entry, sessionId);
      if (!ref) { complete = false; continue; }
      if (stable) {
        seenSeqs.add(seq);
        if (!seqRefs.has(seq)) seqRefs.set(seq, new Set());
        seqRefs.get(seq).add(ref);
      }
      if (!seenRefs.has(ref)) { seenRefs.add(ref); originals.push({ entry, ref }); }
    }
    const refs = originals.map((r) => r.ref);
    const excerpt = (v) => Array.from(String(v).replace(/\s+/gu, ' ').trim()).slice(0, 120).join('');
    const lines = originals.slice(-50).map(({ entry, ref }) => {
      const native = entry.context?.native?.event;
      const parsed = native ? normalizeEvent(native) : null;
      return `${shortRef(ref)} [${excerpt(parsed?.role ?? entry.item.role ?? entry.item.type)}] ${excerpt(parsed?.text || textOf(entry))}`;
    });
    const content = `刚收拢的上一窗口对话脉络（可随时调 mem_read 按 ref 展开完整上下文）：\n${lines.join('\n')}`;
    const ref = this.captureOriginal({
      kind: 'handoff',
      sessionId: this.sourceSessionId,
      key: `prepare:${operationId}`,
      raw: { refs, snapshotDigest },
      content,
      derived: true,
      transitional: true,
      derivedFrom: refs,
    });
    await this.facet?.mem?.flushLedger?.({ agentId: this.agentId });
    await this.flush();
    const replicated = this.journal.db.prepare('SELECT 1 FROM replicated WHERE source_id=?');
    if ([...refs, ref].some(id => !replicated.get(id.slice(4)))) throw handoffError('HANDOFF_CAPTURE_NOT_ACKNOWLEDGED');
    if (this.handoffSessionState(sessionId).window !== expectedWindow)
      throw handoffError('HANDOFF_WINDOW_CHANGED');
    const payload = { operationId, generation, sessionId, expectedWindow, snapshotDigest,
      sourceCoverage: { kind: 'captured-originals', complete, sourceRefs: refs, snapshotIds: [...seenSeqs],
        seqRefs: [...seqRefs].map(([seq, ids]) => ({ seq, refs: [...ids] })),
        assurance: 'journal-and-ingest-ack' },
      semanticCoverage: null, navigation: { ref, content: `${content}\n交接索引：${ref}` } };
    this.journal.db.prepare(`INSERT OR IGNORE INTO handoff_operations
      (operation_id,session_id,generation,expected_window,payload,phase) VALUES (?,?,?,?,?,'prepared')`)
      .run(operationId, sessionId, generationKey, expectedWindow, canonical(payload));
    const saved = this.journal.db.prepare('SELECT * FROM handoff_operations WHERE session_id=? AND operation_id=?')
      .get(sessionId, operationId);
    if (saved.session_id !== sessionId || saved.generation !== generationKey || saved.payload !== canonical(payload))
      throw handoffError('HANDOFF_OPERATION_CONFLICT');
    return { ...payload, phase: saved.phase, retainedTail: structuredClone(snapshot) };
  },

  /** Called only with a native durable-commit receipt verified by the owner. */
  async commitContextHandoff({ operationId, generation, nativeReceipt } = {}) {
    if (typeof operationId !== 'string' || !operationId) throw handoffError('HANDOFF_OPERATION_REQUIRED');
    const db = this.journal.db;
    if (!nativeReceipt || nativeReceipt.sessionId !== this.sourceSessionId) throw handoffError('HANDOFF_RECEIPT_MISMATCH');
    const row = db.prepare('SELECT * FROM handoff_operations WHERE session_id=? AND operation_id=?')
      .get(this.sourceSessionId, operationId);
    if (!row) throw handoffError('HANDOFF_NOT_PREPARED');
    const payload = JSON.parse(row.payload);
    const receipt = nativeReceipt;
    if (!receipt || receipt.durable !== true || receipt.method !== 'native-compact'
      || receipt.operationId !== operationId || receipt.sessionId !== row.session_id
      || canonical(receipt.generation) !== row.generation || canonical(generation) !== row.generation
      || this.sourceSessionId !== row.session_id) throw handoffError('HANDOFF_RECEIPT_MISMATCH');
    const coverage = receipt.coverage;
    if (!payload.sourceCoverage.complete || !coverage || coverage.sourceComplete !== true
      || coverage.snapshotDigest !== payload.snapshotDigest || !Array.isArray(coverage.coveredNativeSeqs)
      || !Array.isArray(coverage.protectedNativeSeqs)) throw handoffError('HANDOFF_COVERAGE_UNVERIFIED');
    const covered = coverage.coveredNativeSeqs;
    const protectedSeqs = coverage.protectedNativeSeqs;
    const sources = payload.sourceCoverage;
    if ([...covered, ...protectedSeqs].some(seq => !Number.isSafeInteger(seq) || seq < 0)
      || !Array.isArray(sources.seqRefs) || covered.some(seq => {
        const matches = sources.seqRefs.filter(item => item.seq === seq);
        return !sources.snapshotIds.includes(seq) || protectedSeqs.includes(seq) || matches.length !== 1
          || !Array.isArray(matches[0].refs) || matches[0].refs.length === 0
          || matches[0].refs.some(ref => !sources.sourceRefs.includes(ref));
      }))
      throw handoffError('HANDOFF_COVERAGE_UNVERIFIED');
    const receiptText = canonical(receipt);
    db.exec('BEGIN IMMEDIATE');
    let window;
    try {
      const current = db.prepare('SELECT * FROM handoff_operations WHERE session_id=? AND operation_id=?')
        .get(row.session_id, operationId);
      if (current.phase === 'committed') {
        if (current.receipt !== receiptText) throw handoffError('HANDOFF_RECEIPT_CONFLICT');
        window = current.expected_window + 1;
      } else {
        const activeState = this.handoffSessionState(row.session_id);
        const activeWindow = activeState.window;
        if (current.phase !== 'prepared' || activeWindow !== current.expected_window)
          throw handoffError('HANDOFF_WINDOW_CHANGED');
        if (db.prepare(`SELECT 1 FROM handoff_operations WHERE session_id=? AND generation=?
          AND phase='committed' AND operation_id<>? LIMIT 1`).get(row.session_id, row.generation, operationId))
          throw handoffError('HANDOFF_GENERATION_CONFLICT');
        window = activeWindow + 1;
        this.journal.meta(`${activeState.prefix}:head`, JSON.stringify(payload.navigation));
        this.journal.meta(`${activeState.prefix}:window`, String(window));
        if (activeState.anchor === row.session_id) {
          this.journal.meta('handoff', JSON.stringify(payload.navigation));
          this.journal.meta('main-window', String(window));
        }
        db.prepare("UPDATE handoff_operations SET phase='committed',receipt=? WHERE session_id=? AND operation_id=? AND phase='prepared'")
          .run(receiptText, row.session_id, operationId);
      }
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    // Refresh from the journal after commit, including a retry after a crash.
    this.loadSessionHandoffState(row.session_id);
    return { operationId, generation, sessionId: row.session_id, window, phase: 'committed', navigationRef: payload.navigation.ref };
  },

  async reconcileContextHandoff(args) { return this.commitContextHandoff(args); },

  async buildHandoffNavigation({ expectedWindow, nextWindow, originals, refs }) {
    const humanRaw = [];
    const systemRaw = [];
    const toolRaw = [];
    const confirmedReplyCallIds = new Set();
    for (const { entry } of originals) {
      const item = entry.item;
      if (item.type !== 'function_call_output') continue;
      const out = typeof item.output === 'string' ? item.output : textOf(entry);
      if (classifyReplyReceipt(out) === 'confirmed' && item.call_id) {
        confirmedReplyCallIds.add(item.call_id);
      }
    }
    for (const { entry, ref } of originals) {
      // Navigation lines carry abbreviated refs (mem_read resolves them): a full id is ~80 characters,
      // which at 40 lines used to spend ~40% of the handoff budget on hex.
      const formatted = formatHandoffEntry(entry, shortRef(ref), normalizeEvent, confirmedReplyCallIds);
      if (!formatted) continue;
      if (formatted.kind === 'human') humanRaw.push(formatted.line);
      else if (formatted.kind === 'system') systemRaw.push(formatted);
      else toolRaw.push(formatted.line);
    }

    let humanLines = humanRaw.slice(-24);
    let systemLines = collapseSystemEntries(systemRaw, 6);
    let toolLines = toolRaw.slice(-10);
    const trackChars = () => (
      humanLines.join('\n').length
      + systemLines.join('\n').length
      + toolLines.join('\n').length
    );
    while (trackChars() > 6000) {
      if (toolLines.length > 0) toolLines = toolLines.slice(1);
      else if (systemLines.length > 0) systemLines = systemLines.slice(1);
      else if (humanLines.length > 6) humanLines = humanLines.slice(1);
      else break;
    }

    const header = `刚收拢的上一窗口对话脉络（窗口 #${expectedWindow} → #${nextWindow}，共归档 ${refs.length} 条一手原文，可随时调 mem_read 按 [src:...] 展开完整上下文）：`;
    const prevRef = this.handoff?.ref;

    let windowStartMs = Infinity;
    for (const { entry, ref } of originals) {
      let rawTs = entry?.createdAt ?? entry?.ts ?? entry?.item?.createdAt ?? entry?.item?.ts;
      if ((rawTs === undefined || rawTs === null || rawTs === '') && typeof ref === 'string' && ref.startsWith('src:')) {
        const sid = ref.slice(4);
        rawTs = typeof this.journal?.captureTime === 'function'
          ? this.journal.captureTime(sid)
          : (this.journal?.meta?.(`capture-time:${sid}`) ?? null);
      }
      const ms = typeof rawTs === 'number' ? rawTs : (typeof rawTs === 'string' ? Date.parse(rawTs) : NaN);
      if (Number.isFinite(ms) && ms > 0 && ms < windowStartMs) windowStartMs = ms;
    }
    if (!Number.isFinite(windowStartMs) || windowStartMs === Infinity) {
      const prevCommitMs = this.lastHandoffInfo?.committedAt ? Date.parse(this.lastHandoffInfo.committedAt) : NaN;
      if (Number.isFinite(prevCommitMs) && prevCommitMs > 0) windowStartMs = prevCommitMs;
    }
    const hasWindowStart = Number.isFinite(windowStartMs) && windowStartMs < Infinity;

    const ledgerTruncPrefix = `（小账本已截保留末尾，完整版可调 mem_read(ref:"bot:${this.agentId}")）\n`;
    let rawLedgerFull = '';
    let ledgerBody = '';
    if (this.facet?.mem && typeof this.facet.mem.readLedger === 'function') {
      try {
        const ledgerRes = await this.facet.mem.readLedger({ agentId: this.agentId });
        rawLedgerFull = String(ledgerRes?.content || '').trim();
        if (rawLedgerFull) {
          if (rawLedgerFull.length > 2500) {
            ledgerBody = ledgerTruncPrefix + rawLedgerFull.slice(-(2500 - ledgerTruncPrefix.length));
          } else {
            ledgerBody = rawLedgerFull;
          }
        }
      } catch {}
    }
    let windowNoteLines = [];
    let longLines = [];
    let generalLines = [];
    let watchLines = [];
    if (this.facet?.mem) {
      const hasTimeline = typeof this.facet.mem.timeline === 'function';
      const [longRes, generalRes, watchRes] = await Promise.allSettled([
        Promise.resolve().then(() => this.facet.mem.search({
          query: '', scope: 'notes', horizon: 'evergreen,daily', excludeKind: 'bookmark', limit: 6,
        })),
        Promise.resolve().then(() => this.facet.mem.search({
          query: '', scope: 'notes', excludeHorizon: 'evergreen,daily', excludeKind: 'bookmark', limit: 12,
        })),
        Promise.resolve().then(() => (
          hasTimeline
            ? this.facet.mem.timeline({ notebook: 'watchlist', bookmarkStatus: 'watching', includeSources: false, limit: 3 })
            : this.facet.mem.search({ query: '', scope: 'notes', entryKind: 'bookmark', limit: 12 })
        )),
      ]);
      const longHorizonRes = longRes.status === 'fulfilled' ? longRes.value : null;
      const recentGeneralRes = generalRes.status === 'fulfilled' ? generalRes.value : null;
      let watchlistRes = watchRes.status === 'fulfilled' ? watchRes.value : null;
      if (watchRes.status === 'rejected' && hasTimeline) {
        try {
          watchlistRes = await this.facet.mem.search({ query: '', scope: 'notes', entryKind: 'bookmark', limit: 12 });
        } catch {}
      }

      const formatNoteHit = (hit) => {
        const label = excerptText(hit.title || hit.snippet || hit.ref, 80);
        const tag = hit.horizon ? `${hit.kind ?? 'note'} · ${hit.horizon}` : (hit.kind ?? 'note');
        return `- ${hit.ref} [${tag}] ${label}`;
      };
      const formatWatchHit = (hit) => {
        const label = excerptText(hit.title || hit.snippet || hit.ref, 80);
        return `- ${hit.ref} [bookmark · ${hit.bookmarkStatus || 'watching'}] ${label}`;
      };

      const allNoteHits = [];
      const seenNoteRefs = new Set();
      for (const hit of [...(longHorizonRes?.hits || []), ...(recentGeneralRes?.hits || [])]) {
        if (!hit?.ref || seenNoteRefs.has(hit.ref)) continue;
        seenNoteRefs.add(hit.ref);
        allNoteHits.push(hit);
      }

      const windowChanged = hasWindowStart
        ? allNoteHits.filter((hit) => {
          const ms = hit.createdAt ? Date.parse(hit.createdAt) : NaN;
          return Number.isFinite(ms) && ms >= windowStartMs;
        }).slice(0, 6)
        : [];

      if (windowChanged.length > 0) {
        windowNoteLines = windowChanged.map(formatNoteHit);
      } else {
        const fallback = allNoteHits.slice(0, 3);
        longLines = fallback.filter((h) => ['evergreen', 'daily'].includes(h.horizon)).map(formatNoteHit);
        generalLines = fallback.filter((h) => !['evergreen', 'daily'].includes(h.horizon)).map(formatNoteHit);
      }

      const watchItems = watchlistRes?.items ?? (watchlistRes?.hits || []).filter((hit) => hit.bookmarkStatus === 'watching');
      watchLines = watchItems.slice(0, 3).map(formatWatchHit);
    }

    const assembleNotesBlock = () => {
      const noteSections = [];
      if (windowNoteLines.length) noteSections.push(`【本窗新建或更新备忘】\n${windowNoteLines.join('\n')}`);
      if (longLines.length) noteSections.push(`【长青与日常备忘】\n${longLines.join('\n')}`);
      if (generalLines.length) noteSections.push(`【近期工程与一般备忘】\n${generalLines.join('\n')}`);
      if (watchLines.length) noteSections.push(`【随手便签·待观察】\n${watchLines.join('\n')}`);
      return noteSections.length ? `近期 Self-Mem 备忘：\n${noteSections.join('\n')}` : '';
    };

    const assemble = () => {
      const parts = [header];
      if (ledgerBody) parts.push(`【本窗任务小账本（bot:${this.agentId}）】\n${ledgerBody}`);
      if (humanLines.length) parts.push(`【本窗真人对话与日常脉络（长青轨）】\n${humanLines.join('\n')}`);
      if (systemLines.length) parts.push(`【本窗后台唤醒与系统事件（短期现状轨）】\n${systemLines.join('\n')}`);
      if (toolLines.length) parts.push(`【本窗近期工具与执行轨迹】\n${toolLines.join('\n')}`);
      if (prevRef) parts.push(`上一窗口交接索引：${prevRef}`);
      const notesBlock = assembleNotesBlock();
      if (notesBlock) parts.push(notesBlock);
      return parts.join('\n\n');
    };
    let text = assemble();
    while (text.length > 8000) {
      if (toolLines.length > 0) toolLines = toolLines.slice(1);
      else if (systemLines.length > 0) systemLines = systemLines.slice(1);
      else if (watchLines.length > 0) watchLines = watchLines.slice(0, -1);
      else if (generalLines.length > 0) generalLines = generalLines.slice(0, -1);
      else if (longLines.length > 0) longLines = longLines.slice(0, -1);
      else if (windowNoteLines.length > 0) windowNoteLines = windowNoteLines.slice(0, -1);
      else if (humanLines.length > 6) humanLines = humanLines.slice(1);
      else if (ledgerBody.length > 400) {
        const currentContentLen = ledgerBody.startsWith(ledgerTruncPrefix)
          ? ledgerBody.length - ledgerTruncPrefix.length
          : ledgerBody.length;
        const nextKeep = Math.max(250, currentContentLen - 400);
        const source = rawLedgerFull || ledgerBody;
        ledgerBody = ledgerTruncPrefix + source.slice(-nextKeep);
      } else break;
      text = assemble();
    }
    if (text.length > 8000) text = text.slice(0, 7980) + '\n…（脉络已截断，完整记录可按 ref 查阅）';
    return text;
  },
};
