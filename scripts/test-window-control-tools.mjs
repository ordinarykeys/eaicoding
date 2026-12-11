import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { AgentRuntime } from '../runtime/agent-runtime.mjs';

// Compile the production registry, argument adapters, permission signals and history.
// IPC returns canned XML receipts; Rust tests own XML parsing and filesystem writes.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const key = Symbol.for('eaicoding.test.window-control-tools');
const previous = Object.getOwnPropertyDescriptor(globalThis, key);
const reference = "const fixture = globalThis[Symbol.for('eaicoding.test.window-control-tools')];";
const mocks = new Map([
  ['@tauri-apps/api/core', reference + ' export const invoke = (command, args) => fixture.invoke(command, args);'],
  ['@tauri-apps/plugin-dialog', "export const open = () => { throw new Error('Unexpected dialog'); }; export const save = open;"],
  ['@/stores/chat', reference + ' export const useChatStore = { getState: () => fixture.chat };'],
  ['@/stores/settings', reference + ' export const useSettingsStore = { getState: () => fixture.settings };'],
  ['./tool-output-tools', 'export const toolOutputTools = [];'],
  ['@/services/agent/knowledge/jingyi-data', 'export const JINGYI_ITEMS = [];'],
  ['@/services/agent/knowledge/jingyi-docs', "export const enrichJingyiItemsWithDocs = () => { throw new Error('Unexpected documentation search'); };"],
  ['@/services/agent/knowledge/jingyi-vector-search', "export const semanticSearchJingyiModule = () => { throw new Error('Unexpected vector search'); };"],
  ['@/services/knowledge/module-search', "export const searchUserModules = () => { throw new Error('Unexpected module search'); };"],
]);
const compiled = await build({
  absWorkingDir: root, write: false, bundle: true, platform: 'node', format: 'esm', target: 'node22',
  tsconfigRaw: { compilerOptions: { baseUrl: root, paths: { '@/*': ['src/*'] } } },
  stdin: { resolveDir: root, loader: 'ts', contents: [
    "export { TOOL_REGISTRY, TOOL_DEFINITIONS, executeTool, isReadOnlyTool } from './src/services/agent/tools';",
    "export { windowControlTools, windowControlReadNativeArgs, windowControlEditNativeArgs } from './src/services/agent/window-control-tools';",
    "export { validateToolArguments } from './src/services/agent/tool-schema';",
    "export { toolPermissionPaths, extensionRequest } from './src/services/agent/extensions';",
    "export * from './src/services/session-history';",
    "export { turnChanges, comparisonRows } from './src/lib/turn-changes';",
  ].join('\n') },
  plugins: [{ name: 'window-control-boundary-fixture', setup(builder) {
    builder.onResolve({ filter: /.*/ }, args => mocks.has(args.path) ? { path: args.path, namespace: 'window-fixture' } : undefined);
    builder.onLoad({ filter: /.*/, namespace: 'window-fixture' }, args => ({ contents: mocks.get(args.path), loader: 'js' }));
  } }],
});
const moduleUrl = 'data:text/javascript;base64,' + Buffer.from(compiled.outputFiles[0].contents).toString('base64');
const sha = 'a'.repeat(64), nextSha = 'b'.repeat(64);
const deletion = { op: 'delete', target: { name: '按钮1', native_id: 7 } };
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const copy = value => structuredClone(value);
const check = (name, run) => test(name, { timeout: 20000 }, run);
let fixtureSequence = 0;
after(() => { if (previous) Object.defineProperty(globalThis, key, previous); else delete globalThis[key]; });

