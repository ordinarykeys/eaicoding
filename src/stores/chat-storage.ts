import type { PersistStorage, StateStorage, StorageValue } from "zustand/middleware";
import type { ChatMessage, ChatSession } from "@/types/llm";
import { idbStorage } from "@/lib/idb-storage";
import { clearExecutionSnapshot } from "@/services/agent/execution-store";

const LEGACY_KEY = "eaicoding-chat";
const INDEX_KEY = "eaicoding-chat-index";
const SESSION_PREFIX = "eaicoding-chat-session:";

interface ChatStorageState {
  sessions: ChatSession[];
  workspaces: string[];
  activeSessionId: string | null;
}
type PersistedChatState = StorageValue<ChatStorageState>;

interface ChatIndex {
  activeSessionId: string | null;
  sessionIds: string[];
  /** Absent in older v3 indexes; derive it from their session records. */
  workspaces?: string[];
  /** Retired records are deleted after the new index commits. */
  cleanupSessionIds?: string[];
}

function parseJson<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function collectWorkspaces(sessions: ChatSession[], workspaces?: string[]): string[] {
  return [...new Set([...(Array.isArray(workspaces) ? workspaces : []), ...sessions.map((session) => session.workspacePath)]
    .filter((path): path is string => typeof path === "string" && path.trim().length > 0))];
}

function resolveActiveSession(sessions: ChatSession[], activeSessionId: string | null): string | null {
  if (!activeSessionId) return null;
  return sessions.find((session) => session.id === activeSessionId && session.archivedAt === undefined)?.id
    ?? sessions.find((session) => session.archivedAt === undefined)?.id ?? null;
}

// A saved streaming snapshot cannot resume its native task after a restart.
// Keep the source/results, but settle its transient spinner and pending tools.
function restoreInterruptedSession(session: ChatSession): ChatSession {
  return { ...session, messages: session.messages.map(message => {
    if (message.agentTrace?.subagents?.some(agent => agent.status === 'running')) message = {
      ...message, agentTrace: { ...message.agentTrace, subagents: message.agentTrace.subagents.map(agent => agent.status === 'running'
        ? { ...agent, status: 'aborted' as const, currentStatus: undefined, result: '上次子任务已中断，未自动重放。请检查文件现状后重新委派。' } : agent) },
    };
    if (!message.isStreaming) return { ...message, activeToolCallId: undefined };
    const note = "上次执行已中断，可发送消息继续。";
    return { ...message, isStreaming: false, activeToolCallId: undefined,
      content: message.content ? `${message.content}\n\n${note}` : note,
      agentTrace: message.agentTrace ? { ...message.agentTrace, outcome: "aborted" as const, finalAnswer: message.content || note } : undefined,
    };
  }) };
}

// Capture before the first await. Store actions replace session/message objects;
// only new messages need a deep copy, including the runner's mutable agentTrace.
// Reuse historical snapshots instead of cloning or serializing the whole store
// on each token. An in-place session revision explicitly refreshes its messages.
const sessionSnapshots = new WeakMap<ChatSession, { revision: number; value: ChatSession }>();
const messageSnapshots = new WeakMap<ChatMessage, ChatMessage>();
function captureSession(session: ChatSession): ChatSession {
  const previous = sessionSnapshots.get(session);
  if (previous?.revision === session.updatedAt) return previous.value;
  const { messages, ...metadata } = session;
  const value = { ...structuredClone(metadata), messages: messages.map(message => {
    const cached = previous ? undefined : messageSnapshots.get(message);
    if (cached) return cached;
    const copy = structuredClone(message);
    messageSnapshots.set(message, copy);
    return copy;
  }) };
  sessionSnapshots.set(session, { revision: session.updatedAt, value });
  return value;
}
function captureState(value: PersistedChatState): PersistedChatState {
  return { version: value.version, state: {
    sessions: value.state.sessions.map(captureSession),
    workspaces: collectWorkspaces(value.state.sessions, value.state.workspaces),
    activeSessionId: resolveActiveSession(value.state.sessions, value.state.activeSessionId),
  } };
}
const SESSION_BATCH_SIZE = 32;
const lastWrittenBySessionId = new Map<string, { value: ChatSession; serialized: string }>();
function sameIndex(left: ChatIndex | null, right: ChatIndex): boolean {
  if (!left || !Array.isArray(left.sessionIds) || !Array.isArray(left.workspaces)) return false;
  const workspaces = right.workspaces ?? [];
  const cleanup = Array.isArray(left.cleanupSessionIds) ? left.cleanupSessionIds : [];
  const nextCleanup = right.cleanupSessionIds ?? [];
  return left.activeSessionId === right.activeSessionId && left.sessionIds.length === right.sessionIds.length
    && left.sessionIds.every((id, index) => id === right.sessionIds[index])
    && left.workspaces.length === workspaces.length
    && left.workspaces.every((path, index) => path === workspaces[index])
    && cleanup.length === nextCleanup.length
    && cleanup.every((id, index) => id === nextCleanup[index]);
}

