import { estimateContextTokens } from '@earendil-works/pi-ai/utils/estimate';

// Match the SDK's context reserve; fail explicitly before it silently clamps to one token.
export function outputBudget(context, contextWindow, requestedMaxTokens) {
  const inputTokens = estimateContextTokens(context).tokens;
  const available = Math.floor(contextWindow - inputTokens - 4096);
  if (available < Math.min(requestedMaxTokens, 1024)) {
    const error = new Error(`模型上下文剩余空间不足：窗口 ${contextWindow} Token，估算输入 ${inputTokens}，预留 4096 后仅剩 ${Math.max(0, available)} 输出 Token。请新建任务或减少历史/文件内容，或按模型实际额度调整上下文窗口。`);
    error.name = 'LLMContextLimitError';
    error.code = 'context_limit';
    throw error;
  }
  return { inputTokens, contextWindow, requestedMaxTokens, maxTokens: Math.min(requestedMaxTokens, available) };
}
