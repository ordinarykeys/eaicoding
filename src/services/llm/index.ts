import type { ChatMessage, LLMConfig, StreamCallbacks, StreamOptions } from "@/types/llm";
import { beginModelConnectionCheck } from "./model-connection-status";
import { DeepSeekMessagesProvider } from "./deepseek-messages";
import { PiProvider } from "./pi-provider";
import { NativePiProvider } from "./native-pi-provider";
import { GeminiProvider } from "./gemini";
import { BedrockProvider } from "./bedrock";
import { BaseLLMProvider } from "./base";
import { OpenAIChatCompletionsProvider } from "./openai";

/** Explicit protocol factory. Each API shape has its own adapter. */
export function createLLMProvider(config: LLMConfig): BaseLLMProvider {
  if (!config.profileId && config.provider !== "deepseek") throw new Error("第三方提供商必须使用已保存的模型配置。");
  const provider = config.profileId && config.protocol === "pi-ai" ? new NativePiProvider(config)
    : config.provider === "deepseek" && config.protocol === "anthropic-messages" ? new DeepSeekMessagesProvider(config)
      : !config.profileId ? new OpenAIChatCompletionsProvider(config)
        : config.protocol === "google-generative-ai" ? new GeminiProvider(config)
          : config.protocol === "bedrock-converse" ? new BedrockProvider(config) : new PiProvider(config);
  return new ConnectionTrackingProvider(config, provider);
}

class ConnectionTrackingProvider extends BaseLLMProvider {
  constructor(config: LLMConfig, private readonly provider: BaseLLMProvider) { super(config); }
  updateConfig(config: Partial<LLMConfig>) { super.updateConfig(config); this.provider.updateConfig(config); }
  abort() { this.provider.abort(); super.abort(); }
  stream(messages: ChatMessage[], callbacks: StreamCallbacks, options?: StreamOptions): Promise<void> {
    const markVerified = beginModelConnectionCheck(this.config);
    return this.provider.stream(messages, { ...callbacks, onComplete: (text, metadata) => {
      markVerified();
      callbacks.onComplete(text, metadata);
    } }, options);
  }
}

export { BaseLLMProvider };
export { LLMError, LLMOutputLimitError } from "./base";
export type { LLMConfig, ChatMessage, StreamCallbacks } from "@/types/llm";
