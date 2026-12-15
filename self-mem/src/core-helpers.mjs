import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isSqliteBusyError } from '../vendor/shared/src/gitmem-shared.mjs';
import { segmentForFts } from './text.mjs';

export const NOTE_HORIZONS = Object.freeze(['evergreen', 'daily', 'operational', 'ephemeral']);
export const NOTEBOOK_KINDS = Object.freeze(['daily', 'ops', 'watchlist']);
export const BOOKMARK_STATUSES = Object.freeze(['watching', 'promoted', 'dismissed']);

const HORIZON_TAG_GLOBAL_RE = /<!--\s*horizon:\s*(evergreen|daily|operational|ephemeral)\s*-->/gi;
const TAGS_COMMENT_GLOBAL_RE = /<!--\s*tags:\s*([^>]+?)\s*-->/gi;
const NOTEBOOK_TAG_GLOBAL_RE = /<!--\s*notebook:\s*(daily|ops|watchlist)\s*-->/gi;
const BOOKMARK_STATUS_GLOBAL_RE = /<!--\s*bookmark-status:\s*(watching|promoted|dismissed)\s*-->/gi;
const PROMOTED_TO_GLOBAL_RE = /<!--\s*promoted-to:\s*([^>]+?)\s*-->/gi;
const ENTRY_META_STRIP_RE = /<!--\s*(?:tags|horizon|notebook|bookmark-status|promoted-to):\s*[^>]*-->/gi;
const ISO_CURSOR_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i;

const HORIZON_INFER_RULES = [
  ['evergreen', /\bevergreen\b|brother-mandate|\brelationship\b|默契|长青|核心约定|\bconstitution\b|\bidentity\b|self-sustainment|\bcredentials\b|\bprivate\b/],
  ['operational', /\boperational\b|\bhandoff\b|交接|验收|\bverified\b|\baccepted\b|\bbenchmark\b|\baudit\b|审计|工单/],
  ['daily', /\bdaily\b|日常|随记|生活|小事|情绪|\bdiary\b|\blife\b/],
  ['ephemeral', /\bephemeral\b|临时|行情|盘面|\btransient\b|\bscratch\b/],
];

const DEFAULT_PRESET = fileURLToPath(new URL('../presets/TINA_SELF.default.md', import.meta.url));
const SHARED_PRESETS_DIR = fileURLToPath(new URL('../vendor/shared/docs/presets/', import.meta.url));
const SEED_FILE = 'SEED-TAIL-PROACTIVE-GITMEM.md';
const GUIDE_FILE = '记忆分层与升格说明书.md';
const LEDGER_ENTRY = '记忆库.md';
const DEFAULT_LEDGER_MAX_CHARS = 8000;
const DEFAULT_MIGRATION_BATCH_SIZE = 50000;

const HEADING_HINTS = new Map([
  ['identity', '我是谁'],
  ['partner', '默契'],
  ['projects', '主线'],
  ['footprints', '线索'],
]);

const fail = (code, message) => Object.assign(new Error(message), { code });
const sha256 = (text) => createHash('sha256').update(String(text)).digest('hex');
const charCount = (text) => Array.from(String(text || '')).length;
const sanitizeId = (raw) => String(raw || '').replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 96);
const oneLine = (text, max = 72) => {
  const arr = Array.from(String(text || '').replace(/\s+/g, ' ').trim());
  return arr.length > max ? `${arr.slice(0, max).join('')}…` : arr.join('');
};

export function parseCreatedAtMs(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : 0;
  const s = String(value ?? '').trim();
  if (!s) return 0;
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? Math.trunc(ms) : 0;
}

function parseIsoTimestamp(value, fieldName = 'beforeCreatedAt', errorCode = 'INVALID_CURSOR') {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string') throw fail(errorCode, `${fieldName} must be a valid ISO date string`);
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!ISO_CURSOR_RE.test(trimmed)) throw fail(errorCode, `${fieldName} must be a valid ISO date string`);
  const [year, month, day] = trimmed.slice(0, 10).split('-').map(Number);
  const maxDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (month < 1 || month > 12 || day < 1 || day > maxDay) {
    throw fail(errorCode, `${fieldName} must be a valid ISO date string`);
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) throw fail(errorCode, `${fieldName} must be a valid ISO date string`);
  return Math.trunc(ms);
}

