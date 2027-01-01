/**
 * Adapted from DeepSeek Harness ui-chat, MIT, Copyright (c) 2026 DeepSeek.
 * Upstream da0d9842537f4ce472691d53ad9467eaa5a0b0a8:
 * packages/client/ui-chat/src/client/conversation-nodes/process-groups.ts
 * The ordered pending/flush grouping is retained; ChatMessage replaces Cordis nodes.
 * See the repository THIRD_PARTY_NOTICES for the upstream license.
 */
import type { AgentStep, ChatMessage, ToolCall, ToolResult } from '@/types/llm';
import { reasoningText } from './reasoning-text';
import { extractJsonObject, extractProtocolStringValue, tryParseJsonWithRepair } from '@/services/agent/runner-parser';

export interface AssistantFlowNode {
  kind: 'assistant'; key: string; step: number; text: string; reasoning: string; streaming: boolean;
}
export interface ToolFlowNode {
  kind: 'tool'; key: string; step: number; call: ToolCall; result: ToolResult | null; running: boolean; active: boolean;
}
export type FlowNode = AssistantFlowNode | ToolFlowNode;
export type ProcessMember = ToolFlowNode | (AssistantFlowNode & { part: 'reasoning' });
export type AssistantFlowEntry =
  | { kind: 'process'; key: string; members: ProcessMember[]; closed: boolean }
  | { kind: 'response'; key: string; node: AssistantFlowNode };

/** Only the legacy agent envelope is decoded; ordinary JSON answers remain prose. */
function visibleText(raw: string): { text: string; reasoning: string } {
  const trimmed = raw.trim();
  if (!/^\{\s*"(?:thought|final_answer|tool_calls)"/.test(trimmed)) return { text: raw, reasoning: '' };
  const json = extractJsonObject(trimmed);
  const object = json === trimmed ? tryParseJsonWithRepair(json) : null;
  const record = object && typeof object === 'object' && !Array.isArray(object) ? object as Record<string, unknown> : null;
  const envelope = record && ('thought' in record || 'final_answer' in record || 'tool_calls' in record);
  if (envelope) return {
    text: typeof record.final_answer === 'string' ? record.final_answer : typeof record.answer === 'string' ? record.answer : '',
    reasoning: typeof record.thought === 'string' ? record.thought : '',
  };
  // Streaming legacy envelopes can be incomplete; never show their tool arguments as prose.
  if (json === null) return {
    text: extractProtocolStringValue(raw, ['final_answer', 'answer']) ?? '',
    reasoning: extractProtocolStringValue(raw, ['thought']) ?? '',
  };
  return { text: raw, reasoning: '' };
}

function assistantNode(message: ChatMessage, step: number, raw: string, reasoning: string, streaming: boolean): AssistantFlowNode {
  const visible = visibleText(raw);
  return { kind: 'assistant', key: `${message.id}:step:${step}`, step, text: visible.text,
    reasoning: [reasoning, visible.reasoning !== reasoning ? visible.reasoning : ''].filter(Boolean).join('\n\n'), streaming };
}

/** Adapt EAiCoding's persisted steps and current stream to the same ordered node seats. */
export function assistantFlowNodes(message: ChatMessage): FlowNode[] {
  const streaming = Boolean(message.isStreaming);
  // A pending tool snapshot can replace the same numbered step; it is one seat, not another turn.
  const steps = [...new Map((message.agentTrace?.steps ?? []).map(step => [step.index, step])).values()]
    .sort((left, right) => left.index - right.index);
  const nodes: FlowNode[] = [];
  const seenTools = new Set<string>();
  const trace = message.agentTrace;
  const finalAnswer = trace?.finalAnswer ?? '';
  const last = steps.at(-1);
  const finalStep = steps.filter(step => step.finishReason === 'answer').at(-1);
  let finalIncluded = false;
  let projectedAnswer: AssistantFlowNode | undefined;
  let lastAssistant: AssistantFlowNode | undefined;
  const appendStep = (step: AgentStep) => {
    const node = assistantNode(message, step.index, step.assistantText, step.reasoningContent ?? '', false);
    if (step === finalStep && finalAnswer && (trace?.outcome === 'answer' || step === last)) node.text = finalAnswer;
    if (finalAnswer && step.finishReason === 'answer' && node.text === finalAnswer) {
      finalIncluded = true; projectedAnswer = node;
    }
    nodes.push(node); lastAssistant = node;
    const results = new Map(step.toolResults.map(result => [result.toolCallId, result]));
    for (const call of step.toolCalls) {
      if (seenTools.has(call.id)) continue;
      seenTools.add(call.id);
      const result = results.get(call.id) ?? null;
      nodes.push({ kind: 'tool', key: `${message.id}:tool:${call.id}`, step: step.index, call, result,
        running: streaming && result === null, active: streaming && message.activeToolCallId === call.id });
    }
  };
  for (const step of steps) appendStep(step);

  const nextStep = (last?.index ?? 0) + 1;
  const tail = assistantNode(message, nextStep, message.content, message.reasoningContent ?? '', streaming);
  // Completion stores the final body/reasoning on both the message and the last step.
  // Remove only this replay overlap, never equal text belonging to two different steps.
  if ((!streaming || finalIncluded) && lastAssistant && tail.reasoning === lastAssistant.reasoning) tail.reasoning = '';
  if ((!streaming || finalIncluded) && lastAssistant && tail.text === lastAssistant.text) tail.text = '';
  if (finalIncluded && message.content === finalAnswer) {
    tail.text = '';
    if (tail.reasoning === projectedAnswer?.reasoning) tail.reasoning = '';
  }
  if (!finalIncluded && finalAnswer) {
    if (lastAssistant?.text === finalAnswer) finalIncluded = true;
    else { tail.text = finalAnswer; finalIncluded = true; }
  }
  // While a tool is executing, its snapshot owns the tail. A new empty stream is a fresh step.
  const awaitingModel = streaming && !message.activeToolCallId && !finalIncluded;
  if (tail.text || tail.reasoning || awaitingModel) nodes.push(tail);
  for (const call of message.toolCalls ?? []) {
    if (seenTools.has(call.id)) continue;
    seenTools.add(call.id);
    nodes.push({ kind: 'tool', key: `${message.id}:tool:${call.id}`, step: nextStep, call, result: null,
      running: streaming, active: streaming && message.activeToolCallId === call.id });
  }
  return nodes;
}

/** One assistant node may own two rows: reasoning joins the run; its reply stands outside it. */
export function groupAssistantFlow(nodes: readonly FlowNode[], streaming: boolean): AssistantFlowEntry[] {
  const entries: AssistantFlowEntry[] = [];
  let pending: ProcessMember[] = [];
  const flush = (closed: boolean): void => {
    const first = pending[0];
    if (first === undefined) return;
    const key = JSON.stringify(['process', first.key, first.kind === 'assistant' ? 'reasoning' : null]);
    entries.push({ kind: 'process', key, members: pending, closed });
    pending = [];
  };
  for (const node of nodes) {
    if (node.kind === 'assistant') {
      if (reasoningText(node.reasoning).trim() !== '') pending.push({ ...node, part: 'reasoning' });
      if (node.text.trim() !== '' || (node.streaming && !node.reasoning)) {
        flush(true);
        entries.push({ kind: 'response', key: `${node.key}:response`, node });
      }
    } else pending.push(node);
  }
  flush(!streaming);
  return entries;
}