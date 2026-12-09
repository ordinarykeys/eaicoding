import { realpath, stat, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { parse as parseYaml } from 'yaml';
import Ajv from 'ajv';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const MAX_TEXT = 120_000;
const ajv = new Ajv({ strict: false, allErrors: true, validateFormats: false });
const bounded = value => { const text = typeof value === 'string' ? value : JSON.stringify(value); return text.length > MAX_TEXT ? { text: text.slice(0, MAX_TEXT), truncated: true } : value; };
const normalized = value => process.platform === 'win32' ? value.toLowerCase() : value;
export const within = (file, root) => { const relative = path.relative(normalized(root), normalized(file)); return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative)); };
export async function canonical(file) {
  const absolute = path.resolve(file);
  try { return await realpath(absolute); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const parent = path.dirname(absolute);
    if (parent === absolute) throw error;
    return path.join(await canonical(parent), path.basename(absolute));
  }
}
function stringMap(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.entries(value).some(([k,v]) => !k || typeof v !== 'string' || k.includes(String.fromCharCode(0)) || v.includes(String.fromCharCode(0)))) throw new Error(label + '必须是字符串键值对象');
  return value;
}
export function validateRuntimeSettings(config) {
  if (!config || !Array.isArray(config.skillDirectories) || !Array.isArray(config.additionalRoots) || !Array.isArray(config.mcpServers)) throw new Error('Agent 设置格式错误');
  for (const dirs of [config.skillDirectories, config.additionalRoots]) if (dirs.length > 40 || dirs.some(p => typeof p !== 'string' || !path.isAbsolute(p))) throw new Error('目录必须是绝对路径，最多 40 个');
  if (!Array.isArray(config.allowedExecutables) || config.allowedExecutables.some(p => typeof p !== 'string' || !p.trim())) throw new Error('命令白名单格式错误');
  if (config.mcpServers.length > 32) throw new Error('最多配置 32 个 MCP 服务器');
  const ids = new Set();
  for (const server of config.mcpServers) {
    if (!/^[a-zA-Z0-9_-]{1,48}$/.test(server.id) || ids.has(server.id)) throw new Error('MCP 服务器 ID 必须唯一且只含字母、数字、下划线和短横线');
    ids.add(server.id);
    if (!server.name?.trim()) throw new Error('请填写 MCP 服务器名称');
    if (server.transport === 'stdio') {
      if (!server.command?.trim() || !Array.isArray(server.args) || server.args.some(arg => typeof arg !== 'string')) throw new Error('stdio 需要命令和字符串参数数组');
      stringMap(server.env ?? {}, '环境变量');
      if (server.cwd && !path.isAbsolute(server.cwd)) throw new Error('MCP 工作目录必须为绝对路径');
    } else if (server.transport === 'http') {
      const url = new URL(server.url);
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) throw new Error('MCP 地址必须是无凭据、查询参数的 HTTP(S) 地址；认证请使用请求头');
      const headers = stringMap(server.headers ?? {}, '请求头');
      if (Object.entries(headers).some(([k,v]) => !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(k) || /[\r\n]/.test(v) || ['host','content-length','connection','transfer-encoding'].includes(k.toLowerCase()))) throw new Error('MCP 请求头无效');
    } else throw new Error('不支持的 MCP 传输协议');
    for (const list of [server.allowedTools ?? [], server.readOnlyTools ?? []]) if (!Array.isArray(list) || list.some(t => typeof t !== 'string')) throw new Error('MCP 工具列表必须为字符串数组');
  }
  return config;
}

