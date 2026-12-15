import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CaptureJournal } from '../vendor/capture/journal.mjs';
import { extractReasoning } from '../vendor/capture/cot-recall.mjs';
import { createCorticoSelfMemFacet } from './cortico-adapter.mjs';
import { RemoteTinaSelfMemClient } from './http-server.mjs';
import { normalizeMemoryGuidance } from './memory-guidance.mjs';
import { createMemoryBaseCompat, foundationSourceId } from './memorybase-compat.mjs';
import { captureMethods } from './capture.mjs';
import { DEFAULT_CONTEXT_POLICY, handoffMethods, initHandoffTable, roundCaps } from './handoff.mjs';
import {
  END_TURN_SPEC,
  defaultCoreSegment,
  defaultRoundSoftHint,
  endTurn,
  loadCoreDefaults,
  personaConfigMethods,
  tinaContextConfigGroup,
} from './persona-config.mjs';

export { tinaContextConfigGroup };

const MAIN = 'main';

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

export class TinaSelfMemPersona {
  constructor(loaded, worlds = [], { mem = null, extraTools = [], extraSessions = [], promptPanelFactory = null, coreSegment = defaultCoreSegment, roundSoftHint = defaultRoundSoftHint } = {}) {
    if (!Array.isArray(extraSessions)) throw new TypeError('extraSessions must be an array');
    const sessionIds = new Set([MAIN]);
    for (const session of extraSessions) {
      if (typeof session?.id !== 'string' || !session.id || sessionIds.has(session.id))
        throw new Error('extraSessions must have unique non-main IDs');
      sessionIds.add(session.id);
    }
    this.loaded = loaded;
    this.worlds = worlds;
    this.promptPanel = promptPanelFactory?.(this) ?? null;
    this._coreSegment = typeof coreSegment === 'function' ? coreSegment : defaultCoreSegment;
    this._roundSoftHint = typeof roundSoftHint === 'function' ? roundSoftHint : defaultRoundSoftHint;
    const cfg = loaded?.config?.selfMem || {};
    if (cfg.resumeNativeSessionId != null && (
      typeof cfg.resumeNativeSessionId !== 'string'
      || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(cfg.resumeNativeSessionId)
    )) throw new Error('MEM_INVALID_NATIVE_SESSION_ID');
    normalizeMemoryGuidance(cfg.memoryGuidance);
    this.config = cfg;
    this.agentId = cfg.agentId || cfg.botId || 'cortico-tina';
    this.memoryDir = resolve(loaded.memoryDir || join(loaded.dataDir, 'tina-self-mem'));
    roundCaps(cfg.rounds, { soft: 4, hard: 8 });

    this.seed = '';
    if (cfg.seedFile) {
      this.seed = readFileSync(resolve(loaded.rootDir, cfg.seedFile), 'utf8');
      if (!this.seed.trim()) throw new Error('MEM_SEED_REQUIRED');
    }

    const remoteMem = !mem && cfg.remoteUrl
      ? new RemoteTinaSelfMemClient({ baseUrl: cfg.remoteUrl, token: cfg.remoteToken || '' })
      : null;

    this.facet = createCorticoSelfMemFacet({
      mem: mem || remoteMem || undefined,
      dataDir: (!mem && !remoteMem) ? resolve(loaded.rootDir, cfg.dataDir || join(loaded.dataDir, 'tina-self-mem')) : '',
      authorityDir: cfg.authorityDir ? resolve(loaded.rootDir, cfg.authorityDir) : '',
      deviceDir: cfg.deviceDir ? resolve(loaded.rootDir, cfg.deviceDir) : '',
      agentId: this.agentId,
      maxSelfChars: cfg.maxSelfChars || 16000,
      pulseLimit: cfg.pulseLimit ?? 6,
      captureReasoning: cfg.captureReasoning !== false,
      sharedSourcesDb: cfg.sharedSourcesDb,
      ...(cfg.ledgerMode !== undefined ? { ledgerMode: cfg.ledgerMode } : {}),
      toolSurface: cfg.toolSurface === 'v2' ? 'v2' : 'v1',
    });
    this.memory = this.facet.mem;

    this.journal = new CaptureJournal(join(loaded.dataDir, 'tina-self-mem', 'capture.sqlite'), {
      reasoningExtractor: cfg.captureReasoning !== false ? extractReasoning : undefined,
    });
    initHandoffTable(this.journal);
    this.blobs = this.journal;
    this.extraTools = [...extraTools];
    this.extraSessions = [...extraSessions];
    this.contributions = { tools: () => [], prompts: () => [] };
    this.window = Number(this.journal.meta('main-window') ?? 0);
    this.sourceSessionId = MAIN;
    this.hasStableSourceSessionId = false;
    this.guidanceEpoch = Number(this.journal.meta('memory-guidance-epoch') ?? 0);
    this.guidanceRestoredOnStart = false;
    this.prefixRevision = Number(this.journal.meta('prefix-revision') ?? 0);
    /** Last tail block digest injected into the active conversation; suppresses duplicate injections. */
    this.lastTailDigest = null;
    this.handoff = JSON.parse(this.journal.meta('handoff') ?? 'null');
    this.flushTail = Promise.resolve();
    this.disposed = false;
    this.stopping = false;
    this.lastError = null;
    this.pressureWarned = false;
    this.pressureSplitAt = null;
    this.batchOpenedAt = null;
    this.batchHadModelOutput = false;
    this.handedOff = false;
    this.handoffFromPressure = false;
    this.handoffUnreachableAt = null;
    this.lastHandoffInfo = null;
  }

