/**
 * Pure formatting, dual-track classification, and L0 record projection helpers
 * for Self-Mem handoff navigation, unpromoted recall, and timeline views.
 */

export const OUTWARD_REPLY_TOOLS = new Set([
  'coo_mobile_reply',
  'console_send',
  'console_reply',
  'pet_say',
  'pet_ask',
]);

export const COODOCK_REPLY_ACTIONS = new Set(['reply', 'camera_say', 'room_post']);
export const SKIPPED_SOURCE_KINDS = new Set(['handoff', 'checkpoint', 'legacy-foundation-record']);

const EVENT_BLOCK_START_RE = /^(?:\[手机输入(?=[\s\]])|\[手机桌宠互动|Workspace job\s+\S+\s+(?:completed|failed)\b|A self-authored intention is due\b|\[system\]\s*上下文即将触发|\[系统\]\s*你刚才卡住了|\[(?:\d{2}-\d{2}\s+\S+\s+)?\d{2}:\d{2}\]\s*(?:\[(?:typed|voice|answer|touch)\]|控制台:))/i;
const STANDALONE_SYSTEM_START_RE = /^(?:Tina 每日健康：|\[空闲自动唤醒(?:\s*[·\]]|$))/;
const EVENT_FRAME_OUTPUT_RE = /^\[(?:\d+\s+new\s+events?\b|手机输入(?=[\s\]])|手机桌宠互动|(?:\d{2}-\d{2}\s+\S+\s+)?\d{2}:\d{2}\]\s*(?:\[(?:typed|voice|answer|touch)\]|控制台:))/m;

export function canonicalValue(value) {
  return JSON.stringify(value, (_k, v) => (
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]))
      : v
  ));
}

export function excerptText(value, max = 140) {
  return Array.from(String(value ?? '').replace(/\s+/gu, ' ').trim()).slice(0, max).join('');
}

export function textOf(record) {
  const item = record?.item;
  if (!item || ['reasoning', 'thinking', 'reasoning_text'].includes(item.type)) return '';
  if (item.type === 'function_call') return canonicalValue({ name: item.name, arguments: item.arguments });
  const value = item.content ?? item.output ?? item.summary;
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value
      .filter((p) => !['reasoning', 'thinking', 'reasoning_text', 'summary_text'].includes(p.type))
      .map((p) => p.text ?? p.refusal ?? '')
      .join('');
  }
  return '';
}

export function isPetTouchOnlyLine(line) {
  const s = String(line ?? '').trim();
  if (/^\[手机桌宠互动(?:汇总)?$/.test(s)) return true;
  if (/^\[手机桌宠互动(?:汇总)?[\s\]]/.test(s)) return true;
  return !s
    || /^\[\d+\s+new\s+events?\]$/i.test(s)
    || /^\[(?:result|arguments)\s+folded(?::[^\]]*)?\]$/i.test(s)
    || /^\[手机桌宠互动(?:[\s\]]|$)/.test(s)
    || /^最近互动：.*(?:小人|戳|摸|抱|抛)/.test(s)
    || s === '拿起了手机上的小人'
    || s === '放下了手机上的小人'
    || s === '戳了戳手机上的小人';
}

export function isDshRuntimeBoilerplate(text) {
  const s = String(text ?? '').trim();
  return /^Current runtime context\. This snapshot supersedes earlier runtime-context snapshots\./i.test(s)
    || /^\[model changed:/i.test(s);
}

export function isPollutedAssistantText(text) {
  const body = String(text ?? '').trim();
  return Boolean(body) && /<\/?tool_call\b/i.test(body);
}

export function isPollutedAssistantRecord(entry) {
  const item = entry?.item;
  return Boolean(item && item.type === 'message' && item.role === 'assistant' && isPollutedAssistantText(textOf(entry)));
}

const PHONE_HDR_PREFIX_RE = /^(?:\[手机输入(?=[\s\]])[^\]]*\]\s*)?/;

