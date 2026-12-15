/**
 * L0 salience classifier — the single place that decides how much a stored
 * original is worth to *recall*. The archive keeps everything verbatim; this
 * module only decides which lane (if any) a row enters in the recall index and
 * which text represents it there.
 *
 * Pure: no I/O, no clocks. Input is the `source_turns` row shape
 * `{ kind, role, content }` plus an optional paired tool name.
 *
 * Tiers, from most to least valuable for recall:
 *   said  what a person said, or what Tina actually delivered/answered
 *   sys   automation events (idle wake, job completion, health reports)
 *   did   tool calls: what was attempted (command, edit, intention)
 *   saw   tool outputs: what came back
 *   bulk  cold archive: imported table rows, workspace documents, and handoff /
 *         checkpoint digests (derived from rows that are indexed themselves)
 *   echo  copies of memory itself: retrieval calls and their results, note or
 *         canvas writes (already indexed as notes), system-prompt snapshots,
 *         runtime boilerplate
 *   void  no text at all (streaming traces, bare markers)
 */
import {
  OUTWARD_REPLY_TOOLS,
  extractOutwardReplyFromCall,
  formatSystemSummary,
  isAutomationNoise,
  isDshRuntimeBoilerplate,
  isEventFrameOutput,
  isPollutedAssistantText,
  partitionEventText,
} from './handoff-format.mjs';

export const TIERS = Object.freeze(['said', 'sys', 'did', 'saw', 'bulk', 'echo', 'void']);
export const LANES = Object.freeze(['talk', 'work', 'bulk']);
export const TIER_LANE = Object.freeze({ said: 'talk', sys: 'work', did: 'work', saw: 'work', bulk: 'bulk', echo: null, void: null });

/**
 * Ranking prior per tier. Grounded in which hits Tina actually opened after real searches
 * (14 days of production calls, default scope): per unit of exposure, speech and tool calls
 * were opened about equally often, tool outputs about a third as often, and retrieval echoes
 * (which filled half of all result slots) almost never.
 */
export const TIER_PRIOR = Object.freeze({ said: 1.0, did: 0.9, saw: 0.45, sys: 0.4, bulk: 0.35, echo: 0, void: 0 });

/**
 * Indexed text is capped per tier: recall needs the gist, the archive keeps the rest.
 * `did` must cover a whole shell command (p90 of real call arguments is ~2.5k chars).
 */
export const RECALL_TEXT_CAP = Object.freeze({ said: 24000, sys: 400, did: 4000, saw: 4000, bulk: 2400 });

// Retrieval calls only ever return copies of rows that are indexed themselves.
const MEMORY_READ_TOOLS = new Set([
  'mem_search', 'mem_read', 'mem_timeline', 'mem_recall_unpromoted', 'self_memory_read',
  'mem_handoff_context', 'read_source_page', 'lmem_search', 'lmem_read',
]);
// These writes land in the Git archive and are indexed there as notes/canvas revisions.
const MEMORY_MIRRORED_WRITE_TOOLS = new Set(['mem_note', 'mem_bookmark', 'self_memory_patch', 'lmem_write']);
const FLOW_TOOLS = new Set(['end_turn', 'external_event_frame']);

export const isMemoryEchoTool = (name) => MEMORY_READ_TOOLS.has(name) || MEMORY_MIRRORED_WRITE_TOOLS.has(name);

/** `function_call` rows store `canonical({ name, arguments })`; returns null when the row is not such a call. */
export function parseStoredCall(content) {
  const text = String(content ?? '');
  if (text.length < 10 || text[0] !== '{') return null;
  try {
    const call = JSON.parse(text);
    if (!call || typeof call.name !== 'string' || !call.name) return null;
    return { name: call.name, arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {}) };
  } catch {
    // Truncated or non-JSON payload: recover the tool name only.
    const m = /"name":"([A-Za-z0-9_.:-]{1,80})"\}?\s*$/.exec(text.slice(-120));
    return m ? { name: m[1], arguments: '' } : null;
  }
}

function ledgerCallText(rawArguments) {
  try {
    const args = JSON.parse(rawArguments || '{}');
    const action = String(args.action ?? 'read').toLowerCase();
    if (action === 'read') return null;
    const body = [args.summary, args.newText].filter((v) => typeof v === 'string' && v.trim()).join('\n');
    return body.trim() ? body : null;
  } catch {
    return null;
  }
}

function clip(text, max) {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  const tail = Math.min(500, Math.floor(max / 5));
  return `${s.slice(0, max - tail)}\n…\n${s.slice(-tail)}`;
}

/** Old rows carry no call pairing; memory-tool results are recognisable by their envelope. */
const MEMORY_OUTPUT_HEAD_RE = /^(?:\{"(?:query":"(?:[^"\\]|\\.)*","totalReturned":|notebook":"(?:all|daily|ops|watchlist)"|scanned":\d|applied":(?:true|false)|noteId":|bookmarkId":|ok":true,"agentId":|type":"(?:source|note|self|bot|guide|seed)"|agentId":"[^"]*","channel":"[^"]*","content":)|刚收拢的上一窗口)/;
const MEMORY_OUTPUT_TAIL_RE = /\[truncated: \d+ more chars; call mem_read with the same ref and offset=\d+\]\s*$/;

