import { useChatStore } from '@/stores/chat';
import { flushChatStorage } from '@/stores/chat-storage';
import { claimSessionActivity } from '@/services/agent/session-activity';
import { deleteSessionHistory } from '@/services/session-history';
import { stopGoalContinuation } from '@/services/workflow/session';

async function withIdleSession(sessionId: string, action: () => Promise<void>, allowMissing = false): Promise<void> {
  const release = claimSessionActivity(sessionId, 'maintenance');
  if (!release) throw new Error('会话正在执行任务或压缩，请先停止并等待完成后再操作。');
  try {
    const session = useChatStore.getState().sessions.find(item => item.id === sessionId);
    if (!session && !allowMissing) throw new Error('会话已不存在。');
    if (session?.messages.some(message => message.isStreaming || message.activeToolCallId
      || message.agentTrace?.subagents?.some(agent => agent.status === 'running'))) {
      throw new Error('会话仍有任务运行，请先停止并等待完成后再操作。');
    }
    if (session) stopGoalContinuation(sessionId);
    await action();
  } finally { release(); }
}

/** Archive changes visibility while keeping messages and rollback history. */
export async function archiveSession(sessionId: string): Promise<void> {
  await withIdleSession(sessionId, async () => {
    useChatStore.getState().archiveSession(sessionId);
    await flushChatStorage();
  });
}

export async function unarchiveSession(sessionId: string): Promise<void> {
  await withIdleSession(sessionId, async () => {
    useChatStore.getState().unarchiveSession(sessionId);
    await flushChatStorage();
  });
}

/** Remove native rollback history before dropping the durable conversation. */
export async function deleteSessionPermanently(sessionId: string): Promise<void> {
  await withIdleSession(sessionId, async () => {
    // A previous attempt may have removed the live row before its IndexedDB write failed.
    // Requeue the current state so the same confirmation can finish that durable removal.
    useChatStore.setState({});
    await flushChatStorage();
    await deleteSessionHistory(sessionId);
    useChatStore.getState().deleteSession(sessionId);
    await flushChatStorage();
  }, true);
}