function stripPhoneHeader(text) {
  return String(text ?? '').trim().replace(PHONE_HDR_PREFIX_RE, '');
}

function isQqGroupBridgeBlock(s) {
  if (/^\s*\[手机输入(?=[\s\]])[^\]]*\bdevice_id=["']qq-group-bridge["']/im.test(s)) return true;
  return /^\[QQ群\s*·/.test(stripPhoneHeader(s));
}

function isPeerReportBlock(s) {
  if (/^\s*\[手机输入(?=[\s\]])[^\]]*\bdevice_id=["']tina-worker-stream["']/im.test(s)) return true;
  const body = stripPhoneHeader(s);
  if (/^\[副流回报[\s\]]/.test(body)) return true;
  return body === '[副流回报';
}

function isPeerDispatchBlock(s) {
  const body = stripPhoneHeader(s);
  if (/^\[主脑指令[\s\]]/.test(body)) return true;
  return body === '[主脑指令';
}

const WORKSPACE_JOB_STATES = new Set(['completed', 'failed', 'cancelled', 'canceled', 'timed-out', 'killed']);

function parseWorkspaceJobEvent(s) {
  const m = /^\s*Workspace job\s+(\S+)\s+([a-z-]+)(?:\s*\(([^)]+)\))?\s*:?\s*([\s\S]*)/i.exec(s);
  if (m && WORKSPACE_JOB_STATES.has(m[2].toLowerCase())) {
    return { jobId: m[1], status: m[2].toLowerCase(), extra: m[3] ?? '', rest: m[4] ?? '' };
  }
  const stall = /^\s*Workspace job\s+(\S+)\s+is still running with no new output for\s+([0-9.]+s)\s*([\s\S]*)/i.exec(s);
  if (stall) {
    return { jobId: stall[1], status: 'stalled', extra: stall[2], rest: stall[3] ?? '' };
  }
  return null;
}

function isExtraStandaloneStart(trimmed) {
  if (/^\[QQ群\s*·/.test(trimmed)) return true;
  if (/^\[副流回报[\s\]]/.test(trimmed)) return true;
  if (/^\[主脑指令[\s\]]/.test(trimmed)) return true;
  if (parseWorkspaceJobEvent(trimmed)) return true;
  return false;
}

export function isAutomationBlock(block) {
  const s = String(block ?? '').trim();
  if (!s) return false;
  if (isQqGroupBridgeBlock(s)) return true;
  if (isPeerReportBlock(s)) return true;
  if (isPeerDispatchBlock(s)) return true;
  if (parseWorkspaceJobEvent(s)) return true;
  return Boolean(s) && (
    /^\s*\[手机输入(?=[\s\]])[^\]]*\bdevice_id=["'](?:idle-wake-daemon|health-report-daemon)["']/im.test(s)
    || /^\s*\[空闲自动唤醒(?:\s*[·\]]|$)/m.test(s)
    || /^\s*Tina 每日健康：/m.test(s)
    || /^\s*Workspace job\s+\S+\s+(?:completed|failed)\b/im.test(s)
    || /^\s*A self-authored intention is due\b/im.test(s)
    || /^\s*\[system\]\s*上下文即将触发/im.test(s)
    || /^\s*\[系统\]\s*你刚才卡住了/m.test(s)
  );
}

function splitEventBlocks(text) {
  const blocks = [];
  let current = [];
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    if (isPetTouchOnlyLine(rawLine)) continue;
    const trimmed = rawLine.trim();
    const startsNew = EVENT_BLOCK_START_RE.test(trimmed)
      || (STANDALONE_SYSTEM_START_RE.test(trimmed) && !(current.length === 1 && /^\[手机输入(?=[\s\]])/.test(current[0].trim())));
    const extraStart = isExtraStandaloneStart(trimmed)
      && !(current.length === 1 && /^\[手机输入(?=[\s\]])[^\]]*\]\s*$/.test(current[0].trim()));
    if ((startsNew ? true : extraStart) && current.length) {
      blocks.push(current.join('\n'));
      current = [rawLine];
    } else {
      current.push(rawLine);
    }
  }
  if (current.length) blocks.push(current.join('\n'));
  return blocks;
}

