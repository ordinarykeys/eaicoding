import type { TokenUsage } from '@/types/llm';
const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
export function normalizeUsage(raw: unknown): TokenUsage | undefined {
  if (!raw || typeof raw !== 'object') return;
  const value = raw as Record<string, any>;
  const input = number(value.input ?? value.input_tokens ?? value.prompt_tokens ?? value.promptTokenCount ?? value.inputTokens);
  const output = number(value.output ?? value.output_tokens ?? value.completion_tokens ?? value.candidatesTokenCount ?? value.outputTokens);
  const reasoningRaw = value.reasoning ?? value.output_tokens_details?.reasoning_tokens ?? value.completion_tokens_details?.reasoning_tokens ?? value.thoughtsTokenCount;
  return { input, output, reasoning: typeof reasoningRaw === 'number' ? number(reasoningRaw) : undefined,
    cacheRead: number(value.cacheRead ?? value.cache_read_input_tokens ?? value.prompt_tokens_details?.cached_tokens ?? value.cachedContentTokenCount), cacheWrite: number(value.cacheWrite ?? value.cache_creation_input_tokens), total: number(value.totalTokens ?? value.total_tokens ?? value.totalTokenCount) || input + output };
}
export function addUsage(a: TokenUsage | undefined, b: TokenUsage): TokenUsage { return { input: (a?.input ?? 0) + b.input, output: (a?.output ?? 0) + b.output, reasoning: a?.reasoning === undefined && b.reasoning === undefined ? undefined : (a?.reasoning ?? 0) + (b.reasoning ?? 0), cacheRead: (a?.cacheRead ?? 0) + (b.cacheRead ?? 0), cacheWrite: (a?.cacheWrite ?? 0) + (b.cacheWrite ?? 0), total: (a?.total ?? 0) + b.total }; }
