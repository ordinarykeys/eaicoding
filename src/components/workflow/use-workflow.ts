/** Adapted from DSH ui-goal/GoalBar.tsx action lifetime handling (MIT). See UPSTREAM.md. */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useChatStore } from "@/stores/chat";
import { getGoalActivation, getSessionWorkflow, subscribeGoalActivation } from "@/services/workflow/session";

export function useWorkflow(sessionId: string) {
  const session = useChatStore(state => state.sessions.find(item => item.id === sessionId));
  const subscribe = useCallback((notify: () => void) => subscribeGoalActivation(changedId => {
    if (changedId === sessionId) notify();
  }), [sessionId]);
  const snapshot = useCallback(() => getGoalActivation(sessionId), [sessionId]);
  const activation = useSyncExternalStore(subscribe, snapshot, snapshot);
  return { workflow: session ? getSessionWorkflow(sessionId) : null, activation };
}

/** The ref also prevents duplicate decisions before React disables a button. */
export function useWorkflowAction() {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pendingRef = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  const run = async (action: () => unknown | Promise<unknown>) => {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    try {
      await action();
    } catch (cause) {
      if (alive.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      pendingRef.current = false;
      if (alive.current) setPending(false);
    }
  };
  return { pending, error, run };
}

export function goalPhaseLabel(phase: string, armed: boolean, exhausted = false) {
  if (exhausted && phase !== "complete") return "轮次用尽";
  if (phase === "active") return armed ? "目标进行中" : "目标待继续";
  if (phase === "paused") return "目标已暂停";
  if (phase === "blocked") return "目标受阻";
  return "目标已完成";
}
