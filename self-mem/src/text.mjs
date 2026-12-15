/** Tokenisation and snippet windowing shared by the index writer and the recall ranker. Pure. */

const TOKEN_RE = /[A-Za-z0-9_.:/-]+|[\u4e00-\u9fff]+/g;
const CJK_RUN_RE = /^[\u4e00-\u9fff]+$/;
const DEFAULT_MAX_TERM_FREQ = 64;

/**
 * Splits identifier chunks such as `camelCase`, `PascalCase`, `HTTPServer`,
 * `snake_case`, `kebab-case`, and `dotted.path/name` into lowercase subwords.
 */
export function splitIdentifierSubwords(rawChunk) {
  const chunk = String(rawChunk || '');
  if (!chunk) return [];
  const camelExpanded = chunk
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
  return camelExpanded
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/**
 * FTS5 pre-segmentation:
 * - Index side (`forQuery: false`, default): preserves real term frequency (TF,
 *   capped by `maxTermFreq`) for accurate FTS5 BM25 ranking, expands CJK runs into
 *   bigrams + unigrams, and emits compound identifiers alongside camelCase /
 *   PascalCase / snake_case subwords.
 * - Query side (`forQuery: true`): deduplicates tokens and emits query-friendly
 *   subwords (CJK bigrams only) for matching both compound and split tokens.
 */
export function segmentForFts(text, { forQuery = false, maxTermFreq = DEFAULT_MAX_TERM_FREQ } = {}) {
  const tokens = [];
  for (const m of String(text || '').matchAll(TOKEN_RE)) {
    const chunk = m[0];
    if (CJK_RUN_RE.test(chunk)) {
      const chars = Array.from(chunk);
      if (chars.length === 1) tokens.push(chars[0]);
      else {
        for (let i = 0; i < chars.length - 1; i++) tokens.push(chars[i] + chars[i + 1]);
        if (!forQuery) tokens.push(...chars);
      }
      continue;
    }

    const fullLower = chunk.toLowerCase();
    tokens.push(fullLower);
    const subwords = splitIdentifierSubwords(chunk);
    if (subwords.length > 1 || (subwords.length === 1 && subwords[0] !== fullLower)) {
      for (const sw of subwords) {
        if (sw !== fullLower) tokens.push(sw);
      }
    }
  }

  if (forQuery) return [...new Set(tokens)];
  if (!Number.isFinite(maxTermFreq) || maxTermFreq <= 0) return tokens;

  const counts = new Map();
  const capped = [];
  for (const tok of tokens) {
    const n = (counts.get(tok) ?? 0) + 1;
    if (n <= maxTermFreq) {
      counts.set(tok, n);
      capped.push(tok);
    }
  }
  return capped;
}

/** Index-side tokenization (preserves TF + identifier subwords). */
export function segmentForFtsIndex(text, opts = {}) {
  return segmentForFts(text, { ...opts, forQuery: false });
}

/** Query-side tokenization (deduplicated + subword-friendly). */
export function segmentForFtsQuery(text, opts = {}) {
  return segmentForFts(text, { ...opts, forQuery: true });
}

/**
 * Query-side groups preserving compound identifier -> subword AND-expansion so
 * searching `getWorkspaceSpecs` matches `get workspace specs` without degrading
 * `W359_UPDATED_THREE` into loose single-subword OR matches.
 */
export function queryTokenGroups(query) {
  const groups = [];
  const seen = new Set();
  for (const m of String(query || '').matchAll(TOKEN_RE)) {
    const chunk = m[0];
    if (CJK_RUN_RE.test(chunk)) {
      const chars = Array.from(chunk);
      if (chars.length === 1) {
        if (!seen.has(chars[0])) { seen.add(chars[0]); groups.push({ term: chars[0], subwords: [] }); }
      } else {
        for (let i = 0; i < chars.length - 1; i++) {
          const bg = chars[i] + chars[i + 1];
          if (!seen.has(bg)) { seen.add(bg); groups.push({ term: bg, subwords: [] }); }
        }
      }
      continue;
    }
    const fullLower = chunk.toLowerCase();
    if (seen.has(fullLower)) continue;
    seen.add(fullLower);
    const subwords = splitIdentifierSubwords(chunk);
    const distinctSubs = subwords.length > 1 || (subwords.length === 1 && subwords[0] !== fullLower)
      ? [...new Set(subwords)]
      : [];
    groups.push({ term: fullLower, subwords: distinctSubs });
  }
  return groups;
}

/** Builds a safe FTS5 MATCH expression from deduplicated query groups. */
export function buildFtsQuery(query, operator = 'OR') {
  const op = operator === 'AND' ? ' AND ' : ' OR ';
  const q = (t) => `"${t.replace(/"/g, '""')}"`;
  const groups = queryTokenGroups(query);
  if (!groups.length) return '';
  return groups.map((g) => {
    if (g.subwords.length >= 2) {
      return `(${q(g.term)} OR (${g.subwords.map(q).join(' AND ')}))`;
    }
    if (g.subwords.length === 1) {
      return `(${q(g.term)} OR ${q(g.subwords[0])})`;
    }
    return q(g.term);
  }).join(op);
}

/** Distinct query terms as they can be found verbatim in lower-cased text. */
export function queryTerms(query) {
  return segmentForFts(query, { forQuery: true }).filter((t) => t.replace(/[_.:/-]/g, '').length > 0);
}

/** Fraction of query terms (or compound term groups) present in `lowerText` (0..1). */
export function termCoverage(lowerText, terms) {
  if (!terms.length) return 0;
  let hit = 0;
  for (const entry of terms) {
    if (typeof entry === 'string') {
      if (lowerText.includes(entry)) hit++;
    } else if (entry && typeof entry === 'object') {
      if (lowerText.includes(entry.term)) hit++;
      else if (entry.subwords?.length && entry.subwords.every((sw) => lowerText.includes(sw))) hit++;
    }
  }
  return hit / terms.length;
}

const isLowSurrogate = (code) => code >= 0xdc00 && code <= 0xdfff;

/**
 * Keyword-in-context window: the `max`-character span of `text` that contains
 * the most distinct query terms, instead of the first `max` characters.
 * Whitespace is collapsed first; cut edges are marked with an ellipsis.
 */
export function kwicSnippet(text, terms, max = 240) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  const lower = flat.toLowerCase();
  const marks = [];
  terms.forEach((term, ti) => {
    let from = 0;
    for (let n = 0; n < 32; n++) {
      const at = lower.indexOf(term, from);
      if (at < 0) break;
      marks.push([at, ti, term.length]);
      from = at + term.length;
    }
  });
  if (!marks.length) return `${flat.slice(0, max - 1)}…`;
  marks.sort((a, b) => a[0] - b[0]);

  const lead = Math.min(48, Math.floor(max / 5));
  const span = max - lead - 2;
  let best = { score: -1, start: 0 };
  const counts = new Map();
  let right = 0;
  let weight = 0;
  for (let left = 0; left < marks.length; left++) {
    while (right < marks.length && marks[right][0] + marks[right][2] - marks[left][0] <= span) {
      const [, ti, len] = marks[right];
      const c = counts.get(ti) ?? 0;
      if (c === 0) weight += 1 + Math.min(len, 12) / 12;
      counts.set(ti, c + 1);
      right++;
    }
    if (weight > best.score) best = { score: weight, start: marks[left][0] };
    const [, ti, len] = marks[left];
    const c = counts.get(ti) ?? 0;
    if (c <= 1) { counts.delete(ti); weight -= 1 + Math.min(len, 12) / 12; } else counts.set(ti, c - 1);
    if (right <= left) right = left + 1;
  }

  let start = Math.max(0, best.start - lead);
  let end = Math.min(flat.length, start + max - 2);
  if (end === flat.length) start = Math.max(0, end - (max - 1));
  if (start > 0 && isLowSurrogate(flat.charCodeAt(start))) start++;
  if (end < flat.length && isLowSurrogate(flat.charCodeAt(end))) end--;
  return `${start > 0 ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`;
}
