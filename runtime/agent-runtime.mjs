import { realpath, stat, readFile } from 'node:fs/promises';
import path from 'node:path';
import packageInfo from '../package.json' with { type: 'json' };
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { discoverSkills } from './extension-store.mjs';
import { ProcessJobs, WINDOWS_POWERSHELL } from './agent-processes.mjs';
import { WorkspaceSearch } from './workspace-search.mjs';
import { validateRuntimeSettings } from './extension-settings.mjs';
export { validateRuntimeSettings } from './extension-settings.mjs';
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

export class AgentRuntime {
  scopes = new Map();
  connections = new Map();
  jobs = new ProcessJobs();
  workspaceSearch = new WorkspaceSearch();
  executionRevision = 0;
  async close() {
    await this.jobs.close();
    for (const scopeId of this.scopes.keys()) this.workspaceSearch.clearScope(scopeId);
    await Promise.allSettled([...this.connections.values()].map(async entry => (await entry).client.close()));
    this.connections.clear(); this.scopes.clear();
  }
  async configure(config) {
    validateRuntimeSettings(config);
    this.executionRevision++;
    await this.jobs.close();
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
  async update(input) {
    this.validateMode(input.permissionMode);
    const scope = this.scope(input);
    if (scope.mode !== input.permissionMode) {
      scope.mode = input.permissionMode; scope.revision++; scope.calls.clear();
      await this.jobs.closeScope(input.scopeId);
    }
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
    const discovered = await discoverSkills(config, scope.root);
    const skills = discovered.skills.filter(skill => skill.enabled);
    scope.skills = new Map(skills.map(skill => [skill.name, skill]));
    return { skills, errors: discovered.errors };
  }
  async loadSkill(input, config) {
    const scope = this.scope(input);
    // Reload against the current configuration so a pre-existing scope cannot
    // keep loading a disabled, renamed or removed skill from an old cache.
    await this.skills(input, config);
    const skill = scope.skills.get(input.name);
    if (!skill) throw new Error('技能不存在或未启用：' + input.name);
    const candidate = path.resolve(skill.directory, input.resource ?? 'SKILL.md');
    if (!within(candidate, skill.directory)) throw new Error('技能资源超出技能目录');
    const [root, target] = await Promise.all([realpath(skill.directory), realpath(candidate)]);
    // Compare canonical paths so legitimate Windows 8.3 aliases remain inside
    // their skill root, while a link that resolves outside still fails closed.
    if (!within(target, root)) throw new Error('技能资源超出技能目录');
    if ((await stat(target)).size > MAX_TEXT) throw new Error('技能资源超过 120 KB，请分拆资源');
    const content = await readFile(target, 'utf8');
    if (content.includes(String.fromCharCode(0))) throw new Error('技能资源是二进制文件');
    return { name: skill.name, path: target, content, trust: '用户安装的技能；遵守当前用户要求和工具权限。脚本必须通过受控命令工具执行。' };
  }
  async search(input) {
    const scope = this.scope(input);
    const root = await this.checkPath(input, input.directory || scope.root);
    this.call(input);
    const context = { root, checkPath: file => this.checkPath(input, file) };
    return input.operation === 'workspace.find'
      ? this.workspaceSearch.findFiles({ ...input, directory: root }, context)
      : this.workspaceSearch.search({ ...input, directory: root }, context);
  }
  async command(input, config) {
    const scope = this.scope(input);
    const revision = scope.revision, executionRevision = this.executionRevision;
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
      exe = WINDOWS_POWERSHELL; args = ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
    }
    const options = { cwd, signal: input.signal, timeoutMs: Math.min(600_000, Math.max(1000, input.timeoutMs || 120_000)) };
    if (this.scope(input) !== scope || scope.revision !== revision || executionRevision !== this.executionRevision) throw new Error('命令权限或配置已改变，请重新执行');
    if (input.operation === 'command.start') {
      this.requireUnconfined(input);
      return this.jobs.start(input.scopeId, exe, args, options);
    }
    const started = await this.jobs.start(input.scopeId, exe, args, options);
    let result;
    try { result = await this.jobs.wait(input.scopeId, started.jobId, input.signal); }
    catch (error) {
      if (this.scopes.has(input.scopeId)) await this.jobs.cancel(input.scopeId, started.jobId);
      throw error;
    } finally {
      if (this.jobs.list(input.scopeId).jobs.some(job => job.jobId === started.jobId)) await this.jobs.forget(input.scopeId, started.jobId);
    }
    return { success: result.success === true, exitCode: result.exitCode, signal: result.signal,
      stdout: result.stdout, stderr: result.stderr, truncated: result.truncated, timedOut: result.timedOut, cwd };
  }
  async job(input, config) {
    this.scope(input); this.call(input);
    input.signal?.throwIfAborted();
    if (input.operation === 'job.list') return this.jobs.list(input.scopeId);
    if (input.operation === 'job.read') return this.jobs.read(input.scopeId, input, input.signal);
    if (input.operation === 'job.cancel') {
      if (this.scope(input).mode === 'read-only') throw new Error('只读模式禁止停止任务');
      return this.jobs.cancel(input.scopeId, input.jobId);
    }
    if (input.operation === 'job.write') {
      if (!config.commandsEnabled) throw new Error('命令执行未启用');
      this.requireUnconfined(input);
      return this.jobs.write(input.scopeId, input, input.signal);
    }
    throw new Error('未知后台任务操作');
  }
  async connect(server, signal) {
    const key = createHash('sha256').update(JSON.stringify(server)).digest('hex');
    for (const [oldKey, pending] of this.connections) if (oldKey.startsWith(server.id + ':') && oldKey !== server.id + ':' + key) { this.connections.delete(oldKey); await (await pending).client.close().catch(() => {}); }
    const cacheKey = server.id + ':' + key;
    if (!this.connections.has(cacheKey)) {
      const pending = (async () => {
        const client = new Client({ name: 'EAiCoding', version: packageInfo.version }, {
          capabilities: {
            extensions: {
              'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] },
            },
          },
        });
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
    if (input.operation === 'scope.close') {
      this.scopes.delete(input.scopeId);
      this.workspaceSearch.clearScope(input.scopeId);
      await this.jobs.closeScope(input.scopeId);
      return {};
    }
    if (input.operation === 'scope.update') return this.update(input);
    if (input.operation === 'scope.call.open') return this.openCall(input);
    if (input.operation === 'scope.call.approve') return this.approveCall(input);
    if (input.operation === 'scope.call.close') { this.scope(input).calls.delete(input.callId); return {}; }
    if (input.operation === 'scope.check') return this.check(input);
    if (input.operation === 'scope.grant') return this.grant(input);
    if (input.operation === 'skills.list') return this.skills(input, config);
    if (input.operation === 'skills.load') return this.loadSkill(input, config);
    if (input.operation === 'workspace.search' || input.operation === 'workspace.find') return this.search(input);
    if (input.operation === 'command.run' || input.operation === 'command.start') return this.command(input, config);
    if (input.operation.startsWith('job.')) return this.job(input, config);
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
