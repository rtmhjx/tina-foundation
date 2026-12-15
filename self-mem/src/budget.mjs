/**
 * Context-budget primitives for everything a memory tool returns.
 * Every character sent back to the model is paid for on each later turn of the
 * window, so read tools share one rule: a hard character budget, the most
 * valuable items first, and a cursor for the rest.
 */

const LONG_SOURCE_REF_RE = /^(src:(?:[A-Za-z0-9_.-]+:)+)([0-9a-f]{64})$/;
const SHORT_SOURCE_ID_RE = /^(?:[A-Za-z0-9_.-]+:)+[0-9a-f]{8,63}$/;
export const SHORT_HASH_CHARS = 12;

/**
 * `src:<kind>:<64 hex>` → `src:<kind>:<12 hex>`. The archive resolves the
 * prefix back to the one full id (12 hex had zero collisions across 1.44M
 * production ids); anything that is not a hashed source id is returned as is.
 */
export function shortRef(ref) {
  const m = LONG_SOURCE_REF_RE.exec(String(ref ?? ''));
  return m ? `${m[1]}${m[2].slice(0, SHORT_HASH_CHARS)}` : ref;
}

/** True when `id` (without `src:`) has the shape of an abbreviated hashed source id. */
export const isShortSourceId = (id) => SHORT_SOURCE_ID_RE.test(String(id ?? ''));

/** `2026-12-11T07:04:11.123Z` → `2026-12-11T07:04Z`; other shapes pass through untouched. */
export function compactTime(iso) {
  return typeof iso === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(iso) ? `${iso.slice(0, 16)}Z` : iso;
}

/** Drop fields that carry no information (null, undefined, '', [], false flags listed in `falsy`). */
export function dropEmpty(obj, falsy = []) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === null || v === undefined || v === '') continue;
    if (Array.isArray(v) && v.length === 0) continue;
    if (v === false && falsy.includes(k)) continue;
    out[k] = v;
  }
  return out;
}

export function resolveBudget(maxChars, { fallback, min = 200, cap }) {
  const raw = maxChars ?? fallback;
  if (!Number.isSafeInteger(raw) || raw < min) {
    throw Object.assign(new Error(`maxChars must be an integer >= ${min}`), { code: 'INVALID_MAX_CHARS' });
  }
  return Math.min(cap, raw);
}

/**
 * Keep the longest prefix of `items` whose serialized envelope stays within
 * `budget` characters. One pass: each item is serialized exactly once. The cap
 * is hard: if not even the first item fits, the page is empty and `omitted`
 * says how many were held back.
 * `envelope(kept, omitted)` builds the final object and must not grow by more
 * than `slack` characters between the empty and the final call.
 */
export function fitToBudget(items, budget, envelope, { slack = 96 } = {}) {
  const base = JSON.stringify(envelope([], items.length)).length + slack;
  let used = base;
  let n = 0;
  for (const item of items) {
    const cost = JSON.stringify(item).length + 1;
    if (used + cost > budget) break;
    used += cost;
    n++;
  }
  const kept = items.slice(0, n);
  return { kept, omitted: items.length - n, value: envelope(kept, items.length - n) };
}

/** A character page of `text` with what the caller needs to continue. */
export function pageText(text, offset = 0, pageChars = 6000) {
  const s = String(text ?? '');
  const start = Math.min(Math.max(0, offset), s.length);
  const end = Math.min(s.length, start + pageChars);
  return {
    text: s.slice(start, end),
    chars: s.length,
    ...(start > 0 ? { offset: start } : {}),
    ...(end < s.length ? { nextOffset: end } : {}),
  };
}

const clipLine = (text, max) => {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};

/** What the model needs from a search hit: where, when, who, and the matching text. */
export function compactSearchHit(hit, { selfAgentId = '' } = {}) {
  if (hit.type === 'note') {
    return dropEmpty({
      ref: hit.ref,
      title: hit.title,
      kind: hit.kind === 'memo' ? null : hit.kind,
      horizon: hit.horizon,
      bookmarkStatus: hit.bookmarkStatus,
      promotedTo: hit.promotedTo,
      createdAt: compactTime(hit.createdAt),
      agentId: hit.agentId && hit.agentId !== selfAgentId ? hit.agentId : null,
      refCount: Array.isArray(hit.refs) && hit.refs.length ? hit.refs.length : null,
      snippet: hit.snippet,
    });
  }
  return dropEmpty({
    ref: shortRef(hit.ref),
    by: hit.label ?? hit.role,
    channel: hit.channel,
    createdAt: compactTime(hit.createdAt),
    agentId: hit.agentId && hit.agentId !== selfAgentId ? hit.agentId : null,
    snippet: hit.snippet,
    reasoningSnippet: hit.reasoningSnippet,
  });
}

export function compactTimelineItem(item, { selfAgentId = '', showNotebook = true } = {}) {
  return dropEmpty({
    ref: shortRef(item.ref),
    createdAt: compactTime(item.createdAt),
    notebook: showNotebook ? item.notebook : null,
    kind: item.layer === 'L1' ? item.kind : null,
    by: item.layer === 'L0' ? item.role : null,
    channel: item.channel,
    title: item.title,
    horizon: item.horizon,
    bookmarkStatus: item.bookmarkStatus,
    promotedTo: item.promotedTo,
    agentId: item.agentId && item.agentId !== selfAgentId ? item.agentId : null,
    refCount: Array.isArray(item.refs) && item.refs.length ? item.refs.length : null,
    snippet: item.snippet,
  });
}

export function compactNeighbor(n) {
  return dropEmpty({
    ref: shortRef(n.ref),
    by: n.role,
    createdAt: compactTime(n.createdAt),
    content: n.content,
    contentChars: n.truncated ? n.contentChars : null,
  });
}

export const usage = (used, max) => `${used}/${max}`;
export { clipLine };
