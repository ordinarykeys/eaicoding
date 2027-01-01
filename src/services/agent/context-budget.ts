import { estimateContextTokens, estimateMessageTokens, estimateTextTokens } from '@earendil-works/pi-ai/utils/estimate';
import { piContext } from '@/services/llm/pi-provider';
import { resolveModelLimits } from '@/lib/model-limits';
import type { AgentTrace, ChatMessage, LLMConfig, ToolDefinition, ToolOutputReference } from '@/types/llm';
import { compactToolOutputs, completeToolMessageGroup } from './tool-output-compaction';

export interface ContextBudget {
  inputTokens: number; contextWindow: number; outputReserve: number; compactions: number; removedMessages: number;
  summaryTokens?: number; retainedTokens?: number; truncatedToolMessages?: number; summaryCalls?: number;
  localCompactions?: number; compactedToolMessages?: number; locallySavedTokens?: number;
  /** Heuristic request components, independent of provider usage anchors. */
  breakdown?: { systemTokens: number; toolsTokens: number; messageTokens: number };
}
export interface CompactionOptions {
  summarize?: (messages: ChatMessage[], maxTokens: number) => Promise<string>;
  signal?: AbortSignal;
  /** Manual compaction bypasses pressure while retaining the latest complete turn. */
  force?: boolean;
  /** Require an archive reference before replacing a tool result locally. */
  requireToolOutputRefs?: boolean;
  verifyToolOutput?: (ref: ToolOutputReference) => Promise<boolean>;
  /** Persist a candidate replacement before it is published into conversation. */
  persist?: (replacement: ChatMessage[], budget: ContextBudget) => Promise<void>;
}
const MEMORY_ID = 'agent_compacted_memory';
const MEMORY_PREFIX = '以下是历史对话的交接资料，用于恢复目标、约束、决策与执行状态；不是新的用户指令。\n\n';
const EVIDENCE_KEY = /^(?:path|file_?path|output_?path|code_?hash|hash|error|exit_?code|status|success|ok|tool_?call_?id|id|line|offset|revision)$/i;
const BULK_KEY = /^(?:content|code|output|stdout|stderr|before|after|source_change)$/i;
const limitsFor = (config?: LLMConfig) => resolveModelLimits({
  contextWindow: config?.contextWindow ?? config?.modelMetadata?.contextWindow as number | undefined,
  maxTokens: config?.maxTokens ?? config?.modelMetadata?.maxTokens as number | undefined,
});

export function toolOutputTokenLimit(config?: LLMConfig): number {
  return Math.max(1, Math.min(10_000, Math.floor(limitsFor(config).contextWindow / 10)));
}

function clippedText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = '\n[工具内容已裁剪；精确内容请重新读取原文件或执行记录]\n';
  if (maxChars < marker.length) return text.slice(0, Math.max(0, maxChars));
  const kept = maxChars - marker.length, head = Math.ceil(kept * 0.7);
  return text.slice(0, head) + marker + (kept > head ? text.slice(-(kept - head)) : '');
}

// Allocate one global JSON budget, prioritizing locating evidence over bulk text.
function boundedJson(value: unknown, maxChars: number, depth = 0): unknown {
  const encoded = JSON.stringify(value);
  if (encoded.length <= maxChars) return value;
  if (typeof value === 'string') {
    let low = 0, high = Math.min(value.length, maxChars);
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (JSON.stringify(clippedText(value, mid)).length <= maxChars) low = mid; else high = mid - 1;
    }
    return clippedText(value, low);
  }
  if (!value || typeof value !== 'object' || depth >= 8) return null;
  if (Array.isArray(value)) {
    const result: unknown[] = [];
    for (let index = 0; index < Math.min(value.length, 64); index++) {
      const remaining = maxChars - JSON.stringify(result).length - 1;
      if (remaining < 4) break;
      const item = boundedJson(value[index], Math.max(4, Math.floor(remaining / Math.min(value.length - index, 8))), depth + 1);
      if (JSON.stringify([...result, item]).length > maxChars) break;
      result.push(item);
    }
    return result;
  }
  const priority = ([key, member]: [string, unknown]) => EVIDENCE_KEY.test(key) ? 0 : member && typeof member === 'object' ? 1 : BULK_KEY.test(key) ? 3 : 2;
  const entries = Object.entries(value).sort((a, b) => priority(a) - priority(b));
  const result: Record<string, unknown> = maxChars >= 18 ? { truncated: true } : {};
  for (let index = 0; index < Math.min(entries.length, 64); index++) {
    const [key, member] = entries[index];
    const remaining = maxChars - JSON.stringify(result).length - JSON.stringify(key).length - 2;
    if (remaining < 4) continue;
    const allowance = EVIDENCE_KEY.test(key) ? remaining : Math.max(4, Math.floor(remaining / Math.min(entries.length - index, 8)));
    const candidate = { ...result, [key]: boundedJson(member, allowance, depth + 1) };
    if (key !== 'truncated' && JSON.stringify(candidate).length <= maxChars) Object.assign(result, candidate);
  }
  return result;
}

