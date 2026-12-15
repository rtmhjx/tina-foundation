/**
 * Model-facing tool surface for TinaSelfMem.
 * The substrate guarantees verbatim originals and Git history; what matters,
 * how to organize self-cognition, and when to recall or update belong to the model.
 *
 * Everything returned here is paid for in context on every later turn, so:
 *   - read tools share one hard character budget and return a cursor for the rest;
 *   - hits carry where / when / who / matching text, nothing the model cannot act on;
 *   - write receipts say what changed and how full the document is, not what was sent.
 */
import {
  compactNeighbor, compactSearchHit, compactTime, compactTimelineItem, dropEmpty,
  fitToBudget, pageText, resolveBudget, shortRef, usage,
} from './budget.mjs';
import { buildToolSchema } from './api-schema.mjs';

export const MEM_READ_PAGE_CHARS = 8000;
// Leaves room inside MEM_READ_PAGE_CHARS for the default 3+3 compact neighbours and the envelope.
export const MEM_READ_CONTENT_PAGE_CHARS = 5000;
export const MEM_SEARCH_DEFAULT_MAX_CHARS = 6000;
export const MEM_SEARCH_MAX_CHARS_CAP = 24000;
export const MEM_LIST_DEFAULT_MAX_CHARS = 6000;
export const MEM_LIST_MAX_CHARS_CAP = 16000;
const COMPACT_REFS_MAX = 3;
const NOTE_REFS_SHOWN = 8;

const invalid = (code, message) => Object.assign(new Error(message), { code });
/** Full-fidelity projection (`compact:false`): every field the core returned, minus bulky duplicates. */
export function projectSearchHit(hit, { compact = true } = {}) {
  const base = typeof hit.snippet === 'string'
    ? (() => { const { text, content, ...excerpt } = hit; return excerpt; })()
    : { ...hit };
  if (!compact) return base;
  const { citation, ...rest } = base;
  if (typeof rest.sessionId === 'string' && rest.sessionId.length > 12) {
    rest.sessionId = rest.sessionId.slice(0, 12);
  }
  if (Array.isArray(rest.refs) && rest.refs.length > COMPACT_REFS_MAX) {
    rest.refCount = rest.refs.length;
    delete rest.refs;
  }
  return rest;
}

/** Keeps hits in rank order until the serialized payload would exceed `maxChars`. */
export function enforceSearchCharBudget(payload, maxChars = MEM_SEARCH_DEFAULT_MAX_CHARS) {
  const budget = resolveBudget(maxChars, { fallback: MEM_SEARCH_DEFAULT_MAX_CHARS, cap: MEM_SEARCH_MAX_CHARS_CAP });
  const allHits = Array.isArray(payload.hits) ? payload.hits : [];
  const { hits: _drop, ...rest } = payload;
  return fitToBudget(allHits, budget, (kept, omitted) => ({
    ...rest,
    returned: kept.length,
    ...(omitted ? { truncated: true, omitted, hint: '结果按相关度排序；缩小 limit、换更具体的 query，或调大 maxChars 可看到其余命中。' } : {}),
    hits: kept,
  })).value;
}

/** `"<createdAtMs>|<tie-breaker>"` — one opaque cursor string instead of three coupled fields. */
function encodeCursor(nextCursor, tieKey) {
  if (!nextCursor) return null;
  return `${nextCursor.beforeCreatedAtMs}|${nextCursor[tieKey] ?? ''}`;
}

function decodeCursor(cursor, tieKey) {
  if (cursor === undefined || cursor === null || cursor === '') return {};
  const text = String(cursor);
  const bar = text.indexOf('|');
  const ms = Number(bar < 0 ? text : text.slice(0, bar));
  if (!Number.isSafeInteger(ms) || ms < 0) throw invalid('INVALID_CURSOR', 'cursor must be the nextCursor string of the previous page');
  const tie = bar < 0 ? '' : text.slice(bar + 1);
  return { beforeCreatedAtMs: ms, ...(tie ? { [tieKey]: tieKey === 'beforeRowid' ? Number(tie) : tie } : {}) };
}