  attach(core) { this.core = core; }

  setContributions(contributions) {
    if (typeof contributions?.tools !== 'function' || typeof contributions?.prompts !== 'function') {
      throw new TypeError('Contributions require tools and prompts providers');
    }
    this.contributions = contributions;
  }

  async start({ core } = {}) {
    this.runtime = core;
    if (core?.session) {
      const actual = core.session.sourceSessionId;
      const migrated = this.config.resumeNativeSessionId;
      if (actual && migrated && actual !== migrated) throw new Error('MEM_NATIVE_SESSION_ID_MISMATCH');
      this.sourceSessionId = actual || migrated || MAIN;
      this.hasStableSourceSessionId = Boolean(actual || migrated);
      this.loadSessionHandoffState();
      this.guidanceRestoredOnStart = Boolean(this.memoryGuidanceForSession({ select: false }));
      this.memoryGuidanceForSession();
      const observe = (records, sessionId) => {
        if (this.disposed || this.stopping) return;
        const before = this.journal.revision;
        for (const entry of records) this.captureRecord(entry, sessionId);
        if (this.journal.revision !== before) this.schedule();
      };
      core.session.onAppend?.((entry) => observe([entry], this.sourceSessionId));
      core.session.onReset?.((entries) => observe(entries, this.sourceSessionId));
      if (Array.isArray(core.session.records)) observe(core.session.records, this.sourceSessionId);
    }
    this.memoryGuidanceForSession();
    await this.flush();
    if (this.config.memoryIngress?.enabled && !this.memoryIngress) {
      const cfg = this.config.memoryIngress;
      this.memoryIngress = createMemoryBaseCompat({ mem: this.facet.mem, instance: cfg.instance ?? 'tina-main',
        ownerId: cfg.ownerId ?? 'local-owner', onRefresh: () => {
          this.bumpPrefixRevision(); return { state: 'scheduled', applies: 'next-turn' };
        } });
      await this.memoryIngress.listen(cfg.port ?? 8895, cfg.host ?? '127.0.0.1');
    }
  }

