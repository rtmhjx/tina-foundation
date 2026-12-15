/**
 * Recall index: a narrow, signal-tiered projection of the L0 archive, plus the
 * ranker that turns its candidates into a short, signal-first hit list.
 *
 *   archive       sources.sqlite — verbatim, complete, never consulted to rank
 *   source_turns  one row per original (legacy; wide rows, untouched by this module)
 *   recall_rows   one narrow row per original worth recalling: tier, tool, who,
 *                 when, and the capped text that represents it
 *     ├─ recall_talk  what people and Tina said             ← default search
 *     ├─ recall_work  tool calls / outputs / automation      ← default search, capped share
 *     └─ recall_bulk  imports, documents, handoff digests    ← on request only
 *   echo/void originals are archived but get no recall row.
 *
 * Lanes are contentless FTS5 tables keyed by `source_turns.rowid`. Ranking never
 * reads `source_turns.content` (rows there can be megabytes; SQLite walks the
 * whole overflow chain to reach any column stored after it). Existing indexes
 * are migrated online by `backfillRecall`; until it has caught up the ranker
 * reads the legacy `sources_fts` table and classifies rows at query time.
 */
import { TIER_PRIOR, classifySignal, parseStoredCall, signalLabel } from './signal.mjs';
import { kwicSnippet, queryTerms, queryTokenGroups, segmentForFtsIndex, termCoverage } from './text.mjs';
import { ensureRefEdgesSchema } from './ref-edges.mjs';

export const FTS_TOKENIZER_VERSION = '2';
export const RECALL_LANES = Object.freeze(['talk', 'work', 'bulk']);
const LANE_TABLE = Object.freeze({ talk: 'recall_talk', work: 'recall_work', bulk: 'recall_bulk' });
// `quota` caps a lane's share of the page while better lanes can still fill it; the cap is
// lifted when they cannot (so a "what did I run" query still gets a full page of tool rows).
const SCOPE_PLAN = Object.freeze({
  all: { notes: true, lanes: ['talk', 'work'], quota: { work: 1 / 3 } },
  notes: { notes: true, lanes: [] },
  talk: { notes: false, lanes: ['talk'] },
  work: { notes: false, lanes: ['work'] },
  raw: { notes: false, lanes: ['talk', 'work', 'bulk'], quota: { bulk: 1 / 4 } },
  archive: { notes: false, lanes: ['bulk'] },
});
export const SEARCH_SCOPES = Object.freeze(Object.keys(SCOPE_PLAN));
const TIER_TO_LANE = Object.freeze({ said: 'talk', sys: 'work', did: 'work', saw: 'work', bulk: 'bulk' });
const LANE_TIERS = Object.freeze({ talk: ['said'], work: ['did', 'saw', 'sys'], bulk: ['bulk'] });
const SCORE_TEXT_WINDOW = 30000;
// Curated notes win ties against raw speech even at its freshest (max recency boost is 1.10):
// per unit of exposure they were opened about 3.5x as often in the production click data.
const NOTE_PRIOR = 1.12;
const DAY_MS = 86400000;

