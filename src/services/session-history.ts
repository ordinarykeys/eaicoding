import { invoke } from '@tauri-apps/api/core';
import type { ChatImage, ChatSession } from '@/types/llm';

export interface HistoryDraft { text: string; files: string[]; images: ChatImage[] }
export interface HistorySession extends ChatSession { historyDraft?: HistoryDraft }
export interface HistoryContext { workspaceRoot: string; sessionId: string; checkpointId: string; broadChanges?: boolean }
export interface HistoryRestore { session: HistorySession; checkpointId: string; restoredFiles: number; deletedFiles: number }
export interface PendingHistoryRestore extends HistoryContext { session: HistorySession }
const interrupted = new Map<string, Set<string>>();
export function hasInterruptedHistory(sessionId: string, checkpointIds: string[]): boolean {
  const ids = interrupted.get(sessionId); return checkpointIds.some(id => ids?.has(id));
}
const active = new Map<string, HistoryContext>();
let mutationQueue: Promise<unknown> = Promise.resolve();
let historyRevision = 0;
const listeners = new Set<() => void>();
export function subscribeHistoryChanges(listener: () => void): () => void { listeners.add(listener); return () => { listeners.delete(listener); }; }
function changed(): void { historyRevision++; for (const listener of listeners) listener(); }

// A checkpoint, a write and its receipt must stay in the same order across sessions.
export function serializeHistory<T>(action: () => Promise<T>): Promise<T> {
  const pending = mutationQueue.catch(() => {}).then(action);
  mutationQueue = pending.then(() => {}, () => {});
  return pending;
}
export function getHistoryContext(sessionId: string): HistoryContext | undefined { return active.get(sessionId); }
export function historyVersion(): number { return historyRevision; }

/** Delete this Session's checkpoints across every workspace after its tools have stopped. */
export async function deleteSessionHistory(sessionId: string): Promise<void> {
  if (!sessionId) throw new Error('删除历史需要会话标识');
  await serializeHistory(async () => {
    if ([...scopeHistory.values()].some(context => context.sessionId === sessionId)) {
      throw new Error('后台工具尚未清理，暂时不能删除会话，请等待当前任务结束后重试。');
    }
    await invoke('session_history_delete', { request: { sessionId } });
    active.delete(sessionId);
    interrupted.delete(sessionId);
    changed();
  });
}

/** Remove all app-local history files owned by a workspace after its sessions are deleted. */
export async function deleteWorkspaceHistory(workspaceRoot: string, sessionIds: string[]): Promise<void> {
  if (!workspaceRoot.trim()) throw new Error('删除工作区历史需要有效的工作区路径');
  await serializeHistory(async () => {
    assertWorkspaceHistoryIdle(workspaceRoot, sessionIds);
    await invoke('session_history_delete_workspace', { request: { workspaceRoot, sessionIds } });
    for (const sessionId of sessionIds) {
      active.delete(sessionId);
      interrupted.delete(sessionId);
    }
    changed();
  });
}

/** Check every session and native history repository before deleting any workspace data. */
export async function preflightWorkspaceHistoryDeletion(workspaceRoot: string, sessionIds: string[]): Promise<void> {
  if (!workspaceRoot.trim()) throw new Error('删除工作区历史需要有效的工作区路径');
  await serializeHistory(async () => {
    assertWorkspaceHistoryIdle(workspaceRoot, sessionIds);
    await invoke('session_history_preflight_workspace_delete', { request: { workspaceRoot, sessionIds } });
  });
}

function assertWorkspaceHistoryIdle(workspaceRoot: string, sessionIds: string[]): void {
  const root = historyPath(workspaceRoot);
  // The caller holds idle-session locks. A sealed checkpoint stays active until deletion.
  const idleSessions = new Set(sessionIds);
  if ([...active.values()].some(context => !idleSessions.has(context.sessionId) && historyPath(context.workspaceRoot) === root)
    || [...scopeHistory.values()].some(context => historyPath(context.workspaceRoot) === root
      || idleSessions.has(context.sessionId))) {
    throw new Error('工作区仍有未完成的文件操作，请等待结束后重试删除。');
  }
}