export function partitionEventText(text) {
  const human = [];
  const system = [];
  for (const block of splitEventBlocks(text)) {
    if (isAutomationBlock(block)) {
      system.push(block);
    } else {
      const cleaned = block
        .split(/\r?\n/)
        .map((ln) => ln.replace(/^\[(手机输入)[^\]]*\]/u, '[$1]').trim())
        .filter(Boolean)
        .join(' ');
      if (cleaned) human.push(cleaned);
    }
  }
  return { human, system };
}

export function extractCleanSourceText(content, excludeAutomation = false) {
  const text = String(content ?? '');
  if (!excludeAutomation) return text;
  const { human, system } = partitionEventText(text);
  return system.length > 0 && human.length > 0 ? human.join(' / ') : text;
}

export function isAutomationNoise(text) {
  const s = String(text ?? '').trim();
  if (!s) return false;
  if (isDshRuntimeBoilerplate(s)) return true;
  const blocks = splitEventBlocks(s);
  return blocks.length > 0 && blocks.every(isAutomationBlock);
}

export function isEventFrameOutput(text, callId = '') {
  const out = String(text ?? '').trim();
  if (!out || out === 'Current turn ended.' || /^\[tool failed\]/i.test(out)) return false;
  return String(callId ?? '').startsWith('evf_') || EVENT_FRAME_OUTPUT_RE.test(out) || isAutomationNoise(out);
}

