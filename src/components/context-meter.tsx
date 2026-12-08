import { useMemo } from "react";
import { useChatStore } from "@/stores/chat";
import { useSettingsStore } from "@/stores/settings";
import { resolveModelLimits } from "@/lib/model-limits";

const RADIUS = 7;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

/** Codex 的上下文用量环：弧长表示占用比例，具体数字放在无障碍标签里，不另加提示条。 */
export function ContextMeter() {
  const session = useChatStore(state => state.sessions.find(item => item.id === state.activeSessionId));
  const profile = useSettingsStore(state => state.profiles.find(item => item.id === state.activeProfileId) ?? state.profiles[0]);
  const budget = useMemo(() => {
    const messages = session?.messages ?? [];
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const measured = messages[index].agentTrace?.contextBudget;
      if (measured) return measured;
    }
    return undefined;
  }, [session]);
  if (!profile) return null;
  const model = profile.models?.find(item => item.id === profile.model);
  const contextWindow = resolveModelLimits(model, profile.maxTokens).contextWindow;
  const used = Math.min(budget?.inputTokens ?? 0, contextWindow);
  const ratio = used / contextWindow;
  const percent = Math.round(ratio * 1000) / 10;
  const compactions = budget?.compactions ? `，已自动压缩 ${budget.compactions} 次` : "";
  return <span className="harness-context-meter" role="img" data-pressure={ratio >= 0.95 ? "critical" : ratio >= 0.8 ? "high" : "normal"}
    aria-label={`上下文已用 ${percent}%（${used.toLocaleString()} / ${contextWindow.toLocaleString()} tokens）${compactions}`}>
    <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true">
      <circle className="harness-context-track" cx="10" cy="10" r={RADIUS} />
      <circle className="harness-context-arc" cx="10" cy="10" r={RADIUS} strokeDasharray={`${ratio * CIRCUMFERENCE} ${CIRCUMFERENCE}`} strokeLinecap={ratio > 0 ? "round" : "butt"} />
    </svg>
  </span>;
}