interface ChatStream {
  index: ChatIndex | null;
  history?: { messages: ChatMessage[]; json: string };
}

function serializeSession(session: ChatSession, stream: ChatStream | null): string {
  const tail = session.messages.at(-1);
  if (!stream || session.messages.length < 2 || !tail?.isStreaming) return JSON.stringify(session);
  const { messages, ...metadata } = session;

  // Only captured, immutable message snapshots can share a serialized prefix.
  if (!stream.history || stream.history.messages.length !== messages.length - 1
    || !stream.history.messages.every((message, i) => message === messages[i])) {
    const prefix = messages.slice(0, -1);
    stream.history = { messages: prefix, json: JSON.stringify(prefix).slice(1, -1) };
  }
  // Keep messages last, as in captureSession, and replace the closing ]}.
  const head = JSON.stringify({ ...metadata, messages: [] }).slice(0, -2);
  return head + stream.history.json + "," + JSON.stringify(tail) + "]}";
}

async function retireSessionRecords(ids: string[]): Promise<void> {
  for (const staleId of ids) {
    // Git history can still reference tool/image archives from this session.
    // Only history-root GC may remove those; execution checkpoints are transient.
    await clearExecutionSnapshot(staleId);
    await idbStorage.removeItem(`${SESSION_PREFIX}${staleId}`);
    lastWrittenBySessionId.delete(staleId);
  }
}

async function writeSplitState(value: PersistedChatState): Promise<void> {
  const { sessions, workspaces, activeSessionId } = value.state;
  const index: ChatIndex = { activeSessionId, sessionIds: sessions.map(session => session.id), workspaces };
  // Only consecutive snapshots within this stream can share a committed index.
  const stream = activeStream;
  const unchanged = stream && sameIndex(stream.index, index);
  if (stream) stream.index = null;
  const previousIndex = unchanged ? index : parseJson<ChatIndex>(await idbStorage.getItem(INDEX_KEY));

  const { setMany } = idbStorage;
  const batchSize = setMany ? SESSION_BATCH_SIZE : 1;
  const changed = sessions.filter(session => lastWrittenBySessionId.get(session.id)?.value !== session);
  for (let i = 0; i < changed.length; i += batchSize) {
    const batch = changed.slice(i, i + batchSize).map(value => ({ value, serialized: serializeSession(value, stream) }));
    const writes = batch.filter(({ value, serialized }) => lastWrittenBySessionId.get(value.id)?.serialized !== serialized);
    if (writes.length === 1) {
      const { value, serialized } = writes[0];
      await idbStorage.setItem(`${SESSION_PREFIX}${value.id}`, serialized);
    } else if (setMany && writes.length) {
      await setMany(writes.map(({ value, serialized }) => [`${SESSION_PREFIX}${value.id}`, serialized]));
    }
    // Only committed records may be skipped on retry.
    for (const record of batch) lastWrittenBySessionId.set(record.value.id, record);
  }

  if (!unchanged && !sameIndex(previousIndex, index)) {
    const nextIdSet = new Set(index.sessionIds);
    const previousIds = Array.isArray(previousIndex?.sessionIds)
      ? previousIndex.sessionIds.filter(id => typeof id === "string" && id)
      : [];
    const previousCleanup = Array.isArray(previousIndex?.cleanupSessionIds)
      ? previousIndex.cleanupSessionIds.filter(id => typeof id === "string" && id)
      : [];
    const staleIds = [...new Set([
      ...previousCleanup,
      ...previousIds.filter(id => !nextIdSet.has(id)),
    ])].filter(id => !nextIdSet.has(id));
    const committedIndex = staleIds.length ? {
      ...index,
      // Keep retired rows in the durable root until their records are safely
      // removed. If retirement fails, startup can still restore the conversation.
      sessionIds: [...new Set([...index.sessionIds, ...staleIds])],
      cleanupSessionIds: staleIds,
    } : index;
    // Publish the new root before retiring old records. If the index commit
    // fails, the previous sessions remain reachable. Keep a cleanup marker in
    // the new root so interrupted retirement can resume after a restart.
    if (!sameIndex(previousIndex, committedIndex)) {
      await idbStorage.setItem(INDEX_KEY, JSON.stringify(committedIndex));
    }
    if (stream) stream.index = committedIndex;
    if (staleIds.length) {
      await retireSessionRecords(staleIds);
      await idbStorage.setItem(INDEX_KEY, JSON.stringify(index));
    }
  }
  if (stream) stream.index = index;
}

