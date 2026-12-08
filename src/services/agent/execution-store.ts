import { idbStorage } from '@/lib/idb-storage';
import type { AgentTrace, ChatMessage, ToolCall, ToolResult } from '@/types/llm';
export interface ExecutionSnapshot {
  version: 1; sessionId: string; runId: string; workspaceRoot?: string; goal: string;
  conversation: ChatMessage[]; trace: AgentTrace; updatedAt: number;
  state: 'running' | 'interrupted';
  journal: Record<string, { call: ToolCall; state: 'started' | 'completed'; result?: ToolResult }>;
}
const key = (id: string) => 'eaicoding-agent-execution:' + id;
export async function readExecutionSnapshot(sessionId: string): Promise<ExecutionSnapshot | null> {
  const text = await idbStorage.getItem(key(sessionId));
  if (!text) return null;
  const snapshot = JSON.parse(text) as ExecutionSnapshot;
  if (snapshot.version !== 1 || snapshot.sessionId !== sessionId || !Array.isArray(snapshot.conversation) || !snapshot.trace || !snapshot.journal) throw new Error('执行检查点格式无效，请保留当前文件后重新开始任务');
  return snapshot;
}
export const writeExecutionSnapshot = (snapshot: ExecutionSnapshot) => idbStorage.setItem(key(snapshot.sessionId), JSON.stringify({ ...snapshot, updatedAt: Date.now() }));
export const clearExecutionSnapshot = (sessionId: string) => idbStorage.removeItem(key(sessionId));
export function recoverConversation(snapshot: ExecutionSnapshot): ChatMessage[] {
  const conversation = structuredClone(snapshot.conversation);
  const results = new Set(conversation.filter(message => message.role === 'tool').map(message => message.toolCallId));
  for (let index = 0; index < conversation.length; index++) {
    const message = conversation[index];
    if (!message.toolCalls?.length) continue;
    let end = index + 1;
    while (conversation[end]?.role === 'tool') end++;
    const missing: ChatMessage[] = [];
    for (const call of message.toolCalls) {
      if (results.has(call.id)) continue;
      const journal = snapshot.journal[call.id];
      const result = journal?.result;
      missing.push({ id: 'recovered_' + call.id, role: 'tool', toolCallId: call.id, toolName: call.name, timestamp: Date.now(), content: JSON.stringify(result ?? { error: journal?.state === 'started' ? '应用中断，该调用是否生效未知。禁止直接重复副作用操作，先读取文件/检查结果再决定下一步。' : '该调用在中断前未执行，请基于当前文件状态重新决定操作。', executionUncertain: journal?.state === 'started' }) });
    }
    conversation.splice(end, 0, ...missing);
    index = end + missing.length - 1;
  }
  conversation.push({ id: 'recovery_note', role: 'user', content: '从持久化检查点恢复任务。已完成的工具不要重复执行；状态未知的操作先核实结果，源码与构建状态以当前文件为准。', timestamp: Date.now() });
  return conversation;
}
