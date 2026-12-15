#!/usr/bin/env node
import http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { TinaSelfMem } from './core.mjs';
import { TRUE_VALUES, parseHttpParams, encodeRemoteParams } from './api-schema.mjs';
function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) {
        req.destroy();
        reject(Object.assign(new Error('Payload too large'), { code: 'PAYLOAD_TOO_LARGE', status: 413 }));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) { resolveBody({}); return; }
      try { resolveBody(JSON.parse(raw)); }
      catch { reject(Object.assign(new Error('Invalid JSON body'), { code: 'INVALID_JSON', status: 400 })); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(payload));
}

export function isBearerAuthorized(authHeader, expectedToken) {
  const expected = String(expectedToken ?? '');
  if (!expected) return true;
  if (typeof authHeader !== 'string') return false;
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  if (!match) return false;
  const actualDigest = createHash('sha256').update(match[1], 'utf8').digest();
  const expectedDigest = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(actualDigest, expectedDigest);
}

export function isLoopbackHost(host) {
  const raw = String(host ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!raw) return false;
  if (raw === 'localhost' || raw === '::1' || raw === '0:0:0:0:0:0:0:1') return true;
  const ipv4 = raw.startsWith('::ffff:') ? raw.slice(7) : raw;
  return /^127\.(?:\d{1,3}\.){2}\d{1,3}$/.test(ipv4) && ipv4.split('.').every((n) => Number(n) <= 255);
}

function assertSafeBindHost(host, token, allowInsecureRemote) {
  if (token || allowInsecureRemote || isLoopbackHost(host)) return;
  throw Object.assign(
    new Error(
      `Refusing to bind tina-self-mem HTTP server to non-loopback host "${host}" without token; set TINA_SELF_MEM_TOKEN/--token or pass allowInsecureRemote: true (--allow-insecure-remote).`,
    ),
    { code: 'INSECURE_REMOTE_BIND' },
  );
}

