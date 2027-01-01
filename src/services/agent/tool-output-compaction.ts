import type { ChatMessage, ToolOutputReference } from '@/types/llm';

export type ToolOutputStatus = 'success' | 'failed' | 'unknown';

/** Inspect the complete result before any prompt excerpt can hide its execution status. */
export function classifyToolOutput(payload: unknown): ToolOutputStatus {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return 'unknown';
  const root = payload as Record<string, unknown>;
  if (root.ok === false) return 'failed';
  let uncertain = root.ok !== true;
  const pending: unknown[] = [root], seen = new Set<object>();
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    for (const [key, member] of Object.entries(value)) {
      if ((key === 'ok' || key === 'success') && member === false) return 'failed';
      if ((key === 'ok' || key === 'success') && member !== true && member !== undefined) uncertain = true;
      if ((key === 'error' || key === 'errors') && member && (!Array.isArray(member) || member.length)) return 'failed';
      if (key === 'exitCode' || key === 'exit_code') {
        if (typeof member === 'number' && Number.isFinite(member)) { if (member !== 0) return 'failed'; }
        else if (member !== undefined && member !== null) uncertain = true;
      }
      if ((key === 'executionUncertain' || key === 'execution_uncertain') && member !== false && member !== undefined) uncertain = true;
      if (key === 'status' && typeof member === 'string') {
        if (/^(?:error|failed|failure|cancelled|canceled|aborted|timeout|timed_out)$/i.test(member)) return 'failed';
        if (!/^(?:ok|success|succeeded|complete|completed|done|ready|passed)$/i.test(member)) uncertain = true;
      }
      if (key === 'completed' && member === false) uncertain = true;
      if (member && typeof member === 'object') pending.push(member);
    }
  }
  return uncertain ? 'unknown' : 'success';
}

export function validToolOutputReference(ref: ToolOutputReference | undefined): ref is ToolOutputReference {
  return !!ref && typeof ref.ref === 'string' && ref.ref.length > 0 && /^[a-f0-9]{64}$/i.test(ref.sha256)
    && Number.isSafeInteger(ref.bytes) && ref.bytes >= 0 && Number.isSafeInteger(ref.lineCount) && ref.lineCount >= 1;
}

export function toolMessageGroups(messages: ChatMessage[]): ChatMessage[][] {
  const result: ChatMessage[][] = [];
  for (const message of messages) {
    if (message.role === 'tool' && result.at(-1)?.[0].role === 'assistant') result.at(-1)!.push(message);
    else result.push([message]);
  }
  return result;
}

export function completeToolMessageGroup(group: ChatMessage[]): boolean {
  const first = group[0];
  if (!first || first.role === 'tool') return false;
  const provider = first.providerMessage as { content?: { type: string; id?: string }[] } | undefined;
  const native = Array.isArray(provider?.content) ? provider.content.filter(part => part.type === 'toolCall').map(part => part.id) : [];
  const declared = first.toolCalls?.map(call => call.id);
  const calls = declared?.length ? declared : native;
  if (native.length && declared?.length && (native.length !== declared.length || native.some(id => !declared.includes(id!)))) return false;
  const results = group.slice(1);
  return calls.every(id => typeof id === 'string' && id.length > 0) && new Set(calls).size === calls.length
    && calls.length === results.length && new Set(results.map(message => message.toolCallId)).size === results.length
    && calls.every(id => results.some(message => message.role === 'tool' && message.toolCallId === id));
}

export interface LocalToolCompaction {
  messages: ChatMessage[];
  groups: { start: number; end: number; references: ToolOutputReference[] }[];
  compactedToolMessages: number;
  savedTokens: number;
}

function excerpt(message: ChatMessage, target: number, estimate: (text: string) => number): ChatMessage | undefined {
  const ref = message.toolOutputRef!;
  let envelope: Record<string, unknown>;
  try { envelope = JSON.parse(message.content) as Record<string, unknown>; } catch { return; }
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return;
  const render = (size: number) => JSON.stringify({
    ...envelope,
    content: { tool_output_compacted: true, preview: size ? message.content.slice(0, Math.ceil(size * 0.7)) + '\n[archived]\n' + message.content.slice(-Math.floor(size * 0.3)) : undefined },
    output_ref: ref.ref, sha256: ref.sha256,
  });
  if (estimate(render(0)) > target) return;
  let low = 0, high = message.content.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimate(render(mid)) <= target) low = mid; else high = mid - 1;
  }
  const content = render(low), saved = estimate(message.content) - estimate(content);
  if (saved < Math.max(16, Math.floor(target / 4)) || estimate(message.content) < target * 1.5) return;
  return { ...message, content, providerMessage: undefined, toolOutputCompacted: true };
}

/** Only archived successful results in complete old groups can be replaced locally. */
export function compactToolOutputs(messages: ChatMessage[], allowance: number, estimate: (text: string) => number): LocalToolCompaction {
  const result: LocalToolCompaction = { messages: messages.slice(), groups: [], compactedToolMessages: 0, savedTokens: 0 };
  if (!Number.isFinite(allowance) || allowance <= 0) return result;
  const allGroups = toolMessageGroups(messages), complete = allGroups.filter(group => group.length > 1 && completeToolMessageGroup(group));
  const protectedGroups = new Set(complete.slice(-3));
  let boundary = -1;
  for (let index = messages.length - 1; index >= 0; index--) if (messages[index].toolOutputCompacted === true) { boundary = index; break; }
  const target = Math.max(1, Math.min(1024, Math.floor(allowance / 32)));
  let index = 0;
  for (const group of allGroups) {
    const start = index; index += group.length;
    if (start <= boundary || protectedGroups.has(group) || group.length < 2 || !completeToolMessageGroup(group)) continue;
    const results = group.slice(1);
    if (results.some(message => {
      if (!validToolOutputReference(message.toolOutputRef)) return true;
      if (message.toolOutputStatus !== undefined) return message.toolOutputStatus !== 'success';
      try { return classifyToolOutput(JSON.parse(message.content)) !== 'success'; } catch { return true; }
    })) continue;
    const replacements = results.map(message => excerpt(message, target, estimate) ?? message);
    if (replacements.every((message, offset) => message === results[offset])) continue;
    for (let offset = 0; offset < replacements.length; offset++) {
      const replacement = replacements[offset], original = results[offset];
      if (replacement === original) continue;
      result.messages[start + offset + 1] = replacement;
      result.compactedToolMessages++;
      result.savedTokens += estimate(original.content) - estimate(replacement.content);
    }
    // Verify every result in the group, including a small result kept verbatim.
    result.groups.push({ start, end: index, references: results.map(message => message.toolOutputRef!) });
  }
  return result;
}
