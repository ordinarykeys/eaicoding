import {
  getToolUiResourceUri,
  isToolVisibilityAppOnly,
  isToolVisibilityModelOnly,
  RESOURCE_MIME_TYPE,
} from '@modelcontextprotocol/ext-apps/app-bridge';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';

export interface McpAppDescriptor {
  serverId: string;
  toolName: string;
  resourceUri: string;
}

export interface McpAppResource {
  html: string;
  meta: Record<string, unknown>;
}

export function mcpAppDescriptor(serverId: string, tool: { name?: unknown; _meta?: unknown }): McpAppDescriptor | undefined {
  let resourceUri: string | undefined;
  try {
    resourceUri = getToolUiResourceUri(tool as Partial<Tool>);
  } catch {
    return undefined;
  }
  const toolName = typeof tool.name === 'string' ? tool.name : '';
  if (!resourceUri || !toolName || isToolVisibilityAppOnly(tool as Partial<Tool>)) return undefined;
  return { serverId, toolName, resourceUri };
}

export function isMcpAppOnlyTool(tool: { _meta?: unknown }): boolean {
  return isToolVisibilityAppOnly(tool as Partial<Tool>);
}

export function mcpToolsVisibleToModel<T extends { _meta?: unknown }>(tools: T[]): T[] {
  return tools.filter(tool => !isMcpAppOnlyTool(tool));
}

export function isMcpModelOnlyTool(tool: { _meta?: unknown }): boolean {
  return isToolVisibilityModelOnly(tool as Partial<Tool>);
}

export function parseMcpAppResource(value: unknown, expectedUri: string): McpAppResource {
  if (!value || typeof value !== 'object' || !Array.isArray((value as { contents?: unknown }).contents)) {
    throw new Error('MCP 服务器没有返回 UI 资源内容');
  }

  const contents = (value as { contents: unknown[] }).contents;
  const resource = contents.find(item => {
    if (!item || typeof item !== 'object') return false;
    const candidate = item as Record<string, unknown>;
    return candidate.uri === expectedUri
      && candidate.mimeType === RESOURCE_MIME_TYPE
      && typeof candidate.text === 'string';
  }) as Record<string, unknown> | undefined;

  if (!resource) throw new Error(`MCP UI 资源必须使用 ${RESOURCE_MIME_TYPE} MIME 类型`);
  const html = resource.text as string;
  if (!html.trim() || new TextEncoder().encode(html).length > 1024 * 1024) {
    throw new Error('MCP App HTML 为空或超过 1 MiB');
  }

  const metaValue = resource._meta;
  const meta = metaValue && typeof metaValue === 'object'
    ? (metaValue as Record<string, unknown>).ui
    : undefined;
  if (meta !== undefined && (!meta || typeof meta !== 'object' || Array.isArray(meta))) {
    throw new Error('MCP UI 资源元数据格式无效');
  }

  return { html, meta: (meta ?? {}) as Record<string, unknown> };
}

export function assertMcpAppPilotMetadata(meta: Record<string, unknown>): void {
  if (typeof meta.domain === 'string' && meta.domain) {
    throw new Error('当前 MCP App 试点不允许独立 UI 域名');
  }

  const permissions = meta.permissions;
  if (permissions && (typeof permissions !== 'object' || Array.isArray(permissions) || Object.keys(permissions).length > 0)) {
    throw new Error('当前 MCP App 试点不授予摄像头、麦克风、定位或剪贴板权限');
  }

  const csp = meta.csp;
  if (csp === undefined) return;
  if (!csp || typeof csp !== 'object' || Array.isArray(csp)) throw new Error('MCP App CSP 元数据格式无效');
  for (const value of Object.values(csp)) {
    if (!Array.isArray(value)) throw new Error('MCP App CSP 域名列表格式无效');
    if (value.length > 0) throw new Error('当前 MCP App 试点不允许外部网络、资源或嵌套页面');
  }
}
