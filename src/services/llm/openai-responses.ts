import type { ChatMessage, StreamCallbacks, StreamOptions, ToolCall } from "@/types/llm";
import { BaseLLMProvider, httpLlmError, toLlmError } from "./base";
import {
  buildOpenAIEndpoint,
  createSseJsonEventParser,
  extractTextFromOpenAIJson,
  extractToolCallsFromOpenAIJson,
  isOpenAIUsageOnlyChunk,
  parseOpenAIResponseText,
  summarizeOpenAIJson,
} from "./openai-shared";
import { streamJsonViaTauri } from "./tauri-proxy";
import { prepareImageData } from './image-content';

export class OpenAIResponsesProvider extends BaseLLMProvider {
  async stream(
    messages: ChatMessage[],
    callbacks: StreamCallbacks,
    _options?: StreamOptions,
  ): Promise<void> {
    const controller = new AbortController();
    this.abortController = controller;
    let imageData;
    try { imageData = await prepareImageData(messages, this.config, controller.signal); }
    catch (error) { if (!controller.signal.aborted) callbacks.onError(toLlmError(error)); return; }

    const systemMessage = messages.find((message) => message.role === "system");
    const transcript = messages
      .filter((message) => message.role !== "system")
      .map((message) => {
        const role =
          message.role === "tool"
            ? `tool:${message.toolName ?? "unknown"}`
            : message.role;
        return `<${role}>\n${message.content}`;
      })
      .join("\n\n");

    const body: Record<string, unknown> = {
      model: this.config.model,
      input: imageData.size ? messages.filter(message => message.role !== 'system').map(message => ({
        role: message.role === 'assistant' ? 'assistant' : 'user',
        content: [
          ...(message.content ? [{ type: message.role === 'assistant' ? 'output_text' : 'input_text', text: message.content }] : []),
          ...(message.images ?? []).map(image => ({ type: 'input_image', detail: 'auto', image_url: `data:${image.mimeType};base64,${imageData.get(image.id)!.data}` })),
        ],
      })) : transcript || " ",
      instructions: systemMessage?.content ?? this.config.systemPrompt,
      stream: true,
      store: false,
    };
    if (this.config.maxTokens !== undefined) {
      body.max_output_tokens = this.config.maxTokens;
    }
    if (this.config.temperature !== undefined) {
      body.temperature = this.config.temperature;
    }

    let fullText = "";
    let sawSseEvent = false;
    const toolCalls: ToolCall[] = [];
    const sseParser = createSseJsonEventParser((json) => {
      sawSseEvent = true;
      if (isOpenAIUsageOnlyChunk(json)) return;
      const text = extractTextFromOpenAIJson(json);
      if (text) {
        fullText += text;
        callbacks.onToken(text);
      }
      toolCalls.push(...extractToolCallsFromOpenAIJson(json));
    });

    let response;
    try {
      response = await streamJsonViaTauri(
        buildOpenAIEndpoint(this.config.baseUrl, "responses"),
        {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.config.apiKey}`,
        },
        body,
        (chunk) => sseParser.feed(chunk),
        120,
        controller.signal,
      );
    } catch (err) {
      if ((err as Error).name === "AbortError") return;
      callbacks.onError(toLlmError(err));
      return;
    }

    if (controller.signal.aborted) return;
    sseParser.flush();

    if (response.status < 200 || response.status >= 300) {
      callbacks.onError(
        httpLlmError(response.status, response.text, response.headers),
      );
      return;
    }

    const parsed = sawSseEvent
      ? { text: fullText, toolCalls }
      : parseOpenAIResponseText(response.text);
    if (parsed.toolCalls.length > 0) {
      for (const call of parsed.toolCalls) {
        callbacks.onToolCall?.(call);
      }
      callbacks.onComplete(parsed.text);
      return;
    }

    if (!parsed.text) {
      const summary = summarizeOpenAIJson(null, response.text);
      callbacks.onError(
        new Error(
          `LLM 返回为空：当前协议为 OpenAI Responses（/responses），成功响应但未包含可见文本或工具调用。${summary}`,
        ),
      );
      return;
    }

    if (!sawSseEvent) callbacks.onToken(parsed.text);
    callbacks.onComplete(parsed.text);
  }
}