/** Model-facing view of `mem_read`: one page of text plus what is needed to act on it. */
function projectRead(raw, { offset, selfAgentId, includeOriginal }) {
  const page = pageText(raw.content, offset, MEM_READ_CONTENT_PAGE_CHARS);
  const paging = dropEmpty({ chars: page.chars, offset: page.offset, nextOffset: page.nextOffset });
  const lines = raw.sliced ? { startLine: raw.startLine, endLine: raw.endLine, totalLines: raw.totalLines } : {};
  const firstPage = !page.offset;

  if (raw.type === 'source') {
    return dropEmpty({
      ref: shortRef(raw.ref),
      kind: raw.kind === 'conversation' ? null : raw.kind,
      by: raw.role,
      channel: raw.channel,
      agentId: raw.agentId && raw.agentId !== selfAgentId ? raw.agentId : null,
      createdAt: compactTime(raw.createdAt),
      content: page.text,
      ...paging,
      reasoning: firstPage ? raw.reasoning : null,
      derivedFromCount: Array.isArray(raw.derivedFrom) ? raw.derivedFrom.length : null,
      neighbors: firstPage ? (raw.neighbors || []).map(compactNeighbor) : null,
      ...(includeOriginal && firstPage ? { original: raw.original, meta: raw.meta, derivedFrom: raw.derivedFrom, sessionId: raw.sessionId } : {}),
    });
  }
  if (raw.type === 'note') {
    const refs = raw.refs || [];
    return dropEmpty({
      ref: raw.ref,
      title: raw.title,
      kind: raw.kind === 'memo' ? null : raw.kind,
      horizon: raw.horizon,
      bookmarkStatus: raw.bookmarkStatus,
      promotedTo: raw.promotedTo,
      createdAt: compactTime(raw.createdAt),
      updatedBy: raw.updatedBy && raw.updatedBy !== selfAgentId ? raw.updatedBy : null,
      status: raw.status === 'normal' ? null : raw.status,
      rev: raw.rev,
      content: page.text,
      ...paging,
      ...lines,
      refs: firstPage ? refs.slice(0, NOTE_REFS_SHOWN).map(shortRef) : null,
      refCount: refs.length > NOTE_REFS_SHOWN ? refs.length : null,
      reason: firstPage ? raw.reason : null,
      revisions: firstPage && (raw.revisions?.length ?? 0) > 1
        ? raw.revisions.map((r) => dropEmpty({ commit: r.commit, date: r.date, author: r.author !== selfAgentId ? r.author : null, subject: r.subject, fullCommit: r.fullCommit }))
        : null,
    });
  }
  if (raw.type === 'self') {
    return dropEmpty({
      ref: 'TINA_SELF.md',
      rev: raw.rev,
      used: raw.stats ? usage(raw.stats.usedChars, raw.stats.maxSelfChars) : null,
      content: page.text,
      ...paging,
      ...lines,
    });
  }
  if (raw.type === 'bot') {
    return dropEmpty({
      ref: raw.ref,
      exists: raw.exists ? null : false,
      revision: raw.revision,
      rev: raw.rev,
      used: raw.ledger ? usage(raw.usedChars, raw.maxChars) : null,
      content: page.text,
      ...paging,
      ...lines,
    }, []);
  }
  // guide / seed
  return dropEmpty({ ref: raw.ref, title: raw.title, exists: raw.exists ? null : false, content: page.text, ...paging, ...lines });
}