function parsePositiveInt(value, { fallback = null, max = Infinity, field, code }) {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value === 'boolean' || (typeof value === 'string' && !value.trim())) {
    throw fail(code, `${field} must be a positive integer`);
  }
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(n) || n < 1) throw fail(code, `${field} must be a positive integer`);
  return Math.min(max, n);
}

function parseEnumString(value, allowed, field, code) {
  if (typeof value !== 'string') throw fail(code, `${field} must be a string`);
  const clean = value.trim().toLowerCase();
  if (!allowed.includes(clean)) {
    throw fail(code, `Invalid ${field} "${value}". Expected one of: ${allowed.join(', ')}`);
  }
  return clean;
}

function resolveTimeCursor({ beforeCreatedAt = null, beforeCreatedAtMs = null } = {}) {
  const isoMs = parseIsoTimestamp(beforeCreatedAt, 'beforeCreatedAt', 'INVALID_CURSOR');
  let explicitMs = null;
  if (beforeCreatedAtMs !== null && beforeCreatedAtMs !== undefined && beforeCreatedAtMs !== '') {
    if (typeof beforeCreatedAtMs === 'boolean' || (typeof beforeCreatedAtMs === 'string' && !beforeCreatedAtMs.trim())) {
      throw fail('INVALID_CURSOR', 'beforeCreatedAtMs must be a non-negative integer');
    }
    const n = typeof beforeCreatedAtMs === 'number' ? beforeCreatedAtMs : Number(beforeCreatedAtMs);
    if (!Number.isSafeInteger(n) || n < 0) {
      throw fail('INVALID_CURSOR', 'beforeCreatedAtMs must be a non-negative integer');
    }
    explicitMs = n;
  }
  if (isoMs !== null && explicitMs !== null && isoMs !== explicitMs) {
    throw fail('INVALID_CURSOR', 'beforeCreatedAt and beforeCreatedAtMs do not match');
  }
  return explicitMs ?? isoMs;
}

function safeCursorIso(rawCreatedAt, expectedMs) {
  if (!rawCreatedAt || typeof rawCreatedAt !== 'string') return null;
  try {
    return parseIsoTimestamp(rawCreatedAt, 'beforeCreatedAt', 'INVALID_CURSOR') === expectedMs ? rawCreatedAt : null;
  } catch {
    return null;
  }
}

function lastMetaComment(content, re, lower = true) {
  let last = null;
  for (const m of String(content ?? '').matchAll(re)) {
    const v = m[1].trim();
    if (v) last = lower ? v.toLowerCase() : v;
  }
  return last;
}

export const parseNoteHorizon = (content) => lastMetaComment(content, HORIZON_TAG_GLOBAL_RE);
export const parseBookmarkStatus = (content) => lastMetaComment(content, BOOKMARK_STATUS_GLOBAL_RE);
export const parsePromotedTo = (content) => lastMetaComment(content, PROMOTED_TO_GLOBAL_RE, false);
const parseNotebookTag = (content) => lastMetaComment(content, NOTEBOOK_TAG_GLOBAL_RE);
const stripEntryMeta = (content) => String(content ?? '').replace(ENTRY_META_STRIP_RE, '').replace(/\n{3,}/g, '\n\n').trim();

export function resolveNoteHorizon({ content = '', title = '', entryId = '' } = {}) {
  const explicit = parseNoteHorizon(content);
  if (explicit) return explicit;
  const rawTags = lastMetaComment(content, TAGS_COMMENT_GLOBAL_RE) || '';
  const tags = rawTags.split(',').map((t) => t.trim()).filter(Boolean);
  const hay = `${tags.join(' ')} ${String(title || '').toLowerCase()} ${String(entryId || '').toLowerCase()}`;
  for (const [horizon, re] of HORIZON_INFER_RULES) {
    if (re.test(hay)) return horizon;
  }
  return null;
}

