/**
 * Single source of truth for TinaSelfMem operation & tool parameters.
 * Drives v1/v2 model tool JSON Schemas, HTTP route decoding, and RemoteTinaSelfMemClient encoding.
 */

export const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);
export const FALSE_VALUES = new Set(['0', 'false', 'no', 'off']);
export const HORIZON_ENUM = ['evergreen', 'daily', 'operational', 'ephemeral'];

const TOOL_TO_OP = Object.freeze({
  self_memory_patch: 'patchSelf',
  mem_search: 'search',
  mem_ledger: 'patchLedger',
  mem_read: 'readRef',
  mem_note: 'addNote',
  mem_recall_unpromoted: 'recallUnpromoted',
  mem_bookmark: 'addBookmark',
  mem_timeline: 'timeline',
});

export const SELF_MEM_API = Object.freeze({
  patchSelf: {
    method: 'POST', path: '/v1/self/patch', passthroughBody: true,
    tools: { v1: { name: 'self_memory_patch', required: ['action', 'reason'] }, v2: { name: 'self_memory_patch', required: ['action', 'reason'] } },
    params: {
      action: { type: 'enum', values: ['promote', 'rewrite', 'evict'], v1: 'promote=写入画布；rewrite=用 newText 替换 oldText（底层自动保存演进前后的历史）；evict=将 oldText 收进冷库（可留简短路标）。', v2: true },
      heading: { type: 'string', v1: 'promote 时可选：放入哪个标题下（匹配已有标题，若无则自动新建 ## 标题；留空则追加在画布末尾）。标题结构由你自由决定。', v2: 'promote 时放在哪个标题下（没有则新建）。' },
      oldText: { type: 'string', v1: 'rewrite 或 evict 时必填：画布中待替换或收起的原句（传 "*" 可重排整张画布）。', v2: 'rewrite / evict 的原句（"*"=整张画布）。' },
      newText: { type: 'string', v1: 'promote 或 rewrite 时必填：写入的新内容（既可以是明确结论，也可以是带 [src:...] / [note:...] 线头的模糊印象）。', v2: 'promote / rewrite 的新内容。' },
      leavePointer: { type: 'string', v1: 'evict 时可选：收进冷库后在画布原处留下的一句简短路标（自动附上 [note:...]）。', v2: 'evict 后留在原处的一句路标。' },
      sourceRef: { type: 'string', v1: '可选：关联的一手原话或备忘引用号（如 src:xxx 或 note:xxx）。', v2: '依据的引用号。' },
      reason: { type: 'string', v1: '简述这次记入、改写或收起的缘由。', v2: '为什么改。' },
      agentId: { type: 'string' },
      operationId: { type: 'string' },
    },
  },
  search: {
    method: 'GET', path: '/v1/search', keepEmptyQuery: ['q'],
    tools: { v1: { name: 'mem_search' }, v2: { name: 'mem_search' } },
    params: {
      query: { type: 'string', queryKey: 'q', queryAliases: ['q', 'query'], default: '', emptyAs: '', v1: '检索词或短语；留空则返回最近的记录。', v2: '检索词或短语；留空按时间浏览。' },
      scope: { type: 'enum', values: ['all', 'notes', 'talk', 'work', 'archive'], default: 'all', v1: 'all=备忘+对话+少量工具调用（默认）；notes=仅备忘与演进卡；talk=仅说过的话；work=仅工具调用、工具输出与后台事件（查“当时跑了什么/输出是什么”）；archive=导入旧档、工作区文档与交接脉络。', v2: 'all=备忘+对话+少量工具调用（默认）；notes=备忘；talk=说过的话；work=工具调用/输出/后台事件；archive=导入旧档、文档、交接脉络。' },
      since: { type: 'string', default: null, v2: '起始时间（ISO，含）。' },
      until: { type: 'string', default: null, v2: '结束时间（ISO，含）。' },
      channel: { type: 'string', default: null, v1: '可选：按来源通道筛选原话（如 coodock、cortico、codex、dsh）。', v2: '按来源通道筛选。' },
      agentId: { type: 'string', default: null, v1: '可选：只看某个窗口/Agent 的记录（默认所有窗口）。', v2: '只看某个窗口/Agent。' },
      unreferenced: { type: 'boolean', v2: '只要还没被任何备忘或画布引用的原话（交接前回捞漏网的小事）。' },
      status: { type: 'enum', values: ['open', 'done', 'dropped', 'any'], v2: '仅对待办类备忘：按状态筛选（默认不含 dropped）。' },
      horizon: { type: 'enum', values: HORIZON_ENUM, default: null, csvArray: true, v1: '可选：仅对 notes 生效，按时效分层过滤。' },
      excludeHorizon: { type: 'string', default: null, csvArray: true },
      excludeAutomation: { type: 'boolean', default: false, encodeTrueOnly: true, v1: '可选：scope=work 时排除后台自动化事件（默认 false）。' },
      includeDismissed: { type: 'boolean', default: false, encodeTrueOnly: true, v1: '可选：仅对 notes 生效，是否包含已忽略（dismissed）的随手便签（默认 false）。' },
      includeReasoning: { type: 'boolean', default: false, strictOneTrue: true },
      retrieval: { type: 'string', default: 'auto' },
      legacyScope: { type: 'string', emptyAs: null, keepNullIfMissing: true },
      entryKind: { type: 'string', default: null },
      excludeKind: { type: 'string', default: null },
      limit: { type: 'integer', default: 12, v1: '返回条数（1-50，默认 12）。', v2: '条数（1-50，默认 12）。' },
      cursor: { type: 'string', v2: '上一页回执的 nextCursor。' },
      compact: { type: 'boolean', v1: '紧凑投影（默认 true）。false 时返回完整字段与完整引用号。' },
      maxChars: { type: 'integer', v1Extra: { minimum: 200, maximum: 24000 }, v1: '回执字符硬预算（默认 6000，上限 24000）；超出时按相关度截尾并给出 omitted。', v2: '回执字符预算（默认 6000，上限 16000）。' },
    },
  },
  timeline: {
    method: 'GET', path: '/v1/timeline',
    tools: { v1: { name: 'mem_timeline' } },
    params: {
      notebook: { type: 'enum', values: ['all', 'daily', 'ops', 'watchlist'], default: 'all', v1: '目标记事本视图：all=全路合流（默认）；daily=日常与关系本；ops=工程与行情本；watchlist=随手便签本。' },
      includeSources: { type: 'boolean', default: true, v1: '是否包含 L0 一手原话/事件（默认 true；notebook=watchlist 时忽略）。' },
      includeNotes: { type: 'boolean', default: true, v1: '是否包含 L1 备忘/演进卡/便签（默认 true）。' },
      excludeAutomation: { type: 'boolean', default: null, nullableBool: true, v1: '是否排除后台自动化与系统事件（默认 daily=true，ops/all=false）。' },
      bookmarkStatus: { type: 'enum', values: ['watching', 'promoted', 'dismissed', 'all'], default: 'watching', v1: '对 watchlist 条目的状态筛选（默认 watching，传 all 看全部状态）。' },
      includeUndated: { type: 'boolean', default: false, boolOrRaw: true, v1: '是否包含缺少时间戳的历史旧档（默认 false）。' },
      maxScanSources: { type: 'integer' },
      since: { type: 'string', default: null, v1: '可选：起始 ISO 时间戳（含）。' },
      until: { type: 'string', default: null, v1: '可选：结束 ISO 时间戳（含）。' },
      cursor: { type: 'string', v1: '可选：向前翻页，传上一页回执里的 nextCursor。' },
      beforeCreatedAt: { type: 'string', default: null },
      beforeCreatedAtMs: { type: 'integer', default: null },
      beforeRef: { type: 'string', default: null },
      agentId: { type: 'string', default: null, v1: '可选：按窗口/Agent ID 筛选。' },
      channel: { type: 'string', default: null, v1: '可选：按 L0 来源通道筛选。' },
      limit: { type: 'integer', v1: '返回条数（1-100，默认 20）。' },
      maxChars: { type: 'integer', v1Extra: { minimum: 200, maximum: 16000 }, v1: '回执字符硬预算（默认 6000，上限 16000）。' },
    },
  },
  recallUnpromoted: {
    method: 'GET', path: '/v1/recall-unpromoted',
    tools: { v1: { name: 'mem_recall_unpromoted' } },
    params: {
      limit: { type: 'integer', v1: '最多返回条数（1-100，默认 15）。' },
      scanLimit: { type: 'integer', v1: '向最近原话底库回扫的记录上限（1-2000，默认 300）。' },
      channel: { type: 'string', default: null, v1: '可选：按来源通道筛选（如 cortico、coodock-voice-asr）。' },
      agentId: { type: 'string', default: null, v1: '可选：按窗口/Agent ID 筛选。' },
      excludeAutomation: { type: 'boolean', default: true, v1: '是否排除后台自动化/daemon/工具流水噪声（默认 true）。' },
      cursor: { type: 'string', v1: '可选：向前翻页，传上一页回执里的 nextCursor。' },
      beforeCreatedAt: { type: 'string', default: null },
      beforeRowid: { type: 'integer', default: null },
      beforeCreatedAtMs: { type: 'integer', default: null },
      maxChars: { type: 'integer', v1Extra: { minimum: 200, maximum: 16000 }, v1: '回执字符硬预算（默认 6000，上限 16000）。' },
    },
  },
  readRef: {
    method: 'GET', path: '/v1/read', keepEmptyQuery: ['ref'],
    tools: { v1: { name: 'mem_read', required: ['ref'] }, v2: { name: 'mem_read', required: ['ref'] } },
    params: {
      ref: { type: 'string', default: '', emptyAs: '', v1: '引用标识，如 src:xxx、note:xxx、TINA_SELF.md、ref:guide（分层与升格说明书）、ref:seed（种子）或 bot:<agentId>（该窗口的 bots/<agentId>/记忆库.md）。', v2: '引用号；检索结果里的短引用号可直接用。' },
      around: { type: 'integer', v2: '读 src 时每侧展开几条相邻消息（0-40，默认 3）。' },
      includeNeighbors: { type: 'integer', default: 3, v1: '读取 src:... 时一并展开同会话前后相邻、有内容的消息条数（每侧 0-40，默认 3；想完整重温一段对话现场时可调大）。' },
      fullNeighbors: { type: 'boolean', default: true, optBoolEncode: true, v1: '读取 src:... 时 neighbors 是否返回全文（默认 false，每条压缩至 <=240 字）。' },
      includeReasoning: { type: 'boolean', default: true, defaultTrueUnlessZeroFalse: true, v1: '读取 src:... 时是否附上当时保存的 reasoning（默认 false）。' },
      includeOriginal: { type: 'boolean', default: true, optBoolEncode: true, v1: '读取 src:... 时是否返回重型 original 原始壳与 meta（默认 false，审计时才需要）。' },
      startLine: { type: 'integer', v1Extra: { minimum: 1 }, v1: '读取 note:/bot:/TINA_SELF.md 时可选：1-based 起始行号。' },
      endLine: { type: 'integer', v1Extra: { minimum: 1 }, v1: '读取 note:/bot:/TINA_SELF.md 时可选：1-based 结束行号（含）。' },
      tailLines: { type: 'integer' },
      includeAllRevisions: { type: 'boolean', default: true, optBoolEncode: true, v1: '读取 note:... 时是否返回全量历史 revisions（默认 false，仅返最近 3 条短记录）。' },
      offset: { type: 'integer', v1Extra: { minimum: 0 }, v1: '正文字符偏移量（默认 0）：接续读取上一页回执给出的 nextOffset。', v2: '正文字符偏移，续读用。' },
      lines: { type: 'string', v2: '只读某些行，如 "20-60" 或 "-30"（末 30 行）。' },
      rev: { type: 'string', default: 'HEAD', v1: '可选：查看指定历史 Git commit 时的版本（默认 HEAD）。', v2: '读某个历史版本（Git commit）。' },
      detail: { type: 'enum', values: ['text', 'reasoning', 'audit'], v2: 'text=正文（默认）；reasoning=附当时的推理；audit=附原始壳、meta 与完整修订史。' },
    },
  },
  addNote: {
    method: 'POST', path: '/v1/notes', passthroughBody: true,
    tools: { v1: { name: 'mem_note' }, v2: { name: 'mem_note' } },
    params: {
      id: { type: 'string', v2: '已有卡片的 ID；不给则新建。' },
      noteId: { type: 'string', v1: '可选：固定备忘 ID 以在同一卡片上演进新版本（旧版本保留在 revisions 中）。' },
      title: { type: 'string', v1: '备忘标题（append 或 section 修订已有卡片时可省略）。', v2: '标题（新建时必填）。' },
      content: { type: 'string', v1: '备忘正文（section 删节时可传空字符串）。', v2: '整篇正文（新建，或整篇替换）。' },
      append: { type: 'boolean', v2Type: 'string', coerceBoolInBody: true, v1: '可选：当传入已有 noteId 且为 true 时，将 content 追加到备忘正文末尾，保留原正文并合并 refs/tags。', v2: '在卡片末尾追加的内容。' },
      section: { type: 'string', v1: '可选：按 Markdown 标题（不带 #）替换该节正文；不存在则在末尾新建，传空 content 则删除该节；不可与 append 同时使用。', v2: '只改这一节（标题文字）；新内容放 content。' },
      kind: { type: 'enum', values: ['note', 'todo'], v2: 'note=备忘（默认）；todo=待观察/待办。' },
      status: { type: 'enum', values: ['open', 'done', 'dropped'], v2: 'todo 卡的状态。' },
      keep: { type: 'enum', values: ['long', 'working', 'scratch'], v2: '保留期：long=长青认知与约定；working=工程与进行中的事（默认）；scratch=临时。' },
      refs: { type: 'string[]', v1: '可选：关联的一手原话或备忘引用列表（如 ["src:xxx"]；短引用号会自动补全）。', v2: '依据的原话或备忘引用号。' },
      tags: { type: 'string[]', v1: '可选：标签列表。' },
      horizon: { type: 'enum', values: HORIZON_ENUM, v1: '可选：记忆时效分层（evergreen=长青认知/约定；daily=日常对话/随记/情绪；operational=工程流水/交接；ephemeral=临时/行情）。' },
    },
  },
  addBookmark: {
    method: 'POST', path: '/v1/bookmarks', passthroughBody: true,
    tools: { v1: { name: 'mem_bookmark' } },
    params: {
      bookmarkId: { type: 'string', v1: '可选：已有便签 ID（支持 bm-... / note:... / bookmark:...）以原地修订状态或补充内容。' },
      title: { type: 'string', v1: '可选：便签标题（留空则自动截取正文前 36 字，修订已有便签时默认沿用原标题）。' },
      content: { type: 'string', v1: '便签正文（新建时必填；更新已有便签状态时可省略以沿用原正文）。' },
      refs: { type: 'string[]', v1: '可选：关联的一手原话或备忘引用列表（如 ["src:xxx"]）。' },
      status: { type: 'enum', values: ['watching', 'promoted', 'dismissed'], v1: '便签状态：watching=待观察（默认）；promoted=已升格；dismissed=已忽略（不再出现在常规检索与交接中）。' },
      promotedTo: { type: 'string', v1: '可选：status 为 promoted 时指向升格目标（如 note:xxx 或 TINA_SELF.md）。' },
      tags: { type: 'string[]', v1: '可选：标签列表。' },
    },
  },
  readLedger: {
    method: 'GET', path: '/v1/ledger', keepEmptyQuery: ['agentId'],
    params: {
      agentId: { type: 'string', default: 'http-agent', remoteDefault: 'remote', bodyOrQuery: true },
      startLine: { type: 'integer', bodyOrQuery: true },
      endLine: { type: 'integer', bodyOrQuery: true },
      tailLines: { type: 'integer', bodyOrQuery: true },
    },
  },
  patchLedger: {
    method: 'POST', path: '/v1/ledger',
    tools: { v1: { name: 'mem_ledger', required: ['action'] }, v2: { name: 'mem_ledger', required: ['action'] } },
    params: {
      action: { type: 'enum', values: ['read', 'set', 'append', 'replace'], bodyAliases: ['action', 'mode'], encodeFrom: 'mode', remoteDefault: 'replace', v1: 'read=读取；set=把 section 这一节的正文换成 newText（没有就在末尾新建，newText 为空则删掉这一节）；append=在末尾追加 newText；replace=用 newText 替换 oldText（oldText 留空或传 "*" 时整篇替换）。', v2: 'read=读；set=把 section 这一节换成 text（没有则新建，text 为空则删除）；append=末尾追加；replace=用 text 换掉 old（old 留空=整篇）。' },
      section: { type: 'string', default: '', v1: 'set 时必填：这一节的标题文字（不带 #）。', v2: 'set 时：这一节的标题文字。' },
      text: { type: 'string', v2: '新内容。' },
      old: { type: 'string', v2: 'replace 时：被替换的原文。' },
      agentId: { type: 'string', default: 'http-agent', remoteDefault: 'remote', bodyOrQuery: true, v1: '可选：读取或修订哪个窗口/Agent 的小账本（默认当前窗口）。', v2: '读别的窗口的小账本（只读）。' },
      oldText: { type: 'string', default: '', v1: 'replace 时可选：待替换的原句；留空表示整篇替换。' },
      newText: { type: 'string', default: '', v1: 'set / append / replace 时写入的新内容。' },
      summary: { type: 'string', default: '', v1: '可选：这次修订的一句话摘要。' },
      expectedRevision: { type: 'string', default: '', v1: '可选：仅当小账本当前 revision 与之一致时才写入（revision 由读取回执返回）。' },
      reason: { type: 'string', default: 'http_ledger_patch', remoteDefault: 'agent_ledger_patch' },
      startLine: { type: 'integer', v1Extra: { minimum: 1 }, v1: 'read 时可选：1-based 起始行号。' },
      endLine: { type: 'integer', v1Extra: { minimum: 1 }, v1: 'read 时可选：1-based 结束行号（含）。' },
      tailLines: { type: 'integer', v1Extra: { minimum: 1 }, v1: 'read 时可选：仅读取末尾 N 行。' },
    },
  },
  getSystemBlock: {
    method: 'GET', path: '/v1/self',
    params: {
      sessionId: { type: 'string', default: null },
      sourceSessionId: { type: 'string', queryFallback: 'sessionId' },
      channel: { type: 'string', default: null },
      agentId: { type: 'string', default: 'http-agent', remoteDefault: 'remote' },
      forceRefresh: { type: 'boolean', queryKey: 'refresh', strictOneTrue: true, encodeAsOneOrEmpty: true, default: false },
      includeSeed: { type: 'boolean', optBoolEncode: true },
      includeGuide: { type: 'boolean', optBoolEncode: true },
      includeLedger: { type: 'boolean', optBoolEncode: true },
      includePulse: { type: 'boolean', optBoolEncode: true },
      includeFooter: { type: 'boolean', optBoolEncode: true },
      ledgerAgentId: { type: 'string', default: '', emptyAs: '' },
    },
  },
  getTailBlock: {
    method: 'GET', path: '/v1/tail',
    params: {
      agentId: { type: 'string', default: 'http-agent', remoteDefault: 'remote' },
      sourceSessionId: { type: 'string', queryAliases: ['sourceSessionId', 'sessionId'], default: null },
      channel: { type: 'string', default: null },
      pulseLimit: { type: 'integer' },
      includePulse: { type: 'boolean', default: true, optBoolEncode: true },
      includeFooter: { type: 'boolean', default: true, optBoolEncode: true },
      includeLedger: { type: 'boolean', default: false, optBoolEncode: true },
      ledgerAgentId: { type: 'string', default: '', emptyAs: '' },
      extraFooter: { type: 'string', default: '', emptyAs: '' },
    },
  },
  refreshSession: {
    method: 'POST', path: '/v1/self/refresh',
    params: {
      sessionId: { type: 'string', default: null },
      agentId: { type: 'string', default: 'http-agent', remoteDefault: 'remote' },
      sourceSessionId: { type: 'string', bodyFallback: 'sessionId' },
      channel: { type: 'string', default: null },
    },
  },
  stats: {
    method: 'GET', path: '/v1/stats',
    params: {
      excludeAgent: { type: 'string', default: null },
      excludeSession: { type: 'string', default: null },
      excludeChannel: { type: 'string', default: null },
      includePulse: { type: 'boolean', default: true, encodeFalseAsZero: true },
    },
  },
  ingestSource: {
    method: 'POST', path: '/v1/sources', passthroughBody: true,
    params: {
      sourceId: { type: 'string' }, agentId: { type: 'string' }, sessionId: { type: 'string' },
      channel: { type: 'string' }, role: { type: 'string' }, content: { type: 'string' },
      reasoning: { type: 'string' }, kind: { type: 'string' }, createdAt: { type: 'string' },
    },
  },
  ingestSources: {
    method: 'POST', path: '/v1/sources',
    params: { items: { type: 'array' } },
  },
  history: {
    method: 'GET', path: '/v1/history',
    params: { limit: { type: 'integer', default: 20 } },
  },
  rollback: {
    method: 'POST', path: '/v1/rollback', passthroughBody: true,
    params: {
      commit: { type: 'string' },
      confirm: { type: 'boolean', remoteDefault: true },
      reason: { type: 'string' },
      agentId: { type: 'string' },
    },
  },
});

