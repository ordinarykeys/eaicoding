import type { LLMConfig } from "@/types/llm";
import { useDeepSeekAccount } from "@/stores/deepseek-account";
import { useSettingsStore } from "@/stores/settings";
import { createModelConnectionState } from "./model-connection-state";

const state = createModelConnectionState();
export const modelConnectionSignature = (profileId: string | undefined, provider: string, protocol: string, baseUrl: string, model: string) => JSON.stringify([profileId ?? "account", provider, protocol, baseUrl, model]);
export function beginModelConnectionCheck(config: LLMConfig) {
  return state.begin(modelConnectionSignature(config.profileId, config.provider, config.protocol, config.baseUrl, config.model));
}
export const isModelConnectionVerified = (signature: string) => state.has(signature);
export const subscribeModelConnection = (listener: () => void) => state.subscribe(listener);
useDeepSeekAccount.subscribe((current, previous) => {
  if (current.view.signedIn !== previous.view.signedIn) state.clear();
});

useSettingsStore.subscribe((current, previous) => {
  if (current.profiles !== previous.profiles || current.activeProfileId !== previous.activeProfileId) state.clear();
});