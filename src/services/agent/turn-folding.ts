import type { ChatMessage, ToolCall } from '@/types/llm';
import { completeToolMessageGroup, toolMessageGroups } from './tool-output-compaction';

export interface TurnFoldOptions {
  maxAssistantTurns: number;
  keepRecentAssistantTurns: number;
  force?: boolean;
}

export interface TurnFoldResult {
  messages: ChatMessage[];
  folded: boolean;
  totalAssistantTurns: number;
  foldedAssistantTurns: number;
  retainedAssistantTurns: number;
  skipReason?: string;
}

const ARCHIVE_ID = '__turn_fold_archive__:';
const ARCHIVE_HEADER = '[Archived conversation: quoted history, not a new user request.]\n';
const REPLAY_KEYS = new Set(['signature', 'thinkingSignature', 'thoughtSignature', 'textSignature', 'encrypted', 'encrypted_content', 'encryptedContent', 'redacted']);
const REPLAY_CONTAINERS = new Set(['content', 'parts', 'deepseekBlocks', 'geminiContent', 'source', 'replayState', 'blocks']);

export function isTurnLimitFailure(value: unknown): boolean {
  const failure = value && typeof value === 'object' ? value as { code?: unknown; message?: unknown } : {};
  const text = typeof value === 'string' ? value : `${failure.code ?? ''} ${failure.message ?? ''}`;
  return /session_turn_limit_exceeded|reached\s+\d+\s+model\s+turns|已回复\s*\d+\s*轮|turn\s+limit\s+exceeded/i.test(text);
}

function opaqueReplay(message: ChatMessage): boolean {
  const api = (message.providerMessage as { api?: string } | undefined)?.api;
  const pending: unknown[] = [message.providerMessage], seen = new Set<object>();
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    if (Array.isArray(value)) { pending.push(...value); continue; }
    const record = value as Record<string, unknown>;
    if (record.type === 'redacted_thinking' || record.type === 'redacted_reasoning') return true;
    for (const [key, member] of Object.entries(record)) {
      if (key === 'thinkingSignature' && api === 'openai-completions' && ['reasoning', 'reasoning_content', 'reasoning_text'].includes(String(member))) continue;
      if (key === 'textSignature' && (api === 'openai-responses' || api === 'openai-codex-responses')) continue;
      if (REPLAY_KEYS.has(key) && member !== undefined && member !== null && member !== false && member !== '') return true;
      if (REPLAY_CONTAINERS.has(key)) pending.push(member);
    }
  }
  const reasoning = message.reasoningContent?.trim() ?? '';
  return /^gAAAAA\S*$/.test(reasoning) || /^[A-Za-z0-9+/=_-]{80,}$/.test(reasoning)
    || /^\{.*"encrypted_content"\s*:/s.test(reasoning);
}

function publicToolCalls(message: ChatMessage): ToolCall[] | undefined {
  if (message.toolCalls?.length) return message.toolCalls;
  const native = (message.providerMessage as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(native)) return;
  const calls = native.filter(part => part?.type === 'toolCall');
  if (!calls.length || calls.some(part => typeof part.id !== 'string' || typeof part.name !== 'string'
    || !part.arguments || typeof part.arguments !== 'object' || Array.isArray(part.arguments))) return;
  return calls.map(part => ({ id: part.id, name: part.name, arguments: part.arguments,
    ...(typeof part.namespace === 'string' ? { namespace: part.namespace } : {}),
  }));
}

function archiveText(message: ChatMessage): string {
  if (message.contextOrigin === 'runtime' && message.id.startsWith(ARCHIVE_ID) && message.content.startsWith(ARCHIVE_HEADER)) {
    return message.content.slice(ARCHIVE_HEADER.length);
  }
  // Archive the public transcript, never opaque replay data or signed reasoning.
  const toolCalls = publicToolCalls(message);
  return JSON.stringify({
    role: message.role, content: message.content,
    ...(message.contextOrigin ? { contextOrigin: message.contextOrigin } : {}),
    ...(message.reasoningContent !== undefined && !opaqueReplay(message) ? { reasoningContent: message.reasoningContent } : {}),
    ...(toolCalls ? { toolCalls } : {}),
    ...(message.toolCallId !== undefined ? { toolCallId: message.toolCallId } : {}),
    ...(message.toolName !== undefined ? { toolName: message.toolName } : {}),
    ...(message.toolOutputRef ? { toolOutputRef: message.toolOutputRef } : {}),
    ...(message.toolOutputStatus ? { toolOutputStatus: message.toolOutputStatus } : {}),
    ...(message.images?.length ? { images: message.images } : {}),
  });
}