async function fixture(run, { permissionMode = 'workspace-write', history = true } = {}) {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'eaicoding-window-tools-'));
  const workspaceRoot = path.join(temporary, 'workspace'), outsideRoot = path.join(temporary, 'outside');
  const runtime = new AgentRuntime(), controllers = new Map();
  const settings = { skillDirectories: [], disabledSkills: [], additionalRoots: [], commandsEnabled: false, allowedExecutables: [], mcpServers: [], idleTimeoutSeconds: 600 };
  const session = { id: 'window-test', permissionMode, title: 'Window fixture', messages: [], createdAt: 1, updatedAt: 1 };
  const env = { runtime, calls: [], pending: new Map(), settings: {}, nativeError: null, beforeNative: null, onPrepare: null, barrier: null, started: null };
  env.chat = { sessions: [session] };
  let api;
  env.invoke = async (command, args = {}) => {
    const payload = copy(args); env.calls.push({ command, args: payload });
    if (command === 'agent_runtime_request') {
      const controller = new AbortController(); if (args.requestId) controllers.set(args.requestId, controller);
      try { return await runtime.operate({ ...args.input, signal: controller.signal }, settings); }
      finally { if (args.requestId) controllers.delete(args.requestId); }
    }
    if (command === 'cancel_agent_task') { controllers.get(args.requestId)?.abort(); return; }
    if (command === 'session_history_checkpoint') return { checkpointId: 'window-checkpoint' };
    if (command === 'session_history_native_paths') {
      assert.equal(args.request.command, 'edit_window_controls_for_agent');
      return { args: copy(args.request.args), paths: [args.request.args.filePath] };
    }
    if (command === 'session_history_prepare') { env.pending.set(args.request.operationId, copy(args.request)); env.onPrepare?.(); return; }
    if (command === 'session_history_complete' || command === 'session_history_cancel_operation') {
      assert.deepEqual(env.pending.get(args.request.operationId), args.request); env.pending.delete(args.request.operationId); return;
    }
    if (!['read_window_controls_for_agent', 'edit_window_controls_for_agent'].includes(command)) throw new Error('Unexpected native IPC: ' + command);
    env.beforeNative?.(payload);
    // This boundary mock checks the approved full plan. Native enforcement has
    // separate Rust tests; these assertions catch frontend payload drift/forgery.
    const permission = payload.agentPermission;
    const scope = runtime.scopes.get(permission?.scopeId), call = scope?.calls.get(permission?.callId);
    if (!call || call.revision !== scope.revision) throw new Error('原生调用权限已失效');
    const approved = JSON.parse(call.arguments);
    const isRead = command === 'read_window_controls_for_agent';
    if (isRead ? call.toolName !== 'read_window_controls' : !['edit_window_controls', 'preview_window_control_edit'].includes(call.toolName)) throw new Error('调用许可未授权原生命令：' + command);
    const expected = isRead ? api.windowControlReadNativeArgs(approved) : api.windowControlEditNativeArgs(approved, call.toolName === 'preview_window_control_edit');
    if (payload.filePath !== expected.filePath) throw new Error('写入目标与批准调用不匹配');
    for (const [field, value] of Object.entries(expected)) if (JSON.stringify(payload[field]) !== JSON.stringify(value)) throw new Error('写入内容与批准调用不匹配：' + field);
    env.started?.resolve();
    if (env.nativeError) throw env.nativeError;
    if (env.barrier) {
      if (payload.requestId) {
        const controller = new AbortController(); controllers.set(payload.requestId, controller);
        try { await Promise.race([env.barrier.promise, new Promise((_, reject) => controller.signal.addEventListener('abort', () => reject(new DOMException('操作已取消', 'AbortError')), { once: true }))]); }
        finally { controllers.delete(payload.requestId); }
      } else await env.barrier.promise;
    }
    if (isRead) return { path: payload.filePath, code_hash: sha, bytes: 100, controls: { nodes: [{ name: '按钮1', native_id: 7 }], total: 1, next_offset: null } };
    return { path: payload.filePath, changed: true, dry_run: payload.dryRun, before_hash: sha, code_hash: payload.dryRun ? sha : nextSha, after_hash: nextSha, bytes: 99, changes: [{ op: 'delete', name: '按钮1' }], source_change: null,
      ...(!payload.dryRun ? { file_change: { path: payload.filePath, change_kind: 'modified', before_hash: sha, after_hash: nextSha } } : {}) };
  };
  try {
    await mkdir(workspaceRoot); await mkdir(outsideRoot);
    globalThis[key] = env; api = await import(moduleUrl + '#fixture-' + ++fixtureSequence);
    if (history) await api.captureSessionCheckpoint(session, workspaceRoot, 'window-input');
    await api.extensionRequest({ operation: 'scope.open', scopeId: 'window-scope', workspaceRoot, permissionMode, readOnly: permissionMode === 'read-only' });
    let sequence = 0;
    const ctx = { sessionId: session.id, scopeId: 'window-scope', workspaceRoot, permissionMode, userInput: '修改窗口', allowDialog: false };
    const xml = path.join(workspaceRoot, '窗口.xml');
    const plan = overrides => ({ path: xml, expected_hash: sha, operations: [copy(deletion)], ...overrides });
    const execute = (name, args, options = {}) => api.executeTool(name, 'window-call-' + ++sequence, args, { ...ctx, ...options });
    const natives = () => env.calls.filter(call => ['read_window_controls_for_agent', 'edit_window_controls_for_agent'].includes(call.command));
    const histories = command => env.calls.filter(call => command ? call.command === command : call.command.startsWith('session_history_'));
    await run({ api, env, ctx, xml, plan, execute, natives, histories, outsideRoot });
    await api.serializeHistory(async () => {});
    assert.equal(env.pending.size, 0, 'every prepared history operation must settle');
  } finally {
    env.barrier?.resolve();
    if (api) await api.serializeHistory(async () => {});
    await runtime.close(); await rm(temporary, { recursive: true, force: true });
  }
}

