import { estimateContextTokens } from '@earendil-works/pi-ai/utils/estimate';
import { piContext } from '@/services/llm/pi-provider';
import { resolveModelLimits } from '@/lib/model-limits';
import type { AgentTrace, ChatMessage, LLMConfig, ToolDefinition } from '@/types/llm';

export interface ContextBudget { inputTokens: number; contextWindow: number; outputReserve: number; compactions: number; removedMessages: number }
const clipped = (text: string, length: number) => text.length <= length ? text : text.slice(0, length) + '\n[摘要省略；需要精确内容时重新读取原文件]';
function toolSummary(value: unknown, depth = 0): unknown {
  if (depth > 3) return '[嵌套内容已省略]';
  if (typeof value === 'string') return clipped(value, 1000);
  if (Array.isArray(value)) return value.slice(0, 12).map(item => toolSummary(item, depth + 1));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([key]) => !['content', 'code', 'output', 'source_change', 'before', 'after'].includes(key)).slice(0, 30).map(([key, member]) => [key, toolSummary(member, depth + 1)]));
  return value;
}
// Complete assistant/tool-result groups are the unit of eviction. No signatures
// or in-flight call/result pairs are sliced into malformed replay envelopes.
function groups(messages: ChatMessage[]): ChatMessage[][] {
  const result: ChatMessage[][] = [];
  for (const message of messages) {
    if (message.role === 'tool' && result.at(-1)?.[0].role === 'assistant') result.at(-1)!.push(message);
    else result.push([message]);
  }
  return result;
}
export function compactAgentContext(conversation: ChatMessage[], config: LLMConfig, tools: ToolDefinition[], trace: AgentTrace): ContextBudget {
  const limits = resolveModelLimits({ contextWindow: config.contextWindow ?? config.modelMetadata?.contextWindow as number | undefined, maxTokens: config.maxTokens ?? config.modelMetadata?.maxTokens as number | undefined });
  const count = () => estimateContextTokens(piContext(conversation, config, { tools })).tokens;
  const reserve = Math.min(limits.maxTokens, Math.max(1024, Math.floor(limits.contextWindow * 0.4)));
  const allowance = limits.contextWindow - reserve - 4096;
  let inputTokens = count();
  const previous = trace.contextBudget;
  const budget: ContextBudget = { inputTokens, contextWindow: limits.contextWindow, outputReserve: reserve, compactions: previous?.compactions ?? 0, removedMessages: previous?.removedMessages ?? 0 };
  if (inputTokens <= allowance) return budget;
  const systems = conversation.filter(message => message.role === 'system' && message.id !== 'agent_compacted_memory');
  const users = conversation.filter(message => message.role === 'user');
  // Keep the exact latest instruction and original goal, plus bounded historical
  // constraints. The full original history remains in chat storage/checkpoints.
  const constraints = users.slice(0, -1).map(message => clipped(message.content, 2400));
  const priorMemory = conversation.find(message => message.id === 'agent_compacted_memory')?.content ?? '';
  const evidence = trace.steps.flatMap(step => step.toolResults.map(result => ({ tool: result.toolName, ok: result.ok, error: result.error, result: toolSummary(result.content) }))).slice(-18);
  const summary = { goal: clipped(trace.goal, 6000), userInstructions: constraints.slice(-12), plan: trace.plan, evidence, previousSummary: clipped(priorMemory, 4000), note: '历史已自动压缩。工具摘要只用于定位；重新读取文件获取完整源码与最新 code_hash。构建是否覆盖最新修改以执行轨迹为准。' };
  const memory: ChatMessage = { id: 'agent_compacted_memory', role: 'system', content: JSON.stringify(summary), timestamp: Date.now() };
  const allGroups = groups(conversation.filter(message => message.role !== 'system'));
  // Retain the latest user and the two most recent tool cycles verbatim.
  let keepFrom = Math.max(0, allGroups.length - 3);
  const latestUser = users.at(-1);
  const retained = () => {
    const rest = allGroups.slice(keepFrom).flat();
    if (latestUser && !rest.includes(latestUser)) rest.unshift(latestUser);
    return rest;
  };
  const before = conversation.length;
  conversation.splice(0, conversation.length, ...systems, memory, ...retained());
  inputTokens = count();
  while (inputTokens > allowance && keepFrom < allGroups.length - 1) { keepFrom++; conversation.splice(0, conversation.length, ...systems, memory, ...retained()); inputTokens = count(); }
  if (inputTokens > allowance) {
    // Large tool observations can dominate even one cycle. Keep call IDs and
    // valid result pairing, but remove replay signatures if replacing a body.
    for (const message of conversation) if (message.role === 'tool' && message.content.length > 2000) message.content = clipped(message.content, 2000);
    memory.content = JSON.stringify({ ...summary, evidence: evidence.slice(-6), previousSummary: '', userInstructions: constraints.slice(-4) });
    inputTokens = count();
  }
  if (inputTokens > limits.contextWindow - 4096 - Math.min(limits.maxTokens, 1024)) throw new Error('自动压缩后上下文仍不足：系统提示、工具定义或当前输入过大。请减少启用的 MCP 工具、技能或本轮附件。');
  return { ...budget, inputTokens, compactions: budget.compactions + 1, removedMessages: budget.removedMessages + Math.max(0, before - conversation.length) };
}
