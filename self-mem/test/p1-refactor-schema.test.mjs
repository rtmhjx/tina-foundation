import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, normalize, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  SELF_MEM_API,
  buildToolSchema,
  encodeRemoteParams,
  parseHttpParams,
} from '../src/api-schema.mjs';
import * as indexMod from '../src/index.mjs';
import * as coreMod from '../src/core.mjs';
import * as botMod from '../src/cortico-bot.mjs';
import * as toolsMod from '../src/tools.mjs';
import * as httpMod from '../src/http-server.mjs';

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC_DIR = join(ROOT_DIR, 'src');

function lineCount(filePath) {
  const text = readFileSync(filePath, 'utf8');
  return text.endsWith('\n') ? text.split('\n').length - 1 : text.split('\n').length;
}

test('P1-10 api-schema: drives v1/v2 tool schemas, HTTP parsing, and RemoteTinaSelfMemClient encoding consistently', async () => {
  const dummyMem = {};
  const tk1 = toolsMod.createSelfMemToolkit(dummyMem, { agentId: 'test-agent' });
  const tk2 = toolsMod.createSelfMemToolkitV2(dummyMem, { agentId: 'test-agent' });

  // v1 & v2 tool parameter schemas come directly from buildToolSchema
  for (const decl of tk1.declarations) {
    assert.deepEqual(decl.parameters, buildToolSchema(decl.name, { surface: 'v1' }));
  }
  for (const decl of tk2.declarations) {
    assert.deepEqual(decl.parameters, buildToolSchema(decl.name, { surface: 'v2' }));
  }

  // v2 total schema char budget <= 4000
  const v2SchemaChars = JSON.stringify(
    tk2.declarations.map(({ name, description, parameters }) => ({ name, description, parameters })),
  ).length;
  assert.ok(v2SchemaChars <= 4000, `v2 schema chars ${v2SchemaChars} exceeded 4000`);

  // GET round-trip: search
  const encSearch = encodeRemoteParams('search', {
    query: 'alpha beta',
    scope: 'talk',
    channel: 'cortico',
    agentId: 'tina-main',
    horizon: ['evergreen', 'daily'],
    excludeAutomation: true,
    includeDismissed: true,
    limit: 7,
  });
  assert.equal(encSearch.method, 'GET');
  const searchUrl = new URL(`http://127.0.0.1${encSearch.path}`);
  assert.equal(searchUrl.pathname, '/v1/search');
  assert.equal(searchUrl.searchParams.get('q'), 'alpha beta');
  const parsedSearch = parseHttpParams('search', { searchParams: searchUrl.searchParams });
  assert.equal(parsedSearch.query, 'alpha beta');
  assert.equal(parsedSearch.scope, 'talk');
  assert.equal(parsedSearch.channel, 'cortico');
  assert.equal(parsedSearch.agentId, 'tina-main');
  assert.equal(parsedSearch.horizon, 'evergreen,daily');
  assert.equal(parsedSearch.excludeAutomation, true);
  assert.equal(parsedSearch.includeDismissed, true);
  assert.equal(parsedSearch.limit, 7);

  // GET query alias: ?query=... works alongside ?q=...
  const parsedAlias = parseHttpParams('search', { searchParams: new URLSearchParams('query=alias-hit&limit=5') });
  assert.equal(parsedAlias.query, 'alias-hit');
  assert.equal(parsedAlias.limit, 5);

  // GET round-trip: timeline
  const encTimeline = encodeRemoteParams('timeline', {
    notebook: 'daily',
    includeSources: true,
    includeNotes: false,
    excludeAutomation: true,
    since: '2026-12-01T00:00:00Z',
    limit: 15,
  });
  const timelineUrl = new URL(`http://127.0.0.1${encTimeline.path}`);
  const parsedTimeline = parseHttpParams('timeline', { searchParams: timelineUrl.searchParams });
  assert.equal(parsedTimeline.notebook, 'daily');
  assert.equal(parsedTimeline.includeSources, true);
  assert.equal(parsedTimeline.includeNotes, false);
  assert.equal(parsedTimeline.excludeAutomation, true);
  assert.equal(parsedTimeline.since, '2026-12-01T00:00:00Z');
  assert.equal(parsedTimeline.limit, 15);

  // GET round-trip: readRef
  const encRead = encodeRemoteParams('readRef', {
    ref: 'note:demo-1',
    includeNeighbors: 4,
    fullNeighbors: true,
    startLine: 2,
    endLine: 10,
    rev: 'HEAD',
  });
  const readUrl = new URL(`http://127.0.0.1${encRead.path}`);
  const parsedRead = parseHttpParams('readRef', { searchParams: readUrl.searchParams });
  assert.equal(parsedRead.ref, 'note:demo-1');
  assert.equal(parsedRead.includeNeighbors, 4);
  assert.equal(parsedRead.fullNeighbors, true);
  assert.equal(parsedRead.startLine, 2);
  assert.equal(parsedRead.endLine, 10);

  // POST round-trip: addNote
  const encNote = encodeRemoteParams('addNote', {
    noteId: 'n-1',
    title: 'Spec',
    content: 'Body',
    append: true,
    section: 'Details',
    horizon: 'evergreen',
    tags: ['p1'],
  });
  assert.equal(encNote.method, 'POST');
  assert.equal(encNote.path, '/v1/notes');
  const parsedNote = parseHttpParams('addNote', { body: encNote.body });
  assert.equal(parsedNote.noteId, 'n-1');
  assert.equal(parsedNote.append, true);
  assert.equal(parsedNote.section, 'Details');
  assert.deepEqual(parsedNote.tags, ['p1']);

  // End-to-end HTTP server <-> RemoteTinaSelfMemClient smoke check
  const dir = mkdtempSync(join(tmpdir(), 'selfmem-p110-http-'));
  const srv = httpMod.createSelfMemHttpServer({ dataDir: dir });
  try {
    const { url } = await srv.listen(0, '127.0.0.1');
    const client = new httpMod.RemoteTinaSelfMemClient({ baseUrl: url });
    const noteRes = await client.addNote({
      noteId: 'schema-roundtrip',
      title: 'Schema Roundtrip',
      content: 'Single source parameter roundtrip check.',
      horizon: 'operational',
      tags: ['schema'],
    });
    assert.equal(noteRes.ref, 'note:schema-roundtrip');
    const searchRes = await client.search({ query: 'Single source parameter', scope: 'notes', limit: 5 });
    assert.ok(searchRes.hits.some((h) => h.ref === 'note:schema-roundtrip'));
    const readRes = await client.readRef('note:schema-roundtrip', { startLine: 1, endLine: 3 });
    assert.equal(readRes.ref, 'note:schema-roundtrip');
    assert.equal(readRes.sliced, true);
    // Regression: POST /v1/ledger with action=read must honor body agentId & line slice
    await client.patchLedger({ agentId: 'bot-ledger-post', mode: 'replace', newText: 'L1\nL2\nL3\nL4\nL5' });
    const postReadRes = await fetch(`${url}/v1/ledger`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'read', agentId: 'bot-ledger-post', startLine: 2, endLine: 4 }),
    });
    assert.equal(postReadRes.status, 200);
    const postReadBody = await postReadRes.json();
    assert.equal(postReadBody.agentId, 'bot-ledger-post');
    assert.equal(postReadBody.exists, true);
    assert.equal(postReadBody.content, 'L2\nL3\nL4');
    assert.equal(postReadBody.sliced, true);
    // Regression: empty body.agentId falls back to query agentId on bodyOrQuery fields
    const parsedFallback = parseHttpParams('patchLedger', {
      searchParams: new URLSearchParams('agentId=q-agent'),
      body: { action: 'set', agentId: '' },
    });
    assert.equal(parsedFallback.agentId, 'q-agent');
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-10 api-schema: adding one field in registry automatically propagates to tool schema, HTTP parse, and remote encode', () => {
  const extendedRegistry = {
    ...SELF_MEM_API,
    search: {
      ...SELF_MEM_API.search,
      params: {
        ...SELF_MEM_API.search.params,
        minConfidence: {
          type: 'integer',
          default: 0,
          v1: '可选：最低置信度阈值（0-100）。',
          v2: '最低置信度。',
          v1Extra: { minimum: 0, maximum: 100 },
        },
        strictMatch: {
          type: 'boolean',
          default: false,
          v1: '是否启用严格匹配。',
          v2: '严格匹配。',
        },
      },
    },
    addNote: {
      ...SELF_MEM_API.addNote,
      params: {
        ...SELF_MEM_API.addNote.params,
        priority: {
          type: 'enum',
          values: ['low', 'normal', 'high'],
          default: 'normal',
          v1: '备忘优先级。',
          v2: '优先级。',
        },
      },
    },
  };

  // 1. Tool JSON schemas (v1 & v2) automatically include new params
  const v1Search = buildToolSchema('mem_search', { surface: 'v1', registry: extendedRegistry });
  const v2Search = buildToolSchema('mem_search', { surface: 'v2', registry: extendedRegistry });
  assert.equal(v1Search.properties.minConfidence.type, 'integer');
  assert.equal(v1Search.properties.minConfidence.minimum, 0);
  assert.equal(v1Search.properties.minConfidence.maximum, 100);
  assert.equal(v2Search.properties.minConfidence.type, 'integer');
  assert.equal(v1Search.properties.strictMatch.type, 'boolean');
  assert.equal(v2Search.properties.strictMatch.type, 'boolean');

  const v1Note = buildToolSchema('mem_note', { surface: 'v1', registry: extendedRegistry });
  const v2Note = buildToolSchema('mem_note', { surface: 'v2', registry: extendedRegistry });
  assert.deepEqual(v1Note.properties.priority.enum, ['low', 'normal', 'high']);
  assert.deepEqual(v2Note.properties.priority.enum, ['low', 'normal', 'high']);

  // 2. Remote client encoding automatically encodes new GET & POST params
  const encGet = encodeRemoteParams('search', { query: 'test', minConfidence: 85, strictMatch: true }, { registry: extendedRegistry });
  const qs = new URL(`http://127.0.0.1${encGet.path}`).searchParams;
  assert.equal(qs.get('minConfidence'), '85');
  assert.equal(qs.get('strictMatch'), 'true');

  const encPost = encodeRemoteParams('addNote', { title: 'T', content: 'C', priority: 'high' }, { registry: extendedRegistry });
  assert.equal(encPost.body.priority, 'high');

  // 3. HTTP server parsing automatically decodes new GET & POST params with types & defaults
  const parsedGet = parseHttpParams('search', { searchParams: qs }, extendedRegistry);
  assert.equal(parsedGet.minConfidence, 85);
  assert.equal(parsedGet.strictMatch, true);
  const parsedGetDefaults = parseHttpParams('search', { searchParams: new URLSearchParams('q=test') }, extendedRegistry);
  assert.equal(parsedGetDefaults.minConfidence, 0);
  assert.equal(parsedGetDefaults.strictMatch, false);

  const parsedPost = parseHttpParams('addNote', { body: encPost.body }, extendedRegistry);
  assert.equal(parsedPost.priority, 'high');
  const parsedPostDefault = parseHttpParams('addNote', { body: { title: 'T', content: 'C' } }, extendedRegistry);
  assert.equal(parsedPostDefault.priority, 'normal');
});