export async function captureSessionCheckpoint(session: ChatSession | (() => ChatSession), workspaceRoot: string, messageId: string, draft?: HistoryDraft): Promise<HistoryContext> {
  const stableDraft = draft && structuredClone(draft);
  return serializeHistory(async () => {
    const current = typeof session === 'function' ? session() : session;
    if ([...scopeHistory.values()].some(value => value.sessionId === current.id)) throw new Error('后台工具尚未清理，暂时不能创建新的会话检查点，请等待当前任务结束。');
    const snapshot: HistorySession = structuredClone(stableDraft ? { ...current, historyDraft: stableDraft } : current);
    const previous = active.get(current.id);
    if (previous) await invoke('session_history_seal', { request: { ...previous, session: snapshot } });
    const result = await invoke<{ checkpointId: string }>('session_history_checkpoint', { request: { workspaceRoot, sessionId: current.id, messageId, session: snapshot } });
    if (!result || typeof result.checkpointId !== 'string' || !result.checkpointId) throw new Error('会话历史未保存，消息尚未发送。请检查 Git 和应用数据目录后重试。');
    const context = { workspaceRoot, sessionId: current.id, checkpointId: result.checkpointId };
    active.set(current.id, context);
    changed();
    return context;
  });
}

export async function sealSessionHistory(session: ChatSession): Promise<void> {
  const snapshot = structuredClone(session);
  await serializeHistory(async () => {
    const context = active.get(session.id);
    if (!context) return;
    await invoke('session_history_seal', { request: { ...context, session: snapshot } });
    changed();
  });
}

export async function withHistoryOperation<T>(sessionId: string | null | undefined, operationId: string, paths: string[], action: () => Promise<T>, onPrepared?: (context: HistoryContext) => void, signal?: AbortSignal): Promise<T> {
  if (!sessionId || !active.has(sessionId)) return action();
  return serializeHistory(async () => {
    const context = active.get(sessionId);
    if (!context) return action();
    signal?.throwIfAborted();
    const targets = uncoveredHistoryPaths(context, paths);
    if (paths.length && !targets.length) return action();
    await invoke('session_history_prepare', { request: { ...context, operationId, paths: targets } });
    let dispatched = false;
    try {
      signal?.throwIfAborted(); dispatched = true;
      context.broadChanges = true; onPrepared?.(context);
      return await action();
    }
    finally {
      // Completion is uncancelled: a cancelled tool may already have changed bytes.
      await invoke(dispatched ? 'session_history_complete' : 'session_history_cancel_operation', { request: { ...context, operationId } });
      changed();
    }
  });
}

const scopeHistory = new Map<string, HistoryContext & { operationId: string }>();
/** A background command can keep writing after its start tool has returned. */
export async function prepareScopeHistory(scopeId: string, sessionId: string | null, workspaceRoot: string | undefined, signal?: AbortSignal, onPrepared?: (context: HistoryContext) => void): Promise<void> {
  if (!sessionId || !workspaceRoot || !active.has(sessionId)) return;
  await serializeHistory(async () => {
    if (scopeHistory.has(scopeId)) return;
    const context = active.get(sessionId);
    if (!context) return;
    signal?.throwIfAborted();
    const existing = [...scopeHistory.values()].find(value => value.sessionId === sessionId && value.checkpointId === context.checkpointId && historyPath(value.workspaceRoot) === historyPath(workspaceRoot));
    if (existing) { scopeHistory.set(scopeId, existing); return; }
    const request = { ...context, operationId: crypto.randomUUID() };
    await invoke('session_history_prepare', { request: { ...request, paths: [workspaceRoot] } });
    scopeHistory.set(scopeId, request);
    context.broadChanges = true; onPrepared?.(context); changed();
  });
}
/** Called only after all processes owned by this run have stopped. */
export async function completeScopeHistory(scopeId: string): Promise<void> {
  await serializeHistory(async () => {
    const request = scopeHistory.get(scopeId);
    if (!request) return;
    if ([...scopeHistory.entries()].some(([id, value]) => id !== scopeId && value === request)) { scopeHistory.delete(scopeId); return; }
    await invoke('session_history_complete', { request });
    scopeHistory.delete(scopeId); changed();
  });
}

