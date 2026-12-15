import { canonical, digest } from '../vendor/capture/journal.mjs';
import {
  handoffError,
  handoffNavMethods,
  loadCorticoHelpers,
  sanitizeHandoffTailCandidates,
} from './handoff-nav.mjs';

const MAIN = 'main';
export const DEFAULT_CONTEXT_POLICY = Object.freeze({ maxTokens: 200000, softRatio: 0.825, keepRatio: 0.15 });

const clampNumber = (value, fallback, min, max) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

const roundCaps = (value, defaults) => {
  const caps = { ...defaults, ...value };
  if (!Number.isSafeInteger(caps.soft) || !Number.isSafeInteger(caps.hard) || caps.soft < 1 || caps.hard < caps.soft) {
    throw new Error('INVALID_MEM_ROUNDS');
  }
  return caps;
};

export function initHandoffTable(journal) {
  // Candidate handoffs are separate from the active session head. Their
  // original source references remain immutable even when activation fails.
  journal.db.exec(`CREATE TABLE IF NOT EXISTS handoff_operations (
    operation_id TEXT NOT NULL, session_id TEXT NOT NULL, generation TEXT NOT NULL,
    expected_window INTEGER NOT NULL, payload TEXT NOT NULL,
    phase TEXT NOT NULL, receipt TEXT, PRIMARY KEY (session_id, operation_id)
  )`);
  try {
    const duplicate = journal.db.prepare(`SELECT 1 FROM handoff_operations WHERE phase='committed'
      GROUP BY session_id,generation HAVING COUNT(*) > 1 LIMIT 1`).get();
    if (duplicate) throw handoffError('HANDOFF_GENERATION_CONFLICT', 'Conflicting committed handoffs require reconciliation; existing records were retained.');
    journal.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS handoff_one_committed_generation
      ON handoff_operations(session_id,generation) WHERE phase='committed'`);
  } catch (error) {
    journal.close();
    if (error.code === 'HANDOFF_GENERATION_CONFLICT') throw error;
    if (String(error.code ?? '').startsWith('ERR_SQLITE_CONSTRAINT'))
      throw handoffError('HANDOFF_GENERATION_CONFLICT', 'Cannot enforce a unique committed handoff generation; existing records were retained.');
    throw error;
  }
}

export { clampNumber, handoffError, loadCorticoHelpers, roundCaps, sanitizeHandoffTailCandidates };

export const handoffMethods = {
  ...handoffNavMethods,
  handoffSessionState(sessionId = this.sourceSessionId, { bindLegacy = false } = {}) {
    const prefix = `handoff-session:${digest(sessionId)}`;
    if (bindLegacy) this.journal.db.prepare('INSERT OR IGNORE INTO meta(key,value) VALUES (?,?)')
      .run('handoff-legacy-session', sessionId);
    const anchor = this.journal.meta('handoff-legacy-session');
    const savedWindow = this.journal.meta(`${prefix}:window`);
    const savedHead = this.journal.meta(`${prefix}:head`);
    const window = Number(savedWindow ?? (anchor === sessionId ? this.journal.meta('main-window') : null) ?? 0);
    const headText = savedHead ?? (anchor === sessionId ? this.journal.meta('handoff') : null);
    return { prefix, anchor, window, handoff: headText ? JSON.parse(headText) : null };
  },

  loadSessionHandoffState(sessionId = this.sourceSessionId) {
    const state = this.handoffSessionState(sessionId, { bindLegacy: true });
    this.window = state.window;
    this.handoff = state.handoff;
    return state;
  },

  sessionHead() {
    if (!this.handoff) return [];
    const id = `handoff-${digest(this.handoff.ref).slice(0, 20)}`;
    return [
      { type: 'function_call', id: `${id}-call`, call_id: id, name: 'mem_handoff_context', arguments: '{}', status: 'completed' },
      { type: 'function_call_output', id: `${id}-result`, call_id: id, output: this.handoff.content, status: 'completed' },
    ];
  },

  contextPolicy() {
    const raw = this.loaded?.config?.context || {};
    const maxTokens = Math.round(clampNumber(raw.maxTokens, DEFAULT_CONTEXT_POLICY.maxTokens, 16000, 1000000));
    const softRatio = clampNumber(raw.softRatio, DEFAULT_CONTEXT_POLICY.softRatio, 0.5, 0.95);
    const keepRatio = clampNumber(raw.keepRatio, DEFAULT_CONTEXT_POLICY.keepRatio, 0.05, 0.4);
    return {
      maxTokens,
      softRatio,
      keepRatio,
      softTokens: Math.round(maxTokens * softRatio),
      hardTokens: maxTokens,
    };
  },

  effectiveThresholds(providerHardTokens = null) {
    const policy = this.contextPolicy();
    const hardTokens = typeof providerHardTokens === 'number' && Number.isFinite(providerHardTokens) && providerHardTokens > 0
      ? Math.min(policy.hardTokens, providerHardTokens)
      : policy.hardTokens;
    const softTokens = Math.min(policy.softTokens, Math.floor(hardTokens * 0.9));
    const keepBudget = Math.max(4000, Math.min(Math.floor(hardTokens * policy.keepRatio), Math.floor(softTokens * 0.5)));
    return { ...policy, hardTokens, softTokens, keepBudget, providerHardTokens };
  },

  contextBudgetStatus() {
    const { maxTokens, softRatio } = this.contextPolicy();
    return { maxTokens, softRatio };
  },

  effectiveRounds() {
    const src = this.loaded?.config?.selfMem?.rounds ?? this.config.rounds;
    const raw = { soft: 4, hard: 8, ...(src && typeof src === 'object' ? src : {}) };
    const hard = Number.isSafeInteger(raw.hard) && raw.hard >= 1 ? raw.hard : 8;
    const soft = Number.isSafeInteger(raw.soft) && raw.soft >= 1 ? Math.min(raw.soft, hard) : Math.min(4, hard);
    return { soft, hard };
  },

  roundSoftHint() {
    return this._roundSoftHint(this.effectiveRounds());
  },

  pressureNote(estTokens, softTokens, hardTokens) {
    const curK = Math.round(estTokens / 1000);
    const softK = Math.round(softTokens / 1000);
    const hardK = Math.round(hardTokens / 1000);
    if (this.facet?.toolSurface === 'v2') {
      return `[system] 上下文即将触发 Self-Mem 窗口交接（当前约 ${curK}k tok，软阈值 ${softK}k / 硬阈值 ${hardK}k）。先把未完事项写进小账本（mem_ledger action:"set"），再把值得长期留的结论写成备忘（mem_note）；日常小事用 mem_search(unreferenced:true) 扫一遍，下一批仍超软阈值时将执行窗口交接。`;
    }
    return `[system] 上下文即将触发 Self-Mem 窗口交接（当前约 ${curK}k tok，软阈值 ${softK}k / 硬阈值 ${hardK}k）。请先用 mem_ledger(action:"set") 把本窗未完事项与结论落进小账本，再把值得长期留存的总结写成 mem_note；日常随口细节可用 mem_recall_unpromoted 扫一遍。下一批仍超软阈值时将执行交接。`;
  },

  onStallsRecovered({ count, quietMs } = {}) {
    if (!Number.isFinite(count) || count < 2) return null;
    const span = quietMs >= 60_000
      ? `约 ${Math.round(quietMs / 60_000)} 分钟`
      : `约 ${Math.round(quietMs / 1000)} 秒`;
    return `[系统] 你刚才卡住了 ${count} 次，${span}没能说出话——不是你选择不说。现在恢复了。`;
  },

  onBatchEnd() {
    const openedAt = this.batchOpenedAt;
    const hadModelOutput = this.batchHadModelOutput;
    this.batchOpenedAt = null;
    this.batchHadModelOutput = false;
    const afterHandoff = this.handedOff && this.handoffFromPressure;
    this.handedOff = false;
    this.handoffFromPressure = false;
    const core = this.core;
    if (!core || typeof core.sessionInfo !== 'function') return;
    const info = core.sessionInfo(MAIN);
    if (!info || typeof info.estTokens !== 'number') return;
    const { softTokens, hardTokens } = this.effectiveThresholds(info.hardTokens);
    if (info.estTokens <= softTokens) {
      this.pressureWarned = false;
      this.pressureSplitAt = null;
      this.handoffUnreachableAt = null;
      return;
    }
    if (this.handoffUnreachableAt === hardTokens || (this.handoffUnreachableAt === softTokens && info.estTokens < hardTokens)) {
      return;
    }
    if (afterHandoff) {
      this.handoffUnreachableAt = info.estTokens >= hardTokens ? hardTokens : softTokens;
      core.log?.warn?.('Self-Mem 交接后上下文仍越过阈值，暂停重复交接直到阈值调整或回到阈值内', {
        estTokens: info.estTokens,
        softTokens,
        hardTokens,
      });
      return;
    }
    if (info.estTokens >= hardTokens) {
      this.pressureSplitAt ??= openedAt ?? Date.now();
      this.handoffFromPressure = true;
      core.log?.warn?.('上下文达到固定硬交接阈值，立即触发 Self-Mem 窗口交接', {
        estTokens: info.estTokens,
        softTokens,
        hardTokens,
      });
      core.requestContextHandoff();
      return;
    }
    if (!this.pressureWarned) {
      const batchWindowMs = openedAt ? Math.max(1_000, Date.now() - openedAt + 1_000) : 0;
      const stalledInBatch = batchWindowMs > 0
        && typeof this.runtime?.loop?.llmStalls === 'function'
        && this.runtime.loop.llmStalls(batchWindowMs) > 0;
      if (stalledInBatch && !hadModelOutput) {
        this.pressureSplitAt = openedAt ?? Date.now();
        this.handoffFromPressure = true;
        core.log?.warn?.('上下文超软阈值且本批无产出并发生模型失败，跳过准备轮立即触发 Self-Mem 窗口交接', {
          estTokens: info.estTokens,
          softTokens,
          hardTokens,
          batchWindowMs,
        });
        core.requestContextHandoff();
        return;
      }
      this.pressureWarned = true;
      this.pressureSplitAt = openedAt ?? Date.now();
      core.log?.info?.('上下文越过软交接阈值，注入 Self-Mem 交接前整理提醒', {
        estTokens: info.estTokens,
        softTokens,
        hardTokens,
      });
      core.injectInternal(this.pressureNote(info.estTokens, softTokens, hardTokens), 'handoff-pressure');
      return;
    }
    this.handoffFromPressure = true;
    core.log?.info?.('软交接准备轮结束且上下文仍超软阈值，执行 Self-Mem 窗口交接', {
      estTokens: info.estTokens,
      softTokens,
      hardTokens,
    });
    core.requestContextHandoff();
  },

  /** Execute a durable Self-Mem context handoff for official Cortico loops:
   * archive all non-head originals, flush and verify replication, advance the
   * window + sessionHead navigation ref atomically, and return a pairing-safe
   * bounded tail sized by the fixed provider-independent keepBudget. */
  async onHandoff(snapshot = [], ctx = {}) {
    const sessionId = this.sourceSessionId;
    this.loadSessionHandoffState(sessionId);
    const expectedWindow = this.window;
    const nextWindow = expectedWindow + 1;
    const snapshotDigest = digest(canonical(snapshot));
    const operationId = 'cortico:' + digest(canonical([sessionId, expectedWindow, snapshotDigest])).slice(0, 32);
    const generationKey = `cortico:w${expectedWindow}`;

    const candidateRecords = Array.isArray(snapshot)
      ? snapshot.filter((entry) =>
        entry?.item
        && !entry.context?.head
        && !(entry.item.type === 'message' && ['system', 'developer'].includes(entry.item.role)))
      : [];

    const originals = [];
    const seenRefs = new Set();
    for (const entry of candidateRecords) {
      const ref = this.captureRecord(entry, sessionId);
      if (!ref || seenRefs.has(ref)) continue;
      seenRefs.add(ref);
      originals.push({ entry, ref });
    }
    const refs = originals.map((item) => item.ref);

    await this.facet?.mem?.flushLedger?.({ agentId: this.agentId });
    const content = await this.buildHandoffNavigation({ expectedWindow, nextWindow, originals, refs });
    const navRef = this.captureOriginal({
      kind: 'handoff',
      sessionId,
      key: `cortico-handoff:${operationId}`,
      raw: {
        method: 'cortico-handoff',
        operationId,
        expectedWindow,
        nextWindow,
        refs,
        snapshotDigest,
        previousHandoffRef: this.handoff?.ref ?? null,
      },
      content,
      derived: true,
      transitional: true,
      derivedFrom: refs,
    });

    await this.flush();
    const replicatedStmt = this.journal.db.prepare('SELECT 1 FROM replicated WHERE source_id=?');
    for (const ref of [...refs, navRef]) {
      if (!replicatedStmt.get(ref.slice(4))) {
        throw handoffError('HANDOFF_CAPTURE_NOT_ACKNOWLEDGED', `Handoff capture not acknowledged: ${ref}`);
      }
    }

    const { rebuildTail, estimateMessagesTokens } = await loadCorticoHelpers();
    const { keepBudget } = this.effectiveThresholds(ctx?.hardTokens ?? null);
    const cleanTailCandidates = sanitizeHandoffTailCandidates(candidateRecords, 48);
    const retainedTail = rebuildTail(cleanTailCandidates, keepBudget, estimateMessagesTokens);
    const navigation = { ref: navRef, content: `${content}\n交接索引：${navRef}` };
    const committedAt = this.sourceCreatedAt(navRef.slice(4), null);
    const payload = {
      method: 'cortico-handoff',
      operationId,
      generation: generationKey,
      sessionId,
      expectedWindow,
      nextWindow,
      snapshotDigest,
      sourceRefsCount: refs.length,
      navigation,
      previousHandoffRef: this.handoff?.ref ?? null,
    };
    const receipt = {
      method: 'cortico-handoff',
      durable: true,
      operationId,
      sessionId,
      expectedWindow,
      nextWindow,
      snapshotDigest,
      sourceRefsCount: refs.length,
      keptRecords: retainedTail.length,
      droppedRecords: Math.max(0, candidateRecords.length - retainedTail.length),
      keepBudget,
      navigationRef: navRef,
      committedAt,
    };

    const db = this.journal.db;
    const payloadText = canonical(payload);
    const receiptText = canonical(receipt);
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = db.prepare('SELECT * FROM handoff_operations WHERE session_id=? AND operation_id=?')
        .get(sessionId, operationId);
      if (current?.phase === 'committed') {
        if (current.receipt !== receiptText) throw handoffError('HANDOFF_RECEIPT_CONFLICT');
      } else {
        const activeState = this.handoffSessionState(sessionId, { bindLegacy: true });
        if (activeState.window !== expectedWindow) throw handoffError('HANDOFF_WINDOW_CHANGED');
        const conflict = db.prepare(
          "SELECT 1 FROM handoff_operations WHERE session_id=? AND generation=? AND phase='committed' AND operation_id<>? LIMIT 1"
        ).get(sessionId, generationKey, operationId);
        if (conflict) throw handoffError('HANDOFF_GENERATION_CONFLICT');
        this.journal.meta(`${activeState.prefix}:head`, JSON.stringify(navigation));
        this.journal.meta(`${activeState.prefix}:window`, String(nextWindow));
        if (activeState.anchor === sessionId) {
          this.journal.meta('handoff', JSON.stringify(navigation));
          this.journal.meta('main-window', String(nextWindow));
        }
        db.prepare(`INSERT INTO handoff_operations
          (operation_id,session_id,generation,expected_window,payload,phase,receipt)
          VALUES (?,?,?,?,?,'committed',?)
          ON CONFLICT(session_id,operation_id) DO UPDATE SET
            generation=excluded.generation,
            expected_window=excluded.expected_window,
            payload=excluded.payload,
            phase='committed',
            receipt=excluded.receipt`)
          .run(operationId, sessionId, generationKey, expectedWindow, payloadText, receiptText);
      }
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }

    this.loadSessionHandoffState(sessionId);
    await this.facet.mem.refreshSession?.(this.prefixWindowKey(), { agentId: this.agentId }).catch(() => {});
    this.pressureWarned = false;
    this.pressureSplitAt = null;
    this.lastTailDigest = null;
    this.handedOff = true;
    this.lastHandoffInfo = receipt;
    this.core?.log?.info?.('Self-Mem 窗口交接已提交', {
      operationId,
      expectedWindow,
      nextWindow,
      sourceRefsCount: refs.length,
      keptRecords: retainedTail.length,
      droppedRecords: receipt.droppedRecords,
      keepBudget,
      navigationRef: navRef,
    });
    return { tail: retainedTail, trim: true };
  },

  handoffStatus() {
    let info = null;
    try { info = this.core?.sessionInfo?.(MAIN) ?? null; } catch {}
    const thresholds = this.effectiveThresholds(info?.hardTokens ?? null);
    let recentCommitted = [];
    try {
      const rows = this.journal.db.prepare(
        "SELECT operation_id, generation, expected_window, phase, receipt FROM handoff_operations WHERE session_id=? AND phase='committed' ORDER BY expected_window DESC LIMIT 10"
      ).all(this.sourceSessionId);
      recentCommitted = rows.map((row) => {
        let parsed = null;
        if (row.receipt) {
          try { parsed = JSON.parse(row.receipt); } catch {}
        }
        return {
          operationId: row.operation_id,
          generation: row.generation,
          expectedWindow: row.expected_window,
          nextWindow: row.expected_window + 1,
          phase: row.phase,
          method: parsed?.method ?? 'legacy',
          committedAt: parsed?.committedAt ?? null,
          sourceRefsCount: parsed?.sourceRefsCount ?? null,
          keptRecords: parsed?.keptRecords ?? null,
          droppedRecords: parsed?.droppedRecords ?? null,
          navigationRef: parsed?.navigationRef ?? null,
        };
      });
    } catch {}
    return {
      window: this.window,
      sourceSessionId: this.sourceSessionId,
      estTokens: info?.estTokens ?? null,
      providerHardTokens: thresholds.providerHardTokens,
      softTokens: thresholds.softTokens,
      hardTokens: thresholds.hardTokens,
      keepRatio: thresholds.keepRatio,
      keepBudget: thresholds.keepBudget,
      softRatio: thresholds.softRatio,
      maxTokens: thresholds.maxTokens,
      pressureWarned: this.pressureWarned,
      handoffUnreachableAt: this.handoffUnreachableAt,
      pendingCaptures: this.journal.pendingCount(),
      currentHead: this.handoff ? {
        ref: this.handoff.ref,
        preview: String(this.handoff.content ?? '').slice(0, 600),
        chars: String(this.handoff.content ?? '').length,
      } : null,
      lastHandoff: this.lastHandoffInfo,
      recentCommitted,
    };
  },

  requestManualHandoff() {
    const requested = Boolean(this.core?.requestContextHandoff?.());
    return { ok: true, requested, status: this.handoffStatus() };
  },
};
