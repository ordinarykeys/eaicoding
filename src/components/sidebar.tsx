import {
  Books,
  FolderOpen,
  FolderPlus,
  MagnifyingGlass,
  CaretDown,
  Plus,
  Trash,
  Archive,
  ArrowCounterClockwise,
} from "@phosphor-icons/react";
import { useCallback, useEffect, useRef, useState, useMemo } from "react";
import { Button } from "@/components/ui/button";
import { AccountMenu } from "@/components/account-menu";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useChatStore, workspacePathKey } from "@/stores/chat";
import { archiveSession, unarchiveSession, deleteSessionPermanently, deleteWorkspacePermanently } from "@/services/session-actions";
import { getDefaultWorkspace } from "@/services/default-workspace";
import { getSessionDisplayTitle } from "@/lib/session-title";
import { cn } from "@/lib/utils";

import { open } from "@tauri-apps/plugin-dialog";
import { toast } from "sonner";

interface SidebarProps {
  onOpenSettings: (section: string) => void;
  settingsOpen: boolean;
  onAccountOverlayChange: (open: boolean) => void;
  onClose: () => void;
  width: number;
  onResize: (width: number) => void;
  minWidth: number;
  maxWidth: number;
}

export function Sidebar({ onOpenSettings, settingsOpen, onAccountOverlayChange, width, onResize, minWidth, maxWidth }: SidebarProps) {
  const sessions = useChatStore((s) => s.sessions);
  const workspaces = useChatStore((s) => s.workspaces);
  const activeSessionId = useChatStore((s) => s.activeSessionId);
  const createSession = useChatStore((s) => s.createSession);
  const setActiveSession = useChatStore((s) => s.setActiveSession);
  const dragging = useRef(false);
  const deleting = useRef(false);
  const deletingWorkspace = useRef(false);
  const cancelDeleteButton = useRef<HTMLButtonElement>(null);
  const cancelWorkspaceDeleteButton = useRef<HTMLButtonElement>(null);
  const [query, setQuery] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; title: string } | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const [workspaceDeleteTarget, setWorkspaceDeleteTarget] = useState<{ path: string; name: string } | null>(null);
  const [defaultWorkspace, setDefaultWorkspace] = useState("");
  const [workspaceDeleteBusy, setWorkspaceDeleteBusy] = useState(false);
  const [workspaceDeleteError, setWorkspaceDeleteError] = useState("");
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const archivedCount = sessions.filter(session => session.archivedAt !== undefined).length;
  const workspaceDeleteSessionCount = workspaceDeleteTarget
    ? sessions.filter(session => {
      const effectiveWorkspace = session.workspacePath ?? defaultWorkspace;
      return Boolean(effectiveWorkspace) && workspacePathKey(effectiveWorkspace) === workspacePathKey(workspaceDeleteTarget.path);
    }).length
    : 0;
  const groups = useMemo(() => {
    const grouped = new Map<string, typeof sessions>();
    const needle = query.trim().toLowerCase();
    if (!showArchived) {
      for (const path of workspaces) {
        if (!needle || path.toLowerCase().includes(needle)) grouped.set(path, []);
      }
    }
    for (const session of sessions) {
      if ((session.archivedAt !== undefined) !== showArchived) continue;
      if (needle && !`${getSessionDisplayTitle(session)} ${session.workspacePath ?? ""}`.toLowerCase().includes(needle)) continue;
      const key = session.workspacePath ?? "";
      grouped.set(key, [...(grouped.get(key) ?? []), session]);
    }
    return [...grouped];
  }, [sessions, workspaces, query, showArchived]);
  const chooseWorkspace = async () => {
    try {
      const selected = await open({ directory: true, multiple: false, title: "选择新任务的工作区" });
      if (typeof selected !== "string") return;
      handleNewInWorkspace(selected);
    } catch (error) { toast.error(String(error)); }
  };

  const handleNew = () => {
    const workspace = sessions.find(session => session.id === activeSessionId)?.workspacePath;
    try {
      const id = createSession(undefined, workspace);
      setShowArchived(false);
      setActiveSession(id);
    } catch (error) { toast.error(error instanceof Error ? error.message : String(error)); }
  };

  const handleNewInWorkspace = (workspace: string) => {
    try { createSession(undefined, workspace); }
    catch (error) { toast.error(error instanceof Error ? error.message : String(error)); return; }
    setShowArchived(false);
    setCollapsed(previous => {
      if (!previous.has(workspace)) return previous;
      const next = new Set(previous);
      next.delete(workspace);
      return next;
    });
  };

  const openWorkspaceDelete = async (path: string, name: string) => {
    try {
      setDefaultWorkspace(await getDefaultWorkspace());
      setWorkspaceDeleteError("");
      setWorkspaceDeleteTarget({ path, name });
    } catch (error) { toast.error(error instanceof Error ? error.message : String(error)); }
  };

  useEffect(() => {
    void getDefaultWorkspace().then(setDefaultWorkspace).catch(error => toast.error(`读取默认工作区失败：${String(error)}`));
  }, []);

  const handleArchive = async (id: string) => {
    try {
      await archiveSession(id);
      toast.success("会话已归档", { action: { label: "撤销", onClick: () => { void handleUnarchive(id); } } });
    } catch (error) { toast.error(error instanceof Error ? error.message : String(error)); }
  };
  const handleUnarchive = async (id: string) => {
    try { await unarchiveSession(id); toast.success("会话已恢复到工作区"); }
    catch (error) { toast.error(error instanceof Error ? error.message : String(error)); }
  };
  const confirmDelete = async () => {
    if (!deleteTarget || deleting.current) return;
    deleting.current = true; setDeleteBusy(true); setDeleteError("");
    try {
      await deleteSessionPermanently(deleteTarget.id);
      setDeleteTarget(null); toast.success("会话已删除");
    } catch (error) { setDeleteError(error instanceof Error ? error.message : String(error)); }
    finally { deleting.current = false; setDeleteBusy(false); }
  };
  const closeDelete = () => { if (!deleting.current) { setDeleteTarget(null); setDeleteError(""); } };
  const confirmDeleteWorkspace = async () => {
    if (!workspaceDeleteTarget || deletingWorkspace.current) return;
    deletingWorkspace.current = true; setWorkspaceDeleteBusy(true); setWorkspaceDeleteError("");
    try {
      await deleteWorkspacePermanently(workspaceDeleteTarget.path);
      setWorkspaceDeleteTarget(null); toast.success("工作区及其数据已删除");
    } catch (error) { setWorkspaceDeleteError(error instanceof Error ? error.message : String(error)); }
    finally { deletingWorkspace.current = false; setWorkspaceDeleteBusy(false); }
  };
  const closeWorkspaceDelete = () => { if (!deletingWorkspace.current) { setWorkspaceDeleteTarget(null); setWorkspaceDeleteError(""); } };

  const handleDragStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    dragging.current = true;
    const startX = e.clientX;
    const startWidth = width;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    const onMove = (ev: MouseEvent) => {
      if (!dragging.current) return;
      const newWidth = Math.min(maxWidth, Math.max(minWidth, startWidth + ev.clientX - startX));
      onResize(newWidth);
    };
    const onUp = () => {
      dragging.current = false;
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  }, [width, onResize, minWidth, maxWidth]);

  return (

      <aside className="claude-sidebar text-sidebar-foreground" style={{ width }}>
        <div className="sidebar-brand"><img src="/icon.ico" alt="" draggable={false} /><span>EAiCoding</span></div>
        <div className="sidebar-new-task"><Button variant="ghost" onClick={handleNew}><Plus size={16} />新建任务</Button></div>

        <div className="sidebar-quick-actions"><button type="button" onClick={() => onOpenSettings("knowledge")}><Books size={16} />模块库</button></div>
        <div className="sidebar-workspace-heading"><span>工作区</span><button type="button" aria-label="选择工作区新建任务" onClick={() => void chooseWorkspace()}><FolderPlus size={15} /></button></div>
        <div className="sidebar-session-filters" aria-label="会话筛选">
          <button type="button" aria-pressed={!showArchived} onClick={() => setShowArchived(false)}>当前会话</button>
          <button type="button" aria-pressed={showArchived} onClick={() => setShowArchived(true)}><Archive size={13} />已归档{archivedCount > 0 && <small>{archivedCount}</small>}</button>
        </div>
        <label className="sidebar-task-search"><MagnifyingGlass size={14} /><input aria-label="搜索任务" placeholder="搜索任务或工作区…" value={query} onChange={event => setQuery(event.target.value)} /></label>

        <ScrollArea className="flex-1 px-2 py-1">
          {groups.length === 0 && (
            <p className="px-3 py-3 text-xs leading-5 text-muted-foreground">
              {query.trim() ? "没有匹配的任务或工作区" : showArchived ? "暂无归档会话" : "暂无编程任务"}
            </p>
          )}
          <div className="space-y-0.5">
            {groups.map(([workspace, grouped]) => {
            const workspaceName = workspace.split(/[\\/]/).pop() || "默认工作区";
            return <section key={workspace} className="sidebar-workspace-group" data-workspace-path={workspace}>
              <div className="sidebar-workspace-row">
                <button type="button" className="sidebar-group-toggle" aria-expanded={!collapsed.has(workspace)} onClick={() => setCollapsed(previous => { const next = new Set(previous); if (next.has(workspace)) next.delete(workspace); else next.add(workspace); return next; })}><CaretDown size={11} style={{ transform: collapsed.has(workspace) ? "rotate(-90deg)" : undefined }} /><FolderOpen size={14} /><span>{workspaceName}</span><small>{grouped.length}</small></button>
                {!showArchived && <button type="button" className="sidebar-workspace-add" aria-label={`在 ${workspaceName} 中新建任务`} onClick={() => handleNewInWorkspace(workspace)}><Plus size={13} /></button>}
                {!showArchived && !!workspace && <Button type="button" variant="ghost" size="icon" className="sidebar-workspace-add sidebar-workspace-delete text-destructive hover:text-destructive" aria-label={`删除工作区 ${workspaceName}`} onClick={() => void openWorkspaceDelete(workspace, workspaceName)}><Trash size={13} /></Button>}
              </div>
              {!collapsed.has(workspace) && grouped.length === 0 && <p className="sidebar-workspace-empty">暂无任务，点击 + 新建</p>}
              {!collapsed.has(workspace) && grouped.map((session) => {
              const displayTitle = getSessionDisplayTitle(session);
              return (
              <div
                key={session.id}
                data-session-id={session.id}
                className={cn(
                  "sidebar-session-row group",
                  activeSessionId === session.id
                    ? "bg-sidebar-accent text-sidebar-accent-foreground"
                    : "text-sidebar-foreground/80",
                )}
              >
                <button type="button" className="sidebar-session-open" disabled={showArchived} onClick={() => setActiveSession(session.id)}>
                  {displayTitle}
                </button>
                <Button
                  type="button" variant="ghost" size="icon"
                  className="sidebar-session-action"
                  aria-label={`${showArchived ? "恢复" : "归档"}会话 ${displayTitle}`}
                  onClick={() => { void (showArchived ? handleUnarchive(session.id) : handleArchive(session.id)); }}
                >
                  {showArchived ? <ArrowCounterClockwise size={13} /> : <Archive size={13} />}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="sidebar-session-action sidebar-session-delete"
                  aria-label={`删除会话 ${displayTitle}`}
                  onClick={() => { setDeleteError(""); setDeleteTarget({ id: session.id, title: displayTitle }); }}
                >
                  <Trash className="h-3 w-3" />
                </Button>
              </div>
              );
            })}</section>;
            })}
          </div>
        </ScrollArea>
        <Dialog open={deleteTarget !== null} onOpenChange={next => { if (!next) closeDelete(); }}>
          <DialogContent
            aria-busy={deleteBusy}
            onOpenAutoFocus={event => { event.preventDefault(); cancelDeleteButton.current?.focus(); }}
            onEscapeKeyDown={event => { if (deleting.current) event.preventDefault(); }}
            onInteractOutside={event => { if (deleting.current) event.preventDefault(); }}
          >
            <DialogHeader>
              <DialogTitle>删除会话？</DialogTitle>
              <DialogDescription>将永久删除“{deleteTarget?.title}”及其回退历史，无法恢复。工作区和项目文件会保留；如需日后继续，请使用归档。</DialogDescription>
            </DialogHeader>
            {deleteError && <p role="alert" className="text-sm text-destructive">{deleteError}</p>}
            <DialogFooter>
              <Button ref={cancelDeleteButton} type="button" variant="outline" disabled={deleteBusy} onClick={closeDelete}>取消</Button>
              <Button type="button" variant="destructive" disabled={deleteBusy} onClick={() => void confirmDelete()}>{deleteBusy ? "正在删除…" : "确认删除"}</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
        <Dialog open={workspaceDeleteTarget !== null} onOpenChange={next => { if (!next) closeWorkspaceDelete(); }}>
          <DialogContent
            aria-busy={workspaceDeleteBusy}
            onOpenAutoFocus={event => { event.preventDefault(); cancelWorkspaceDeleteButton.current?.focus(); }}
            onEscapeKeyDown={event => { if (deletingWorkspace.current) event.preventDefault(); }}
            onInteractOutside={event => { if (deletingWorkspace.current) event.preventDefault(); }}
          >
            <DialogHeader>
              <DialogTitle>删除工作区？</DialogTitle>
              <DialogDescription>将永久删除“{workspaceDeleteTarget?.name}”中的 {workspaceDeleteSessionCount} 个会话、回退历史及应用数据目录中对应的工作区数据。工作区文件夹和项目文件会保留，此操作无法撤销。</DialogDescription>
            </DialogHeader>
            {workspaceDeleteError && <p role="alert" className="text-sm text-destructive">{workspaceDeleteError}</p>}
            <DialogFooter>
              <Button ref={cancelWorkspaceDeleteButton} type="button" variant="outline" disabled={workspaceDeleteBusy} onClick={closeWorkspaceDelete}>取消</Button>
              <Button type="button" variant="destructive" disabled={workspaceDeleteBusy} onClick={() => void confirmDeleteWorkspace()}>{workspaceDeleteBusy ? "正在删除…" : "确认删除工作区"}</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        <div className="px-2 py-2">
          <AccountMenu onSettings={() => onOpenSettings("account")} settingsOpen={settingsOpen} onOverlayChange={onAccountOverlayChange} />
        </div>
        <div
          className="sidebar-resize-handle"
          onMouseDown={handleDragStart}
        />
      </aside>

  );
}