  async onDelivery({ events = [] } = {}) {
    if (this.batchOpenedAt === null) {
      this.batchOpenedAt = Date.now();
      this.batchHadModelOutput = false;
    }
    for (const event of events) {
      this.captureOriginal({
        kind: 'event',
        sessionId: this.sourceSessionId,
        key: `${event.run ?? ''}:${event.source}:${event.cursor}`,
        raw: event,
        content: event.text ?? '',
        role: event.origin ?? 'external',
      });
    }
    await this.flush();

    try {
      // 只在批内有真实外部输入时挂尾部：注入自身产生的事件绝不能再次触发注入，
      // 否则会自我喂食、跑满轮次上限而答不出话（2026-11-18 实测死循环）。
      // 尾部注入会落成一条 user 消息；若它落在轮次中途，会打断正在流式的那一批，
      // 表现为批次以 error 结束、llmStall 增长、回复作废（2026-11-18 实测）。
      // 前缀缓存的收益与尾部无关（动态内容本就已移出 system 前缀），故默认关闭，
      // 需要时在 selfMem 配置里置 tailInjection: true 再开。
      if (this.config.tailInjection !== true) return;
      if (!events.some((event) => (event?.origin ?? 'external') !== 'internal')) return;
      const tail = await this.facet.mem.getTailBlock?.({
        agentId: this.agentId,
        sourceSessionId: this.sourceSessionId,
        channel: 'cortico',
        pulseLimit: this.config.pulseLimit,
        includePulse: true,
        includeFooter: true,
        includeLedger: true,
        ledgerAgentId: this.agentId,
      });
      if (!tail || !tail.text) return;
      if (tail.digest === this.lastTailDigest) return;
      this.lastTailDigest = tail.digest;
      this.runtime?.loop?.injectInternal?.(tail.text, 'mem.pulse');
    } catch (error) {
      this.lastError = error?.code ?? error?.message ?? String(error);
      this.core?.log?.warn?.('Memory tail injection skipped', { code: this.lastError });
    }
  }

  onOpening({ reason } = {}) {
    if (reason === 'cleared' || (reason === 'new' && this.guidanceRestoredOnStart && !this.hasStableSourceSessionId)) {
      // Official SessionLog can reuse "main" after clear. This epoch affects
      // guidance only, never re-identifies captured originals.
      this.journal.meta('memory-guidance-epoch', String(++this.guidanceEpoch));
      this.memoryGuidanceForSession();
      // Core clears after building its prefix; queue the replacement at its
      // next safe boundary, without awaiting from this synchronous hook.
      this.bumpPrefixRevision();
    }
    if (['new', 'restarted', 'cleared'].includes(reason)) {
      this.guidanceRestoredOnStart = false;
      this.lastTailDigest = null;
    }
    this.schedule();
  }
  onTurnEnded() { this.schedule(); }

  async systemSegments(context = {}) {
    const windowKey = this.prefixWindowKey();
    let cached = this.journal.prefix(windowKey);
    if (!cached) {
      await this.flush();
      if (this.config.seedFile) {
        const seedPath = resolve(this.loaded.rootDir, this.config.seedFile);
        if (existsSync(seedPath)) {
          this.seed = readFileSync(seedPath, 'utf8');
        }
      }
      const snap = await this.facet.mem.getSystemBlock({
        sessionId: windowKey,
        sourceSessionId: this.sourceSessionId,
        channel: 'cortico',
        agentId: this.agentId,
        includePulse: false,
        includeFooter: false,
        includeLedger: false,
        forceRefresh: false,
      });
      const baseSegments = [this._coreSegment({ rounds: this.effectiveRounds() })];
      if (this.seed) baseSegments.push({ title: '部署种子', text: this.seed, sourceKey: 'selfMem.seed' });
      baseSegments.push({ title: '自我与记忆画布', text: snap.text, sourceKey: 'selfMem.canvas' });
      cached = { sessionId: windowKey, headCommit: snap.headCommit,
        bodyRevision: snap.bodyRevision ?? null, segments: baseSegments };
      this.journal.prefix(windowKey, cached);
    }
    return this.composeSystemSegments(cached.segments, context);
  }

  currentPrefixRevision() {
    const stored = Number(this.journal.meta('prefix-revision') ?? this.prefixRevision ?? 0);
    if (Number.isSafeInteger(stored) && stored >= 0) {
      this.prefixRevision = stored;
    }
    return this.prefixRevision;
  }

  prefixWindowKey() {
    const rev = this.currentPrefixRevision();
    return `${this.sourceSessionId}:${this.window}${rev ? `:r${rev}` : ''}`;
  }

  previewSystemSegments(context) {
    const cached = this.journal.prefix(this.prefixWindowKey());
    return cached ? this.composeSystemSegments(cached.segments, context) : null;
  }

  composeSystemSegments(base, context) {
    return [
      ...structuredClone(base),
      ...this.contributions.prompts().map(({ key, text }) => ({
        title: `Extension: ${key}`, text, sourceKey: `extension.${key}`,
      })),
      ...(context.worlds ?? []).map((world) => ({
        title: world.id,
        text: world.envPrompt,
        ...(world.sourceKey ? { sourceKey: world.sourceKey } : {}),
      })),
    ];
  }