export function summarizeSingleSystemBlock(block) {
  const s = String(block ?? '').trim();
  if (isQqGroupBridgeBlock(s)) {
    const hdr = /\[QQ群\s*·\s*([^\]()]+?)(?:\s*\((\d+)\))?(?:\s*新消息)?\]/.exec(s);
    const gName = hdr && hdr[1] ? hdr[1].trim() : '';
    const gId = hdr && hdr[2] ? hdr[2] : '';
    const label = gName && gId ? `${gName}(${gId})` : (gName ? gName : (gId ? gId : 'QQ群'));
    const lines = s.split(/\r?\n/).map((ln) => ln.trim()).filter(Boolean);
    const starLines = lines.filter((ln) => ln.startsWith('* '));
    let body = '';
    if (starLines.length) {
      body = starLines[starLines.length - 1]
        .replace(/^\*\s*(?:\[[^\]]+\]\s*)?(?:msgId=\S+\s*)?/, '')
        .trim();
    } else {
      body = stripPhoneHeader(s)
        .replace(/^\[QQ群[^\]]*\]\s*/, '')
        .split(/\r?\n/)
        .map((ln) => ln.trim())
        .filter((ln) => ln && !ln.startsWith('发送命令:') && !ln.startsWith('提示：') && !ln.startsWith('群名：'))
        .join(' ');
    }
    const summaryBody = excerptText(body ? body : '新消息', 72);
    const keyPart = gId ? gId : (gName ? gName : 'unknown');
    return { tag: '[sys:qq-group]', detail: `${label}: ${summaryBody}`, collapseKey: `qq-group:${keyPart}` };
  }
  if (isPeerReportBlock(s)) {
    const taskId = (/\btask=([^\s\]]+)/i.exec(s) ?? [])[1] ?? '';
    const status = (/\bstatus=([^\s\]]+)/i.exec(s) ?? [])[1] ?? '';
    const body = stripPhoneHeader(s).replace(/^\[副流回报[^\]]*\]\s*/, '').trim();
    const parts = [taskId, status, excerptText(body, 64)].filter(Boolean);
    const detail = parts.length ? parts.join(' ') : '副流回报';
    return { tag: '[sys:peer-report]', detail, collapseKey: taskId ? `peer-report:${taskId}` : 'peer-report' };
  }
  if (isPeerDispatchBlock(s)) {
    const kind = (/\bkind=([^\s\]]+)/i.exec(s) ?? [])[1] ?? '';
    const taskId = (/\btask=([^\s\]]+)/i.exec(s) ?? [])[1] ?? '';
    const body = stripPhoneHeader(s)
      .replace(/^\[主脑指令[^\]]*\]\s*/, '')
      .split(/\r?\n/)
      .map((ln) => ln.trim())
      .filter((ln) => ln && !/^workdir:/i.test(ln) && !/^refs:/i.test(ln))
      .join(' ');
    const parts = [kind, taskId, excerptText(body, 64)].filter(Boolean);
    const detail = parts.length ? parts.join(' ') : '主脑指令';
    return { tag: '[sys:peer-dispatch]', detail, collapseKey: taskId ? `peer-dispatch:${taskId}` : 'peer-dispatch' };
  }
  const jobInfo = parseWorkspaceJobEvent(s);
  if (jobInfo) {
    const shortId = jobInfo.jobId.slice(0, 8);
    const tail = excerptText(jobInfo.rest, 60);
    return {
      tag: `[sys:job:${jobInfo.status}]`,
      detail: `${shortId} ${jobInfo.status}${jobInfo.extra ? ` (${jobInfo.extra})` : ''}${tail ? ` ${tail}` : ''}`,
      collapseKey: `job:${jobInfo.status}:${shortId}`,
    };
  }
  if (/idle-wake-daemon/i.test(s) || /^\[空闲自动唤醒/m.test(s)) {
    const mode = /\[空闲自动唤醒(?:\s*·\s*([^\]\s]+))?\]/.exec(s)?.[1];
    const detail = `空闲自动唤醒${mode ? `·${mode}` : ''}`;
    return { tag: '[sys:idle-wake]', detail, collapseKey: `idle-wake:${detail}` };
  }
  if (/health-report-daemon/i.test(s) || /^Tina 每日健康：/m.test(s)) {
    const body = s.replace(/^\[手机输入[^\]]*\]\s*/m, '').replace(/^Tina 每日健康：\s*/m, '');
    return { tag: '[sys:health-report]', detail: excerptText(body, 96), collapseKey: 'health-report' };
  }
  const jobMatch = /Workspace job\s+(\S+)\s+(completed|failed)(?:\s*\(([^)]+)\))?\s*:?\s*([\s\S]*)/i.exec(s);
  if (jobMatch) {
    const [, jobId, rawStatus, extra, rest] = jobMatch;
    const status = rawStatus.toLowerCase();
    const shortId = jobId.slice(0, 8);
    const tail = excerptText(rest, 60);
    return {
      tag: `[sys:job:${status}]`,
      detail: `${shortId} ${status}${extra ? ` (${extra})` : ''}${tail ? ` ${tail}` : ''}`,
      collapseKey: `job:${status}:${shortId}`,
    };
  }
  if (/^A self-authored intention is due\b/i.test(s)) {
    const rest = s.replace(/^A self-authored intention is due[^\n]*\n?/i, '').trim();
    let detail = excerptText(rest, 80) || 'intention due';
    let id = '';
    try {
      const obj = JSON.parse(rest);
      if (obj?.id || obj?.text) {
        id = String(obj.id || '');
        detail = `${id ? `${id}: ` : ''}${excerptText(obj.text || '', 64)}`;
      }
    } catch {
      const idMatch = /"id"\s*:\s*"([^"]+)"/.exec(rest);
      if (idMatch) {
        id = idMatch[1];
        detail = `${id}: ${excerptText(rest, 64)}`;
      }
    }
    return { tag: '[sys:intention]', detail, collapseKey: id ? `intention:${id}` : 'intention' };
  }
  if (/上下文即将触发/.test(s)) {
    return { tag: '[sys:handoff-pressure]', detail: '上下文即将触发交接提醒', collapseKey: 'handoff-pressure' };
  }
  if (/你刚才卡住了/.test(s)) {
    return { tag: '[sys:stall]', detail: excerptText(s.replace(/^\[系统\]\s*/, ''), 80), collapseKey: 'stall' };
  }
  return { tag: '[sys:event]', detail: excerptText(s, 96), collapseKey: `event:${excerptText(s, 40)}` };
}

