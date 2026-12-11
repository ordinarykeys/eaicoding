import { create } from "zustand";
import { persist } from "zustand/middleware";
import { nanoid } from "nanoid";
import type { AgentTrace, ChatMessage, ChatSession } from "@/types/llm";
import { useSettingsStore } from "@/stores/settings";
import { splitChatJsonStorage } from "@/stores/chat-storage";
import { deriveSessionTitle, shouldReplaceSessionTitle } from "@/lib/session-title";

interface ChatState {
  sessions: ChatSession[];
  workspaces: string[];
  activeSessionId: string | null;

  createSession: (title?: string) => string;
  deleteSession: (id: string) => void;
  archiveSession: (id: string) => void;
  unarchiveSession: (id: string) => void;
  replaceSession: (sessionId: string, snapshot: ChatSession) => boolean;
  renameSession: (id: string, title: string) => void;
  registerWorkspace: (path: string) => void;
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

export const useChatStore = create<ChatState>()(
  persist(
    (set) => ({
      sessions: [],
      workspaces: [],
      activeSessionId: null,

      createSession: (title = "新编程任务") => {
        const id = nanoid();
        const now = Date.now();
        const session: ChatSession = {
          id,
          title,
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
        set((s) => s.workspaces.includes(path) ? s : { workspaces: [...s.workspaces, path] });
      },
      setWorkspace: (id, path) => set(s => ({
        sessions: s.sessions.map(session => session.id === id
          ? { ...session, workspacePath: path, updatedAt: Date.now() } : session),
        workspaces: path.trim() && !s.workspaces.includes(path) ? [...s.workspaces, path] : s.workspaces,
      })),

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
      storage: splitChatJsonStorage,
      partialize: (s) => ({
        sessions: s.sessions,
        workspaces: s.workspaces,
        activeSessionId: s.activeSessionId,
      }),
    },
  ),
);

export function useActiveSession(): ChatSession | null {
  return useChatStore((s) => {
    if (!s.activeSessionId) return null;
    return s.sessions.find((x) => x.id === s.activeSessionId && x.archivedAt === undefined) ?? null;
  });
}
