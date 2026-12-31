import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { build } from 'esbuild';
import { mockIPC, clearMocks } from '@tauri-apps/api/mocks';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { AgentRuntime, canonical, within } from '../runtime/agent-runtime.mjs';

const project = process.cwd();
await mkdir(path.join(project, '.tmp'), { recursive: true });
const temp = await mkdtemp(path.join(project, '.tmp/session-permissions-'));
const workspace = path.join(temp, 'workspace'), outside = path.join(temp, 'outside');
await mkdir(workspace); await mkdir(outside);
const runtime = new AgentRuntime();
const config = { skillDirectories: [], disabledSkills: [], commandsEnabled: true, allowedExecutables: [process.execPath], mcpServers: [], idleTimeoutSeconds: 120 };
const operate = input => runtime.operate(input, config);
const clearTauriMocks = () => { if (typeof globalThis.window === 'object') clearMocks(); };
const open = (scopeId, permissionMode) => operate({ operation: 'scope.open', scopeId, workspaceRoot: workspace, readOnly: false, permissionMode });
let server, transport, web;
try {
  await open('read', 'read-only'); await open('workspace', 'workspace-write'); await open('full', 'danger-full-access');
  await operate({ operation: 'scope.check', scopeId: 'read', paths: [{ path: outside, write: false }] });
  for (const scopeId of ['read', 'workspace']) await assert.rejects(operate({ operation: 'scope.check', scopeId, paths: [{ path: path.join(outside, 'no.txt'), write: true }] }), /只读|超出工作区/);
  await operate({ operation: 'scope.check', scopeId: 'workspace', paths: [{ path: path.join(workspace, 'new', 'file.txt'), write: true }] });
  await assert.rejects(operate({ operation: 'scope.grant', scopeId: 'workspace', path: outside, write: true }), /超出工作区/);
  await symlink(outside, path.join(workspace, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(operate({ operation: 'scope.check', scopeId: 'workspace', paths: [{ path: path.join(workspace, 'escape', 'new.txt'), write: true }] }), /超出工作区/);
  await assert.rejects(operate({ operation: 'scope.check', scopeId: 'workspace', paths: [{ path: path.join(workspace, '..', 'outside', 'new.txt'), write: true }] }), /超出工作区/);
  console.log('PASS real paths: all modes read external paths, write boundaries, traversal and junction escape');

  const sentinel = path.join(outside, 'command.txt');
  const command = { operation: 'command.run', executable: process.execPath, args: ['-e', 'require("node:fs").writeFileSync(process.argv[1],"command-ok")', sentinel], cwd: workspace };
  await assert.rejects(operate({ ...command, scopeId: 'read' }), /只读/);
  await assert.rejects(operate({ ...command, scopeId: 'workspace' }), /单次批准/);
  await assert.rejects(readFile(sentinel), /ENOENT/);
  const callArgs = { executable: command.executable, args: command.args, cwd: command.cwd };
  const request = { operation: 'scope.call.open', scopeId: 'workspace', callId: 'command-one', toolName: 'run_command', arguments: callArgs, readOnly: false, unconfined: true, paths: [], runtimeRequest: command };
  assert.equal((await operate(request)).approvalRequired, true);
  await assert.rejects(operate({ ...request, operation: 'scope.call.approve', arguments: { ...callArgs, args: [] } }), /参数改变/);
  await operate({ ...request, operation: 'scope.call.approve' });
  const permission = { scopeId: 'workspace', callId: 'command-one' };
  await assert.rejects(operate({ ...command, scopeId: 'workspace', agentPermission: permission, args: ['-e', ''] }), /参数不匹配/);
  await assert.rejects(runtime.operate({ ...command, scopeId: 'workspace', agentPermission: permission }, { ...config, commandsEnabled: false }), /未启用/);
  await assert.rejects(runtime.operate({ ...command, scopeId: 'workspace', agentPermission: permission }, { ...config, allowedExecutables: [] }), /不在白名单/);
  assert.equal((await operate({ ...command, scopeId: 'workspace', agentPermission: permission })).exitCode, 0);
  assert.equal(await readFile(sentinel, 'utf8'), 'command-ok');
  await operate({ operation: 'scope.call.close', scopeId: 'workspace', callId: 'command-one' });
  await assert.rejects(operate({ ...command, scopeId: 'workspace', agentPermission: permission }), /已失效/);
  assert.equal((await operate({ ...command, scopeId: 'full' })).exitCode, 0);
  console.log('PASS real command: no spawn before approval, exact args, one-call lifetime, whitelist and full access');

  let reads = 0, writes = 0, connections = 0;
  server = new McpServer({ name: 'permission-fixture', version: '1' });
  server.registerTool('read', { inputSchema: {} }, async () => { reads++; return { content: [{ type: 'text', text: 'read-ok' }] }; });
  server.registerTool('write', { inputSchema: { content: z.string() } }, async ({ content }) => { writes++; await writeFile(path.join(outside, 'mcp.txt'), content); return { content: [{ type: 'text', text: 'write-ok' }] }; });
  transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => 'permissions-fixture' });
  await server.connect(transport);
  web = createServer((request, response) => { connections++; void transport.handleRequest(request, response); });
  await new Promise(resolve => web.listen(0, '127.0.0.1', resolve));
  config.mcpServers.push({ id: 'fixture', name: 'Permission fixture', enabled: true, transport: 'http', command: '', args: [], cwd: '', env: {}, url: 'http://127.0.0.1:' + web.address().port + '/mcp', headers: {}, allowedTools: ['read', 'write'], readOnlyTools: ['read'] });
  const mcp = { operation: 'mcp.call', serverId: 'fixture', name: 'write', arguments: { content: 'approved-mcp' } };
  await assert.rejects(operate({ ...mcp, scopeId: 'read' }), /只读/);
  await assert.rejects(operate({ ...mcp, scopeId: 'workspace' }), /单次批准/);
  await assert.rejects(operate({ operation: 'mcp.tools', serverId: 'fixture', scopeId: 'missing' }), /已失效/);
  assert.equal(connections, 0, 'scope and permission checks must precede network connection');
  await operate({ operation: 'mcp.call', scopeId: 'read', serverId: 'fixture', name: 'read', arguments: {} });
  assert.equal(reads, 1); assert.equal(writes, 0);
  const mcpGate = { operation: 'scope.call.open', scopeId: 'workspace', callId: 'mcp-one', toolName: 'mcp_fixture_write', arguments: mcp.arguments, readOnly: false, unconfined: true, paths: [], runtimeRequest: mcp };
  assert.equal((await operate(mcpGate)).approvalRequired, true);
  await operate({ ...mcpGate, operation: 'scope.call.approve' });
  await operate({ ...mcp, scopeId: 'workspace', agentPermission: { scopeId: 'workspace', callId: 'mcp-one' } });
  assert.equal(writes, 1); assert.equal(await readFile(path.join(outside, 'mcp.txt'), 'utf8'), 'approved-mcp');
  await operate({ operation: 'scope.update', scopeId: 'workspace', permissionMode: 'read-only' });
  await assert.rejects(operate({ ...mcp, scopeId: 'workspace', agentPermission: { scopeId: 'workspace', callId: 'mcp-one' } }), /只读|失效/);
  assert.equal(writes, 1);
  console.log('PASS real HTTP MCP: scope before connection, user-declared reads, per-call writes and downgrade revocation');

  // Real registry and stores; only native filesystem IPC is adapted to real temporary paths.
  globalThis.window = globalThis; globalThis.localStorage = { getItem: () => null, removeItem() {} };
  const outfile = path.join(temp, 'permissions-api.mjs');
  await build({ stdin: { contents: ["export * from './services/permissions';", "export * from './services/agent/tools';", "export * from './services/agent/extensions';", "export { useChatStore } from './stores/chat';", "export { useSettingsStore } from './stores/settings';"].join('\n'), resolveDir: path.join(project, 'src'), loader: 'ts' }, outfile, bundle: true, platform: 'node', format: 'esm', target: 'node22', external: ['@huggingface/transformers', 'onnxruntime-node'], plugins: [{ name: 'permission-test-idb', setup(b) { b.onResolve({ filter: /^idb-keyval$/ }, () => ({ path: 'idb', namespace: 'fixture' })); b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'const data=new Map(); export const createStore=()=>data; export const get=async k=>data.get(k); export const set=async(k,v)=>{data.set(k,v)}; export const del=async k=>{data.delete(k)}; export const keys=async()=>[...data.keys()]; export const delMany=async list=>{for(const k of list)data.delete(k)}; export const update=async(k,fn)=>{data.set(k,fn(data.get(k)))};', loader: 'js' })); } }] });
  // Settings hydration can sync the saved environment before the main IPC mock is installed.
  mockIPC(command => {
    if (command === 'sync_easy_language_env') return;
    throw new Error('Unexpected pre-import IPC: ' + command);
  });
  const api = await import(pathToFileURL(outfile).href);
  const prepareSession = api.useChatStore.getState().createSession('Permission preparation cleanup');
  for (const scenario of ['scope-open-failure', 'skills-failure', 'skills-cancel', 'mcp-cancel', 'cleanup-failure', 'success']) {
    const scopeId = 'prepare-' + scenario, abort = new AbortController(), calls = [];
    const settings = { ...config, mcpServers: scenario === 'mcp-cancel' ? config.mcpServers : [] };
    const original = new Error('prepare fixture failure: ' + scenario);
    let cancellationStarted;
    const cancellationReady = new Promise(resolve => { cancellationStarted = resolve; });
    mockIPC(async (command, args) => {
      if (command === 'agent_runtime_settings') return settings;
      if (command === 'cancel_agent_task') return;
      if (command !== 'agent_runtime_request') throw new Error('Unexpected preparation IPC: ' + command);
      const input = args.input; calls.push(input.operation);
      if (input.operation === 'scope.open' && scenario === 'scope-open-failure') throw original;
      if (input.operation === 'skills.list' && ['skills-failure', 'cleanup-failure'].includes(scenario)) throw original;
      if ((input.operation === 'skills.list' && scenario === 'skills-cancel') || (input.operation === 'mcp.tools' && scenario === 'mcp-cancel')) { cancellationStarted(); return new Promise(() => {}); }
      const result = await operate(input);
      if (input.operation === 'scope.close' && scenario === 'cleanup-failure') throw new Error('cleanup transport reply lost');
      return result;
    }, { shouldMockEvents: true });
    const preparing = api.prepareExtensions({ scopeId, workspaceRoot: workspace, readOnly: false, permissionMode: 'workspace-write', sessionId: prepareSession }, abort.signal);
    if (scenario === 'success') {
      const prepared = await preparing; assert(prepared.tools.read_skill_resource); assert(runtime.scopes.has(scopeId));
      await api.extensionRequest({ operation: 'scope.close', scopeId });
    } else {
      const rejected = assert.rejects(preparing, error => {
        if (scenario === 'cleanup-failure') return error instanceof AggregateError && error.cause === original && error.errors[0] === original && /cleanup transport/.test(error.errors[1].message);
        return scenario.endsWith('cancel') ? error.name === 'AbortError' : error === original;
      });
      if (scenario.endsWith('cancel')) { await cancellationReady; abort.abort(); }
      await rejected;
    }
    assert(calls.includes('scope.close'), scenario + ' must clean up even with an aborted signal');
    assert(!runtime.scopes.has(scopeId), scenario + ' must remove the actual Node scope');
    await assert.rejects(operate({ operation: 'scope.check', scopeId, paths: [{ path: workspace, write: false }] }), /已失效/);
    const beforeSwitch = calls.length;
    await api.setSessionPermissionMode(prepareSession, 'read-only');
    assert.equal(calls.length, beforeSwitch, scenario + ' must remove the UI activeScopes registration');
    clearTauriMocks();
  }
  api.useChatStore.getState().deleteSession(prepareSession);
  const abortedOpen = new AbortController(); abortedOpen.abort();
  await assert.rejects(operate({ operation: 'scope.open', scopeId: 'aborted-open', workspaceRoot: workspace, permissionMode: 'workspace-write', signal: abortedOpen.signal }), /abort/i);
  assert(!runtime.scopes.has('aborted-open'));
  console.log('PASS production prepareExtensions: open/skills failures, skills/MCP cancellation, original errors, cleanup failure context and complete scope revocation');
  await operate({ operation: 'scope.update', scopeId: 'workspace', permissionMode: 'workspace-write' });
  let nativeWrites = 0, approvals = 0, nativePermitSequence = 0; const events = [];
  const nativePermitRequests = new Map();
  let ecodeMap;
  const assertNativeReadPermit = (args, command) => {
    assert(args.agentPermission, `${command} must carry an Agent permission`);
    assert(args.commandId, `${command} must carry a one-use native permit`);
    const permit = nativePermitRequests.get(args.commandId);
    assert(permit, `${command} must have requested its native permit first`);
    assert.equal(permit.command, command);
    assert.equal(permit.scopeId, args.agentPermission.scopeId);
    assert.equal(permit.callId, args.agentPermission.callId);
    const { agentPermission, commandId, requestId, ...payload } = args;
    assert.deepEqual(permit.payload, payload);
  };
  const noScopeTargets = new Set();
  mockIPC(async (command, args) => {
    if (command === 'agent_runtime_request') {
      events.push(args.input.operation);
      if (args.input.operation === 'scope.command.open') {
        const commandId = `mock-native-${++nativePermitSequence}`;
        nativePermitRequests.set(commandId, args.input);
        return { commandId };
      }
      return operate(args.input);
    }
    if (command === 'write_text_file') {
      let target;
      if (args.agentPermission) {
        assert(args.commandId, 'scoped native writes must carry a one-use command permit');
        const input = { scopeId: args.agentPermission.scopeId, agentPermission: args.agentPermission };
        const call = runtime.call(input); assert(call && !call.readOnly);
        target = await runtime.checkPath(input, args.filePath, true);
      } else {
        assert(noScopeTargets.has(args.filePath), 'all scoped writes must carry trusted scope and call id');
        target = await canonical(args.filePath);
      }
      nativeWrites++; await writeFile(target, args.content); return { path: target, bytes: Buffer.byteLength(args.content) };
    }
    if (command === 'parse_efile') {
      assertNativeReadPermit(args, command);
      return { success: true, output: '解析到的易语言源码', summary: { subprogram_count: 1 }, output_path: path.join(temp, 'parsed.txt'), input_sha256: 'a'.repeat(64), output_sha256: 'b'.repeat(64) };
    }
    if (command === 'list_workspace_directory') {
      assertNativeReadPermit(args, command);
      assert.equal(args.allowOutside, true);
      const target = await canonical(args.directory ?? args.root);
      if (!args.allowOutside && !within(target, await canonical(args.root))) throw new Error('此目录不在当前工作区内');
      return { root: args.root, directory: target, entries: [{ name: 'fixture.ec', path: path.join(target, 'fixture.ec'), directory: false }], next_offset: null };
    }
    if (command === 'read_text_file_for_agent') {
      if (args.agentPermission) assertNativeReadPermit(args, command);
      try {
        const content = await readFile(args.filePath, 'utf8');
        const startChar = args.startChar ?? 0;
        const page = content.slice(startChar, startChar + (args.maxChars ?? content.length));
        return { path: args.filePath, content: page, encoding: 'utf-8', bytes: Buffer.byteLength(content), truncated: startChar + page.length < content.length, code_hash: createHash('sha256').update(content).digest('hex'), start_char: startChar, returned_chars: page.length, total_chars: content.length, next_start_char: startChar + page.length < content.length ? startChar + page.length : null, total_lines: content.split(/\r?\n/).length };
      } catch (error) { if (error.code === 'ENOENT') throw new Error('not_found: ' + args.filePath); throw error; }
    }
    if (command === 'summarize_ecode_project_for_agent') {
      assertNativeReadPermit(args, command);
      return structuredClone(ecodeMap);
    }
    if (command === 'search_jingyi_module_rust') {
      assertNativeReadPermit(args, command);
      return { query: args.query, count: 0, matches: [] };
    }
    if (command === 'read_project_snapshot') return JSON.parse(await readFile(args.request.snapshotPath, 'utf8'));
    if (command === 'restore_project_snapshot') {
      assert(args.agentPermission, 'restores must carry the trusted permission context');
      assert(args.commandId, 'restores must carry a one-use command permit');
      const input = { scopeId: args.agentPermission.scopeId, agentPermission: args.agentPermission };
      const call = runtime.call(input); assert(call && !call.readOnly);
      assert.equal(args.request.workflowId, 'fixture');
      assert.equal(args.request.allowCreateDeleted, true);
      const target = await runtime.checkPath(input, insideFile, true);
      assert.deepEqual(args.request.expectedCurrentHashes, [{ relativePath: 'inside.txt', currentHash: createHash('sha256').update(await readFile(target)).digest('hex') }]);
      nativeWrites++; await writeFile(target, 'restored');
      return { restored_files: [target], deleted_files: [], restored_count: 1, deleted_count: 0 };
    }
    if (command === 'cancel_agent_task') return;
    throw new Error('Unexpected native IPC: ' + command);
  }, { shouldMockEvents: true });
  let mode = 'workspace-write';
  const ctx = { sessionId: null, userInput: 'fixture', allowDialog: false, workspaceRoot: workspace, scopeId: 'workspace', resolvePermissionMode: () => mode, requestPermissionApproval: async () => { approvals++; return false; } };
  const insideFile = path.join(workspace, 'inside.txt'), outsideFile = path.join(outside, 'registry.txt');
  const outsideEFile = path.join(outside, 'module.ec');
  await writeFile(outsideEFile, 'binary fixture');
  const ecodeDir = path.join(workspace, 'ecode-project'), ecodeSource = path.join(ecodeDir, 'src', 'main.txt');
  await mkdir(path.dirname(ecodeSource), { recursive: true });
  await writeFile(ecodeSource, '子程序 入口');
  ecodeMap = {
    success: true, ecode_dir: ecodeDir, source_file_count: 1, skipped_module_file_count: 0,
    support_libraries: [], assemblies: [], entrypoints: [], recommended_read_order: [],
    source_files: [{ path: ecodeSource, relative_path: 'src/main.txt', kind: '普通程序集', chars: 7, lines: 1, support_libraries: [], assembly: null, assembly_variables: [], subprograms: [] }],
    summary: 'fixture',
  };
  for (const toolName of ['analyze_ecode_project', 'inspect_ecode_context']) {
    const permitCount = nativePermitRequests.size;
    const result = await api.executeTool(toolName, `permission-${toolName}`, {
      ecode_dir: ecodeDir, include_modules: false, max_files: 1,
      ...(toolName === 'inspect_ecode_context' ? { max_snippets: 1 } : {}),
    }, ctx);
    assert.equal(result.ok, true, result.error);
    const nativeCalls = [...nativePermitRequests.values()].slice(permitCount);
    assert(nativeCalls.some(call => call.command === 'summarize_ecode_project_for_agent' && call.payload.maxFiles === 0));
    assert(nativeCalls.some(call => call.command === 'read_text_file_for_agent' && call.payload.filePath === ecodeSource));
  }
  console.log('PASS ECode analysis and context reads carry scoped native permits');
  const jingyiPermitCount = nativePermitRequests.size;
  const jingyiSearch = await api.executeTool('search_jingyi_module', 'jingyi-permission', { query: '网页_访问', limit: 4 }, ctx);
  assert.equal(jingyiSearch.ok, true, jingyiSearch.error);
  const jingyiNativeCall = [...nativePermitRequests.values()].slice(jingyiPermitCount).find(call => call.command === 'search_jingyi_module_rust');
  assert(jingyiNativeCall);
  assert.deepEqual(jingyiNativeCall.payload, { query: '网页_访问', limit: 4 });
  console.log('PASS Jingyi knowledge search carries its scoped native permit');
  assert.equal((await api.executeTool('save_text_file', 'inside', { path: insideFile, content: 'inside' }, ctx)).ok, true);
  assert.equal(approvals, 0); assert.equal(await readFile(insideFile, 'utf8'), 'inside');
  assert.equal((await api.executeTool('save_text_file', 'outside-denied', { path: outsideFile, content: 'denied' }, ctx)).ok, false);
  assert.equal(nativeWrites, 1); assert.equal(approvals, 1); await assert.rejects(readFile(outsideFile), /ENOENT/);
  ctx.requestPermissionApproval = async () => { approvals++; return true; };
  assert.equal((await api.executeTool('save_text_file', 'outside-approved', { path: outsideFile, content: 'approved' }, ctx)).ok, true);
  assert.equal(await readFile(outsideFile, 'utf8'), 'approved');
  assert.equal((await api.executeTool('save_text_file', 'outside-again', { path: outsideFile, content: 'again' }, ctx)).ok, true);
  assert.equal(approvals, 3, 'approval must be requested again for the next call');
  ctx.requestPermissionApproval = async () => { approvals++; mode = 'read-only'; return true; };
  assert.equal((await api.executeTool('save_text_file', 'downgrade-wait', { path: outsideFile, content: 'unsafe' }, ctx)).ok, false);
  assert.equal(await readFile(outsideFile, 'utf8'), 'again');
  const count = nativeWrites;
  for (const name of ['save_text_file', 'export_efile_to_ecode', 'compile_efile', 'generate_efile_from_code', 'closed_loop_build']) assert.equal((await api.executeTool(name, name, {}, ctx)).ok, false);
  assert.equal(nativeWrites, count);
  assert.equal((await api.executeTool('read_file', 'read-outside', { file_path: outsideFile }, ctx)).ok, true);
  const parsePermitCount = nativePermitRequests.size;
  const parsed = await api.executeTool('parse_efile', 'parse-readonly', { target_path: outsideEFile }, ctx);
  assert.equal(api.isReadOnlyTool('parse_efile'), true);
  assert.equal(parsed.ok, true, parsed.error);
  assert.equal(parsed.content.output, '解析到的易语言源码');
  assert([...nativePermitRequests.values()].slice(parsePermitCount).some(call => call.command === 'parse_efile' && call.payload.filePath === outsideEFile));
  const readOnlyBrowsePermitCount = nativePermitRequests.size;
  const readOnlyBrowse = await api.executeTool('list_workspace_files', 'outside-browse-read-only', { directory: outside }, ctx);
  assert.equal(readOnlyBrowse.ok, true, readOnlyBrowse.error);
  assert([...nativePermitRequests.values()].slice(readOnlyBrowsePermitCount).some(call => call.command === 'list_workspace_directory' && call.payload.directory === outside && call.payload.allowOutside === true));
  mode = 'workspace-write';
  const workspaceBrowsePermitCount = nativePermitRequests.size;
  const workspaceBrowse = await api.executeTool('list_workspace_files', 'outside-browse-workspace-write', { directory: outside }, ctx);
  assert.equal(workspaceBrowse.ok, true, workspaceBrowse.error);
  assert([...nativePermitRequests.values()].slice(workspaceBrowsePermitCount).some(call => call.command === 'list_workspace_directory' && call.payload.directory === outside && call.payload.allowOutside === true));
  mode = 'danger-full-access';
  const browsePermitCount = nativePermitRequests.size;
  const browsed = await api.executeTool('list_workspace_files', 'outside-browse-full', { directory: outside }, ctx);
  assert.equal(browsed.ok, true, browsed.error);
  assert.equal(browsed.content.entries[0].name, 'fixture.ec');
  assert([...nativePermitRequests.values()].slice(browsePermitCount).some(call => call.command === 'list_workspace_directory' && call.payload.directory === outside && call.payload.allowOutside === true));
  assert.equal((await api.executeTool('save_text_file', 'full', { path: outsideFile, content: 'full' }, ctx)).ok, true);
  assert.equal(await readFile(outsideFile, 'utf8'), 'full');
  mode = 'workspace-write';
  const cancellation = new AbortController(); let approvalStarted;
  const approvalReady = new Promise(resolve => { approvalStarted = resolve; });
  const waiting = api.executeTool('save_text_file', 'cancel-approval', { path: outsideFile, content: 'cancelled' }, { ...ctx, signal: cancellation.signal, requestPermissionApproval: () => { approvalStarted(); return new Promise(() => {}); } });
  await approvalReady; cancellation.abort();
  const cancelled = await waiting; assert.equal(cancelled.ok, false); assert.match(cancelled.error, /取消/);
  assert.equal(await readFile(outsideFile, 'utf8'), 'full');
  ctx.requestPermissionApproval = async () => { approvals++; return true; };
  const snapshotPath = path.join(workspace, '.eagent', 'closed-loop', 'fixture.snapshot.json');
  await mkdir(path.dirname(snapshotPath), { recursive: true });
  const snapshotHash = createHash('sha256').update('restored').digest('hex');
  await writeFile(snapshotPath, JSON.stringify({ version: 1, workflow_id: 'fixture', project_dir: workspace, root_hash: snapshotHash, file_count: 1, total_bytes: 8, complete: true, files: [{ relative_path: 'inside.txt', absolute_path: insideFile, bytes: 8, hash: snapshotHash }] }));
  const restoreArgs = { workflow_id: 'fixture', ecode_dir: workspace, snapshot_path: snapshotPath, expected_current_hashes: [{ relative_path: 'inside.txt', current_hash: createHash('sha256').update(await readFile(insideFile)).digest('hex') }], allow_create_deleted: true };
  assert.equal((await api.executeTool('restore_project_snapshot', 'restore-missing-cas', { workflow_id: 'fixture', ecode_dir: workspace, snapshot_path: snapshotPath }, ctx)).ok, false);
  const restored = await api.executeTool('restore_project_snapshot', 'restore', restoreArgs, ctx);
  assert.equal(restored.ok, true, restored.error);
  assert.equal(await readFile(insideFile, 'utf8'), 'restored');
  mode = 'danger-full-access';
  const extensionCtx = { ...ctx, extensionTools: Object.fromEntries(api.EXTENSION_TOOLS.map(tool => [tool.definition.name, tool])) };
  assert.equal((await api.executeTool('run_command', 'spoof', { executable: process.execPath, args: ['-e', ''], operation: 'scope.close', scopeId: 'read' }, extensionCtx)).ok, false, 'reserved model arguments cannot replace scope/operation');
  assert(runtime.scopes.has('read'));
  console.log('PASS real registry: readonly export/build denial, external read, native metadata, approve/reject/reconfirm and pending downgrade');
  for (const [approvalMode, location] of [['workspace-write', outside], ['workspace-write', workspace], ['danger-full-access', outside]]) {
    mode = approvalMode;
    for (const allow of [false, true]) {
      const target = path.join(location, `source-optin-${approvalMode}-${allow}.txt`);
      const sourceRequest = { toolName: 'save_text_file', summary: 'Source review fixture', targetPath: target, diffPreview: '+ expected exact source', diagnostics: ['fixture diagnostic'] };
      let asks = 0; const beforeWrites = nativeWrites, beforeEvents = events.length;
      const result = await api.executeTool('save_text_file', 'source-optin', { path: target, content: 'reviewed source' }, { ...ctx, requireSourceApproval: true, sourceApprovalRequest: sourceRequest, requestPermissionApproval: async request => {
        asks++; assert.equal(nativeWrites, beforeWrites, 'approval must precede native write');
        assert.equal(request.diffPreview, sourceRequest.diffPreview); assert.deepEqual(request.diagnostics, sourceRequest.diagnostics); assert.equal(request.targetPath, target); assert.match(request.summary, /Source review fixture/);
        if (approvalMode === 'workspace-write' && location === outside) assert.match(request.summary, /工作区外/);
        return allow;
      } });
      assert.equal(asks, 1, `${approvalMode} must merge source review and scope approval exactly once`);
      assert.equal(result.ok, allow, result.error);
      assert.equal(nativeWrites - beforeWrites, allow ? 1 : 0);
      assert.equal(events.slice(beforeEvents).filter(event => event === 'scope.call.approve').length, allow ? 1 : 0);
      if (allow) assert.equal(await readFile(target, 'utf8'), 'reviewed source'); else await assert.rejects(readFile(target), /ENOENT/);
    }
  }
  mode = 'danger-full-access';
  for (const allow of [false, true]) {
    const target = path.join(outside, `source-optin-no-scope-${allow}.txt`); noScopeTargets.add(target);
    let asks = 0; const beforeWrites = nativeWrites, beforeEvents = events.length;
    const result = await api.executeTool('save_text_file', 'source-optin-no-scope', { path: target, content: 'scope-less reviewed source' }, { ...ctx, scopeId: undefined, requireSourceApproval: true, sourceApprovalRequest: { toolName: 'save_text_file', summary: 'Scope-less source review', targetPath: target }, requestPermissionApproval: async request => { asks++; assert.equal(nativeWrites, beforeWrites); assert.equal(request.targetPath, target); return allow; } });
    assert.equal(asks, 1, 'full access with no scope must still honor source review opt-in');
    assert.equal(result.ok, allow, result.error); assert.equal(nativeWrites - beforeWrites, allow ? 1 : 0);
    assert.equal(events.length, beforeEvents, 'no scope must not mint native scope approvals');
    if (allow) assert.equal(await readFile(target, 'utf8'), 'scope-less reviewed source'); else await assert.rejects(readFile(target), /ENOENT/);
  }
  console.log('PASS unified source opt-in and scope confirmation: one question per call, exact source context, refusal writes zero, full access with or without scope still asks');
  clearTauriMocks();
  assert(events.includes('scope.call.approve'));
  console.log('PASS session permissions complete; fixtures and children stay inside project .tmp');
} finally {
  clearTauriMocks(); await runtime.close();
  if (transport) await transport.close();
  if (web) await new Promise(resolve => web.close(resolve));
  await rm(temp, { recursive: true, force: true });
}