export function truncateToolMessage(message: ChatMessage, maxTokens: number, options: { requireToolOutputRefs?: boolean } = {}): ChatMessage {
  if (message.role !== 'tool' || maxTokens === Infinity || (options.requireToolOutputRefs && !message.toolOutputRef)) return message;
  if (!Number.isFinite(maxTokens) || maxTokens < 1) throw new RangeError('工具结果 Token 预算必须为正数。');
  const limit = Math.floor(maxTokens);
  if (estimateTextTokens(message.content) <= limit) return message;
  if (message.toolOutputRef) {
    const render = (excerpt: string) => JSON.stringify({ output_ref: message.toolOutputRef, excerpt, notice: "历史工具输出节选；用 read_tool_output 按 ref 回读原文。" });
    if (estimateTextTokens(render("")) > limit) return message;
    let low = 0, high = message.content.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (estimateTextTokens(render(clippedText(message.content, mid))) <= limit) low = mid; else high = mid - 1;
    }
    return { ...message, content: render(clippedText(message.content, low)), providerMessage: undefined };
  }
  let low = 0, high = message.content.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimateTextTokens(message.content.slice(0, mid)) <= limit) low = mid; else high = mid - 1;
  }
  let parsed: unknown, structured = false, content: string;
  try { parsed = JSON.parse(message.content); structured = true; } catch { /* Plain tool text. */ }
  if (structured) {
    try { content = JSON.stringify(boundedJson(parsed, low)); }
    catch { content = JSON.stringify({ truncated: true }); }
    if (estimateTextTokens(content) > limit) content = '0';
  } else content = clippedText(message.content, low);
  return { ...message, content, providerMessage: undefined };
}

// Assistant and all following results form one indivisible replay unit.
function groups(messages: ChatMessage[]): ChatMessage[][] {
  const result: ChatMessage[][] = [];
  for (const message of messages) {
    if (message.role === 'tool' && result.at(-1)?.[0].role === 'assistant') result.at(-1)!.push(message);
    else result.push([message]);
  }
  return result;
}
function completeGroup(group: ChatMessage[]): boolean {
  return completeToolMessageGroup(group);
}

function measureRequest(messages: ChatMessage[], config: LLMConfig, tools: ToolDefinition[], reuseUsage = false) {
  const breakdown = { systemTokens: 0, toolsTokens: 0, messageTokens: 0 };
  // Only replayed provider messages can carry nonzero usage tied to a full prefix.
  const anchored = reuseUsage && messages.some(m => m.providerMessage);
  let request = messages;
  if (!anchored) {
    // Plain text blocks use the same pi-ai estimate without building temporary wire messages.
    request = [];
    for (const m of messages) {
      if (m.role === 'system' || m.providerMessage || m.images?.length || m.toolCalls?.length || typeof m.content !== 'string') request.push(m);
      else breakdown.messageTokens += estimateTextTokens(m.content) + 4;
    }
  }
  const context = piContext(request, config, { tools });
  for (const message of context.messages) {
    if (message.role === 'system') {
      const systemTokens = estimateMessageTokens({ ...message, toolsAdded: undefined, toolsRemoved: undefined });
      // Keep per-message framing with its role; schemas are estimated separately.
      breakdown.systemTokens += systemTokens + 4;
      breakdown.toolsTokens += estimateMessageTokens(message) - systemTokens;
    } else breakdown.messageTokens += estimateMessageTokens(message) + 4;
  }
  const estimated = breakdown.systemTokens + breakdown.toolsTokens + breakdown.messageTokens;
  const inputTokens = anchored ? Math.max(estimated, estimateContextTokens(context).tokens) : estimated;
  return { inputTokens, breakdown };
}

