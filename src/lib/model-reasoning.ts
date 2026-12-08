import type { ProviderModel } from '@/stores/settings';

export const REASONING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
export type ReasoningLevel = typeof REASONING_LEVELS[number];
export const reasoningLevelLabel = (level: string) => level === 'off' ? 'none' : level;

export function supportedReasoningLevels(model?: Pick<ProviderModel, 'reasoning' | 'thinkingLevelMap'>): ReasoningLevel[] {
  if (!model?.reasoning) return [];
  return REASONING_LEVELS.filter(level => model.thinkingLevelMap?.[level] !== null &&
    (!['xhigh', 'max', 'ultra'].includes(level) || model.thinkingLevelMap?.[level] !== undefined));
}

export function withReasoningLevels(model: ProviderModel, selected: readonly string[]): Partial<ProviderModel> {
  return {
    reasoning: selected.length > 0,
    thinkingLevelMap: Object.fromEntries(REASONING_LEVELS.map(level => [level, selected.includes(level)
      ? level === 'off' && model.thinkingLevelMap?.[level] === 'off' ? 'none' : model.thinkingLevelMap?.[level] ?? (level === 'off' ? 'none' : level)
      : null])),
    defaultEffort: model.defaultEffort && selected.includes(model.defaultEffort) ? model.defaultEffort : undefined,
  };
}

export function resolveReasoningEffort(model: ProviderModel | undefined, selected?: string): string | undefined {
  const supported = supportedReasoningLevels(model);
  if (selected && supported.includes(selected as ReasoningLevel)) return selected;
  return model?.defaultEffort && supported.includes(model.defaultEffort as ReasoningLevel) ? model.defaultEffort : undefined;
}
