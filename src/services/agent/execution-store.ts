import { idbStorage } from '@/lib/idb-storage';
import type { AgentTrace, ChatMessage, ToolCall, ToolResult } from '@/types/llm';
export interface ExecutionSnapshot {
  version: 1; sessionId: string; runId: string; workspaceRoot?: string; goal: string;
  conversation: ChatMessage[]; trace: AgentTrace; updatedAt: number;
  state: 'running' | 'interrupted';
  journal: Record<string, { call: ToolCall; state: 'started' | 'completed'; result?: ToolResult }>;
}
const key = (id: string) => 'eaicoding-agent-execution:' + id;
const pending = new Map<string, Promise<void>>();
function serialize(sessionId: string, action: () => Promise<void>): Promise<void> {
  const operation = (pending.get(sessionId) ?? Promise.resolve()).catch(() => {}).then(action);
  pending.set(sessionId, operation);
  void operation.then(() => { if (pending.get(sessionId) === operation) pending.delete(sessionId); },
    () => { if (pending.get(sessionId) === operation) pending.delete(sessionId); });
  return operation;
}
export async function readExecutionSnapshot(sessionId: string): Promise<ExecutionSnapshot | null> {
  await pending.get(sessionId);
  const text = await idbStorage.getItem(key(sessionId));
  if (!text) return null;
  const snapshot = JSON.parse(text) as ExecutionSnapshot;
  if (snapshot.version !== 1 || snapshot.sessionId !== sessionId || !Array.isArray(snapshot.conversation) || !snapshot.trace || !snapshot.journal) throw new Error('执行检查点格式无效，请保留当前文件后重新开始任务');
  return snapshot;
}
export function writeExecutionSnapshot(snapshot: ExecutionSnapshot): Promise<void> {
  const sessionId = snapshot.sessionId;
  const value = JSON.stringify({ ...snapshot, updatedAt: Date.now() });
  return serialize(sessionId, async () => { await idbStorage.setItem(key(sessionId), value); });
}
export const clearExecutionSnapshot = (sessionId: string) => serialize(sessionId, async () => { await idbStorage.removeItem(key(sessionId)); });
export function repairToolResults(messages: ChatMessage[], journal: ExecutionSnapshot['journal'] = {}, unknownIfMissing = false): ChatMessage[] {
  const conversation = structuredClone(messages);
  for (let index = 0; index < conversation.length; index++) {
    const message = conversation[index];
    if (!message.toolCalls?.length) continue;
    let end = index + 1;
    while (conversation[end]?.role === 'tool') end++;
    const results = new Set(conversation.slice(index + 1, end).map(result => result.toolCallId));
    const missing: ChatMessage[] = [];
    for (const call of message.toolCalls) {
      if (results.has(call.id)) continue;
      const entry = journal[call.id];
      const matches = entry?.call?.name === call.name && JSON.stringify(entry.call.arguments) === JSON.stringify(call.arguments);
      const result = matches && entry.state === 'completed' ? entry.result : undefined;
      const uncertain = entry ? !result : unknownIfMissing;
      missing.push({ id: 'recovered_' + call.id, role: 'tool', toolCallId: call.id, toolName: call.name, timestamp: Date.now(),
        toolOutputRef: result?.outputRef,
        content: JSON.stringify(result ?? { error: uncertain ? '应用中断，该调用是否生效未知。禁止直接重复副作用操作，先读取文件/检查结果再决定下一步。' : '该调用在中断前未执行，请基于当前文件状态重新决定操作。', executionUncertain: uncertain }) });
    }
    conversation.splice(end, 0, ...missing);
    index = end + missing.length - 1;
  }
  return conversation;
}

export function recoverConversation(snapshot: ExecutionSnapshot): ChatMessage[] {
  const conversation = repairToolResults(snapshot.conversation, snapshot.journal);
  conversation.push({ id: 'recovery_note', role: 'user', contextOrigin: 'runtime', content: '从持久化检查点恢复任务。已完成的工具不要重复执行；状态未知的操作先核实结果，源码与构建状态以当前文件为准。', timestamp: Date.now() });
  return conversation;
}