test('P1-10 refactor: all public exports, prototype hooks, and standalone import outside host repo stay 100% intact', async () => {
  assert.deepEqual(Object.keys(indexMod).sort(), [
    'BOOKMARK_STATUSES', 'NOTEBOOK_KINDS', 'NOTE_HORIZONS', 'RemoteTinaSelfMemClient',
    'TinaSelfMem', 'TinaSelfMemPersona', 'clearGitLogCache', 'collectSessionLogs',
    'createCorticoSelfMemFacet', 'createSelfMemHttpServer', 'createSelfMemToolkit',
    'createSelfMemToolkitV2', 'createTinaSelfMemBot', 'default', 'getGitLogCacheStats',
    'gitLogFileAsync', 'gitShowFileAsync', 'isBearerAuthorized', 'isLoopbackHost',
    'parseBookmarkStatus', 'parseCreatedAtMs', 'parseNoteHorizon', 'parsePromotedTo',
    'parseTranscriptLine', 'resolveEntryNotebook', 'resolveNoteHorizon', 'segmentForFts',
    'slimSourceOriginal', 'startMcpStdioServer',
  ]);

  assert.deepEqual(Object.keys(coreMod).sort(), [
    'BOOKMARK_STATUSES', 'NOTEBOOK_KINDS', 'NOTE_HORIZONS', 'TinaSelfMem',
    'clearGitLogCache', 'computeRevision', 'getGitLogCacheStats', 'gitLogFileAsync',
    'gitShowFileAsync', 'parseBookmarkStatus', 'parseCreatedAtMs', 'parseNoteHorizon',
    'parsePromotedTo', 'resolveEntryNotebook', 'resolveNoteHorizon', 'segmentForFts',
    'slimSourceOriginal',
  ]);

  assert.deepEqual(Object.keys(botMod).sort(), [
    'COODOCK_REPLY_ACTIONS', 'OUTWARD_REPLY_TOOLS', 'TinaSelfMemPersona',
    'classifyReplyReceipt', 'collapseSystemEntries', 'createTinaSelfMemBot', 'default',
    'excerptText', 'extractOutwardReplyFromCall', 'formatHandoffEntry', 'formatHandoffLine',
    'isAutomationNoise', 'isDshRuntimeBoilerplate', 'isPetTouchOnlyLine',
    'isPollutedAssistantRecord', 'textOf', 'tinaContextConfigGroup',
  ]);

  assert.deepEqual(Object.keys(toolsMod).sort(), [
    'MEM_LIST_DEFAULT_MAX_CHARS', 'MEM_LIST_MAX_CHARS_CAP', 'MEM_READ_CONTENT_PAGE_CHARS',
    'MEM_READ_PAGE_CHARS', 'MEM_SEARCH_DEFAULT_MAX_CHARS', 'MEM_SEARCH_MAX_CHARS_CAP',
    'createSelfMemToolkit', 'createSelfMemToolkitV2', 'enforceSearchCharBudget',
    'projectSearchHit',
  ]);

  assert.deepEqual(Object.keys(httpMod).sort(), [
    'RemoteTinaSelfMemClient', 'createSelfMemHttpServer', 'isBearerAuthorized', 'isLoopbackHost',
  ]);

  // Critical spy/internal hooks on TinaSelfMem prototype & instance
  for (const method of [
    '_syncDerivedIndex', '_updateDerivedIndex', '_hasLegacyFtsTable', '_resolveShortSourceId',
    '_ensureCreatedAtMs', '_getSyncStmts', '_applyEntryUpsert', '_applyEntryDelete',
    '_syncEntriesForHead', '_recentPulse', '_verifyRefs', '_lexicalSearch',
    'backfillRecallLanes', 'rebuildRecallLanes', 'compactIndex', 'ingestSource', 'ingestSources',
    'readSelfRaw', 'patchSelf', 'getSystemBlock', 'getTailBlock', 'refreshSession',
    'readLedger', 'updateLedger', 'patchLedger', 'addNote', 'addBookmark',
    'search', 'timeline', 'recallUnpromoted', 'readRef', 'history', 'rollback', 'stats', 'close',
  ]) {
    assert.equal(typeof coreMod.TinaSelfMem.prototype[method], 'function', `missing prototype method ${method}`);
  }

  const dataDir = mkdtempSync(join(tmpdir(), 'selfmem-p110-inst-'));
  const mem = new coreMod.TinaSelfMem({ dataDir });
  try {
    assert.ok(mem.indexDb);
    assert.ok(mem._recall);
    assert.ok(mem.shared);
    assert.ok(mem.recallOptions);
  } finally {
    await mem.close();
    rmSync(dataDir, { recursive: true, force: true });
  }

  // Standalone import outside host repository
  const stageDir = mkdtempSync(join(tmpdir(), 'selfmem-p110-standalone-'));
  try {
    for (const item of ['package.json', 'src', 'presets', 'vendor']) {
      cpSync(join(ROOT_DIR, item), join(stageDir, item), { recursive: true });
    }
    const script = `
      const mods = ['src/index.mjs', 'src/core.mjs', 'src/cortico-bot.mjs', 'src/tools.mjs', 'src/http-server.mjs', 'src/api-schema.mjs'];
      for (const m of mods) {
        const ns = await import(${JSON.stringify(pathToFileURL(stageDir).href)} + '/' + m);
        if (!Object.keys(ns).length) throw new Error('Empty exports: ' + m);
      }
      console.log('STANDALONE_OK');
    `;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: stageDir,
      encoding: 'utf8',
    });
    assert.match(out, /STANDALONE_OK/);
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
});