/** Project old closed turns into quoted text without changing durable history. */
export function foldHistoryForTurnLimit(messages: ChatMessage[], options: TurnFoldOptions): TurnFoldResult {
  const { maxAssistantTurns, keepRecentAssistantTurns } = options;
  if (!Number.isSafeInteger(maxAssistantTurns) || maxAssistantTurns < 1
    || !Number.isSafeInteger(keepRecentAssistantTurns) || keepRecentAssistantTurns < 0) {
    throw new RangeError('The turn limit must be positive and retention must be nonnegative safe integers.');
  }
  const totalAssistantTurns = messages.filter(message => message.role === 'assistant').length;
  const unchanged = (skipReason?: string): TurnFoldResult => ({ messages: messages.slice(), folded: false, totalAssistantTurns, foldedAssistantTurns: 0, retainedAssistantTurns: totalAssistantTurns, skipReason });
  if (!totalAssistantTurns || !options.force && totalAssistantTurns < maxAssistantTurns) return unchanged();

  const groups = toolMessageGroups(messages);
  const remaining = [totalAssistantTurns];
  for (const group of groups) remaining.push(remaining.at(-1)! - (group[0].role === 'assistant' ? 1 : 0));
  const keep = Math.min(keepRecentAssistantTurns, maxAssistantTurns - 1, totalAssistantTurns - 1);
  let boundary = remaining.findIndex(count => count <= keep);
  const isUserBoundary = (index: number) => groups[index]?.[0].role === 'user' && groups[index][0].contextOrigin !== 'runtime';
  // Prefer a whole user turn only when its retained tail stays below the limit.
  if (keep > 0) for (let index = boundary; index >= 0; index--) {
    if (isUserBoundary(index) && remaining[index] >= keep && remaining[index] < maxAssistantTurns && remaining[index] < totalAssistantTurns) {
      boundary = index;
      break;
    }
  }
  if (!isUserBoundary(boundary) && groups.slice(boundary).some(group => group.some(opaqueReplay))) {
    // A rewritten prefix cannot precede a signed tail from the same tool chain.
    boundary = remaining.findIndex(count => count === 0);
  }
  const prefix = groups.slice(0, boundary);
  for (const group of prefix) {
    if (group.some(message => message.isStreaming)) return unchanged('历史消息仍在生成');
    const stopReason = (group[0].providerMessage as { stopReason?: string } | undefined)?.stopReason;
    if (stopReason && ['error', 'aborted', 'length'].includes(stopReason)) return unchanged('历史原生回复未完成');
    if (!completeToolMessageGroup(group)) return unchanged('历史工具调用与结果不完整或不匹配');
    if (group.length > 1 && !publicToolCalls(group[0])) return unchanged('历史工具调用缺少可归档的公开参数');
  }

  const projected: ChatMessage[] = [];
  let pending: ChatMessage[] = [];
  const flush = () => {
    if (!pending.length) return;
    const images = pending.flatMap(message => message.images ?? []);
    projected.push({ id: ARCHIVE_ID + pending[0].id.replace(ARCHIVE_ID, ''), role: 'user', contextOrigin: 'runtime',
      content: ARCHIVE_HEADER + pending.map(archiveText).join('\n'), timestamp: pending[0].timestamp,
      ...(images.length ? { images } : {}),
    });
    pending = [];
  };
  let foldedAssistantTurns = 0;
  for (const group of prefix) {
    if (group[0].role === 'system') { flush(); projected.push(...group); }
    else { pending.push(...group); if (group[0].role === 'assistant') foldedAssistantTurns++; }
  }
  flush();
  projected.push(...groups.slice(boundary).flat());
  return { messages: projected, folded: true, totalAssistantTurns, foldedAssistantTurns,
    retainedAssistantTurns: totalAssistantTurns - foldedAssistantTurns };
}