  bumpPrefixRevision() {
    const next = this.currentPrefixRevision() + 1;
    this.prefixRevision = next;
    this.journal.meta('prefix-revision', String(next));
    if (this.runtime?.loop?.reloadSystemPrefix) {
      Promise.resolve(this.runtime.loop.reloadSystemPrefix()).catch((err) => {
        this.lastError = err.code ?? err.message;
      });
    }
  }

  tools() {
    return this.facet.tools.map((decl) => ({
      ...decl,
      handler: async (args, ctx) => {
        ctx?.signal?.throwIfAborted?.();
        await this.flush({ onlyPending: true });
        if (decl.name === 'mem_read' && typeof args?.ref === 'string') {
          const oldId = args.ref.replace(/^\[|\]$/g, '').replace(/^src:/, '');
          if (/^evt_[a-f0-9]{64}$/.test(oldId)) args = { ...args, ref: 'src:' + foundationSourceId(oldId,
            this.config.memoryIngress?.instance ?? 'tina-main', this.config.memoryIngress?.ownerId ?? 'local-owner') };
        }
        return await decl.handler(args);
      },
    }));
  }

  outputTap() {
    const taps = this.worlds.flatMap((w) => { const tap = w.outputTap?.(); return tap ? [tap] : []; });
    if (!taps.length) return undefined;
    if (taps.length === 1) return taps[0];
    const externalizes = (e) => e.type === 'response.output_text.delta' || e.type === 'response.refusal.delta'
      || (e.type === 'response.output_item.added' && e.item?.type === 'function_call');
    return {
      onEvent: (e) => { for (const t of taps) t.onEvent(e); },
      externalizes: (e) => taps.some((t) => t.externalizes?.(e) ?? externalizes(e)),
      onRoundEnd: () => { for (const t of taps) t.onRoundEnd?.(); },
      onStep: (s) => { for (const t of taps) t.onStep?.(s); },
      onAbort: (r) => { for (const t of taps) t.onAbort?.(r); },
    };
  }

  webUi(language = 'zh') {
    let info = null;
    try { info = this.core?.sessionInfo?.(MAIN) ?? null; } catch {}
    const thresholds = this.effectiveThresholds(info?.hardTokens ?? null);
    const kTok = (n) => `${Math.round(n / 1000)}k`;
    const pending = this.journal.pendingCount();
    const en = language === 'en';
    const badges = [
      { label: en ? 'Window' : '窗口', value: `#${this.window}`, tone: 'plain' },
      { label: en ? 'Soft/Hard' : '软/硬交接', value: `${kTok(thresholds.softTokens)} / ${kTok(thresholds.hardTokens)}`, tone: 'on' },
      { label: en ? 'Pending' : '待归档', value: String(pending), tone: pending > 0 ? 'off' : 'plain' },
    ];
    return {
      badges,
      memory: { panels: [] },
      ...(this.promptPanel ?? { invoke: async () => { throw new Error('NO_PANEL'); } }),
    };
  }

  declareSessions() {
    const self = this;
    return [
      {
        id: MAIN,
        label: 'Tina Main',
        persistent: true,
        receivesEvents: true,
        get outputTap() { return self.outputTap(); },
        rounds: () => {
          const { soft, hard } = this.effectiveRounds();
          return { soft, hard, softHint: () => this.roundSoftHint() };
        },
        tools: () => [...this.tools(), ...this.extraTools, ...this.contributions.tools(), ...this.worlds.flatMap((w) => w.tools()), endTurn],
      },
      ...this.extraSessions,
    ];
  }

  async status() {
    const activeGuidance = this.memoryGuidanceForSession({ select: false });
    const windowKey = `${this.sourceSessionId}:${this.window}${this.prefixRevision ? `:r${this.prefixRevision}` : ''}`;
    return {
      ...(await this.facet.status()),
      pulseLimit: this.config.pulseLimit ?? this.facet.mem.pulseLimit ?? 6,
      captureReasoning: this.config.captureReasoning !== false,
      rounds: this.effectiveRounds(),
      pendingCaptures: this.journal.pendingCount(),
      window: this.window,
      prefixRevision: this.prefixRevision,
      memoryGuidance: {
        configured: normalizeMemoryGuidance(this.config.memoryGuidance),
        active: activeGuidance ? { version: activeGuidance.version, mode: activeGuidance.mode, rules: activeGuidance.rules } : null,
        applied: Boolean(activeGuidance && this.journal.prefix(windowKey)?.segments
          .some(segment => segment.sourceKey === 'selfMem.memoryGuidance' && segment.text === this.guidanceText(activeGuidance))),
        applies: 'next-session',
      },
      lastError: this.lastError,
    };
  }

