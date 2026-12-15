import { mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SharedGitMem } from '../vendor/shared/src/gitmem-shared.mjs';
import {
  FTS_TOKENIZER_VERSION, createPairTracker, ensureRecallSchema, prepareRecall, recallState, recallTierCounts,
} from './recall.mjs';
import { ensureRefEdgesSchema } from './ref-edges.mjs';
import { REF_EDGES_VERSION } from './index-sync.mjs';
import {
  DEFAULT_LEDGER_MAX_CHARS,
  DEFAULT_MIGRATION_BATCH_SIZE,
  DEFAULT_PRESET,
  SHARED_PRESETS_DIR,
  charCount,
  fail,
  normalizeText,
  resolveEnvBool,
  sanitizeId,
} from './core-helpers.mjs';
import { indexSyncMethods } from './index-sync.mjs';
import { canvasMethods } from './canvas.mjs';
import { ledgerMethods } from './ledger.mjs';
import { notesMethods } from './notes.mjs';
import { timelineMethods } from './timeline.mjs';
import { readMethods } from './read.mjs';

export {
  NOTE_HORIZONS,
  NOTEBOOK_KINDS,
  BOOKMARK_STATUSES,
  parseCreatedAtMs,
  parseNoteHorizon,
  parseBookmarkStatus,
  parsePromotedTo,
  resolveNoteHorizon,
  resolveEntryNotebook,
  computeRevision,
  gitShowFileAsync,
  getGitLogCacheStats,
  clearGitLogCache,
  gitLogFileAsync,
  segmentForFts,
  slimSourceOriginal,
} from './core-helpers.mjs';

function attachPrototypeMethods(proto, ...methodGroups) {
  for (const group of methodGroups) {
    for (const [name, fn] of Object.entries(group)) {
      Object.defineProperty(proto, name, {
        value: fn,
        writable: true,
        configurable: true,
        enumerable: false,
      });
    }
  }
}

