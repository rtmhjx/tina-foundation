import { canonical, digest } from '../vendor/capture/journal.mjs';
import { extractReasoning } from '../vendor/capture/cot-recall.mjs';
import { normalizeNativeRecord } from '../vendor/intake/src/agent-intake.mjs';
import { slimSourceOriginal } from './core-helpers.mjs';
import { buildMemoryGuidance } from './memory-guidance.mjs';
import { textOf } from './handoff-format.mjs';

const normalizeEvent = (event, includeReasoning = false) => {
  const isMessage = ['user/message', 'assistant/message'].includes(event.type);
  const message = event.data?.message ?? event.data;
  // DSH supports both direct Message data and its legacy wrapper. The protocol
  // role does not imply a human author: raw.event retains source provenance.
  const parsed = isMessage && message
    ? normalizeNativeRecord({ message: { role: event.type.split('/')[0], ...message } }, { format: 'generic', includeReasoning })
    : normalizeNativeRecord(event, { format: 'dsh', includeReasoning });
  const toolBlocks = Array.isArray(message?.content) ? message.content : [];
  const tools = toolBlocks.filter(block => ['tool-call', 'tool-result'].includes(block.type))
    .map(block => canonical({ type: block.type, name: block.name,
      callId: block.toolCallId ?? block.id, arguments: block.arguments,
      ...(block.type === 'tool-result' ? { output: textOf({ item: { type: 'message', content: block.content } }) } : {}),
    }));
  if (tools.length) parsed.text = [parsed.text, ...tools].filter(Boolean).join('\n');
  if (event.type === 'tool/result') parsed.role = 'tool';
  return parsed;
};

/** Only known native maintenance markers can cross the ephemeral filter.
 * A transient projection without its authoritative native event is not proof. */
const nativeMaintenanceMarker = entry => {
  const origin = entry?.context?.native;
  const event = origin?.event;
  const message = event?.data?.message ?? event?.data;
  const source = message?.source ?? event?.source;
  return Boolean(origin?.sessionId && Number.isSafeInteger(event?.seq) && source?.kind === 'plugin'
    && ['cortico-native-maintenance', 'cortico-native-handoff'].includes(source.plugin));
};

export { normalizeEvent, nativeMaintenanceMarker };