function historyPath(path: string): string {
  const parts: string[] = [];
  for (const part of path.replaceAll(String.fromCharCode(92), '/').split('/')) {
    if (!part || part === '.') continue;
    if (part === '..' && parts.length) parts.pop();
    else parts.push(part);
  }
  return parts.join('/').toLowerCase();
}
function uncoveredHistoryPaths(context: HistoryContext, paths: string[]): string[] {
  const roots = [...scopeHistory.values()].filter(value => value.sessionId === context.sessionId && value.checkpointId === context.checkpointId).map(value => historyPath(value.workspaceRoot));
  return paths.filter(path => { const target = historyPath(path); return !roots.some(root => target === root || target.startsWith(root + '/')); });
}

export async function restoreSessionHistory(context: HistoryContext): Promise<HistoryRestore> {
  return serializeHistory(async () => {
    const result = await invoke<HistoryRestore>('session_history_restore', { request: { ...context, allowInterrupted: true } });
    if (!result?.session || result.session.id !== context.sessionId || !Array.isArray(result.session.messages)) throw new Error('回退记录与当前会话不匹配，请保留现场后重试。');
    active.delete(context.sessionId);
    changed();
    return result;
  });
}

export async function loadHistoryRoots(): Promise<{ sessions: unknown[]; complete: boolean }> {
  const result = await invoke<{ sessions: unknown[]; complete: boolean }>('session_history_roots');
  return result && Array.isArray(result.sessions) ? result : { sessions: [], complete: false };
}

export async function loadPendingHistoryRestores(): Promise<PendingHistoryRestore[]> {
  const recovered = await invoke<{ complete: boolean; interruptedCheckpoints: HistoryContext[] }>('session_history_recover_pending');
  if (!recovered?.complete || !Array.isArray(recovered.interruptedCheckpoints)) throw new Error('中断文件操作尚未核对完成，已暂停发送。请保留现场后重试恢复。');
  interrupted.clear();
  for (const context of recovered.interruptedCheckpoints) {
    const ids = interrupted.get(context.sessionId) ?? new Set<string>(); ids.add(context.checkpointId); interrupted.set(context.sessionId, ids);
  }
  const result = await invoke<{ restores: PendingHistoryRestore[]; complete: boolean }>('session_history_pending_restores');
  if (!result?.complete || !Array.isArray(result.restores)) throw new Error('会话回退记录读取不完整，已暂停发送。请检查应用数据后重试恢复。');
  return result.restores;
}
export async function acknowledgeHistoryRestore(context: HistoryContext): Promise<void> {
  await invoke('session_history_ack_restore', { request: context });
  changed();
}
export function settledHistorySession(snapshot: HistorySession): ChatSession {
  const { historyDraft: _draft, ...session } = snapshot;
  return { ...session, messages: session.messages.map(message => ({ ...message, isStreaming: false, activeToolCallId: undefined,
    agentTrace: message.agentTrace?.subagents ? { ...message.agentTrace, subagents: message.agentTrace.subagents.map(agent => agent.status === 'running'
      ? { ...agent, status: 'aborted' as const, currentStatus: undefined, result: '回退前的子任务已停止，未自动重放。请检查文件现状后重新委派。' } : agent) } : message.agentTrace,
  })) };
}

const historySignals = new WeakMap<AbortSignal, string>();
export function bindHistorySignal(signal: AbortSignal, sessionId: string | null | undefined): () => void {
  if (sessionId) historySignals.set(signal, sessionId);
  return () => { historySignals.delete(signal); };
}
const NATIVE_MUTATIONS = new Set(['write_text_file', 'apply_text_patch_for_agent', 'apply_batch_edit_for_agent', 'edit_window_controls_for_agent', 'export_efile_to_ecode', 'generate_efile_from_ecode', 'generate_efile_from_code', 'generate_gui_project', 'compile_efile', 'snapshot_project', 'restore_project_snapshot']);