test('P1-10 refactor: line-count gates and strict DAG (zero circular imports) across src/*.mjs', () => {
  const coreLines = lineCount(join(SRC_DIR, 'core.mjs'));
  assert.ok(coreLines < 400, `src/core.mjs has ${coreLines} lines (must be < 400)`);

  for (const name of ['capture.mjs', 'handoff.mjs', 'handoff-nav.mjs', 'persona.mjs', 'persona-config.mjs']) {
    const n = lineCount(join(SRC_DIR, name));
    assert.ok(n < 500, `src/${name} has ${n} lines (must be < 500)`);
  }

  const botLines = lineCount(join(SRC_DIR, 'cortico-bot.mjs'));
  assert.ok(botLines < 60, `src/cortico-bot.mjs has ${botLines} lines (must be < 60)`);

  // Build static import/export graph over src/*.mjs
  const files = readdirSync(SRC_DIR).filter((f) => f.endsWith('.mjs')).sort();
  const graph = new Map();
  for (const f of files) {
    const txt = readFileSync(join(SRC_DIR, f), 'utf8');
    const deps = new Set();
    for (const m of txt.matchAll(/(?:import|export)\s+[^'"]*?from\s+['"](\.[^'"]+)['"]/g)) {
      const target = normalize(join(dirname(f), m[1]));
      if (files.includes(target)) deps.add(target);
    }
    for (const m of txt.matchAll(/import\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g)) {
      const target = normalize(join(dirname(f), m[1]));
      if (files.includes(target)) deps.add(target);
    }
    graph.set(f, [...deps].sort());
  }

  // api-schema.mjs must be completely standalone (zero internal deps)
  assert.deepEqual(graph.get('api-schema.mjs'), []);

  // Cycle detection via 3-color DFS
  const color = new Map();
  const cycles = [];
  function dfs(node, stack) {
    color.set(node, 1);
    for (const next of graph.get(node) || []) {
      const c = color.get(next) || 0;
      if (c === 1) {
        cycles.push([...stack.slice(stack.indexOf(next)), next]);
      } else if (c === 0) {
        dfs(next, [...stack, next]);
      }
    }
    color.set(node, 2);
  }
  for (const f of files) {
    if (!color.get(f)) dfs(f, [f]);
  }
  assert.deepEqual(cycles, [], `Circular dependencies detected: ${JSON.stringify(cycles)}`);
});