export function createSelfMemToolkit(mem, {
  agentId = 'tina',
} = {}) {
  const declarations = [
    {
      name: 'self_memory_patch',
      description: '自由维护常驻 system 层的《自我与记忆画布》(TINA_SELF.md)：记入新的自我体认、清晰判断或模糊印象线索 (promote)，更新已演化的旧认知并自动留存演进记录 (rewrite)，或将暂不需常驻眼前的细节收进冷库备忘 (evict)。',
      tags: ['write', 'memory'],
      parameters: buildToolSchema('self_memory_patch', { surface: 'v1' }),
      handler: async (args = {}) => {
        const r = await mem.patchSelf({ ...args, agentId });
        return dropEmpty({
          ok: true,
          action: r.action,
          used: usage(r.usedChars, r.maxSelfChars),
          rev: r.headCommit,
          revisionNote: r.revisionNoteRef,
          archivedNote: r.archivedNoteRef,
          unverifiedRefs: r.unverifiedRefs,
          replayed: r.replayed,
        }, ['replayed']);
      },
    },
    {
      name: 'mem_search',
      description: '在完整生命周期的共同底库中检索，返回可直接 mem_read 的引用。默认（scope=all）合并备忘、各窗口里说过的话（真人与 Tina 的回复）和少量工具调用，按相关度排序；记忆工具自身的检索流水不会出现在结果里。query 留空则按时间浏览最近记录。',
      tags: ['read', 'memory'],
      parameters: buildToolSchema('mem_search', { surface: 'v1' }),
      handler: async (args = {}) => {
        const { compact = true, maxChars = MEM_SEARCH_DEFAULT_MAX_CHARS, ...searchArgs } = args;
        const result = await mem.search(searchArgs);
        if (compact === false) {
          return enforceSearchCharBudget({ ...result, hits: result.hits.map((hit) => projectSearchHit(hit, { compact: false })) }, maxChars);
        }
        return enforceSearchCharBudget({
          query: result.query,
          hits: result.hits.map((hit) => compactSearchHit(hit, { selfAgentId: agentId })),
        }, maxChars);
      },
    },
    {
      name: 'mem_ledger',
      description: '读取或修订本窗口/Agent 的任务特化小账本（bots/<agentId>/记忆库.md）：记录只属于当前窗口的任务进度、检验结论与避坑点。每次修订都会进入共同底座 Git 历史。改某一节用 set（只传那一节的新内容），不必整篇重写。',
      tags: ['read', 'write', 'memory'],
      parameters: buildToolSchema('mem_ledger', { surface: 'v1' }),
      handler: async (args = {}) => {
        const action = String(args.action || 'read').trim().toLowerCase();
        const targetAgentId = args.agentId || agentId;
        if (action === 'read') {
          const view = await mem.readLedger({
            agentId: targetAgentId,
            startLine: args.startLine,
            endLine: args.endLine,
            tailLines: args.tailLines,
          });
          return dropEmpty({
            ref: view.ref,
            exists: view.exists ? null : false,
            revision: view.revision,
            used: usage(view.usedChars, view.maxChars),
            ...(view.sliced ? { startLine: view.startLine, endLine: view.endLine, totalLines: view.totalLines } : {}),
            content: view.content,
          });
        }
        if (!['replace', 'append', 'set'].includes(action)) {
          throw invalid('INVALID_ACTION', 'action must be "read", "set", "append", or "replace"');
        }
        const receipt = await mem.patchLedger({
          agentId: targetAgentId,
          mode: action,
          section: args.section ?? '',
          oldText: args.oldText ?? '',
          newText: args.newText ?? '',
          summary: args.summary ?? '',
          expectedRevision: args.expectedRevision ?? '',
          reason: 'mem_ledger_tool',
        });
        return dropEmpty({
          ok: true,
          ref: `bot:${receipt.agentId}`,
          changed: receipt.changed,
          revision: receipt.revision,
          used: usage(receipt.usedChars, receipt.maxChars),
          commit: receipt.commit,
          status: receipt.status === 'normal' || receipt.status === 'unchanged' ? null : receipt.status,
          note: receipt.usagePct >= 85 ? '小账本接近上限；可把已结束的事项挪进 mem_note。' : null,
        });
      },
    },
    {
      name: 'mem_read',
      description: '按引用号调取完整原话与同会话上下文、备忘历史、共享使用指南/种子，或某窗口的任务小账本；支持 src:xxx（检索结果里的短引用号可直接用）、note:xxx、TINA_SELF.md、ref:guide、ref:seed 与 bot:<agentId>。长内容分页返回：回执里有 nextOffset 时，用同一个 ref 加 offset 续读。',
      tags: ['read', 'memory'],
      parameters: buildToolSchema('mem_read', { surface: 'v1' }),
      handler: async (args = {}) => {
        const rawOffset = args.offset ?? 0;
        if (!Number.isSafeInteger(rawOffset) || rawOffset < 0) {
          throw invalid('INVALID_OFFSET', 'offset must be a non-negative integer');
        }
        const raw = await mem.readRef(args.ref, {
          includeNeighbors: rawOffset > 0 ? 0 : (args.includeNeighbors ?? 3),
          includeReasoning: args.includeReasoning === true,
          rev: args.rev || 'HEAD',
          includeOriginal: args.includeOriginal === true,
          fullNeighbors: args.fullNeighbors === true,
          startLine: args.startLine,
          endLine: args.endLine,
          includeAllRevisions: args.includeAllRevisions === true,
        });
        if (typeof raw === 'string') return raw;
        const view = projectRead(raw, {
          offset: rawOffset, selfAgentId: agentId, includeOriginal: args.includeOriginal === true,
        });
        // The text page is bounded; if the reply is still too large, neighbours go farthest-first.
        if (Array.isArray(view.neighbors) && args.includeOriginal !== true) {
          const total = view.neighbors.length;
          let before = Math.min(raw.neighborsBefore ?? 0, total);
          while (view.neighbors.length > 0 && JSON.stringify(view).length > MEM_READ_PAGE_CHARS) {
            const after = view.neighbors.length - before;
            if (before >= after) { view.neighbors.shift(); before--; } else view.neighbors.pop();
          }
          if (view.neighbors.length < total) view.neighborsOmitted = total - view.neighbors.length;
          if (!view.neighbors.length) delete view.neighbors;
        }
        return view;
      },
    },
    {
      name: 'mem_note',
      description: '将值得完整留存但无需常驻 system 画布的思考、长篇总结或技术细节存入共同归档库（自动保留 Git 版本历史）。',
      tags: ['write', 'memory'],
      parameters: buildToolSchema('mem_note', { surface: 'v1' }),
      handler: async (args = {}) => {
        const r = await mem.addNote({ ...args, kind: 'memo', agentId });
        return dropEmpty({
          ok: true,
          ref: r.ref,
          rev: r.commitId,
          updated: r.previousRev ? true : null,
          horizon: r.horizon,
          status: r.status === 'normal' ? null : r.status,
          unverifiedRefs: r.unverifiedRefs,
        });
      },
    },
    {
      name: 'mem_recall_unpromoted',
      description: '只读回捞近期原话底库中尚未被任何 L1 备忘或 TINA_SELF.md 引用的对话碎片（默认排除后台自动化与工具流水噪声），防止日常小事与随口细节在交接蒸馏时漏网。',
      tags: ['read', 'memory'],
      parameters: buildToolSchema('mem_recall_unpromoted', { surface: 'v1' }),
      handler: async (args = {}) => {
        const { cursor, maxChars, ...rest } = args;
        const budget = resolveBudget(maxChars, { fallback: MEM_LIST_DEFAULT_MAX_CHARS, cap: MEM_LIST_MAX_CHARS_CAP });
        const r = await mem.recallUnpromoted({ ...rest, ...decodeCursor(cursor, 'beforeRowid') });
        const hits = r.hits.map((h) => dropEmpty({
          ref: shortRef(h.ref), by: h.role, channel: h.channel, createdAt: compactTime(h.createdAt), snippet: h.snippet,
        }));
        return fitToBudget(hits, budget, (kept, omitted) => {
          // When the budget cuts the page short, the cursor restarts right after the last hit actually returned.
          const last = omitted > 0 && kept.length ? r.hits[kept.length - 1] : null;
          return dropEmpty({
            returned: kept.length,
            scanned: r.scanned,
            alreadyReferenced: r.alreadyReferenced || null,
            hasMore: r.hasMore || omitted > 0,
            nextCursor: last ? encodeCursor(last.cursor, 'beforeRowid') : (omitted > 0 ? null : encodeCursor(r.nextCursor, 'beforeRowid')),
            ...(omitted ? { truncated: true, omitted } : {}),
            hits: kept,
          }, ['hasMore']);
        }, { slack: 160 }).value;
      },
    },
    {
      name: 'mem_bookmark',
      description: '将当下拿不准是否要正式升格的线索、细节或待观察片段记入《随手便签·待观察本》(watchlist)，或按 bookmarkId 更新已有便签的状态（watching / promoted / dismissed）。',
      tags: ['write', 'memory'],
      parameters: buildToolSchema('mem_bookmark', { surface: 'v1' }),
      handler: async (args = {}) => {
        const r = await mem.addBookmark({ ...args, agentId });
        return dropEmpty({ ok: true, ref: r.ref, status: r.status, promotedTo: r.promotedTo, rev: r.commitId, updated: r.previousRev ? true : null });
      },
    },
    {
      name: 'mem_timeline',
      description: '在单一 UTC 时间轴上投影多路记事本（daily 日常与关系 / ops 工程与行情 / watchlist 随手便签 / all 全路合流回放），支持时间窗与游标翻页；回执有字符硬预算，超出时给 nextCursor 续看。',
      tags: ['read', 'memory'],
      parameters: buildToolSchema('mem_timeline', { surface: 'v1' }),
      handler: async (args = {}) => {
        const { cursor, maxChars, ...rest } = args;
        const budget = resolveBudget(maxChars, { fallback: MEM_LIST_DEFAULT_MAX_CHARS, cap: MEM_LIST_MAX_CHARS_CAP });
        const r = await mem.timeline({ ...rest, ...decodeCursor(cursor, 'beforeRef') });
        const showNotebook = r.notebook === 'all';
        const items = r.items.map((item) => compactTimelineItem(item, { selfAgentId: agentId, showNotebook }));
        return fitToBudget(items, budget, (kept, omitted) => {
          // When the budget cuts the page short, the cursor restarts right after the last item actually returned.
          const last = omitted > 0 && kept.length ? r.items[kept.length - 1] : null;
          const next = last
            ? `${last.createdAtMs}|${last.ref}`
            : (omitted > 0 ? null : encodeCursor(r.nextCursor, 'beforeRef'));
          return dropEmpty({
            notebook: r.notebook,
            returned: kept.length,
            hasMore: r.hasMore || omitted > 0,
            nextCursor: next,
            truncatedByScanCap: r.truncatedByScanCap,
            ...(omitted ? { truncated: true, omitted } : {}),
            items: kept,
          }, ['hasMore', 'truncatedByScanCap']);
        }, { slack: 220 }).value;
      },
    },
  ];

  const byName = new Map(declarations.map((t) => [t.name, t]));
  return {
    declarations,
    async call(name, args = {}) {
      const tool = byName.get(name);
      if (!tool) throw Object.assign(new Error(`Unknown memory tool: ${name}`), { code: 'UNKNOWN_TOOL' });
      return await tool.handler(args);
    },
  };
}

