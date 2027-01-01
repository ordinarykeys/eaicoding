import type {
  ChatMessage,
  StreamCallbacks,
  StreamOptions,
  ToolCall,
} from "@/types/llm";
import { BaseLLMProvider, LLMOutputLimitError, httpLlmError, toLlmError } from "./base";
import { providerFetch } from "./provider-fetch";
import { piContext } from './pi-provider';
import { resolveModelLimits } from '@/lib/model-limits';
import { outputBudget } from '../../../runtime/token-budget.mjs';
import { normalizeUsage } from './usage';
import { prepareImageData } from './image-content';
import { toolJsonSchema } from '../agent/tool-json-schema';
/** Bedrock's bearer-token Converse API; native AWS profile/SigV4 login is not advertised. */
export class BedrockProvider extends BaseLLMProvider {
  async stream(
    messages: ChatMessage[],
    callbacks: StreamCallbacks,
    options?: StreamOptions,
  ): Promise<void> {
    const controller = new AbortController();
    this.abortController = controller;
    try {
      const imageData = await prepareImageData(messages, this.config, controller.signal);
      const limits = resolveModelLimits({ contextWindow: this.config.contextWindow, maxTokens: this.config.maxTokens });
      const budget = outputBudget(piContext(messages, this.config, options, imageData), limits.contextWindow, limits.maxTokens);
      const conversation: { role: string; content: unknown[] }[] = [];
      for (const m of messages.filter((m) => m.role !== "system")) {
        const content: unknown[] =
          m.role === "tool"
            ? [
                {
                  toolResult: {
                    toolUseId: m.toolCallId,
                    content: [{ text: m.content }],
                    status: "success",
                  },
                },
              ]
            : [
                ...(m.content ? [{ text: m.content }] : []),
                ...(m.images ?? []).map(image => ({ image: { format: image.mimeType.split('/')[1], source: { bytes: imageData.get(image.id)!.data } } })),
                ...(m.toolCalls ?? []).map((c) => ({
                  toolUse: {
                    toolUseId: c.id,
                    name: c.name,
                    input: c.arguments,
                  },
                })),
              ];
        const role = m.role === "assistant" ? "assistant" : "user";
        const last = conversation.at(-1);
        if (last?.role === role) last.content.push(...content);
        else conversation.push({ role, content });
      }
      const body: Record<string, unknown> = {
        messages: conversation,
        system: messages
          .filter((m) => m.role === "system")
          .map((m) => ({ text: m.content })),
        inferenceConfig: {
          maxTokens: budget.maxTokens,
          temperature: this.config.temperature,
        },
      };
      if (options?.tools?.length)
        body.toolConfig = {
          tools: options.tools.map((t) => ({
            toolSpec: {
              name: t.name,
              description: t.description,
              inputSchema: { json: toolJsonSchema(t.parameters, true) },
            },
          })),
        };
      const response = await providerFetch(
        this.config.profileId,
        this.config.protocol,
        this.config.model,
      )(
        `${this.config.baseUrl.replace(/\/+$/, "")}/model/${encodeURIComponent(this.config.model)}/converse`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: controller.signal,
        },
      );
      if (!response.ok)
        throw httpLlmError(response.status, await response.text(), response.headers);
      const value = await response.json();
      callbacks.onActivity?.();
      const usage = normalizeUsage(value.usage); if (usage) callbacks.onUsage?.(usage);
      if (value.stopReason === "max_tokens")
        throw new LLMOutputLimitError(budget.maxTokens, limits.maxTokens, limits.contextWindow);
      if (!["end_turn", "tool_use", "stop_sequence"].includes(value.stopReason))
        throw new Error(`Bedrock 停止：${value.stopReason ?? "响应不完整"}`);
      let text = "";
      const calls: ToolCall[] = [];
      for (const part of value.output?.message?.content ?? []) {
        if (typeof part.text === "string") text += part.text;
        if (part.toolUse)
          calls.push({
            id: part.toolUse.toolUseId,
            name: part.toolUse.name,
            arguments: part.toolUse.input,
          });
      }
      if (text) callbacks.onToken(text);
      for (const call of calls) callbacks.onToolCall?.(call);
      callbacks.onComplete(text);
    } catch (error) {
      if (!controller.signal.aborted)
        callbacks.onError(
          toLlmError(error),
        );
    }
  }
}
