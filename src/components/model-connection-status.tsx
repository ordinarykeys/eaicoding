import { useEffect, useState, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useSettingsStore } from "@/stores/settings";
import { useDeepSeekAccount } from "@/stores/deepseek-account";
import { normalizeDeepSeekModel } from "@/lib/deepseek-models";
import { isModelConnectionVerified, modelConnectionSignature, subscribeModelConnection } from "@/services/llm/model-connection-status";

/** Read-only status for the currently selected model and credential. */
export function ModelConnectionStatus() {
  const profiles = useSettingsStore(state => state.profiles);
  const activeProfileId = useSettingsStore(state => state.activeProfileId);
  const profile = profiles.find(item => item.id === activeProfileId) ?? profiles[0];
  const accountSignedIn = useDeepSeekAccount(state => state.view.signedIn);
  const model = profile?.models?.find(item => item.id === profile.model);
  const isAccount = profile?.authMode !== "api-key";
  const signature = profile ? modelConnectionSignature(isAccount ? undefined : profile.id, profile.provider, isAccount ? "anthropic-messages" : profile.protocol === "pi-ai" ? "pi-ai" : model?.protocol ?? profile.protocol, isAccount ? "https://api.deepseek.com/anthropic" : model?.baseUrl ?? profile.baseUrl, isAccount ? normalizeDeepSeekModel(profile.model) : profile.model) : "";
  const verified = useSyncExternalStore(subscribeModelConnection, () => Boolean(signature && isModelConnectionVerified(signature)), () => false);
  const [environmentConfigured, setEnvironmentConfigured] = useState<boolean | "unknown" | undefined>();
  useEffect(() => {
    let active = true;
    if (!profile?.envKey?.trim()) { setEnvironmentConfigured(undefined); return () => { active = false; }; }
    setEnvironmentConfigured(undefined);
    void invoke<Record<string, boolean>>("model_provider_environment_status")
      .then(status => { if (active) setEnvironmentConfigured(status[profile.id] === true); })
      .catch(() => { if (active) setEnvironmentConfigured("unknown"); });
    return () => { active = false; };
  }, [profile?.envKey, profile?.id]);
  if (!profile) return <span className="text-amber-600 dark:text-amber-400">需要配置模型</span>;
  if (isAccount) return <span className={accountSignedIn ? "text-foreground" : "text-amber-600 dark:text-amber-400"}>{accountSignedIn ? (verified ? "连接已验证" : "已登录，未验证") : "未登录"}</span>;
  if (!model && profile.models?.length) return <span className="text-amber-600 dark:text-amber-400">当前模型不存在</span>;
  const baseUrl = model?.baseUrl ?? profile.baseUrl;
  if (verified) return <span className="text-foreground">连接已验证</span>;
  if (/^(https?:\/\/)?(localhost|127\.0\.0\.1|\[::1\])(?::|\/|$)/i.test(baseUrl) && !profile.credentialConfigured) return <span className="text-foreground">本地免密</span>;
  if (profile.credentialConfigured) return <span className="text-foreground">凭据已配置，未验证</span>;
  if (profile.envKey?.trim()) return <span className={environmentConfigured === true ? "text-foreground" : "text-amber-600 dark:text-amber-400"}>{environmentConfigured === undefined ? "正在检查环境变量" : environmentConfigured === "unknown" ? "无法检查环境变量" : environmentConfigured ? "环境变量已设置，未验证" : "环境变量未设置"}</span>;
  return <span className="text-amber-600 dark:text-amber-400">需要配置凭据</span>;
}