await check('all three production tools register correct capabilities and nested schema', async () => {
  await fixture(async ({ api }) => {
    for (const [name, readOnly] of [['read_window_controls', true], ['preview_window_control_edit', true], ['edit_window_controls', false]]) {
      const tool = api.TOOL_REGISTRY[name]; assert(tool); assert.equal(tool.readOnly, readOnly); assert.equal(tool.unconfined, false);
      assert.equal(api.isReadOnlyTool(name), readOnly); assert(api.TOOL_DEFINITIONS.includes(tool.definition));
    }
    const schema = api.TOOL_REGISTRY.edit_window_controls.definition.parameters;
    assert.equal(schema.additionalProperties, false); assert.equal(schema.properties.operations.maxItems, 50);
    assert.equal(schema.properties.operations.items.oneOf.length, 4);
    assert.deepEqual(api.TOOL_REGISTRY.preview_window_control_edit.definition.parameters, schema);
  });
});

await check('read defaults and selected pagination reach native once with trusted permission and no history', async () => {
  await fixture(async ({ xml, execute, natives, histories, api }) => {
    const result = await execute('read_window_controls', { path: xml }); assert(result.ok);
    assert.deepEqual(result.content.controls, { nodes: [{ name: '按钮1', native_id: 7 }], total: 1, next_offset: null });
    assert.equal(natives().length, 1);
    const first = natives()[0].args; assert.deepEqual({ filePath: first.filePath, selector: first.selector, offset: first.offset, limit: first.limit }, { filePath: xml, selector: null, offset: 0, limit: 100 });
    assert.equal(first.agentPermission.scopeId, 'window-scope'); assert(first.requestId);
    await execute('read_window_controls', { path: xml, selector: { name: '按钮1', native_id: -2147483648 }, offset: 25, limit: 200 });
    assert.equal(natives()[1].args.selector.native_id, -2147483648); assert.equal(natives()[1].args.offset, 25);
    assert.equal(histories('session_history_prepare').length, 0);
    assert.deepEqual(api.toolPermissionPaths('read_window_controls', { path: xml }), [{ path: xml, write: false }]);
  });
});

await check('schema and direct adapters reject malformed fields, selectors, numbers and operation shapes', async () => {
  await fixture(async ({ api, xml, plan, execute, natives, histories }) => {
    const badReads = [{ path: 'relative.xml' }, { path: 'C:relative.xml' }, { path: 'C:/code.txt' }, { path: xml, selector: {} }, { path: xml, selector: null }, { path: xml, selector: { name: '' } }, { path: xml, selector: { native_id: 2147483648 } }, { path: xml, selector: { native_id: 1.5 } }, { path: xml, selector: { unknown: 'x' } }, { path: xml, offset: -1 }, { path: xml, offset: 0.5 }, { path: xml, limit: 0 }, { path: xml, limit: 201 }, { path: xml, extra: true }];
    for (const args of badReads) { assert.throws(() => api.windowControlReadNativeArgs(args)); assert.equal((await execute('read_window_controls', args)).ok, false); }
    const badOperations = [null, { op: 'unknown', target: { name: 'a' } }, { op: 'delete', target: {} }, { op: 'delete', target: { native_id: '7' } }, { op: 'delete', target: { name: '  ' } }, { ...deletion, extra: true }, { op: 'set_attributes', target: { name: 'a' }, attributes: { 左边: 1 } }, { op: 'set_attributes', target: { name: 'a' }, attributes: [] }, { op: 'move', target: { name: 'a' } }, { op: 'move', target: { name: 'a' }, before: { name: 'b' }, after: { name: 'c' } }, { op: 'move', target: { name: 'a' }, before: {} }, { op: 'insert', parent: { name: 'a' }, xml: '' }, { op: 'insert', parent: { name: 'a' }, before: { name: 'b' }, after: { name: 'c' }, xml: '<按钮/>' }, { op: 'insert', parent: {}, xml: '<按钮/>' }, { op: 'insert', parent: { name: 'a' }, xml: '<!-- comment --><按钮/>' }, { op: 'insert', parent: { name: 'a' }, xml: '汉'.repeat(22000) }];
    const badPlans = [plan({ expected_hash: 'stale' }), plan({ expected_hash: sha + '0' }), plan({ expected_hash: undefined }), plan({ operations: [] }), plan({ operations: Array.from({ length: 51 }, () => deletion) }), plan({ dry_run: 'true' }), plan({ expectedHash: sha }), plan({ agentPermission: { scopeId: 'forged', callId: 'forged' } }), ...badOperations.map(operation => plan({ operations: [operation] }))];
    for (const args of badPlans) { assert.throws(() => api.windowControlEditNativeArgs(args)); assert.equal((await execute('edit_window_controls', args)).ok, false); }
    assert.equal(natives().length, 0); assert.equal(histories('session_history_prepare').length, 0);
  });
});