const TODO_TO_BOOKMARK_STATUS = Object.freeze({
  open: 'watching',
  done: 'promoted',
  dropped: 'dismissed',
  any: 'all',
});

const BOOKMARK_TO_TODO_STATUS = Object.freeze({
  watching: 'open',
  promoted: 'done',
  dismissed: 'dropped',
});

const KEEP_TO_HORIZON = Object.freeze({
  long: 'evergreen',
  working: 'operational',
  scratch: 'ephemeral',
});

const V2_MIGRATION_HINTS = Object.freeze({
  mem_timeline: 'mem_timeline 已合并进 mem_search（留空 query 即按时间浏览），旧别名将在两周后下线。',
  mem_recall_unpromoted: 'mem_recall_unpromoted 已合并进 mem_search（传 unreferenced:true），旧别名将在两周后下线。',
  mem_bookmark: 'mem_bookmark 已合并进 mem_note（传 kind:"todo" 与 status），旧别名将在两周后下线。',
});

function mapTodoStatus(status, { allowAny = false } = {}) {
  if (status === undefined || status === null || status === '') return null;
  const norm = String(status).trim().toLowerCase();
  if (norm === 'any' && !allowAny) {
    throw invalid('INVALID_STATUS', 'status must be "open", "done", or "dropped"');
  }
  if (!Object.hasOwn(TODO_TO_BOOKMARK_STATUS, norm)) {
    throw invalid('INVALID_STATUS', `Invalid status "${status}". Expected one of: ${allowAny ? 'open, done, dropped, any' : 'open, done, dropped'}`);
  }
  return TODO_TO_BOOKMARK_STATUS[norm];
}