export function createSelfMemHttpServer({
  mem,
  dataDir,
  authorityDir,
  deviceDir,
  maxSelfChars = 16000,
  sharedSourcesDb,
  ledgerMode,
  token = process.env.TINA_SELF_MEM_TOKEN || '',
  allowInsecureRemote = false,
  allowRollback = true,
  headersTimeout = 15_000,
  requestTimeout = 60_000,
  keepAliveTimeout = 15_000,
} = {}) {
  const ownsMem = !mem;
  const store = mem || new TinaSelfMem({
    ...(authorityDir && deviceDir
      ? { authorityDir: resolve(authorityDir), deviceDir: resolve(deviceDir) }
      : { dataDir: resolve(dataDir) }),
    maxSelfChars,
    sharedSourcesDb,
    ...(ledgerMode !== undefined ? { ledgerMode } : {}),
  });

  const server = http.createServer(async (req, res) => {
    try {
      if (token && !isBearerAuthorized(req.headers.authorization, token)) {
        sendJson(res, 401, { error: 'UNAUTHORIZED', message: 'Valid Bearer token required' });
        return;
      }

      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const sp = url.searchParams;
      const path = url.pathname;
      const systemBlockArgs = (defaults = {}) => parseHttpParams('getSystemBlock', { searchParams: sp, defaults });

      if (req.method === 'GET' && path === '/v1/health') {
        sendJson(res, 200, {
          ok: true,
          service: 'tina-self-mem',
          pid: process.pid,
          uptimeSec: Math.floor(process.uptime()),
        });
        return;
      }
      if (req.method === 'GET' && path === '/v1/stats') {
        sendJson(res, 200, await store.stats(parseHttpParams('stats', { searchParams: sp })));
        return;
      }
      if (req.method === 'GET' && (path === '/v1/self' || path === '/api/system-block')) {
        const defaults = path === '/api/system-block' ? { includeGuide: true, includeLedger: true } : {};
        sendJson(res, 200, await store.getSystemBlock(systemBlockArgs(defaults)));
        return;
      }
      if (req.method === 'GET' && (path === '/v1/tail' || path === '/api/tail-block')) {
        sendJson(res, 200, await store.getTailBlock(parseHttpParams('getTailBlock', { searchParams: sp })));
        return;
      }
      if ((path === '/v1/ledger' || path === '/api/ledger') && (req.method === 'GET' || req.method === 'POST')) {
        const body = req.method === 'POST' ? await readJsonBody(req) : {};
        const action = req.method === 'POST' ? String(body.action || body.mode || 'read').trim().toLowerCase() : 'read';
        if (action === 'read') {
          sendJson(res, 200, await store.readLedger(parseHttpParams('readLedger', { searchParams: sp, body })));
          return;
        }
        if (action === 'flush') {
          const parsed = parseHttpParams('readLedger', { searchParams: sp, body });
          sendJson(res, 200, await store.flushLedger({ agentId: parsed.agentId, force: Boolean(body.force) }));
          return;
        }
        if (!['replace', 'append', 'set'].includes(action)) {
          sendJson(res, 400, { error: 'INVALID_ACTION', message: 'action must be read, set, append, replace, or flush' });
          return;
        }
        const parsed = parseHttpParams('patchLedger', { searchParams: sp, body });
        sendJson(res, 200, await store.patchLedger({ ...parsed, mode: action }));
        return;
      }
      if (path === '/v1/ledger/flush' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const parsed = parseHttpParams('readLedger', { searchParams: sp, body });
        sendJson(res, 200, await store.flushLedger({ agentId: parsed.agentId, force: Boolean(body.force) }));
        return;
      }
      if (req.method === 'POST' && path === '/v1/self/refresh') {
        const parsed = parseHttpParams('refreshSession', { body: await readJsonBody(req) });
        sendJson(res, 200, await store.refreshSession(parsed.sessionId, parsed));
        return;
      }
      if (req.method === 'POST' && path === '/v1/self/patch') {
        sendJson(res, 200, await store.patchSelf(parseHttpParams('patchSelf', { body: await readJsonBody(req) })));
        return;
      }
      if (req.method === 'POST' && path === '/v1/sources') {
        const body = await readJsonBody(req, 16 * 1024 * 1024);
        if (Array.isArray(body.items)) {
          sendJson(res, 200, await store.ingestSources(parseHttpParams('ingestSources', { body }).items));
        } else {
          sendJson(res, 200, await store.ingestSource(parseHttpParams('ingestSource', { body })));
        }
        return;
      }
      if (req.method === 'POST' && path === '/v1/notes') {
        sendJson(res, 200, await store.addNote(parseHttpParams('addNote', { body: await readJsonBody(req) })));
        return;
      }
      if (req.method === 'POST' && path === '/v1/bookmarks') {
        sendJson(res, 200, await store.addBookmark(parseHttpParams('addBookmark', { body: await readJsonBody(req) })));
        return;
      }
      if (req.method === 'GET' && path === '/v1/search') {
        sendJson(res, 200, await store.search(parseHttpParams('search', { searchParams: sp })));
        return;
      }
      if (req.method === 'GET' && path === '/v1/timeline') {
        sendJson(res, 200, await store.timeline(parseHttpParams('timeline', { searchParams: sp })));
        return;
      }
      if (req.method === 'GET' && path === '/v1/recall-unpromoted') {
        sendJson(res, 200, await store.recallUnpromoted(parseHttpParams('recallUnpromoted', { searchParams: sp })));
        return;
      }
      if (req.method === 'GET' && path === '/v1/read') {
        const parsed = parseHttpParams('readRef', { searchParams: sp });
        const { ref, ...opts } = parsed;
        sendJson(res, 200, await store.readRef(ref, opts));
        return;
      }
      if (req.method === 'GET' && path === '/v1/history') {
        const { limit } = parseHttpParams('history', { searchParams: sp });
        sendJson(res, 200, { history: await store.history(limit) });
        return;
      }
      if (req.method === 'POST' && path === '/v1/rollback') {
        if (!allowRollback) {
          sendJson(res, 403, { error: 'ROLLBACK_DISABLED', message: 'Rollback endpoint is disabled on this server' });
          return;
        }
        const parsed = parseHttpParams('rollback', { body: await readJsonBody(req) });
        if (parsed?.confirm !== true) {
          sendJson(res, 400, {
            error: 'ROLLBACK_CONFIRM_REQUIRED',
            message: 'POST /v1/rollback requires explicit {"confirm": true} in request body',
          });
          return;
        }
        sendJson(res, 200, await store.rollback(parsed.commit, parsed));
        return;
      }

      sendJson(res, 404, { error: 'NOT_FOUND', message: `Unknown route: ${req.method} ${path}` });
    } catch (err) {
      const status = err.status || (err.code === 'NOT_FOUND' ? 404
        : ['SELF_MEMORY_FULL', 'SELF_CANVAS_CONFLICT', 'OPERATION_CONFLICT', 'LEDGER_FULL', 'LEDGER_REVISION_CONFLICT', 'LEDGER_SECTION_CONFLICT', 'ID_PAYLOAD_CONFLICT'].includes(err.code) ? 409
        : err.code === 'UNVERIFIED_SOURCE_REF' ? 422 : 400);
      sendJson(res, status, { error: err.code || 'BAD_REQUEST', message: err.message });
    }
  });
  server.headersTimeout = headersTimeout;
  server.requestTimeout = requestTimeout;
  server.keepAliveTimeout = keepAliveTimeout;

  return {
    server,
    mem: store,
    async listen(port = 8896, host = '127.0.0.1') {
      assertSafeBindHost(host, token, allowInsecureRemote);
      await new Promise((res, rej) => {
        const onError = (err) => { server.off('listening', onListening); rej(err); };
        const onListening = () => { server.off('error', onError); res(); };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, host);
      });
      const addr = server.address();
      const fmtHost = addr.family === 'IPv6' || addr.address.includes(':') ? `[${addr.address}]` : addr.address;
      return { host: addr.address, port: addr.port, url: `http://${fmtHost}:${addr.port}` };
    },
    async close() {
      if (server.listening) {
        server.closeAllConnections?.();
        await new Promise((res) => server.close(() => res()));
      }
      if (ownsMem) await store.close();
    },
  };
}

