import { create } from "zustand";
import { persist } from "zustand/middleware";
import { nanoid } from "nanoid";
import type { AgentTrace, ChatMessage, ChatSession } from "@/types/llm";
import { useSettingsStore } from "@/stores/settings";
import { splitChatJsonStorage, trackChatHydration } from "@/stores/chat-storage";
import { peekDefaultWorkspace } from "@/services/default-workspace";
import { deriveSessionTitle, shouldReplaceSessionTitle } from "@/lib/session-title";

/** Windows spellings can share one native history repository. POSIX paths stay case-sensitive. */
export function workspacePathKey(path: string): string {
  const separator = String.fromCharCode(92);
  const windows = /^[a-z]:/i.test(path) || path.startsWith(separator.repeat(2)) || path.startsWith('//');
  let normalized = windows ? path.split(separator).join('/') : path;
  if (normalized.toLowerCase().startsWith('//?/unc/')) normalized = '//' + normalized.slice(8);
  else if (normalized.startsWith('//?/')) normalized = normalized.slice(4);
  let prefix = '';
  if (windows) {
    if (normalized.startsWith('//')) prefix = '//';
    else if (normalized.length >= 3 && normalized[1] === ':' && normalized[2] === '/') prefix = normalized.slice(0, 3);
  } else if (normalized.startsWith('/')) prefix = '/';
  const parts = normalized.slice(prefix.length).split('/');
  const resolved: string[] = [];
  const minimumParts = windows && prefix === '//' ? 2 : 0;
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..' && prefix) {
      if (resolved.length > minimumParts) resolved.pop();
      continue;
    }
    resolved.push(part);
  }
  normalized = prefix + resolved.join('/');
  while (normalized.length > prefix.length && normalized.endsWith('/')) normalized = normalized.slice(0, -1);
  return windows ? normalized.toLowerCase() : normalized || '/';
}

const deletingWorkspaceKeys = new Set<string>();

export function claimWorkspaceDeletion(path: string): (() => void) | null {
  if (!path.trim()) return null;
  const key = workspacePathKey(path);
  if (!key || deletingWorkspaceKeys.has(key)) return null;
  deletingWorkspaceKeys.add(key);
  return () => { deletingWorkspaceKeys.delete(key); };
}

export function isWorkspaceDeletionInProgress(path: string): boolean {
  return deletingWorkspaceKeys.has(workspacePathKey(path));
}

function assertWorkspaceIsAvailable(path: string): void {
  if (isWorkspaceDeletionInProgress(path)) {
    throw new Error('工作区正在删除，请等待删除完成后再创建任务。');
  }
}

interface ChatState {
  sessions: ChatSession[];
  workspaces: string[];
  activeSessionId: string | null;

  createSession: (title?: string, workspacePath?: string) => string;
  deleteSession: (id: string) => void;
  archiveSession: (id: string) => void;
  unarchiveSession: (id: string) => void;
  replaceSession: (sessionId: string, snapshot: ChatSession) => boolean;
  renameSession: (id: string, title: string) => void;
  registerWorkspace: (path: string) => void;
  removeWorkspace: (path: string, defaultWorkspace: string) => void;
  setWorkspace: (id: string, path: string) => void;
  updateSession: (id: string, patch: Partial<Pick<ChatSession, "permissionMode" | "workflow" | "timeline">>) => void;
  setActiveSession: (id: string) => void;
  clearAll: () => void;

  appendMessage: (sessionId: string, msg: Omit<ChatMessage, "id" | "timestamp"> & { id?: string }) => string;
  updateMessage: (sessionId: string, messageId: string, patch: Partial<ChatMessage>) => void;
  deleteMessage: (sessionId: string, messageId: string) => void;
  /** Attach / overwrite the agent trace stored on a particular message. */
  setAgentTrace: (sessionId: string, messageId: string, trace: AgentTrace) => void;
}

// During startup the in-memory list is incomplete. Writing it would delete unread sessions.
let changedDuringHydration = false;
const chatStorage: typeof splitChatJsonStorage = {
  ...splitChatJsonStorage,
  setItem(name, value) {
    if (useChatStore.persist.hasHydrated()) return splitChatJsonStorage.setItem(name, value);
    changedDuringHydration = true;
    return Promise.resolve();
  },
};

