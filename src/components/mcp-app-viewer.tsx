import { useEffect, useRef, useState } from 'react';
import { WebviewWindow } from '@tauri-apps/api/webviewWindow';
import { CircleNotch } from '@phosphor-icons/react';
import { invoke } from '@tauri-apps/api/core';
import { Button } from './ui/button';
import { useActiveSession } from '@/stores/chat';
import { extensionRequest, getRuntimeSettings, type McpServerConfig } from '@/services/agent/extensions';
import { assertMcpAppPilotMetadata, isMcpModelOnlyTool, mcpAppDescriptor, parseMcpAppResource, type McpAppDescriptor } from '@/services/agent/mcp-apps';
import { getDefaultWorkspace } from '@/services/default-workspace';
import { registerPermissionScope, unregisterPermissionScope } from '@/services/permissions';
import type { ToolCall, ToolResult } from '@/types/llm';

interface McpTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
  _meta?: unknown;
}

interface PendingApp {
  scopeId: string;
  resourceId?: string;
  controller: AbortController;
}

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

function asCallToolResult(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || !Array.isArray((value as { content?: unknown }).content)) {
    throw new Error('当前 MCP 工具结果不能传给交互界面');
  }
  return value as Record<string, unknown>;
}

function listAppTools(tools: McpTool[], server: McpServerConfig): string[] {
  return tools
    .filter(tool => !isMcpModelOnlyTool(tool)
      && tool.readOnly
      && (!server.allowedTools.length || server.allowedTools.includes(tool.name))
      && server.readOnlyTools.includes(tool.name))
    .map(tool => tool.name);
}

export function McpAppViewer({ descriptor, call, result }: { descriptor: McpAppDescriptor; call: ToolCall; result: ToolResult }) {
  const session = useActiveSession();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const pendingRef = useRef<PendingApp | null>(null);
  const currentToolData = useRef({ arguments: call.arguments, result: result.content });
  currentToolData.current = { arguments: call.arguments, result: result.content };

  function releasePending() {
    const app = pendingRef.current;
    if (!app) return;
    pendingRef.current = null;
    app.controller.abort();
    unregisterPermissionScope(app.scopeId);
    void extensionRequest({ operation: 'scope.close', scopeId: app.scopeId }).catch(() => {});
    if (app.resourceId) void invoke('mcp_app_release', { id: app.resourceId }).catch(() => {});
  }

  useEffect(() => () => releasePending(), []);

  async function openApp() {
    if (pendingRef.current) return;
    const app: PendingApp = { scopeId: '', controller: new AbortController() };
    pendingRef.current = app;
    setPending(true);
    setError('');
    setNotice('');
    const isCurrent = () => pendingRef.current === app && !app.controller.signal.aborted;

    try {
      const settings = await getRuntimeSettings();
      const server = settings.mcpServers.find(item => item.id === descriptor.serverId && item.enabled);
      if (!server) throw new Error('MCP 服务器未启用或已移除');
      const workspaceRoot = session?.workspacePath || await getDefaultWorkspace();
      if (!isCurrent()) return;

      app.scopeId = 'mcp_app_' + crypto.randomUUID();
      registerPermissionScope(app.scopeId, session?.id, true);
      await extensionRequest({ operation: 'scope.open', scopeId: app.scopeId, workspaceRoot, readOnly: true, permissionMode: 'read-only' }, app.controller.signal);
      if (!isCurrent()) { releasePending(); return; }

      const listing = await extensionRequest<{ tools: McpTool[] }>({ operation: 'mcp.tools', scopeId: app.scopeId, serverId: server.id }, app.controller.signal);
      const selectedTool = listing.tools.find(item => item.name === descriptor.toolName);
      const selectedApp = selectedTool && mcpAppDescriptor(server.id, selectedTool);
      if (!selectedApp || selectedApp.resourceUri !== descriptor.resourceUri) throw new Error('MCP 工具的 UI 资源已变化，请重新运行工具');

      const read = await extensionRequest({ operation: 'mcp.read', scopeId: app.scopeId, serverId: server.id, uri: descriptor.resourceUri }, app.controller.signal);
      if (!isCurrent()) { releasePending(); return; }
      const resource = parseMcpAppResource(read, descriptor.resourceUri);
      assertMcpAppPilotMetadata(resource.meta);
      const toolResult = asCallToolResult(currentToolData.current.result);

      app.resourceId = crypto.randomUUID();
      const url = await invoke<string>('mcp_app_register', {
        id: app.resourceId,
        html: resource.html,
        resourceMeta: resource.meta,
        scopeId: app.scopeId,
        serverId: server.id,
        allowedTools: listAppTools(listing.tools, server),
        toolInput: { arguments: currentToolData.current.arguments },
        toolResult,
      });
      if (!isCurrent()) {
        void invoke('mcp_app_release', { id: app.resourceId }).catch(() => {});
        releasePending();
        return;
      }

      const windowLabel = 'mcp-app-' + app.resourceId;
      const child = new WebviewWindow(windowLabel, {
        url,
        title: server.name + ' · 工程诊断',
        width: 1040,
        height: 760,
        center: true,
        resizable: true,
      });
      void child.once('tauri://destroyed', () => unregisterPermissionScope(app.scopeId));
      const created = new Promise<void>((resolve, reject) => {
        void child.once('tauri://created', () => resolve());
        void child.once('tauri://error', event => reject(new Error(errorText(event.payload))));
      });
      await created;
      if (!isCurrent()) {
        await child.close().catch(() => {});
        releasePending();
        return;
      }

      pendingRef.current = null;
      setPending(false);
      setNotice('交互视图已在独立窗口打开');
    } catch (cause) {
      if (pendingRef.current !== app) return;
      const message = errorText(cause);
      releasePending();
      setPending(false);
      setError(message);
    }
  }

  return <span className="mcp-app-viewer">
    <Button className="mcp-app-viewer-trigger" size="sm" variant="outline" disabled={pending} onClick={() => void openApp()}>
      {pending && <CircleNotch size={14} className="animate-spin" />}
      {pending ? '正在打开…' : '打开交互视图'}
    </Button>
    {error && <span className="mcp-app-open-error" role="alert">{error}</span>}
    {notice && <span className="mcp-app-open-notice" role="status">{notice}</span>}
  </span>;
}