export function resolveEntryNotebook({ entryKind = '', horizon = null, content = '', title = '', entryId = '' } = {}) {
  if (entryKind === 'bookmark') return 'watchlist';
  const explicitNotebook = parseNotebookTag(content);
  if (explicitNotebook) return explicitNotebook;
  const effectiveHorizon = horizon ?? parseNoteHorizon(content);
  if (effectiveHorizon === 'evergreen' || effectiveHorizon === 'daily') return 'daily';
  if (effectiveHorizon === 'operational' || effectiveHorizon === 'ephemeral') return 'ops';
  if (entryKind === 'self-revision') return 'daily';
  if (entryKind === 'evicted-self') return 'ops';
  const inferred = resolveNoteHorizon({ content, title, entryId });
  return inferred === 'evergreen' || inferred === 'daily' ? 'daily' : 'ops';
}

function inspectEntryMeta({ entryId = '', entryKind = '', title = '', content = '' }, precomputedHorizon) {
  const horizon = precomputedHorizon !== undefined
    ? precomputedHorizon
    : resolveNoteHorizon({ content, title, entryId });
  const notebook = resolveEntryNotebook({ entryKind, horizon, content, title, entryId });
  const isBookmark = entryKind === 'bookmark' || notebook === 'watchlist';
  return {
    horizon,
    notebook,
    isBookmark,
    bookmarkStatus: isBookmark ? parseBookmarkStatus(content) : null,
    promotedTo: isBookmark ? parsePromotedTo(content) : null,
    cleanBody: stripEntryMeta(content),
  };
}

function resolveCreatedAtIso(createdAt) {
  if (createdAt === null || createdAt === undefined || (typeof createdAt === 'string' && !createdAt.trim())) {
    return new Date().toISOString();
  }
  if (createdAt instanceof Date && Number.isFinite(createdAt.getTime())) return createdAt.toISOString();
  if (typeof createdAt === 'string' && Number.isFinite(Date.parse(createdAt))) return createdAt;
  throw fail('INVALID_CREATED_AT', 'createdAt must be a valid ISO date string');
}

function normalizeHorizonFilter(horizon) {
  if (horizon === null || horizon === undefined || horizon === '') return null;
  const cleaned = (Array.isArray(horizon) ? horizon : String(horizon).split(','))
    .map((v) => String(v ?? '').trim().toLowerCase())
    .filter(Boolean);
  if (!cleaned.length) return null;
  for (const h of cleaned) {
    if (!NOTE_HORIZONS.includes(h)) {
      throw fail('INVALID_HORIZON', `Invalid horizon "${h}". Expected one of: ${NOTE_HORIZONS.join(', ')}`);
    }
  }
  return new Set(cleaned);
}

const normalizeText = (value) => {
  const clean = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const safe = clean.replace(/[\\/\x00-\x1f]/g, '_');
  return safe === '.' || safe === '..' ? '' : safe.slice(0, 128);
};

export const computeRevision = (text) => sha256(String(text ?? '')).slice(0, 16);

const entryNameArg = (value, fallback = LEDGER_ENTRY) => {
  const name = String(value ?? '').trim() || fallback;
  if (name === '.' || name === '..' || /[\\/\x00-\x1f]/.test(name) || Array.from(name).length > 128) {
    throw fail('INVALID_ENTRY', 'Invalid bot entry name');
  }
  return name;
};

const normalizeRev = (value) => {
  const rev = String(value ?? 'HEAD').trim() || 'HEAD';
  if (rev.startsWith('-') || rev.length > 200 || /[\x00-\x20\x7f]/.test(rev)) {
    throw fail('INVALID_REV', 'Invalid revision');
  }
  return rev;
};

const botRelPath = (agentId, entryName = LEDGER_ENTRY) => `bots/${encodeURIComponent(agentId)}/${entryName}`;

const GIT_ASYNC_MAX_BUFFER = 8 * 1024 * 1024;
const GIT_ASYNC_TIMEOUT_MS = 15_000;

function parseGitLogLines(stdout) {
  if (typeof stdout !== 'string' || !stdout.trim()) return [];
  return stdout.trim().split('\n').filter(Boolean).map((line) => {
    const [fullCommit, commit, date, author, subject] = line.split('\t');
    return { fullCommit, commit, date, author, subject };
  });
}

