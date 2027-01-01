import type { LLMConfig } from '@/types/llm';
import { prepareImageData } from './image-content';
import { OpenAIChatCore } from './openai-chat-core';
import { streamJsonViaTauri } from './tauri-proxy';

export class OpenAIChatCompletionsProvider extends OpenAIChatCore {
  constructor(config: LLMConfig) {
    super(config, streamJsonViaTauri, prepareImageData);
  }
}

export { OpenAIChatCompletionsProvider as OpenAIProvider };
