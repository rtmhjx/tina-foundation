import { createHash } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  charCount,
  computeRevision,
  fail,
  setMarkdownSection,
} from './core-helpers.mjs';

const PREAMBLE_KEY = '__preamble__';
const sha16 = (v) => createHash('sha256').update(String(v ?? '')).digest('hex').slice(0, 16);

export function normalizeSectionKey(heading) {
  return String(heading || '')
    .trim()
    .replace(/^#+\s*/, '')
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function makeErr(code, message, extra = {}) {
  return Object.assign(fail(code, message), extra);
}

/**
 * Losslessly decomposes ledger Markdown into an optional preamble (`__preamble__`,
 * text before the first `## ` heading) and ordered level-2 (`## `) sections.
 * Preserves duplicate headings (suffixed `#2`, `#3`, ...) so `AMBIGUOUS_MATCH`
 * behavior stays identical to `setMarkdownSection`.
 */
export function parseLedgerSections(markdown) {
  const norm = String(markdown ?? '').replace(/\r\n/g, '\n');
  if (!norm.trim()) return [];
  const lines = norm.replace(/\n+$/, '').split('\n');
  const preambleLines = [];
  const sections = [];
  let current = null;
  const seenKeys = new Map();

  for (const line of lines) {
    const m = /^##\s+(.+?)\s*$/.exec(line);
    if (m) {
      if (current) sections.push(current);
      const heading = m[1].trim();
      const baseKey = normalizeSectionKey(heading) || 'section';
      const n = (seenKeys.get(baseKey) ?? 0) + 1;
      seenKeys.set(baseKey, n);
      const sectionKey = n === 1 ? baseKey : `${baseKey}#${n}`;
      current = { sectionKey, heading, level: 2, lines: [], isPreamble: false };
    } else if (current) {
      current.lines.push(line);
    } else {
      preambleLines.push(line);
    }
  }
  if (current) sections.push(current);

  const out = [];
  const preambleBody = preambleLines.join('\n').replace(/^\n+|\s+$/g, '');
  if (preambleBody) {
    out.push({ sectionKey: PREAMBLE_KEY, heading: '', level: 0, body: preambleBody, isPreamble: true });
  }
  for (const sec of sections) {
    out.push({
      sectionKey: sec.sectionKey,
      heading: sec.heading,
      level: sec.level,
      body: sec.lines.join('\n').replace(/^\n+|\s+$/g, ''),
      isPreamble: false,
    });
  }
  return out;
}

/** Renders ordered section rows back to canonical Markdown matching `ledger.mjs`. */
export function renderLedgerSections(rows) {
  const parts = [];
  for (const r of rows || []) {
    if (r.section_key === PREAMBLE_KEY || r.isPreamble || r.level === 0) {
      const b = String(r.body ?? '').trimEnd();
      if (b) parts.push(b);
      continue;
    }
    const level = Number(r.level) > 0 ? Number(r.level) : 2;
    const prefix = `${'#'.repeat(level)} ${r.heading}`;
    const b = String(r.body ?? '').replace(/^\n+|\s+$/g, '');
    parts.push(b ? `${prefix}\n${b}` : prefix);
  }
  if (!parts.length) return '';
  return `${parts.join('\n\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
}

export function findClosestLedgerSnippet(body, needle) {
  const lines = body === '' ? [] : (body.endsWith('\n') ? body.slice(0, -1).split('\n') : body.split('\n'));
  if (!lines.length) return '';
  const bigramsOf = (str) => {
    const s = String(str ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
    const set = new Set();
    if (s.length < 2) { if (s) set.add(s); return set; }
    for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
    return set;
  };
  const qGrams = bigramsOf(needle);
  let bestIdx = 0;
  let bestScore = -1;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    const lGrams = bigramsOf(trimmed);
    let hit = 0;
    for (const g of lGrams) if (qGrams.has(g)) hit++;
    const score = (qGrams.size + lGrams.size) > 0 ? (2 * hit) / (qGrams.size + lGrams.size) : 0;
    if (score > bestScore) { bestScore = score; bestIdx = i; }
  }
  const start = Math.max(0, bestIdx - 1);
  const end = Math.min(lines.length - 1, start + 2);
  const adjStart = Math.max(0, end - 2);
  return lines.slice(adjStart, end + 1).map((l, idx) => `${adjStart + idx + 1}| ${l}`).join('\n');
}

export function replaceLedgerSnippet(base, oldText, newText, currentRevision = '') {
  const body = String(base ?? '').replace(/\r\n/g, '\n');
  const needle = String(oldText ?? '').replace(/\r\n/g, '\n');
  const replacement = String(newText ?? '').replace(/\r\n/g, '\n');
  for (const candidate of [needle, needle.trim()].filter((c, i, all) => c && all.indexOf(c) === i)) {
    let count = 0;
    let first = -1;
    for (let at = body.indexOf(candidate); at >= 0; at = body.indexOf(candidate, at + candidate.length)) {
      count++;
      if (first < 0) first = at;
    }
    if (count === 1) return body.slice(0, first) + replacement + body.slice(first + candidate.length);
    if (count > 1) throw fail('AMBIGUOUS_MATCH', 'oldText 在记忆库中命中多处；请带上更多上下文后再替换。');
  }
  const stripTrail = (s) => s.replace(/[ \t]+$/g, '');
  const bodyLines = body.split('\n');
  const rawNeedleLines = needle.replace(/^\n+|\n+$/g, '').split('\n').map(stripTrail);
  if (rawNeedleLines.some(Boolean) && bodyLines.length >= rawNeedleLines.length) {
    const win = rawNeedleLines.length;
    const matches = [];
    for (let i = 0; i <= bodyLines.length - win; i++) {
      let ok = true;
      for (let j = 0; j < win; j++) {
        if (stripTrail(bodyLines[i + j]) !== rawNeedleLines[j]) { ok = false; break; }
      }
      if (ok) matches.push(i);
    }
    if (matches.length === 1) {
      const at = matches[0];
      const repClean = replacement.replace(/\n$/, '');
      return [...bodyLines.slice(0, at), repClean, ...bodyLines.slice(at + win)].join('\n');
    }
    if (matches.length > 1) throw fail('AMBIGUOUS_MATCH', 'oldText（忽略行尾空白后）在记忆库中命中多处；请带上更多上下文后再替换。');
  }
  const closestSnippet = findClosestLedgerSnippet(body, needle);
  const revNote = currentRevision ? `（当前 revision=${currentRevision}）` : '';
  const snippetNote = closestSnippet ? `\n最近似 3 行片段：\n${closestSnippet}` : '';
  throw Object.assign(
    fail('NOT_FOUND', `oldText 未在记忆库中命中${revNote}。${snippetNote}`),
    { ...(currentRevision ? { currentRevision } : {}), ...(closestSnippet ? { closestSnippet } : {}) },
  );
}

export function appendLedgerText(base, text) {
  const body = String(base ?? '').replace(/\r\n/g, '\n');
  const add = String(text ?? '').replace(/\r\n/g, '\n').replace(/^\n+/, '');
  if (!add.trim()) return body;
  const normalizedAdd = add.endsWith('\n') ? add : `${add}\n`;
  if (!body.trim()) return normalizedAdd;
  const separator = body.endsWith('\n\n') ? '' : body.endsWith('\n') ? '\n' : '\n\n';
  return `${body}${separator}${normalizedAdd}`;
}

export class WindowLedgerStore {
  /**
   * @param {string} dbPath - File path for SQLite WAL (or ':memory:')
   * @param {{ maxChars?: number }} [opts]
   */
  constructor(dbPath, { maxChars = 8000 } = {}) {
    this.dbPath = dbPath;
    this.maxChars = maxChars;
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS window_ledgers (
        agent_id TEXT NOT NULL,
        section_key TEXT NOT NULL,
        heading TEXT NOT NULL,
        level INTEGER NOT NULL DEFAULT 2,
        body TEXT NOT NULL,
        seq INTEGER NOT NULL DEFAULT 0,
        version INTEGER NOT NULL DEFAULT 1,
        rev_hash TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (agent_id, section_key)
      );
      CREATE INDEX IF NOT EXISTS idx_window_ledgers_order
        ON window_ledgers(agent_id, seq ASC);

      CREATE TABLE IF NOT EXISTS window_ledger_meta (
        agent_id TEXT PRIMARY KEY,
        initialized INTEGER NOT NULL DEFAULT 1,
        doc_exists INTEGER NOT NULL DEFAULT 1,
        dirty INTEGER NOT NULL DEFAULT 0,
        revision TEXT NOT NULL,
        last_git_rev TEXT,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS window_ledger_ops (
        agent_id TEXT NOT NULL,
        command_id TEXT NOT NULL,
        payload_digest TEXT NOT NULL,
        receipt_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        PRIMARY KEY (agent_id, command_id)
      );
    `);

    this._getMeta = this.db.prepare('SELECT initialized, doc_exists, dirty, revision, last_git_rev, updated_at_ms FROM window_ledger_meta WHERE agent_id = ?');
    this._upsertMeta = this.db.prepare(`
      INSERT INTO window_ledger_meta (agent_id, initialized, doc_exists, dirty, revision, last_git_rev, updated_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(agent_id) DO UPDATE SET
        initialized = excluded.initialized,
        doc_exists = excluded.doc_exists,
        dirty = excluded.dirty,
        revision = excluded.revision,
        last_git_rev = COALESCE(excluded.last_git_rev, window_ledger_meta.last_git_rev),
        updated_at_ms = excluded.updated_at_ms
    `);
    this._markClean = this.db.prepare(`
      UPDATE window_ledger_meta
      SET dirty = 0, doc_exists = 1, last_git_rev = ?, updated_at_ms = ?
      WHERE agent_id = ? AND revision = ?
    `);
    this._listDirty = this.db.prepare('SELECT agent_id AS agentId, revision, last_git_rev AS lastGitRev FROM window_ledger_meta WHERE dirty = 1');

    this._getOp = this.db.prepare('SELECT payload_digest, receipt_json FROM window_ledger_ops WHERE agent_id = ? AND command_id = ?');
    this._putOp = this.db.prepare('INSERT INTO window_ledger_ops (agent_id, command_id, payload_digest, receipt_json, created_at_ms) VALUES (?, ?, ?, ?, ?)');

    this._getSec = this.db.prepare('SELECT section_key, heading, level, body, seq, version, rev_hash, updated_at_ms FROM window_ledgers WHERE agent_id = ? AND section_key = ?');
    this._listSec = this.db.prepare('SELECT section_key, heading, level, body, seq, version, rev_hash, updated_at_ms FROM window_ledgers WHERE agent_id = ? ORDER BY seq ASC, rowid ASC');
    this._maxSeq = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM window_ledgers WHERE agent_id = ?');
    this._upsertSec = this.db.prepare(`
      INSERT INTO window_ledgers (agent_id, section_key, heading, level, body, seq, version, rev_hash, updated_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(agent_id, section_key) DO UPDATE SET
        heading = excluded.heading,
        level = excluded.level,
        body = excluded.body,
        seq = excluded.seq,
        version = excluded.version,
        rev_hash = excluded.rev_hash,
        updated_at_ms = excluded.updated_at_ms
    `);
    this._delSec = this.db.prepare('DELETE FROM window_ledgers WHERE agent_id = ? AND section_key = ?');
    this._delAllSec = this.db.prepare('DELETE FROM window_ledgers WHERE agent_id = ?');
  }

  isInitialized(agentId) {
    return Boolean(this._getMeta.get(agentId)?.initialized);
  }

  initFromGit(agentId, { exists = false, content = '', gitRev = null, nowMs = Date.now() } = {}) {
    const cleanContent = String(content ?? '').replace(/\r\n/g, '\n');
    const ts = Number(nowMs) || Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this._getMeta.get(agentId);
      if (existing?.initialized) {
        this.db.exec('COMMIT');
        return false;
      }
      this._delAllSec.run(agentId);
      const parsed = parseLedgerSections(cleanContent);
      let seq = 1;
      for (const sec of parsed) {
        const s = sec.isPreamble ? 0 : seq++;
        this._upsertSec.run(
          agentId,
          sec.sectionKey,
          sec.heading,
          sec.level,
          sec.body,
          s,
          1,
          sha16(`${sec.heading}\n${sec.body}`),
          ts,
        );
      }
      this._upsertMeta.run(agentId, 1, exists ? 1 : 0, 0, computeRevision(cleanContent), gitRev ?? null, ts);
      this.db.exec('COMMIT');
      return true;
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  getSection(agentId, heading) {
    const key = normalizeSectionKey(heading);
    if (!key) throw makeErr('INVALID_SECTION', 'section heading must be non-empty');
    const row = this._getSec.get(agentId, key);
    if (!row) {
      return {
        exists: false,
        agentId,
        sectionKey: key,
        heading: String(heading).trim().replace(/^#+\s*/, ''),
        body: '',
        version: 0,
        revHash: sha16(''),
        updatedAtMs: null,
      };
    }
    return {
      exists: true,
      agentId,
      sectionKey: row.section_key,
      heading: row.heading,
      body: row.body,
      version: row.version,
      revHash: row.rev_hash,
      updatedAtMs: row.updated_at_ms,
    };
  }

  readLedger(agentId, { maxChars = this.maxChars } = {}) {
    const meta = this._getMeta.get(agentId);
    const rows = this._listSec.all(agentId);
    const content = renderLedgerSections(rows);
    const usedChars = charCount(content);
    const sections = rows.map((r) => ({
      sectionKey: r.section_key,
      heading: r.heading,
      level: r.level,
      body: r.body,
      version: r.version,
      revHash: r.rev_hash,
      updatedAtMs: r.updated_at_ms,
      isPreamble: r.section_key === PREAMBLE_KEY,
    }));
    const limit = maxChars || this.maxChars;
    return {
      ok: true,
      agentId,
      exists: Boolean(meta?.doc_exists || rows.length > 0),
      dirty: Boolean(meta?.dirty),
      content,
      sections,
      sectionCount: sections.filter((s) => !s.isPreamble).length,
      usedChars,
      maxChars: limit,
      remainingChars: Math.max(0, limit - usedChars),
      usagePct: limit > 0 ? Number(((usedChars / limit) * 100).toFixed(1)) : 0,
      revision: computeRevision(content),
      ledgerRevision: sha16(sections.map((r) => `${r.sectionKey}:${r.version}:${r.revHash}`).join('|')),
      lastGitRev: meta?.last_git_rev ?? null,
    };
  }

  _replaceDocumentSections(agentId, nextContent, existingRows, ts) {
    const prevByKey = new Map(existingRows.map((r) => [r.section_key, r]));
    const parsed = parseLedgerSections(nextContent);
    this._delAllSec.run(agentId);
    let seq = 1;
    for (const sec of parsed) {
      const s = sec.isPreamble ? 0 : seq++;
      const prev = prevByKey.get(sec.sectionKey);
      const revHash = sha16(`${sec.heading}\n${sec.body}`);
      const nextVersion = prev ? (prev.rev_hash === revHash ? prev.version : prev.version + 1) : 1;
      this._upsertSec.run(agentId, sec.sectionKey, sec.heading, sec.level, sec.body, s, nextVersion, revHash, ts);
    }
  }

  /**
   * Section-level atomic CAS write with idempotent commandId handling.
   */
  setSection({
    agentId,
    heading,
    body,
    expectedVersion = null,
    expectedRevHash = null,
    expectedRevision = null,
    commandId = null,
    deleteIfEmpty = false,
    maxChars = this.maxChars,
    nowMs = Date.now(),
  }) {
    const cleanHeading = String(heading || '').trim().replace(/^#+\s*/, '');
    const key = normalizeSectionKey(cleanHeading);
    if (!key) throw makeErr('SECTION_REQUIRED', 'set 需要 section（标题文字）');
    const cleanBody = String(body ?? '').replace(/\r\n/g, '\n').replace(/^\n+|\s+$/g, '');
    const payloadDigest = sha16(JSON.stringify({
      op: 'set', key, cleanHeading, cleanBody, expectedVersion, expectedRevHash, expectedRevision, deleteIfEmpty,
    }));
    const limit = maxChars || this.maxChars;
    const ts = Number(nowMs) || Date.now();

    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (commandId) {
        const existingOp = this._getOp.get(agentId, commandId);
        if (existingOp) {
          if (existingOp.payload_digest !== payloadDigest) {
            throw makeErr('ID_PAYLOAD_CONFLICT', `commandId ${commandId} reused with different payload`);
          }
          this.db.exec('COMMIT');
          return { ...JSON.parse(existingOp.receipt_json), replayed: true };
        }
      }

      const meta = this._getMeta.get(agentId);
      const allRows = this._listSec.all(agentId);
      const curContent = renderLedgerSections(allRows);
      const curRevision = meta?.revision ?? computeRevision(curContent);
      if (expectedRevision && String(expectedRevision).trim() !== curRevision) {
        throw makeErr('LEDGER_REVISION_CONFLICT', `记忆库 revision 已变化（当前 ${curRevision}）；请先 mem_ledger 读取最新内容后再修订。`, {
          currentRevision: curRevision,
        });
      }

      const matches = allRows.filter((r) => r.section_key !== PREAMBLE_KEY && normalizeSectionKey(r.heading) === key);
      if (matches.length > 1) {
        throw makeErr('AMBIGUOUS_MATCH', `小账本里有多个同名标题「${cleanHeading}」；请先改名或整篇替换。`);
      }

      const cur = matches[0] ?? null;
      const curVersion = cur ? cur.version : 0;
      const curRevHash = cur ? cur.rev_hash : sha16('');
      if (expectedVersion !== null && expectedVersion !== undefined && Number(expectedVersion) !== curVersion) {
        throw makeErr('LEDGER_SECTION_CONFLICT', `section "${cleanHeading}" version conflict (expected=${expectedVersion}, actual=${curVersion})`, {
          currentVersion: curVersion,
          currentRevHash: curRevHash,
          currentBody: cur?.body ?? '',
        });
      }
      if (expectedRevHash && expectedRevHash !== curRevHash) {
        throw makeErr('LEDGER_SECTION_CONFLICT', `section "${cleanHeading}" revHash conflict (expected=${expectedRevHash}, actual=${curRevHash})`, {
          currentVersion: curVersion,
          currentRevHash: curRevHash,
          currentBody: cur?.body ?? '',
        });
      }

      // Check if heading lives in preamble or nested ### subheadings inside a section body
      if (!cur && curContent) {
        const hasNestedHeading = allRows.some((r) =>
          (r.section_key === PREAMBLE_KEY || /^#{1,6}\s+/m.test(r.body))
          && new RegExp(`^#{1,6}\\s+${cleanHeading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'im').test(
            r.section_key === PREAMBLE_KEY ? r.body : `## ${r.heading}\n${r.body}`,
          ),
        );
        if (hasNestedHeading) {
          const updated = setMarkdownSection(curContent, cleanHeading, cleanBody, '小账本');
          const usedChars = charCount(updated);
          if (usedChars > limit) {
            throw makeErr('LEDGER_FULL', `记忆库将达到 ${usedChars} 字（上限 ${limit} 字）；请精简，或把细节收进 mem_note。`, {
              usedChars, maxChars: limit,
            });
          }
          const changed = updated !== curContent;
          const nextRevision = computeRevision(updated);
          if (changed) {
            this._replaceDocumentSections(agentId, updated, allRows, ts);
            this._upsertMeta.run(agentId, 1, 1, 1, nextRevision, meta?.last_git_rev ?? null, ts);
          }
          const receipt = {
            ok: true,
            agentId,
            sectionKey: key,
            heading: cleanHeading,
            version: curVersion + (changed ? 1 : 0),
            previousVersion: curVersion,
            revHash: sha16(`${cleanHeading}\n${cleanBody}`),
            content: updated,
            previousRevision: curRevision,
            revision: nextRevision,
            usedChars,
            maxChars: limit,
            remainingChars: Math.max(0, limit - usedChars),
            usagePct: limit > 0 ? Number(((usedChars / limit) * 100).toFixed(1)) : 0,
            changed,
            dirty: changed || Boolean(meta?.dirty),
            replayed: false,
          };
          if (commandId) this._putOp.run(agentId, commandId, payloadDigest, JSON.stringify(receipt), ts);
          this.db.exec('COMMIT');
          return receipt;
        }
      }

      let nextRows;
      let nextVersion = curVersion;
      let nextRevHash = curRevHash;
      let opKind = 'upsert';
      if (deleteIfEmpty && !cleanBody) {
        if (!cur) {
          nextRows = allRows;
          opKind = 'noop';
        } else {
          nextRows = allRows.filter((r) => r.section_key !== cur.section_key);
          opKind = 'delete';
          nextVersion = 0;
          nextRevHash = sha16('');
        }
      } else {
        const nextHash = sha16(`${cleanHeading}\n${cleanBody}`);
        if (cur && cur.body === cleanBody && cur.heading === cleanHeading) {
          nextRows = allRows;
          opKind = 'noop';
        } else {
          const seq = cur ? cur.seq : Number(this._maxSeq.get(agentId)?.m || 0) + 1;
          const level = cur ? cur.level : 2;
          nextVersion = curVersion + 1;
          nextRevHash = nextHash;
          const rowObj = {
            section_key: cur ? cur.section_key : key,
            heading: cleanHeading,
            level,
            body: cleanBody,
            seq,
            version: nextVersion,
            rev_hash: nextRevHash,
          };
          nextRows = cur
            ? allRows.map((r) => (r.section_key === cur.section_key ? rowObj : r))
            : [...allRows, rowObj];
        }
      }

      const nextContent = opKind === 'noop' ? curContent : renderLedgerSections(nextRows);
      const usedChars = charCount(nextContent);
      if (usedChars > limit) {
        throw makeErr('LEDGER_FULL', `记忆库将达到 ${usedChars} 字（上限 ${limit} 字）；请精简，或把细节收进 mem_note。`, {
          usedChars, maxChars: limit,
        });
      }

      const changed = opKind !== 'noop' && nextContent !== curContent;
      const nextRevision = computeRevision(nextContent);
      if (opKind === 'delete') {
        this._delSec.run(agentId, cur.section_key);
      } else if (opKind === 'upsert') {
        const seq = cur ? cur.seq : Number(this._maxSeq.get(agentId)?.m || 0) + 1;
        this._upsertSec.run(agentId, cur ? cur.section_key : key, cleanHeading, cur ? cur.level : 2, cleanBody, seq, nextVersion, nextRevHash, ts);
      }
      if (changed) {
        this._upsertMeta.run(agentId, 1, 1, 1, nextRevision, meta?.last_git_rev ?? null, ts);
      }

      const receipt = {
        ok: true,
        agentId,
        sectionKey: cur ? cur.section_key : key,
        heading: cleanHeading,
        version: nextVersion,
        previousVersion: curVersion,
        revHash: nextRevHash,
        content: nextContent,
        previousRevision: curRevision,
        revision: nextRevision,
        usedChars,
        maxChars: limit,
        remainingChars: Math.max(0, limit - usedChars),
        usagePct: limit > 0 ? Number(((usedChars / limit) * 100).toFixed(1)) : 0,
        changed,
        dirty: changed || Boolean(meta?.dirty),
        replayed: false,
      };
      if (commandId) {
        this._putOp.run(agentId, commandId, payloadDigest, JSON.stringify(receipt), ts);
      }
      this.db.exec('COMMIT');
      return receipt;
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  deleteSection({ agentId, heading, expectedVersion = null, nowMs = Date.now() }) {
    const key = normalizeSectionKey(heading);
    if (!key) throw makeErr('INVALID_SECTION', 'section heading must be non-empty');
    const ts = Number(nowMs) || Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const cur = this._getSec.get(agentId, key);
      if (!cur) {
        this.db.exec('COMMIT');
        return { deleted: false, sectionKey: key };
      }
      if (expectedVersion !== null && expectedVersion !== undefined && Number(expectedVersion) !== cur.version) {
        throw makeErr('LEDGER_SECTION_CONFLICT', `delete version conflict (expected=${expectedVersion}, actual=${cur.version})`, {
          currentVersion: cur.version,
          currentRevHash: cur.rev_hash,
        });
      }
      this._delSec.run(agentId, key);
      const nextRows = this._listSec.all(agentId);
      const nextContent = renderLedgerSections(nextRows);
      const meta = this._getMeta.get(agentId);
      this._upsertMeta.run(agentId, 1, 1, 1, computeRevision(nextContent), meta?.last_git_rev ?? null, ts);
      this.db.exec('COMMIT');
      return { deleted: true, sectionKey: key, previousVersion: cur.version, revision: computeRevision(nextContent) };
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  /**
   * Unified document patch supporting `set` (delegating to O(1) section CAS),
   * `append`, and `replace` inside a single atomic SQLite WAL transaction.
   */
  patchDocument({
    agentId,
    mode = 'replace',
    section = '',
    oldText = '',
    newText = '',
    expectedRevision = '',
    expectedVersion = null,
    expectedRevHash = null,
    commandId = null,
    maxChars = this.maxChars,
    nowMs = Date.now(),
  }) {
    const action = String(mode || 'replace').trim().toLowerCase();
    if (!['replace', 'append', 'set'].includes(action)) {
      throw fail('INVALID_MODE', 'mode must be "replace", "append", or "set"');
    }
    if (action === 'set') {
      const res = this.setSection({
        agentId,
        heading: section,
        body: newText,
        expectedVersion,
        expectedRevHash,
        expectedRevision: expectedRevision || null,
        commandId,
        deleteIfEmpty: true,
        maxChars,
        nowMs,
      });
      return { ...res, mode: 'set' };
    }

    const replacement = String(newText ?? '');
    if (action === 'append' && !replacement.trim()) {
      throw fail('EMPTY_NEW_TEXT', 'append 需要非空 newText');
    }
    const payloadDigest = sha16(JSON.stringify({
      op: action, oldText: String(oldText ?? ''), newText: replacement, expectedRevision: String(expectedRevision || ''),
    }));
    const limit = maxChars || this.maxChars;
    const ts = Number(nowMs) || Date.now();

    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (commandId) {
        const existingOp = this._getOp.get(agentId, commandId);
        if (existingOp) {
          if (existingOp.payload_digest !== payloadDigest) {
            throw makeErr('ID_PAYLOAD_CONFLICT', `commandId ${commandId} reused with different payload`);
          }
          this.db.exec('COMMIT');
          return { ...JSON.parse(existingOp.receipt_json), replayed: true };
        }
      }

      const meta = this._getMeta.get(agentId);
      const rows = this._listSec.all(agentId);
      const base = renderLedgerSections(rows);
      const curRevision = meta?.revision ?? computeRevision(base);
      if (expectedRevision && String(expectedRevision).trim() !== curRevision) {
        throw makeErr('LEDGER_REVISION_CONFLICT', `记忆库 revision 已变化（当前 ${curRevision}）；请先 mem_ledger 读取最新内容后再修订。`, {
          currentRevision: curRevision,
        });
      }

      let updated;
      if (action === 'append') {
        updated = appendLedgerText(base, replacement);
      } else if (!String(oldText ?? '').trim() || String(oldText).trim() === '*') {
        updated = replacement.replace(/\r\n/g, '\n');
      } else {
        updated = replaceLedgerSnippet(base, oldText, replacement, curRevision);
      }

      const rawChars = charCount(updated);
      if (rawChars > limit) {
        throw makeErr('LEDGER_FULL', `记忆库将达到 ${rawChars} 字（上限 ${limit} 字）；请精简，或把细节收进 mem_note。`, {
          usedChars: rawChars, maxChars: limit,
        });
      }

      const parsedNext = parseLedgerSections(updated);
      const canonicalContent = renderLedgerSections(parsedNext);
      const usedChars = charCount(canonicalContent);
      if (usedChars > limit) {
        throw makeErr('LEDGER_FULL', `记忆库将达到 ${usedChars} 字（上限 ${limit} 字）；请精简，或把细节收进 mem_note。`, {
          usedChars, maxChars: limit,
        });
      }

      const finalChanged = canonicalContent !== base;
      const nextRevision = finalChanged ? computeRevision(canonicalContent) : curRevision;
      if (finalChanged) {
        this._replaceDocumentSections(agentId, canonicalContent, rows, ts);
        this._upsertMeta.run(agentId, 1, 1, 1, nextRevision, meta?.last_git_rev ?? null, ts);
      }
      const receipt = {
        ok: true,
        agentId,
        mode: action,
        exists: Boolean(meta?.doc_exists || finalChanged),
        content: canonicalContent,
        previousRevision: curRevision,
        revision: nextRevision,
        maxChars: limit,
        usedChars,
        remainingChars: Math.max(0, limit - usedChars),
        usagePct: limit > 0 ? Number(((usedChars / limit) * 100).toFixed(1)) : 0,
        changed: finalChanged,
        dirty: finalChanged || Boolean(meta?.dirty),
        replayed: false,
      };
      if (commandId) {
        this._putOp.run(agentId, commandId, payloadDigest, JSON.stringify(receipt), ts);
      }
      this.db.exec('COMMIT');
      return receipt;
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  dirtyAgents() {
    return this._listDirty.all();
  }

  markFlushed(agentId, { revision, gitRev = null, nowMs = Date.now() } = {}) {
    const res = this._markClean.run(gitRev ?? null, Number(nowMs) || Date.now(), agentId, revision);
    return res.changes > 0;
  }

  exportMarkdownSnapshot(agentId, { targetPath = null, includeHeader = true, nowIso = new Date().toISOString() } = {}) {
    const view = this.readLedger(agentId);
    let markdown;
    if (!includeHeader) {
      markdown = view.content;
    } else {
      const header = [
        `# 窗口任务小账本 · ${agentId}`,
        `<!-- ledger_snapshot: revision=${view.ledgerRevision} sections=${view.sectionCount} chars=${view.usedChars}/${view.maxChars} exportedAt=${nowIso} -->`,
      ].join('\n');
      const body = view.content.trim();
      markdown = body ? `${header}\n\n${body}\n` : `${header}\n\n（空）\n`;
    }
    if (targetPath) {
      mkdirSync(dirname(targetPath), { recursive: true });
      const tmp = join(dirname(targetPath), `.ledger-snap-${process.pid}-${Date.now()}.tmp`);
      writeFileSync(tmp, markdown, 'utf8');
      renameSync(tmp, targetPath);
    }
    return {
      ...view,
      markdown,
      targetPath,
      snapshotDigest: sha16(markdown),
    };
  }

  close() {
    this.db.close();
  }
}
