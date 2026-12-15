import { isShortSourceId } from './budget.mjs';

export const REF_EDGE_TYPES = Object.freeze({
  CITES: 'cites',
  CITES_SHORT: 'cites_short',
  BOOKMARKS: 'bookmarks',
  BOOKMARKS_SHORT: 'bookmarks_short',
});

const REF_EXTRACT_RE = /\b(?:src|note|bookmark|L[1-9]\d*|bot):[A-Za-z0-9][A-Za-z0-9_.:/-]*/gi;
const FENCED_CODE_RE = /```[\s\S]*?```/g;
const INLINE_CODE_RE = /`[^`]*`/g;

export function ensureRefEdgesSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ref_edges (
      src_ref TEXT NOT NULL,
      dst_ref TEXT NOT NULL,
      edge_type TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      PRIMARY KEY (src_ref, dst_ref, edge_type)
    );
    CREATE INDEX IF NOT EXISTS idx_ref_edges_dst
      ON ref_edges(dst_ref, edge_type, created_at_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_ref_edges_src
      ON ref_edges(src_ref, edge_type, created_at_ms DESC);
  `);
}

/** Normalize a ref string (`L1:x` / `bookmark:x` -> `note:x`, strip brackets). */
export function normalizeRefTarget(rawRef) {
  const clean = String(rawRef || '').trim().replace(/^\[|\]$/g, '');
  if (!clean) return '';
  if (/^(?:L[1-9]\d*|bookmark):/i.test(clean)) {
    return `note:${clean.slice(clean.indexOf(':') + 1)}`;
  }
  if (/^src:/i.test(clean)) return `src:${clean.slice(4)}`;
  if (/^note:/i.test(clean)) return `note:${clean.slice(5)}`;
  if (/^bot:/i.test(clean)) return `bot:${clean.slice(4)}`;
  return clean;
}

/**
 * Extract normalized `src:...`, `note:...`, `bot:...` refs from prose/markdown.
 * Strips fenced and inline code spans so literal examples do not pollute ref_edges.
 */
export function extractRefsFromText(text) {
  const stripped = String(text || '')
    .replace(FENCED_CODE_RE, ' ')
    .replace(INLINE_CODE_RE, ' ');
  const found = stripped.match(REF_EXTRACT_RE) || [];
  const out = new Set();
  for (const raw of found) {
    const cleaned = raw.replace(/[.:/]+$/, '');
    const norm = normalizeRefTarget(cleaned);
    if (norm) out.add(norm);
  }
  return [...out];
}

/**
 * Resolve raw refs into `{ dstRef, edgeType }` edge tuples, expanding short
 * hashed source refs (`src:<kind>:<12hex>`) to full `src:<kind>:<64hex>` when known.
 */
export function resolveEdgeTargets(rawRefs, { edgeType = REF_EDGE_TYPES.CITES, resolveShortSourceId = null } = {}) {
  const out = [];
  const seen = new Set();
  for (const raw of rawRefs || []) {
    const norm = normalizeRefTarget(raw);
    if (!norm) continue;
    let dstRef = norm;
    let finalType = edgeType;
    if (norm.startsWith('src:')) {
      const id = norm.slice(4);
      if (isShortSourceId(id) && typeof resolveShortSourceId === 'function') {
        let fullId = null;
        try { fullId = resolveShortSourceId(id); } catch { fullId = null; }
        if (fullId) {
          dstRef = `src:${fullId}`;
        } else {
          finalType = edgeType === REF_EDGE_TYPES.BOOKMARKS
            ? REF_EDGE_TYPES.BOOKMARKS_SHORT
            : REF_EDGE_TYPES.CITES_SHORT;
        }
      }
    }
    const dedupKey = `${dstRef}\u0000${finalType}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    out.push({ dstRef, edgeType: finalType });
  }
  return out;
}

export function prepareRefEdgeStmts(db) {
  return {
    delBySrc: db.prepare('DELETE FROM ref_edges WHERE src_ref = ?'),
    insertEdge: db.prepare(`
      INSERT OR IGNORE INTO ref_edges (src_ref, dst_ref, edge_type, created_at_ms)
      VALUES (?, ?, ?, ?)
    `),
    listShortEdges: db.prepare(`
      SELECT src_ref, dst_ref, edge_type, created_at_ms
      FROM ref_edges
      WHERE edge_type IN ('cites_short', 'bookmarks_short')
    `),
    delExactEdge: db.prepare(`
      DELETE FROM ref_edges WHERE src_ref = ? AND dst_ref = ? AND edge_type = ?
    `),
  };
}

export function syncRefEdgesForSource(edgeStmts, srcRef, edgeItems, createdAtMs = Date.now()) {
  const ts = Number(createdAtMs) || Date.now();
  edgeStmts.delBySrc.run(srcRef);
  let count = 0;
  for (const item of edgeItems || []) {
    const dstRef = typeof item === 'string' ? item : item?.dstRef;
    const edgeType = typeof item === 'string' ? REF_EDGE_TYPES.CITES : (item?.edgeType || REF_EDGE_TYPES.CITES);
    if (!dstRef || dstRef === srcRef) continue;
    edgeStmts.insertEdge.run(srcRef, dstRef, edgeType, ts);
    count++;
  }
  return count;
}

export function expandRefEdges(db, ref, { direction = 'both', edgeTypes = null, limit = 50 } = {}) {
  const t0 = performance.now();
  const target = normalizeRefTarget(ref) || String(ref || '').trim();
  const cap = Math.max(1, Math.min(200, Number(limit) || 50));
  const hasTypes = Array.isArray(edgeTypes) && edgeTypes.length > 0;
  const edgeFilter = hasTypes ? `AND edge_type IN (${edgeTypes.map(() => '?').join(',')})` : '';
  const edgeParams = hasTypes ? edgeTypes : [];

  let inbound = [];
  let outbound = [];
  if (direction === 'inbound' || direction === 'both') {
    inbound = db.prepare(`
      SELECT src_ref AS ref, edge_type AS edgeType, created_at_ms AS createdAtMs
      FROM ref_edges
      WHERE dst_ref = ? ${edgeFilter}
      ORDER BY created_at_ms DESC, src_ref ASC
      LIMIT ?
    `).all(target, ...edgeParams, cap);
  }
  if (direction === 'outbound' || direction === 'both') {
    outbound = db.prepare(`
      SELECT dst_ref AS ref, edge_type AS edgeType, created_at_ms AS createdAtMs
      FROM ref_edges
      WHERE src_ref = ? ${edgeFilter}
      ORDER BY created_at_ms DESC, dst_ref ASC
      LIMIT ?
    `).all(target, ...edgeParams, cap);
  }
  return {
    ref: target,
    inbound,
    outbound,
    inboundCount: inbound.length,
    outboundCount: outbound.length,
    elapsedMs: +(performance.now() - t0).toFixed(3),
  };
}
