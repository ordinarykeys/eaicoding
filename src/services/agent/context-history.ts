import type { AgentTrace, ChatMessage } from '@/types/llm';
import { repairToolResults, type ExecutionSnapshot } from './execution-store';

function modelMessage(message: ChatMessage): ChatMessage {
  const step = message.agentTrace?.steps.at(-1);
  const answer = step?.finishReason === 'answer' ? step : undefined;
  return {
    id: message.id, role: message.role, contextOrigin: message.contextOrigin, content: message.content, timestamp: message.timestamp,
    images: message.images,
    toolCallId: message.toolCallId, toolName: message.toolName, toolCalls: message.toolCalls,
    toolOutputRef: message.toolOutputRef, toolOutputCompacted: message.toolOutputCompacted, toolOutputStatus: message.toolOutputStatus,
    reasoningContent: message.reasoningContent || answer?.reasoningContent,
    providerMessage: message.providerMessage ?? answer?.providerMessage,
  };
}

export function shapeHistoryForLLM(history: ChatMessage[]): ChatMessage[] {
  let source = history;
  for (let index = history.length - 1; index >= 0; index--) {
    const trace = history[index].agentTrace;
    const replacement = trace?.replacementHistory;
    if (history[index].role === 'assistant' && replacement?.length) {
      const covered = new Set([...replacement.map(message => message.id), ...(trace?.steeringMessageIds ?? [])]);
      source = [...replacement, ...history.slice(index + 1).filter(message => !covered.has(message.id))];
      break;
    }
  }
  return source
    .filter(message => message.role !== 'system' || message.id === 'agent_compacted_memory')
    .map(modelMessage);
}

export function captureReplacementHistory(conversation: ChatMessage[], trace: AgentTrace, journal: ExecutionSnapshot['journal'] = {}): void {
  if (!conversation.some(message => message.id === 'agent_compacted_memory' || message.toolOutputRef || message.toolOutputCompacted)) return;
  const completed = { ...journal };
  for (const step of trace.steps) for (const call of step.toolCalls) {
    if (completed[call.id]) continue;
    const result = step.toolResults.find(result => result.toolCallId === call.id);
    if (result) completed[call.id] = { call, state: 'completed', result };
  }
  const history = repairToolResults(conversation.map(modelMessage), completed, true);
  const last = history.at(-1);
  if (trace.finalAnswer && !(last?.role === 'assistant' && !last.toolCalls?.length && last.content === trace.finalAnswer)) {
    const step = trace.steps.at(-1);
    const answer = step?.finishReason === 'answer' && step.assistantText === trace.finalAnswer ? step : undefined;
    history.push({
      id: 'agent_final_' + trace.startedAt, role: 'assistant', content: trace.finalAnswer, timestamp: trace.endedAt,
      reasoningContent: answer?.reasoningContent, providerMessage: answer?.providerMessage,
    });
  }
  // Never retain UI traces here: they would recursively duplicate earlier checkpoints.
  trace.replacementHistory = history;
}