await check('full edit plans preserve exact attribute strings, XML and snake_case selector IDs', async () => {
  await fixture(async ({ api, plan, execute, natives }) => {
    const operations = [{ op: 'set_attributes', target: { name: '按钮1' }, attributes: { 标题: '  保留空白\r\n', 左边: '0', 备注: '' } }, deletion, { op: 'move', target: { native_id: 7 }, after: { name: '按钮2' } }, { op: 'insert', parent: { name: '_启动窗口' }, before: { native_id: 8 }, xml: '<按钮 名称="新按钮" 原生ID="9"/>\r\n' }];
    const args = plan({ operations }); const mapped = api.windowControlEditNativeArgs(args);
    assert.notEqual(mapped.operations, operations); assert.deepEqual(mapped.operations, operations);
    assert.equal((await execute('edit_window_controls', args)).ok, true);
    assert.deepEqual(natives()[0].args.operations, operations); assert.equal(natives()[0].args.expectedHash, sha);
    assert(!('expected_hash' in natives()[0].args)); assert(!('nativeId' in natives()[0].args.operations[1].target));
  });
});

await check('absolute Windows paths and inclusive UTF-8/operation limits survive the adapter unchanged', async () => {
  await fixture(async ({ api, plan }) => {
    const slash = String.fromCharCode(92);
    for (const filename of ['D:' + slash + 'workspace' + slash + '窗口.xml', slash.repeat(2) + 'server' + slash + 'share' + slash + '窗口.xml', '/workspace/窗口.xml'])
      assert.equal(api.windowControlReadNativeArgs({ path: filename }).filePath, filename);
    for (const filename of [slash + 'relative.xml', 'D:relative.xml', ' ' + plan().path, plan().path + String.fromCharCode(0)])
      assert.throws(() => api.windowControlReadNativeArgs({ path: filename }));
    const xml = '<按钮 标题="' + '汉'.repeat(21836) + '"/>';
    const bytes = Buffer.byteLength(xml); assert(bytes <= 65536);
    const padded = xml + ' '.repeat(65536 - bytes); assert.equal(Buffer.byteLength(padded), 65536);
    const insert = { op: 'insert', parent: { name: '_启动窗口' }, xml: padded };
    assert.equal(api.windowControlEditNativeArgs(plan({ operations: [insert] })).operations[0].xml, padded);
    assert.throws(() => api.windowControlEditNativeArgs(plan({ operations: [{ ...insert, xml: padded + 'x' }] })));
    assert.equal(api.windowControlEditNativeArgs(plan({ operations: Array.from({ length: 50 }, () => deletion) })).operations.length, 50);
  });
});

await check('read-only preview forces dryRun even when false, dispatches once and never prepares history', async () => {
  await fixture(async ({ plan, execute, natives, histories }) => {
    for (const supplied of [undefined, false, true]) {
      const args = plan(supplied === undefined ? {} : { dry_run: supplied });
      const before = natives().length; const result = await execute('preview_window_control_edit', args);
      assert(result.ok); assert.equal(natives().length, before + 1); assert.equal(natives().at(-1).args.dryRun, true);
      assert(natives().at(-1).args.agentPermission); assert(natives().at(-1).args.requestId);
      assert.equal(result.content.code_hash, sha); assert.equal(result.content.after_hash, nextSha); assert(!result.content.file_change);
    }
    assert.equal(histories('session_history_prepare').length, 0);
    assert.equal((await execute('edit_window_controls', plan())).ok, false);
  }, { permissionMode: 'read-only' });
});

