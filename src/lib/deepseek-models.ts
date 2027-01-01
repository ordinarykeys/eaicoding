/** Keep settings, the composer and API requests on the same supported catalog. */
// Default ceiling when no model-specific output allowance is supplied.
export const DEEPSEEK_DEFAULT_MAX_TOKENS = 128_000;

export const DEEPSEEK_MODELS = [
  { id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", ownedBy: "DeepSeek" },
  { id: "deepseek-v4-pro", name: "DeepSeek-V4-Pro", ownedBy: "DeepSeek" },
] as const;

export function normalizeDeepSeekModel(id: string): string {
  return id === "deepseek-v4-pro" || id === "deepseek-reasoner"
    ? "deepseek-v4-pro" : "deepseek-flash";
}

export function deepSeekModelLabel(id: string): string {
  return DEEPSEEK_MODELS.find(model => model.id === normalizeDeepSeekModel(id))!.name;
}

export const deepSeekModelCatalog = () => DEEPSEEK_MODELS.map(({ id, name, ownedBy }) => ({
  id, name, ownedBy, reasoning: true, defaultEffort: "high",
  // DSH llm-deepseek/models.ts declares vision for Flash; Pro remains text-only.
  inputModalities: id === 'deepseek-flash' ? ['text', 'image'] : ['text'],
  thinkingLevelMap: { off: "off", minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" },
}));