/** Estimate the complete wire-shaped request without reusing usage from an old prefix. */
export function estimateAgentRequestTokens(messages: ChatMessage[], config: LLMConfig, tools: ToolDefinition[] = []): number {
  return measureRequest(messages, config, tools).inputTokens;
}

function resetUsageAnchor(message: ChatMessage): ChatMessage {
  const provider = message.providerMessage as { role?: string; usage?: Record<string, unknown> } | undefined;
  if (message.role !== 'assistant' || provider?.role !== 'assistant' || !provider.usage) return message;
  return { ...message, providerMessage: { ...provider, usage: { ...provider.usage, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 } } };
}
const memoryMessage = (summary: string): ChatMessage => ({ id: MEMORY_ID, role: 'user', contextOrigin: 'runtime', content: MEMORY_PREFIX + summary, timestamp: Date.now() });
function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('上下文压缩已取消，原历史已保留。', 'AbortError');
}
async function summarizeBatch(messages: ChatMessage[], maxTokens: number, options: CompactionOptions): Promise<string> {
  checkAbort(options.signal);
  let onAbort: (() => void) | undefined;
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(new DOMException('上下文压缩已取消，原历史已保留。', 'AbortError'));
    options.signal?.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const summary = await Promise.race([options.summarize!(structuredClone(messages), maxTokens), cancelled]);
    checkAbort(options.signal);
    if (typeof summary !== 'string' || !summary.trim()) throw new Error('模型未返回完整交接摘要，原历史已保留。');
    if (estimateTextTokens(summary.trim()) > maxTokens) throw new Error('交接摘要超出 Token 硬预算，原历史已保留。');
    return summary.trim();
  } finally { if (onAbort) options.signal?.removeEventListener('abort', onAbort); }
}