// ---------------------------------------------------------------------------
// Write throttling.
//
// The object adapter coalesces before deep capture/JSON.stringify, so streaming
// snapshots dirty sessions at most once per THROTTLE_MS. Non-streaming writes
// remain immediate. All paths share one chain, including delete and migration.
// ---------------------------------------------------------------------------

const THROTTLE_MS = 500;

let activeStream: ChatStream | null = null;
let pendingValue: PersistedChatState | null = null;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let writeGeneration = 0;
// Serialize writes so overlapping writeSplitState calls never interleave
// their INDEX_KEY read/write and corrupt the session index.
let writeChain: Promise<void> = Promise.resolve();

function enqueueAction(action: () => Promise<void>): Promise<void> {
  writeChain = writeChain
    .catch(() => {})
    .then(action);
  return writeChain;
}
function enqueueWrite(value: PersistedChatState): Promise<void> {
  const generation = writeGeneration;
  return enqueueAction(() => generation === writeGeneration ? writeSplitState(value) : Promise.resolve());
}
function dropPendingWrites(): void {
  if (flushTimer !== null) clearTimeout(flushTimer);
  flushTimer = null;
  pendingValue = null;
  if (activeStream) activeStream = { index: null };
  writeGeneration++;
}

/** Discard the timer/tail and queued snapshots; await any write already started.
 * Call before publishing a replacement. It never cancels a durable removal.
 */
export function cancelPendingChatStorage(): Promise<void> {
  dropPendingWrites();
  return writeChain;
}

let hydration: Promise<void> | undefined;
let finishHydration: () => void;
let hydrationError: unknown;

// An exit or checkpoint flush must wait for the merged startup state to be queued.
export function trackChatHydration() {
  hydration ??= new Promise<void>(resolve => { finishHydration = resolve; });
  return (state: unknown, error?: unknown) => {
    hydrationError = state === undefined ? error || new Error("未能读取本地会话") : undefined;
    hydration = undefined;
    finishHydration();
  };
}

// Zustand only notifies onFinishHydration on success. A retry starts a new read only after failure.
export async function waitForChatHydration(retry?: () => void | Promise<void>): Promise<void> {
  if (retry && !hydration && hydrationError) await retry();
  if (hydration) await hydration;
  if (hydrationError) throw hydrationError;
}

/** Force any pending throttled write to disk immediately. */
export function flushChatStorage(): Promise<void> {
  if (hydration) return hydration.then(flushChatStorage);
  if (hydrationError) return Promise.reject(hydrationError);
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (pendingValue !== null) {
    const value = pendingValue;
    pendingValue = null;
    return enqueueWrite(captureState(value));
  }
  return writeChain;
}

/**
 * Enable/disable write coalescing. Disabling flushes any pending write so the
 * latest state (e.g. the final streamed answer) is guaranteed on disk.
 */
export function setChatPersistThrottling(enabled: boolean): void {
  activeStream = enabled ? { index: null } : null;
  if (!enabled) void flushChatStorage().catch(() => {});
}