export function formatSystemSummary(blocks) {
  const parsed = (Array.isArray(blocks) ? blocks : [blocks]).map(summarizeSingleSystemBlock);
  if (parsed.length === 1) {
    return { summary: `${parsed[0].tag} ${parsed[0].detail}`, collapseKey: parsed[0].collapseKey };
  }
  return {
    summary: excerptText(parsed.map((p) => `${p.tag} ${p.detail}`).join(' / '), 160),
    collapseKey: parsed.map((p) => p.collapseKey).join('|'),
  };
}

export function collapseSystemEntries(entries, maxItems = 6) {
  const byKey = new Map();
  const order = [];
  for (const item of entries) {
    const key = item.collapseKey || item.line;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { ...item, count: 1 });
      order.push(key);
    } else {
      existing.count += 1;
      existing.line = item.line;
    }
  }
  return order.map((key) => {
    const item = byKey.get(key);
    return item.count > 1 ? `${item.line} (×${item.count})` : item.line;
  }).slice(-maxItems);
}

const FAILED_RECEIPT_STATES = new Set(['error', 'failed', 'rejected', 'cancelled', 'canceled', 'timeout', 'denied', 'dropped']);
const CONFIRMED_RECEIPT_STATES = new Set(['ok', 'sent', 'delivered', 'queued', 'queued_for_phone', 'accepted', 'posted', 'shown', 'displayed']);
const EXPLICIT_FAILURE_OUTPUT_RE = /^(?:\[tool failed\]|\[(?:pet_say|pet_ask|console_send|console_reply)[^\]]*(?:没执行|失败|failed|error)|星邮操作失败)/i;
const EXPLICIT_CONFIRMED_TEXT_RE = /^(?:\[sent\]|已开始显示|问题已弹出|已弹出提问|气泡已显示)/i;

export function classifyReplyReceipt(rawOutput) {
  const out = String(rawOutput ?? '').trim();
  if (!out || EXPLICIT_FAILURE_OUTPUT_RE.test(out)) return 'failed';
  if (out.startsWith('{') || out.startsWith('[')) {
    try {
      const receipt = JSON.parse(out);
      if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return 'unconfirmed';
      const statusLower = typeof receipt.status === 'string' ? receipt.status.trim().toLowerCase() : '';
      const stateLower = typeof receipt.state === 'string' ? receipt.state.trim().toLowerCase() : '';
      if (receipt.error || receipt.ok === false || FAILED_RECEIPT_STATES.has(statusLower) || FAILED_RECEIPT_STATES.has(stateLower)) {
        return 'failed';
      }
      if (
        receipt.ok === true || receipt.delivered === true || receipt.queued === true || receipt.sent === true
        || CONFIRMED_RECEIPT_STATES.has(statusLower) || CONFIRMED_RECEIPT_STATES.has(stateLower)
      ) {
        return 'confirmed';
      }
      const hasPresent = (v) => v !== undefined && v !== null && String(v).trim() !== '';
      const hasConflictingState = (hasPresent(receipt.state) && !CONFIRMED_RECEIPT_STATES.has(stateLower))
        || (hasPresent(receipt.status) && !CONFIRMED_RECEIPT_STATES.has(statusLower));
      if (!hasConflictingState && (receipt.id || receipt.operation_id || receipt.message_id || receipt.post_id || receipt.server_seq != null)) {
        return 'confirmed';
      }
      return 'unconfirmed';
    } catch { /* non-JSON text handled below */ }
  }
  return EXPLICIT_CONFIRMED_TEXT_RE.test(out) ? 'confirmed' : 'unconfirmed';
}