export const useChatStore = create<ChatState>()(
  persist(
    (set) => ({
      sessions: [],
      workspaces: [],
      activeSessionId: null,

      createSession: (title = "新编程任务", workspacePath) => {
        const selectedWorkspace = workspacePath?.trim() ? workspacePath : undefined;
        const effectiveWorkspace = selectedWorkspace ?? peekDefaultWorkspace();
        if (effectiveWorkspace) assertWorkspaceIsAvailable(effectiveWorkspace);
        const id = nanoid();
        const now = Date.now();
        const session: ChatSession = {
          id,
          title,
          ...(selectedWorkspace ? { workspacePath: selectedWorkspace } : {}),
          messages: [],
          permissionMode: useSettingsStore.getState().defaultPermissionMode,
          createdAt: now,
          updatedAt: now,
        };
        set((s) => ({
          sessions: [
            session,
            ...s.sessions,
          ],
          workspaces: selectedWorkspace && !s.workspaces.includes(selectedWorkspace)
            ? [...s.workspaces, selectedWorkspace] : s.workspaces,
          activeSessionId: id,
        }));
        return id;
      },

      deleteSession: (id) =>
        set((s) => {
          const sessions = s.sessions.filter((x) => x.id !== id);
          const activeSessionId =
            s.activeSessionId === id ? sessions.find((x) => x.archivedAt === undefined)?.id ?? null : s.activeSessionId;
          return { sessions, activeSessionId };
        }),

      archiveSession: (id) => set((s) => {
        const target = s.sessions.find((session) => session.id === id);
        if (!target || target.archivedAt !== undefined) return s;
        if (target.messages.some((message) => message.isStreaming || message.activeToolCallId
          || message.agentTrace?.subagents?.some((agent) => agent.status === 'running'))) {
          throw new Error("会话正在执行任务，请等待完成或停止后再归档。");
        }
        const archivedAt = Date.now();
        const sessions = s.sessions.map((session) => session.id === id
          ? { ...session, archivedAt, updatedAt: Math.max(archivedAt, session.updatedAt + 1) } : session);
        return { sessions, activeSessionId: s.activeSessionId === id
          ? sessions.find((session) => session.archivedAt === undefined)?.id ?? null : s.activeSessionId };
      }),

      unarchiveSession: (id) => set((s) => {
        const target = s.sessions.find((session) => session.id === id);
        if (!target || target.archivedAt === undefined) return s;
        return { sessions: s.sessions.map((session) => session.id === id
          ? { ...session, archivedAt: undefined, updatedAt: Math.max(Date.now(), session.updatedAt + 1) } : session) };
      }),

      replaceSession: (sessionId, snapshot) => {
        if (snapshot.id !== sessionId) throw new Error("回退快照与当前会话不一致");
        let replaced = false;
        set(state => ({ sessions: state.sessions.map(current => {
          if (current.id !== sessionId) return current;
          replaced = true;
          return { ...structuredClone(snapshot), id: current.id, createdAt: current.createdAt,
            permissionMode: current.permissionMode, archivedAt: current.archivedAt,
            updatedAt: Math.max(Date.now(), current.updatedAt + 1) };
        }) }));
        return replaced;
      },

      renameSession: (id, title) =>
        set((s) => ({
          sessions: s.sessions.map((x) =>
            x.id === id ? { ...x, title, updatedAt: Date.now() } : x,
          ),
        })),

      setActiveSession: (id) => set((s) => s.sessions.some((session) => session.id === id && session.archivedAt === undefined)
        ? { activeSessionId: id } : s),
      registerWorkspace: (path) => {
        if (!path.trim()) return;
        assertWorkspaceIsAvailable(path);
        set((s) => s.workspaces.includes(path) ? s : { workspaces: [...s.workspaces, path] });
      },
      removeWorkspace: (path, defaultWorkspace) => set((s) => {
        const key = workspacePathKey(path);
        const sessions = s.sessions.filter(session => workspacePathKey(session.workspacePath ?? defaultWorkspace) !== key);
        return { sessions, workspaces: s.workspaces.filter(workspace => workspacePathKey(workspace) !== key),
          activeSessionId: s.activeSessionId === null || sessions.some(session => session.id === s.activeSessionId)
            ? s.activeSessionId : sessions.find(session => session.archivedAt === undefined)?.id ?? null };
      }),
      setWorkspace: (id, path) => {
        if (path.trim()) assertWorkspaceIsAvailable(path);
        set(s => ({
          sessions: s.sessions.map(session => session.id === id
            ? { ...session, workspacePath: path, updatedAt: Date.now() } : session),
          workspaces: path.trim() && !s.workspaces.includes(path) ? [...s.workspaces, path] : s.workspaces,
        }));
      },

      updateSession: (id, patch) => set(state => ({ sessions: state.sessions.map(session => session.id === id
        ? { ...session, ...patch, updatedAt: Date.now() } : session) })),

      clearAll: () => set({ sessions: [], activeSessionId: null }),

      appendMessage: (sessionId, msg) => {
        const id = msg.id ?? nanoid();
        const fullMsg: ChatMessage = {
          ...msg,
          id,
          timestamp: Date.now(),
        };
        set((s) => ({
          sessions: s.sessions.map((sess) =>
            sess.id === sessionId
              ? {
                  ...sess,
                  messages: [...sess.messages, fullMsg],
                  updatedAt: Date.now(),
                  title:
                    sess.messages.length === 0 &&
                    msg.role === "user" &&
                    shouldReplaceSessionTitle(sess.title)
                      ? deriveSessionTitle(msg.content, sess.title)
                      : sess.title,
                }
              : sess,
          ),
        }));
        return id;
      },

      updateMessage: (sessionId, messageId, patch) =>
        set((s) => ({
          sessions: s.sessions.map((sess) =>
            sess.id === sessionId
              ? {
                  ...sess,
                  messages: sess.messages.map((m) =>
                    m.id === messageId ? { ...m, ...patch } : m,
                  ),
                  updatedAt: Date.now(),
                }
              : sess,
          ),
        })),

      deleteMessage: (sessionId, messageId) =>
        set((s) => ({
          sessions: s.sessions.map((sess) =>
            sess.id === sessionId
              ? { ...sess, messages: sess.messages.filter((m) => m.id !== messageId) }
              : sess,
          ),
        })),

      setAgentTrace: (sessionId, messageId, trace) =>
        set((s) => ({
          sessions: s.sessions.map((sess) =>
            sess.id === sessionId
              ? {
                  ...sess,
                  messages: sess.messages.map((m) =>
                    m.id === messageId ? { ...m, agentTrace: trace } : m,
                  ),
                  updatedAt: Date.now(),
                }
              : sess,
          ),
        })),
    }),
    {
      name: "eaicoding-chat",
      version: 3,
      storage: chatStorage,
      onRehydrateStorage: (_state: ChatState) => trackChatHydration(),
      merge: (persisted, current) => {
        const saved = persisted as Partial<ChatState> | undefined;
        if (!changedDuringHydration || !saved?.sessions) return { ...current, ...saved };
        const ids = new Set(current.sessions.map(session => session.id));
        return { ...current,
          sessions: [...current.sessions, ...saved.sessions.filter(session => !ids.has(session.id))],
          workspaces: [...new Set([...current.workspaces, ...(saved.workspaces ?? [])])],
          activeSessionId: current.activeSessionId ?? saved.activeSessionId ?? null,
        };
      },
      partialize: (s) => ({
        sessions: s.sessions,
        workspaces: s.workspaces,
        activeSessionId: s.activeSessionId,
      }),
    },
  ),
);

useChatStore.persist.onFinishHydration(() => {
  if (!changedDuringHydration) return;
  changedDuringHydration = false;
  useChatStore.setState({});
});

export function useActiveSession(): ChatSession | null {
  return useChatStore((s) => {
    if (!s.activeSessionId) return null;
    return s.sessions.find((x) => x.id === s.activeSessionId && x.archivedAt === undefined) ?? null;
  });
}