function resolveOpSpec(opOrTool, registry = SELF_MEM_API) {
  if (registry[opOrTool]) return { opName: opOrTool, spec: registry[opOrTool] };
  const mapped = TOOL_TO_OP[opOrTool];
  if (mapped && registry[mapped]) return { opName: mapped, spec: registry[mapped] };
  for (const [opName, spec] of Object.entries(registry)) {
    if (spec.tools?.v1?.name === opOrTool || spec.tools?.v2?.name === opOrTool) {
      return { opName, spec };
    }
  }
  throw Object.assign(new Error(`Unknown SelfMem operation or tool: ${opOrTool}`), { code: 'UNKNOWN_SCHEMA_OP' });
}

export function buildToolSchema(opOrTool, { surface = 'v1', registry = SELF_MEM_API } = {}) {
  const { spec } = resolveOpSpec(opOrTool, registry);
  const toolMeta = spec.tools?.[surface] || {};
  const properties = {};
  for (const [name, p] of Object.entries(spec.params || {})) {
    const desc = p[surface];
    if (!desc) continue;
    const rawType = (surface === 'v2' && p.v2Type) ? p.v2Type : p.type;
    const extra = surface === 'v1' ? p.v1Extra : p.v2Extra;
    const entry = {};
    if (rawType === 'enum') {
      entry.type = 'string';
      if (typeof desc === 'string') entry.description = desc;
      entry.enum = p.values;
    } else if (rawType === 'string[]') {
      entry.type = 'array';
      if (typeof desc === 'string') entry.description = desc;
      entry.items = { type: 'string' };
    } else {
      entry.type = rawType;
      if (typeof desc === 'string') entry.description = desc;
    }
    if (extra) Object.assign(entry, extra);
    properties[name] = entry;
  }
  return {
    type: 'object',
    ...(toolMeta.required?.length ? { required: [...toolMeta.required] } : {}),
    properties,
  };
}

