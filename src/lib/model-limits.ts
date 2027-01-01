import type { ProviderModel, ProviderProfile } from '@/stores/settings';

export const DEFAULT_CONTEXT_WINDOW = 1_000_000;
export const DEFAULT_CUSTOM_MAX_TOKENS = 128_000;

const positiveInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export function resolveModelLimits(model?: Pick<ProviderModel, 'contextWindow' | 'maxTokens'>, fallbackMaxTokens?: number) {
  return {
    contextWindow: positiveInteger(model?.contextWindow) ? model.contextWindow : DEFAULT_CONTEXT_WINDOW,
    maxTokens: positiveInteger(model?.maxTokens) ? model.maxTokens
      : positiveInteger(fallbackMaxTokens) ? fallbackMaxTokens : DEFAULT_CUSTOM_MAX_TOKENS,
  };
}

export function validateModelLimits(model: Pick<ProviderModel, 'id' | 'contextWindow' | 'maxTokens'>): void {
  for (const [name, value] of [['上下文窗口', model.contextWindow], ['最大输出 Token', model.maxTokens]] as const) {
    if (value !== undefined && !positiveInteger(value)) throw new Error(`模型 ${model.id || '（未命名）'} 的${name}必须为正整数。`);
  }
  const limits = resolveModelLimits(model);
  if (model.contextWindow !== undefined && model.maxTokens !== undefined && limits.maxTokens > limits.contextWindow)
    throw new Error(`模型 ${model.id || '（未命名）'} 的最大输出 Token 不能大于上下文窗口。`);
}

/** Upgrade only the old custom-provider fallback; explicit per-model/provider limits remain intact. */
export function migrateCustomModelLimits(profile: ProviderProfile): ProviderProfile {
  if (!profile.custom || profile.authMode !== 'api-key') return profile;
  const legacyDefault = profile.maxTokens === 8192;
  const maxTokens = legacyDefault ? DEFAULT_CUSTOM_MAX_TOKENS : profile.maxTokens;
  return { ...profile, maxTokens, models: profile.models?.map(model => {
    const limits = resolveModelLimits(model, maxTokens);
    // Preserve explicitly declared capabilities, including older small-context models.
    if (model.maxTokens === undefined && limits.maxTokens >= limits.contextWindow) {
      limits.maxTokens = Math.max(1, Math.min(profile.maxTokens, Math.floor(limits.contextWindow / 4)));
    }
    return { ...model, ...limits };
  }) };
}