function execGitAsync(authorityDir, args, { timeout = GIT_ASYNC_TIMEOUT_MS } = {}) {
  return new Promise((resolveOut) => {
    execFile(
      'git',
      ['-c', 'core.quotepath=false', ...args],
      {
        cwd: authorityDir,
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: GIT_ASYNC_MAX_BUFFER,
        timeout,
      },
      (err, stdout) => {
        resolveOut({ ok: !err, stdout: typeof stdout === 'string' ? stdout : '' });
      },
    );
  });
}

export async function gitShowFileAsync(authorityDir, relPath, rev = 'HEAD') {
  const target = `${normalizeRev(rev)}:${relPath}`;
  const res = await execGitAsync(authorityDir, ['show', target]);
  return res.ok ? res.stdout : null;
}

const isEntryRelPath = (relPath) => typeof relPath === 'string' && relPath.startsWith('entries/') && relPath.endsWith('.md');

function entryIdFromRelPath(relPath) {
  const raw = relPath.slice('entries/'.length, -3);
  try { return decodeURIComponent(raw); } catch { return raw; }
}

function parseGitEntryMarkdown(text) {
  if (typeof text !== 'string') return null;
  const end = text.indexOf('\n---\n', 4);
  if (!text.startsWith('---\n') || end < 0) return null;
  try {
    return { ...JSON.parse(text.slice(4, end)), content: text.slice(end + 5) };
  } catch {
    return null;
  }
}

