import { claimWorkspaceDeletion, useChatStore, workspacePathKey } from '@/stores/chat';
import { flushChatStorage } from '@/stores/chat-storage';
import { claimSessionActivity } from '@/services/agent/session-activity';
import { clearToolOutputs } from '@/services/agent/tool-output-store';
import { deleteSessionHistory, deleteWorkspaceHistory, preflightWorkspaceHistoryDeletion } from '@/services/session-history';
import { stopGoalContinuation } from '@/services/workflow/session';
import { getDefaultWorkspace } from '@/services/default-workspace';

async function withIdleSessions(sessionIds: string[], action: () => Promise<void>, allowMissing = false): Promise<void> {
  const ids = [...new Set(sessionIds)];
  const releases: (() => void)[] = [];
  try {
    for (const sessionId of ids) {
      const release = claimSessionActivity(sessionId, 'maintenance');
      if (!release) throw new Error('会话正在执行任务或压缩，请先停止并等待完成后再操作。');
      releases.push(release);
    }
    const sessions = useChatStore.getState().sessions.filter(item => ids.includes(item.id));
    if (!allowMissing && sessions.length !== ids.length) throw new Error('会话已不存在。');
    if (sessions.some(session => session.messages.some(message => message.isStreaming || message.activeToolCallId
      || message.agentTrace?.subagents?.some(agent => agent.status === 'running')))) {
      throw new Error('会话仍有任务运行，请先停止并等待完成后再操作。');
    }
    for (const session of sessions) stopGoalContinuation(session.id);
    await action();
  } finally { for (const release of releases.reverse()) release(); }
}

// shortcut: retry IDs stay process-local; persist a cleanup queue if crash recovery is required.
const pendingWorkspaceOutputCleanup = new Map<string, Set<string>>();

/** Archive changes visibility while keeping messages and rollback history. */
export async function archiveSession(sessionId: string): Promise<void> {
  await withIdleSessions([sessionId], async () => {
    useChatStore.getState().archiveSession(sessionId);
    await flushChatStorage();
  });
}

export async function unarchiveSession(sessionId: string): Promise<void> {
  await withIdleSessions([sessionId], async () => {
    useChatStore.getState().unarchiveSession(sessionId);
    await flushChatStorage();
  });
}

/** Remove native rollback history before dropping the durable conversation. */
export async function deleteSessionPermanently(sessionId: string): Promise<void> {
  await withIdleSessions([sessionId], async () => {
    // A previous attempt may have removed the live row before its IndexedDB write failed.
    // Requeue the current state so the same confirmation can finish that durable removal.
    useChatStore.setState({});
    await flushChatStorage();
    await deleteSessionHistory(sessionId);
    useChatStore.getState().deleteSession(sessionId);
    await flushChatStorage();
    await clearToolOutputs(sessionId);
  }, true);
}

/** Delete every conversation and app-local history artifact associated with a workspace. */
export async function deleteWorkspacePermanently(workspacePath: string): Promise<void> {
  if (!workspacePath.trim()) throw new Error('无法删除默认工作区。');
  const releaseWorkspace = claimWorkspaceDeletion(workspacePath);
  if (!releaseWorkspace) throw new Error('工作区正在删除，请等待删除完成后重试。');
  try {
    const defaultWorkspace = await getDefaultWorkspace();
    const key = workspacePathKey(workspacePath);
    const sessionIds = useChatStore.getState().sessions
      .filter(session => workspacePathKey(session.workspacePath ?? defaultWorkspace) === key)
      .map(session => session.id);
    const outputIds = pendingWorkspaceOutputCleanup.get(key) ?? new Set<string>();
    await withIdleSessions(sessionIds, async () => {
      for (const sessionId of sessionIds) outputIds.add(sessionId);
      if (outputIds.size) pendingWorkspaceOutputCleanup.set(key, outputIds);
      useChatStore.setState({});
      await flushChatStorage();
      await preflightWorkspaceHistoryDeletion(workspacePath, sessionIds);
      for (const sessionId of sessionIds) await deleteSessionHistory(sessionId);
      await deleteWorkspaceHistory(workspacePath, sessionIds);
      useChatStore.getState().removeWorkspace(workspacePath, defaultWorkspace);
      await flushChatStorage();
      await Promise.all([...outputIds].map(sessionId => clearToolOutputs(sessionId)));
      pendingWorkspaceOutputCleanup.delete(key);
    }, true);
  } finally {
    releaseWorkspace();
  }
}