export function looksLikeMemoryToolOutput(content) {
  const text = String(content ?? '');
  return MEMORY_OUTPUT_HEAD_RE.test(text.slice(0, 160)) || MEMORY_OUTPUT_TAIL_RE.test(text.slice(-120));
}

const result = (tier, text, extra) => ({
  tier,
  lane: TIER_LANE[tier],
  text: TIER_LANE[tier] ? clip(text, RECALL_TEXT_CAP[tier]) : '',
  ...extra,
});

function fromEventBody(body) {
  const { human, system } = partitionEventText(body);
  if (human.length) return result('said', human.join(' / '), { speaker: 'user' });
  if (system.length) return result('sys', formatSystemSummary(system).summary);
  return result('void', '');
}

/**
 * @param {{kind?: string, role?: string|null, content?: string}} row
 * @param {{tool?: string|null}} [ctx] paired tool name for `function_call_output` rows when known
 * @returns {{tier: string, lane: string|null, text: string, tool?: string, speaker?: string, label?: string}}
 *   `text` is what represents the row in recall (indexed and shown); empty for echo/void.
 */
export function classifySignal(row, ctx = {}) {
  const kind = String(row?.kind || 'conversation');
  const role = row?.role ?? null;
  const content = String(row?.content ?? '');
  if (!content.trim() || role === 'trace' || role === 'reasoning') return result('void', '');
  if (kind === 'handoff' || kind === 'checkpoint') return result('bulk', content);
  if (kind === 'legacy-foundation-record' || kind === 'document' || kind === 'attachment') return result('bulk', content);

  if (kind === 'context' && role === 'function_call') {
    const call = parseStoredCall(content);
    if (!call) return result('did', content);
    const { name } = call;
    if (FLOW_TOOLS.has(name)) return result('void', '', { tool: name });
    const reply = extractOutwardReplyFromCall(name, call.arguments, { confirmed: true });
    if (reply) return result('said', reply.text, { tool: name, speaker: 'tina', label: reply.label });
    if (name === 'mem_ledger') {
      const ledgerText = ledgerCallText(call.arguments);
      return ledgerText ? result('did', ledgerText, { tool: name }) : result('echo', '', { tool: name });
    }
    if (isMemoryEchoTool(name)) return result('echo', '', { tool: name });
    return result('did', call.arguments, { tool: name });
  }

  if (kind === 'context' && role === 'function_call_output') {
    const tool = ctx.tool ?? null;
    const extra = tool ? { tool } : undefined;
    if (content.trim() === 'Current turn ended.' || tool === 'end_turn') return result('void', '', extra);
    if (tool === 'external_event_frame' || (!tool && isEventFrameOutput(content))) return { ...fromEventBody(content), ...extra };
    // The envelope check also runs for paired rows: positional pairing of legacy rows can drift.
    if ((tool && (isMemoryEchoTool(tool) || tool === 'mem_ledger')) || looksLikeMemoryToolOutput(content)) return result('echo', '', extra);
    // Delivery receipt of a reply whose text is indexed from its call.
    if (tool && OUTWARD_REPLY_TOOLS.has(tool) && content.length <= 400) return result('echo', '', extra);
    return result('saw', content, extra);
  }

  if (kind === 'context' && role === 'tool') return result('saw', content);

  if (kind === 'event') {
    if (isDshRuntimeBoilerplate(content)) return result('echo', '');
    if (role === 'internal') return isAutomationNoise(content) ? result('sys', formatSystemSummary(content).summary) : result('echo', '');
    return fromEventBody(content);
  }

  if (kind === 'context' || role === 'system' || role === 'developer' || role === 'internal') {
    if (isDshRuntimeBoilerplate(content)) return result('echo', '');
    return isAutomationNoise(content) ? result('sys', formatSystemSummary(content).summary) : result('echo', '');
  }

  if (role === 'tool') return result('saw', content);
  if (role === 'assistant') {
    if (isPollutedAssistantText(content) || isDshRuntimeBoilerplate(content)) return result('echo', '');
    return result('said', content, { speaker: 'assistant' });
  }
  if (isDshRuntimeBoilerplate(content)) return result('echo', '');
  return fromEventBody(content);
}

/** Who/what a hit is, in a handful of characters. */
export function signalLabel(row, sig) {
  if (sig.tier === 'said') return sig.speaker === 'tina' ? (sig.label || 'reply') : (row.role || sig.speaker || 'user');
  if (sig.tier === 'did') return `call:${sig.tool || 'tool'}`;
  if (sig.tier === 'saw') return sig.tool ? `result:${sig.tool}` : 'result';
  if (sig.tier === 'sys') return 'system-event';
  return row.kind || sig.tier;
}