function buildQuery(entries, keepEmpty = []) {
  const qs = new URLSearchParams();
  const keep = new Set(keepEmpty);
  for (const [k, v] of Object.entries(entries)) {
    if (v === undefined || v === null) continue;
    if (v === '' && !keep.has(k)) continue;
    qs.set(k, String(v));
  }
  return qs.size ? `?${qs}` : '';
}

export function parseHttpParams(opName, { searchParams, body = {}, defaults = {} } = {}, registry = SELF_MEM_API) {
  const { spec } = resolveOpSpec(opName, registry);
  const sp = searchParams instanceof URLSearchParams ? searchParams : new URLSearchParams(searchParams || '');
  const isGet = spec.method === 'GET';
  const out = spec.passthroughBody && !isGet ? { ...body } : {};

  for (const [name, p] of Object.entries(spec.params || {})) {
    const def = Object.hasOwn(defaults, name) ? defaults[name] : p.default;
    const hasBodyOrQueryVal = Boolean(
      p.bodyOrQuery && body && body[name] !== undefined && body[name] !== null && body[name] !== '',
    );
    const readFromQuery = p.bodyOrQuery ? !hasBodyOrQueryVal : isGet;
    if (readFromQuery) {
      const keys = p.queryAliases || [p.queryKey || name];
      let raw = null;
      let present = false;
      for (const k of keys) {
        if (sp.has(k)) { present = true; raw = sp.get(k); break; }
      }
      if (!present && p.queryFallback && sp.has(p.queryFallback)) {
        present = true;
        raw = sp.get(p.queryFallback);
      }
      if (p.type === 'boolean') {
        if (p.defaultTrueUnlessZeroFalse) {
          out[name] = !['0', 'false'].includes(raw);
        } else if (p.strictOneTrue) {
          out[name] = ['1', 'true'].includes(String(raw ?? '').toLowerCase());
        } else if (p.nullableBool) {
          const ne = raw !== null && raw !== '' ? raw : null;
          out[name] = ne === null || ne === 'null' ? def : TRUE_VALUES.has(String(raw).toLowerCase());
        } else if (p.boolOrRaw) {
          const ne = raw !== null && raw !== '' ? raw : null;
          const low = ne?.trim().toLowerCase();
          out[name] = ne === null ? def : TRUE_VALUES.has(low) ? true : FALSE_VALUES.has(low) ? false : ne;
        } else {
          out[name] = present ? TRUE_VALUES.has(String(raw).toLowerCase()) : def;
        }
      } else if (p.type === 'integer') {
        const ne = raw !== null && raw !== '' ? raw : null;
        out[name] = ne !== null ? Number(ne) : def;
      } else {
        if (!present) {
          out[name] = p.keepNullIfMissing ? null : def;
        } else if (raw === '') {
          out[name] = Object.hasOwn(p, 'emptyAs') ? p.emptyAs : (def ?? null);
        } else {
          out[name] = raw;
        }
      }
    } else {
      const keys = p.bodyAliases || [name];
      let val;
      for (const k of keys) {
        if (body && body[k] !== undefined) { val = body[k]; break; }
      }
      if (val === undefined && p.bodyFallback && body && body[p.bodyFallback] !== undefined) {
        val = body[p.bodyFallback];
      }
      if (val !== undefined) {
        out[name] = (p.coerceBoolInBody && p.type === 'boolean') ? Boolean(val) : val;
      } else if (!spec.passthroughBody || def !== undefined) {
        out[name] = def;
      }
    }
  }
  return out;
}