export class TinaSelfMem {
  constructor({
    sharedMem = null,
    dataDir = '',
    authorityDir = '',
    deviceDir = '',
    defaultBotId = 'tina',
    agentId = '',
    maxSelfChars = 16000,
    pulseLimit = 6,
    ledgerMaxChars = DEFAULT_LEDGER_MAX_CHARS,
    includeSeed = false,
    includeGuide = false,
    includeLedger = false,
    presetPath = DEFAULT_PRESET,
    presetsDir = SHARED_PRESETS_DIR,
    allowUnverifiedRefs = false,
    migrationBatchSize = DEFAULT_MIGRATION_BATCH_SIZE,
    sharedSourcesDb,
    syncWorkspaces = false,
    slimOriginal = true,
    lockRetry = {},
    recall = {},
    ledgerMode = undefined,
    ledgerDbPath = '',
  } = {}) {
    if (!sharedMem && !dataDir && (!authorityDir || !deviceDir)) {
      throw fail('CONFIG_REQUIRED', 'Provide sharedMem, dataDir, or both authorityDir and deviceDir');
    }
    this.ownsSharedMem = !sharedMem;
    this.mirrorRootDir = dataDir ? resolve(dataDir) : null;
    this.authorityDir = sharedMem ? sharedMem.authorityDir : resolve(authorityDir || join(this.mirrorRootDir, 'authority'));
    this.deviceDir = sharedMem ? sharedMem.deviceDir : resolve(deviceDir || join(this.mirrorRootDir, 'replica'));

    mkdirSync(this.authorityDir, { recursive: true });
    mkdirSync(this.deviceDir, { recursive: true });
    if (this.mirrorRootDir) mkdirSync(this.mirrorRootDir, { recursive: true });

    this.sharedSourcesDb = sharedMem ? Boolean(sharedMem.sharedSourcesDb) : resolveEnvBool(sharedSourcesDb, 'TINA_SELF_MEM_SHARED_SOURCES');
    this.slimOriginal = slimOriginal !== false;
    this.lockRetry = { maxAttempts: 6, baseDelayMs: 50, maxDelayMs: 1000, ...lockRetry };
    this.shared = sharedMem || new SharedGitMem({
      authorityDir: this.authorityDir,
      deviceDir: this.deviceDir,
      presetsDir: presetsDir ?? SHARED_PRESETS_DIR,
      syncIntervalMs: 0,
      sharedSourcesDb: this.sharedSourcesDb,
      syncWorkspaces: Boolean(syncWorkspaces),
      lockRetry: this.lockRetry,
    });
    this.presetsDir = resolve(sharedMem?.presetsDir ?? presetsDir ?? SHARED_PRESETS_DIR);
    this.selfPath = join(this.authorityDir, 'TINA_SELF.md');
    this.mirrorSelfPath = this.mirrorRootDir ? join(this.mirrorRootDir, 'TINA_SELF.md') : null;
    this.defaultBotId = sanitizeId(defaultBotId) || 'tina';
    this.agentId = normalizeText(agentId);
    this.maxSelfChars = maxSelfChars;
    this.pulseLimit = pulseLimit;
    this.ledgerMaxChars = Number.isSafeInteger(Number(ledgerMaxChars)) && Number(ledgerMaxChars) > 0
      ? Number(ledgerMaxChars)
      : DEFAULT_LEDGER_MAX_CHARS;
    this.migrationBatchSize = Number.isSafeInteger(Number(migrationBatchSize)) && Number(migrationBatchSize) > 0
      ? Number(migrationBatchSize)
      : DEFAULT_MIGRATION_BATCH_SIZE;
    this.includeSeedByDefault = Boolean(includeSeed);
    this.includeGuideByDefault = Boolean(includeGuide);
    this.includeLedgerByDefault = Boolean(includeLedger);
    this.presetPath = presetPath;
    this.allowUnverifiedRefs = allowUnverifiedRefs;
    this.snapshots = new Map();
    this.closed = false;
    this._syncStmts = null;

    const rawLedgerMode = ledgerMode ?? (process.env.TINA_SELF_MEM_LEDGER_MODE || 'git');
    const normLedgerMode = String(rawLedgerMode).trim().toLowerCase();
    if (!['git', 'wal'].includes(normLedgerMode)) {
      throw fail('INVALID_LEDGER_MODE', `Invalid ledgerMode "${rawLedgerMode}". Expected "git" or "wal"`);
    }
    this.ledgerMode = normLedgerMode;
    this.ledgerDbPath = ledgerDbPath ? resolve(ledgerDbPath) : join(this.deviceDir, 'window-ledgers.sqlite');
    this._ledgerStore = null;

    this.recallOptions = { legacyFts: false, backfillBudgetMs: 150, ...recall };
    this.indexDbPath = join(this.deviceDir, 'selfmem-fts-index.sqlite');
    this.indexDb = new DatabaseSync(this.indexDbPath);
    this.indexDb.exec(`
      PRAGMA busy_timeout = 30000;
      PRAGMA journal_mode = WAL;

      CREATE TABLE IF NOT EXISTS index_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

      CREATE TABLE IF NOT EXISTS source_turns (
        sourceId TEXT PRIMARY KEY,
        agentId TEXT NOT NULL,
        channel TEXT NOT NULL,
        sessionId TEXT NOT NULL,
        turnSeq INTEGER NOT NULL,
        kind TEXT NOT NULL DEFAULT 'conversation',
        role TEXT,
        content TEXT NOT NULL,
        reasoning TEXT,
        legacyScope TEXT,
        createdAt TEXT NOT NULL,
        createdAtMs INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_source_turns_conv
      ON source_turns (agentId, channel, sessionId, turnSeq);

      CREATE TABLE IF NOT EXISTS indexed_entries (
        entryId TEXT PRIMARY KEY,
        entryKind TEXT NOT NULL,
        level TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        previousText TEXT,
        reason TEXT,
        agentId TEXT NOT NULL,
        refsJson TEXT NOT NULL,
        rev TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        createdAtMs INTEGER NOT NULL DEFAULT 0
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts USING fts5(entryId UNINDEXED, segTitle, segContent, segExtra);
    `);

    if (this.recallOptions.legacyFts === true) {
      this.indexDb.exec('CREATE VIRTUAL TABLE IF NOT EXISTS sources_fts USING fts5(sourceId UNINDEXED, segText, segReasoning);');
    }

    const schemaVersion = this.indexDb.prepare("SELECT value FROM index_meta WHERE key = 'index_schema_version'").get()?.value;
    if (schemaVersion !== '3') {
      const turnCols = this.indexDb.prepare('PRAGMA table_info(source_turns)').all();
      if (!turnCols.some((c) => c.name === 'kind')) {
        this.indexDb.exec("ALTER TABLE source_turns ADD COLUMN kind TEXT NOT NULL DEFAULT 'conversation'");
      }
      if (!turnCols.some((c) => c.name === 'legacyScope')) {
        const dropLegacySql = this._hasLegacyFtsTable() ? 'DELETE FROM sources_fts;' : '';
        this.indexDb.exec(`BEGIN IMMEDIATE;
          ALTER TABLE source_turns ADD COLUMN legacyScope TEXT;
          ${dropLegacySql} DELETE FROM source_turns;
          DELETE FROM index_meta WHERE key = 'source_cursor'; COMMIT;`);
      }

      this._ensureCreatedAtMs('source_turns', turnCols);
      const entryCols = this.indexDb.prepare('PRAGMA table_info(indexed_entries)').all();
      if (!entryCols.some((c) => c.name === 'blobOid')) {
        this.indexDb.exec('ALTER TABLE indexed_entries ADD COLUMN blobOid TEXT');
      }
      this._ensureCreatedAtMs('indexed_entries', entryCols);

      // Recall lanes (signal-tiered FTS) + ref_edges citation graph.
      ensureRecallSchema(this.indexDb);
      const hasExistingRows = Boolean(
        this.indexDb.prepare('SELECT 1 FROM indexed_entries LIMIT 1').get()
        || this.indexDb.prepare('SELECT 1 FROM recall_rows LIMIT 1').get()
        || this.indexDb.prepare('SELECT 1 FROM seen_sources LIMIT 1').get()
        || this.indexDb.prepare('SELECT 1 FROM source_turns LIMIT 1').get()
      );
      if (!hasExistingRows) {
        this.indexDb.prepare("INSERT OR IGNORE INTO index_meta (key, value) VALUES ('fts_tokenizer_version', ?)").run(FTS_TOKENIZER_VERSION);
        this.indexDb.prepare("INSERT OR IGNORE INTO index_meta (key, value) VALUES ('ref_edges_version', ?)").run(REF_EDGES_VERSION);
      }
      this.indexDb.prepare("INSERT OR REPLACE INTO index_meta (key, value) VALUES ('index_schema_version', '3')").run();
    } else {
      ensureRefEdgesSchema(this.indexDb);
    }

    this._recall = prepareRecall(this.indexDb);
    this._recallCache = {};
    this._pairTracker = createPairTracker();

    this._ready = null;
    this._indexTail = Promise.resolve();
    this._pendingSync = null;
    this._searchStmts = null;
  }