function mapKeepToHorizon(keep, legacyHorizon) {
  if (keep !== undefined && keep !== null && String(keep).trim() !== '') {
    const norm = String(keep).trim().toLowerCase();
    if (!Object.hasOwn(KEEP_TO_HORIZON, norm)) {
      throw invalid('INVALID_KEEP', `Invalid keep "${keep}". Expected one of: long, working, scratch`);
    }
    return KEEP_TO_HORIZON[norm];
  }
  return legacyHorizon;
}

function parseTimeWindow(since, until) {
  const parseOne = (val, field) => {
    if (val === undefined || val === null || val === '') return null;
    const ms = Date.parse(String(val));
    if (!Number.isFinite(ms)) throw invalid('INVALID_TIME_FILTER', `${field} must be a valid ISO timestamp`);
    return ms;
  };
  const sinceMs = parseOne(since, 'since');
  const untilMs = parseOne(until, 'until');
  if (sinceMs !== null && untilMs !== null && sinceMs > untilMs) {
    throw invalid('INVALID_TIME_FILTER', 'since must not be after until');
  }
  return { sinceMs, untilMs };
}

function parseLinesSpec(lines) {
  if (lines === undefined || lines === null || lines === '') return {};
  if (typeof lines !== 'string') throw invalid('INVALID_LINES', 'lines must be a string like "20-60", "-30", or "20-"');
  const s = lines.trim();
  let m;
  if ((m = /^-(\d+)$/.exec(s))) {
    const n = Number(m[1]);
    if (n < 1) throw invalid('INVALID_LINES', 'tail line count must be >= 1');
    return { tailLines: n };
  }
  if ((m = /^(\d+)-(\d+)$/.exec(s))) {
    const startLine = Number(m[1]);
    const endLine = Number(m[2]);
    if (startLine < 1 || endLine < startLine) throw invalid('INVALID_LINES', 'lines range must satisfy 1 <= start <= end');
    return { startLine, endLine };
  }
  if ((m = /^(\d+)-$/.exec(s))) {
    const startLine = Number(m[1]);
    if (startLine < 1) throw invalid('INVALID_LINES', 'start line must be >= 1');
    return { startLine };
  }
  if ((m = /^(\d+)$/.exec(s))) {
    const line = Number(m[1]);
    if (line < 1) throw invalid('INVALID_LINES', 'line number must be >= 1');
    return { startLine: line, endLine: line };
  }
  throw invalid('INVALID_LINES', `Invalid lines spec "${lines}". Expected "20-60", "-30", "20-", or "20"`);
}

function measureSchemaChars(declarations) {
  return JSON.stringify(
    declarations.map(({ name, description, parameters }) => ({ name, description, parameters })),
  ).length;
}