export const captureMethods = {
  memoryGuidanceForSession({ select = true } = {}) {
    // Compression and canvas refresh are still the same logical conversation.
    const key = `memory-guidance:${this.sourceSessionId}:${this.guidanceEpoch}`;
    let snapshot = JSON.parse(this.journal.meta(key) ?? 'null');
    if (!snapshot && select) {
      snapshot = buildMemoryGuidance(this.config.memoryGuidance);
      this.journal.meta(key, JSON.stringify(snapshot));
    }
    return snapshot ? structuredClone(snapshot) : null;
  },

  sourceCreatedAt(sourceId, original) {
    const saved = typeof this.journal?.captureTime === 'function'
      ? this.journal.captureTime(sourceId)
      : (this.journal?.meta?.(`capture-time:${sourceId}`) ?? null);
    if (saved !== null) return saved;
    const rawTime = original?.ts ?? original?.createdAt ?? original?.timestamp ?? original?.context?.ts;
    return typeof rawTime === 'string' && rawTime.trim() ? rawTime : new Date().toISOString();
  },

  captureOriginal(input) {
    return this.journal.capture(input);
  },

  captureRecord(entry, sessionId = this.sourceSessionId) {
    if (!entry?.item || entry.context?.head
      || (entry.context?.ephemeral && !nativeMaintenanceMarker(entry))) return null;
    if (
      this.batchOpenedAt !== null
      && (entry.item.role === 'assistant'
        || (entry.item.type === 'function_call' && entry.item.name !== 'external_event_frame'))
    ) {
      this.batchHadModelOutput = true;
    }
    const origin = entry.context?.native;
    const native = origin?.event ?? origin;
    if (origin?.event && origin.sessionId && Number.isSafeInteger(native.seq)) {
      // One native event can project to several ContextRecords. Archive it once,
      // reusing the existing intake normalizer, never its temporary projection index.
      const nativeKey = `native-ref:${digest(canonical([origin.sessionId, native]))}`;
      const savedRef = this.journal.meta(nativeKey);
      if (typeof savedRef === 'string' && savedRef.startsWith('src:')) return savedRef; // A config change never re-identifies an already captured original.
      const parsed = normalizeEvent(native, this.config.captureReasoning !== false);
      const control = ['system', 'developer'].includes(entry.item.role) || native.type === 'system/message';
      const content = control ? textOf(entry) : parsed.text;
      const raw = { sessionId: origin.sessionId, event: native };
      const date = new Date(native.time);
      if (native.time != null && Number.isFinite(date.getTime())) raw.ts = date.toISOString();
      const message = native.data?.message ?? native.data;
      const source = message?.source ?? native.source;
      const plugin = source?.kind === 'plugin' ? source.plugin : undefined;
      // DSH can project a compact checkpoint or maintenance marker as a
      // user/message. Its protocol role must never turn it into a human original.
      const isCheckpoint = plugin === 'compact' || native.type === 'compaction/summary';
      const derived = control || isCheckpoint || ['cortico-native-maintenance', 'cortico-native-handoff'].includes(plugin);
      const kind = derived ? (isCheckpoint ? 'checkpoint' : 'context')
        : ['user/message', 'assistant/message'].includes(native.type) ? 'conversation' : 'context';
      const ref = this.captureOriginal({ kind,
        sessionId: origin.sessionId, key: `native:${native.seq}`, raw, content,
        role: control ? (entry.item.role ?? 'system') : parsed.role,
        ...(this.config.captureReasoning !== false && parsed.reasoning ? { reasoning: parsed.reasoning } : {}),
        ...(derived ? { derived: true, transitional: true } : {}),
      });
      this.journal.meta(nativeKey, ref);
      return ref;
    }
    const reasoning = this.config.captureReasoning !== false
      ? extractReasoning(entry.item) || extractReasoning(native?.data?.message ?? native) : null;
    const control = ['system', 'developer'].includes(entry.item.role);
    return this.captureOriginal({
      kind: control ? 'context' : entry.item.role ? 'conversation' : 'context',
      sessionId,
      key: `${entry.item.id ?? entry.item.call_id ?? digest(canonical(entry))}`,
      raw: entry,
      content: textOf(entry),
      ...(reasoning ? { reasoning } : {}),
      ...(control ? { derived: true, transitional: true } : {}),
      role: entry.item.role ?? entry.item.type,
      itemId: entry.item.id ?? null,
    });
  },

  flush({ onlyPending = false, flushLedger = !onlyPending } = {}) {
    if (this.disposed) return Promise.reject(new Error('MEM_PERSONA_DISPOSED'));
    const call = this.flushTail.catch(() => {}).then(async () => {
      const rows = this.journal.rows(true);
      if (!rows.length) {
        if (flushLedger) await this.facet?.mem?.flushLedger?.({ agentId: this.agentId });
        return onlyPending ? null : { count: 0, synced: true };
      }
      const items = rows.map((row) => {
        const createdAt = row.capturedAt || this.sourceCreatedAt(row.sourceId, row.original);
        const compactOriginal = slimSourceOriginal({
          kind: row.kind,
          role: row.role || 'user',
          content: row.content || '',
          derivedFrom: row.derivedFrom,
          original: row.original,
        });
        return {
          sourceId: row.sourceId,
          agentId: this.agentId,
          sessionId: row.sessionId || this.sourceSessionId,
          channel: 'cortico',
          role: row.role || 'user',
          content: row.content || '',
          reasoning: row.reasoning || null,
          createdAt,
          original: compactOriginal,
          kind: row.kind,
          deviceId: row.deviceId,
          ...(row.derived !== undefined ? { derived: row.derived } : {}),
          ...(row.transitional !== undefined ? { transitional: row.transitional } : {}),
          ...(row.derivedFrom !== undefined ? { derivedFrom: row.derivedFrom } : {}),
        };
      });
      if (typeof this.facet.mem.ingestSources === 'function') {
        await this.facet.mem.ingestSources(items);
      } else {
        for (const item of items) await this.facet.mem.ingestSource(item);
      }
      this.journal.acknowledge(rows, 'synced');
      if (flushLedger) await this.facet?.mem?.flushLedger?.({ agentId: this.agentId });
      this.lastError = null;
      return { count: rows.length, synced: true };
    }).catch((err) => {
      this.lastError = err.code ?? err.message;
      throw err;
    });
    this.flushTail = call;
    return call;
  },

  schedule() {
    if (this.disposed || this.stopping || this.scheduled || !this.journal.pendingCount()) return;
    this.scheduled = (async () => {
      do { await this.flush({ onlyPending: true }); }
      while (!this.stopping && this.journal.pendingCount());
    })().catch((err) => {
      this.core?.log?.warn?.('Originals retained in CaptureJournal; sync pending', { code: err.code ?? err.message });
    }).finally(() => {
      this.scheduled = null;
    });
  },

  guidanceText(snapshot = this.memoryGuidanceForSession({ select: false })) {
    return this.journal.meta('memory-guidance-override') ||
      (snapshot ?? buildMemoryGuidance(this.config.memoryGuidance)).segment.text;
  },
};
