/**
 * Permission bundles/presentation adapted from DeepSeek Harness da0d984 (MIT, © 2026 DeepSeek).
 * Sources: packages/interaction/permission-presets and packages/client/ui-permission-presets.
 * EAiCoding has no process sandbox: unconfined operations require a per-call confirmation.
 */
import { invokeTask } from '@/services/tauri-task';
import { useChatStore } from '@/stores/chat';
import { useSettingsStore } from '@/stores/settings';
import type { AgentApprovalRequest } from '@/types/llm';

export type PermissionMode = 'read-only' | 'workspace-write' | 'danger-full-access';
export const PERMISSION_MODES: readonly PermissionMode[] = ['read-only', 'workspace-write', 'danger-full-access'];
export const PERMISSION_OPTIONS: readonly { value: PermissionMode; label: string; description: string }[] = [
  { value: 'read-only', label: '仅可查看', description: '读取和分析文件，禁止修改、导出、编译和命令。' },
  { value: 'workspace-write', label: '工作区权限', description: '工作区内编辑；命令、构建和外部写入需逐次确认。' },
  { value: 'danger-full-access', label: '完全权限', description: '完整文件访问，无额外权限确认；命令开关和白名单仍生效。' },
];
export function isPermissionMode(value: unknown): value is PermissionMode {
  return typeof value === 'string' && PERMISSION_MODES.includes(value as PermissionMode);
}
export function resolveSessionPermissionMode(sessionId?: string | null, fallback?: PermissionMode): PermissionMode {
  const value = sessionId ? useChatStore.getState().sessions.find(session => session.id === sessionId)?.permissionMode : undefined;
  return isPermissionMode(value) ? value : fallback ?? 'danger-full-access';
}
export interface AgentPermissionInvocation { scopeId: string; callId: string }
const permissionSignals = new WeakMap<AbortSignal, AgentPermissionInvocation>();
export function bindPermissionSignal(signal: AbortSignal, permission: AgentPermissionInvocation): () => void {
  permissionSignals.set(signal, permission);
  return () => permissionSignals.delete(signal);
}
export function withAgentPermission(args: Record<string, unknown>, signal?: AbortSignal): Record<string, unknown> {
  const permission = signal && permissionSignals.get(signal);
  return permission ? { ...args, agentPermission: permission } : args;
}
const activeScopes = new Map<string, { sessionId?: string | null; readOnly: boolean }>();
export function registerPermissionScope(scopeId: string, sessionId?: string | null, readOnly = false): void {
  activeScopes.set(scopeId, { sessionId, readOnly });
}
export function unregisterPermissionScope(scopeId: string): void { activeScopes.delete(scopeId); }
export async function setSessionPermissionMode(sessionId: string, mode: PermissionMode): Promise<void> {
  if (!isPermissionMode(mode)) throw new Error('无效权限模式');
  // Close existing native permits before persisting a user switch, including a downgrade mid-tool.
  for (const [scopeId, scope] of activeScopes) if (scope.sessionId === sessionId) {
    await invokeTask('agent_runtime_request', { input: { operation: 'scope.update', scopeId, permissionMode: scope.readOnly ? 'read-only' : mode } });
  }
  useChatStore.getState().updateSession(sessionId, { permissionMode: mode });
}
export function setDefaultPermissionMode(mode: PermissionMode): void {
  if (!isPermissionMode(mode)) throw new Error('无效权限模式');
  useSettingsStore.getState().setDefaultPermissionMode(mode);
}
export interface PermissionApprovalContext {
  permissionMode?: PermissionMode;
  resolvePermissionMode?: () => PermissionMode;
  requestPermissionApproval?: (request: AgentApprovalRequest) => Promise<boolean>;
  readOnly?: boolean;
}
export function effectivePermissionMode(ctx: PermissionApprovalContext): PermissionMode {
  if (ctx.readOnly) return 'read-only';
  const mode = ctx.resolvePermissionMode?.() ?? ctx.permissionMode ?? 'danger-full-access';
  if (!isPermissionMode(mode)) throw new Error('无效权限模式');
  return mode;
}