export function extractOutwardReplyFromCall(name, rawArguments, { confirmed = true } = {}) {
  if (!name || !confirmed) return null;
  try {
    if (name === 'coodock_use') {
      const args = JSON.parse(rawArguments || '{}');
      if (!COODOCK_REPLY_ACTIONS.has(args.action)) return null;
      const payload = typeof args.argsJson === 'string'
        ? JSON.parse(args.argsJson || '{}')
        : (args.argsJson && typeof args.argsJson === 'object' ? args.argsJson : args);
      const text = payload?.text ?? payload?.message ?? args?.text ?? '';
      return typeof text === 'string' && text.trim() ? { label: `reply:coodock:${args.action}`, text } : null;
    }
    if (name === 'starpost_use') {
      const action = JSON.parse(rawArguments || '{}');
      if (action.family !== 'mobile' || action.action !== 'send') return null;
      const message = JSON.parse(action.argsJson || '{}');
      return typeof message.text === 'string' && message.text.trim() ? { label: 'reply:starpost', text: message.text } : null;
    }
    if (OUTWARD_REPLY_TOOLS.has(name)) {
      const parsed = JSON.parse(rawArguments || '{}');
      const text = parsed.text ?? parsed.script ?? parsed.question ?? '';
      return typeof text === 'string' && text.trim() ? { label: `reply:${name}`, text } : null;
    }
  } catch { /* Non-JSON or unrelated action stays an ordinary tool call. */ }
  return null;
}

function classifyPartitionedBody(body, { humanMax = 180, includeSystem = true } = {}) {
  const { human, system } = partitionEventText(body);
  if (human.length) return { track: 'human', text: excerptText(human.join(' / '), humanMax) };
  if (includeSystem && system.length) {
    const { summary, collapseKey } = formatSystemSummary(system);
    return { track: 'system', text: summary, collapseKey };
  }
  return null;
}

/**
 * Single classification kernel for stored L0 `source_turns` rows, shared by
 * `timeline` (daily vs ops projection) and `recallUnpromoted` (human/reply recall).
 */
export async function classifyStoredSource(row, { skipAutomation = false, allowDaily = true, resolveReceipt = null } = {}) {
  const content = row?.content;
  if (!content || !content.trim() || SKIPPED_SOURCE_KINDS.has(row.kind) || row.role === 'trace') return null;

  if (row.kind === 'context' && row.role === 'function_call') {
    if (!allowDaily) return null;
    let call;
    try { call = JSON.parse(content); } catch { return null; }
    const candidate = extractOutwardReplyFromCall(call?.name, call?.arguments, { confirmed: true });
    if (!candidate || !resolveReceipt || await resolveReceipt(row) !== 'confirmed') return null;
    return { notebook: 'daily', snippet: `[${candidate.label}] ${excerptText(candidate.text, 180)}` };
  }

  if (row.kind === 'context' && row.role === 'function_call_output') {
    if (!isEventFrameOutput(content)) return null;
    const part = classifyPartitionedBody(content, { humanMax: 180, includeSystem: !skipAutomation });
    return part ? { notebook: part.track === 'human' ? 'daily' : 'ops', snippet: part.text } : null;
  }

  if (row.kind === 'event') {
    if (isDshRuntimeBoilerplate(content)) return null;
    if (row.role === 'internal') {
      return !skipAutomation && isAutomationNoise(content)
        ? { notebook: 'ops', snippet: formatSystemSummary(content).summary }
        : null;
    }
    const part = classifyPartitionedBody(content, { humanMax: 180, includeSystem: !skipAutomation });
    return part ? { notebook: part.track === 'human' ? 'daily' : 'ops', snippet: part.text } : null;
  }

  if (row.kind === 'context' || ['system', 'developer', 'internal'].includes(row.role)) {
    return !skipAutomation && !isDshRuntimeBoilerplate(content) && isAutomationNoise(content)
      ? { notebook: 'ops', snippet: formatSystemSummary(content).summary }
      : null;
  }

  if (row.role === 'tool') return null;
  if (row.role === 'assistant') {
    if (isPollutedAssistantText(content) || isDshRuntimeBoilerplate(content)) return null;
    const snippet = excerptText(content, 180);
    return snippet ? { notebook: 'daily', snippet } : null;
  }

  if (isDshRuntimeBoilerplate(content)) return null;
  const part = classifyPartitionedBody(content, { humanMax: 180, includeSystem: !skipAutomation });
  return part ? { notebook: part.track === 'human' ? 'daily' : 'ops', snippet: part.text } : null;
}