export class AgentRuntime {
  scopes = new Map();
  connections = new Map();
  async close() { await Promise.allSettled([...this.connections.values()].map(async entry => (await entry).client.close())); this.connections.clear(); this.scopes.clear(); }
  async configure(config) {
    validateRuntimeSettings(config);
    const allowed = new Set(config.mcpServers.filter(server => server.enabled).map(server => server.id + ':' + createHash('sha256').update(JSON.stringify(server)).digest('hex')));
    for (const [key, pending] of this.connections) {
      const entry = await pending.catch(() => null);
      if (!entry || !allowed.has(key)) {
        this.connections.delete(key);
        if (entry) await entry.client.close().catch(() => {});
      }
    }
    return {};
  }
  async open(input, config) {
    validateRuntimeSettings(config);
    if (!input.scopeId || !input.workspaceRoot || !path.isAbsolute(input.workspaceRoot)) throw new Error('请先选择工作区');
    const root = await canonical(input.workspaceRoot);
    if (!(await stat(root)).isDirectory()) throw new Error('工作区不是目录');
    const mode = input.readOnly ? 'read-only' : (input.permissionMode ?? 'danger-full-access');
    this.validateMode(mode);
    input.signal?.throwIfAborted();
    if (this.scopes.has(input.scopeId)) throw new Error('权限作用域已存在');
    this.scopes.set(input.scopeId, { root, mode, revision: 1, calls: new Map() });
    return { root };
  }
  validateMode(mode) { if (!['read-only', 'workspace-write', 'danger-full-access'].includes(mode)) throw new Error('无效权限模式'); }
  scope(input) { const scope = this.scopes.get(input.scopeId); if (!scope) throw new Error('Agent 文件权限已失效，请恢复或重新开始任务'); return scope; }
  update(input) {
    this.validateMode(input.permissionMode);
    const scope = this.scope(input);
    if (scope.mode !== input.permissionMode) { scope.mode = input.permissionMode; scope.revision++; scope.calls.clear(); }
    return { permissionMode: scope.mode, revision: scope.revision };
  }
  call(input) {
    const scope = this.scope(input), permission = input.agentPermission;
    if (!permission) return null;
    if (permission.scopeId !== input.scopeId) throw new Error('调用权限作用域不匹配');
    const call = scope.calls.get(permission.callId);
    if (!call || call.revision !== scope.revision) throw new Error('调用权限已失效，请按当前模式重新执行');
    if (!call.readOnly && scope.mode === 'read-only') throw new Error('只读模式禁止该操作');
    return call;
  }
  async openCall(input) {
    const scope = this.scope(input);
    if (!input.callId || scope.calls.has(input.callId)) throw new Error('调用权限 ID 无效或重复');
    if (scope.mode === 'read-only' && !input.readOnly) throw new Error('只读模式禁止修改、导出、编译和命令');
    const paths = [];
    for (const item of input.paths ?? []) paths.push({ path: await canonical(path.resolve(scope.root, item.path)), write: !!item.write });
    if (scope.mode === 'read-only' && !input.readOnly) throw new Error('只读模式禁止修改、导出、编译和命令');
    const outside = paths.some(item => item.write && !within(item.path, scope.root));
    const approvalRequired = scope.mode === 'workspace-write' && (outside || (!input.readOnly && !!input.unconfined));
    scope.calls.set(input.callId, { revision: scope.revision, readOnly: !!input.readOnly, unconfined: !!input.unconfined, approved: false, approvalRequired, toolName: input.toolName, arguments: JSON.stringify(input.arguments), runtimeRequest: input.runtimeRequest, paths });
    return { approvalRequired, reason: outside ? '本次调用将写入工作区外的路径' : '本次命令、构建或外部工具没有进程隔离，需要批准执行' };
  }
  approveCall(input) {
    const scope = this.scope(input), call = scope.calls.get(input.callId);
    if (!call || call.revision !== scope.revision || scope.mode === 'read-only' || call.toolName !== input.toolName || call.arguments !== JSON.stringify(input.arguments)) throw new Error('批准已失效或调用参数改变');
    call.approved = true;
    return {};
  }
  requireUnconfined(input) {
    const scope = this.scope(input), call = this.call(input);
    if (scope.mode === 'read-only') throw new Error('只读模式禁止该操作');
    if (scope.mode === 'workspace-write' && (!call?.approved || !call.unconfined)) throw new Error('本次调用需要用户单次批准，工作目录不能隔离命令或 MCP 写入');
    if (call?.runtimeRequest) for (const [key, value] of Object.entries(call.runtimeRequest)) {
      if (JSON.stringify(input[key]) !== JSON.stringify(value)) throw new Error('批准的调用参数不匹配：' + key);
    }
  }
  async checkPath(input, file, write = false) {
    const scope = this.scope(input), call = this.call(input);
    if (write && (scope.mode === 'read-only' || call?.readOnly)) throw new Error('只读模式禁止修改');
    const target = await canonical(path.resolve(scope.root, file));
    if (write && scope.mode === 'workspace-write' && !within(target, scope.root) && !call?.approved) throw new Error('路径超出工作区，需要针对本次调用批准：' + file);
    return target;
  }
  async grant(input) {
    const target = await this.checkPath(input, input.path, !!input.write);
    // Native selection does not mint a permanent writable root or file grant.
    return { path: target, write: !!input.write };
  }
  async check(input) {
    const checked = [];
    for (const item of input.paths ?? []) checked.push(await this.checkPath(input, item.path, !!item.write));
    return { checked };
  }
  async skills(input, config) {
    const scope = this.scope(input);
    const directories = [...config.skillDirectories, ...['.agents/skills', '.skills', '.claude/skills'].map(p => path.join(scope.root, p))];
    const skills = [], errors = [], seen = new Set();
    for (const directory of [...new Set(directories)]) {
      let entries;
      try { entries = await readdir(directory, { withFileTypes: true }); } catch (error) { if (error.code !== 'ENOENT') errors.push({ path: directory, error: error.message }); continue; }
      // Also accept a directory pointing at one skill directly.
      const candidates = entries.some(e => e.isFile() && e.name === 'SKILL.md') ? [directory] : entries.filter(e => e.isDirectory()).slice(0, 256).map(e => path.join(directory, e.name));
      for (const candidate of candidates) {
        try {
          const file = await realpath(path.join(candidate, 'SKILL.md'));
          if (!within(file, await canonical(directory))) throw new Error('技能文件越过配置目录');
          if ((await stat(file)).size > MAX_TEXT) throw new Error('SKILL.md 超过 120 KB');
          const source = await readFile(file, 'utf8');
          const match = source.replace(/^\uFEFF/, '').match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
          if (!match) throw new Error('缺少 YAML frontmatter');
          const metadata = parseYaml(match[1], { maxAliasCount: 20 });
          if (typeof metadata?.name !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(metadata.name) || metadata.name.length > 64 || typeof metadata.description !== 'string' || !metadata.description.trim() || metadata.description.length > 1024) throw new Error('技能需要有效的 name 和 description');
          if (seen.has(metadata.name)) { errors.push({ path: file, error: '技能名称重复，使用首先发现的版本：' + metadata.name }); continue; }
          if (config.disabledSkills?.includes(metadata.name)) continue;
          seen.add(metadata.name);
          skills.push({ name: metadata.name, description: metadata.description, path: file, directory: path.dirname(file) });
        } catch (error) { if (error.code !== 'ENOENT') errors.push({ path: candidate, error: error.message }); }
      }
    }
    scope.skills = new Map(skills.map(skill => [skill.name, skill]));
    return { skills, errors };
  }
  async loadSkill(input, config) {
    const scope = this.scope(input);
    if (!scope.skills) await this.skills(input, config);
    const skill = scope.skills.get(input.name);
    if (!skill) throw new Error('技能不存在或未启用：' + input.name);
    const candidate = path.resolve(skill.directory, input.resource ?? 'SKILL.md');
    if (!within(candidate, skill.directory)) throw new Error('技能资源超出技能目录');
    const target = await realpath(candidate);
    if (!within(target, skill.directory)) throw new Error('技能资源超出技能目录');
    if ((await stat(target)).size > MAX_TEXT) throw new Error('技能资源超过 120 KB，请分拆资源');
    const content = await readFile(target, 'utf8');
    if (content.includes(String.fromCharCode(0))) throw new Error('技能资源是二进制文件');
    return { name: skill.name, path: target, content, trust: '用户安装的技能；遵守当前用户要求和工具权限。脚本必须通过受控命令工具执行。' };
  }
  async search(input) {
    const scope = this.scope(input);
    const root = await this.checkPath(input, input.directory || scope.root);
    const query = String(input.query ?? '');
    if (!query || query.length > 2000) throw new Error('搜索词不能为空且最多 2000 字符');
    const matches = [], queue = [root], errors = [];
    const maxMatches = Math.min(300, Math.max(1, input.maxMatches || 100));
    const skip = new Set(['node_modules', '.git', 'target', 'dist', '.cache', '.tmp', '.venv']);
    let files = 0, truncated = false;
    while (queue.length && matches.length < maxMatches && files < 10000) {
      input.signal?.throwIfAborted();
      const current = queue.shift();
      let entries; try { entries = await readdir(current, { withFileTypes: true }); } catch (e) { errors.push({ path: current, error: e.message }); continue; }
      for (const entry of entries) {
        if (skip.has(entry.name) || entry.isSymbolicLink()) continue;
        const file = path.join(current, entry.name);
        if (entry.isDirectory()) { queue.push(file); continue; }
        if (!entry.isFile() || ++files > 10000) continue;
        try {
          await this.checkPath(input, file);
          if ((await stat(file)).size > 1_048_576) continue;
          const bytes = await readFile(file);
          if (bytes.includes(0)) continue;
          const content = new TextDecoder('utf-8', { fatal: true });
          let text; try { text = content.decode(bytes); } catch { text = new TextDecoder('gbk').decode(bytes); }
          const lines = text.split(/\r?\n/);
          for (let i = 0; i < lines.length; i++) {
            const line = input.caseSensitive ? lines[i] : lines[i].toLocaleLowerCase();
            if (line.includes(input.caseSensitive ? query : query.toLocaleLowerCase())) matches.push({ path: file, line: i + 1, text: lines[i].slice(0, 1200) });
            if (matches.length >= maxMatches) break;
          }
        } catch (error) { errors.push({ path: file, error: error.message }); }
        if (matches.length >= maxMatches) break;
      }
    }
    truncated = queue.length > 0 || matches.length >= maxMatches || files >= 10000;
    return { matches, filesScanned: files, truncated, errors: errors.slice(0, 10) };
  }
  async command(input, config) {
    const scope = this.scope(input);
    if (!config.commandsEnabled) throw new Error('命令执行未启用');
    this.requireUnconfined(input);
    const executable = String(input.executable ?? '');
    if (!config.allowedExecutables.some(value => normalized(value) === normalized(executable))) throw new Error('命令不在白名单中：' + executable);
    if (!Array.isArray(input.args) || input.args.some(value => typeof value !== 'string' || value.includes(String.fromCharCode(0)))) throw new Error('命令参数必须是字符串数组');
    const cwd = await this.checkPath(input, input.cwd || scope.root, true);
    this.requireUnconfined(input);
    let exe = executable, args = input.args;
    // .cmd shims cannot be spawned directly on Windows. Pass arguments as data,
    // never interpolate them into shell source.
    if (process.platform === 'win32' && /[.]cmd$/i.test(executable)) {
      const payload = Buffer.from(JSON.stringify({ exe: executable, args })).toString('base64');
      const script = `$p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${payload}')) | ConvertFrom-Json; & $p.exe @($p.args); exit $LASTEXITCODE`;
      exe = 'powershell.exe'; args = ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
    }
    return await runProcess(exe, args, { cwd, signal: input.signal, timeoutMs: Math.min(600_000, Math.max(1000, input.timeoutMs || 120_000)) });
  }
  async connect(server, signal) {
    const key = createHash('sha256').update(JSON.stringify(server)).digest('hex');
    for (const [oldKey, pending] of this.connections) if (oldKey.startsWith(server.id + ':') && oldKey !== server.id + ':' + key) { this.connections.delete(oldKey); await (await pending).client.close().catch(() => {}); }
    const cacheKey = server.id + ':' + key;
    if (!this.connections.has(cacheKey)) {
      const pending = (async () => {
        const client = new Client({ name: 'EAiCoding', version: '0.1.15' }, { capabilities: {} });
        const transport = server.transport === 'stdio'
          ? new StdioClientTransport({ command: server.command, args: server.args, cwd: server.cwd || undefined, env: { ...safeEnvironment(), ...server.env }, stderr: 'ignore', maxBufferSize: 32 * 1024 * 1024 })
          : new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: server.headers ?? {} } });
        try { await client.connect(transport, { timeout: 30000, signal }); return { client, server, validators: new Map() }; } catch (error) { await client.close().catch(() => {}); throw new Error('MCP ' + server.name + ' 连接失败：' + error.message); }
      })();
      this.connections.set(cacheKey, pending);
      pending.catch(() => { if (this.connections.get(cacheKey) === pending) this.connections.delete(cacheKey); });
    }
    return this.connections.get(cacheKey);
  }
  server(input, config) { const server = config.mcpServers.find(s => s.id === input.serverId && s.enabled); if (!server) throw new Error('MCP 服务器未启用或已移除'); return server; }
  async mcp(input, config) {
    const scope = this.scope(input);
    const server = this.server(input, config);
    if (input.operation === 'mcp.call' && server.allowedTools?.length && !server.allowedTools.includes(input.name)) throw new Error('MCP 工具未获授权');
    if (input.operation === 'mcp.call' && !server.readOnlyTools?.includes(input.name)) this.requireUnconfined(input);
    this.call(input);
    const entry = await this.connect(server, input.signal);
    const { client } = entry;
    const options = { signal: input.signal, timeout: 120_000, maxTotalTimeout: 600_000, resetTimeoutOnProgress: true };
    if (input.operation === 'mcp.tools') {
      const tools = []; let cursor;
      for (let page = 0; page < 10; page++) {
        const result = await client.listTools({ cursor }, options);
        tools.push(...result.tools.filter(t => !server.allowedTools?.length || server.allowedTools.includes(t.name)));
        if (!result.nextCursor) break; cursor = result.nextCursor;
      }
      return { serverId: server.id, tools: tools.slice(0, 200).map(tool => ({ ...tool, readOnly: server.readOnlyTools?.includes(tool.name) ?? false })) };
    }
    if (input.operation === 'mcp.call') {
      if (scope.mode === 'read-only' && !server.readOnlyTools?.includes(input.name)) throw new Error('只读模式下，该 MCP 工具未被用户标记为只读');
      if (server.allowedTools?.length && !server.allowedTools.includes(input.name)) throw new Error('MCP 工具未获授权');
      if (!entry.validators.has(input.name)) {
        const { tools } = await this.mcp({ ...input, operation: 'mcp.tools' }, config);
        const tool = tools.find(t => t.name === input.name);
        if (!tool) throw new Error('MCP 工具不存在：' + input.name);
        entry.validators.set(input.name, ajv.compile(tool.inputSchema));
      }
      const validate = entry.validators.get(input.name);
      if (!validate(input.arguments ?? {})) throw new Error('MCP 参数不符合 Schema：' + ajv.errorsText(validate.errors));
      if (!server.readOnlyTools?.includes(input.name)) this.requireUnconfined(input);
      this.call(input);
      const result = await client.callTool({ name: input.name, arguments: input.arguments ?? {} }, undefined, options);
      return { ...bounded(result), isError: !!result.isError };
    }
    if (input.operation === 'mcp.resources') return bounded(await client.listResources({}, options));
    if (input.operation === 'mcp.read') return bounded(await client.readResource({ uri: input.uri }, options));
    if (input.operation === 'mcp.prompts') return bounded(await client.listPrompts({}, options));
    if (input.operation === 'mcp.prompt') return bounded(await client.getPrompt({ name: input.name, arguments: input.arguments ?? {} }, options));
    throw new Error('未知 MCP 操作');
  }
  async operate(input, config) {
    if (input.operation === 'validate') return validateRuntimeSettings(config);
    if (input.operation === 'scope.open') return this.open(input, config);
    if (input.operation === 'scope.close') { this.scopes.delete(input.scopeId); return {}; }
    if (input.operation === 'scope.update') return this.update(input);
    if (input.operation === 'scope.call.open') return this.openCall(input);
    if (input.operation === 'scope.call.approve') return this.approveCall(input);
    if (input.operation === 'scope.call.close') { this.scope(input).calls.delete(input.callId); return {}; }
    if (input.operation === 'scope.check') return this.check(input);
    if (input.operation === 'scope.grant') return this.grant(input);
    if (input.operation === 'skills.list') return this.skills(input, config);
    if (input.operation === 'skills.load') return this.loadSkill(input, config);
    if (input.operation === 'workspace.search') return this.search(input);
    if (input.operation === 'command.run') return this.command(input, config);
    if (input.operation.startsWith('mcp.')) return this.mcp(input, config);
    if (input.operation === 'configure') return this.configure(config);
    throw new Error('未知 Agent 运行时操作');
  }
}
function safeEnvironment() {
  const env = {};
  for (const name of ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'COMSPEC', 'WINDIR', 'USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR', 'LANG']) if (process.env[name]) env[name] = process.env[name];
  return env;
}
export function killTree(child) {
  if (!child.pid || child.exitCode !== null) return;
  if (process.platform === 'win32') { const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); killer.on('error', () => child.kill()); }
  else { try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } }
}
export async function runProcess(executable, args, { cwd, signal, timeoutMs }) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd, shell: false, windowsHide: true, detached: process.platform !== 'win32', env: safeEnvironment(), stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', truncated = false, timedOut = false;
    const collect = (chunk, isError) => { const value = chunk.toString('utf8'); if (isError) { stderr += value; if (stderr.length > MAX_TEXT) { stderr = stderr.slice(0, MAX_TEXT); truncated = true; } } else { stdout += value; if (stdout.length > MAX_TEXT) { stdout = stdout.slice(0, MAX_TEXT); truncated = true; } } };
    child.stdout.on('data', chunk => collect(chunk, false)); child.stderr.on('data', chunk => collect(chunk, true));
    const cancel = () => killTree(child);
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    const timer = setTimeout(() => { timedOut = true; cancel(); }, timeoutMs);
    const finish = () => { clearTimeout(timer); signal?.removeEventListener('abort', cancel); };
    child.once('error', error => { finish(); reject(error); });
    child.once('close', (exitCode, exitSignal) => { finish(); if (signal?.aborted) reject(new Error('命令已取消，可能产生的文件请先检查')); else resolve({ success: exitCode === 0 && !timedOut, exitCode, signal: exitSignal, stdout, stderr, truncated, timedOut, cwd }); });
  });
}
