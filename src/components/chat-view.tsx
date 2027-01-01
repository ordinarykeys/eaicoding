import { useDeepSeekAccount } from "@/stores/deepseek-account";
import { useChatScroll } from "@/hooks/use-chat-scroll";
import { QueueDock, type QueuedMessage } from "@/components/queue-dock";
import { ChatComposer } from "@/components/chat-composer";
import { ImageAttachments } from "@/components/image-attachments";
import { importImageFile, importImagePath, isImagePath, validateImageBatch, pinImageAttachments, notifyImageAttachmentRootsChanged, type ImageAttachmentPin } from "@/services/image-attachments";
import { startSessionCacheMaintenance } from '@/services/session-maintenance';
import { assertModelImageInput } from "@/services/llm/image-content";
import { TrajectoryView } from "@/components/trajectory-view";
import { TurnReview } from "@/components/turn-review";
import { turnChanges } from "@/lib/turn-changes";
import { ProjectDelivery } from "@/components/project-delivery";
import "@/styles/code-work.css";
import "@/styles/mcp-apps.css";
import { WorkspacePane, type WorkspaceTab } from "@/components/workspace-pane";
import { ConversationMenu } from "@/components/conversation-menu";
import { copyText } from "@/lib/clipboard";
import { invoke } from "@tauri-apps/api/core";
import {
  Fragment,
  lazy,
  memo,
  Suspense,
  useRef,
  useEffect,
  useLayoutEffect,
  useState,
  useCallback,
  useMemo,
  useContext,
} from "react";
import {
  CircleNotch,
  ArrowCounterClockwise,
  FileText,
  ListChecks,
  MagnifyingGlass,
  PencilSimple,
  TerminalWindow,
  Layout,
  CaretDown,
  CaretRight,
  Check,
  Code,
  CopySimple,
  DownloadSimple,
  File,
  FolderOpen,
  GearSix,
  SidebarSimple,
  X,
} from "@phosphor-icons/react";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { MarkdownView } from "@/components/markdown-view";
import { CodeBlock } from "@/components/code-block";
import { DshAssistantFlow } from "@/components/conversation/dsh-assistant-flow";
import { DocumentPreview } from "@/components/document-preview";
import { DocumentPreviewContext, documentLanguage, fileName, isTextPath, type PreviewDocument } from "@/components/document-preview-context";
import { isWorkspaceDeletionInProgress, useChatStore, useActiveSession } from "@/stores/chat";
import { getDefaultWorkspace } from "@/services/default-workspace";
import { flushChatStorage, setChatPersistThrottling, waitForChatHydration } from "@/stores/chat-storage";
import { useSettingsStore } from "@/stores/settings";
import type { AgentRunHandle } from "@/services/agent/runner";
import { createSubagentRecoveryPrompt } from '@/services/agent/subagents';
import { WorkflowDialogs, WorkflowStatus } from "@/components/workflow";
import { ModelConnectionStatus } from "@/components/model-connection-status";
import { ToolApprovalDialog } from "@/components/tool-approval";
import { SessionRollbackDialog } from '@/components/session-rollback-dialog';
import { acknowledgeHistoryRestore, captureSessionCheckpoint, hasInterruptedHistory, loadPendingHistoryRestores, restoreSessionHistory, sealSessionHistory, serializeHistory, settledHistorySession, type HistoryContext } from '@/services/session-history';
import { claimSessionActivity, isSessionBusy } from "@/services/agent/session-activity";
import { finishGoalRun, getSessionWorkflow, getGoalActivation, isPlanMode, isGoalRoundClaimCurrent, stopGoalContinuation, resumeGoal, createGoal, enterPlanMode } from "@/services/workflow/session";
import type { GoalRef, GoalRoundClaim } from "@/services/workflow/types";
import { useGoalContinuation, notifyGoalContinuation } from "@/hooks/use-goal-continuation";
import { recordTimelineActivity } from "@/services/timeline/reports";
import { mountTimelineReports } from "@/services/timeline-host";
import "@/styles/session-workflow-host.css";
import { clearExecutionSnapshot, readExecutionSnapshot, type ExecutionSnapshot } from '@/services/agent/execution-store';
import { DesktopPet, emitPet } from "@/components/desktop-pet";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { openPath, revealItemInDir } from "@tauri-apps/plugin-opener";
import { copyFile } from "@tauri-apps/plugin-fs";
import { useTranslation } from "react-i18next";
import { deriveSessionTitle, getSessionDisplayTitle } from "@/lib/session-title";
import { useVirtualWindow } from "@/hooks/use-virtual-window";
import type {
  AgentTrace,
  AgentApprovalRequest,
  AgentApprovalDecision,
  AgentUserChoiceRequest,
  ChatMessage,
  ChatSession,
  ChatImage,
  LLMConfig,
  ToolCall,
  ToolResult,
  SubagentSnapshot,
} from "@/types/llm";
import { toast } from "sonner";
import { cn } from "@/lib/utils";

const McpAppViewer = lazy(() => import("@/components/mcp-app-viewer").then(m => ({ default: m.McpAppViewer })));
const TimelineProgress = lazy(() => import("@/components/timeline").then(m => ({ default: m.TimelineProgress })));
const TimelinePanel = lazy(() => import("@/components/timeline").then(m => ({ default: m.TimelinePanel })));

// ---------------------------------------------------------------------------
// Top-level component
// ---------------------------------------------------------------------------

interface ChatViewProps {
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  onOpenSettings: (section: string) => void;
  settingsOpen?: boolean;
}

interface ComposerDraft { text: string; files: string[]; images: ChatImage[]; readOnlyCheck?: boolean }
const EMPTY_DRAFT: ComposerDraft = { text: "", files: [], images: [] };

