// DSH compaction-basic compactNow/region.ts at da0d984 (MIT, Copyright 2026 DeepSeek).
// Adaptation: idle reservation, balanced forced summary, snapshot-checked projection commit.
import { useChatStore } from '@/stores/chat';
import { flushChatStorage } from '@/stores/chat-storage';
import type { AgentTrace, ChatMessage, LLMConfig } from '@/types/llm';
import { throwIfAborted } from '@/services/tauri-task';
import { compactAgentContext, type ContextBudget } from './context-budget';
import { createContextSummarizer } from './context-compaction';
import { prepareSessionCompaction } from './runner';
import { claimSessionActivity, sessionActivityKind } from './session-activity';
import { verifyToolOutput } from './tool-output-store';

export interface ManualCompactionOptions {
  signal?: AbortSignal;
  onStatus?: (status: string) => void;
}

/** Summarize an idle session without deleting its displayed messages or execution evidence. */
export async function compactSession(sessionId: string, config: LLMConfig, options: ManualCompactionOptions = {}): Promise<ContextBudget> {
  const release = claimSessionActivity(sessionId, 'compaction');
  if (!release) throw new Error('会话正在执行任务或压缩，请等待完成后再压缩。');
  let committed: { messageId: string; trace: AgentTrace; originalTrace: AgentTrace | undefined } | undefined;
  try {
    throwIfAborted(options.signal);
    const session = useChatStore.getState().sessions.find(item => item.id === sessionId);
    if (!session) throw new Error('会话已删除，未执行压缩。');
    const carrier = [...session.messages].reverse().find(message => message.role === 'assistant');
    if (!carrier) throw new Error('会话尚无助手回复，没有可保存压缩结果的历史。');
    if (session.messages.some(message => message.isStreaming || message.activeToolCallId) || carrier.agentTrace?.outcome === 'needs_input') {
      throw new Error('会话仍在执行或等待用户选择，请完成当前操作后再压缩。');
    }
    const originalMessages = JSON.stringify(session.messages);
    const { createdAt, workspacePath } = session;
    const assertSnapshot = () => {
      throwIfAborted(options.signal);
      const current = useChatStore.getState().sessions.find(item => item.id === sessionId);
      if (!current || current.createdAt !== createdAt || current.workspacePath !== workspacePath
        || JSON.stringify(current.messages) !== originalMessages) throw new Error('压缩期间会话历史发生变化或已删除，未应用压缩结果。');
      if (sessionActivityKind(sessionId) !== 'compaction') throw new Error('压缩已失去会话操作锁，未应用压缩结果。');
      return current;
    };
    const requestConfig = structuredClone(config);
    let budget: ContextBudget;
    const trace: AgentTrace = structuredClone(carrier.agentTrace ?? {
      goal: session.messages.find(message => message.role === 'user')?.content ?? session.title,
      steps: [], finalAnswer: carrier.content, outcome: 'answer',
      startedAt: carrier.timestamp, endedAt: carrier.timestamp, toolCallCount: 0,
    });
    let conversation: ChatMessage[];
    const prepared = await prepareSessionCompaction(sessionId, requestConfig, options.signal);
    try {
      assertSnapshot();
      conversation = structuredClone(prepared.conversation);
      budget = await compactAgentContext(conversation, requestConfig, prepared.tools, trace, {
        force: true, signal: options.signal, requireToolOutputRefs: true,
        verifyToolOutput: ref => verifyToolOutput(sessionId, ref),
        summarize: createContextSummarizer(requestConfig, { signal: options.signal, onStatus: options.onStatus, manual: true }),
      });
    } finally { await prepared.dispose(); }
    assertSnapshot();
    trace.contextBudget = budget;
    // The next turn rebuilds its current system prompt; checkpoints contain model history only.
    trace.replacementHistory = conversation.filter(message => message.role !== 'system' || message.id === 'agent_compacted_memory')
      .map(({ agentTrace: _trace, ...message }) => message);
    let committedMessages = '';
    await useChatStore.setState(state => {
      const current = assertSnapshot();
      const messages = current.messages.map(message => message.id === carrier.id ? { ...message, agentTrace: trace } : message);
      committedMessages = JSON.stringify(messages);
      committed = { messageId: carrier.id, trace, originalTrace: carrier.agentTrace };
      return { sessions: state.sessions.map(item => item.id === sessionId ? { ...item, messages } : item) };
    });
    await flushChatStorage();
    throwIfAborted(options.signal);
    const current = useChatStore.getState().sessions.find(item => item.id === sessionId);
    if (!current || sessionActivityKind(sessionId) !== 'compaction' || JSON.stringify(current.messages) !== committedMessages) throw new Error('保存压缩结果时会话历史发生变化或已删除。');
    return budget;
  } catch (error) {
    // Revert only our carrier projection; concurrent edits and session deletion always win.
    if (committed) {
      const own = committed; let reverted = false;
      try {
        await useChatStore.setState(state => {
          const session = state.sessions.find(item => item.id === sessionId);
          if (!session?.messages.some(message => message.id === own.messageId && message.agentTrace === own.trace)) return state;
          reverted = true;
          return { sessions: state.sessions.map(current => current.id !== sessionId ? current : {
            ...current, messages: current.messages.map(message => {
              if (message.id !== own.messageId || message.agentTrace !== own.trace) return message;
              const { agentTrace: _trace, ...original } = message;
              return own.originalTrace ? { ...original, agentTrace: own.originalTrace } : original;
            }),
          }) };
        });
        if (reverted) await flushChatStorage();
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], '压缩结果回滚保存失败，原始聊天消息仍保留。');
      }
    }
    throw error;
  } finally { release(); }
}