  dispose() {
    if (this.disposing) return this.disposing;
    if (this.disposed) return Promise.resolve();
    this.stopping = true;
    this.disposing = (async () => {
      const errors = [];
      const attempt = async operation => { try { await operation(); } catch (error) { errors.push(error); } };
      await attempt(() => this.memoryIngress?.close());
      if (this.scheduled) await attempt(() => this.scheduled);
      await attempt(() => this.flush({ onlyPending: true, flushLedger: true }));
      this.disposed = true;
      await attempt(() => this.journal.close());
      await attempt(() => this.facet.close());
      if (errors.length === 1) throw errors[0];
      if (errors.length) throw new AggregateError(errors, 'SelfMem Persona shutdown failed.');
    })();
    return this.disposing;
  }
}

attachPrototypeMethods(
  TinaSelfMemPersona.prototype,
  captureMethods,
  handoffMethods,
  personaConfigMethods,
);

export function createTinaSelfMemBot({ extraTools = [], extraSessions = [], mem = null, getCoreDefaults = loadCoreDefaults, promptPanelFactory = null, coreSegment = defaultCoreSegment, roundSoftHint = defaultRoundSoftHint } = {}) {
  const toolNames = [
    'self_memory_patch',
    'mem_ledger',
    'mem_search',
    'mem_read',
    'mem_note',
    'mem_bookmark',
    'mem_timeline',
    'mem_recall_unpromoted',
  ];
  return {
    id: 'tina-self-mem',
    memoryName: 'TinaSelfMem',
    declares: [],
    defaults: () => {
      const coreDefaults = structuredClone(getCoreDefaults());
      return {
        ...coreDefaults,
        displayName: 'Tina',
        context: {
          ...coreDefaults.context,
          maxTokens: DEFAULT_CONTEXT_POLICY.maxTokens,
          softRatio: DEFAULT_CONTEXT_POLICY.softRatio,
          keepRatio: DEFAULT_CONTEXT_POLICY.keepRatio,
          firstTurn: false,
        },
        selfMem: {
          agentId: 'cortico-tina',
          dataDir: '',
          authorityDir: '',
          deviceDir: '',
          remoteUrl: '',
          remoteToken: '',
          seedFile: '',
          maxSelfChars: 16000,
          captureReasoning: true,
          memoryGuidance: normalizeMemoryGuidance(),
          memoryIngress: { enabled: false, host: '127.0.0.1', port: 8895, instance: 'tina-main', ownerId: 'local-owner' },
          rounds: { soft: 4, hard: 8 },
        },
      };
    },
    build(loaded, worlds = []) {
      const persona = new TinaSelfMemPersona(loaded, worlds, { mem, extraTools, extraSessions, promptPanelFactory, coreSegment, roundSoftHint });
      return {
        persona,
        onStart: (context) => persona.start(context),
        onStop: () => persona.dispose(),
        webUi: {
          configGroups: (language) => [tinaContextConfigGroup(language)],
          status: () => ({
            pendingCaptures: persona.journal.pendingCount(),
            window: persona.window,
            lastError: persona.lastError,
            context: persona.contextBudgetStatus(),
          }),
        },
      };
    },
    describe: {
      tools: [
        ...toolNames.map((name) => ({
          name,
          description: 'Tina 连续自我画布与全生命周期原文调取工具。',
          tags: [['self_memory_patch', 'mem_ledger', 'mem_note', 'mem_bookmark'].includes(name) ? 'write' : 'read', 'memory'],
          parameters: { type: 'object', properties: {} },
        })),
        END_TURN_SPEC,
        ...extraTools.map(({ handler, execute, ...declaration }) => declaration),
      ],
      memory: {
        form: 'TINA_SELF.md 连续自我画布 + 跨窗口近期余光 + SharedGitMem 全生命周期原文按需调阅。',
      },
    },
  };
}
