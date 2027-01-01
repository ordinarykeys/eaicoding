import { keys } from 'idb-keyval';
import { invoke } from '@tauri-apps/api/core';
import { useChatStore } from '@/stores/chat';
import { flushChatStorage } from '@/stores/chat-storage';
import { readExecutionSnapshot, type ExecutionSnapshot } from '@/services/agent/execution-store';
import { loadHistoryRoots, serializeHistory, subscribeHistoryChanges } from '@/services/session-history';
import { maintainCaches, type AttachmentRoots } from '@/services/cache-maintenance';
import { notifyImageAttachmentRootsChanged, type ImageAttachmentRoot } from '@/services/image-attachments';
import type { ChatSession } from '@/types/llm';

interface ComposerRoots { draftImages: ImageAttachmentRoot[]; queuedImages: ImageAttachmentRoot[]; busy: boolean }

function parsePaths(values: unknown[]): string[] {
  const paths = new Set<string>();
  const seen = new WeakSet<object>();
  let count = 0;
  const visit = (value: unknown): void => {
    if (++count > 250_000) throw new Error('缓存引用过多，已跳过本次清理');
    if (typeof value === 'string') {
      if (value.includes('parse-runs') && (/^[A-Za-z]:[\\/]/.test(value) || value.startsWith('/') || value.startsWith(String.fromCharCode(92, 92)))) paths.add(value);
      else if (value.length < 1_048_576 && (value.startsWith('{') || value.startsWith('['))) {
        let parsed: unknown;
        try { parsed = JSON.parse(value); } catch { return; }
        visit(parsed);
      }
    } else if (value && typeof value === 'object' && !seen.has(value)) {
      seen.add(value); for (const child of Object.values(value)) visit(child);
    }
  };
  for (const value of values) visit(value);
  return [...paths];
}

export function startSessionCacheMaintenance(composer: () => ComposerRoots): () => void {
  let stopped = false;
  let running = false;
  const notify = () => notifyImageAttachmentRootsChanged();
  const unsubscribe = useChatStore.subscribe(notify);
  const unsubscribeHistory = subscribeHistoryChanges(notify);
  const readRoots = async (): Promise<AttachmentRoots> => {
    const busy = composer().busy;
    if (busy || !useChatStore.persist.hasHydrated()) return { sessions: [], executions: [], draftImages: [], busy: true, complete: false, migrationReady: false, historyReady: false };
    await flushChatStorage();
    const history = await loadHistoryRoots();
    const sessions = useChatStore.getState().sessions;
    const executionIds = (await keys()).filter((key): key is string => typeof key === 'string' && key.startsWith('eaicoding-agent-execution:')).map(key => key.slice('eaicoding-agent-execution:'.length));
    const storedExecutions = await Promise.all(executionIds.map(readExecutionSnapshot));
    const executions = storedExecutions.filter((item): item is ExecutionSnapshot => item !== null);
    const complete = history.complete && storedExecutions.every(item => item !== null);
    const current = composer();
    return { sessions, extraRoots: history.sessions as ChatSession[], executions, draftImages: current.draftImages, queuedImages: current.queuedImages, busy: stopped || current.busy, complete, migrationReady: useChatStore.persist.hasHydrated(), historyReady: history.complete };
  };
  const tick = async () => {
    if (stopped || running || composer().busy) return;
    running = true;
    try {
      await serializeHistory(async () => {
        const result = await maintainCaches({ readRoots });
        if (result.status !== 'completed' || stopped || composer().busy) return;
        const roots = await readRoots();
        if (!roots.complete || !roots.historyReady || roots.busy) return;
        await invoke('cleanup_parse_cache', { request: { protectedPaths: parsePaths([roots.sessions, roots.extraRoots, roots.executions]) } });
      });
    } catch (error) { console.warn('缓存维护已跳过', error); }
    finally { running = false; }
  };
  const initial = setTimeout(() => void tick(), 5_000);
  const timer = setInterval(() => void tick(), 10 * 60_000);
  return () => { stopped = true; notify(); clearTimeout(initial); clearInterval(timer); unsubscribe(); unsubscribeHistory(); };
}