export function ChatView({ sidebarOpen, onToggleSidebar, onOpenSettings, settingsOpen = false }: ChatViewProps) {
  const { t } = useTranslation();
  const session = useActiveSession();
  // Per-field selectors: subscribing to the whole store would re-render this
  // (very large) component a second time on every streaming token.
  const createSession = useChatStore((s) => s.createSession);
  const appendMessage = useChatStore((s) => s.appendMessage);
  const updateMessage = useChatStore((s) => s.updateMessage);
  const activeSessionId = useChatStore((s) => s.activeSessionId);
  const resolveLLMConfig = useSettingsStore((s) => s.resolveLLMConfig);
  const codeWorkView = useSettingsStore(s => s.codeWorkView);
  const [conversationView, setConversationView] = useState<"chat" | "trajectory">("chat");
  const [reviewMessageId, setReviewMessageId] = useState<string | null>(null);
  const [workflowDialog, setWorkflowDialog] = useState<{ sessionId: string | null; action: "goal" | "plan" | null }>({ sessionId: null, action: null });
  const [timelineOpen, setTimelineOpen] = useState(false);
  const timelineRequested = useRef<string | null>(null);
  const timelineSeen = useRef(new Set<string>());
  const workflowReady = useRef(new Set<string>());
  const compactions = useRef(new Map<string, AbortController>());
  const approvals = useRef(new Map<string, { request: AgentApprovalRequest; resolve: (value: AgentApprovalDecision) => void }>());
  const [, setApprovalRevision] = useState(0);
  const settleApproval = useCallback((sid: string, decision: AgentApprovalDecision) => {
    const pending = approvals.current.get(sid); if (!pending) return;
    approvals.current.delete(sid); pending.resolve(decision); setApprovalRevision(value => value + 1);
  }, []);
  useEffect(() => mountTimelineReports(), []);
  useEffect(() => () => {
    for (const controller of compactions.current.values()) controller.abort();
    for (const item of approvals.current.values()) item.resolve({ verdict: "reject", reason: "会话界面已关闭" });
    approvals.current.clear();
  }, []);
  useEffect(() => {
    setWorkflowDialog(previous => previous.sessionId && previous.sessionId !== activeSessionId ? { ...previous, action: null } : previous);
    setTimelineOpen(!!activeSessionId && timelineRequested.current === activeSessionId);
    timelineRequested.current = null;
  }, [activeSessionId]);
  useEffect(() => {
    if (!activeSessionId || !session?.timeline?.view.trees.length || timelineSeen.current.has(activeSessionId)) return;
    timelineSeen.current.add(activeSessionId);
    if (window.innerWidth > 768) { setPreviewVisible(false); setTimelineOpen(true); }
  }, [activeSessionId, session?.timeline?.view.trees.length]);

  // A run and its inbox belong to one conversation, including while hidden.
  const runs = useRef(new Map<string, {
    status: string | null;
    handle: AgentRunHandle | null;
    accountRequest: boolean;
    config: LLMConfig | null;
    cancelled: boolean;
    settling: boolean;
    admitted: boolean;
    admission?: Promise<void>;
    timelineControlId?: string;
    timelineGoal?: GoalRef | null;
    cancelFrame?: () => void;
  }>());
  const [runRevision, setRunRevision] = useState(0);
  const mountedRef = useRef(false);
  const notifyRuns = useCallback(() => { if (mountedRef.current) setRunRevision(value => value + 1); }, []);
  const blockedQueues = useRef(new Set<string>());
  const [pendingMessages, publishPendingMessages] = useState<QueuedMessage[]>([]);
  const pendingMessagesRef = useRef<QueuedMessage[]>([]);
  const setPendingMessages = useCallback((change: QueuedMessage[] | ((items: QueuedMessage[]) => QueuedMessage[])) => {
    notifyImageAttachmentRootsChanged();
    const next = typeof change === 'function' ? change(pendingMessagesRef.current) : change;
    pendingMessagesRef.current = next; publishPendingMessages(next);
  }, []);
  const [rollbackTarget, setRollbackTarget] = useState<{ sessionId: string; message: ChatMessage } | null>(null);
  const [rollbackBusy, setRollbackBusy] = useState(false);
  const [rollbackError, setRollbackError] = useState('');
  const rollbackLock = useRef(false);
  const historyReady = useRef(false);
  const [historyRecoveryError, setHistoryRecoveryError] = useState('');
  const [historyRecoveryAttempt, setHistoryRecoveryAttempt] = useState(0);
  const [historyRetrying, setHistoryRetrying] = useState(false);
  const [historyRecovered, setHistoryRecovered] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, ComposerDraft>>({});
  const draftsRef = useRef(drafts);
  const updateDrafts = useCallback((change: (previous: Record<string, ComposerDraft>) => Record<string, ComposerDraft>) => {
    const next = change(draftsRef.current);
    notifyImageAttachmentRootsChanged();
    draftsRef.current = next;
    setDrafts(next);
  }, []);
  const imageImports = useRef(new Set<string>());
  const imagePins = useRef(new Set<ImageAttachmentPin>());
  useEffect(() => {
    let stopped = false; historyReady.current = false; setHistoryRecovered(false);
    const recover = async () => {
      try {
        await waitForChatHydration(historyRecoveryAttempt ? useChatStore.persist.rehydrate : undefined);
        if (stopped) return;
        await serializeHistory(async () => {
          const pending = await loadPendingHistoryRestores();
          if (stopped) return;
          for (const receipt of pending) {
            // Replacing the session enqueues a fresh write even if the last flush failed.
            const restored = settledHistorySession(receipt.session);
            if (!useChatStore.getState().replaceSession(receipt.sessionId, restored)) useChatStore.setState(state => ({ sessions: [{ ...restored, permissionMode: 'read-only' }, ...state.sessions], activeSessionId: state.activeSessionId ?? restored.id }));
            stopGoalContinuation(receipt.sessionId);
            await clearExecutionSnapshot(receipt.sessionId);
            await flushChatStorage();
            await acknowledgeHistoryRestore({ workspaceRoot: receipt.workspaceRoot, sessionId: receipt.sessionId, checkpointId: receipt.checkpointId });
            updateDrafts(items => ({ ...items, [receipt.sessionId]: receipt.session.historyDraft ?? EMPTY_DRAFT }));
          }
        });
        if (!stopped) { historyReady.current = true; setHistoryRecovered(true); setHistoryRecoveryError(''); }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        if (!stopped) setHistoryRecoveryError(useChatStore.persist.hasHydrated() ? reason : `会话读取失败：${reason}`);
      } finally {
        if (!stopped) setHistoryRetrying(false);
      }
    };
    void recover();
    return () => { stopped = true; historyReady.current = false; };
  }, [historyRecoveryAttempt, updateDrafts]);
  useEffect(() => startSessionCacheMaintenance(() => ({
    draftImages: Object.values(draftsRef.current).flatMap(draft => draft.images),
    queuedImages: pendingMessagesRef.current.flatMap(item => item.images ?? []),
    busy: !historyReady.current || rollbackLock.current || runs.current.size > 0 || compactions.current.size > 0 || imageImports.current.size > 0,
  })), []);
  useEffect(() => () => { for (const pin of imagePins.current) pin.release(); imagePins.current.clear(); }, []);
  const [, setImageImportRevision] = useState(0);
  const draftKey = activeSessionId ?? "";
  const input = drafts[draftKey]?.text ?? "";
  const attachedFiles = drafts[draftKey]?.files ?? [];
  const attachedImages = drafts[draftKey]?.images ?? [];
  const importingImages = imageImports.current.has(draftKey);
  const setInput = useCallback((text: string) => updateDrafts(previous => ({ ...previous,
    [draftKey]: { ...(previous[draftKey] ?? EMPTY_DRAFT), text, readOnlyCheck: !!text && previous[draftKey]?.readOnlyCheck },
  })), [draftKey, updateDrafts]);
  const setAttachedFiles = useCallback((value: string[] | ((files: string[]) => string[])) => updateDrafts(previous => ({ ...previous,
    [draftKey]: { ...(previous[draftKey] ?? EMPTY_DRAFT), files: typeof value === "function" ? value(previous[draftKey]?.files ?? []) : value },
  })), [draftKey, updateDrafts]);
  const removeImage = useCallback((id: string) => updateDrafts(previous => ({ ...previous,
    [draftKey]: { ...(previous[draftKey] ?? EMPTY_DRAFT), images: (previous[draftKey]?.images ?? []).filter(image => image.id !== id) },
  })), [draftKey, updateDrafts]);
  const currentRun = activeSessionId ? runs.current.get(activeSessionId) : undefined;
  const isStreaming = Boolean(currentRun);
  const compacting = !!activeSessionId && compactions.current.has(activeSessionId);
  const statusLine = currentRun?.status;
  const [selectedPreviewId, setSelectedPreviewId] = useState<string | null>(null);
  const [previewVisible, setPreviewVisible] = useState(false);
  const [workspaceTab, setWorkspaceTab] = useState<WorkspaceTab>("start");
  const [workspaceFocused, setWorkspaceFocused] = useState(false);
  const [defaultWorkspace, setDefaultWorkspace] = useState("");
  const workspace = session?.workspacePath ?? defaultWorkspace;
  const [openedDocuments, setOpenedDocuments] = useState<PreviewDocument[]>([]);
  const [previewWidth, setPreviewWidth] = useState(520);
  const { rootRef: scrollRootRef, contentRef: scrollContentRef, showLatest, toLatest } = useChatScroll(activeSessionId, session?.messages);
  const accountSignedIn = useDeepSeekAccount(s => s.view.signedIn);

  useEffect(() => {
    if (accountSignedIn) return;
    for (const run of runs.current.values()) {
      if (run.accountRequest) { run.cancelled = true; run.handle?.abort(); }
    }
  }, [accountSignedIn]);
  const sessionTitle = session ? getSessionDisplayTitle(session) : "EAiCoding";
  const visibleMessages = useMemo(
    () => session?.messages.filter(message => message.role === "assistant" || message.role === "user" && message.contextOrigin !== "runtime") ?? [],
    [session?.messages],
  );
  const [historyWindow, setHistoryWindow] = useState({ sessionId: activeSessionId, count: 140 });
  useLayoutEffect(() => {
    setHistoryWindow(previous => previous.sessionId === activeSessionId ? previous : { sessionId: activeSessionId, count: 140 });
  }, [activeSessionId]);
  const historyCount = historyWindow.sessionId === activeSessionId ? historyWindow.count : 140;
  const virtualMessages = useVirtualWindow(visibleMessages, historyCount);
  const turnCheckpoints = useMemo(() => {
    const checkpoints = new Map<string, ChatMessage>();
    session?.messages.forEach((message, index, messages) => {
      const previous = messages[index - 1];
      if (message.role === "assistant" && previous?.role === "user" && previous.historyCheckpointId && previous.contextOrigin !== "runtime") {
        checkpoints.set(message.id, previous);
      }
    });
    return checkpoints;
  }, [session?.messages]);
  const historyAnchor = useRef<{ sessionId: string; top: number; height: number } | null>(null);
  const loadEarlierMessages = () => {
    const viewport = scrollRootRef.current?.querySelector<HTMLElement>('[data-radix-scroll-area-viewport]');
    if (!viewport || !activeSessionId) return;
    historyAnchor.current = { sessionId: activeSessionId, top: viewport.scrollTop, height: viewport.scrollHeight };
    setHistoryWindow({ sessionId: activeSessionId, count: Math.min(visibleMessages.length, historyCount + 140) });
  };
  useLayoutEffect(() => {
    const anchor = historyAnchor.current;
    historyAnchor.current = null;
    if (!anchor || anchor.sessionId !== activeSessionId) return;
    const viewport = scrollRootRef.current?.querySelector<HTMLElement>('[data-radix-scroll-area-viewport]');
    if (viewport) viewport.scrollTop = anchor.top + viewport.scrollHeight - anchor.height;
  }, [activeSessionId, historyCount]);
  const lastAssistantMessageIndex = useMemo(() => {
    for (let index = visibleMessages.length - 1; index >= 0; index -= 1) {
      if (visibleMessages[index].role === "assistant") return index;
    }
    return -1;
  }, [visibleMessages]);
  const availableDocuments = useMemo(() => {
    const files = new Map<string, PreviewDocument>();
    for (const message of session?.messages ?? []) {
      for (const item of extractEplPreviewItems(message.agentTrace ?? null)) files.set(item.id, item);
    }
    return files;
  }, [session?.messages]);
  const latestTrace = useMemo(() => [...(session?.messages ?? [])].reverse().find(message => message.role === "assistant")?.agentTrace, [session?.messages]);
  const latestChangedFiles = useMemo(() => turnChanges(latestTrace), [latestTrace]);
  const reviewTrace = session?.messages.find(message => message.id === reviewMessageId)?.agentTrace ?? latestTrace;
  const changedFiles = useMemo(() => turnChanges(reviewTrace), [reviewTrace]);
  useEffect(() => { if (!codeWorkView) { setConversationView("chat"); if (workspaceTab === "review") setWorkspaceTab("start"); } }, [codeWorkView, workspaceTab]);
  const previewItems = useMemo(() => openedDocuments.map(item => availableDocuments.get(item.id) ?? item), [openedDocuments, availableDocuments]);
  const openPreview = useCallback((document: PreviewDocument) => {
    setOpenedDocuments(previous => previous.some(item => item.id === document.id)
      ? previous.map(item => item.id === document.id ? document : item) : [...previous, document]);
    setSelectedPreviewId(document.id);
    setPreviewVisible(true);
    setWorkspaceTab("code");
  }, []);
  const closePreviewTab = (id: string) => {
    const remaining = previewItems.filter(item => item.id !== id);
    setOpenedDocuments(remaining);
    if (selectedPreviewId === id) setSelectedPreviewId(remaining.at(-1)?.id ?? null);
    if (!remaining.length) setWorkspaceTab("start");
  };
  const activePreview = useMemo(() => {
    if (previewItems.length === 0) return null;
    return (
      previewItems.find((item) => item.id === selectedPreviewId) ??
      previewItems[0]
    );
  }, [previewItems, selectedPreviewId]);

  useEffect(() => {
    mountedRef.current = true;
    const unsubscribe = useChatStore.subscribe((state, previous) => {
      if (state.sessions === previous.sessions) return;
      const ids = new Set(state.sessions.map(item => item.id));
      const available = new Set(state.sessions.filter(item => item.archivedAt === undefined).map(item => item.id));
      for (const [sid, run] of runs.current) {
        if (available.has(sid)) continue;
        run.cancelled = true; run.cancelFrame?.(); run.handle?.abort();
        runs.current.delete(sid);
        blockedQueues.current.delete(sid);
      }
      if (previous.sessions.some(item => item.archivedAt === undefined && !available.has(item.id))) {
        setPendingMessages(items => items.filter(item => ids.has(item.sessionId)).map(item =>
          !available.has(item.sessionId) && item.workflowWake ? { ...item, workflowWake: false } : item));
        for (const item of previous.sessions) {
          if (available.has(item.id)) continue;
          if (ids.has(item.id)) { stopGoalContinuation(item.id); blockedQueues.current.add(item.id); }
          else blockedQueues.current.delete(item.id);
          workflowReady.current.delete(item.id);
        }
        notifyRuns();
      }
      if (state.sessions.length < previous.sessions.length) {
        setPendingMessages(items => items.filter(item => ids.has(item.sessionId)));
        updateDrafts(items => Object.fromEntries(Object.entries(items).filter(([id]) => !id || ids.has(id))));
        notifyRuns();
      }
    });
    return () => {
      mountedRef.current = false;
      unsubscribe();
      for (const run of runs.current.values()) {
        run.cancelled = true; run.cancelFrame?.(); run.handle?.abort();
      }
      runs.current.clear();
      setChatPersistThrottling(false);
    };
  }, [notifyRuns, updateDrafts]);

  useEffect(() => {
    setOpenedDocuments([]); setSelectedPreviewId(null); setWorkspaceTab("start"); setWorkspaceFocused(false); setPreviewVisible(false);
    setConversationView("chat"); setReviewMessageId(null);
    if (!rollbackLock.current) { setRollbackTarget(null); setRollbackError(''); }
  }, [activeSessionId]);

  useEffect(() => { void getDefaultWorkspace().then(setDefaultWorkspace).catch(error => toast.error(`读取默认工作区失败：${String(error)}`)); }, []);
  const chooseWorkspace = async () => {
    if (rollbackLock.current) return;
    if (useChatStore.getState().activeSessionId && runs.current.has(useChatStore.getState().activeSessionId!)) return;
    try {
      const selected = await openDialog({ directory: true, multiple: false, title: "选择会话工作区", ...(workspace ? { defaultPath: workspace } : {}) });
      if (typeof selected !== "string") return;
      const store = useChatStore.getState();
      const current = store.sessions.find(item => item.id === store.activeSessionId);
      const oldRoot = current?.workspacePath ?? defaultWorkspace;
      const normalized = (root: string) => root.replaceAll(String.fromCharCode(92), '/').split('/').filter(Boolean).join('/').toLowerCase();
      const changingHistoryRoot = current?.messages.some(item => item.historyCheckpointId) && normalized(oldRoot) !== normalized(selected);
      if (changingHistoryRoot || !current) store.createSession(undefined, selected);
      else store.setWorkspace(current.id, selected);
      if (changingHistoryRoot) toast.info('已为新工作区创建会话，原会话及回退历史已保留。');
    } catch (error) { toast.error(`选择工作区失败：${String(error)}`); }
  };

  const importDraftImages = useCallback(async (key: string, sources: (File | string)[]) => {
    if (!sources.length) return true;
    if (imageImports.current.has(key)) { toast.info("正在导入图片，请稍候"); return false; }
    if (key && !useChatStore.getState().sessions.some(item => item.id === key)) return false;
    imageImports.current.add(key);
    const pin = pinImageAttachments(); imagePins.current.add(pin);
    setImageImportRevision(value => value + 1);
    try {
      const imported: ChatImage[] = [];
      for (const source of sources) {
        imported.push(await (typeof source === "string" ? importImagePath(source, { pin }) : importImageFile(source, { pin })));
        if (!mountedRef.current || key && !useChatStore.getState().sessions.some(item => item.id === key)) return false;
      }
      if (!mountedRef.current || key && !useChatStore.getState().sessions.some(item => item.id === key)) return false;
      // The key belongs to the draft that started this import, even if hidden now.
      updateDrafts(previous => {
        const draft = previous[key] ?? EMPTY_DRAFT;
        const known = new Set(draft.images.map(image => image.sha256));
        const images = [...draft.images];
        for (const image of imported) { if (!known.has(image.sha256)) { known.add(image.sha256); images.push(image); } }
        validateImageBatch(images);
        return { ...previous, [key]: { ...draft, images } };
      });
      return true;
    } catch (error) {
      if (mountedRef.current) toast.error(`添加图片失败：${error instanceof Error ? error.message : String(error)}`);
      return false;
    } finally {
      imageImports.current.delete(key);
      pin.release(); imagePins.current.delete(pin);
      if (mountedRef.current) setImageImportRevision(value => value + 1);
    }
  }, [updateDrafts]);
  const handleAddImages = useCallback((files: File[]) => { void importDraftImages(draftKey, files); }, [draftKey, importDraftImages]);

  const handleAttachFile = useCallback(async () => {
    const key = draftKey;
    if (imageImports.current.has(key) || key && compactions.current.has(key)) return;
    try {
      const selected = await openDialog({
        multiple: true,
        title: t("chat.attachDialogTitle"),
        filters: [
          { name: t("chat.attachEFileFilter"), extensions: ["e", "ec", "epl"] },
          { name: t("chat.attachLibraryFilter"), extensions: ["dll", "lib"] },
          { name: t("chat.attachTextFilter"), extensions: ["txt", "ini", "json"] },
          { name: "图片", extensions: ["png", "jpg", "jpeg", "webp", "gif"] },
        ],
      });
      if (!selected) { toast.info(t("chat.attachCancelled")); return; }
      const paths = (Array.isArray(selected) ? selected : [selected]).filter(Boolean);
      if (!paths.length) { toast.info(t("chat.attachCancelled")); return; }
      if (!mountedRef.current || key && !useChatStore.getState().sessions.some(item => item.id === key)) return;
      const ordinaryFiles = paths.filter(path => !isImagePath(path));
      if (ordinaryFiles.length) updateDrafts(previous => {
        const draft = previous[key] ?? EMPTY_DRAFT;
        return { ...previous, [key]: { ...draft, files: [...new Set([...draft.files, ...ordinaryFiles])] } };
      });
      if (!await importDraftImages(key, paths.filter(isImagePath))) return;
      toast.success(t("chat.attachSuccess", { count: paths.length }));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      toast.error(t("chat.attachFailed", { message }));
    }
  }, [draftKey, t, updateDrafts, importDraftImages]);

  // ------------------------------------------------------------------------
  // Send / agent loop
  // ------------------------------------------------------------------------

  const runAgentMessage = useCallback(async (options: {
    text: string;
    files?: string[];
    images?: ChatImage[];
    sessionId?: string;
    resumeSnapshot?: ExecutionSnapshot;
    source?: "human" | "goal" | "runtime";
    readOnlyCheck?: boolean;
    goalRound?: GoalRoundClaim;
    timelineControlId?: string;
    timelineGoal?: GoalRef | null;
    onAccepted?: () => void;
    onSuperseded?: () => void;
    beforeSession?: ChatSession;
  }) => {
    const text = options.text.trim();
    const files = options.files ?? [];
    const images = options.images ?? [];
    if (!historyReady.current || rollbackLock.current || !text && files.length === 0 && images.length === 0) return;
    const store = useChatStore.getState();
    const sid = options.sessionId ?? store.activeSessionId ?? store.createSession(deriveSessionTitle(text));
    if (runs.current.has(sid) || compactions.current.has(sid) || !useChatStore.getState().sessions.some(item => item.id === sid && item.archivedAt === undefined)) return;
    if (options.goalRound && !isGoalRoundClaimCurrent(sid, options.goalRound)) return;
    const releaseActivity = claimSessionActivity(sid, "run");
    if (!releaseActivity) return;
    let finalOutcome: AgentTrace["outcome"] = "error";
    let superseded = false;
    const timelineToolBase = useChatStore.getState().sessions.find(item => item.id === sid)?.timeline?.toolCount ?? 0;
    // Lock before awaiting configuration: only this conversation becomes busy.
    const run = { status: options.readOnlyCheck ? "只读检查工程 · 正在思考" : "正在思考" as string | null, handle: null as AgentRunHandle | null,
      accountRequest: false, config: null as LLMConfig | null, cancelled: false, settling: false, admitted: false,
      admission: undefined as Promise<void> | undefined, timelineControlId: options.timelineControlId, timelineGoal: options.timelineGoal, cancelFrame: () => {} };
    runs.current.set(sid, run);
    workflowReady.current.delete(sid);
    blockedQueues.current.add(sid);
    notifyRuns();
    let assistantMsgId: string | undefined;
    let acceptingTokens = true;
    let streamBuffer = "";
    let reasoningBuffer = "";
    let tokenFrame: number | null = null;
    const visible = () => mountedRef.current && useChatStore.getState().activeSessionId === sid;
    const cancelTokenFrame = () => {
      if (tokenFrame !== null) { cancelAnimationFrame(tokenFrame); tokenFrame = null; }
    };
    run.cancelFrame = cancelTokenFrame;
    const publishTokens = () => {
      if (tokenFrame !== null) return;
      tokenFrame = requestAnimationFrame(() => {
        tokenFrame = null;
        if (!acceptingTokens || run.cancelled || !mountedRef.current || !assistantMsgId) return;
        updateMessage(sid, assistantMsgId, { content: streamBuffer, reasoningContent: reasoningBuffer, isStreaming: true });
      });
    };
    try {
      let config;
      try { config = await resolveLLMConfig(); }
      catch (error) { throw new Error(`读取模型配置失败：${error instanceof Error ? error.message : String(error)}`); }
      if (!mountedRef.current || run.cancelled || !useChatStore.getState().sessions.some(item => item.id === sid)) return;
      if (!config) { if (visible()) toast.error("请先登录 DeepSeek 或添加模型提供商"); return; }
      run.accountRequest = !config.profileId;
      if (run.accountRequest && !useDeepSeekAccount.getState().view.signedIn) return;
      if (options.goalRound && !isGoalRoundClaimCurrent(sid, options.goalRound)) return;
      validateImageBatch(images);
      assertModelImageInput(config, images);
      run.config = config;
      const [{ startAgentRun }] = await Promise.all([import("@/services/agent/runner"), flushChatStorage()]);
      if (run.cancelled || !mountedRef.current || !useChatStore.getState().sessions.some(item => item.id === sid)) return;
      const userContent = messageWithFiles(text, files);
      const beforeSession = useChatStore.getState().sessions.find(item => item.id === sid)!;
      let runWorkspace = options.resumeSnapshot?.workspaceRoot ?? beforeSession.workspacePath ?? defaultWorkspace;
      if (!runWorkspace) {
        runWorkspace = await getDefaultWorkspace();
        if (mountedRef.current) setDefaultWorkspace(runWorkspace);
        if (run.cancelled || !mountedRef.current || !useChatStore.getState().sessions.some(item => item.id === sid)) return;
      }
      if (isWorkspaceDeletionInProgress(runWorkspace)) throw new Error('工作区正在删除，请等待删除完成后再发送。');
      const messageId = crypto.randomUUID();
      const historyContext = await captureSessionCheckpoint(() => options.beforeSession ?? useChatStore.getState().sessions.find(item => item.id === sid) ?? beforeSession, runWorkspace, messageId, { text, files, images });
      if (run.cancelled || !mountedRef.current || !useChatStore.getState().sessions.some(item => item.id === sid)) return;
      const timeline = useChatStore.getState().sessions.find(item => item.id === sid)?.timeline?.view;
      const control = timeline?.annotations.find(note => note.id === options.timelineControlId);
      const goal = getSessionWorkflow(sid).goal;
      const expectedGoal = run.timelineGoal;
      if (expectedGoal !== undefined && (expectedGoal === null ? goal !== null : goal?.id !== expectedGoal.id || goal.revision !== expectedGoal.revision)) {
        superseded = true;
        options.onSuperseded?.();
        return;
      }
      // A whole-plan Resume is an explicit user action; a discussion or leaf request is not.
      if (expectedGoal && control?.control?.action === 'resume' && control.target.kind === 'tree' && control.target.tree === timeline?.activeTreeId
        && goal && goal.phase !== 'complete' && goal.roundsStarted < goal.maxGoalRounds && getGoalActivation(sid) !== 'armed') resumeGoal(sid, goal);
      const admittedGoal = getSessionWorkflow(sid).goal;
      run.admitted = true;
      options.onAccepted?.();
      if (visible()) { toLatest(); emitPet({ state: "thinking", bubble: "Thinking..." }); }
      setChatPersistThrottling(true);
      appendMessage(sid, { id: messageId, role: "user", contextOrigin: options.source === "goal" || options.source === "runtime" ? "runtime" : "user", content: userContent, images: images.length ? images : undefined, historyCheckpointId: historyContext.checkpointId, historyWorkspaceRoot: runWorkspace, historyBroadChanges: historyContext.broadChanges });
      assistantMsgId = appendMessage(sid, { role: "assistant", content: "", isStreaming: true });
      const sessionSnapshot = useChatStore.getState().sessions.find(item => item.id === sid);
      if (runWorkspace && !sessionSnapshot?.workspacePath) useChatStore.getState().setWorkspace(sid, runWorkspace);
      await flushChatStorage();
      const current = useChatStore.getState().sessions.find(item => item.id === sid);
      const goalChanged = !!current && options.timelineGoal !== undefined && getSessionWorkflow(sid).goal !== admittedGoal;
      if (run.cancelled || !mountedRef.current || !current || goalChanged || options.goalRound && !isGoalRoundClaimCurrent(sid, options.goalRound)) {
        superseded = goalChanged;
        finalOutcome = 'aborted';
        if (current) updateMessage(sid, assistantMsgId, { isStreaming: false, content: goalChanged ? '时间线启动已被较新的目标操作取消。' : '操作已停止。', activeToolCallId: undefined });
        return;
      }
      const history = (sessionSnapshot?.messages ?? []).filter(message => message.id !== assistantMsgId).slice(0, -1);
      recordTimelineActivity(sid, { running: true });
      const handle = startAgentRun({
        config, mode: options.readOnlyCheck ? "read-only" : isPlanMode(getSessionWorkflow(sid)) ? "plan" : "agent", source: options.source ?? "human", goalRound: options.goalRound,
        userInput: userContent, userImages: images, history, sessionId: sid, workspaceRoot: runWorkspace, allowDialog: true, resumeSnapshot: options.resumeSnapshot,
        approveSourceEdits: useSettingsStore.getState().approveSourceEdits, unifiedToolApproval: true,
        onApprovalRequest: (request, signal) => {
          if (run.cancelled || signal?.aborted) return Promise.resolve({ verdict: "reject" as const });
          run.status = "等待工具执行审批"; notifyRuns();
          return new Promise<AgentApprovalDecision>(resolve => {
            const previous = approvals.current.get(sid); previous?.resolve({ verdict: "reject", reason: "审批已被新请求替代" });
            const cancel = () => {
              if (approvals.current.get(sid) === pending) { approvals.current.delete(sid); setApprovalRevision(value => value + 1); }
              pending.resolve({ verdict: 'reject', reason: '所属任务已停止' });
            };
            const pending = { request, resolve: (decision: AgentApprovalDecision) => { signal?.removeEventListener('abort', cancel); resolve(decision); } };
            approvals.current.set(sid, pending); setApprovalRevision(value => value + 1);
            signal?.addEventListener('abort', cancel, { once: true });
            if (signal?.aborted) cancel();
          });
        },
        onStatus: status => {
          if (run.cancelled) return;
          const detail = status.replace(/^第 \d+\/\d+ 步：/, "").replace("模型推理中", "正在思考").replace(/^执行 ([a-z_]+)/, (_match, name: string) => toolLabel(name));
          run.status = options.readOnlyCheck ? `只读检查工程 · ${detail}` : detail;
          notifyRuns();
        },
        onAssistantStart: () => {
          cancelTokenFrame(); streamBuffer = ""; reasoningBuffer = "";
          updateMessage(sid, assistantMsgId!, { content: "", reasoningContent: "", activeToolCallId: undefined });
        },
        onAssistantToken: token => { if (acceptingTokens && !run.cancelled) { streamBuffer += token; publishTokens(); } },
        onReasoningToken: token => { if (acceptingTokens && !run.cancelled) { reasoningBuffer += token; publishTokens(); } },
        onSubagentsChange: runningTrace => {
          if (assistantMsgId) updateMessage(sid, assistantMsgId, { agentTrace: runningTrace });
        },
        onToolProgress: (_step, runningTrace, activeToolCallId) => {
          cancelTokenFrame(); streamBuffer = ""; reasoningBuffer = "";
          updateMessage(sid, assistantMsgId!, { content: "", reasoningContent: "", isStreaming: true, agentTrace: runningTrace, activeToolCallId });
        },
        onStep: (step, runningTrace) => {
          recordTimelineActivity(sid, { running: true, toolCount: timelineToolBase + runningTrace.toolCallCount });
          cancelTokenFrame(); streamBuffer = ""; reasoningBuffer = "";
          updateMessage(sid, assistantMsgId!, { content: renderTraceForBubble(runningTrace, false), reasoningContent: "", isStreaming: true,
            agentTrace: runningTrace, activeToolCallId: undefined });
          if (visible()) {
            if (step.finishReason === "tool_call") emitPet({ state: "building", bubble: "处理中" });
            else if (step.finishReason === "error") emitPet({ state: "error", bubble: "Error" });
          }
        },
      });
      run.handle = handle;
      if (run.cancelled) handle.abort();
      notifyRuns();
      const trace = await handle.promise;
      finalOutcome = trace.outcome;
      if (trace.outcome === "answer" && !run.cancelled) blockedQueues.current.delete(sid);
      acceptingTokens = false; cancelTokenFrame();
      updateMessage(sid, assistantMsgId, {
        content: renderTraceForBubble(trace, true),
        providerMessage: trace.steps.at(-1)?.finishReason === "answer" ? trace.steps.at(-1)?.providerMessage : undefined,
        reasoningContent: trace.steps.at(-1)?.finishReason === "answer" ? trace.steps.at(-1)?.reasoningContent : reasoningBuffer,
        isStreaming: false, agentTrace: trace, activeToolCallId: undefined,
      });
      if (!visible()) return;
      if (trace.outcome === "answer") {
        if (trace.toolCallCount > 0) toast.success("处理完成");
        emitPet({ state: "happy", bubble: trace.toolCallCount > 0 ? "Done" : "Answered" });
      } else if (trace.outcome === "max_steps") {
        toast.warning("本轮已达到执行上限"); emitPet({ state: "notification", bubble: "Max steps" });
      } else if (trace.outcome === "aborted") {
        toast.info("已停止"); emitPet({ state: "idle", bubble: "Stopped" });
      } else if (trace.outcome === "needs_input") {
        toast.info(getSessionWorkflow(sid).plan.phase === "awaiting-approval" ? "计划已提交，等待确认" : "任务等待输入或继续"); emitPet({ state: "notification", bubble: "请确认" });
      } else {
        toast.error("执行失败，请查看回复中的原因"); emitPet({ state: "error", bubble: "Error" });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (assistantMsgId) updateMessage(sid, assistantMsgId, { content: `执行已中断：${message}`, reasoningContent: reasoningBuffer,
        isStreaming: false, activeToolCallId: undefined });
      if (visible()) { toast.error(message); emitPet({ state: "error", bubble: "Interrupted" }); }
    } finally {
      run.settling = true;
      acceptingTokens = false; cancelTokenFrame();
      if (!run.cancelled && (finalOutcome === "answer" || finalOutcome === "needs_input")) workflowReady.current.add(sid);
      else workflowReady.current.delete(sid);
      settleApproval(sid, { verdict: "reject", reason: "本轮执行已结束" });
      if (useChatStore.getState().sessions.some(item => item.id === sid)) {
        if (!run.admitted && run.timelineGoal !== undefined) {
          const currentGoal = getSessionWorkflow(sid).goal;
          const expected = run.timelineGoal;
          if (expected === null ? currentGoal !== null : currentGoal?.id !== expected.id || currentGoal.revision !== expected.revision) {
            superseded = true;
            options.onSuperseded?.();
          }
        }
        recordTimelineActivity(sid, { running: false });
        if (!superseded) finishGoalRun(sid, run.cancelled ? "aborted" : finalOutcome, options.goalRound);
      }
      try {
        await flushChatStorage();
        const current = useChatStore.getState().sessions.find(item => item.id === sid);
        if (current) await sealSessionHistory(current);
      } catch (error) { if (visible()) toast.error(`保存会话历史失败：${error instanceof Error ? error.message : String(error)}`); }
      if (runs.current.get(sid) === run) runs.current.delete(sid);
      releaseActivity();
      setChatPersistThrottling(runs.current.size > 0);
      notifyGoalContinuation();
      notifyRuns();
    }
  }, [resolveLLMConfig, toLatest, appendMessage, updateMessage, defaultWorkspace, notifyRuns]);

  const steerMessages = useCallback(async (items: QueuedMessage[]) => {
    if (!items.length || items.some(item => item.readOnlyCheck)) return false;
    const sid = items[0].sessionId;
    const run = runs.current.get(sid);
    const images = [...new Map(items.flatMap(item => item.images ?? []).map(image => [image.id, image])).values()];
    try {
      validateImageBatch(images);
      if (images.length) {
        if (!run?.config) throw new Error("模型仍在准备中，请稍后发送图片");
        assertModelImageInput(run.config, images);
      }
    } catch (error) { toast.error(error instanceof Error ? error.message : String(error)); return false; }
    const correction = items.map(item => messageWithFiles(item.text, item.files)).join("\n\n");
    const beforeSession = useChatStore.getState().sessions.find(item => item.id === sid);
    if (rollbackLock.current || !beforeSession || run?.cancelled || !run?.handle) return false;
    try {
      const messageId = crypto.randomUUID();
      const root = beforeSession.workspacePath ?? defaultWorkspace;
      if (isWorkspaceDeletionInProgress(root)) throw new Error('工作区正在删除，请等待删除完成后再发送。');
      const checkpoint = await captureSessionCheckpoint(() => useChatStore.getState().sessions.find(item => item.id === sid) ?? beforeSession, root, messageId, { text: items.map(item => item.text).join('\n\n'), files: items.flatMap(item => item.files), images });
      if (run.cancelled || !run.handle.steer(correction, () => appendMessage(sid, { id: messageId, role: 'user', contextOrigin: 'user', content: correction, images: images.length ? images : undefined, historyCheckpointId: checkpoint.checkpointId, historyWorkspaceRoot: root, historyBroadChanges: checkpoint.broadChanges }), images)) return false;
    } catch (error) { toast.error(String(error instanceof Error ? error.message : error)); return false; }
    const ids = new Set(items.map(item => item.id));
    setPendingMessages(previous => previous.filter(item => !ids.has(item.id)));
    return true;
  }, [appendMessage, defaultWorkspace]);

  const prepareTask = (text: string, readOnlyCheck = false) => {
    const current = draftsRef.current[draftKey] ?? EMPTY_DRAFT;
    if (current.text || current.files.length || current.images.length || imageImports.current.has(draftKey)) {
      toast.info("请先发送或清空当前草稿和附件，再选择快捷任务。");
      return;
    }
    updateDrafts(previous => ({ ...previous, [draftKey]: { ...current, text, readOnlyCheck } }));
  };

  const handleSend = useCallback(async (alternate = false) => {
    if (!historyReady.current || rollbackLock.current) return;
    const submittedDraft = draftsRef.current[draftKey] ?? EMPTY_DRAFT;
    const text = submittedDraft.text.trim();
    const files = submittedDraft.files;
    const images = submittedDraft.images;
    const sessionId = draftKey || null;
    if (imageImports.current.has(draftKey)) { toast.info("正在导入图片，请稍后发送"); return; }
    if (sessionId && !useChatStore.getState().sessions.some(item => item.id === sessionId)) return;
    const clearAcceptedDraft = (key: string) => updateDrafts(previous => previous[key] === submittedDraft ? { ...previous, [key]: EMPTY_DRAFT } : previous);
    if (!submittedDraft.readOnlyCheck && !files.length && !images.length && /^\/(?:goal|plan|compact|timeline)(?:\s|$)/.test(text) && !runs.current.has(sessionId ?? "")) {
      const match = /^\/(goal|plan|compact|timeline)(?:\s+([\s\S]*))?$/.exec(text);
      if (match) {
        const command = match[1], body = match[2]?.trim();
        setInput("");
        if (command === "compact") { void handleCompact(); return; }
        if (command === "timeline") { openTimeline(); return; }
        const sid = sessionId ?? createSession();
        if (!body) { setWorkflowDialog({ sessionId: sid, action: command as "goal" | "plan" }); return; }
        const beforeSession = structuredClone(useChatStore.getState().sessions.find(item => item.id === sid)!);
        if (command === "goal") createGoal(sid, { objective: body }); else enterPlanMode(sid);
        void runAgentMessage({ text: body, sessionId: sid, beforeSession }); return;
      }
    }
    if (sessionId && compactions.current.has(sessionId)) { toast.info("正在压缩上下文，请稍后发送"); return; }
    if (!text && files.length === 0 && images.length === 0) {
      if (alternate && sessionId) await steerMessages(pendingMessages.filter(item => item.sessionId === sessionId));
      return;
    }
    if (sessionId && runs.current.has(sessionId)) {
      try {
        validateImageBatch(images);
        if (images.length) {
          const config = runs.current.get(sessionId)?.config;
          if (!config) throw new Error("模型仍在准备中，请稍后发送图片");
          assertModelImageInput(config, images);
        }
      } catch (error) { toast.error(error instanceof Error ? error.message : String(error)); return; }
      stopGoalContinuation(sessionId);
      const preferred = useSettingsStore.getState().busyEnterBehavior;
      const behavior = alternate ? preferred === "queue" ? "steer" : "queue" : preferred;
      const item = { id: crypto.randomUUID(), sessionId, text, files, images, readOnlyCheck: submittedDraft.readOnlyCheck };
      if (behavior !== "steer" || !await steerMessages([item])) setPendingMessages(previous => [...previous, item]);
      clearAcceptedDraft(draftKey);
      return;
    }
    if (sessionId) stopGoalContinuation(sessionId);
    const targetSessionId = sessionId ?? createSession(deriveSessionTitle(text || images[0]?.name || ""));
    if (!sessionId) updateDrafts(previous => ({ ...previous, "": EMPTY_DRAFT,
      [targetSessionId]: submittedDraft,
    }));
    // Admission can finish after switching sessions or editing this draft.
    await runAgentMessage({ text, files, images, readOnlyCheck: submittedDraft.readOnlyCheck, sessionId: targetSessionId, onAccepted: () => clearAcceptedDraft(targetSessionId) });
  }, [runAgentMessage, steerMessages, pendingMessages, setInput, updateDrafts, draftKey, createSession]);

  useEffect(() => {
    const visited = new Set<string>();
    const ordered = [...pendingMessages.filter(item => item.origin === 'workflow' && item.workflowWake),
      ...pendingMessages.filter(item => item.origin === 'workflow' && !item.workflowWake), ...pendingMessages.filter(item => item.origin !== 'workflow')];
    for (const next of ordered) {
      if (visited.has(next.sessionId)) continue;
      visited.add(next.sessionId);
      if (!useChatStore.getState().sessions.some(item => item.id === next.sessionId && item.archivedAt === undefined)) continue;
      if (runs.current.has(next.sessionId) || compactions.current.has(next.sessionId) || isSessionBusy(next.sessionId)) continue;
      if (blockedQueues.current.has(next.sessionId) && !(next.origin === "workflow" && (next.workflowWake || workflowReady.current.has(next.sessionId)))) continue;
      if (next.workflowWake) setPendingMessages(items => items.map(item => item.id === next.id ? { ...item, workflowWake: false } : item));
      const remove = () => setPendingMessages(previous => previous.filter(item => item.id !== next.id));
      void runAgentMessage({ ...next, onAccepted: remove, onSuperseded: remove });
    }
  }, [pendingMessages, runRevision, runAgentMessage]);

  const sendQueuedMessage = useCallback(async (item: QueuedMessage) => {
    if (runs.current.has(item.sessionId)) { await steerMessages([item]); return; }
    const goal = item.origin === 'workflow' ? getSessionWorkflow(item.sessionId).goal : undefined;
    const timelineGoal = goal === undefined ? item.timelineGoal : goal ? { id: goal.id, revision: goal.revision } : null;
    if (item.origin === 'workflow') stopGoalContinuation(item.sessionId);
    // The dock action is busy until admission, rather than for the whole run.
    await new Promise<void>(resolve => {
      void runAgentMessage({ ...item, timelineGoal, onSuperseded: () => setPendingMessages(previous => previous.filter(entry => entry.id !== item.id)), onAccepted: () => {
        setPendingMessages(previous => previous.filter(entry => entry.id !== item.id));
        resolve();
      } }).finally(resolve);
    });
  }, [runAgentMessage, steerMessages]);

  const handleAgentChoice = useCallback(async (choice: string, request: AgentUserChoiceRequest, readOnlyCheck?: boolean) => {
    const question = request.question.trim();
    const text = [`我选择：${choice}`, question ? `对应问题：${question}` : "", "请按这个选择继续完成上一轮任务。"].filter(Boolean).join("\n");
    await runAgentMessage({ text, files: [], readOnlyCheck });
  }, [runAgentMessage]);

  const handleStop = useCallback(() => {
    const sid = useChatStore.getState().activeSessionId;
    if (!sid) return;
    stopGoalContinuation(sid);
    workflowReady.current.delete(sid);
    setPendingMessages(items => items.some(item => item.sessionId === sid && item.workflowWake)
      ? items.map(item => item.sessionId === sid ? { ...item, workflowWake: false } : item) : items);
    compactions.current.get(sid)?.abort();
    settleApproval(sid, { verdict: "reject", reason: "用户停止任务" });
    const run = runs.current.get(sid);
    if (!run) return;
    blockedQueues.current.add(sid);
    run.cancelled = true; run.status = "正在停止...";
    run.cancelFrame?.(); run.handle?.abort();
    notifyRuns();
    emitPet({ state: "idle", bubble: "Stopping" });
  }, [notifyRuns]);

  useGoalContinuation({
    run: (sid, round) => runAgentMessage({ text: round.prompt, sessionId: sid, source: "goal", goalRound: round.claim }),
    isBusy: sid => runs.current.has(sid) || compactions.current.has(sid) || isSessionBusy(sid),
    hasQueued: sid => pendingMessages.some(item => item.sessionId === sid),
    onError: error => toast.error(`目标续跑已停止：${error instanceof Error ? error.message : String(error)}`),
  });
  const sendTimelineRequest = async (text: string, sid: string, timelineControlId?: string) => {
    if (!historyReady.current || rollbackLock.current) throw new Error('会话历史尚未就绪，请稍后重试时间线请求');
    const current = useChatStore.getState().sessions.find(item => item.id === sid);
    if (!current) throw new Error('会话已不存在');
    if (current.archivedAt !== undefined) throw new Error('会话已归档，请先恢复后再执行。');
    const goal = getSessionWorkflow(sid).goal;
    const timelineGoal = goal ? { id: goal.id, revision: goal.revision } : null;
    const activeRun = runs.current.get(sid);
    if (timelineControlId && activeRun?.timelineControlId === timelineControlId && !activeRun.cancelled && !activeRun.settling) {
      if (!activeRun.admitted) activeRun.timelineGoal = timelineGoal;
      await activeRun.admission;
      return;
    }
    if (timelineControlId && pendingMessagesRef.current.some(item => item.sessionId === sid && item.timelineControlId === timelineControlId)) {
      if (!activeRun || activeRun.cancelled || activeRun.settling) {
        stopGoalContinuation(sid);
        setPendingMessages(items => items.map(item => item.sessionId === sid && item.timelineControlId === timelineControlId ? { ...item, timelineGoal, workflowWake: true } : item));
        notifyRuns();
      }
      return;
    }
    stopGoalContinuation(sid);
    if (runs.current.has(sid) || compactions.current.has(sid) || isSessionBusy(sid)) {
      // A fresh click during cancellation/final persistence authorizes the next run.
      setPendingMessages(previous => [...previous, { id: crypto.randomUUID(), sessionId: sid, text, files: [], origin: "workflow",
        workflowWake: activeRun?.cancelled || activeRun?.settling, timelineControlId, timelineGoal }]);
      return;
    }
    const admission = new Promise<void>((resolve, reject) => {
      let accepted = false;
      void runAgentMessage({ text, sessionId: sid, timelineControlId, timelineGoal, onAccepted: () => { accepted = true; resolve(); } })
        .then(() => { if (!accepted) reject(new Error('时间线请求未进入执行，请检查模型配置后重试')); }, reject);
    });
    const run = runs.current.get(sid);
    if (run) run.admission = admission;
    await admission;
  };
  const openWorkflow = (action: "goal" | "plan") => {
    const sid = useChatStore.getState().activeSessionId ?? createSession();
    setWorkflowDialog({ sessionId: sid, action });
  };
  const openTimeline = () => {
    const sid = useChatStore.getState().activeSessionId ?? createSession();
    timelineRequested.current = sid; setPreviewVisible(false); setTimelineOpen(true);
  };
  const handleCompact = async () => {
    if (rollbackLock.current) return;
    const sid = useChatStore.getState().activeSessionId;
    if (!sid || runs.current.has(sid) || compactions.current.has(sid)) return;
    const controller = new AbortController(); compactions.current.set(sid, controller); notifyRuns();
    try {
      const config = await resolveLLMConfig(); if (!config) throw new Error("请先配置模型");
      const { compactSession } = await import("@/services/agent/manual-compaction");
      await compactSession(sid, config, { signal: controller.signal, onStatus: text => { if (useChatStore.getState().activeSessionId === sid) toast.loading(text, { id: `compact:${sid}` }); } });
      toast.success("上下文已压缩", { id: `compact:${sid}` });
    } catch (error) { toast.error(controller.signal.aborted ? "上下文压缩已取消" : String(error instanceof Error ? error.message : error), { id: `compact:${sid}` }); }
    finally { if (compactions.current.get(sid) === controller) compactions.current.delete(sid); notifyRuns(); notifyGoalContinuation(); }
  };

  const handleReview = useCallback((id: string) => { setReviewMessageId(id); setWorkspaceTab("review"); setPreviewVisible(true); }, []);
  const handleResume = useCallback(async (trace: AgentTrace) => {
    const sid = useChatStore.getState().activeSessionId;
    if (!sid || runs.current.has(sid)) return;
    try {
      const snapshot = await readExecutionSnapshot(sid);
      if (!snapshot) { toast.info('没有可恢复的任务检查点，请直接发送消息继续。'); return; }
      if (snapshot.trace.startedAt !== trace.startedAt || snapshot.trace.goal !== trace.goal || !!snapshot.trace.readOnlyCheck !== !!trace.readOnlyCheck) {
        toast.info('这条消息的执行检查点已被替换，无法恢复。');
        return;
      }
      await runAgentMessage({ text: '恢复并继续上次中断的任务。', sessionId: sid, resumeSnapshot: snapshot, readOnlyCheck: trace.readOnlyCheck });
    } catch (error) { toast.error('读取执行检查点失败：' + (error instanceof Error ? error.message : String(error))); }
  }, [runAgentMessage]);
  const handleRecoverSubagent = useCallback(async (agent: SubagentSnapshot, readOnlyCheck?: boolean) => {
    const sid = useChatStore.getState().activeSessionId;
    if (!sid || runs.current.has(sid)) return;
    try {
      await runAgentMessage({ text: createSubagentRecoveryPrompt(agent), sessionId: sid, source: 'human', readOnlyCheck });
    } catch (error) {
      toast.error('恢复子任务失败：' + (error instanceof Error ? error.message : String(error)));
    }
  }, [runAgentMessage]);

  const requestRollback = useCallback((message: ChatMessage) => {
    const sessionId = useChatStore.getState().activeSessionId;
    if (!sessionId || !message.historyCheckpointId || rollbackLock.current) return;
    setRollbackError(''); setRollbackTarget({ sessionId, message });
  }, []);
  const confirmRollback = async () => {
    if (!rollbackTarget || rollbackLock.current) return;
    const { sessionId, message } = rollbackTarget;
    if (runs.current.size || compactions.current.size) { setRollbackError('请先等待正在执行的任务完成或停止，再进行回退。'); return; }
    const current = useChatStore.getState().sessions.find(item => item.id === sessionId);
    if (useChatStore.getState().activeSessionId !== sessionId || !current?.messages.some(item => item.id === message.id)) { setRollbackTarget(null); return; }
    const targetIndex = current.messages.findIndex(item => item.id === message.id);
    const removedRoots = new Set(current.messages.slice(targetIndex).filter(item => item.historyCheckpointId).map(item => (item.historyWorkspaceRoot ?? current.workspacePath ?? '').replaceAll(String.fromCharCode(92), '/').toLowerCase()));
    if (removedRoots.size > 1) { setRollbackError('后续消息涉及多个工作区，无法作为同一次回退恢复。请先从最近工作区的消息开始回退。'); return; }
    const releaseActivity = claimSessionActivity(sessionId, 'maintenance');
    if (!releaseActivity) { setRollbackError('会话正在执行其他操作，请等待完成后再回退。'); return; }
    rollbackLock.current = true; setRollbackBusy(true); setRollbackError('');
    stopGoalContinuation(sessionId); blockedQueues.current.add(sessionId);
    let filesRestored = false;
    try {
      await flushChatStorage();
      const context: HistoryContext = { sessionId, checkpointId: message.historyCheckpointId!, workspaceRoot: message.historyWorkspaceRoot ?? current.workspacePath ?? '' };
      const result = await restoreSessionHistory(context);
      filesRestored = true;
      const historyDraft = result.session.historyDraft;
      const settled = settledHistorySession(result.session);
      if (!useChatStore.getState().replaceSession(sessionId, settled)) throw new Error('会话已被删除，代码已恢复；请重新打开会话历史。');
      await clearExecutionSnapshot(sessionId);
      await flushChatStorage();
      await acknowledgeHistoryRestore(context);
      workflowReady.current.delete(sessionId); settleApproval(sessionId, { verdict: 'reject', reason: '会话已回退' });
      setPendingMessages(items => items.filter(item => item.sessionId !== sessionId));
      updateDrafts(items => ({ ...items, [sessionId]: historyDraft ?? EMPTY_DRAFT }));
      if (useChatStore.getState().activeSessionId === sessionId) {
        setOpenedDocuments([]); setSelectedPreviewId(null); setPreviewVisible(false); setWorkspaceTab('start');
        setConversationView('chat'); setReviewMessageId(null); setTimelineOpen(false);
        setWorkflowDialog({ sessionId: null, action: null }); setHistoryWindow({ sessionId, count: 140 });
      }
      setRollbackTarget(null); toast.success(`已回退，恢复 ${result.restoredFiles} 个文件，移除 ${result.deletedFiles} 个新增文件`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (filesRestored) {
        historyReady.current = false; setHistoryRecovered(false); setRollbackTarget(null);
        setHistoryRecoveryError(`代码已恢复，会话保存尚未完成：${message}。请重试恢复。`);
      } else setRollbackError(message);
    }
    finally { releaseActivity(); rollbackLock.current = false; setRollbackBusy(false); notifyRuns(); }
  };

  return (
    <DocumentPreviewContext.Provider value={openPreview}>

      <div className="chat-workspace relative h-full overflow-hidden bg-background" data-preview-open={previewVisible} data-workspace-focused={workspaceFocused && previewVisible} data-timeline-open={timelineOpen}>
        <div
          className="harness-chat-column flex h-full min-w-0 flex-col transition-[padding] duration-200"
          data-empty={!session?.messages.length}
        >
          <header className="flex items-center gap-2 px-4 py-2.5 shrink-0">
            <ConversationMenu session={session} title={sessionTitle} workspace={workspace} busy={isStreaming} onChooseWorkspace={() => void chooseWorkspace()} />
            {statusLine && (
              <span className="chat-run-status text-xs text-muted-foreground hidden md:flex items-center gap-1">
                <GearSix className="h-3.5 w-3.5 animate-spin" />
                <span>{statusLine}</span>
              </span>
            )}
            {activePreview && (!previewVisible || workspaceTab !== "code") && <Button variant="ghost" size="icon" className="h-8 w-8 text-muted-foreground" aria-label="代码预览" onClick={() => { setWorkspaceTab("code"); setPreviewVisible(true); }}><Code size={16} /></Button>}
            {!previewVisible && (

                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-8 w-8 rounded-lg text-muted-foreground"
                    aria-label="打开工作区"
                    onClick={() => setPreviewVisible(true)}
                  >
                    <SidebarSimple className="h-4 w-4 rotate-180" />
                  </Button>

            )}
          </header>

          {historyRecoveryError && <div role="alert" className="mx-6 rounded border border-destructive p-3 text-sm">
            {historyRecoveryError}
            <button type="button" className="ml-3 underline" disabled={historyRetrying} onClick={() => {
              setHistoryRetrying(true);
              setHistoryRecoveryAttempt(value => value + 1);
            }}>{historyRetrying ? '正在恢复…' : '重试恢复'}</button>
          </div>}
          {codeWorkView && Boolean(session?.messages.length) && <div className="conversation-view-tabs" role="tablist" aria-label="会话视图">
            <button type="button" role="tab" aria-selected={conversationView === "chat"} onClick={() => setConversationView("chat")}>对话</button>
            <button type="button" role="tab" aria-selected={conversationView === "trajectory"} onClick={() => setConversationView("trajectory")}>轨迹</button>
            <button type="button" className="conversation-changes-action" disabled={!latestChangedFiles.length} onClick={() => { setReviewMessageId(null); setWorkspaceTab("review"); setPreviewVisible(true); }}>本轮改动{latestChangedFiles.length > 0 && ` · ${latestChangedFiles.length}`}</button>
          </div>}
          {codeWorkView && conversationView === "trajectory" && <TrajectoryView key={activeSessionId} messages={session?.messages ?? []} />}

          <ScrollArea ref={scrollRootRef} className="chat-message-scroll flex-1 px-0" style={conversationView === "trajectory" && codeWorkView ? { display: "none" } : undefined}>
            <div ref={scrollContentRef} className="chat-message-content mx-auto max-w-3xl px-6 py-6 space-y-6">
              {!session?.messages.length && (
                <div className="chat-empty-welcome flex min-h-[46vh] flex-col items-center justify-center text-center text-muted-foreground">
                  <div className="max-w-2xl space-y-4">
                    <h3 className="text-3xl font-medium tracking-tight text-foreground">
                      {t("chat.welcomeTitle")}
                    </h3>
                    <p className="text-sm leading-6">
                      {t("chat.welcomeDescription")}
                    </p>
                    <section className="mx-auto mt-5 grid max-w-xl gap-3 rounded-xl border border-border/70 bg-background/80 p-4 text-left shadow-sm" aria-label="开始前设置">
                      <div className="flex items-center justify-between gap-4 text-sm">
                        <span className="text-muted-foreground">模型连接</span>
                        <ModelConnectionStatus />
                      </div>
                      <div className="flex items-center justify-between gap-4 text-sm">
                        <span className="text-muted-foreground">工作区</span>
                        <span className="max-w-[65%] truncate text-right text-foreground" aria-label={workspace ? `工作区 ${workspace}` : undefined}>{workspace ? fileName(workspace) : "正在读取默认目录"}</span>
                      </div>
                      <div className="flex flex-wrap gap-2 pt-1">
                        <Button type="button" variant="secondary" size="sm" aria-label="打开模型设置" onClick={() => onOpenSettings("providers")}>模型设置</Button>
                        <Button type="button" variant="secondary" size="sm" aria-label="选择工作区" onClick={() => void chooseWorkspace()}>选择工作区</Button>
                      </div>
                      <p className="text-xs leading-5 text-muted-foreground">易语言工具链会在首次解析或编译时检查。发送任务后，回执会标明文件改动和编译验证状态。</p>
                    </section>
                    <section className="mx-auto flex max-w-xl flex-wrap items-center justify-center gap-2" aria-label="常见任务">
                      <span className="mr-1 text-xs">快速开始</span>
                      <Button type="button" variant="ghost" size="sm" className="text-xs" onClick={() => prepareTask("请只读分析当前工作区的易语言工程结构、模块依赖和主要事件，先给出简明结论，不修改文件。", true)}>检查工程 · 只读</Button>
                      <Button type="button" variant="ghost" size="sm" className="text-xs" onClick={() => prepareTask("请根据当前工作区中的最新易语言编译日志定位错误，解释根因并给出最小修复方案。确认后再改动源码，最后重新验证。")}>分析编译错误</Button>
                      <Button type="button" variant="ghost" size="sm" className="text-xs" onClick={() => prepareTask("请在当前工作区创建一个简单易语言窗口，包含标题、输入框和确认按钮。先检查现有工程约定，再生成可编辑源码并验证。")}>生成窗口</Button>
                    </section>
                  </div>
                </div>
              )}

              {virtualMessages.truncated && (
                <div className="chat-history-control">
                  <button type="button" onClick={loadEarlierMessages}>加载更早的消息<span>还有 {virtualMessages.offset} 条</span></button>
                </div>
              )}

              {virtualMessages.items.map((msg, index) => (
                <Fragment key={msg.id}>
                  <MessageBubble message={msg} checkpoint={turnCheckpoints.get(msg.id)} onChoice={handleAgentChoice} onReview={handleReview} onResume={handleResume} onRecoverSubagent={handleRecoverSubagent} onRollback={requestRollback} rollbackDisabled={!historyRecovered || rollbackBusy || runs.current.size > 0 || compactions.current.size > 0} />
                  {virtualMessages.offset + index === lastAssistantMessageIndex && (
                    <div className="message-enter chat-pet-row flex justify-start">
                      <DesktopPet placement="chat" />
                    </div>
                  )}
                </Fragment>
              ))}
            </div>
          </ScrollArea>

          <div className="chat-composer-host relative shrink-0">
            <div className="session-workflow-strip">
              <WorkflowStatus sessionId={activeSessionId} onOpen={openWorkflow} onContinue={() => { if (activeSessionId) void runAgentMessage({ text: "继续当前目标，核对当前状态后完成剩余工作。", sessionId: activeSessionId }); }} />
              {activeSessionId && session?.timeline?.view.activeTreeId && <Suspense fallback={null}><TimelineProgress sessionId={activeSessionId} onOpen={() => { setPreviewVisible(false); setTimelineOpen(value => !value); }} /></Suspense>}
              {compacting && <div className="session-compaction-status" role="status"><span>正在压缩上下文…</span><button type="button" onClick={() => { if (activeSessionId) compactions.current.get(activeSessionId)?.abort(); }}>取消压缩</button></div>}
            </div>
            <QueueDock key={activeSessionId} items={pendingMessages.filter(item => item.sessionId === activeSessionId)} running={isStreaming}
              onSend={sendQueuedMessage} onRemove={id => setPendingMessages(previous => previous.filter(item => item.id !== id))}
              onEdit={(id, text) => setPendingMessages(previous => previous.map(item => item.id === id ? { ...item, text } : item))} />
            {showLatest && <button type="button" className="chat-jump-latest" onClick={toLatest}><CaretDown size={14} />回到最新</button>}
            {drafts[draftKey]?.readOnlyCheck && <div role="status" className="px-4 py-1 text-xs text-muted-foreground">本次检查只读，不会修改工程。清空输入可取消。</div>}
            <ChatComposer value={input} onChange={setInput} onSend={alternate => void handleSend(alternate)} onStop={handleStop} running={isStreaming} hasQueue={pendingMessages.some(item => item.sessionId === activeSessionId)}
              sendDisabled={!historyRecovered || rollbackBusy}
              files={attachedFiles} onAttach={() => void handleAttachFile()} onRemove={path => setAttachedFiles(files => files.filter(file => file !== path))}
              images={attachedImages} onAddImages={handleAddImages} onRemoveImage={removeImage} importing={importingImages}
              onNewChat={() => { createSession(); }}
              focusKey={activeSessionId} compacting={compacting} onWorkflow={openWorkflow} onCompact={() => void handleCompact()} onTimeline={openTimeline} />
          </div>
        </div>
        <WorkspacePane key={activeSessionId ?? "empty"} root={workspace} visible={previewVisible} tab={workspaceTab} onTab={setWorkspaceTab}
          hasReview={codeWorkView} review={<TurnReview key={reviewMessageId ?? "latest"} files={changedFiles} onOpen={openPreview} />}
          onShow={() => setPreviewVisible(true)} onHide={() => { setPreviewVisible(false); setWorkspaceFocused(false); }}
          onChooseRoot={() => void chooseWorkspace()} onOpenFile={openPreview} sidebarOpen={sidebarOpen} onToggleSidebar={onToggleSidebar}
          focused={workspaceFocused} onFocus={() => setWorkspaceFocused(value => !value)} width={previewWidth} onResize={setPreviewWidth} nativeOverlay={settingsOpen}
          hasCode={Boolean(activePreview)}>
        {activePreview && (
          <DocumentPreview
            visible={previewVisible && workspaceTab === "code"}
            items={previewItems}
            activeId={activePreview.id}
            onSelect={setSelectedPreviewId}
            onClose={() => setWorkspaceTab("start")}
            onCloseTab={closePreviewTab}
            width={previewWidth}
            onResize={setPreviewWidth}
          />
        )}
        </WorkspacePane>
        {timelineOpen && activeSessionId && <aside className="session-timeline-slot"><Suspense fallback={null}><TimelinePanel key={activeSessionId} sessionId={activeSessionId} onClose={() => setTimelineOpen(false)} onContinue={(text, controlId) => sendTimelineRequest(text, activeSessionId, controlId)} /></Suspense></aside>}
        <WorkflowDialogs key={`workflow:${activeSessionId ?? "empty"}`} sessionId={activeSessionId} busy={isStreaming || compacting} action={workflowDialog.sessionId === activeSessionId ? workflowDialog.action : null} onClose={() => setWorkflowDialog(previous => ({ ...previous, action: null }))} onStart={text => { const sid = workflowDialog.sessionId; if (sid) void runAgentMessage({ text, sessionId: sid }); }} />
        <ToolApprovalDialog request={activeSessionId ? approvals.current.get(activeSessionId)?.request ?? null : null} onDecision={decision => { if (activeSessionId) settleApproval(activeSessionId, decision); }} onStop={handleStop} />
        <SessionRollbackDialog open={rollbackTarget !== null} busy={rollbackBusy} error={rollbackError} warning={rollbackTarget && session ? (() => {
          const index = session.messages.findIndex(item => item.id === rollbackTarget.message.id);
          const tail = session.messages.slice(Math.max(0, index));
          const warnings: string[] = [];
          if (tail.some(item => item.historyBroadChanges)) warnings.push('后续任务执行过外部命令或工具。回退会恢复其本地受管范围内检测到的改动，其中可能包含执行期间的手动修改；远端操作不在恢复范围内。');
          if (hasInterruptedHistory(rollbackTarget.sessionId, tail.flatMap(item => item.historyCheckpointId ? [item.historyCheckpointId] : []))) warnings.push('任务曾中断，将按重启时检测到的文件状态校验并回退，可能包含中断期间的本地修改。');
          return warnings.join(' ');
        })() : undefined} onCancel={() => { if (!rollbackLock.current) setRollbackTarget(null); }} onConfirm={() => void confirmRollback()} />
      </div>

    </DocumentPreviewContext.Provider>
  );
}

function messageWithFiles(text: string, files: string[]): string {
  if (!files.length) return text;
  const lines = files.map(path => {
    const ext = path.split(".").pop()?.toLowerCase();
    const hint = ext === "e" ? " （.e 二进制源程序）" : ext === "ec" ? " （.ec 模块文件，可用 parse_efile 读取公开接口）" : ext === "epl" ? " （.epl 文本源码）" : "";
    return `- ${path}${hint}`;
  }).join("\n");
  return `用户上传了以下本地文件，请用工具读取后再分析（.e/.ec 用 parse_efile，文本文件用 read_file）：\n${lines}${text ? `\n\n用户补充说明：${text}` : ""}`;
}

// ---------------------------------------------------------------------------
// Tool name → readable label mapping
// ---------------------------------------------------------------------------

const TOOL_LABELS: Record<string, string> = {
  subagent: "委派子任务",
  subagent_fork: "分叉子任务",
  list_agents: "查看子智能体",
  send_message: "发送协作消息",
  wait_agent: "等待子任务",
  cancel_agent: "停止子任务",
  list_workspace_files: "浏览工作区",
  find_workspace_files: "定位工程文件",
  search_workspace: "检索工程源码",
  start_command: "启动后台命令",
  read_job_output: "读取任务输出",
  write_job_input: "发送任务输入",
  list_jobs: "查看后台任务",
  cancel_job: "停止后台任务",
  terminal_open: "打开交互终端",
  terminal_read: "读取终端输出",
  terminal_write: "发送终端输入",
  terminal_list: "查看交互终端",
  terminal_close: "关闭交互终端",
  preview_batch_edit: "预检批量修改",
  apply_batch_edit: "批量修改文件",
  scan_easy_language_env: "扫描易语言环境",
  update_plan: "更新计划",
  search_user_modules: "查询模块库",
  search_jingyi_module: "查询精易模块",
  ask_user_choice: "等待选择",
  read_file: "读取文件",
  parse_efile: "解析源码",
  export_efile_to_ecode: "导出 ecode 工程",
  summarize_ecode_project: "生成项目地图",
  analyze_ecode_project: "分析项目质量",
  inspect_ecode_context: "整理项目上下文",
  generate_efile_from_ecode: "回编 ecode 工程",
  generate_efile_from_code: "生成 .e 文件",
  generate_gui_project: "生成窗口界面",
  apply_search_replace: "修改源码",
  compile_efile: "编译",
  build_ecode_project: "回编并编译",
  start_project_closed_loop: "启动完整闭环",
  finish_project_closed_loop: "完成闭环验证",
  restore_project_snapshot: "回滚闭环快照",
  closed_loop_build: "闭环编译",
  save_text_file: "保存文件",
  pick_file: "选择文件",
  pick_save_path: "选择保存路径",
};

function toolLabel(name: string): string {
  return TOOL_LABELS[name] ?? name;
}

// ---------------------------------------------------------------------------
// Trace rendering
// ---------------------------------------------------------------------------

/** Build the markdown body that is shown in the assistant bubble while or
 *  after the agent is running. We use markdown so MarkdownView keeps code
 *  highlighting and link rendering. */
function renderTraceForBubble(trace: AgentTrace, isFinal: boolean): string {
  if (trace.finalAnswer) return trace.finalAnswer;
  if (!isFinal) {
    return "";
  }
  return trace.outcome === "aborted" ? "已停止生成。" : "本次未生成完整回复。";
}

// ---------------------------------------------------------------------------
// CodePreviewPanel: right-side EPL code preview
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// MessageBubble connects the shared flow to EAiCoding actions.
// ---------------------------------------------------------------------------

const MessageBubble = memo(function MessageBubble({
  message,
  checkpoint,
  onChoice,
  onReview,
  onResume,
  onRecoverSubagent,
  onRollback,
  rollbackDisabled,
}: {
  message: ChatMessage;
  checkpoint?: ChatMessage;
  onChoice: (choice: string, request: AgentUserChoiceRequest, readOnlyCheck?: boolean) => void;
  onReview: (id: string) => void;
  onResume: (trace: AgentTrace) => void;
  onRecoverSubagent: (agent: SubagentSnapshot, readOnlyCheck?: boolean) => void;
  onRollback: (message: ChatMessage) => void;
  rollbackDisabled: boolean;
}) {
  const codeWorkView = useSettingsStore(s => s.codeWorkView);
  const isUser = message.role === "user";
  const trace = message.agentTrace;
  const pendingChoice = !isUser ? trace?.pendingUserChoice : undefined;
  const displayContent = message.content;
  const renderMarkdown = useCallback((text: string, streaming = false) => <MarkdownView content={text} streaming={streaming} />, []);
  const renderTool = useCallback((call: ToolCall, result: ToolResult | null, running: boolean, active: boolean) =>
    <ToolCallRow key={call.id} call={call} result={result} running={running} active={active} />, []);

  return (
    <div
      data-message-id={message.id}
      className={cn(
        "message-enter flex gap-3",
        isUser ? "justify-end" : "justify-start",
      )}
    >
      <div
        className={cn(
          "flex min-w-0 max-w-[85%] flex-col gap-2 text-sm leading-6",
          isUser
            ? "user-message-content items-end"
            : "assistant-message-content bg-transparent px-0 text-foreground",
        )}
      >
        {isUser ? (
          <>
            {!!message.images?.length && <ImageAttachments images={message.images} />}
            {displayContent && <p className="user-message-bubble whitespace-pre-wrap break-words px-4 py-3">{displayContent}</p>}
          </>
        ) : (
          <DshAssistantFlow
            message={message}
            renderMarkdown={renderMarkdown}
            renderTool={renderTool}
            onRecoverSubagent={message.isStreaming ? undefined : agent => onRecoverSubagent(agent, trace?.readOnlyCheck)}
          />
        )}

        {!isUser && trace && <AgentArtifacts trace={trace} />}
        {!isUser && !message.isStreaming && trace && <ProjectDelivery trace={trace} rollbackDisabled={rollbackDisabled}
          onReview={codeWorkView ? () => onReview(message.id) : undefined}
          onRestore={checkpoint ? () => onRollback(checkpoint) : undefined} />}
        {!message.isStreaming && (displayContent || isUser) && <ReplyActions text={displayContent} isUser={isUser} timestamp={message.timestamp} onRollback={isUser ? () => onRollback(message) : undefined} rollbackDisabled={rollbackDisabled || !message.historyCheckpointId} rollbackUnavailable={!message.historyCheckpointId} />}
        {!isUser && !message.isStreaming && trace && ['aborted', 'error', 'max_steps'].includes(trace.outcome) && <button type="button" className="turn-changes-summary" onClick={() => onResume(trace)}>从执行检查点恢复</button>}

        {pendingChoice && (
          <AgentChoicePrompt
            request={pendingChoice}
            disabled={Boolean(message.isStreaming)}
            onChoice={(choice) => onChoice(choice, pendingChoice, trace?.readOnlyCheck)}
          />
        )}

      </div>
    </div>
  );
});

function ReplyActions({ text, isUser, timestamp, onRollback, rollbackDisabled, rollbackUnavailable }: { text: string; isUser: boolean; timestamp: number; onRollback?: () => void; rollbackDisabled?: boolean; rollbackUnavailable?: boolean }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    try {
      await copyText(text);
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1200);
    } catch { toast.error("复制失败，请检查系统剪贴板后重试"); }
  };
  const label = isUser ? "复制消息" : "复制回复";
  const time = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }).format(timestamp);
  return <div className="assistant-actions" data-user={isUser}>
    {isUser && <time dateTime={new Date(timestamp).toISOString()}>{time}</time>}
    <button type="button" className="message-copy" aria-label={copied ? "已复制" : label} onClick={() => void copy()}>{copied ? <Check size={15} /> : <CopySimple size={15} />}<span>{copied ? "已复制" : "复制"}</span></button>
    {isUser && <button type="button" className="message-copy" aria-label="回退到这条消息之前" disabled={rollbackDisabled} aria-description={rollbackUnavailable ? '这条旧消息没有可回退的历史' : rollbackDisabled ? '请先等待任务完成或停止' : '回退代码和会话到这条消息之前'} onClick={onRollback}><ArrowCounterClockwise size={15} /><span>回退</span></button>}
    {!isUser && <time dateTime={new Date(timestamp).toISOString()}>{time}</time>}
  </div>;
}

