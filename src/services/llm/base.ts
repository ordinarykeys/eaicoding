import type { LLMConfig, ChatMessage, StreamCallbacks, StreamOptions } from "@/types/llm";
import { LLMError } from '../../../runtime/llm-errors.mjs';
export { LLMError, toLlmError, httpLlmError } from '../../../runtime/llm-errors.mjs';

/** A complete response with an explicit length stop; never a usable tool turn. */
export class LLMOutputLimitError extends LLMError {
  constructor(readonly maxTokens?: number, requestedMaxTokens?: number, contextWindow?: number) {
    const budget = maxTokens === undefined ? '' : `（本轮上限 ${maxTokens} Token${requestedMaxTokens && requestedMaxTokens !== maxTokens ? `，设置值 ${requestedMaxTokens}，上下文窗口 ${contextWindow ?? '未知'}` : ''}）`;
    super(`模型输出达到 Token 上限${budget}，结果不完整，未执行本轮工具调用。`, 400);
    this.name = "LLMOutputLimitError";
  }
}

export abstract class BaseLLMProvider {
  protected config: LLMConfig;
  protected abortController: AbortController | null = null;

  constructor(config: LLMConfig) {
    this.config = config;
  }

  abstract stream(
    messages: ChatMessage[],
    callbacks: StreamCallbacks,
    options?: StreamOptions,
  ): Promise<void>;

  abort() {
    this.abortController?.abort();
    this.abortController = null;
  }

  updateConfig(config: Partial<LLMConfig>) {
    this.config = { ...this.config, ...config };
  }
}
