// The same pi-ai protocol implementations used by Harness, with native credential transport.
import type {
  AssistantMessage,
  Message,
  Model,
  Api,
  SimpleStreamOptions,
  ProviderResponse,
} from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import type { LLMConfig, ChatMessage, StreamCallbacks, StreamOptions } from "@/types/llm";
import { BaseLLMProvider, LLMOutputLimitError, toLlmError } from "./base";
import { providerFetch } from "./provider-fetch";
import { outputBudget } from '../../../runtime/token-budget.mjs';
import { resolveModelLimits } from '@/lib/model-limits';
import { normalizeUsage } from './usage';
import { toolJsonSchema } from '../agent/tool-json-schema';
import { prepareImageData, userImageContent, modelInputModalities, type ImageData } from './image-content';

const zeroUsage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
export class PiProvider extends BaseLLMProvider {
  async stream(
    messages: ChatMessage[],
    callbacks: StreamCallbacks,
    options?: StreamOptions,
  ): Promise<void> {
    const controller = new AbortController();
    this.abortController = controller;
    let lastResponse: ProviderResponse | undefined;
    try {
      const config = this.config;
      const imageData = await prepareImageData(messages, config, controller.signal);
      const api =
        config.protocol === "openai-chat-completions"
          ? "openai-completions"
          : config.protocol;
      const adapter =
        api === "anthropic-messages"
          ? await import("@earendil-works/pi-ai/api/anthropic-messages")
          : api === "openai-responses"
            ? await import("@earendil-works/pi-ai/api/openai-responses")
            : await import("@earendil-works/pi-ai/api/openai-completions");
      if (controller.signal.aborted) return;
      const metadata = config.modelMetadata ?? {};
      const limits = resolveModelLimits({ contextWindow: config.contextWindow ?? metadata.contextWindow as number | undefined, maxTokens: config.maxTokens ?? metadata.maxTokens as number | undefined });
      const model = {
        ...metadata,
        id: config.model,
        name: metadata.name ?? config.model,
        type: "chat",
        provider: config.provider,
        api,
        baseUrl: config.baseUrl,
        reasoning: metadata.reasoning ?? false,
        input: modelInputModalities(config) ?? ['text'],
        contextWindow: limits.contextWindow,
        maxTokens: limits.maxTokens,
        cost: zeroUsage.cost,
      } as unknown as Model<Api>;
      // The SDK's neutral enum ends at max; preserve the configured wire value for ultra.
      if (config.reasoningEffort === 'ultra') model.thinkingLevelMap = { ...model.thinkingLevelMap, max: 'ultra' };
      const context = piContext(messages, config, options, imageData);
      const budget = outputBudget(context, limits.contextWindow, limits.maxTokens);
      let actualMaxTokens = budget.maxTokens;
      const requestFetch = providerFetch(config.profileId, config.protocol, config.model);
      const streamOptions: SimpleStreamOptions = {
        signal: controller.signal,
        apiKey: "native-provider-key",
        fetch: async (input, init) => {
          lastResponse = undefined;
          const response = await requestFetch(input, init);
          lastResponse = { status: response.status, headers: Object.fromEntries(response.headers) };
          return response;
        },
        maxTokens: budget.maxTokens,
        onResponse: response => { lastResponse = response; },
        onPayload: payload => {
          const body = payload as Record<string, unknown>;
          const actual = body.max_tokens ?? body.max_completion_tokens ?? body.max_output_tokens;
          if (typeof actual === 'number') actualMaxTokens = actual;
        },
        temperature: config.temperature,
        reasoning: (config.reasoningEffort === 'off' ? undefined : config.reasoningEffort === 'ultra' ? 'max' : config.reasoningEffort) as SimpleStreamOptions['reasoning'],
        maxRetries: 0,
      };
      let text = "",
        reasoning = "",
        completed = false;
      const stream = adapter.streamSimple(
        model as never,
        context,
        streamOptions,
      );
      for await (const event of stream) {
        callbacks.onActivity?.();
        if (controller.signal.aborted) return;
        if (event.type === "text_delta") {
          text += event.delta;
          callbacks.onToken(event.delta);
        }
        if (event.type === "thinking_delta") {
          reasoning += event.delta;
          callbacks.onReasoningToken?.(event.delta);
        }
        if (event.type === "error")
          throw toLlmError(event.error.errorMessage || "模型请求失败", lastResponse, event.error.rawStopReason);
        if (event.type === "done") {
          const usage = normalizeUsage(event.message.usage); if (usage) callbacks.onUsage?.(usage);
          if (event.message.stopReason === "length")
            throw new LLMOutputLimitError(actualMaxTokens, limits.maxTokens, limits.contextWindow);
          for (const part of event.message.content)
            if (part.type === "toolCall")
              callbacks.onToolCall?.({
                id: part.id,
                name: part.name,
                arguments: part.arguments,
                rawArguments: JSON.stringify(part.arguments),
              });
          completed = true;
          callbacks.onComplete(text, {
            reasoningContent: reasoning,
            providerMessage: event.message,
          });
        }
      }
      if (!completed && !controller.signal.aborted)
        throw new Error("模型响应在结束标记之前中断，本轮工具未执行。");
    } catch (error) {
      if (!controller.signal.aborted)
        callbacks.onError(
          toLlmError(error, lastResponse),
        );
    }
  }
}

export function piContext(messages: ChatMessage[], config: LLMConfig, options?: StreamOptions, images?: ImageData) {
  const api = config.modelMetadata?.api ?? (config.protocol === "openai-chat-completions" ? "openai-completions" : config.protocol);
      const history: Message[] = messages
        .filter((m) => m.role !== "system")
        .map((m) => {
          if (m.role === "tool")
            return {
              role: "toolResult",
              toolCallId: m.toolCallId ?? "unknown",
              toolName: m.toolName ?? "tool",
              content: [{ type: "text", text: m.content }],
              isError: false,
              timestamp: m.timestamp,
            };
          if (m.role === "user")
            return { role: "user", content: m.images?.length ? userImageContent(m, images) : m.content, timestamp: m.timestamp };
          // Preserve signatures and provider replay metadata within and across tool steps.
          if (
            m.providerMessage &&
            typeof m.providerMessage === "object" &&
            (m.providerMessage as AssistantMessage).role === "assistant" &&
            Array.isArray((m.providerMessage as AssistantMessage).content) &&
            typeof (m.providerMessage as AssistantMessage).api === "string"
          )
            return m.providerMessage as AssistantMessage;
          const content: AssistantMessage["content"] = m.content
            ? [{ type: "text", text: m.content }]
            : [];
          for (const call of m.toolCalls ?? [])
            content.push({
              type: "toolCall",
              id: call.id,
              name: call.name,
              arguments: call.arguments as never,
            });
          return {
            role: "assistant",
            content,
            api,
            provider: config.provider,
            model: config.model,
            usage: zeroUsage,
            stopReason: m.toolCalls?.length ? "toolUse" : "stop",
            timestamp: m.timestamp,
          } as AssistantMessage;
        });
      return normalizeContext({
        systemPrompt:
          messages
            .filter((m) => m.role === "system")
            .map((m) => m.content)
            .join("\n\n") || config.systemPrompt,
        messages: history,
        tools: (options?.tools ?? []).map((t) => ({
          name: t.name,
          description: t.description,
          parameters: toolJsonSchema(t.parameters, true) as typeof t.parameters,
        })),
      });
}