async function readSplitState(): Promise<PersistedChatState | null> {
  if (activeStream) activeStream = { index: null };
  const index = parseJson<ChatIndex>(await idbStorage.getItem(INDEX_KEY));
  if (!index) return null;

  const ids = index.sessionIds ?? [];
  if (!Array.isArray(ids) || ids.some(id => typeof id !== "string" || !id)) throw new Error("会话索引格式无效");
  const sessions: ChatSession[] = [];
  // Bound peak memory while sharing a read transaction across multiple sessions.
  const { getMany } = idbStorage;
  for (let start = 0; start < ids.length; start += SESSION_BATCH_SIZE) {
    const batch = ids.slice(start, start + SESSION_BATCH_SIZE);
    const keys = batch.map((id) => `${SESSION_PREFIX}${id}`);
    const records = keys.length > 1 && getMany ? await getMany<string>(keys) : [];
    for (const [i, id] of batch.entries()) {
      // A missing IndexedDB key may still need migration from localStorage.
      const serialized = records[i] ?? await idbStorage.getItem(keys[i]);
      if (!serialized) continue;
      const stored = parseJson<ChatSession>(serialized);
      if (!stored) continue;
      const session = restoreInterruptedSession(stored);
      sessions.push(session);
      // Freshly parsed messages have no reusable snapshots; clone the session once.
      const value = structuredClone(session);
      sessionSnapshots.set(session, { revision: session.updatedAt, value });
      session.messages.forEach((message, i) => messageSnapshots.set(message, value.messages[i]));
      lastWrittenBySessionId.set(id, { value, serialized });
    }
  }

  return {
    state: {
      sessions,
      workspaces: collectWorkspaces(sessions, index.workspaces),
      activeSessionId: resolveActiveSession(sessions, index.activeSessionId),
    },
    version: 3,
  };
}
async function readChatState(): Promise<PersistedChatState | null> {
  const split = await readSplitState();
  if (split) return split;

  const legacy = await idbStorage.getItem(LEGACY_KEY);
  if (legacy) {
    const parsed = parseJson<PersistedChatState>(legacy);
    if (!Array.isArray(parsed?.state?.sessions)) return null;
    const migrated: PersistedChatState = { version: 3, state: {
      sessions: parsed.state.sessions.map(restoreInterruptedSession),
      workspaces: collectWorkspaces(parsed.state.sessions, parsed.state.workspaces),
      activeSessionId: resolveActiveSession(parsed.state.sessions, parsed.state.activeSessionId ?? null),
    } };
    await enqueueWrite(captureState(migrated));
    // Remove legacy only after all sessions and their index are committed.
    await idbStorage.removeItem(LEGACY_KEY);
    return migrated;
  }
  return null;
}
function scheduleState(value: PersistedChatState): Promise<void> {
  // Non-streaming callers need an immutable snapshot before their first await.
  if (!activeStream) return enqueueWrite(captureState(value));
  // Streaming path: keep only the newest value; flush at most every
  // THROTTLE_MS. Capture at flush, not on every token. The latest Zustand
  // wrapper/arrays are immutable; setChatPersistThrottling(false) flushes it.
  pendingValue = value;
  if (flushTimer === null) {
    flushTimer = setTimeout(() => {
      flushTimer = null;
      if (pendingValue !== null) {
        const next = pendingValue;
        pendingValue = null;
        void enqueueWrite(captureState(next)).catch(() => {});
      }
    }, THROTTLE_MS);
  }
  return Promise.resolve();
}
async function removeState(name: string): Promise<void> {
  if (name !== LEGACY_KEY) {
    await idbStorage.removeItem(name);
    return;
  }
  // Drop pending snapshots, then clear on the same chain after in-flight writes.
  dropPendingWrites();
  await enqueueAction(async () => {
    const index = parseJson<ChatIndex>(await idbStorage.getItem(INDEX_KEY));
    const ids = [...new Set([
      ...(Array.isArray(index?.sessionIds) ? index.sessionIds : []),
      ...(Array.isArray(index?.cleanupSessionIds) ? index.cleanupSessionIds : []),
    ].filter(id => typeof id === "string" && id))];
    await retireSessionRecords(ids);
    lastWrittenBySessionId.clear();
    await idbStorage.removeItem(INDEX_KEY);
    await idbStorage.removeItem(LEGACY_KEY);
  });
}

// Keep the string adapter for existing integrations. Zustand uses the object
// adapter below directly, with no createJSONStorage work before throttling.
export const splitChatStorage: StateStorage = {
  getItem: async name => {
    if (name !== LEGACY_KEY) return idbStorage.getItem(name);
    const value = await readChatState();
    return value ? JSON.stringify(value) : null;
  },
  setItem: async (name, value) => {
    if (name !== LEGACY_KEY) return idbStorage.setItem(name, value);
    const parsed = parseJson<PersistedChatState>(value);
    if (!Array.isArray(parsed?.state?.sessions)) throw new Error("会话存储格式无效");
    await scheduleState(parsed);
  },
  removeItem: removeState,
};

export const splitChatJsonStorage: PersistStorage<ChatStorageState, Promise<void>> = {
  getItem: async name => name === LEGACY_KEY ? readChatState() : parseJson<PersistedChatState>(await idbStorage.getItem(name)),
  setItem: (name, value) => {
    const serialized = name === LEGACY_KEY ? null : JSON.stringify(value);
    const pending = serialized === null ? scheduleState(value)
      : Promise.resolve().then(async () => { await idbStorage.setItem(name, serialized); });
    // Zustand actions may ignore this promise. The write chain still rejects
    // when a caller awaits flushChatStorage before a continuation or commit.
    void pending.catch(() => {});
    return pending;
  },
  removeItem: removeState,
};
