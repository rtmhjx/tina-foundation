import { mkdir, readFile, access, rm } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { AsyncLocalStorage } from 'node:async_hooks';

const queues = new Map();
const presetRoot = fileURLToPath(new URL('../docs/presets/', import.meta.url));
const guide = '记忆分层与升格说明书.md';
const seed = 'SEED-TAIL-PROACTIVE-GITMEM.md';
const canonical = value => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
const hash = value => createHash('sha256').update(value).digest('hex');
const fail = (code, message) => Object.assign(new Error(message), { code });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
export const isSqliteBusyError = error => Boolean(
  error && (
    error.errcode === 5 || error.errcode === 6
    || /database is locked|database table is locked|SQLITE_BUSY/i.test(String(error.message ?? ''))
  ),
);
async function beginImmediateWithRetry(db, { maxAttempts = 6, baseDelayMs = 50, maxDelayMs = 1000 } = {}) {
  const attempts = Math.max(1, Number(maxAttempts) || 1);
  for (let attempt = 1; ; attempt++) {
    try {
      db.exec('BEGIN IMMEDIATE');
      return;
    } catch (error) {
      if (!isSqliteBusyError(error) || attempt >= attempts) throw error;
      const delay = Math.min(maxDelayMs, baseDelayMs * (2 ** (attempt - 1))) + Math.floor(Math.random() * 40);
      await sleep(delay);
    }
  }
}
const exists = path => access(path).then(() => true, () => false);
const lockKey = path => process.platform === 'win32' ? path.toLowerCase() : path;
function identity(value, name) {
  if (typeof value !== 'string' || !value.length || value.length > 128 || /[\\/\x00-\x1f]/.test(value) || value === '.' || value === '..')
    throw fail('INVALID_ID', `Invalid ${name}`);
  return value;
}
const normalizeLevel = (level = 'L1') => {
  const normalized = typeof level === 'string' ? level.trim().toUpperCase() : '';
  if (!/^L[1-9]\d*$/.test(normalized) || !Number.isSafeInteger(Number(normalized.slice(1)))) throw fail('INVALID_LEVEL', 'Expected L1..Ln');
  return normalized;
};
const entryPath = id => `entries/${encodeURIComponent(identity(id, 'entry id'))}.md`;
const botPath = id => `bots/${encodeURIComponent(identity(id, 'botId'))}/记忆库.md`;
// Idempotency receipts are fanned out over 256 directories. In one flat directory every commit
// rewrites a tree object listing every receipt ever written: per-write cost grows with history.
const operationPath = operationId => { const h = hash(operationId); return `.operations/${h.slice(0, 2)}/${h.slice(2)}.json`; };
const flatOperationPath = operationId => `.operations/${hash(operationId)}.json`;
const opaqueId = (value, name) => {
  if (typeof value !== 'string' || !value.length) throw fail('INVALID_ID', `${name} must be nonempty text`);
  return value;
};
const normalizeRefs = refs => [...new Set(refs.map(ref => {
  if (typeof ref !== 'string') throw fail('INVALID_REF', 'Expected src:id, Lk:id, or bot:id');
  const trimmed = ref.trim();
  if (/^l[1-9]\d*:.+$/i.test(trimmed)) return 'L' + trimmed.slice(1);
  if (trimmed === 'guide') return `doc:${guide}`;
  if (!/^(src:.+|note:.+|L[1-9]\d*:.+|bot:.+|doc:记忆分层与升格说明书\.md)$/.test(trimmed)) throw fail('INVALID_REF', 'Expected src:id, note:id, Lk:id, or bot:id');
  return trimmed;
}))];
function serialize(entry) {
  const { content, ...metadata } = entry;
  return `---\n${JSON.stringify(metadata, null, 2)}\n---\n${content}`;
}
function parse(text) {
  const end = text.indexOf('\n---\n', 4);
  if (!text.startsWith('---\n') || end < 0) throw fail('INVALID_ENTRY', 'Invalid GitMem Markdown header');
  return { ...JSON.parse(text.slice(4, end)), content: text.slice(end + 5) };
}
async function serial(key, work) {
  const previous = queues.get(key) ?? Promise.resolve();
  const result = previous.catch(() => {}).then(work);
  const tail = result.catch(() => {});
  queues.set(key, tail);
  try { return await result; } finally { if (queues.get(key) === tail) queues.delete(key); }
}
async function gitBuffer(directory, args, { input, env = {} } = {}) {
  return new Promise((yes, no) => {
    const child = spawn('git', ['-c', 'core.autocrlf=false', '-c', 'core.quotepath=false', '-c', 'commit.gpgsign=false', '-C', directory, ...args], {
      windowsHide: true, env: { ...process.env, ...env, LC_ALL: 'C', LANGUAGE: 'C' }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    const out = [], err = [];
    child.stdout.on('data', data => out.push(data)); child.stderr.on('data', data => err.push(data));
    child.on('error', no);
    child.on('close', code => code === 0 ? yes(Buffer.concat(out))
      : no(fail('GIT_ERROR', `git ${args[0]} (${code}): ${Buffer.concat(err).toString('utf8').trim()}`)));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}
async function git(directory, args, opts = {}) {
  return (await gitBuffer(directory, args, opts)).toString('utf8');
}
function parseOperationTrailer(body) {
  const lines = String(body ?? '').replace(/\r\n/g, '\n').split('\n');
  let opId = null;
  let receiptLine = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (receiptLine === null && line.startsWith('Operation-Receipt: ')) {
      receiptLine = line.slice('Operation-Receipt: '.length);
    } else if (opId === null && line.startsWith('Operation-Id: ')) {
      opId = line.slice('Operation-Id: '.length).trim();
    }
    if (opId !== null && receiptLine !== null) break;
  }
  if (!receiptLine) return null;
  try {
    const receipt = JSON.parse(receiptLine);
    if (!receipt || typeof receipt !== 'object') return null;
    const operationId = receipt.operationId || opId;
    if (!operationId || (opId && receipt.operationId && receipt.operationId !== opId)) return null;
    return { operationId, receipt, receiptJson: receiptLine };
  } catch {
    return null;
  }
}
function parseCatFileBatch(buf) {
  const items = [];
  let pos = 0;
  while (pos < buf.length) {
    const nl = buf.indexOf(0x0a, pos);
    if (nl < 0) break;
    const header = buf.subarray(pos, nl).toString('utf8');
    pos = nl + 1;
    if (header.endsWith(' missing')) {
      items.push(null);
      continue;
    }
    const parts = header.split(' ');
    const size = Number(parts[2]);
    if (!Number.isSafeInteger(size) || size < 0 || pos + size > buf.length) break;
    const text = buf.subarray(pos, pos + size).toString('utf8');
    pos += size + 1; // trailing LF
    items.push(text);
  }
  return items;
}
function sourcesDb(path) {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout=30000; PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS sources(sourceId TEXT PRIMARY KEY, record TEXT NOT NULL, digest TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sync_state(authority TEXT PRIMARY KEY, localCursor INTEGER NOT NULL, remoteCursor INTEGER NOT NULL);
    CREATE TRIGGER IF NOT EXISTS sources_immutable_update BEFORE UPDATE ON sources BEGIN SELECT RAISE(ABORT,'immutable source'); END;
    CREATE TRIGGER IF NOT EXISTS sources_immutable_delete BEFORE DELETE ON sources BEGIN SELECT RAISE(ABORT,'immutable source'); END;`);
  return db;
}
function putSource(db, record) {
  const encoded = canonical(record), digest = hash(encoded);
  const result = db.prepare('INSERT OR IGNORE INTO sources(sourceId,record,digest) VALUES(?,?,?)').run(record.sourceId, encoded, digest);
  const stored = db.prepare('SELECT digest FROM sources WHERE sourceId=?').get(record.sourceId);
  if (stored.digest !== digest) throw fail('SOURCE_CONFLICT', `Immutable source differs: ${record.sourceId}`);
  return result.changes > 0;
}

/** P1/P2 storage and coordination only. No model calls, Persona replacement, or live-service hooks. */
export class SharedGitMem {
  constructor({ authorityDir, deviceDir, directory, presetsDir = presetRoot, syncIntervalMs = 1000, sharedSourcesDb = false, syncWorkspaces = true, lockRetry = {} } = {}) {
    if (!authorityDir || !(deviceDir ?? directory)) throw new Error('authorityDir and deviceDir are required');
    this.authorityDir = resolve(authorityDir); this.deviceDir = resolve(deviceDir ?? directory);
    if (this.authorityDir === this.deviceDir) throw new Error('Authority and device directories must differ');
    this.presetsDir = resolve(presetsDir); this.syncIntervalMs = syncIntervalMs; this.sharedSourcesDb = Boolean(sharedSourcesDb);
    this.syncWorkspaces = syncWorkspaces !== false;
    this.lockRetry = { maxAttempts: 6, baseDelayMs: 50, maxDelayMs: 1000, ...lockRetry };
    this.workspacesDir = join(this.deviceDir, 'workspaces'); this.connections = new Map(); this.pending = new Set();
    this.registeredBots = new Set(); this._receiptStmts = null;
    this.closed = false; this.initializing = null; this.accepting = true; this.closing = null;
    this.calls = new AsyncLocalStorage();
    // Nested calls remain in the already admitted operation during shutdown.
    for (const method of ['init', 'connect', 'disconnect', 'shardOperationReceipts', 'readSource', 'listSources', 'listSourceRecords', 'maxSourceRowid', 'syncSources', 'readBotEntry',
      'readSelfCanvas', 'lookupSelfCanvasOperation', 'readEntry', 'readRef', 'entries', 'botEntries']) {
      const invoke = this[method].bind(this);
      this[method] = (...args) => this._track(() => invoke(...args));
    }
  }
  _track(work) {
    const inherited = this.calls.getStore();
    if (inherited?.active) return Promise.resolve().then(work);
    if (!this.accepting || this.closed) return Promise.reject(fail('CLOSED', 'SharedGitMem is closing or closed'));
    const admitted = { active: true };
    const promise = this.calls.run(admitted, () => Promise.resolve().then(work));
    this.pending.add(promise);
    const finished = () => { admitted.active = false; this.pending.delete(promise); };
    promise.then(finished, finished);
    return promise;
  }
  async init({ botIds = [] } = {}) {
    if (this.closed) throw fail('CLOSED', 'SharedGitMem is closed');
    this.initializing ??= (async () => {
      await mkdir(this.authorityDir, { recursive: true });
      if (this.syncWorkspaces) await mkdir(this.workspacesDir, { recursive: true });
      // SQLite holds only L0 and the cross-process transaction lock, never L prose or semantic indexes.
      this.authorityRaw = sourcesDb(join(this.authorityDir, 'sources.sqlite'));
      this.raw = this.sharedSourcesDb ? this.authorityRaw : sourcesDb(join(this.deviceDir, 'sources.sqlite'));
      this.coordinator = new DatabaseSync(join(this.authorityDir, '.gitmem-coordination.sqlite'));
      this.coordinator.exec(`PRAGMA busy_timeout=30000;
        CREATE TABLE IF NOT EXISTS mutex(id INTEGER PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS operation_receipts(
          operation_id TEXT PRIMARY KEY,
          commit_id TEXT NOT NULL,
          bot_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          target_id TEXT NOT NULL,
          digest TEXT NOT NULL,
          receipt_json TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS receipt_index_meta(
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );`);
      await this._authority(async () => {
        const repository = await exists(join(this.authorityDir, '.git'));
        if (repository && !(await this._show(this.authorityDir, 'HEAD', '.gitmem-format')))
          throw fail('FOREIGN_REPOSITORY', 'Refusing to initialize an unrelated Git repository');
        if (!repository) {
          const [instructions, tail] = await Promise.all([readFile(join(this.presetsDir, guide)), readFile(join(this.presetsDir, seed))]);
          await git(this.authorityDir, ['init', '-b', 'main']);
          const initCommit = await this._commit(new Map([
            ['.gitmem-format', 'shared-gitmem/1\n'], ['.gitignore', '/sources.sqlite*\n/.gitmem-coordination.sqlite*\n'],
            ['.gitattributes', '* -text\n'],
            [guide, instructions], [seed, tail],
          ]), 'Initialize shared GitMem', 'shared-gitmem');
          this._setReceiptMeta('indexed_head', initCommit);
        } else await this._materialize(await this._head());
      });
    })();
    await this.initializing;
    for (const botId of botIds) {
      if (this.syncWorkspaces) await this.sync(botId);
      else await this._ensureBotRegistered(botId);
    }
    return this;
  }
  async _authority(work) {
    return serial(`authority:${lockKey(this.authorityDir)}`, async () => {
      // A real transaction releases its lock on process exit. Same-process calls queue before BEGIN.
      await beginImmediateWithRetry(this.coordinator, this.lockRetry);
      try { const result = await work(); this.coordinator.exec('COMMIT'); return result; }
      catch (error) { try { this.coordinator.exec('ROLLBACK'); } catch {} throw error; }
    });
  }
  async _head(directory = this.authorityDir) {
    const gitDir = join(directory, '.git');
    try {
      const headRaw = (await readFile(join(gitDir, 'HEAD'), 'utf8')).trim();
      if (/^[0-9a-f]{40}$/i.test(headRaw)) return headRaw.toLowerCase();
      if (headRaw.startsWith('ref:')) {
        const refRel = headRaw.slice(4).trim();
        if (refRel && !refRel.includes('..')) {
          try {
            const refHash = (await readFile(join(gitDir, refRel), 'utf8')).trim();
            if (/^[0-9a-f]{40}$/i.test(refHash)) return refHash.toLowerCase();
          } catch {
            const packed = await readFile(join(gitDir, 'packed-refs'), 'utf8');
            for (const line of packed.split('\n')) {
              if (!line || line[0] === '#' || line[0] === '^') continue;
              const sp = line.indexOf(' ');
              if (sp > 0 && line.slice(sp + 1).trim() === refRel) {
                const cand = line.slice(0, sp).trim();
                if (/^[0-9a-f]{40}$/i.test(cand)) return cand.toLowerCase();
              }
            }
          }
        }
      }
    } catch {}
    return (await git(directory, ['rev-parse', '--verify', 'HEAD'])).trim();
  }
  async _revision(directory, rev = 'HEAD') {
    if (rev === 'HEAD') return this._head(directory);
    return (await git(directory, ['rev-parse', '--verify', '--end-of-options', `${rev}^{commit}`])).trim();
  }
  async _show(directory, rev, file) {
    try {
      const commit = /^[0-9a-f]{40}$/i.test(rev) ? rev.toLowerCase() : await this._revision(directory, rev);
      return await git(directory, ['cat-file', 'blob', `${commit}:${file}`]);
    }
    catch (error) { if (error.code === 'GIT_ERROR' && /does not exist|Not a valid object|Needed a single revision|invalid object name|bad revision/.test(error.message)) return null; throw error; }
  }
  async _materialize(head) {
    await git(this.authorityDir, ['read-tree', '--reset', '-u', head]); this.materializedHead = head;
  }
  async _materializeDelta(head, paths) {
    if (!Array.isArray(paths) || !paths.length) return this._materialize(head);
    try {
      await git(this.authorityDir, ['checkout', '-f', '-q', head, '--', ...paths], {
        env: { GIT_LITERAL_PATHSPECS: '1' },
      });
      this.materializedHead = head;
    } catch {
      await this._materialize(head);
    }
  }
  async _commit(changes, message, botId, expectedParent = undefined) {
    let parent = expectedParent;
    if (parent === undefined) {
      try { parent = await this._head(); } catch (error) { if (error.code !== 'GIT_ERROR') throw error; }
    }
    const index = join(this.authorityDir, '.git', `lmem-index-${randomUUID()}`);
    const env = { GIT_INDEX_FILE: index, GIT_AUTHOR_NAME: botId, GIT_AUTHOR_EMAIL: 'memory@local.invalid',
      GIT_COMMITTER_NAME: 'SharedGitMem', GIT_COMMITTER_EMAIL: 'memory@local.invalid' };
    try {
      await git(this.authorityDir, ['read-tree', ...(parent ? [parent] : ['--empty'])], { env });
      const entries = [...changes.entries()];
      if (entries.length) {
        const oids = await Promise.all(entries.map(([, bytes]) =>
          git(this.authorityDir, ['hash-object', '-w', '--stdin'], { input: bytes, env }).then(out => out.trim()),
        ));
        const indexInfo = entries.map(([file], i) => `100644 blob ${oids[i]}\t${file}\0`).join('');
        await git(this.authorityDir, ['update-index', '-z', '--index-info'], { input: indexInfo, env });
      }
      const tree = (await git(this.authorityDir, ['write-tree'], { env })).trim();
      const commit = (await git(this.authorityDir, ['commit-tree', tree, ...(parent ? ['-p', parent] : [])], { input: message + '\n', env })).trim();
      await git(this.authorityDir, ['update-ref', 'refs/heads/main', commit, parent ?? '0'.repeat(40)]);
      if (parent && this.materializedHead === parent) await this._materializeDelta(commit, entries.map(([file]) => file));
      else await this._materialize(commit);
      return commit;
    } finally { await rm(index, { force: true }); await rm(index + '.lock', { force: true }); }
  }
  async _ensureBotRegistered(botId) {
    identity(botId, 'botId'); await this.init();
    if (this.registeredBots.has(botId)) return;
    await this._authority(async () => {
      const head = await this._head();
      if (!(await this._show(this.authorityDir, head, botPath(botId)))) {
        let template;
        try { template = await readFile(join(this.presetsDir, '记忆库.template.md'), 'utf8'); }
        catch (error) { if (error.code !== 'ENOENT') throw error; template = '# <位置id> 的记忆库\n\n关注的主题与进入共同库的 ref 写在这里。\n'; }
        const commit = await this._commit(new Map([[botPath(botId), template.replaceAll('<位置id>', botId)]]), `Register Bot ${botId}`, botId, head);
        if (this._getReceiptMeta('indexed_head') === head) this._setReceiptMeta('indexed_head', commit);
      }
      this.registeredBots.add(botId);
    });
  }
  async _withBot(botId, work, { requireWorkspace = true } = {}) {
    identity(botId, 'botId'); await this.init();
    if (!requireWorkspace && !this.syncWorkspaces) {
      await this._ensureBotRegistered(botId);
      return work(null);
    }
    const directory = join(this.workspacesDir, encodeURIComponent(botId));
    return serial(`workspace:${lockKey(directory)}`, async () => {
      await mkdir(this.workspacesDir, { recursive: true });
      if (!(await exists(join(directory, '.git')))) {
        await this._ensureBotRegistered(botId);
        // Run git clone outside the global SQLite authority mutex so large repos
        // never starve concurrent writers across processes (per-bot serial still guards directory).
        await git(this.workspacesDir, ['clone', '--no-hardlinks', this.authorityDir, directory]);
      }
      return work(directory);
    });
  }
  _rawSync() {
    if (this.raw === this.authorityRaw) return { uploaded: 0, downloaded: 0 };
    const cursor = this.raw.prepare('SELECT localCursor,remoteCursor FROM sync_state WHERE authority=?').get(this.authorityDir) ?? { localCursor: 0, remoteCursor: 0 };
    const localEnd = this.raw.prepare('SELECT COALESCE(MAX(rowid),0) AS value FROM sources').get().value;
    const remoteEnd = this.authorityRaw.prepare('SELECT COALESCE(MAX(rowid),0) AS value FROM sources').get().value;
    function* records(db, after, end) {
      const page = db.prepare('SELECT rowid,record FROM sources WHERE rowid>? AND rowid<=? ORDER BY rowid LIMIT 64');
      while (after < end) {
        const rows = page.all(after, end);
        if (!rows.length) break;
        for (const row of rows) yield JSON.parse(row.record);
        after = rows.at(-1).rowid;
      }
    }
    // Check both directions before appending so an identity conflict never silently overwrites a source.
    for (const record of records(this.raw, cursor.localCursor, localEnd)) {
      const other = this.authorityRaw.prepare('SELECT digest FROM sources WHERE sourceId=?').get(record.sourceId);
      if (other && other.digest !== hash(canonical(record))) throw fail('SOURCE_CONFLICT', `Immutable source differs: ${record.sourceId}`);
    }
    for (const record of records(this.authorityRaw, cursor.remoteCursor, remoteEnd)) {
      const other = this.raw.prepare('SELECT digest FROM sources WHERE sourceId=?').get(record.sourceId);
      if (other && other.digest !== hash(canonical(record))) throw fail('SOURCE_CONFLICT', `Immutable source differs: ${record.sourceId}`);
    }
    let uploaded = 0, downloaded = 0;
    for (const record of records(this.raw, cursor.localCursor, localEnd)) if (putSource(this.authorityRaw, record)) uploaded++;
    for (const record of records(this.authorityRaw, cursor.remoteCursor, remoteEnd)) if (putSource(this.raw, record)) downloaded++;
    this.raw.prepare('INSERT INTO sync_state(authority,localCursor,remoteCursor) VALUES(?,?,?) ON CONFLICT(authority) DO UPDATE SET localCursor=excluded.localCursor,remoteCursor=excluded.remoteCursor')
      .run(this.authorityDir, Math.max(cursor.localCursor, localEnd), Math.max(cursor.remoteCursor, remoteEnd));
    return { uploaded, downloaded };
  }
  async _dirty(directory) { return Boolean((await git(directory, ['status', '--porcelain', '--untracked-files=all'])).trim()); }
  async _advance(directory, head = null) {
    head ??= await this._head();
    const local = await this._head(directory);
    // Keep every clean sync inside the admitted advancement boundary, including
    // a no-op. Equal heads need neither network fetch nor destructive reset.
    if (local === head) return head;
    await git(directory, ['fetch', '--quiet', 'origin', 'main']);
    await this._assertBaseline(directory, head, local);
    try {
      await git(directory, ['read-tree', '-m', '-u', local, head]);
      await git(directory, ['update-ref', 'HEAD', head, local]);
    } catch {
      await git(directory, ['reset', '--hard', head]);
    }
    return head;
  }
  async _assertBaseline(directory, head = null, local = null) {
    local ??= await this._head(directory);
    head ??= await this._head();
    if (local === head) return local;
    // A clone may not yet have the newest objects. Verify ancestry in authority,
    // which contains every accepted base; private commits are absent or divergent.
    try { await git(this.authorityDir, ['merge-base', '--is-ancestor', local, head]); }
    catch { throw fail('WORKSPACE_DIVERGED', 'Workspace has private commits or authority history changed; reconcile explicitly before sync'); }
    return local;
  }
  async _receipt(directory, receipt, commitId, replayed) {
    let workspaceUpdated = false, syncError;
    try {
      this._rawSync();
      const head = await this._head();
      if (this.materializedHead !== head) await this._materialize(head);
      if (directory && this.syncWorkspaces && !(await this._dirty(directory))) {
        await this._advance(directory, head);
        workspaceUpdated = true;
      }
    } catch (error) { syncError = { code: error.code, message: error.message }; }
    return { ...receipt, commitId, replayed, workspaceUpdated, ...(syncError ? { syncError } : {}) };
  }
  sync(botId) { return this._track(() => this._withBot(botId, directory => this._authority(async () => {
    const sources = this._rawSync(), authorityHead = await this._head();
    if (this.materializedHead !== authorityHead) await this._materialize(authorityHead);
    if (await this._dirty(directory)) return { botId, head: await this._head(directory), authorityHead, workspaceUpdated: false, dirty: true, ...sources };
    return { botId, head: await this._advance(directory, authorityHead), authorityHead, workspaceUpdated: true, ...sources };
  }))); }
  async connect(botId, { intervalMs = this.syncIntervalMs } = {}) {
    if (this.connections.has(botId)) return this.sync(botId);
    const connection = { error: null, timer: null, running: false };
    const initial = await this.sync(botId);
    if (!this.accepting || this.closed) return initial;
    if (intervalMs > 0) connection.timer = setInterval(() => {
      if (connection.running || !this.accepting || this.closed) return;
      connection.running = true;
      this.sync(botId).then(() => { connection.error = null; }, error => { connection.error = error; })
        .finally(() => { connection.running = false; });
    }, intervalMs);
    connection.timer?.unref(); this.connections.set(botId, connection); return initial;
  }
  async disconnect(botId) { clearInterval(this.connections.get(botId)?.timer); this.connections.delete(botId); }
  appendSource(record, { sync = true } = {}) { return this._track(async () => {
    await this.init(); opaqueId(record.sourceId, 'sourceId');
    if (typeof record.content !== 'string') throw fail('INVALID_SOURCE', 'Source content must be original text');
    putSource(this.raw, record);
    if (sync && this.connections.size) await this.sync(this.connections.keys().next().value);
    return this.readSource(record.sourceId);
  }); }
  appendSources(records, { sync = false } = {}) { return this._track(async () => {
    if (!Array.isArray(records) || records.length > 1000) throw fail('INVALID_SOURCE', 'Source batch must contain at most 1000 records');
    // Validate and detach before acquiring the write transaction. A conflict at
    // the end of the batch must leave no earlier sources partially published.
    const batch = records.map(record => {
      opaqueId(record?.sourceId, 'sourceId');
      if (typeof record.content !== 'string') throw fail('INVALID_SOURCE', 'Source content must be original text');
      return JSON.parse(canonical(record));
    });
    await this.init();
    let added = 0;
    await beginImmediateWithRetry(this.raw, this.lockRetry);
    try {
      for (const record of batch) if (putSource(this.raw, record)) added++;
      this.raw.exec('COMMIT');
    } catch (error) { try { this.raw.exec('ROLLBACK'); } catch {} throw error; }
    if (sync && this.connections.size) await this.sync(this.connections.keys().next().value);
    return { added, sourceIds: batch.map(record => record.sourceId) };
  }); }
  async readSource(sourceId) {
    await this.init(); const row = this.raw.prepare('SELECT record FROM sources WHERE sourceId=?').get(sourceId);
    if (!row) throw fail('SOURCE_NOT_FOUND', `Source not synchronized: ${sourceId}`);
    return JSON.parse(row.record);
  }
  async listSources() { await this.init(); return this.raw.prepare('SELECT record FROM sources ORDER BY rowid').all().map(row => JSON.parse(row.record)); }
  async syncSources() {
    await this.init();
    if (this.raw === this.authorityRaw) return { uploaded: 0, downloaded: 0 };
    return this._authority(() => this._rawSync());
  }
  async maxSourceRowid() {
    await this.init();
    const row = this.raw.prepare('SELECT COALESCE(MAX(rowid), 0) AS m FROM sources').get();
    return Number(row?.m || 0);
  }
  async listSourceRecords({ after = 0, limit = 1000 } = {}) {
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 10000)
      throw fail('INVALID_CURSOR', 'after must be a nonnegative safe integer and limit must be 1..10000');
    await this.init();
    const rows = this.raw.prepare('SELECT rowid AS cursor,record,digest FROM sources WHERE rowid>? ORDER BY rowid LIMIT ?').all(after, limit + 1);
    const records = rows.slice(0, limit).map(row => ({ cursor: row.cursor, record: JSON.parse(row.record), digest: row.digest }));
    return { records, cursor: records.at(-1)?.cursor ?? after, hasMore: rows.length > limit };
  }
  _getReceiptStmts() {
    this._receiptStmts ??= {
      getMeta: this.coordinator.prepare('SELECT value FROM receipt_index_meta WHERE key=?'),
      setMeta: this.coordinator.prepare('INSERT OR REPLACE INTO receipt_index_meta(key,value) VALUES (?,?)'),
      delMeta: this.coordinator.prepare('DELETE FROM receipt_index_meta WHERE key=?'),
      getReceipt: this.coordinator.prepare('SELECT commit_id,receipt_json FROM operation_receipts WHERE operation_id=?'),
      insertReceipt: this.coordinator.prepare(`
        INSERT OR IGNORE INTO operation_receipts(operation_id,commit_id,bot_id,kind,target_id,digest,receipt_json,created_at)
        VALUES (?,?,?,?,?,?,?,?)
      `),
      updateCommit: this.coordinator.prepare('UPDATE operation_receipts SET commit_id=? WHERE operation_id=?'),
      clearReceipts: this.coordinator.prepare('DELETE FROM operation_receipts'),
    };
    return this._receiptStmts;
  }
  _getReceiptMeta(key) { return this._getReceiptStmts().getMeta.get(key)?.value ?? null; }
  _setReceiptMeta(key, value) { this._getReceiptStmts().setMeta.run(key, value); }
  _recordOperationReceipt({ commitId, receipt, receiptJson, createdAt }) {
    const json = receiptJson ?? JSON.stringify(receipt);
    this._getReceiptStmts().insertReceipt.run(
      String(receipt.operationId),
      String(commitId ?? ''),
      String(receipt.botId ?? ''),
      String(receipt.kind ?? ''),
      String(receipt.id ?? ''),
      String(receipt.digest ?? ''),
      json,
      String(createdAt ?? new Date().toISOString()),
    );
  }
  async _indexTrailersInRange(rangeArg) {
    const raw = await git(this.authorityDir, ['log', '--format=%H%x1f%aI%x1f%B%x1e', '--grep=Operation-Id:', '--fixed-strings', rangeArg]);
    if (!raw) return;
    for (const chunk of raw.split('\x1e')) {
      if (!chunk.trim()) continue;
      const f1 = chunk.indexOf('\x1f');
      if (f1 < 0) continue;
      const f2 = chunk.indexOf('\x1f', f1 + 1);
      if (f2 < 0) continue;
      const commitId = chunk.slice(0, f1).trim();
      const createdAt = chunk.slice(f1 + 1, f2).trim();
      const body = chunk.slice(f2 + 1);
      const parsed = parseOperationTrailer(body);
      if (parsed) this._recordOperationReceipt({ commitId, receipt: parsed.receipt, receiptJson: parsed.receiptJson, createdAt });
    }
  }
  async _indexLegacyOperationsAt(head, paths = null) {
    let specs = [];
    if (paths === null) {
      const listing = await git(this.authorityDir, ['ls-tree', '-r', '-z', head, '--', '.operations/']);
      if (!listing) { this.flatReceipts = false; return; }
      let hasFlat = false;
      for (const line of listing.split('\0')) {
        const m = /^100644 blob ([0-9a-f]{40,64})\t(\.operations\/(?:[0-9a-f]{2}\/)?[0-9a-f]+\.json)$/.exec(line);
        if (!m) continue;
        if (/^\.operations\/[0-9a-f]{64}\.json$/.test(m[2])) hasFlat = true;
        specs.push(m[1]);
      }
      this.flatReceipts = hasFlat;
    } else {
      specs = paths.map(p => `${head}:${p}`);
    }
    if (!specs.length) return;
    const batchBuf = await gitBuffer(this.authorityDir, ['cat-file', '--batch'], { input: specs.join('\n') + '\n' });
    for (const text of parseCatFileBatch(batchBuf)) {
      if (!text) continue;
      try {
        const receipt = JSON.parse(text);
        if (receipt && typeof receipt.operationId === 'string' && receipt.operationId) {
          this._recordOperationReceipt({ commitId: '', receipt, receiptJson: JSON.stringify(receipt), createdAt: '' });
        }
      } catch {}
    }
  }
  async _syncReceiptIndex(authorityHead) {
    const indexedHead = this._getReceiptMeta('indexed_head');
    if (indexedHead === authorityHead) return;
    if (indexedHead) {
      let isAncestor = false;
      try {
        await git(this.authorityDir, ['merge-base', '--is-ancestor', indexedHead, authorityHead]);
        isAncestor = true;
      } catch {}
      if (isAncestor) {
        await this._indexTrailersInRange(`${indexedHead}..${authorityHead}`);
        const changedOps = await git(this.authorityDir, ['diff-tree', '-r', '-z', '--diff-filter=AM', '--name-only', indexedHead, authorityHead, '--', '.operations/']);
        const opPaths = changedOps.split('\0').filter(p => /^\.operations\/(?:[0-9a-f]{2}\/)?[0-9a-f]+\.json$/.test(p));
        if (opPaths.length) await this._indexLegacyOperationsAt(authorityHead, opPaths);
        this._setReceiptMeta('indexed_head', authorityHead);
        return;
      }
      this._getReceiptStmts().clearReceipts.run();
      this._getReceiptStmts().delMeta.run('indexed_head');
    }
    await this._indexTrailersInRange(authorityHead);
    await this._indexLegacyOperationsAt(authorityHead, null);
    this._setReceiptMeta('indexed_head', authorityHead);
  }
  async _lookupOperationReceipt(authorityHead, operationId) {
    await this._syncReceiptIndex(authorityHead);
    const row = this._getReceiptStmts().getReceipt.get(operationId);
    if (!row) return null;
    const receipt = JSON.parse(row.receipt_json);
    let commitId = row.commit_id;
    if (!commitId) {
      const legacy = await this._operationReceipt(authorityHead, operationId);
      if (legacy) {
        commitId = (await git(this.authorityDir, ['log', '-1', '--format=%H', authorityHead, '--', legacy.path])).trim();
      } else {
        commitId = authorityHead;
      }
      if (commitId) this._getReceiptStmts().updateCommit.run(commitId, operationId);
    }
    return { receipt, commitId };
  }
  async _operation(directory, { botId, operationId, digest, kind, id }, build) {
    return this._authority(async () => {
      const authorityHead = await this._head();
      const stored = await this._lookupOperationReceipt(authorityHead, operationId);
      if (stored) {
        const { receipt, commitId } = stored;
        if (receipt.digest !== digest) throw fail('OPERATION_CONFLICT', `operationId reused with different input: ${operationId}`);
        return this._receipt(directory, receipt, commitId, true);
      }
      const base = directory ? await this._assertBaseline(directory, authorityHead) : authorityHead;
      this._rawSync();
      const { file, text, extraFiles = [], message, status = 'normal', result } = await build(base, authorityHead);
      const receipt = { botId, operationId, digest, kind, id, status,
        ...(result === undefined ? {} : { result }) };
      const fileMap = new Map([[file, text], ...extraFiles]);
      if (/[\r\n]/.test(String(operationId))) throw fail('INVALID_ID', 'operationId must be single-line text');
      const subject = (message || `${botId} ${operationId}: ${kind} ${id}`).replace(/\r\n/g, '\n').trim();
      const receiptJson = JSON.stringify(receipt);
      const commitMsg = `${subject}\n\nOperation-Id: ${operationId}\nOperation-Receipt: ${receiptJson}`;
      const commitId = await this._commit(fileMap, commitMsg, botId, authorityHead);
      this._recordOperationReceipt({ commitId, receipt, receiptJson });
      this._setReceiptMeta('indexed_head', commitId);
      return this._receipt(directory, receipt, commitId, false);
    });
  }
  /**
   * Legacy read-only lookup for `.operations/<hash>.json` receipts (fanned-out or flat) at `rev`.
   */
  async _operationReceipt(rev, operationId) {
    if (this.flatReceipts === undefined) {
      const listing = await git(this.authorityDir, ['ls-tree', '--name-only', '-z', rev, '.operations/']).catch(() => '');
      this.flatReceipts = listing.split('\0').some(name => /^\.operations\/[0-9a-f]{64}\.json$/.test(name));
    }
    for (const path of this.flatReceipts ? [operationPath(operationId), flatOperationPath(operationId)] : [operationPath(operationId)]) {
      const text = await this._show(this.authorityDir, rev, path);
      if (text) return { path, text };
    }
    return null;
  }
  /**
   * One commit that moves every flat `.operations/<hash>.json` receipt into its fan-out directory.
   * Blobs are reused, history is kept, replays keep working; running it again is a no-op.
   */
  async shardOperationReceipts() {
    await this.init();
    return this._authority(async () => {
      const head = await this._head();
      const listing = await git(this.authorityDir, ['ls-tree', '-z', head, '.operations/']).catch(() => '');
      const flat = listing.split('\0').map(line => /^100644 blob ([0-9a-f]{40,64})\t\.operations\/([0-9a-f]{64})\.json$/.exec(line)).filter(Boolean);
      if (!flat.length) { this.flatReceipts = false; return { moved: 0, head }; }
      const index = join(this.authorityDir, '.git', `lmem-index-${randomUUID()}`);
      const env = { GIT_INDEX_FILE: index, GIT_AUTHOR_NAME: 'shared-gitmem', GIT_AUTHOR_EMAIL: 'memory@local.invalid',
        GIT_COMMITTER_NAME: 'SharedGitMem', GIT_COMMITTER_EMAIL: 'memory@local.invalid' };
      try {
        await git(this.authorityDir, ['read-tree', head], { env });
        const zero = '0'.repeat(flat[0][1].length);
        // --index-info records: mode 0 removes the flat path, the second record adds the same blob at its new path.
        const moves = flat.map(([, oid, h]) =>
          `0 ${zero}\t.operations/${h}.json\x00` + `100644 blob ${oid}\t.operations/${h.slice(0, 2)}/${h.slice(2)}.json\x00`).join('');
        await git(this.authorityDir, ['update-index', '-z', '--index-info'], { input: moves, env });
        const tree = (await git(this.authorityDir, ['write-tree'], { env })).trim();
        const commit = (await git(this.authorityDir, ['commit-tree', tree, '-p', head],
          { input: `Fan out ${flat.length} operation receipts\n`, env })).trim();
        await git(this.authorityDir, ['update-ref', 'refs/heads/main', commit, head]);
        await this._materialize(commit);
        this.flatReceipts = false;
        if (this._getReceiptMeta('indexed_head') === head) this._setReceiptMeta('indexed_head', commit);
        return { moved: flat.length, head: commit };
      } finally { await rm(index, { force: true }); await rm(index + '.lock', { force: true }); }
    });
  }
  writeEntry(input) { return this._track(async () => {
    const { botId, content } = input;
    const level = normalizeLevel(input.level ?? 'L1');
    if (typeof content !== 'string') throw fail('INVALID_CONTENT', 'Entry content must be text');
    const operationId = input.operationId ?? randomUUID(); opaqueId(operationId, 'operationId');
    const id = input.id ?? `e-${hash(`${botId}\0${operationId}`).slice(0, 24)}`;
    const refs = input.refs === undefined ? null : normalizeRefs(input.refs);
    const metadataKeys = ['entryKind', 'reason', 'createdAt', 'previousText', 'newText'];
    const metadata = Object.fromEntries(metadataKeys.filter(key => input[key] !== undefined).map(key => [key, input[key]]));
    const digest = hash(canonical({ kind: 'entry', botId, id: input.id ?? null, level, title: input.title ?? null, content, refs, baseRev: input.baseRev ?? null,
      ...(Object.keys(metadata).length ? { metadata } : {}) }));
    return this._withBot(botId, directory => this._operation(directory, { botId, operationId, digest, kind: 'entry', id }, async (base, currentRev) => {
      const requestedBase = input.baseRev ?? base;
      // Resolve symbolic refs in the caller's workspace, preserving HEAD and
      // named-ref semantics. Accepted commit objects may exist only at authority.
      const baselineCommit = /^[a-f0-9]{40}$/i.test(requestedBase) ? requestedBase.toLowerCase() : await this._revision(directory ?? this.authorityDir, requestedBase);
      const baseRev = (baselineCommit === base || baselineCommit === currentRev)
        ? baselineCommit
        : await this._revision(this.authorityDir, baselineCommit);
      const file = entryPath(id);
      const currentText = await this._show(this.authorityDir, currentRev, file);
      const baselineText = baseRev === currentRev ? currentText : await this._show(this.authorityDir, baseRev, file);
      const current = currentText ? parse(currentText) : null;
      const unverifiedRefs = (refs ?? current?.refs ?? []).filter(ref => ref.startsWith('src:') && !this.authorityRaw.prepare('SELECT 1 FROM sources WHERE sourceId=?').get(ref.slice(4)));
      const retainedMetadata = Object.fromEntries(metadataKeys.filter(key => current?.[key] !== undefined).map(key => [key, current[key]]));
      const proposed = { id, level, title: input.title ?? current?.title ?? id, content, refs: refs ?? current?.refs ?? [], updatedBy: botId, operationId, baseRev,
        ...retainedMetadata, ...metadata,
        ...(unverifiedRefs.length ? { unverifiedRefs } : {}) };
      let entry = { ...proposed, status: 'normal' };
      const sameBody = current && ['level', 'title', 'content', 'refs', ...metadataKeys].every(key => canonical(current[key]) === canonical(proposed[key]));
      if (currentText !== baselineText && currentText !== null && !sameBody) {
        const variants = current.variants ?? [current];
        const candidate = proposed;
        const all = [...variants, candidate];
        const unique = [...new Map(all.map(v => [hash(canonical(v)), v])).values()];
        entry = { ...proposed, status: 'unreconciled', refs: [...new Set(unique.flatMap(v => v.refs))], variants: unique,
          content: unique.map((v, i) => `### 未协调版本 ${i + 1} · ${v.updatedBy} · ${v.level}\n\n${v.content}`).join('\n\n') };
      }
      // Persist this entry's last change, not an unrelated repository HEAD
      // (for example a newly registered bot). Retried callers must receive the
      // same prior note version even after other files or this note change.
      const previousRev = currentText === null ? null
        : (await git(this.authorityDir, ['log', '-1', '--format=%H', currentRev, '--', file])).trim();
      return { file, text: serialize(entry), status: entry.status,
        result: { previousRev } };
    }), { requireWorkspace: false });
  }); }
  writeBotEntry({ botId, operationId = randomUUID(), content }) { return this._track(async () => {
    if (typeof content !== 'string') throw fail('INVALID_CONTENT', 'Bot entry content must be text');
    opaqueId(operationId, 'operationId');
    const digest = hash(canonical({ kind: 'bot', botId, content }));
    return this._withBot(botId, directory => this._operation(directory, { botId, operationId, digest, kind: 'bot', id: botId }, async () =>
      ({ file: botPath(botId), text: content })), { requireWorkspace: false });
  }); }
  async lookupSelfCanvasOperation({ botId, operationId, command }) {
    identity(botId, 'botId'); opaqueId(operationId, 'operationId');
    if (command === undefined) throw fail('COMMAND_REQUIRED', 'A normalized command is required for canvas operation lookup');
    await this.init();
    const digest = hash(canonical({ kind: 'self-canvas-command', botId, command }));
    return this._authority(async () => {
      const authorityHead = await this._head();
      const stored = await this._lookupOperationReceipt(authorityHead, operationId);
      if (!stored) return null;
      const { receipt, commitId } = stored;
      if (receipt.kind !== 'self-canvas' || receipt.botId !== botId || receipt.digest !== digest)
        throw fail('OPERATION_CONFLICT', `operationId reused with different input: ${operationId}`);
      return { ...receipt, commitId, replayed: true };
    });
  }
  writeSelfCanvas({ botId, operationId = randomUUID(), content, message = '', extraEntries = [], baseRev: requestedBase, command, result }) { return this._track(async () => {
    if (typeof content !== 'string') throw fail('INVALID_CONTENT', 'TINA_SELF.md content must be text');
    opaqueId(operationId, 'operationId');
    const digest = command === undefined
      ? hash(canonical({ kind: 'self-canvas', botId, content, extraEntries }))
      : hash(canonical({ kind: 'self-canvas-command', botId, command }));
    return this._withBot(botId, directory => this._operation(directory, { botId, operationId, digest, kind: 'self-canvas', id: 'TINA_SELF.md' }, async (base, currentRev) => {
      // Compare the actual document read by the caller, not the whole repository
      // HEAD: other bots may commit unrelated notes without invalidating this patch.
      const targetBase = requestedBase ?? base;
      const normalizedBase = typeof targetBase === 'string' && /^[a-f0-9]{40}$/i.test(targetBase) ? targetBase.toLowerCase() : targetBase;
      const baseRev = (normalizedBase === base || normalizedBase === currentRev)
        ? normalizedBase
        : await this._revision(this.authorityDir, targetBase);
      const currentText = await this._show(this.authorityDir, currentRev, 'TINA_SELF.md');
      const baselineText = baseRev === currentRev ? currentText : await this._show(this.authorityDir, baseRev, 'TINA_SELF.md');
      if (currentText !== baselineText) {
        throw Object.assign(fail('SELF_CANVAS_CONFLICT', 'TINA_SELF.md changed after it was read; reread and apply the patch again'),
          { baseRev, currentRev });
      }
      const extraFiles = [];
      for (const item of extraEntries) {
        const eid = identity(item.id, 'entry id');
        const refs = normalizeRefs(item.refs ?? []);
        const unverifiedRefs = refs.filter(ref => ref.startsWith('src:') && !this.authorityRaw.prepare('SELECT 1 FROM sources WHERE sourceId=?').get(ref.slice(4)));
        const entryObj = {
          id: eid,
          level: normalizeLevel(item.level ?? 'L1'),
          entryKind: item.entryKind ?? 'memo',
          title: item.title ?? eid,
          content: item.content,
          ...(item.previousText !== undefined ? { previousText: item.previousText } : {}),
          ...(item.newText !== undefined ? { newText: item.newText } : {}),
          ...(item.reason ? { reason: item.reason } : {}),
          refs,
          updatedBy: botId,
          operationId,
          baseRev,
          status: 'normal',
          createdAt: item.createdAt ?? new Date().toISOString(),
          ...(unverifiedRefs.length ? { unverifiedRefs } : {}),
        };
        extraFiles.push([entryPath(eid), serialize(entryObj)]);
      }
      return {
        file: 'TINA_SELF.md',
        text: content,
        extraFiles,
        message: message || `${botId}: update TINA_SELF.md`,
        result,
      };
    }), { requireWorkspace: false });
  }); }
  async readSelfCanvas({ botId, rev = 'HEAD' } = {}) {
    await this.init();
    const read = async directory => {
      const dir = directory ?? this.authorityDir;
      const commitId = await this._revision(dir, rev ?? 'HEAD');
      const content = await this._show(dir, commitId, 'TINA_SELF.md');
      return { content, rev: commitId, exists: content !== null };
    };
    return botId ? this._withBot(botId, read, { requireWorkspace: false }) : read(this.authorityDir);
  }
  async readBotEntry({ targetBotId, rev = 'HEAD' }) {
    await this.init(); const commitId = await this._revision(this.authorityDir, rev);
    const content = await this._show(this.authorityDir, commitId, botPath(targetBotId));
    if (content === null) throw fail('ENTRY_NOT_FOUND', 'Bot entry not found');
    return { botId: targetBotId, content, rev: commitId };
  }
  async readEntry({ id, rev, botId } = {}) {
    await this.init();
    const read = async directory => {
      const dir = directory ?? this.authorityDir;
      const commitId = await this._revision(dir, rev ?? 'HEAD');
      const text = await this._show(dir, commitId, entryPath(id));
      if (text === null) throw fail('ENTRY_NOT_FOUND', `Entry not found: ${id}`);
      return { ...parse(text), rev: commitId };
    };
    return botId ? this._withBot(botId, read, { requireWorkspace: false }) : read(this.authorityDir);
  }
  async readRef({ ref, botId, rev, expand = false, depth = 1 }, visited = new Set()) {
    if (ref === 'guide' || ref === `doc:${guide}`) {
      await this.init();
      const read = async directory => {
        const dir = directory ?? this.authorityDir;
        const commit = await this._revision(dir, rev ?? 'HEAD');
        const content = await this._show(dir, commit, guide);
        if (content === null) throw fail('ENTRY_NOT_FOUND', 'Shared memory guide not found');
        return { kind: 'guide', ref: `doc:${guide}`, title: guide, content, rev: commit };
      };
      return botId ? this._withBot(botId, read, { requireWorkspace: false }) : read(this.authorityDir);
    }
    if (ref === 'self' || ref === 'TINA_SELF.md') {
      const selfDoc = await this.readSelfCanvas({ botId, rev });
      if (!selfDoc.exists) throw fail('ENTRY_NOT_FOUND', 'TINA_SELF.md not initialized yet');
      return { kind: 'self', ref: 'TINA_SELF.md', title: 'TINA_SELF.md', content: selfDoc.content, rev: selfDoc.rev };
    }
    if (ref.startsWith('src:')) return this.readSource(ref.slice(4));
    if (ref.startsWith('bot:')) return this.readBotEntry({ targetBotId: ref.slice(4), rev });
    if (ref.startsWith('note:')) return this.readEntry({ id: ref.slice(5), botId, rev });
    const match = /^(L[1-9]\d*):(.+)$/.exec(ref);
    if (!match) throw fail('INVALID_REF', 'Unknown memory reference');
    const entry = await this.readEntry({ id: match[2], botId, rev });
    if (entry.level !== match[1]) entry.movedFromLevel = match[1];
    if (expand && depth > 0 && !visited.has(entry.id)) {
      const next = new Set(visited).add(entry.id);
      entry.children = await Promise.all(entry.refs.map(child => this.readRef({ ref: child, botId, rev: entry.rev, expand, depth: depth - 1 }, next)));
    }
    return entry;
  }
  history({limit=50,rev='HEAD',entriesOnly=false}={}) {return this._track(async()=>{
    await this.init();if(!Number.isSafeInteger(limit)||limit<1||limit>1000)throw fail('INVALID_LIMIT','Invalid history limit');
    const commit=await this._revision(this.authorityDir,rev);
    const text=await git(this.authorityDir,['log',`-${limit}`,'--format=%H%x00%aI%x00%s',commit,...(entriesOnly?['--','entries/']:[])]);
    return text.trim().split('\n').filter(Boolean).map(line=>{const [rev,timestamp,subject]=line.split('\0');return {rev,timestamp,subject};});
  });}
  async botEntries({rev='HEAD'}={}) {
    await this.init();const commit=await this._revision(this.authorityDir,rev);
    const paths=(await git(this.authorityDir,['ls-tree','-r','-z','--name-only',commit,'--','bots/'])).split('\0');
    return Promise.all(paths.filter(path=>/^bots\/[^/]+\/记忆库\.md$/.test(path)).map(async path=>{
      const botId=decodeURIComponent(path.split('/')[1]);
      return {kind:'bot',botId,ref:`bot:${botId}`,rev:commit,content:await this._show(this.authorityDir,commit,path)};
    }));
  }
  async entries({ botId, rev } = {}) {
    await this.init();
    const read = async directory => {
      const dir = directory ?? this.authorityDir;
      const commit = await this._revision(dir, rev ?? 'HEAD');
      const paths = (await git(dir, ['ls-tree', '-r', '--name-only', commit, '--', 'entries/'])).trim().split('\n').filter(Boolean);
      const output = [];
      for (let at = 0; at < paths.length; at += 8) {
        output.push(...await Promise.all(paths.slice(at, at + 8).map(async path => ({ ...parse(await this._show(dir, commit, path)), rev: commit }))));
      }
      return output;
    };
    return botId ? this._withBot(botId, read, { requireWorkspace: false }) : read(this.authorityDir);
  }
  status(botId) { return this._track(() => this._withBot(botId, async directory => {
    const headCommit = await this._head(directory), entryFile = botPath(botId);
    if (await this._show(directory, headCommit, entryFile) === null) throw fail('ENTRY_NOT_FOUND', 'Bot entry not found');
    const paths = (await git(directory, ['ls-tree', '-r', '--name-only', headCommit, '--', 'entries/'])).trim().split('\n').filter(Boolean);
    return { headCommit, entryFile, sharedWriteVerified: true,
      sourceCount: this.raw.prepare('SELECT COUNT(*) AS n FROM sources').get().n, entryCount: paths.length,
      verificationScope: 'shared-gitmem-storage-contract', dirty: await this._dirty(directory) };
  })); }
  readGuide({ rev = 'HEAD' } = {}) { return this._track(async () => {
    await this.init(); const text = await this._show(this.authorityDir, rev, guide);
    if (text === null) throw fail('ENTRY_NOT_FOUND', 'Shared memory guide not found');
    return text;
  }); }
  rollbackWorkspace({ botId }) { return this._track(() => this._withBot(botId, async directory => {
    const head = await this._head(directory);
    await git(directory, ['reset', '--hard', head]);
    await git(directory, ['clean', '-fd']);
    return { botId, head };
  })); }
  close() {
    if (this.closing) return this.closing;
    this.accepting = false;
    this.closing = (async () => {
      for (const connection of this.connections.values()) clearInterval(connection.timer);
      this.connections.clear();
      while (this.pending.size) await Promise.allSettled([...this.pending]);
      await this.initializing?.catch(() => {});
      // A connect admitted before close may finish, but must not revive polling.
      for (const connection of this.connections.values()) clearInterval(connection.timer);
      this.connections.clear();
      const errors = [];
      for (const db of new Set([this.raw, this.authorityRaw, this.coordinator].filter(Boolean))) {
        try { db.close(); } catch (error) { errors.push(error); }
      }
      this.closed = true;
      if (errors.length) throw new AggregateError(errors, 'SharedGitMem handle cleanup failed');
    })();
    return this.closing;
  }
}