export function encodeRemoteParams(opName, args = {}, options = {}) {
  const registry = options?.registry || (options && options.search ? options : SELF_MEM_API);
  const { spec } = resolveOpSpec(opName, registry);
  if (spec.method === 'GET') {
    const entries = {};
    for (const [name, p] of Object.entries(spec.params || {})) {
      const key = p.queryKey || name;
      let val = args[name];
      if (val === undefined && p.queryFallback && args[p.queryFallback] !== undefined) {
        val = args[p.queryFallback];
      }
      if (val === undefined && p.remoteDefault !== undefined) val = p.remoteDefault;
      if (val === undefined && p.default !== undefined && (p.encodeFalseAsZero || p.encodeAsOneOrEmpty || !p.optBoolEncode)) {
        if (p.type === 'boolean' && !p.optBoolEncode && !p.nullableBool && !p.boolOrRaw) val = p.default;
        else if (name === 'ref' || name === 'query' || name === 'notebook' || name === 'bookmarkStatus' || name === 'scope' || name === 'retrieval' || name === 'rev' || name === 'includeNeighbors' || name === 'limit') {
          if (args[name] === undefined && p.default !== null) val = p.default;
        }
      }
      if (p.csvArray && Array.isArray(val)) val = val.join(',');
      if (p.type === 'boolean') {
        if (p.encodeFalseAsZero) val = val === false ? '0' : '';
        else if (p.encodeAsOneOrEmpty) val = val ? '1' : '';
        else if (p.encodeTrueOnly) val = val ? 'true' : '';
        else if (p.optBoolEncode) val = val === undefined ? undefined : Boolean(val);
        else if (p.nullableBool) val = typeof val === 'boolean' ? val : undefined;
        else if (p.boolOrRaw) val = val !== false && val !== undefined ? val : undefined;
        else if (val !== undefined) val = Boolean(val);
      }
      entries[key] = val;
    }
    for (const [extraKey, extraVal] of Object.entries(args)) {
      if (!Object.hasOwn(spec.params || {}, extraKey) && extraVal !== undefined) {
        entries[extraKey] = extraVal;
      }
    }
    return {
      method: 'GET',
      path: `${spec.path}${buildQuery(entries, spec.keepEmptyQuery || [])}`,
      query: entries,
    };
  }

  const payload = spec.passthroughBody ? { ...args } : {};
  for (const [name, p] of Object.entries(spec.params || {})) {
    const srcKey = p.encodeFrom && args[name] === undefined && args[p.encodeFrom] !== undefined ? p.encodeFrom : name;
    let val = args[srcKey];
    if (val === undefined && p.bodyFallback && args[p.bodyFallback] !== undefined) val = args[p.bodyFallback];
    if (val === undefined && p.remoteDefault !== undefined) val = p.remoteDefault;
    if (val === undefined && !spec.passthroughBody && p.default !== undefined) val = p.default;
    if (val !== undefined) {
      payload[name] = (p.coerceBoolInBody && p.type === 'boolean') ? Boolean(val) : val;
    }
  }
  return { method: spec.method, path: spec.path, body: payload };
}