function ensureColumn(db, table, column, def) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`);
  }
}

export function ensureRecallSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS seen_sources (sourceId TEXT PRIMARY KEY) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS recall_rows (
      rowid INTEGER PRIMARY KEY,
      sourceId TEXT NOT NULL,
      agentId TEXT NOT NULL,
      channel TEXT NOT NULL,
      sessionId TEXT NOT NULL,
      role TEXT,
      tier TEXT NOT NULL,
      tool TEXT,
      label TEXT NOT NULL,
      legacyScope TEXT,
      createdAt TEXT NOT NULL,
      createdAtMs INTEGER NOT NULL DEFAULT 0,
      text TEXT NOT NULL,
      replyConfirmed INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_recall_rows_sourceId ON recall_rows (sourceId);
    CREATE INDEX IF NOT EXISTS idx_recall_rows_conv ON recall_rows (agentId, channel, sessionId, rowid);
    CREATE INDEX IF NOT EXISTS idx_recall_rows_time ON recall_rows (createdAtMs);
    CREATE INDEX IF NOT EXISTS idx_recall_rows_channel_time ON recall_rows (channel, createdAtMs);
    CREATE INDEX IF NOT EXISTS idx_recall_rows_time_rowid ON recall_rows (createdAtMs DESC, rowid DESC);
    CREATE INDEX IF NOT EXISTS idx_recall_rows_tier_time_rowid ON recall_rows (tier, createdAtMs DESC, rowid DESC);
    CREATE INDEX IF NOT EXISTS idx_recall_rows_agent_session_time ON recall_rows (agentId, sessionId, createdAtMs DESC, rowid DESC);
    CREATE VIRTUAL TABLE IF NOT EXISTS recall_talk USING fts5(seg, content='');
    CREATE VIRTUAL TABLE IF NOT EXISTS recall_work USING fts5(seg, content='');
    CREATE VIRTUAL TABLE IF NOT EXISTS recall_bulk USING fts5(seg, content='');
    CREATE TABLE IF NOT EXISTS tool_calls (callId TEXT PRIMARY KEY, tool TEXT NOT NULL, callRowid INTEGER) WITHOUT ROWID;
  `);
  // Smooth online evolution for pre-P1-3 databases.
  ensureColumn(db, 'recall_rows', 'replyConfirmed', 'INTEGER');
  ensureColumn(db, 'tool_calls', 'callRowid', 'INTEGER');
  ensureRefEdgesSchema(db);
}

/** Drop every lane row and restart the backfill from the first stored turn (e.g. after a classifier change). */
export function resetRecall(db) {
  db.exec(`
    DROP TABLE IF EXISTS recall_talk; DROP TABLE IF EXISTS recall_work; DROP TABLE IF EXISTS recall_bulk;
    DROP TABLE IF EXISTS recall_rows;
    DELETE FROM index_meta WHERE key IN ('recall_cursor', 'recall_tiers', 'recall_seq');
  `);
  ensureRecallSchema(db);
}