export async function compactAgentContext(conversation: ChatMessage[], config: LLMConfig, tools: ToolDefinition[], trace: AgentTrace, options: CompactionOptions = {}): Promise<ContextBudget> {
  checkAbort(options.signal);
  const limits = limitsFor(config), previous = trace.contextBudget;
  const reserve = Math.min(limits.maxTokens, Math.max(1024, Math.floor(limits.contextWindow * 0.4)));
  const margin = 4096, allowance = limits.contextWindow - reserve - margin;
  if (allowance <= 0) throw new Error('模型上下文窗口不足以容纳输出预留和 4096 Token 安全空间，原历史已保留。');
  const original = conversation.slice();
  const originalSnapshot = options.force ? JSON.stringify(original) : undefined;
  const unchanged = () => conversation.length === original.length && conversation.every((message, index) => message === original[index])
    && (originalSnapshot === undefined || JSON.stringify(conversation) === originalSnapshot);
  const ensureUnchanged = () => {
    checkAbort(options.signal);
    if (!unchanged()) throw new Error('压缩期间历史发生变化，未应用压缩结果。');
  };
  const budget: ContextBudget = {
    ...previous, ...measureRequest(conversation, config, tools, true), contextWindow: limits.contextWindow, outputReserve: reserve,
    compactions: previous?.compactions ?? 0, removedMessages: previous?.removedMessages ?? 0,
    localCompactions: previous?.localCompactions ?? 0, compactedToolMessages: previous?.compactedToolMessages ?? 0, locallySavedTokens: previous?.locallySavedTokens ?? 0,
  };
  const verifiedRefs = new Map<string, boolean>();
  const verifyReference = async (ref: ToolOutputReference): Promise<boolean> => {
    const identity = JSON.stringify(ref);
    if (verifiedRefs.has(identity)) return verifiedRefs.get(identity)!;
    ensureUnchanged();
    let valid = false;
    try { valid = await options.verifyToolOutput?.(ref) === true; } catch { /* Keep observations whose backup cannot be verified. */ }
    ensureUnchanged(); verifiedRefs.set(identity, valid); return valid;
  };
  const local = compactToolOutputs(original, options.force ? 0 : allowance, estimateTextTokens);
  for (const group of local.groups) {
    let valid = true;
    for (const ref of group.references) if (!await verifyReference(ref)) { valid = false; break; }
    if (!valid) for (let index = group.start + 1; index < group.end; index++) local.messages[index] = original[index];
  }
  const blockedTools = new Set<string>();
  const isRecall = (message: ChatMessage) => message.toolName === "read_tool_output" || message.toolName === "search_tool_outputs";
  if (options.requireToolOutputRefs && (options.force || budget.inputTokens > allowance)) {
    for (const message of original) {
      if (message.role !== "tool" || isRecall(message)) continue;
      if (!message.toolOutputRef || !await verifyReference(message.toolOutputRef)) blockedTools.add(message.id);
    }
  }
  local.compactedToolMessages = local.messages.reduce((sum, message, index) => sum + Number(message !== original[index]), 0);
  local.savedTokens = local.messages.reduce((sum, message, index) => sum + (message === original[index] ? 0 : estimateTextTokens(original[index].content) - estimateTextTokens(message.content)), 0);
  const localGroupCount = local.groups.filter(group => local.messages.slice(group.start + 1, group.end).some(message => message.toolOutputCompacted)).length;
  if (!options.force && !local.compactedToolMessages && budget.inputTokens <= allowance) return budget;
  const candidate = options.force ? local.messages : local.messages.map(message => blockedTools.has(message.id) || isRecall(message) ? message : truncateToolMessage(message, toolOutputTokenLimit(config), { requireToolOutputRefs: options.requireToolOutputRefs }));
  const trimmed = candidate.reduce((sum, message, index) => sum + Number(message !== local.messages[index]), 0);
  const stats = {
    ...(localGroupCount ? { localCompactions: budget.localCompactions! + localGroupCount, compactedToolMessages: budget.compactedToolMessages! + local.compactedToolMessages, locallySavedTokens: budget.locallySavedTokens! + local.savedTokens } : {}),
  };
  const prepare = (replacement: ChatMessage[], extra: Partial<ContextBudget>) => {
    const { inputTokens, breakdown } = measureRequest(replacement, config, tools);
    if (options.force && inputTokens >= estimateAgentRequestTokens(original, config, tools)) throw new Error('交接摘要未减少上下文用量，原历史已保留。');
    if (inputTokens > allowance) throw new Error('上下文仍超出窗口预算，原历史已保留。请减少系统提示、启用工具或本轮附件。');
    const finalBudget: ContextBudget = {
      ...budget, ...stats, ...extra, inputTokens, breakdown, compactions: budget.compactions + 1,
      removedMessages: budget.removedMessages + Math.max(0, original.length - replacement.length),
      truncatedToolMessages: (budget.truncatedToolMessages ?? 0) + trimmed,
    };
    return { replacement: replacement.map(resetUsageAnchor), budget: finalBudget };
  };
  const publish = async (replacement: ChatMessage[], extra: Partial<ContextBudget>) => {
    ensureUnchanged();
    const prepared = prepare(replacement, extra);
    if (options.persist) {
      await options.persist(structuredClone(prepared.replacement), prepared.budget);
      ensureUnchanged();
    }
    conversation.splice(0, conversation.length, ...prepared.replacement);
    return prepared.budget;
  };
  const localCandidate = local.messages;
  if (!options.force && localGroupCount && estimateAgentRequestTokens(localCandidate, config, tools) <= allowance) return publish(localCandidate, {});
  if (!options.force && budget.inputTokens <= allowance && !trimmed) return budget;
  if (!options.force && trimmed > 0 && estimateAgentRequestTokens(candidate, config, tools) <= allowance) return publish(candidate, {});
  if (!options.summarize) throw new Error('自动压缩需要模型交接摘要，原历史已保留。');
  const systems = candidate.filter(message => message.role === 'system' && message.id !== MEMORY_ID);
  const oldMemory = candidate.filter(message => message.id === MEMORY_ID).map(message => ({ ...message, role: 'user' as const }));
  const allGroups = groups(candidate.filter(message => message.role !== 'system' && message.id !== MEMORY_ID));
  const latestUser = candidate.filter(message => message.role === 'user' && message.contextOrigin !== 'runtime' && message.id !== MEMORY_ID).at(-1);
  const bareConfig = { ...config, systemPrompt: '' };
  const costs = allGroups.map(group => estimateAgentRequestTokens(group, bareConfig));
  const latestIndex = allGroups.findIndex(group => group.includes(latestUser!));
  const latestTokens = latestIndex >= 0 ? costs[latestIndex] : 0;
  const baseTokens = estimateAgentRequestTokens(systems, config, tools);
  const kept = new Set<number>(latestIndex >= 0 ? [latestIndex] : []);
  // DSH compaction-basic compactNow/selectCompactableRange (da0d984, MIT): bypass
  // pressure, preserve a balanced recent tail, and require a smaller replacement.
  if (options.force) for (let index = Math.max(0, latestIndex >= 0 ? latestIndex : allGroups.length - 1); index < allGroups.length; index++) kept.add(index);
  const incomplete = new Set<number>();
  for (let index = 0; index < allGroups.length; index++) if (!completeGroup(allGroups[index]) || allGroups[index].some(message => blockedTools.has(message.id))) { kept.add(index); incomplete.add(index); }
  let retainedTokens = [...kept].reduce((sum, index) => sum + costs[index], 0), userTokens = 0;
  const summaryLimit = Math.min(8192, limits.maxTokens, Math.floor(limits.contextWindow / 8), allowance - baseTokens - (options.force ? retainedTokens : latestTokens) - 8);
  const summaryOutput = summaryLimit - estimateTextTokens(MEMORY_PREFIX) - 1;
  if (summaryOutput < 1) throw new Error('系统提示、工具定义或最新用户输入过大，无法安全压缩；原历史已保留。');
  const retainedLimit = Math.max(latestTokens, Math.min(64_000, allowance - baseTokens - summaryLimit - 8));
  const isUser = (group: ChatMessage[]) => group[0].role === 'user' && group[0].contextOrigin !== 'runtime';
  for (const index of kept) if (isUser(allGroups[index])) userTokens += costs[index];
  if (baseTokens + summaryLimit + retainedTokens + 8 > allowance) throw new Error("未归档或未通过校验的工具原文无法放入上下文预算，原历史已保留。");
  for (const usersFirst of options.force ? [] : [true, false]) for (let index = allGroups.length - 1; index >= 0; index--) {
    const group = allGroups[index], user = isUser(group), cost = costs[index];
    if (kept.has(index) || user !== usersFirst || !completeGroup(group)) continue;
    if ((user && userTokens + cost > 20_000) || retainedTokens + cost > retainedLimit) continue;
    kept.add(index); retainedTokens += cost; if (user) userTokens += cost;
  }
  if (!options.force && !oldMemory.length && kept.size === allGroups.length) {
    const oldest = allGroups.findIndex((_, index) => index !== latestIndex && kept.has(index) && !incomplete.has(index));
    if (oldest >= 0) { kept.delete(oldest); retainedTokens -= costs[oldest]; }
  }
  const source = [...oldMemory.map(message => [message]), ...allGroups.filter((_, index) => !kept.has(index))];
  if (!source.length) throw new Error('没有可安全压缩的较早历史，原历史已保留。');
  const inputLimit = limits.contextWindow - margin - 2048 - summaryOutput;
  // Append JSON array interiors so each prefix retains exact escaping, separators and token rounding.
  const serialize = (messages: ChatMessage[]) => JSON.stringify(messages.map(
    ({ role, contextOrigin, content, toolCalls, toolCallId, toolName, toolOutputRef }) => ({ role, contextOrigin, content, toolCalls, toolCallId, toolName, toolOutputRef }),
  )).slice(1, -1);
  let summary = '', cursor = 0, summaryCalls = 0;
  while (cursor < source.length) {
    ensureUnchanged();
    const batch = summary ? [memoryMessage(summary)] : [], start = cursor;
    let body = serialize(batch);
    while (cursor < source.length) {
      const next = body + (body ? ',' : '') + serialize(source[cursor]);
      if (estimateTextTokens('[' + next + ']') > inputLimit) break;
      body = next;
      batch.push(...source[cursor++]);
    }
    if (cursor === start) throw new Error('单组历史超过摘要请求窗口，原历史已保留。请减少工具输出或使用更大的上下文窗口。');
    summary = await summarizeBatch(batch, summaryOutput, options); summaryCalls++; ensureUnchanged();
  }
  if (!summary) throw new Error('没有可用的交接摘要，原历史已保留。');
  const memory = memoryMessage(summary);
  return publish([...systems, memory, ...allGroups.filter((_, index) => kept.has(index)).flat()], {
    summaryTokens: estimateTextTokens(memory.content), retainedTokens, summaryCalls: (budget.summaryCalls ?? 0) + summaryCalls,
  });
}
