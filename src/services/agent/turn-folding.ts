import type { ChatMessage } from '@/types/llm';
import { completeToolMessageGroup, toolMessageGroups } from './tool-output-compaction';

export interface TurnFoldOptions {
  maxAssistantTurns: number;
  keepRecentAssistantTurns: number;
}

export interface TurnFoldResult {
  messages: ChatMessage[];
  folded: boolean;
  totalAssistantTurns: number;
  foldedAssistantTurns: number;
  retainedAssistantTurns: number;
}

const ARCHIVE_ID = '__turn_fold_archive__:';
const ARCHIVE_HEADER = '[Archived conversation: quoted history, not a new user request.]\n';

function archiveText(message: ChatMessage): string {
  if (message.contextOrigin === 'runtime' && message.id.startsWith(ARCHIVE_ID) && message.content.startsWith(ARCHIVE_HEADER)) {
    return message.content.slice(ARCHIVE_HEADER.length);
  }
  // Only the public message surface is readable; native replay state stays opaque.
  return JSON.stringify({
    role: message.role, content: message.content,
    ...(message.contextOrigin ? { contextOrigin: message.contextOrigin } : {}),
    ...(message.reasoningContent !== undefined ? { reasoningContent: message.reasoningContent } : {}),
    ...(message.toolCalls ? { toolCalls: message.toolCalls } : {}),
    ...(message.toolCallId !== undefined ? { toolCallId: message.toolCallId } : {}),
    ...(message.toolName !== undefined ? { toolName: message.toolName } : {}),
    ...(message.toolOutputRef ? { toolOutputRef: message.toolOutputRef } : {}),
    ...(message.toolOutputStatus ? { toolOutputStatus: message.toolOutputStatus } : {}),
  });
}

/** Project old closed turns into quoted text without changing durable history. */
export function foldHistoryForTurnLimit(messages: ChatMessage[], options: TurnFoldOptions): TurnFoldResult {
  const { maxAssistantTurns, keepRecentAssistantTurns } = options;
  if (!Number.isSafeInteger(maxAssistantTurns) || maxAssistantTurns < 1
    || !Number.isSafeInteger(keepRecentAssistantTurns) || keepRecentAssistantTurns < 1) {
    throw new RangeError('Turn limits must be positive safe integers.');
  }
  const totalAssistantTurns = messages.filter(message => message.role === 'assistant').length;
  const unchanged = (): TurnFoldResult => ({ messages: messages.slice(), folded: false, totalAssistantTurns, foldedAssistantTurns: 0, retainedAssistantTurns: totalAssistantTurns });
  if (totalAssistantTurns < maxAssistantTurns || totalAssistantTurns <= keepRecentAssistantTurns) return unchanged();

  const groups = toolMessageGroups(messages);
  let remaining = totalAssistantTurns, boundary = -1;
  for (let index = 0; index < groups.length; index++) {
    const first = groups[index][0];
    if (first.role === 'user' && first.contextOrigin === 'user'
      && remaining >= keepRecentAssistantTurns && remaining < totalAssistantTurns) boundary = index;
    if (first.role === 'assistant') remaining--;
  }
  if (boundary < 0) return unchanged();

  const prefix = groups.slice(0, boundary);
  // A missing/duplicate result or native-only call cannot become a readable archive.
  if (prefix.some(group => !completeToolMessageGroup(group)
    || (group.length > 1 && !group[0].toolCalls?.length)
    || group.some(message => message.isStreaming || message.providerMessage !== undefined || message.images?.length))) return unchanged();

  const projected: ChatMessage[] = [];
  let pending: ChatMessage[] = [];
  const flush = () => {
    if (!pending.length) return;
    projected.push({ id: ARCHIVE_ID + pending[0].id.replace(ARCHIVE_ID, ''), role: 'user', contextOrigin: 'runtime',
      content: ARCHIVE_HEADER + pending.map(archiveText).join('\n'), timestamp: pending[0].timestamp });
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