await check('commit coordinates actual history planner, protected dispatch and final receipt in order', async () => {
  await fixture(async ({ api, env, xml, plan, execute, natives, histories }) => {
    const result = await execute('edit_window_controls', plan()); assert(result.ok);
    assert.deepEqual(api.toolPermissionPaths('edit_window_controls', plan()), [{ path: xml, write: true }]);
    assert.equal(natives().length, 1); assert(!natives()[0].args.requestId, 'protected write uses uncancelled core IPC');
    assert.equal(histories('session_history_native_paths').length, 1); assert.deepEqual(histories('session_history_prepare')[0].args.request.paths, [xml]);
    assert.equal(histories('session_history_complete').length, 1);
    const indices = ['session_history_native_paths', 'session_history_prepare', 'edit_window_controls_for_agent', 'session_history_complete'].map(command => env.calls.findIndex(call => call.command === command));
    assert(indices.every((index, at) => index >= 0 && (at === 0 || index > indices[at - 1])), 'history prepares before protected IPC and completes after it');
    assert.equal(result.content.code_hash, nextSha); assert.equal(result.content.source_change, undefined); assert(!result.sourceChange);
    const changes = api.turnChanges({ steps: [{ toolResults: [result] }] }); assert.equal(changes.length, 1);
    assert.deepEqual(changes[0], { path: xml, before: null, after: null, content_omitted: true, before_hash: sha, after_hash: nextSha });
    assert.equal(api.comparisonRows(changes[0]), null); assert(!JSON.stringify(result).includes('<按钮'));
  });
});

await check('edit dry_run is cancellable validation with read paths and no history or changed-file record', async () => {
  await fixture(async ({ api, xml, plan, execute, natives, histories }) => {
    const result = await execute('edit_window_controls', plan({ dry_run: true })); assert(result.ok);
    assert.deepEqual(api.toolPermissionPaths('edit_window_controls', plan({ dry_run: true })), [{ path: xml, write: false }]);
    assert.equal(natives().length, 1); assert(natives()[0].args.requestId); assert.equal(natives()[0].args.dryRun, true);
    assert.equal(histories('session_history_prepare').length, 0); assert.deepEqual(api.turnChanges({ steps: [{ toolResults: [result] }] }), []);
  });
});

await check('workspace external writes require per-call approval while read and preview remain available', async () => {
  await fixture(async ({ plan, execute, outsideRoot, natives, histories }) => {
    const external = path.join(outsideRoot, 'external.xml'); let requests = 0;
    const rejected = await execute('edit_window_controls', plan({ path: external }), { requestPermissionApproval: async () => { requests++; return false; } });
    assert.equal(rejected.ok, false); assert.equal(requests, 1); assert.equal(natives().length, 0); assert.equal(histories('session_history_prepare').length, 0);
    assert.equal((await execute('read_window_controls', { path: external })).ok, true);
    assert.equal((await execute('preview_window_control_edit', plan({ path: external }))).ok, true);
    const approved = await execute('edit_window_controls', plan({ path: external }), { requestPermissionApproval: async request => { requests++; assert.equal(request.targetPath, external); return true; } });
    assert(approved.ok); assert.equal(requests, 2); assert.deepEqual(histories('session_history_prepare')[0].args.request.paths, [external]);
  });
});

await check('source approval includes window edits and binds original arguments despite caller mutation', async () => {
  await fixture(async ({ plan, execute, natives }) => {
    const args = plan(); let approved = 0;
    const result = await execute('edit_window_controls', args, { requireSourceApproval: true, requestPermissionApproval: async request => { approved++; assert.equal(request.toolName, 'edit_window_controls'); args.path = 'D:/unapproved.xml'; args.expected_hash = nextSha; args.operations[0].target.name = '伪造'; return true; } });
    assert(result.ok); assert.equal(approved, 1); assert.equal(natives()[0].args.expectedHash, sha); assert.equal(natives()[0].args.operations[0].target.name, '按钮1');
  });
});

await check('changed path, hash, operation and dryRun payloads cannot reuse an approved native plan', async () => {
  await fixture(async ({ env, plan, execute, histories }) => {
    const mutations = [payload => { payload.filePath = 'D:/unapproved.xml'; }, payload => { payload.expectedHash = nextSha; }, payload => { payload.operations[0].target.native_id = 8; }, payload => { payload.dryRun = true; }];
    for (const mutate of mutations) { env.beforeNative = mutate; const result = await execute('edit_window_controls', plan()); assert.equal(result.ok, false); assert.match(result.error, /批准调用不匹配/); }
    assert.equal(histories('session_history_cancel_operation').length, mutations.length); assert.equal(histories('session_history_complete').length, 0);
    env.beforeNative = payload => { payload.dryRun = false; }; assert.equal((await execute('preview_window_control_edit', plan())).ok, false);
  });
});