function gitCatFileBatchAsync(authorityDir, specs, { timeout = GIT_ASYNC_TIMEOUT_MS } = {}) {
  if (!specs.length) return Promise.resolve({ ok: true, items: [] });
  return new Promise((resolveOut) => {
    const child = spawn(
      'git',
      ['-c', 'core.quotepath=false', '-C', authorityDir, 'cat-file', '--batch'],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    const outChunks = [];
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveOut(val);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finish({ ok: false, items: [] });
    }, timeout);
    timer.unref?.();
    child.stdout.on('data', (chunk) => outChunks.push(chunk));
    child.stderr.resume();
    child.on('error', () => finish({ ok: false, items: [] }));
    child.on('close', (code) => {
      if (code !== 0) { finish({ ok: false, items: [] }); return; }
      const buf = Buffer.concat(outChunks);
      const items = [];
      let pos = 0;
      while (pos < buf.length && items.length < specs.length) {
        const nl = buf.indexOf(0x0a, pos);
        if (nl < 0) { finish({ ok: false, items: [] }); return; }
        const header = buf.subarray(pos, nl).toString('utf8');
        pos = nl + 1;
        if (header.endsWith(' missing')) {
          items.push({ ok: false, oid: null, text: null });
          continue;
        }
        const m = /^([0-9a-f]{40,64}) (\S+) (\d+)$/.exec(header);
        if (!m) { finish({ ok: false, items: [] }); return; }
        const size = Number(m[3]);
        if (pos + size > buf.length) { finish({ ok: false, items: [] }); return; }
        const text = buf.subarray(pos, pos + size).toString('utf8');
        pos += size + (buf[pos + size] === 0x0a ? 1 : 0);
        items.push({ ok: true, oid: m[1], type: m[2], text });
      }
      finish({ ok: items.length === specs.length, items });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(`${specs.join('\n')}\n`, 'utf8');
  });
}
const GIT_LOG_CACHE_MAX = 256;
const gitLogCache = new Map();
const gitLastHeadByDir = new Map();
let gitLogCacheHits = 0;
let gitLogCacheMisses = 0;

async function resolveGitHeadFast(authorityDir) {
  const gitDir = join(authorityDir, '.git');
  try {
    const headRaw = (await readFile(join(gitDir, 'HEAD'), 'utf8')).trim();
    if (/^[0-9a-f]{40,64}$/i.test(headRaw)) return headRaw;
    if (headRaw.startsWith('ref:')) {
      const refRel = headRaw.slice(4).trim();
      if (refRel && !refRel.includes('..')) {
        try {
          const refHash = (await readFile(join(gitDir, refRel), 'utf8')).trim();
          if (/^[0-9a-f]{40,64}$/i.test(refHash)) return refHash;
        } catch {
          const packed = await readFile(join(gitDir, 'packed-refs'), 'utf8');
          for (const line of packed.split('\n')) {
            if (!line || line[0] === '#' || line[0] === '^') continue;
            const sp = line.indexOf(' ');
            if (sp > 0 && line.slice(sp + 1).trim() === refRel) {
              const cand = line.slice(0, sp).trim();
              if (/^[0-9a-f]{40,64}$/i.test(cand)) return cand;
            }
          }
        }
      }
    }
  } catch {
    // Fall back to git rev-parse if .git layout is non-standard (e.g. gitfile worktree)
  }
  const res = await execGitAsync(authorityDir, ['rev-parse', '--verify', 'HEAD']);
  return res.ok ? res.stdout.trim() : '';
}

export function getGitLogCacheStats() {
  return { size: gitLogCache.size, hits: gitLogCacheHits, misses: gitLogCacheMisses, max: GIT_LOG_CACHE_MAX };
}

export function clearGitLogCache() {
  gitLogCache.clear();
  gitLastHeadByDir.clear();
  gitLogCacheHits = 0;
  gitLogCacheMisses = 0;
}

export async function gitLogFileAsync(authorityDir, relPath, limit = 20) {
  const normDir = resolve(authorityDir);
  const head = await resolveGitHeadFast(normDir);
  if (head) {
    const prevHead = gitLastHeadByDir.get(normDir);
    if (prevHead && prevHead !== head) {
      const dirPrefix = `${normDir}\0`;
      for (const k of gitLogCache.keys()) {
        if (k.startsWith(dirPrefix)) gitLogCache.delete(k);
      }
    }
    gitLastHeadByDir.set(normDir, head);
    const key = `${normDir}\0${head}\0${relPath}\0${limit}`;
    const cached = gitLogCache.get(key);
    if (cached !== undefined) {
      gitLogCacheHits++;
      gitLogCache.delete(key);
      gitLogCache.set(key, cached);
      return cached.map((item) => ({ ...item }));
    }
    gitLogCacheMisses++;
    const res = await execGitAsync(
      authorityDir,
      ['log', `-n${limit}`, '--format=%H\t%h\t%aI\t%an\t%s', '--', relPath],
    );
    if (!res.ok) return [];
    const parsed = parseGitLogLines(res.stdout);
    gitLogCache.set(key, parsed);
    while (gitLogCache.size > GIT_LOG_CACHE_MAX) {
      const oldest = gitLogCache.keys().next().value;
      if (oldest === undefined) break;
      gitLogCache.delete(oldest);
    }
    return parsed.map((item) => ({ ...item }));
  }
  gitLogCacheMisses++;
  const res = await execGitAsync(
    authorityDir,
    ['log', `-n${limit}`, '--format=%H\t%h\t%aI\t%an\t%s', '--', relPath],
  );
  return res.ok ? parseGitLogLines(res.stdout) : [];
}
function gitShowFile(authorityDir, relPath, rev = 'HEAD') {
  const res = spawnSync(
    'git',
    ['-c', 'core.quotepath=false', 'show', `${normalizeRev(rev)}:${relPath}`],
    { cwd: authorityDir, encoding: 'utf8', windowsHide: true, maxBuffer: GIT_ASYNC_MAX_BUFFER }
  );
  return res.status === 0 && typeof res.stdout === 'string' ? res.stdout : null;
}

function gitLogFile(authorityDir, relPath, limit = 20) {
  const res = spawnSync(
    'git',
    ['-c', 'core.quotepath=false', 'log', `-n${limit}`, '--format=%H\t%h\t%aI\t%an\t%s', '--', relPath],
    { cwd: authorityDir, encoding: 'utf8', windowsHide: true, maxBuffer: GIT_ASYNC_MAX_BUFFER }
  );
  return res.status === 0 ? parseGitLogLines(res.stdout) : [];
}


function sliceLines1Based(content, { startLine, endLine, tailLines } = {}) {
  const text = String(content ?? '').replace(/\r\n/g, '\n');
  const lines = text === '' ? [] : (text.endsWith('\n') ? text.slice(0, -1).split('\n') : text.split('\n'));
  const totalLines = lines.length;
  if (startLine === undefined && endLine === undefined && tailLines === undefined) {
    return { sliced: false, content: text, totalLines };
  }
  if (tailLines !== undefined && tailLines !== null && tailLines !== '') {
    const n = Number(tailLines);
    if (!Number.isSafeInteger(n) || n < 1) throw fail('INVALID_LINE_RANGE', 'tailLines must be a positive integer');
    if (totalLines === 0) return { sliced: true, content: '', totalLines: 0, startLine: 1, endLine: 0 };
    const s = Math.max(1, totalLines - n + 1);
    return { sliced: true, content: lines.slice(s - 1).join('\n'), totalLines, startLine: s, endLine: totalLines };
  }
  const s = startLine === undefined || startLine === null || startLine === '' ? 1 : Number(startLine);
  const e = endLine === undefined || endLine === null || endLine === '' ? Math.max(1, totalLines) : Number(endLine);
  if (!Number.isSafeInteger(s) || s < 1) throw fail('INVALID_LINE_RANGE', 'startLine must be an integer >= 1');
  if (!Number.isSafeInteger(e) || e < s) throw fail('INVALID_LINE_RANGE', 'endLine must be an integer >= startLine');
  if (totalLines === 0 || s > totalLines) {
    return { sliced: true, content: '', totalLines, startLine: s, endLine: Math.min(e, totalLines) };
  }
  const clampedEnd = Math.min(e, totalLines);
  return {
    sliced: true,
    content: lines.slice(s - 1, clampedEnd).join('\n'),
    totalLines,
    startLine: s,
    endLine: clampedEnd,
  };
}

/**
 * Section-addressed ledger edit: replace the body under the heading named `section`
 * (any level, matched by its text), create the section at the end when it is missing,
 * or remove it when `text` is empty. Only the changed section travels in the tool call.
 */
function setMarkdownSection(base, section, text, docLabel = '文档') {
  const name = String(section ?? '').trim().replace(/^#+\s*/, '');
  if (!name) throw fail('SECTION_REQUIRED', 'set 需要 section（标题文字）');
  const body = String(base ?? '').replace(/\r\n/g, '\n');
  const lines = body === '' ? [] : body.replace(/\n+$/, '').split('\n');
  const wanted = name.toLowerCase();
  let start = -1;
  let level = 2;
  for (let i = 0; i < lines.length; i++) {
    const m = /^(#{1,6})\s+(.+?)\s*$/.exec(lines[i]);
    if (m && m[2].toLowerCase() === wanted) {
      if (start >= 0) throw fail('AMBIGUOUS_MATCH', `${docLabel}里有多个同名标题「${name}」；请先改名或整篇替换。`);
      start = i;
      level = m[1].length;
    }
  }
  const content = String(text ?? '').replace(/\r\n/g, '\n').replace(/^\n+|\s+$/g, '');
  if (start < 0) {
    if (!content) return body;
    const head = lines.join('\n').replace(/\s+$/, '');
    return `${head ? `${head}\n\n` : ''}## ${name}\n${content}\n`;
  }
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const m = /^(#{1,6})\s+/.exec(lines[i]);
    if (m && m[1].length <= level) { end = i; break; }
  }
  const before = lines.slice(0, start);
  const after = lines.slice(end);
  const block = content ? [lines[start], ...content.split('\n'), ...(after.length ? [''] : [])] : [];
  while (!content && before.length && before.at(-1).trim() === '' && (!after.length || after[0].trim() === '')) before.pop();
  const out = [...before, ...block, ...after].join('\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+|\s+$/g, '');
  return out ? `${out}\n` : '';
}


const LEDGER_GUIDE = Object.freeze([
  '## 记忆库使用指南（简明）',
  '- 共同画布：`TINA_SELF.md` 是跨窗口共用的自我与记忆画布；需要最新全文时用 `mem_read`（传 `TINA_SELF.md`），修订用 `self_memory_patch`。',
  '- 检索：`mem_search` 在本端已同步的一手原话与备忘中检索，返回可直接调阅的 `[src:...]` / `[note:...]`。',
  '- 调阅：`mem_read` 支持 `src:...`、`note:...`、`TINA_SELF.md`、`ref:guide`（分层与升格说明书）、`ref:seed`（种子）与 `bot:<agentId>`（某窗口小账本）。',
  '- 小账本：`mem_ledger` 读写本窗口的 `bots/<agentId>/记忆库.md`（action=read/replace/append），每次修订都会进入 Git 历史；`expectedRevision` 可避免覆盖并发修改。',
  '- 长期归档：无需常驻画布的长篇细节用 `mem_note` 写入共同归档库。',
  '完整分层与升格说明：`mem_read` 传 `ref:guide`。',
].join('\n'));

export { segmentForFts };

function extractRefs(text) {
  const withoutInlineCode = String(text || '').replace(/`[^`]*`/g, ' ');
  return [...new Set(withoutInlineCode.match(/\b(?:src|note|L[1-9]\d*):[a-zA-Z0-9][a-zA-Z0-9_.:-]*/g) || [])];
}


const TRUE_ENV_VALUES = new Set(['1', 'true', 'yes', 'on']);

function resolveEnvBool(value, envName) {
  if (typeof value === 'boolean') return value;
  if (value !== undefined && value !== null) return Boolean(value);
  return TRUE_ENV_VALUES.has(String(process.env[envName] ?? '').trim().toLowerCase());
}

export function slimSourceOriginal({ kind, role, content, derivedFrom, original } = {}) {
  if (!original || typeof original !== 'object') return original;
  const cloned = structuredClone(original);
  const text = String(content ?? '');
  if (
    kind === 'context'
    && cloned.item
    && typeof cloned.item === 'object'
    && (cloned.item.type === 'function_call_output' || role === 'function_call_output')
    && typeof cloned.item.output === 'string'
    && cloned.item.output === text
  ) {
    const rawOutput = cloned.item.output;
    delete cloned.item.output;
    cloned.item.outputDigest = sha256(rawOutput);
    cloned.item.outputChars = rawOutput.length;
    return cloned;
  }
  if (kind === 'event' && typeof cloned.text === 'string' && cloned.text === text) {
    const rawText = cloned.text;
    delete cloned.text;
    cloned.textDigest = sha256(rawText);
    cloned.textChars = rawText.length;
    return cloned;
  }
  if (
    kind === 'handoff'
    && Array.isArray(cloned.refs)
    && Array.isArray(derivedFrom)
    && cloned.refs.length === derivedFrom.length
    && cloned.refs.every((ref, idx) => ref === derivedFrom[idx])
  ) {
    const refsCount = cloned.refs.length;
    delete cloned.refs;
    cloned.refsCount = refsCount;
    return cloned;
  }
  return cloned;
}

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function beginImmediateWithRetry(db, { maxAttempts = 6, baseDelayMs = 50, maxDelayMs = 1000 } = {}) {
  const attempts = Math.max(1, Number(maxAttempts) || 1);
  for (let attempt = 1; ; attempt++) {
    try {
      db.exec('BEGIN IMMEDIATE');
      return;
    } catch (err) {
      if (!isSqliteBusyError(err) || attempt >= attempts) throw err;
      const delay = Math.min(maxDelayMs, baseDelayMs * (2 ** (attempt - 1))) + Math.floor(Math.random() * 40);
      await sleepMs(delay);
    }
  }
}


export {
  TAGS_COMMENT_GLOBAL_RE,
  DEFAULT_PRESET,
  SHARED_PRESETS_DIR,
  SEED_FILE,
  GUIDE_FILE,
  LEDGER_ENTRY,
  DEFAULT_LEDGER_MAX_CHARS,
  DEFAULT_MIGRATION_BATCH_SIZE,
  HEADING_HINTS,
  LEDGER_GUIDE,
  fail,
  sha256,
  charCount,
  sanitizeId,
  oneLine,
  parseIsoTimestamp,
  parsePositiveInt,
  parseEnumString,
  resolveTimeCursor,
  safeCursorIso,
  stripEntryMeta,
  inspectEntryMeta,
  resolveCreatedAtIso,
  normalizeHorizonFilter,
  normalizeText,
  entryNameArg,
  normalizeRev,
  botRelPath,
  execGitAsync,
  isEntryRelPath,
  entryIdFromRelPath,
  parseGitEntryMarkdown,
  gitCatFileBatchAsync,
  resolveGitHeadFast,
  gitShowFile,
  gitLogFile,
  sliceLines1Based,
  setMarkdownSection,
  extractRefs,
  resolveEnvBool,
  beginImmediateWithRetry,
};