export function formatHandoffEntry(entry, ref, normalizeFn, confirmedReplyCallIds, _failedToolCallIds) {
  const item = entry?.item;
  if (!item || ['reasoning', 'thinking', 'reasoning_text'].includes(item.type)) return null;

  if (item.type === 'function_call') {
    if (item.name === 'end_turn' || item.name === 'external_event_frame') return null;
    const confirmed = Boolean(item.call_id && confirmedReplyCallIds?.has(item.call_id));
    const reply = extractOutwardReplyFromCall(item.name, item.arguments, { confirmed });
    if (reply) return { kind: 'human', line: `${ref} [${reply.label}] ${excerptText(reply.text, 160)}` };
    try { JSON.parse(item.arguments || '{}'); } catch { return null; }
    return { kind: 'tool', line: `${ref} [tool:${item.name}] ${excerptText(item.arguments, 100)}` };
  }

  if (item.type === 'function_call_output') {
    const out = textOf(entry).trim();
    if (!out || out === 'Current turn ended.' || /^\[tool failed\]/i.test(out)) return null;
    if (isEventFrameOutput(out, item.call_id)) {
      const part = classifyPartitionedBody(out, { humanMax: 180, includeSystem: true });
      if (!part) return null;
      return part.track === 'human'
        ? { kind: 'human', line: `${ref} [user:events] ${part.text}` }
        : { kind: 'system', line: `${ref} ${part.text}`, collapseKey: part.collapseKey };
    }
    return { kind: 'tool', line: `${ref} [result] ${excerptText(out, 120)}` };
  }

  if (isPollutedAssistantRecord(entry)) return null;
  const native = entry.context?.native?.event;
  const parsed = native && normalizeFn ? normalizeFn(native) : null;
  const role = parsed?.role ?? item.role ?? item.type;
  const body = parsed?.text || textOf(entry);
  if (isDshRuntimeBoilerplate(body)) return null;

  if (role === 'system' || role === 'developer' || role === 'internal') {
    const clean = String(body ?? '').trim();
    if (!clean) return null;
    const { summary, collapseKey } = formatSystemSummary(clean);
    return { kind: 'system', line: `${ref} ${summary}`, collapseKey };
  }

  if (role === 'user' || role === 'external') {
    const part = classifyPartitionedBody(body, { humanMax: 160, includeSystem: true });
    if (!part) return null;
    return part.track === 'human'
      ? { kind: 'human', line: `${ref} [${excerptText(role, 24)}] ${part.text}` }
      : { kind: 'system', line: `${ref} ${part.text}`, collapseKey: part.collapseKey };
  }

  const snippet = excerptText(body, 160);
  return snippet ? { kind: 'human', line: `${ref} [${excerptText(role, 24)}] ${snippet}` } : null;
}

export function formatHandoffLine(entry, ref, normalizeFn, confirmedReplyCallIds, _failedToolCallIds) {
  return formatHandoffEntry(entry, ref, normalizeFn, confirmedReplyCallIds, _failedToolCallIds)?.line ?? null;
}
