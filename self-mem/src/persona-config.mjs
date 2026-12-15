import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { digest } from '../vendor/capture/journal.mjs';
import { normalizeMemoryGuidance } from './memory-guidance.mjs';
import { roundCaps } from './handoff.mjs';

const require = createRequire(import.meta.url);

function defaultCoreSegment(arg = {}) {
  const rounds = arg?.rounds ?? arg ?? {};
  const hard = Number.isSafeInteger(rounds.hard) && rounds.hard >= 1 ? rounds.hard : 8;
  const soft = Number.isSafeInteger(rounds.soft) && rounds.soft >= 1 ? Math.min(rounds.soft, hard) : Math.min(4, hard);
  const hintRound = Math.min(soft, Math.max(1, hard - 1));
  return {
    title: '运行规则',
    sourceKey: 'tina.core',
    text: [
      '# 运行规则',
      '本段由程序生成，只陈述机械层事实；数值来自部署配置。',
      '',
      '## 回合',
      '- 一次唤醒内可连续调用工具；调用 end_turn 或不再调用工具即结束本轮。',
      `- 第 ${hintRound} 轮的回执末尾会附一次提醒；第 ${hard} 轮后机械层不再请求模型，本轮结束。`,
      '',
      '## 记忆',
      '- TINA_SELF.md：常驻画布，用 self_memory_patch 修改；备忘用 mem_note；原话底库用 mem_search / mem_read；小账本用 mem_ledger。',
    ].join('\n'),
  };
}

function defaultRoundSoftHint({ soft = 4, hard = 8 } = {}) {
  const safeHard = Number.isSafeInteger(hard) && hard >= 1 ? hard : 8;
  const safeSoft = Number.isSafeInteger(soft) && soft >= 1 ? Math.min(soft, safeHard) : Math.min(4, safeHard);
  const hintRound = Math.min(safeSoft, Math.max(1, safeHard - 1));
  return `（机械层提示）已到第 ${hintRound} 轮，第 ${safeHard} 轮后本轮结束。请尽快收束并完成当前回复。`;
}

const loadCoreDefaults = () => {
  try {
    return require('cortico/core/config.ts').CORE_DEFAULTS;
  } catch (cause) {
    throw Object.assign(
      new Error('Cortico SDK is required for Bot defaults; pass getCoreDefaults() when testing outside Cortico.', { cause }),
      { code: 'CORTICO_SDK_REQUIRED' }
    );
  }
};

export function tinaContextConfigGroup(language = 'zh') {
  const en = language === 'en';
  const field = (type, zhTitle, enTitle, minimum, maximum, zhDesc, enDesc, extra = {}) => ({
    type, title: en ? enTitle : zhTitle, minimum, maximum, ...extra, 'x-hot': true, description: en ? enDesc : zhDesc,
  });
  return {
    id: 'tina-self-mem',
    owner: 'persona',
    schema: {
      type: 'object',
      title: en ? 'Self-Mem Handoff & Context Budget' : 'Self-Mem 上下文预算与交接阈值',
      description: en
        ? 'Fixed soft/hard context handoff thresholds independent of the provider model window, plus per-batch tool round limits.'
        : '独立于底层模型上下文窗口的固定软/硬交接阈值与单批工具轮次上限（修改后实时生效）。',
      properties: {
        'context.maxTokens': field('integer', '硬交接上限', 'Hard handoff limit', 16000, 1000000,
          '固定硬交接阈值（默认 200,000 tok），不随模型切换而改变。',
          'Fixed hard handoff ceiling (default 200,000 tok), independent of the active provider window.',
          { multipleOf: 1000, 'x-suffix': 'tok' }),
        'context.softRatio': field('number', '软交接比例', 'Soft handoff ratio', 0.5, 0.95,
          '相对硬上限的软交接比例（0.825 × 200k = 165k tok）：越线后先注入 Self-Mem 整理提醒，下一批仍超线则交接。',
          'Soft handoff ratio of hard limit (0.825 × 200k = 165k tok). Triggers a memory-整理 reminder first, then hands off on next batch.',
          { multipleOf: 0.005, 'x-suffix': '×' }),
        'context.keepRatio': field('number', '交接尾保留比例', 'Retained tail ratio', 0.05, 0.4,
          '交接后保留最近对话尾部的预算比例（默认 0.15，约 30k tok）。',
          'Fraction of hard limit kept as recent conversation tail after handoff (default 0.15 = 30k tok).',
          { multipleOf: 0.01, 'x-suffix': '×' }),
        'selfMem.rounds.soft': field('integer', '单批软轮次上限', 'Soft round cap', 1, 100,
          '单次唤醒到达该轮次时在工具回执末尾附带收束提醒。',
          'Round number in one wake that appends a wrap-up reminder.'),
        'selfMem.rounds.hard': field('integer', '单批硬轮次上限', 'Hard round cap', 1, 120,
          '单次唤醒允许执行的最高工具轮次。',
          'Maximum tool rounds allowed in a single wake.'),
      },
    },
  };
}