  /** Recall-index migration state: `{ cursor, maxRowid, live, pending, tiers }`. */
  recallStatus() {
    return { ...recallState(this._recall), tiers: recallTierCounts(this._recall) };
  }


  async ensureReady(botId = this.defaultBotId, options) {
    const syncIndex = options?.syncIndex ?? true;
    if (this.closed) throw fail('CLOSED', 'TinaSelfMem is closed');
    const cleanBot = sanitizeId(botId) || this.defaultBotId;
    let initializedNow = false;
    if (!this._ready) {
      initializedNow = true;
      this._ready = (async () => {
        await this.shared.init({ botIds: [cleanBot] });
        let selfDoc = await this.shared.readSelfCanvas();
        if (!selfDoc.exists) {
          const initialText = readFileSync(this.presetPath, 'utf8').replace(/\r\n/g, '\n');
          try {
            await this.shared.writeSelfCanvas({
              botId: cleanBot,
              operationId: `init-self-canvas:${cleanBot}`,
              baseRev: selfDoc.rev,
              content: initialText,
              message: 'Initialize TINA_SELF.md',
            });
          } catch (err) {
            if (err.code !== 'SELF_CANVAS_CONFLICT' || !(await this.shared.readSelfCanvas()).exists) throw err;
          }
          selfDoc = await this.shared.readSelfCanvas();
        }
        this._syncMirrorFile(selfDoc.content);
        await this._syncDerivedIndex();
      })().catch((err) => {
        this._ready = null;
        throw err;
      });
    }
    await this._ready;
    if (syncIndex !== false && !initializedNow) {
      await this._syncDerivedIndex();
    }
  }


  async headCommit() {
    await this.ensureReady(this.defaultBotId, { syncIndex: false });
    const doc = await this.shared.readSelfCanvas();
    return doc.rev ? doc.rev.slice(0, 12) : null;
  }

  async stats({ excludeAgent = null, excludeSession = null, excludeChannel = null, includePulse = true, syncIndex = true } = {}) {
    await this.ensureReady(this.defaultBotId, { syncIndex });
    const doc = await this.shared.readSelfCanvas();
    const raw = (doc.content || '').replace(/\r\n/g, '\n');
    const usedChars = charCount(raw);
    const { sourceCount, noteCount } = this._counts();
    return {
      authorityDir: this.authorityDir,
      deviceDir: this.deviceDir,
      selfPath: this.mirrorSelfPath || this.selfPath,
      usedChars,
      maxSelfChars: this.maxSelfChars,
      remainingChars: Math.max(0, this.maxSelfChars - usedChars),
      headCommit: doc.rev ? doc.rev.slice(0, 12) : null,
      fullCommit: doc.rev || null,
      sourceCount,
      noteCount,
      recentPulse: includePulse ? this._recentPulse({ excludeAgent, excludeSession, excludeChannel }) : [],
    };
  }


  async close() {
    if (this.closed) return;
    this.closed = true;
    const errors = [];
    const attempt = async (operation) => { try { await operation(); } catch (error) { errors.push(error); } };
    await attempt(() => this._ready);
    await attempt(() => this._indexTail);
    if (this._ledgerStore) {
      await attempt(() => this.flushAllLedgers());
      await attempt(() => this._ledgerStore.close());
      this._ledgerStore = null;
    }
    this._syncStmts = null;
    await attempt(() => this.indexDb.close());
    if (this.ownsSharedMem) await attempt(() => this.shared.close());
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, 'SelfMem storage shutdown failed.');
  }
}

attachPrototypeMethods(
  TinaSelfMem.prototype,
  indexSyncMethods,
  canvasMethods,
  ledgerMethods,
  notesMethods,
  timelineMethods,
  readMethods,
);