function AgentChoicePrompt({
  request,
  disabled,
  onChoice,
}: {
  request: AgentUserChoiceRequest;
  disabled: boolean;
  onChoice: (choice: string) => void;
}) {
  return (
    <div className="mt-2 flex flex-wrap gap-2">
      {request.options.map((option) => {
        const value = option.value ?? option.label;
        return (
          <button
            key={option.id ?? value}
            type="button"
            disabled={disabled}
            className="rounded-md border border-border/70 bg-background px-3 py-1.5 text-xs text-foreground transition hover:border-foreground/30 hover:bg-muted disabled:pointer-events-none disabled:opacity-50"
            onClick={() => onChoice(value)}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

function AgentArtifacts({ trace }: { trace: AgentTrace }) {
  const paths = useMemo(() => {
    const files = new Set<string>();
    for (const step of trace.steps) for (const result of step.toolResults) {
      const content = extractResultContent(result.content);
      if (result.ok && content.success !== false && content.outputPath && /\.(e|exe|ec)$/i.test(content.outputPath)) files.add(content.outputPath);
    }
    return [...files];
  }, [trace]);
  if (!paths.length) return null;
  return <div className="agent-artifacts">{paths.map(path => <button type="button" key={path} onClick={() => void openPath(path).catch(error => toast.error(`打开失败：${String(error)}`))}><FileText size={14} />{fileName(path)}<span>打开</span></button>)}</div>;
}

// ---------------------------------------------------------------------------
// AgentPlanChecklist: the visible TODO list the model maintains via update_plan.
// Pure presentational; status drives the icon/'strikethrough.
// ---------------------------------------------------------------------------

function AgentPlanChecklist({ plan }: { plan: NonNullable<AgentTrace["plan"]> }) {
  const doneCount = plan.items.filter(
    (item) => item.status === "done" || item.status === "skipped",
  ).length;
  return (
    <div className="agent-plan-checklist mb-1 rounded-md border border-border/60 bg-secondary/30 px-3 py-2">
      <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
        <span>执行计划</span>
        <span className="ml-auto opacity-70">
          {doneCount}/{plan.items.length}
        </span>
      </div>
      <ul className="mt-1.5 space-y-1">
        {plan.items.map((item) => (
          <li key={item.id} className="flex items-start gap-2 text-xs leading-relaxed">
            <span className="mt-0.5 shrink-0">{planStatusIcon(item.status)}</span>
            <span
              className={
                item.status === "done"
                  ? "line-through opacity-55"
                  : item.status === "skipped"
                  ? "line-through opacity-40"
                  : item.status === "in_progress"
                  ? "text-foreground"
                  : "opacity-80"
              }
            >
              {item.title}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function planStatusIcon(status: string) {
  switch (status) {
    case "done":
      return <span className="text-green-500">✓</span>;
    case "in_progress":
      return <span className="text-blue-500 animate-pulse">▸</span>;
    case "skipped":
      return <span className="opacity-50">–</span>;
    default:
      return <span className="opacity-50">○</span>;
  }
}

// ---------------------------------------------------------------------------
// Extract key arguments for display
// ---------------------------------------------------------------------------

function formatToolArgs(name: string, args: Record<string, unknown>): string {
  if (name === "update_plan") {
    const items = Array.isArray(args.items) ? args.items as Array<{ title?: string; status?: string }> : [];
    const done = items.filter(item => item.status === "done" || item.status === "skipped").length;
    return `${done}/${items.length}` + (items.find(item => item.status === "in_progress")?.title ? ` · ${items.find(item => item.status === "in_progress")!.title}` : "");
  }
  if (name === "generate_gui_project") {
    const project = args.project as { windows?: Array<{ title?: string; controls?: unknown[] }> } | undefined;
    const windows = project?.windows ?? [];
    return `${windows.map(window => window.title || "窗口").join("、")} · ${windows.reduce((count, window) => count + (window.controls?.length ?? 0), 0)} 个控件`;
  }
  if (/search/.test(name) && name !== "apply_search_replace") return String(args.query ?? args.keyword ?? "");
  if (name === "ask_user_choice") return String(args.question ?? "");
  const path = args.file_path ?? args.path ?? args.target_path ?? args.output_path ?? args.ecode_dir ?? args.root_path;
  if (typeof path === "string" && path) return fileName(path);
  if (typeof args.code === "string") return `${args.code.split("\n").length} 行代码`;
  return "";
}

// ---------------------------------------------------------------------------
// Tool result content extraction
// ---------------------------------------------------------------------------

interface ToolResultContent {
  success?: boolean;
  readyForEdit?: boolean;
  workflowId?: string;
  ecodeDir?: string;
  snapshotPath?: string;
  workflowStatePath?: string;
  buildReportPath?: string;
  sourcePath?: string;
  stage?: string;
  outputPath?: string;
  filePath?: string;
  encoding?: string;
  bytes?: number;
  truncated?: boolean;
  startLine?: number;
  startChar?: number;
  nextStartChar?: number | null;
  hash?: string;
  error?: string;
  stderr?: string;
  stdout?: string;
  nextInstruction?: string;
  repairInstruction?: string;
  changedFiles?: Array<Record<string, unknown>>;
  fileContent?: string;
  outputExcerpt?: string;
  raw: unknown;
}

function extractResultContent(content: unknown): ToolResultContent {
  if (!content || typeof content !== "object") return { raw: content };
  const c = content as Record<string, unknown>;
  return {
    success: typeof c.success === "boolean" ? c.success : undefined,
    readyForEdit: typeof c.ready_for_edit === "boolean" ? c.ready_for_edit : undefined,
    workflowId: typeof c.workflow_id === "string" ? c.workflow_id : undefined,
    ecodeDir: typeof c.ecode_dir === "string" ? c.ecode_dir : undefined,
    snapshotPath: typeof c.snapshot_path === "string" ? c.snapshot_path : undefined,
    workflowStatePath: typeof c.workflow_state_path === "string" ? c.workflow_state_path : undefined,
    buildReportPath: typeof c.build_report_path === "string" ? c.build_report_path : undefined,
    sourcePath: typeof c.source_path === "string" ? c.source_path : undefined,
    stage: typeof c.stage === "string" ? c.stage : undefined,
    outputPath: typeof c.output_path === "string" ? c.output_path : undefined,
    filePath: typeof c.path === "string" ? c.path : undefined,
    encoding: typeof c.encoding === "string" ? c.encoding : undefined,
    bytes: typeof c.bytes === "number" ? c.bytes : undefined,
    truncated: c.is_partial === true || c.truncated === true || typeof c.excerpt === "string",
    startLine: typeof c.start_line === "number" ? c.start_line : undefined,
    startChar: typeof c.start_char === "number" ? c.start_char : undefined,
    nextStartChar: typeof c.next_start_char === "number" ? c.next_start_char : null,
    hash: typeof c.code_hash === "string" ? c.code_hash : undefined,
    error: typeof c.error === "string" ? c.error : undefined,
    stderr: typeof c.stderr === "string" ? c.stderr : undefined,
    stdout: typeof c.stdout === "string" ? c.stdout : undefined,
    nextInstruction: typeof c.next_instruction === "string" ? c.next_instruction : undefined,
    repairInstruction: typeof c.repair_instruction === "string" ? c.repair_instruction : undefined,
    changedFiles: Array.isArray(c.changed_files)
      ? c.changed_files.filter((item): item is Record<string, unknown> =>
        Boolean(item) && typeof item === "object" && !Array.isArray(item))
      : undefined,
    fileContent: typeof c.content === "string" ? c.content : undefined,
    outputExcerpt: typeof c.output_excerpt === "string" ? c.output_excerpt : typeof c.excerpt === "string" ? c.excerpt : undefined,
    raw: content,
  };
}

function extractToolFailureSummary(rc: ToolResultContent): string | null {
  if (rc.success !== false) return null;
  const text = [rc.error, rc.repairInstruction, rc.stderr, rc.stdout]
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .join("\n");
  if (!text.trim()) return null;

  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const diagnostic = lines.find((line) =>
    /错误\(|编译失败|预检查失败|声明行包含默认值|变量指定格式错误|未生成目标|模块文件不存在|启动 .*失败|超时|异常/.test(line),
  ) ?? lines[0];

  return diagnostic.length > 260 ? `${diagnostic.slice(0, 260)}...` : diagnostic;
}

// ---------------------------------------------------------------------------
// File action buttons — open / reveal / save-as
// ---------------------------------------------------------------------------

function FileActions({ filePath }: { filePath: string }) {
  const handleOpen = async () => {
    try {
      await openPath(filePath);
    } catch (err) {
      toast.error(`打开失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleReveal = async () => {
    try {
      await revealItemInDir(filePath);
    } catch (err) {
      toast.error(`打开目录失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleSaveAs = async () => {
    try {
      const ext = filePath.split(".").pop() ?? "e";
      const name = filePath.split(/[\\/]/).pop() ?? `file.${ext}`;
      const target = await saveDialog({
        defaultPath: name,
        filters: [{ name: "保存为", extensions: [ext] }],
      });
      if (!target) return;
      await copyFile(filePath, target);
      toast.success("文件已保存");
    } catch (err) {
      toast.error(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  return (
    <div className="flex items-center gap-1 mt-1">
      <button
        type="button"
        onClick={handleOpen}
        className="agent-file-btn"
      >
        <File className="h-3 w-3" />
        打开文件
      </button>
      <button
        type="button"
        onClick={handleReveal}
        className="agent-file-btn"
      >
        <FolderOpen className="h-3 w-3" />
        打开目录
      </button>
      <button
        type="button"
        onClick={handleSaveAs}
        className="agent-file-btn"
      >
        <DownloadSimple className="h-3 w-3" />
        另存为
      </button>
    </div>
  );
}

function toolIcon(name: string) {
  if (name === "update_plan") return ListChecks;
  if (/gui/.test(name)) return Layout;
  if (/compile|build|loop/.test(name)) return TerminalWindow;
  if (/save|replace|generate/.test(name)) return PencilSimple;
  if (/search|scan|analyze|inspect|summarize/.test(name)) return MagnifyingGlass;
  return FileText;
}

const ToolCallRow = memo(function ToolCallRow({ call, result, running, active }: { call: ToolCall; result: ToolResult | null; running: boolean; active: boolean }) {
  const [open, setOpen] = useState(false);
  const openPreview = useContext(DocumentPreviewContext);
  const rc = result ? extractResultContent(result.content) : null;
  const failed = Boolean(result && (!result.ok || rc?.success === false));
  const mcpAppResult = result?.content && typeof result.content === "object"
    ? (result.content as Record<string, unknown>).content
    : undefined;
  const state = result ? failed ? "failed" : "done" : running ? active ? "running" : "queued" : "stopped";
  const Icon = toolIcon(call.name);
  const preview = toolPreviewDocument(call, result);
  const summary = formatToolArgs(call.name, call.arguments);
  const error = result?.error ?? (rc && extractToolFailureSummary(rc)) ?? rc?.error;
  const path = rc?.outputPath ?? rc?.filePath ?? rc?.sourcePath;
  const items = call.name === "update_plan" && Array.isArray(call.arguments.items) ? call.arguments.items as NonNullable<AgentTrace["plan"]>["items"] : null;
  return <div className="agent-tool-row" data-state={state}>
    <div className="agent-tool-line">
      <button type="button" className="agent-tool-toggle" aria-expanded={open} aria-label={`${open ? "收起" : "展开"}${toolLabel(call.name)}详情`} onClick={() => setOpen(value => !value)}>
        <span className="agent-tool-leading">{state === "running" ? <CircleNotch size={15} className="animate-spin" /> : <Icon size={15} />}<CaretRight className="agent-tool-chevron" size={13} /></span>
        <span className="agent-tool-title">{toolLabel(call.name)}</span>
      </button>
      {summary && <><span className="agent-tool-separator">·</span>{preview && openPreview
        ? <button type="button" className="agent-tool-file" onClick={() => openPreview(preview)}>{summary}</button>
        : <button type="button" className="agent-tool-summary" onClick={() => setOpen(value => !value)}>{summary}</button>}</>}
      <span className="agent-tool-state">{state === "running" ? "执行中" : state === "queued" ? "等待执行" : state === "failed" ? "失败" : state === "stopped" ? "未完成" : ""}</span>
      {result?.ok && result.mcpApp && Array.isArray(mcpAppResult) && <Suspense fallback={null}><McpAppViewer descriptor={result.mcpApp} call={call} result={result} /></Suspense>}
    </div>
    {failed && <div className="agent-tool-error" role="status">{error || "执行失败，展开查看详情。"}</div>}
    {open && <div className="agent-tool-details">
      {items && <AgentPlanChecklist plan={{ items, updatedAt: 0 }} />}
      {preview && <button type="button" className="agent-preview-link" onClick={() => openPreview?.(preview)}><FileText size={14} />{preview.title}<span>在右侧预览</span></button>}
      {rc?.fileContent && <CodeBlock code={rc.fileContent} language={documentLanguage(rc.filePath ?? "", rc.fileContent)} startLine={rc.startLine} />}
      {rc?.truncated && <p className="text-muted-foreground">当前为文件片段，可在右侧继续读取。</p>}
      {(rc?.stderr || rc?.stdout || error || rc?.repairInstruction) && <pre className="agent-tool-log">{[error, rc?.repairInstruction, rc?.stderr, rc?.stdout, rc?.outputExcerpt].filter(Boolean).join("\n")}</pre>}
      {rc?.changedFiles && <div className="agent-changed-files">{rc.changedFiles.map((file, index) => <div key={index}>{String(file.relativePath ?? file.path ?? "文件")} <span>+{Number(file.addedLines ?? 0)} / −{Number(file.removedLines ?? 0)}</span></div>)}</div>}
      {path && <div className="agent-detail-path">{shortenPath(path)}<FileActions filePath={path} /></div>}
      {[rc?.buildReportPath, rc?.snapshotPath, rc?.workflowStatePath, rc?.ecodeDir].filter((item): item is string => Boolean(item)).map(item => <div className="agent-detail-path" key={item}>{shortenPath(item)}<FileActions filePath={item} /></div>)}
      <ToolDiagnostics call={call} result={result} />
    </div>}
  </div>;
});

function ToolDiagnostics({ call, result }: { call: ToolCall; result: ToolResult | null }) {
  const [open, setOpen] = useState(false);
  return <details className="agent-tool-diagnostics" onToggle={event => setOpen(event.currentTarget.open)}><summary>调用数据</summary>{open && <pre>{JSON.stringify({ tool: call.name, arguments: call.arguments, result: result?.content, error: result?.error }, null, 2)}</pre>}</details>;
}

// ---------------------------------------------------------------------------
// Code diff: before vs after comparison
// ---------------------------------------------------------------------------

// EPL code extraction from trace — for right-side preview panel
// ---------------------------------------------------------------------------

function isLikelyEplContent(content: string, path = ""): boolean {
  const normalized = content.replace(/\r\n/g, "\n").trim();
  if (normalized.length < 10) return false;
  if (documentLanguage(path) === "epl") {
    return true;
  }
  return /^\.版本|^\.支持库|^\.程序集|^\.子程序|^\.全局变量/m.test(normalized);
}

function toolPreviewDocument(call: ToolCall, result: ToolResult | null): PreviewDocument | null {
  if (!result?.ok) return null;
  const rc = extractResultContent(result.content);
  if (rc.success === false) return null;
  const data = (result.content && typeof result.content === "object" ? result.content : {}) as Record<string, unknown>;
  let path = String(rc.filePath ?? call.arguments.file_path ?? call.arguments.path ?? "");
  let code: string | undefined;
  let loadFromDisk = false;
  if (call.name === "read_file") code = rc.fileContent;
  if (call.name === "save_text_file" && typeof call.arguments.content === "string") code = call.arguments.content;
  if (call.name === "generate_efile_from_code" && typeof call.arguments.code === "string") {
    const title = fileName(String(rc.outputPath ?? "生成的代码.e")) + ".txt";
    return { id: `generated:${call.id}`, title, code: call.arguments.code, language: "epl", sourceLabel: "生成" };
  }
  if (call.name === "generate_gui_project" && typeof data.layout_path === "string") {
    path = data.layout_path; loadFromDisk = true;
  }
  if (call.name === "apply_search_replace") {
    path = String(call.arguments.file_path ?? call.arguments.path ?? rc.filePath ?? ""); loadFromDisk = true;
  }
  if (!path || !isTextPath(path) || (code === undefined && !loadFromDisk)) return null;
  return {
    id: path.replaceAll("\\", "/").toLowerCase(), title: fileName(path), path, code: code ?? "",
    language: documentLanguage(path, code), sourceLabel: call.name === "read_file" ? "读取" : "修改",
    partial: rc.truncated, startLine: rc.startLine, startChar: rc.startChar,
    nextStartChar: rc.nextStartChar, hash: rc.hash, loadFromDisk,
    revision: call.id,
  };
}

const previewItemsByTrace = new WeakMap<AgentTrace, PreviewDocument[]>();

function extractEplPreviewItems(trace: AgentTrace | null): PreviewDocument[] {
  if (!trace) return [];
  const cached = previewItemsByTrace.get(trace);
  if (cached) return cached;
  const files = new Map<string, PreviewDocument>();
  for (const step of trace.steps) for (const call of step.toolCalls) {
    const document = toolPreviewDocument(call, step.toolResults.find(result => result.toolCallId === call.id) ?? null);
    if (document) files.set(document.id, document);
  }
  const items = [...files.values()];
  previewItemsByTrace.set(trace, items);
  return items;
}

function shortenPath(fullPath: string): string {
  const parts = fullPath.split(/[\\/]/);
  if (parts.length <= 3) return fullPath;
  return "…/" + parts.slice(-3).join("/");
}