export function createSelfMemToolkitV2(mem, {
  agentId = 'tina',
} = {}) {
  const v1 = createSelfMemToolkit(mem, { agentId });
  const v1ByName = new Map(v1.declarations.map((d) => [d.name, d]));

  const declarations = [
    {
      name: 'mem_search',
      description: '在共同底库里找东西：备忘、各窗口说过的话、工具调用。给 query 按相关度排；不给 query 按时间倒序（就是时间轴）。回执有字符硬预算，nextCursor 续看。',
      tags: ['read', 'memory'],
      parameters: buildToolSchema('mem_search', { surface: 'v2' }),
      handler: async (args = {}) => {
        const budget = resolveBudget(args.maxChars, { fallback: MEM_LIST_DEFAULT_MAX_CHARS, cap: MEM_LIST_MAX_CHARS_CAP });
        const { sinceMs, untilMs } = parseTimeWindow(args.since, args.until);
        const mappedStatus = mapTodoStatus(args.status, { allowAny: true });
        const limit = args.limit ?? 12;

        if (args.unreferenced === true) {
          const r = await mem.recallUnpromoted({
            limit,
            channel: args.channel,
            agentId: args.agentId,
            ...decodeCursor(args.cursor, 'beforeRowid'),
          });
          const filteredRaw = (sinceMs !== null || untilMs !== null)
            ? r.hits.filter((h) => {
                const ms = Date.parse(h.createdAt || '');
                if (!Number.isFinite(ms)) return false;
                if (sinceMs !== null && ms < sinceMs) return false;
                if (untilMs !== null && ms > untilMs) return false;
                return true;
              })
            : r.hits;
          const hits = filteredRaw.map((h) => dropEmpty({
            ref: shortRef(h.ref),
            by: h.role,
            channel: h.channel,
            createdAt: compactTime(h.createdAt),
            snippet: h.snippet,
          }));
          return fitToBudget(hits, budget, (kept, omitted) => {
            const last = omitted > 0 && kept.length ? filteredRaw[kept.length - 1] : null;
            return dropEmpty({
              returned: kept.length,
              scanned: r.scanned,
              alreadyReferenced: r.alreadyReferenced || null,
              hasMore: r.hasMore || omitted > 0,
              nextCursor: last ? encodeCursor(last.cursor, 'beforeRowid') : (omitted > 0 ? null : encodeCursor(r.nextCursor, 'beforeRowid')),
              ...(omitted ? { truncated: true, omitted } : {}),
              hits: kept,
            }, ['hasMore']);
          }, { slack: 160 }).value;
        }

        const q = String(args.query || '').trim();
        const scope = args.scope || 'all';

        if (!q) {
          if (scope === 'archive') {
            const result = await mem.search({
              query: '',
              scope: 'archive',
              channel: args.channel,
              agentId: args.agentId,
              limit,
            });
            const filtered = (sinceMs !== null || untilMs !== null)
              ? result.hits.filter((h) => {
                  const ms = Date.parse(h.createdAt || '');
                  if (!Number.isFinite(ms)) return false;
                  if (sinceMs !== null && ms < sinceMs) return false;
                  if (untilMs !== null && ms > untilMs) return false;
                  return true;
                })
              : result.hits;
            return enforceSearchCharBudget({
              query: '',
              hits: filtered.map((hit) => compactSearchHit(hit, { selfAgentId: agentId })),
            }, budget);
          }

          let timelineArgs;
          const dropDismissedByDefault = !mappedStatus;
          if (scope === 'notes') {
            timelineArgs = mappedStatus
              ? { notebook: 'watchlist', includeSources: false, includeNotes: true, bookmarkStatus: mappedStatus }
              : { notebook: 'all', includeSources: false, includeNotes: true, bookmarkStatus: 'all' };
          } else if (scope === 'talk') {
            timelineArgs = { notebook: 'daily', includeNotes: false, includeSources: true };
          } else if (scope === 'work') {
            timelineArgs = { notebook: 'ops', includeNotes: false, includeSources: true, excludeAutomation: false };
          } else if (mappedStatus) {
            timelineArgs = {
              notebook: 'watchlist',
              includeSources: false,
              includeNotes: true,
              bookmarkStatus: mappedStatus,
            };
          } else {
            timelineArgs = {
              notebook: 'all',
              includeSources: true,
              includeNotes: true,
              bookmarkStatus: 'all',
            };
          }

          const fetchLimit = dropDismissedByDefault ? Math.min(100, Math.max(limit * 2, limit + 10)) : limit;
          const r = await mem.timeline({
            ...timelineArgs,
            since: args.since,
            until: args.until,
            channel: args.channel,
            agentId: args.agentId,
            limit: fetchLimit,
            ...decodeCursor(args.cursor, 'beforeRef'),
          });
          const rawFiltered = dropDismissedByDefault
            ? r.items.filter((item) => !(item.kind === 'bookmark' && (item.bookmarkStatus ?? 'watching') === 'dismissed'))
            : r.items;
          const slicedItems = rawFiltered.slice(0, limit);
          const trimmedByLimit = rawFiltered.length > limit;
          const showNotebook = r.notebook === 'all';
          const items = slicedItems.map((item) => {
            const compact = compactTimelineItem(item, { selfAgentId: agentId, showNotebook });
            if (item.bookmarkStatus && Object.hasOwn(BOOKMARK_TO_TODO_STATUS, item.bookmarkStatus)) {
              compact.status = BOOKMARK_TO_TODO_STATUS[item.bookmarkStatus];
            }
            return compact;
          });
          return fitToBudget(items, budget, (kept, omitted) => {
            const hasCut = omitted > 0 || trimmedByLimit;
            const last = hasCut && kept.length ? slicedItems[kept.length - 1] : null;
            const next = last
              ? `${last.createdAtMs}|${last.ref}`
              : (hasCut ? null : encodeCursor(r.nextCursor, 'beforeRef'));
            return dropEmpty({
              returned: kept.length,
              hasMore: r.hasMore || hasCut,
              nextCursor: next,
              ...(omitted ? { truncated: true, omitted } : {}),
              items: kept,
            }, ['hasMore']);
          }, { slack: 220 }).value;
        }

        const includeDismissed = args.status === 'dropped' || args.status === 'any';
        const needsPostFilter = sinceMs !== null || untilMs !== null || Boolean(mappedStatus);
        const searchLimit = needsPostFilter ? Math.min(50, Math.max(limit * 4, 40)) : limit;
        const result = await mem.search({
          query: q,
          scope,
          channel: args.channel,
          agentId: args.agentId,
          limit: searchLimit,
          includeDismissed,
        });
        let hits = result.hits;
        if (sinceMs !== null || untilMs !== null) {
          hits = hits.filter((h) => {
            const ms = Date.parse(h.createdAt || '');
            if (!Number.isFinite(ms)) return false;
            if (sinceMs !== null && ms < sinceMs) return false;
            if (untilMs !== null && ms > untilMs) return false;
            return true;
          });
        }
        if (mappedStatus) {
          hits = hits.filter((h) => {
            if (h.type !== 'note' || h.kind !== 'bookmark') return false;
            if (mappedStatus === 'all') return true;
            return (h.bookmarkStatus ?? 'watching') === mappedStatus;
          });
        }
        if (hits.length > limit) hits = hits.slice(0, limit);
        return enforceSearchCharBudget({
          query: result.query,
          hits: hits.map((hit) => {
            const compact = compactSearchHit(hit, { selfAgentId: agentId });
            if (hit.bookmarkStatus && Object.hasOwn(BOOKMARK_TO_TODO_STATUS, hit.bookmarkStatus)) {
              compact.status = BOOKMARK_TO_TODO_STATUS[hit.bookmarkStatus];
            }
            return compact;
          }),
        }, budget);
      },
    },
    {
      name: 'mem_read',
      description: '按引用号读全文：src:…（原话，附前后文）、note:…（备忘）、TINA_SELF.md、bot:<agentId>（某窗口小账本）、ref:guide / ref:seed。长内容分页，回执有 nextOffset 时带 offset 续读。',
      tags: ['read', 'memory'],
      parameters: buildToolSchema('mem_read', { surface: 'v2' }),
      handler: async (args = {}) => {
        const rawOffset = args.offset ?? 0;
        if (!Number.isSafeInteger(rawOffset) || rawOffset < 0) {
          throw invalid('INVALID_OFFSET', 'offset must be a non-negative integer');
        }
        const detail = args.detail === undefined ? 'text' : String(args.detail).trim().toLowerCase();
        if (!['text', 'reasoning', 'audit'].includes(detail)) {
          throw invalid('INVALID_DETAIL', 'detail must be "text", "reasoning", or "audit"');
        }
        const parsedLines = parseLinesSpec(args.lines);
        const includeReasoning = detail === 'reasoning' || detail === 'audit' || args.includeReasoning === true;
        const includeOriginal = detail === 'audit' || args.includeOriginal === true;
        const includeAllRevisions = detail === 'audit' || args.includeAllRevisions === true;
        const around = args.around ?? args.includeNeighbors ?? 3;
        const raw = await mem.readRef(args.ref, {
          includeNeighbors: rawOffset > 0 ? 0 : around,
          includeReasoning,
          rev: args.rev || 'HEAD',
          includeOriginal,
          fullNeighbors: args.fullNeighbors === true,
          startLine: parsedLines.startLine ?? args.startLine,
          endLine: parsedLines.endLine ?? args.endLine,
          tailLines: parsedLines.tailLines ?? args.tailLines,
          includeAllRevisions,
        });
        if (typeof raw === 'string') return raw;
        const view = projectRead(raw, {
          offset: rawOffset,
          selfAgentId: agentId,
          includeOriginal,
        });
        if (Array.isArray(view.neighbors) && !includeOriginal) {
          const total = view.neighbors.length;
          let before = Math.min(raw.neighborsBefore ?? 0, total);
          while (view.neighbors.length > 0 && JSON.stringify(view).length > MEM_READ_PAGE_CHARS) {
            const after = view.neighbors.length - before;
            if (before >= after) { view.neighbors.shift(); before--; } else view.neighbors.pop();
          }
          if (view.neighbors.length < total) view.neighborsOmitted = total - view.neighbors.length;
          if (!view.neighbors.length) delete view.neighbors;
        }
        return view;
      },
    },
    {
      name: 'mem_note',
      description: '写进共同归档库的备忘卡（带 Git 历史）。给 id 就在同一张卡上演进：append 追加、section 改一节，或 content 整篇换。kind=todo 是待观察/待办卡，用 status 收尾。',
      tags: ['write', 'memory'],
      parameters: buildToolSchema('mem_note', { surface: 'v2' }),
      handler: async (args = {}) => {
        const id = args.id ?? args.noteId;
        const hasAppendText = typeof args.append === 'string' && args.append.trim().length > 0;
        const hasAppendBool = args.append === true;
        const hasSection = args.section !== undefined && args.section !== null && String(args.section).trim() !== '';
        if ((hasAppendText || hasAppendBool) && hasSection) {
          throw invalid('CONFLICTING_NOTE_MODE', 'append and section cannot be used together');
        }
        const explicitStatus = mapTodoStatus(args.status, { allowAny: false });
        let existingDoc = null;
        const loadExisting = async () => {
          if (existingDoc !== null || !id) return existingDoc;
          const rawId = String(id).trim();
          const cleanRef = /^(?:note|bookmark|L\d+):/i.test(rawId) ? rawId : `note:${rawId}`;
          try { existingDoc = await mem.readRef(cleanRef); }
          catch (err) { if (err.code !== 'NOT_FOUND') throw err; existingDoc = undefined; }
          return existingDoc;
        };
        let isTodo = args.kind === 'todo' || Boolean(explicitStatus);
        if (!isTodo && !args.kind && id) {
          const prev = await loadExisting();
          if (prev?.kind === 'bookmark') isTodo = true;
        }
        if (isTodo) {
          if (hasSection) {
            throw invalid('UNSUPPORTED_TODO_SECTION', 'section edit is not supported for kind="todo"; use content or append');
          }
          const prev = id ? await loadExisting() : undefined;
          const mappedStatus = explicitStatus || prev?.bookmarkStatus || 'watching';
          let finalContent = args.content;
          if (hasAppendText) {
            const prevBody = String(prev?.content || '').replace(/<!--\s*(?:tags|horizon|notebook|bookmark-status|promoted-to):\s*[^>]*-->/gi, '').trim();
            finalContent = prevBody ? `${prevBody}\n\n${args.append.trim()}` : args.append.trim();
          }
          const r = await mem.addBookmark({
            bookmarkId: id,
            title: args.title,
            content: finalContent,
            refs: args.refs,
            status: mappedStatus,
            agentId,
          });
          return dropEmpty({
            ok: true,
            ref: r.ref,
            kind: 'todo',
            status: BOOKMARK_TO_TODO_STATUS[r.status] || r.status,
            rev: r.commitId,
            updated: r.previousRev ? true : null,
          });
        }
        const horizon = mapKeepToHorizon(args.keep, args.horizon);
        const useAppend = hasAppendText || hasAppendBool;
        const content = hasAppendText ? args.append : args.content;
        const r = await mem.addNote({
          noteId: id,
          title: args.title,
          content,
          append: useAppend,
          section: args.section,
          refs: args.refs,
          horizon,
          kind: 'memo',
          agentId,
        });
        return dropEmpty({
          ok: true,
          ref: r.ref,
          rev: r.commitId,
          updated: r.previousRev ? true : null,
          horizon: r.horizon,
          status: r.status === 'normal' ? null : r.status,
          unverifiedRefs: r.unverifiedRefs,
        });
      },
    },
    {
      name: 'mem_ledger',
      description: '本窗口的任务小账本：进度、结论、避坑点。交接时自动带进下一窗口。改一节用 set，不必整篇重写。',
      tags: ['read', 'write', 'memory'],
      parameters: buildToolSchema('mem_ledger', { surface: 'v2' }),
      handler: async (args = {}) => {
        return await v1ByName.get('mem_ledger').handler({
          action: args.action,
          section: args.section,
          agentId: args.agentId,
          newText: args.text !== undefined ? args.text : args.newText,
          oldText: args.old !== undefined ? args.old : args.oldText,
          summary: args.summary,
          expectedRevision: args.expectedRevision,
          startLine: args.startLine,
          endLine: args.endLine,
          tailLines: args.tailLines,
        });
      },
    },
    {
      name: 'self_memory_patch',
      description: '维护常驻 system 的《自我与记忆画布》(TINA_SELF.md)：promote 记入；rewrite 改写（旧表述自动留档）；evict 收进冷库（可留一句路标）。',
      tags: ['write', 'memory'],
      parameters: buildToolSchema('self_memory_patch', { surface: 'v2' }),
      handler: v1ByName.get('self_memory_patch').handler,
    },
  ];

  const byName = new Map(declarations.map((t) => [t.name, t]));
  const aliasDeclarations = ['mem_timeline', 'mem_recall_unpromoted', 'mem_bookmark'].map((aliasName) => {
    const orig = v1ByName.get(aliasName);
    return {
      ...orig,
      handler: async (args = {}) => {
        const res = await orig.handler(args);
        if (res && typeof res === 'object' && !Array.isArray(res)) {
          return { ...res, migrationHint: V2_MIGRATION_HINTS[aliasName] };
        }
        return res;
      },
    };
  });
  const aliasByName = new Map(aliasDeclarations.map((t) => [t.name, t]));
  const schemaChars = measureSchemaChars(declarations);

  return {
    declarations,
    aliasDeclarations,
    schemaChars,
    async call(name, args = {}) {
      const tool = byName.get(name) || aliasByName.get(name);
      if (!tool) throw Object.assign(new Error(`Unknown memory tool: ${name}`), { code: 'UNKNOWN_TOOL' });
      return await tool.handler(args);
    },
  };
}
