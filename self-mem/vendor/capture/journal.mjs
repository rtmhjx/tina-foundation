import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const canonical = value => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
export const digest = value => createHash('sha256').update(value).digest('hex');

/** Durable local intake exists before SharedGitMem can touch an unavailable authority. */
export class CaptureJournal {
  constructor(path, {reasoningExtractor}={}) {
    this.reasoningExtractor=reasoningExtractor;
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS captures(source_id TEXT PRIMARY KEY,payload TEXT NOT NULL,digest TEXT NOT NULL,captured_at TEXT);
      CREATE TABLE IF NOT EXISTS replicated(source_id TEXT PRIMARY KEY,head TEXT NOT NULL,replicated_at TEXT);
      CREATE TABLE IF NOT EXISTS prefixes(session_id TEXT PRIMARY KEY,payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS blobs(handle TEXT PRIMARY KEY,mime TEXT NOT NULL,data BLOB NOT NULL);
      CREATE TRIGGER IF NOT EXISTS capture_no_update BEFORE UPDATE ON captures BEGIN SELECT RAISE(ABORT,'immutable capture'); END;
      CREATE TRIGGER IF NOT EXISTS capture_no_delete BEFORE DELETE ON captures BEGIN SELECT RAISE(ABORT,'immutable capture'); END;`);
    const captureCols = this.db.prepare('PRAGMA table_info(captures)').all();
    if (!captureCols.some(col => col.name === 'captured_at')) {
      this.db.exec('ALTER TABLE captures ADD COLUMN captured_at TEXT');
    }
    const replicatedCols = this.db.prepare('PRAGMA table_info(replicated)').all();
    if (!replicatedCols.some(col => col.name === 'replicated_at')) {
      this.db.exec('ALTER TABLE replicated ADD COLUMN replicated_at TEXT');
    }
    this.db.prepare('INSERT OR IGNORE INTO meta VALUES (?,?)').run('instance', randomUUID());
    this.instance = this.meta('instance');
    this.revision = 0;
  }
  meta(key, value) {
    if (value !== undefined) this.db.prepare('INSERT INTO meta VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value);
    return this.db.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value ?? null;
  }
  captureTime(sourceId) {
    const cleanId = String(sourceId ?? '').replace(/^src:/, '');
    if (!cleanId) return null;
    const row = this.db.prepare('SELECT captured_at FROM captures WHERE source_id=?').get(cleanId);
    if (row && typeof row.captured_at === 'string' && row.captured_at.trim()) return row.captured_at;
    return this.meta(`capture-time:${cleanId}`);
  }
  capture({ kind, sessionId, key, raw, content, capturedAt, ...metadata }) {
    const extracted=metadata.reasoning??this.reasoningExtractor?.(raw?.item??raw);
    if(extracted)metadata.reasoning=extracted;
    const rawTime = capturedAt ?? raw?.ts ?? raw?.createdAt ?? raw?.timestamp ?? raw?.context?.ts;
    const resolvedCapturedAt = typeof rawTime === 'string' && rawTime.trim() ? rawTime : new Date().toISOString();
    const original = canonical(raw);
    const sourceId = `${kind}:${digest(canonical([this.instance, sessionId, key, digest(original),...(metadata.reasoning?[digest(metadata.reasoning)]:[])]))}`;
    const record = { sourceId, kind, sessionId, sourceSystem: 'cortico-api7', deviceId: this.instance,
      content, original: structuredClone(raw), ...metadata };
    const payload = canonical(record), sha = digest(payload);
    const inserted = this.db.prepare('INSERT OR IGNORE INTO captures(source_id,payload,digest,captured_at) VALUES (?,?,?,?)').run(sourceId, payload, sha, resolvedCapturedAt);
    if (this.db.prepare('SELECT digest FROM captures WHERE source_id=?').get(sourceId)?.digest !== sha)
      throw new Error('CAPTURE_ID_CONFLICT');
    if (inserted.changes) ++this.revision;
    return `src:${sourceId}`;
  }
  rows(pending = false) {
    return this.db.prepare(`SELECT payload, captured_at FROM captures ${pending ? 'WHERE source_id NOT IN (SELECT source_id FROM replicated)' : ''} ORDER BY rowid`).all().map(row => {
      const parsed = JSON.parse(row.payload);
      if (row.captured_at && parsed.capturedAt === undefined) parsed.capturedAt = row.captured_at;
      return parsed;
    });
  }
  pendingCount() { return this.db.prepare('SELECT COUNT(*) AS n FROM captures WHERE source_id NOT IN (SELECT source_id FROM replicated)').get().n; }
  acknowledge(records, head) {
    const now = new Date().toISOString();
    const stmt = this.db.prepare('INSERT OR REPLACE INTO replicated(source_id,head,replicated_at) VALUES (?,?,?)');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const record of records) stmt.run(record.sourceId, head, now);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  pruneReplicated({ retentionDays = 14, nowMs = Date.now(), limit = 5000 } = {}) {
    const days = Number(retentionDays);
    if (!Number.isFinite(days) || days < 0) throw new Error('INVALID_RETENTION_DAYS');
    const cap = Math.max(1, Math.min(100000, Number(limit) || 5000));
    const cutoffMs = Number(nowMs) - days * 86400000;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const candidates = this.db.prepare(`
        SELECT c.source_id, c.captured_at, r.replicated_at
        FROM captures c
        INNER JOIN replicated r ON r.source_id = c.source_id
        ORDER BY c.rowid ASC
        LIMIT ?
      `).all(cap);
      const getMeta = this.db.prepare('SELECT value FROM meta WHERE key=?');
      const eligible = [];
      for (const row of candidates) {
        const rawTs = row.replicated_at || row.captured_at || getMeta.get(`capture-time:${row.source_id}`)?.value || null;
        const tsMs = typeof rawTs === 'string' ? Date.parse(rawTs) : NaN;
        if (Number.isFinite(tsMs) && tsMs <= cutoffMs) eligible.push(row.source_id);
      }
      if (eligible.length) {
        this.db.exec('DROP TRIGGER IF EXISTS capture_no_delete');
        const delCapture = this.db.prepare('DELETE FROM captures WHERE source_id=?');
        const delReplicated = this.db.prepare('DELETE FROM replicated WHERE source_id=?');
        const delMeta = this.db.prepare('DELETE FROM meta WHERE key=?');
        for (const sourceId of eligible) {
          delCapture.run(sourceId);
          delReplicated.run(sourceId);
          delMeta.run(`capture-time:${sourceId}`);
        }
        this.db.exec("CREATE TRIGGER IF NOT EXISTS capture_no_delete BEFORE DELETE ON captures BEGIN SELECT RAISE(ABORT,'immutable capture'); END;");
      }
      const remainingCaptures = Number(this.db.prepare('SELECT COUNT(*) AS n FROM captures').get()?.n || 0);
      this.db.exec('COMMIT');
      return { pruned: eligible.length, remainingCaptures };
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }
  prefix(sessionId, value) {
    if (value !== undefined) this.db.prepare('INSERT OR REPLACE INTO prefixes VALUES (?,?)').run(sessionId, canonical(value));
    const row = this.db.prepare('SELECT payload FROM prefixes WHERE session_id=?').get(sessionId);
    return row ? JSON.parse(row.payload) : null;
  }
  put(nameHint, bytes, mime) {
    const data = Buffer.from(bytes), handle = `mem:tina/${digest(Buffer.concat([Buffer.from(mime + '\0'), data]))}`;
    this.db.prepare('INSERT OR IGNORE INTO blobs VALUES (?,?,?)').run(handle, mime, data);
    return handle;
  }
  get(handle) {
    const row = this.db.prepare('SELECT mime,data FROM blobs WHERE handle=?').get(handle);
    return row ? { mime: row.mime, bytes: new Uint8Array(row.data) } : null;
  }
  list(prefix = '') {
    return this.db.prepare('SELECT handle,mime,length(data) AS size FROM blobs ORDER BY handle').all().filter(row => row.handle.startsWith(prefix));
  }
  close() { this.db.close(); }
}
