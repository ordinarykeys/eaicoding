import type { McpServerConfig } from '@/services/agent/extensions';

export interface McpImportResult {
  servers: McpServerConfig[];
  added: number;
  updated: number;
  skipped: string[];
  importedIds: string[];
}

// agent_runtime_settings masks every env/header value before it reaches the UI.
// A pasted mask carries no secret and would fail the save-time merge.
const MASKED_SECRET = '\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.flatMap(item => (typeof item === 'string' && item.trim() ? [item.trim()] : [])) : [];
function secrets(value: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  if (isRecord(value)) {
    for (const [key, member] of Object.entries(value)) {
      if (typeof member === 'string' && member !== MASKED_SECRET) result[key] = member;
    }
  }
  return result;
}
const slug = (value: string): string =>
  value.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'server';
function uniqueId(base: string, used: Set<string>): string {
  let id = base;
  for (let index = 2; used.has(id); index++) id = base + '-' + index;
  used.add(id);
  return id;
}

function toServer(name: string, raw: Record<string, unknown>, used: Set<string>): McpServerConfig | null {
  const command = text(raw.command);
  const url = text(raw.url ?? raw.serverUrl ?? raw.endpoint);
  const declared = text(raw.type ?? raw.transport).toLowerCase();
  const http = ['http', 'streamable-http', 'streamablehttp', 'sse'].includes(declared) || (!command && !!url);
  if (http ? !url : !command) return null;
  return {
    id: uniqueId(slug(text(raw.id) || name), used),
    name: text(raw.name) || name,
    enabled: raw.enabled !== false && raw.disabled !== true,
    transport: http ? 'http' : 'stdio',
    command: http ? '' : command,
    args: strings(raw.args),
    cwd: text(raw.cwd),
    env: secrets(raw.env),
    url: http ? url : '',
    headers: secrets(raw.headers),
    allowedTools: strings(raw.allowedTools ?? raw.allowed_tools),
    readOnlyTools: strings(raw.readOnlyTools ?? raw.readOnly_tools),
  };
}

type Entry = [string, Record<string, unknown>];
function entries(input: unknown): Entry[] {
  if (Array.isArray(input)) {
    return input.flatMap((item, index) => (isRecord(item) ? [[text(item.name) || 'server-' + (index + 1), item] as Entry] : []));
  }
  if (!isRecord(input)) return [];
  for (const key of ['mcpServers', 'servers']) {
    const map = input[key];
    if (isRecord(map)) return Object.entries(map).flatMap(([name, value]) => (isRecord(value) ? [[name, value] as Entry] : []));
  }
  if (['command', 'url', 'serverUrl', 'type'].some(key => key in input)) return [[text(input.name) || 'server', input]];
  const values = Object.entries(input);
  return values.every(([, value]) => isRecord(value)) ? (values as Entry[]) : [];
}

// Accepts Claude Desktop/Cursor {"mcpServers": {...}}, VS Code {"servers": {...}},
// a single server object or an array. Same-name servers are updated in place so
// re-importing a config does not duplicate entries or drop masked secrets.
export function importMcpServers(source: string, current: McpServerConfig[]): McpImportResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    throw new Error('JSON 解析失败：请检查括号、引号和末尾逗号。');
  }
  const found = entries(parsed);
  if (!found.length) throw new Error('没有识别到 MCP 服务器：支持 {"mcpServers": {...}}、{"servers": {...}} 或单个服务器对象。');
  const servers = [...current];
  const used = new Set(servers.map(server => server.id));
  const result: McpImportResult = { servers, added: 0, updated: 0, skipped: [], importedIds: [] };
  for (const [name, raw] of found) {
    const server = toServer(name, raw, used);
    if (!server) {
      result.skipped.push(name);
      continue;
    }
    const at = servers.findIndex(item => item.name.trim().toLowerCase() === server.name.trim().toLowerCase());
    if (at < 0) {
      servers.push(server);
      result.added++;
      result.importedIds.push(server.id);
      continue;
    }
    servers[at] = { ...server, id: servers[at].id, env: { ...servers[at].env, ...server.env }, headers: { ...servers[at].headers, ...server.headers } };
    result.updated++;
    result.importedIds.push(servers[at].id);
  }
  if (!result.added && !result.updated) throw new Error('没有可导入的服务器：' + result.skipped.join('、') + ' 缺少 command 或 url。');
  return result;
}
