import { useEffect, useRef } from 'react';
import { useChatStore } from '@/stores/chat';
import { flushChatStorage } from '@/stores/chat-storage';
import { getTimelineBoundaryState } from '@/services/timeline/api';
import { claimNextGoalRound, getGoalActivation, isGoalRoundClaimCurrent, stopGoalContinuation, subscribeGoalActivation } from '@/services/workflow/session';
import type { GoalRoundReservation } from '@/services/workflow/types';

const listeners = new Set<() => void>();
export function notifyGoalContinuation() { for (const listener of listeners) listener(); }

/** Adapt DSH's durable checkpoint / current-claim fences to the local run queue. */
export function useGoalContinuation(options: { run: (sessionId: string, round: GoalRoundReservation) => Promise<void>; isBusy: (id: string) => boolean; hasQueued: (id: string) => boolean; onError: (error: unknown) => void }) {
  const latest = useRef(options); latest.current = options;
  useEffect(() => {
    let disposed = false, queued = false;
    const driving = new Set<string>();
    const ready = (id: string) => !disposed && !latest.current.isBusy(id) && !latest.current.hasQueued(id)
      && useChatStore.getState().sessions.some(session => session.id === id && session.archivedAt === undefined) && getGoalActivation(id) === 'armed' && !getTimelineBoundaryState(id).pauseEnvironment;
    const schedule = () => {
      if (queued || disposed) return; queued = true;
      queueMicrotask(() => {
        queued = false; if (disposed) return;
        for (const session of useChatStore.getState().sessions) {
          const id = session.id;
          if (!session.workflow?.goal || driving.has(id) || !ready(id)) continue;
          driving.add(id);
          void (async () => {
            let admitted = false;
            try {
              await flushChatStorage();
              if (!ready(id)) return;
              const round = claimNextGoalRound(id, { idle: true, checkpointReady: true, competingQueued: latest.current.hasQueued(id) });
              if (!round) return;
              await flushChatStorage();
              if (!ready(id) || !isGoalRoundClaimCurrent(id, round.claim)) { stopGoalContinuation(id); return; }
              admitted = true;
              await latest.current.run(id, round);
            } catch (error) {
              if (useChatStore.getState().sessions.some(session => session.id === id)) stopGoalContinuation(id);
              latest.current.onError(error);
            } finally { driving.delete(id); if (admitted) schedule(); }
          })();
        }
      });
    };
    listeners.add(schedule);
    const unsubscribe = useChatStore.subscribe(schedule);
    const unsubscribeActivation = subscribeGoalActivation(schedule);
    schedule();
    return () => {
      disposed = true; listeners.delete(schedule); unsubscribe(); unsubscribeActivation();
      for (const session of useChatStore.getState().sessions) if (session.workflow?.goal) stopGoalContinuation(session.id);
    };
  }, []);
}