const END_TURN_SPEC = {
  name: 'end_turn',
  description: '结束当前轮次。',
  tags: ['flow'],
  parameters: { type: 'object', properties: {} },
};

const endTurn = {
  ...END_TURN_SPEC,
  endsTurn: true,
  barrierAfter: true,
  handler: async () => 'Current turn ended.',
};

export {
  END_TURN_SPEC,
  defaultCoreSegment,
  defaultRoundSoftHint,
  endTurn,
  loadCoreDefaults,
};

export const personaConfigMethods = {
  async promptDocs() {
    const rawCanvas = (await this.facet.mem.readSelfRaw()).replace(/\r\n/g, '\n');
    const stats = await this.facet.mem.stats({
      excludeAgent: this.agentId,
      excludeSession: this.sourceSessionId,
      excludeChannel: 'cortico',
    });
    const pulsePreview = (stats.recentPulse ?? []).length
      ? stats.recentPulse.map((p) => `- [${p.window}${p.createdAt ? ` · ${p.createdAt.slice(0, 16)}Z` : ''} · ${p.turns}条] “${p.preview}” → [${p.ref}]`).join('\n')
      : '（当前暂无其他窗口的新增对话脉搏）';

    const docs = [
      {
        key: 'selfMem.canvas',
        title: '自我与记忆画布 (TINA_SELF.md)',
        description: '跨窗口共用的常驻自我认知与清晰/模糊记忆画布。保存后直接提交进 SharedGitMem 并在下一轮生效。',
        scope: 'persona',
        role: 'prefix',
        origin: 'deployment',
        content: rawCanvas,
        revision: digest(rawCanvas),
        vars: [
          {
            name: 'recent_pulse',
            description: '底座自动附在画布下方的跨窗口近期余光（只读实时预览）',
            multiline: true,
            value: pulsePreview,
          },
        ],
      },
    ];

    if (this.config.seedFile || this.seed) {
      docs.unshift({
        key: 'selfMem.seed',
        title: '部署种子 (SEED.md)',
        description: '当前部署的前置种子提示词（留空则不注入该段）。',
        scope: 'persona',
        role: 'prefix',
        origin: 'deployment',
        content: this.seed,
        revision: digest(this.seed),
      });
    }
    return docs;
  },

  async writePromptDoc(key, content, baseRevision) {
    const normalized = String(content ?? '').replace(/\r\n?/g, '\n');
    if (key === 'selfMem.canvas') {
      const current = (await this.facet.mem.readSelfRaw()).replace(/\r\n/g, '\n');
      if (baseRevision !== undefined && baseRevision !== digest(current)) {
        throw Object.assign(new Error('TINA_SELF.md 已被其他窗口更新，请刷新后再保存。'), { code: 'PROMPT_CONFLICT' });
      }
      await this.facet.mem.patchSelf({
        action: 'rewrite',
        oldText: '*',
        newText: normalized.trim() ? normalized : '# 我（Tina）的自我与记忆画布\n',
        reason: '在 System 工作台直接编辑常驻画布',
        agentId: this.agentId,
      });
      this.bumpPrefixRevision();
      return '常驻自我画布已保存至共同记忆底座，下一轮生效。';
    }
    if (key === 'selfMem.seed') {
      if (baseRevision !== undefined && baseRevision !== digest(this.seed)) {
        throw Object.assign(new Error('部署种子已被修改，请刷新后再保存。'), { code: 'PROMPT_CONFLICT' });
      }
      const relSeed = this.config.seedFile || 'prompts/SEED.md';
      const targetPath = resolve(this.loaded.rootDir, relSeed);
      mkdirSync(dirname(targetPath), { recursive: true });
      writeFileSync(targetPath, normalized, 'utf8');
      this.config.seedFile = relSeed;
      this.seed = normalized;
      this.bumpPrefixRevision();
      return '部署种子已保存，下一轮生效。';
    }
    return null;
  },

  async configureRuntime(patch = {}) {
    let nextGuidance = null;
    if (patch.memoryGuidance !== undefined) {
      normalizeMemoryGuidance(patch.memoryGuidance);
      const current = normalizeMemoryGuidance(this.config.memoryGuidance);
      const provided = Object.fromEntries(Object.entries(patch.memoryGuidance).filter(([, value]) => value !== undefined));
      nextGuidance = normalizeMemoryGuidance({ ...current, ...provided,
        rules: { ...current.rules, ...patch.memoryGuidance.rules } });
    }
    if (patch.maxSelfChars !== undefined) {
      const n = Number(patch.maxSelfChars);
      if (!Number.isInteger(n) || n < 500 || n > 200000) throw new Error('maxSelfChars 需在 500 ~ 200000 之间');
      this.config.maxSelfChars = n;
      this.facet.mem.maxSelfChars = n;
    }
    if (patch.pulseLimit !== undefined) {
      const n = Number(patch.pulseLimit);
      if (!Number.isInteger(n) || n < 0 || n > 30) throw new Error('pulseLimit 需在 0 ~ 30 之间');
      this.config.pulseLimit = n;
      this.facet.mem.pulseLimit = n;
    }
    if (patch.captureReasoning !== undefined) {
      this.config.captureReasoning = Boolean(patch.captureReasoning);
    }
    if (patch.rounds !== undefined) {
      const nextRounds = roundCaps(patch.rounds, { soft: 4, hard: 8 });
      this.config.rounds = nextRounds;
    }
    if (nextGuidance) this.config.memoryGuidance = nextGuidance;

    const cfgPath = join(this.loaded.rootDir, 'config.json');
    let diskCfg = {};
    if (existsSync(cfgPath)) {
      try { diskCfg = JSON.parse(readFileSync(cfgPath, 'utf8')); } catch {}
    }
    diskCfg.selfMem = {
      ...(diskCfg.selfMem || {}),
      maxSelfChars: this.config.maxSelfChars ?? this.facet.mem.maxSelfChars ?? 16000,
      pulseLimit: this.config.pulseLimit ?? this.facet.mem.pulseLimit ?? 6,
      captureReasoning: this.config.captureReasoning !== false,
      rounds: roundCaps(this.config.rounds, { soft: 4, hard: 8 }),
      memoryGuidance: normalizeMemoryGuidance(this.config.memoryGuidance),
    };
    mkdirSync(dirname(cfgPath), { recursive: true });
    writeFileSync(cfgPath, JSON.stringify(diskCfg, null, 2) + '\n', 'utf8');
    // maxSelfChars / pulseLimit / captureReasoning / rounds do not alter L0 prefix bytes;
    // keep prefixRevision stable so active conversation prefix caches remain valid.
    return await this.status();
  },
};