export class RemoteTinaSelfMemClient {
  constructor({ baseUrl, token = '' } = {}) {
    if (!baseUrl) throw new Error('baseUrl is required');
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.token = token;
  }

  async _req(method, path, body) {
    const headers = { accept: 'application/json' };
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await res.json();
    if (!res.ok) throw Object.assign(new Error(data.message || `HTTP ${res.status}`), { code: data.error || 'HTTP_ERROR' });
    return data;
  }

  async stats(args = {}) {
    const enc = encodeRemoteParams('stats', args);
    return await this._req(enc.method, enc.path);
  }
  async readSelfRaw() { return (await this._req('GET', '/v1/read?ref=TINA_SELF.md')).content; }
  async getSystemBlock(args = {}) {
    const enc = encodeRemoteParams('getSystemBlock', args);
    return await this._req(enc.method, enc.path);
  }
  async getTailBlock(args = {}) {
    const enc = encodeRemoteParams('getTailBlock', args);
    return await this._req(enc.method, enc.path);
  }
  async refreshSession(sessionId, opts = {}) {
    const enc = encodeRemoteParams('refreshSession', { sessionId, ...opts });
    return await this._req(enc.method, enc.path, enc.body);
  }
  async readLedger(args = {}) {
    const enc = encodeRemoteParams('readLedger', args);
    return await this._req(enc.method, enc.path);
  }
  async patchLedger(args = {}) {
    const enc = encodeRemoteParams('patchLedger', args);
    return await this._req(enc.method, enc.path, enc.body);
  }
  async flushLedger(args = {}) {
    return await this._req('POST', '/v1/ledger/flush', args);
  }
  async patchSelf(args = {}) {
    const enc = encodeRemoteParams('patchSelf', args);
    return await this._req(enc.method, enc.path, enc.body);
  }
  async ingestSource(args = {}) {
    const enc = encodeRemoteParams('ingestSource', args);
    return await this._req(enc.method, enc.path, enc.body);
  }
  async ingestSources(items = [], { maxBatchBytes = 1536 * 1024, maxBatchItems = 500 } = {}) {
    if (!Array.isArray(items)) throw Object.assign(new Error('items must be an array'), { code: 'INVALID_SOURCE' });
    if (!items.length) return { count: 0, inserted: 0, receipts: [] };
    const byteCap = Math.max(64 * 1024, Number(maxBatchBytes) || 1536 * 1024);
    const itemCap = Math.max(1, Math.min(1000, Number(maxBatchItems) || 500));
    const chunks = [];
    let current = [];
    let currentBytes = 16;
    for (const item of items) {
      const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + 2;
      if (current.length > 0 && (current.length >= itemCap || currentBytes + itemBytes > byteCap)) {
        chunks.push(current);
        current = [];
        currentBytes = 16;
      }
      current.push(item);
      currentBytes += itemBytes;
    }
    if (current.length) chunks.push(current);
    if (chunks.length === 1) {
      return await this._req('POST', '/v1/sources', { items: chunks[0] });
    }
    let count = 0;
    let inserted = 0;
    const receipts = [];
    for (const chunk of chunks) {
      const res = await this._req('POST', '/v1/sources', { items: chunk });
      count += Number(res.count || 0);
      inserted += Number(res.inserted || 0);
      if (Array.isArray(res.receipts)) receipts.push(...res.receipts);
    }
    return { count, inserted, receipts };
  }
  async addNote(args = {}) {
    const enc = encodeRemoteParams('addNote', args);
    return await this._req(enc.method, enc.path, enc.body);
  }
  async addBookmark(args = {}) {
    const enc = encodeRemoteParams('addBookmark', args);
    return await this._req(enc.method, enc.path, enc.body);
  }
  async search(args = {}) {
    const enc = encodeRemoteParams('search', args);
    return await this._req(enc.method, enc.path);
  }
  async timeline(args = {}) {
    const enc = encodeRemoteParams('timeline', { limit: 20, ...args });
    return await this._req(enc.method, enc.path);
  }
  async recallUnpromoted(args = {}) {
    const enc = encodeRemoteParams('recallUnpromoted', { limit: 15, scanLimit: 300, ...args });
    return await this._req(enc.method, enc.path);
  }
  async readRef(ref, opts = {}) {
    const enc = encodeRemoteParams('readRef', { ref, ...opts });
    return await this._req(enc.method, enc.path);
  }
  async history(limit = 20) {
    const enc = encodeRemoteParams('history', { limit });
    return (await this._req(enc.method, enc.path)).history;
  }
  async health() { return await this._req('GET', '/v1/health'); }
  async rollback(commit, opts = {}) {
    const enc = encodeRemoteParams('rollback', { commit, ...opts });
    return await this._req(enc.method, enc.path, enc.body);
  }
  async close() {}
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try { return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return resolve(process.argv[1]) === fileURLToPath(import.meta.url); }
})();
if (isMain) {
  const opt = (k) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : undefined; };
  const hasFlag = (k) => process.argv.includes(k);
  const envBool = (name) => TRUE_VALUES.has(String(process.env[name] || '').trim().toLowerCase());
  const dataDir = opt('--dir') || process.env.TINA_SELF_MEM_DIR || join(homedir(), '.tina-self-mem');
  const authorityDir = opt('--authority-dir') || process.env.TINA_AUTHORITY_DIR || '';
  const deviceDir = opt('--device-dir') || process.env.TINA_DEVICE_DIR || '';
  const token = opt('--token') || process.env.TINA_SELF_MEM_TOKEN || '';
  const port = Number(opt('--port') || process.env.TINA_SELF_MEM_PORT || 8896);
  const host = opt('--host') || process.env.TINA_SELF_MEM_HOST || '127.0.0.1';
  const allowInsecureRemote = hasFlag('--allow-insecure-remote') || envBool('TINA_SELF_MEM_ALLOW_INSECURE_REMOTE');
  const allowRollback = !(hasFlag('--disable-rollback') || envBool('TINA_SELF_MEM_DISABLE_ROLLBACK'));
  const sharedSourcesDb = hasFlag('--shared-sources') || envBool('TINA_SELF_MEM_SHARED_SOURCES');
  const ledgerMode = opt('--ledger-mode') || process.env.TINA_SELF_MEM_LEDGER_MODE || undefined;
  assertSafeBindHost(host, token, allowInsecureRemote);
  createSelfMemHttpServer({
    ...(authorityDir && deviceDir ? { authorityDir, deviceDir } : { dataDir }),
    sharedSourcesDb,
    ...(ledgerMode !== undefined ? { ledgerMode } : {}),
    token,
    allowInsecureRemote,
    allowRollback,
  }).listen(port, host).then((info) => {
    console.log(`[tina-self-mem] HTTP server listening on ${info.url} (dir=${resolve(authorityDir || dataDir)})`);
  });
}