function snapshotWritePaths(command: string, args: Record<string, unknown>): string[] {
  const request = args.request as Record<string, unknown> | undefined;
  if (!request || typeof request !== 'object') throw new Error('history_snapshot_request_invalid');
  if (command === 'snapshot_project') {
    const path = request.snapshotPath ?? request.snapshot_path;
    return typeof path === 'string' && path ? [path] : [];
  }
  const project = request.projectDir ?? request.project_dir;
  const expected = request.expectedCurrentHashes ?? request.expected_current_hashes;
  if (typeof project !== 'string' || !Array.isArray(expected)) throw new Error('history_snapshot_restore_paths_required');
  return expected.map(item => {
    const relative = item?.relativePath ?? item?.relative_path;
    if (typeof relative !== 'string' || !relative || relative.includes(':') || relative.startsWith('/') || relative.startsWith(String.fromCharCode(92)) || relative.replaceAll(String.fromCharCode(92), '/').split('/').includes('..')) throw new Error('history_snapshot_restore_path_invalid');
    return project + '/' + relative;
  });
}

export function invokeHistoryNative<T>(command: string, args: Record<string, unknown>, signal: AbortSignal | undefined, action: (resolved: Record<string, unknown>, protectedWrite?: boolean) => Promise<T>): Promise<T> {
  const sessionId = signal && historySignals.get(signal);
  if (!sessionId || !active.has(sessionId) || !NATIVE_MUTATIONS.has(command)) return action(args);
  return serializeHistory(async () => {
    const context = active.get(sessionId);
    if (!context) return action(args);
    signal?.throwIfAborted();
    const resolved = command === 'apply_batch_edit_for_agent'
      ? { args, paths: batchWritePaths(args) }
      : ['snapshot_project', 'restore_project_snapshot'].includes(command)
      ? { args, paths: snapshotWritePaths(command, args) }
      : ['write_text_file', 'apply_text_patch_for_agent'].includes(command)
      ? { args, paths: typeof args.filePath === 'string' ? [args.filePath] : [] }
      : await invoke<{ args: Record<string, unknown>; paths: string[] }>('session_history_native_paths', { request: { command, args, workspaceRoot: context.workspaceRoot } });
    if (!resolved || !resolved.args || !Array.isArray(resolved.paths)) throw new Error('无法确认本次文件写入范围，已停止执行以保留现场。');
    signal?.throwIfAborted();
    const targets = uncoveredHistoryPaths(context, resolved.paths);
    if (resolved.paths.length && !targets.length) return action(resolved.args, true);
    const request = { ...context, operationId: crypto.randomUUID(), paths: targets };
    let prepared = false;
    let definitelyUnchanged = false;
    let dispatched = false;
    // Finish a protected file operation before recording its final bytes, even if
    // the model run is stopped. The native tools retain their own finite timeouts.
    try {
      await invoke('session_history_prepare', { request });
      prepared = true;
      signal?.throwIfAborted(); dispatched = true;
      return await action(resolved.args, true);
    }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      definitelyUnchanged = !dispatched
        || /^(?:原生权限作用域已失效|原生调用权限已失效|权限已改变，原调用许可失效|只读模式禁止原生写入、导出和编译|本次原生构建或外部操作需要用户批准|写入目标与批准调用不匹配|写入内容与批准调用不匹配|本次写入超出工作区，需要用户批准|权限调用需要绝对文件路径|调用许可未授权原生命令：)/.test(message)
        || ['write_text_file', 'apply_text_patch_for_agent'].includes(command)
          && /^(?:conflict:|expected_hash_required:|not_found:|源码已变化|SEARCH|匹配|缺少)/.test(message);
      throw error;
    } finally {
      if (prepared) {
        await invoke(definitelyUnchanged ? 'session_history_cancel_operation' : 'session_history_complete', { request });
        changed();
      }
    }
  });
}

function batchWritePaths(args: Record<string, unknown>): string[] {
  if (!Array.isArray(args.edits) || !args.edits.length) throw new Error('history_batch_edits_required');
  const paths: string[] = [];
  for (const edit of args.edits) {
    if (!edit || typeof edit !== 'object' || typeof edit.path !== 'string') throw new Error('history_batch_path_invalid');
    paths.push(edit.path);
    if (edit.operation === 'move') {
      if (typeof edit.destination !== 'string') throw new Error('history_batch_destination_required');
      paths.push(edit.destination);
    }
  }
  return paths;
}