await check('native conflict errors remain failures and settle prepared history without a source receipt', async () => {
  await fixture(async ({ env, api, plan, execute, histories }) => {
    env.nativeError = new Error('conflict: XML changed after inspection');
    const result = await execute('edit_window_controls', plan()); assert.equal(result.ok, false); assert.match(result.error, /conflict:/);
    assert.equal(histories('session_history_complete').length, 1); assert.deepEqual(api.turnChanges({ steps: [{ toolResults: [result] }] }), []);
  });
});

await check('pre-aborted read, preview and edit dispatch no native work or history', async () => {
  await fixture(async ({ xml, plan, execute, natives, histories }) => {
    const controller = new AbortController(); controller.abort();
    for (const [name, args] of [['read_window_controls', { path: xml }], ['preview_window_control_edit', plan()], ['edit_window_controls', plan()]]) assert.equal((await execute(name, args, { signal: controller.signal })).ok, false);
    assert.equal(natives().length, 0); assert.equal(histories('session_history_prepare').length, 0);
  });
});

await check('cancellation after history preparation cancels operation before native dispatch', async () => {
  await fixture(async ({ env, plan, execute, natives, histories, api }) => {
    const controller = new AbortController(); env.onPrepare = () => controller.abort();
    assert.equal((await execute('edit_window_controls', plan(), { signal: controller.signal })).ok, false);
    await api.serializeHistory(async () => {}); assert.equal(natives().length, 0); assert.equal(histories('session_history_cancel_operation').length, 1);
  });
});

await check('protected native writes finish before history completes when the model wait is cancelled', async () => {
  await fixture(async ({ env, plan, execute, histories, api }) => {
    const controller = new AbortController(); env.barrier = deferred(); env.started = deferred();
    const pending = execute('edit_window_controls', plan(), { signal: controller.signal }); await env.started.promise; controller.abort();
    assert.equal((await pending).ok, false); assert.equal(histories('session_history_complete').length, 0); assert.equal(env.pending.size, 1);
    env.barrier.resolve(); await api.serializeHistory(async () => {}); assert.equal(histories('session_history_complete').length, 1); assert.equal(histories('cancel_agent_task').length, 0);
  });
});

await check('unprotected edit uses cancellable task IPC when no checkpoint exists', async () => {
  await fixture(async ({ env, plan, execute, natives, histories }) => {
    const controller = new AbortController(); env.barrier = deferred(); env.started = deferred();
    const pending = execute('edit_window_controls', plan(), { signal: controller.signal }); await env.started.promise; controller.abort();
    assert.equal((await pending).ok, false); assert(natives()[0].args.requestId); assert.equal(histories('cancel_agent_task').length, 1); assert.equal(histories('session_history_prepare').length, 0);
    env.barrier.resolve();
  }, { history: false });
});

await check('file receipts aggregate by path and original hash without inventing XML or recording previews', async () => {
  await fixture(async ({ api, xml, plan, execute }) => {
    const first = await execute('edit_window_controls', plan());
    const second = copy(first); second.content.file_change.path = xml.replaceAll(path.sep, '/').toUpperCase(); second.content.file_change.before_hash = nextSha; second.content.file_change.after_hash = 'c'.repeat(64);
    const changes = api.turnChanges({ steps: [{ toolResults: [first, second] }] }); assert.equal(changes.length, 1); assert.equal(changes[0].before_hash, sha); assert.equal(changes[0].after_hash, 'c'.repeat(64));
    assert.equal(changes[0].before, null); assert.equal(changes[0].after, null);
    second.content.file_change.after_hash = sha; assert.deepEqual(api.turnChanges({ steps: [{ toolResults: [first, second] }] }), []);
    for (const patch of [{ ok: false }, { content: { ...first.content, dry_run: true } }, { content: { ...first.content, changed: false } }, { toolName: 'preview_window_control_edit' }, { content: { ...first.content, file_change: { ...first.content.file_change, after_hash: 'bad' } } }]) assert.deepEqual(api.turnChanges({ steps: [{ toolResults: [{ ...first, ...patch }] }] }), []);
  });
});