export function prepareRecall(db) {
  const lane = (name) => db.prepare(`INSERT INTO ${LANE_TABLE[name]} (rowid, seg) VALUES (?, ?)`);
  return {
    getMeta: db.prepare('SELECT value FROM index_meta WHERE key = ?'),
    setMeta: db.prepare('INSERT OR REPLACE INTO index_meta (key, value) VALUES (?, ?)'),
    maxRowid: db.prepare('SELECT COALESCE(MAX(rowid), 0) AS m FROM source_turns'),
    maxRecallRowid: db.prepare('SELECT COALESCE(MAX(rowid), 0) AS m FROM recall_rows'),
    insertSeen: db.prepare('INSERT OR IGNORE INTO seen_sources (sourceId) VALUES (?)'),
    insertRow: db.prepare(`
      INSERT OR REPLACE INTO recall_rows
        (rowid, sourceId, agentId, channel, sessionId, role, tier, tool, label, legacyScope, createdAt, createdAtMs, text, replyConfirmed)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    insertLane: { talk: lane('talk'), work: lane('work'), bulk: lane('bulk') },
    putToolCall: db.prepare('INSERT OR REPLACE INTO tool_calls (callId, tool, callRowid) VALUES (?, ?, ?)'),
    getToolCall: db.prepare('SELECT tool, callRowid FROM tool_calls WHERE callId = ?'),
    markReplyConfirmed: db.prepare('UPDATE recall_rows SET replyConfirmed = 1 WHERE rowid = ? AND replyConfirmed IS NOT NULL'),
    backfillPage: db.prepare(`
      SELECT rowid, sourceId, agentId, channel, sessionId, kind, role, legacyScope, createdAt, createdAtMs,
        CASE WHEN kind IN ('legacy-foundation-record', 'document') THEN substr(content, 1, 4000) ELSE content END AS content
      FROM source_turns WHERE rowid > ? ORDER BY rowid ASC LIMIT ?
    `),
  };
}

export function getRecallSeq(r) {
  const seq = Number(r.getMeta.get('recall_seq')?.value || 0);
  const cursor = Number(r.getMeta.get('recall_cursor')?.value || 0);
  const turnMax = Number(r.maxRowid.get()?.m || 0);
  const recallMax = Number(r.maxRecallRowid.get()?.m || 0);
  return Math.max(seq, cursor, turnMax, recallMax);
}

export function recallState(r) {
  const cursor = Number(r.getMeta.get('recall_cursor')?.value || 0);
  const seq = Number(r.getMeta.get('recall_seq')?.value || 0);
  const turnMax = Number(r.maxRowid.get()?.m || 0);
  const recallMax = Number(r.maxRecallRowid.get()?.m || 0);
  const maxRowid = Math.max(turnMax, recallMax, seq);
  return { cursor, maxRowid, live: cursor >= maxRowid, pending: Math.max(0, maxRowid - cursor) };
}
/** Per-tier row counts seen by the indexer (echo/void included), for status and audits. */
export function recallTierCounts(r) {
  try { return JSON.parse(r.getMeta.get('recall_tiers')?.value || '{}'); } catch { return {}; }
}

function bumpTierCounts(r, delta) {
  const keys = Object.keys(delta);
  if (!keys.length) return;
  const counts = recallTierCounts(r);
  for (const k of keys) counts[k] = (counts[k] ?? 0) + delta[k];
  r.setMeta.run('recall_tiers', JSON.stringify(counts));
}

/**
 * Classify one stored turn; when it is worth recalling, write its narrow row and lane entry.
 * `row`: { sourceId, agentId, channel, sessionId, kind, role, content, legacyScope, createdAt, createdAtMs }.
 */
export function indexTurn(r, rowid, row, tool = null, tally = null, { replyConfirmed = null } = {}) {
  const sig = classifySignal(row, { tool });
  if (tally) tally[sig.tier] = (tally[sig.tier] ?? 0) + 1;
  if (!sig.lane || !sig.text.trim()) return sig;
  const label = signalLabel(row, sig);
  const isOutwardCall = row.kind === 'context' && row.role === 'function_call' && sig.tier === 'said' && sig.speaker === 'tina';
  const confirmedVal = replyConfirmed !== null ? (replyConfirmed ? 1 : 0) : (isOutwardCall ? 0 : null);
  r.insertRow.run(
    rowid, row.sourceId, row.agentId, row.channel, row.sessionId, row.role ?? null, sig.tier, sig.tool ?? tool ?? null, label,
    row.legacyScope ?? null, String(row.createdAt ?? ''), Number(row.createdAtMs) || 0, sig.text, confirmedVal,
  );
  const seg = segmentForFtsIndex(`${label} ${sig.text}`).join(' ');
  if (seg) r.insertLane[sig.lane].run(rowid, seg);
  return sig;
}

/**
 * Pre-segment a batch of `recall_rows` outside any SQLite write transaction so
 * the FTS5 tokenizer upgrade holds `BEGIN IMMEDIATE` only for fast index writes.
 */
export function segmentRecallRowsBatch(rows) {
  const out = [];
  for (const row of rows) {
    const lane = TIER_TO_LANE[row.tier];
    if (!lane) continue;
    const seg = segmentForFtsIndex(`${row.label} ${row.text}`).join(' ');
    if (seg) out.push({ rowid: row.rowid, lane, seg });
  }
  return out;
}

/**
 * Re-tokenize contentless recall_* FTS5 lanes directly from existing `recall_rows`
 * without altering rowids or needing `source_turns` (used on tokenizer schema upgrades).
 */
export function rebuildLaneFtsFromRecallRows(db) {
  db.exec(`
    INSERT INTO recall_talk (recall_talk) VALUES ('delete-all');
    INSERT INTO recall_work (recall_work) VALUES ('delete-all');
    INSERT INTO recall_bulk (recall_bulk) VALUES ('delete-all');
  `);
  const ins = {
    talk: db.prepare('INSERT INTO recall_talk (rowid, seg) VALUES (?, ?)'),
    work: db.prepare('INSERT INTO recall_work (rowid, seg) VALUES (?, ?)'),
    bulk: db.prepare('INSERT INTO recall_bulk (rowid, seg) VALUES (?, ?)'),
  };
  const rows = db.prepare('SELECT rowid, tier, label, text FROM recall_rows ORDER BY rowid ASC');
  let count = 0;
  for (const row of rows.iterate()) {
    const lane = TIER_TO_LANE[row.tier];
    if (!lane) continue;
    const seg = segmentForFtsIndex(`${row.label} ${row.text}`).join(' ');
    if (seg) {
      ins[lane].run(row.rowid, seg);
      count++;
    }
  }
  return count;
}

/**
 * Positional call→output pairing for rows indexed before `tool_calls` existed.
 * Within one session, a round is `call × k` followed by `output × k`.
 */
export function createPairTracker() {
  const sessions = new Map();
  return {
    pair(row) {
      if (row.kind !== 'context' || (row.role !== 'function_call' && row.role !== 'function_call_output')) return null;
      const key = `${row.agentId}\u0000${row.channel}\u0000${row.sessionId}`;
      let state = sessions.get(key);
      if (!state) {
        if (sessions.size > 512) sessions.delete(sessions.keys().next().value);
        state = { queue: [], draining: false };
        sessions.set(key, state);
      }
      if (row.role === 'function_call') {
        if (state.draining || state.queue.length > 32) { state.queue = []; state.draining = false; }
        state.queue.push(parseStoredCall(row.content)?.name ?? null);
        return null;
      }
      state.draining = true;
      return state.queue.shift() ?? null;
    },
  };
}

/**
 * Online migration: recall rows from `recall_cursor` forward, in short
 * transactions, until caught up or `budgetMs` is spent. Safe to interrupt.
 */
export async function backfillRecall(db, r, { budgetMs = 150, batchSize = 1000, begin, tracker } = {}) {
  const started = Date.now();
  let { cursor, maxRowid } = recallState(r);
  let processed = 0;
  while (cursor < maxRowid) {
    const rows = r.backfillPage.all(cursor, batchSize);
    if (!rows.length) {
      if (begin) await begin(); else db.exec('BEGIN IMMEDIATE');
      try {
        cursor = maxRowid;
        r.setMeta.run('recall_cursor', String(cursor));
        db.exec('COMMIT');
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch {}
        throw err;
      }
      break;
    }
    if (begin) await begin(); else db.exec('BEGIN IMMEDIATE');
    try {
      const tally = {};
      for (const row of rows) {
        r.insertSeen.run(row.sourceId);
        indexTurn(r, row.rowid, row, tracker ? tracker.pair(row) : null, tally);
        cursor = row.rowid;
      }
      bumpTierCounts(r, tally);
      const nextSeq = Math.max(getRecallSeq(r), cursor);
      r.setMeta.run('recall_seq', String(nextSeq));
      r.setMeta.run('recall_cursor', String(cursor));
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
    processed += rows.length;
    if (budgetMs !== Infinity && Date.now() - started >= budgetMs) break;
  }
  return { processed, cursor, maxRowid, done: cursor >= maxRowid, ms: Date.now() - started };
}

/** Record tier counts for rows indexed outside the backfill (the live ingest path). */
export function commitTierTally(r, tally) {
  bumpTierCounts(r, tally);
}

const ftsQuote = (t) => `"${t.replace(/"/g, '""')}"`;

function buildMatchExprs(query) {
  const groups = queryTokenGroups(query);
  const clauses = groups.map((g) => {
    if (g.subwords.length >= 2) {
      return `(${ftsQuote(g.term)} OR (${g.subwords.map(ftsQuote).join(' AND ')}))`;
    }
    if (g.subwords.length === 1) {
      return `(${ftsQuote(g.term)} OR ${ftsQuote(g.subwords[0])})`;
    }
    return ftsQuote(g.term);
  });
  return {
    tokens: groups.map((g) => g.term),
    orExpr: clauses.join(' OR '),
    andExpr: clauses.length >= 2 ? clauses.join(' AND ') : null,
  };
}

function prepareSearch(db, cache) {
  cache.rowById ??= db.prepare(`
    SELECT rowid AS turnRowid, sourceId, agentId, channel, sessionId, role, tier, tool, label, legacyScope, createdAt, createdAtMs, text
    FROM recall_rows WHERE rowid = ?
  `);
  cache.lane ??= Object.fromEntries(RECALL_LANES.map((name) => [name, db.prepare(`
    SELECT rowid AS rid, rank FROM ${LANE_TABLE[name]} WHERE ${LANE_TABLE[name]} MATCH ? ORDER BY rank LIMIT ?
  `)]));
  if (cache.legacy === undefined) {
    const hasLegacy = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sources_fts'").get());
    cache.legacy = hasLegacy
      ? db.prepare(`
        WITH fts_top AS MATERIALIZED (
          SELECT sourceId, rank FROM sources_fts
          WHERE sources_fts MATCH ? AND rank MATCH 'bm25(0.0, 2.0, 1.0)'
          ORDER BY rank ASC LIMIT ?
        )
        SELECT f.rank AS rank, s.rowid AS turnRowid, s.sourceId, s.agentId, s.channel, s.sessionId, s.kind, s.role,
               CASE WHEN s.kind IN ('legacy-foundation-record', 'document', 'handoff', 'checkpoint')
                    THEN substr(s.content, 1, 4000) ELSE substr(s.content, 1, 32768) END AS content,
               substr(s.reasoning, 1, 32768) AS reasoning,
               s.legacyScope, s.createdAt, s.createdAtMs
        FROM fts_top f JOIN source_turns s ON s.sourceId = f.sourceId
        ORDER BY f.rank ASC
      `)
      : null;
  }
  return cache;
}

/** Legacy rows are classified at query time into the shape a recall row has. */
function legacyAsRecallRow(row) {
  const sig = classifySignal(row);
  if (!sig.lane || !sig.text.trim()) return null;
  return { ...row, tier: sig.tier, tool: sig.tool ?? null, label: signalLabel(row, sig), text: sig.text };
}

/**
 * Candidate generation for L0. Returns `Map<lane, candidate[]>` where a candidate is
 * `{ row, bm25, and }` and `row` has the recall-row shape; echo/void never get this far.
 */
function sourceCandidates(cache, { exprs, lanes, lanesLive, legacyFts, includeReasoning, filters, target }) {
  const { agentId, channel, legacyScope, excludeAutomation } = filters;
  const filtered = Boolean(agentId || channel || legacyScope !== null || excludeAutomation);
  const out = new Map(lanes.map((lane) => [lane, []]));
  const seen = new Set();
  const wanted = new Set(lanes);

  const admit = (row, rank, isAnd) => {
    if (!row) return;
    if (agentId && row.agentId !== agentId) return;
    if (channel && row.channel !== channel) return;
    if (legacyScope !== null && row.legacyScope !== legacyScope) return;
    const lane = TIER_TO_LANE[row.tier];
    if (!lane || !wanted.has(lane)) return;
    if (excludeAutomation && row.tier === 'sys') return;
    out.get(lane).push({ row, bm25: -rank, and: isAnd });
  };

  if (lanesLive && (!includeReasoning || !legacyFts || !cache.legacy)) {
    const windows = filtered ? [Math.max(target * 6, 400), 2000] : [Math.max(target * 2, 60)];
    for (const lane of lanes) {
      const bucket = out.get(lane);
      for (const [expr, isAnd] of [[exprs.andExpr, true], [exprs.orExpr, false]]) {
        if (!expr || bucket.length >= target) continue;
        for (const limit of windows) {
          const rows = cache.lane[lane].all(expr, limit);
          for (const hit of rows) {
            if (seen.has(hit.rid)) continue;
            seen.add(hit.rid);
            admit(cache.rowById.get(hit.rid), hit.rank, isAnd);
          }
          if (rows.length < limit || bucket.length >= target) break;
        }
      }
    }
    return { byLane: out, path: 'lanes' };
  }

  if (!cache.legacy) return { byLane: out, path: 'legacy' };

  // Pre-backfill legacy path (P0-6 fallback): match baseline's FTS window size so wide-row reads never
  // regress tail latency while online backfill runs, and still strip echo/void rows via legacyAsRecallRow.
  const windows = filtered ? [Math.max(target * 4, 240), 1200] : [Math.max(Math.ceil((target * 4) / 3), 80)];
  const admitted = () => lanes.reduce((n, lane) => n + out.get(lane).length, 0);
  const enough = () => admitted() >= Math.max(Math.ceil((target * 2) / 3), 24);
  for (const [expr, isAnd] of [[exprs.andExpr, true], [exprs.orExpr, false]]) {
    if (!expr || enough()) continue;
    const colExpr = includeReasoning ? `(${expr})` : `segText : (${expr})`;
    for (const limit of windows) {
      const rows = cache.legacy.all(colExpr, limit);
      for (const row of rows) {
        if (seen.has(row.turnRowid)) continue;
        seen.add(row.turnRowid);
        admit(legacyAsRecallRow(row), row.rank, isAnd);
      }
      if (rows.length < limit || enough()) break;
    }
  }
  return { byLane: out, path: 'legacy' };
}

/** Mild preference for recent L0 rows; notes are exempt (curated knowledge does not decay). */
function recencyBoost(createdAtMs, nowMs) {
  if (!createdAtMs || createdAtMs <= 0) return 1;
  const ageDays = Math.max(0, (nowMs - createdAtMs) / DAY_MS);
  return 1 + 0.1 * 2 ** (-ageDays / 21);
}

/**
 * Match quality on one scale across lanes: exact phrase > all terms > some terms. Inside a
 * class the lane's own BM25 (normalised to its best candidate) orders the hits; for partial
 * matches BM25 leads and raw term coverage only nudges, because uniform coverage favours
 * long documents while BM25 already weighs rare terms and length.
 *   phrase   [1.00, 1.30]
 *   all      [0.70, 1.00]
 *   partial  (0.00, 0.65]
 */
function matchQuality({ coverage, norm, phrase }) {
  if (phrase) return 1 + 0.3 * norm;
  if (coverage >= 1) return 0.7 + 0.3 * norm;
  return 0.15 * coverage + 0.5 * norm;
}

function sourceHit(row, snippet) {
  return {
    type: 'source',
    ref: `src:${row.sourceId}`,
    citation: `[src:${row.sourceId}]`,
    channel: row.channel,
    role: row.role,
    tier: row.tier,
    label: row.label,
    ...(row.tool ? { tool: row.tool } : {}),
    snippet,
    agentId: row.agentId,
    sessionId: row.sessionId,
    createdAt: row.createdAt,
  };
}

/** BM25 relative to the lane's best candidate; 1 for everyone when the lane cannot tell them apart (tiny corpora). */
const normaliser = (values) => {
  const best = values.reduce((m, v) => Math.max(m, v), 0);
  return (v) => (best > 0 ? Math.max(0, v) / best : 1);
};

function scoreSources(candidates, { terms, termGroups, lowerQuery, snippetMax, includeReasoning, nowMs }) {
  const norm = normaliser(candidates.map((c) => c.bm25));
  const covTerms = termGroups?.length ? termGroups : terms;
  const hits = [];
  for (const { row, bm25 } of candidates) {
    const text = String(row.text ?? '');
    const lower = `${row.label} ${text.slice(0, SCORE_TEXT_WINDOW)}`.toLowerCase();
    let coverage = termCoverage(lower, covTerms);
    const reasoningHit = includeReasoning && row.reasoning && termCoverage(row.reasoning.slice(0, SCORE_TEXT_WINDOW).toLowerCase(), covTerms);
    if (reasoningHit) coverage = Math.max(coverage, reasoningHit);
    if (coverage === 0) continue; // matched only index-side metadata (agent/channel tokens of the legacy table)
    const quality = matchQuality({ coverage, norm: norm(bm25), phrase: lower.includes(lowerQuery) });
    hits.push({
      hit: {
        ...sourceHit(row, kwicSnippet(text, terms, snippetMax[row.tier] ?? snippetMax.default)),
        ...(includeReasoning && row.reasoning ? { reasoningSnippet: kwicSnippet(row.reasoning, terms, 260) } : {}),
      },
      score: (TIER_PRIOR[row.tier] ?? 0.4) * quality * recencyBoost(row.createdAtMs, nowMs),
      coverage,
      lane: TIER_TO_LANE[row.tier],
      sessionKey: `${row.agentId}\u0000${row.channel}\u0000${row.sessionId}`,
      dupKey: `${row.tier}\u0000${text.replace(/\s+/g, ' ').trim().slice(0, 160).toLowerCase()}`,
    });
  }
  return hits;
}

/** `notes` are note hits built by the core, each carrying `_bm25` (unrounded), `_body` (clean body) and `_extra`. */
function scoreNotes(notes, { terms, termGroups, lowerQuery }) {
  const norm = normaliser(notes.map((n) => n._bm25 ?? n.score ?? 0));
  const covTerms = termGroups?.length ? termGroups : terms;
  const out = [];
  for (const note of notes) {
    const { _body, _extra, _bm25, ...hit } = note;
    const body = String(_body ?? hit.snippet ?? '');
    // Title, body, and the indexed extras (superseded text, reason, cited refs): "which note cites this source" must still match.
    const lower = `${String(hit.title ?? '')} ${body.slice(0, SCORE_TEXT_WINDOW)} ${String(_extra ?? '').slice(0, 4000)}`.toLowerCase();
    const coverage = termCoverage(lower, covTerms);
    if (coverage === 0) continue;
    out.push({
      hit: { ...hit, snippet: kwicSnippet(body, terms, 300) },
      score: NOTE_PRIOR * matchQuality({ coverage, norm: norm(_bm25 ?? hit.score ?? 0), phrase: lower.includes(lowerQuery) }),
      coverage,
      lane: 'notes',
      sessionKey: null,
      dupKey: `note\u0000${hit.ref}`,
    });
  }
  return out;
}

/**
 * Page assembly over score-sorted items: drop repeats of the same utterance, stop one long
 * session from flooding the page, and hold quota'd lanes to their share. Items held back
 * return, best first, only if the page would otherwise be short.
 */
function diversify(scored, cap, quota = {}) {
  const perSession = Math.max(3, Math.ceil(cap / 3));
  const laneCap = Object.fromEntries(Object.entries(quota).map(([lane, share]) => [lane, Math.max(1, Math.ceil(cap * share))]));
  const seenDup = new Set();
  const sessionCount = new Map();
  const laneCount = new Map();
  const page = [];
  const held = [];
  for (const item of scored) {
    if (seenDup.has(item.dupKey)) continue;
    seenDup.add(item.dupKey);
    const sessionN = item.sessionKey ? (sessionCount.get(item.sessionKey) ?? 0) : 0;
    const laneN = laneCount.get(item.lane) ?? 0;
    if ((item.sessionKey && sessionN >= perSession) || (laneCap[item.lane] !== undefined && laneN >= laneCap[item.lane])) {
      held.push(item);
      continue;
    }
    if (item.sessionKey) sessionCount.set(item.sessionKey, sessionN + 1);
    laneCount.set(item.lane, laneN + 1);
    page.push(item);
    if (page.length >= cap) return page;
  }
  return [...page, ...held.slice(0, cap - page.length)].sort((a, b) => b.score - a.score);
}

/**
 * Ranked recall over notes and L0 lanes.
 * @param {object} env `{ db, cache, lanesLive, noteCandidates(matchArgs) }`
 */
export function recallSearch(env, {
  query, scope = 'all', cap = 12, includeReasoning = false, filters, nowMs = Date.now(),
}) {
  const plan = SCOPE_PLAN[scope] ?? SCOPE_PLAN.all;
  const exprs = buildMatchExprs(query);
  const terms = queryTerms(query);
  const termGroups = queryTokenGroups(query).filter((g) => g.term.replace(/[_.:/-]/g, '').length > 0);
  const lowerQuery = query.toLowerCase();
  const scoring = { terms, termGroups, lowerQuery, includeReasoning, nowMs, snippetMax: { said: 240, default: 180 } };
  const cache = prepareSearch(env.db, env.cache);
  const target = Math.max(cap * 3, 36);
  const diag = { path: null, lanes: [] };
  if (!exprs.orExpr) return { hits: [], diag };

  const scored = [];
  if (plan.notes && filters.legacyScope === null) {
    scored.push(...scoreNotes(env.noteCandidates({ ...exprs, target }), scoring));
    diag.lanes.push('notes');
  }
  const gather = (lanes) => {
    const { byLane, path } = sourceCandidates(cache, {
      exprs, lanes, lanesLive: env.lanesLive, legacyFts: env.legacyFts, includeReasoning, filters, target,
    });
    diag.path = path;
    for (const lane of lanes) {
      scored.push(...scoreSources(byLane.get(lane), scoring));
      diag.lanes.push(lane);
    }
  };
  if (plan.lanes.length) gather(plan.lanes);

  scored.sort((a, b) => b.score - a.score);
  const hits = diversify(scored, cap, plan.quota).map(({ hit, score }) => ({ ...hit, score: Number(score.toFixed(3)) }));
  return { hits, diag };
}

/** Time-ordered listing of recent L0 rows for the lanes a scope covers (empty-query browse). */
export function recallBrowse(env, { scope = 'all', cap = 12, filters }) {
  const plan = SCOPE_PLAN[scope] ?? SCOPE_PLAN.all;
  if (!plan.lanes.length) return [];
  const { agentId, channel, legacyScope, excludeAutomation } = filters;
  const tiers = plan.lanes.flatMap((lane) => LANE_TIERS[lane]).filter((tier) => !(excludeAutomation && tier === 'sys'));
  const flat = (text) => { const s = String(text ?? '').replace(/\s+/g, ' ').trim(); return s.length > 300 ? `${s.slice(0, 299)}…` : s; };

  if (env.lanesLive) {
    // Only bound filters appear in the SQL, so a channel filter can ride idx_recall_rows_channel_time.
    const conds = [`tier IN (${tiers.map((t) => `'${t}'`).join(', ')})`];
    const params = [];
    if (channel) { conds.push('channel = ?'); params.push(channel); }
    if (agentId) { conds.push('agentId = ?'); params.push(agentId); }
    if (legacyScope !== null) { conds.push('legacyScope = ?'); params.push(legacyScope); }
    return env.db.prepare(`
      SELECT sourceId, agentId, channel, sessionId, role, tier, tool, label, createdAt, substr(text, 1, 1200) AS text
      FROM recall_rows WHERE ${conds.join(' AND ')}
      ORDER BY createdAtMs DESC, rowid DESC LIMIT ?
    `).all(...params, cap).map((row) => sourceHit(row, flat(row.text)));
  }

  const wanted = new Set(tiers);
  const conds = ["content != ''"];
  const params = [];
  if (agentId) { conds.push('agentId = ?'); params.push(agentId); }
  if (channel) { conds.push('channel = ?'); params.push(channel); }
  if (legacyScope !== null) { conds.push('legacyScope = ?'); params.push(legacyScope); }
  const stmt = env.db.prepare(`
    SELECT rowid AS turnRowid, sourceId, agentId, channel, sessionId, kind, role,
           CASE WHEN kind IN ('handoff', 'checkpoint', 'legacy-foundation-record') OR role = 'trace'
                THEN '' ELSE substr(content, 1, 2048) END AS content,
           legacyScope, createdAt, createdAtMs
    FROM source_turns
    WHERE ${conds.join(' AND ')}
    ORDER BY createdAtMs DESC, rowid DESC
  `);
  const out = [];
  let examined = 0;
  for (const raw of stmt.iterate(...params)) {
    if (++examined > 20000) break;
    const row = legacyAsRecallRow(raw);
    if (!row || !wanted.has(row.tier)) continue;
    out.push(sourceHit(row, flat(row.text)));
    if (out.length >= cap) break;
  }
  return out;
}
