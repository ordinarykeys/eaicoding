import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// Compile the actual coordinator and tool executor. Only the native boundary,
// stores and unrelated search/archive dependencies are replaced. No Git or
// filesystem algorithm is reimplemented here; Rust owns those integration tests.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixtureKey = Symbol.for('eaicoding.test.session-history-service');
const previousGlobal = Object.getOwnPropertyDescriptor(globalThis, fixtureKey);
const fixtureRef = "const fixture = globalThis[Symbol.for('eaicoding.test.session-history-service')];";
const replacements = new Map([
  ['@tauri-apps/api/core', fixtureRef + ' export const invoke = (command, args) => fixture.invoke(command, args);'],
  ['@tauri-apps/plugin-dialog', "export const open = () => { throw new Error('Unexpected native dialog'); }; export const save = open;"],
  ['@/stores/chat', fixtureRef + ' export const useChatStore = { getState: () => fixture.chat };'],
  ['@/stores/settings', fixtureRef + ' export const useSettingsStore = { getState: () => fixture.settings };'],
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
    "export * from './src/services/session-history';",
    "export { executeTool } from './src/services/agent/tools';",
    "export { EXTENSION_TOOLS } from './src/services/agent/extensions';",
  ].join('\n') },
  plugins: [{ name: 'session-history-memory-fixture', setup(builder) {
    builder.onResolve({ filter: /.*/ }, args => replacements.has(args.path) ? { path: args.path, namespace: 'history-fixture' } : undefined);
    builder.onLoad({ filter: /.*/, namespace: 'history-fixture' }, args => ({ contents: replacements.get(args.path), loader: 'js' }));
  } }],
});
const moduleUrl = 'data:text/javascript;base64,' + Buffer.from(compiled.outputFiles[0].contents).toString('base64');
let fixtureSequence = 0;
after(() => {
  if (previousGlobal) Object.defineProperty(globalThis, fixtureKey, previousGlobal);
  else delete globalThis[fixtureKey];
});

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
async function within(promise, label) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Timed out: ' + label)), 3000); })]); }
  finally { clearTimeout(timer); }
}
const turn = () => new Promise(resolve => setImmediate(resolve));
const copy = value => structuredClone(value);
const session = (id = 'session') => ({ id, title: 'History fixture', messages: [], createdAt: 1, updatedAt: 1 });
const message = (id, content, checkpointId) => ({ id, role: 'user', content, timestamp: 1, ...(checkpointId ? { historyCheckpointId: checkpointId } : {}) });
const names = env => env.calls.map(call => call.command);
const callsFor = (env, command) => env.calls.filter(call => call.command === command);
const eventIndex = (env, command, phase = 'start') => env.events.findIndex(event => event.command === command && event.phase === phase);
const check = (name, run) => test(name, { timeout: 10000 }, run);

async function fixture() {
  const env = { calls: [], events: [], handlers: new Map(), gates: new Map(), checkpoints: new Map(), operations: new Map(), pending: [], checkpointSequence: 0, settings: {} };
  env.chat = { sessions: [], updates: [], updateMessage(sessionId, messageId, patch) {
    const current = this.sessions.find(item => item.id === sessionId)?.messages.find(item => item.id === messageId);
    assert(current, 'warning must update an existing message in its own session');
    Object.assign(current, patch); this.updates.push({ sessionId, messageId, patch: copy(patch) });
  } };
  env.hold = command => {
    const entered = deferred(), released = deferred();
    const gates = env.gates.get(command) ?? []; gates.push({ entered, released }); env.gates.set(command, gates);
    return { entered: entered.promise, release: () => released.resolve() };
  };
  env.clear = () => { env.calls.length = 0; env.events.length = 0; };
  env.reply = (command, args) => {
    const request = args?.request;
    switch (command) {
      case 'session_history_checkpoint': {
        const checkpointId = request.sessionId + '-checkpoint-' + ++env.checkpointSequence;
        env.checkpoints.set(checkpointId, copy(request.session)); return { checkpointId };
      }
      case 'session_history_seal': return undefined;
      case 'session_history_prepare': env.operations.set(request.operationId, copy(request)); return undefined;
      case 'session_history_complete':
      case 'session_history_cancel_operation': {
        const prepared = env.operations.get(request.operationId);
        assert(prepared, 'finish must reference a successfully prepared operation');
        assert.equal(request.sessionId, prepared.sessionId); assert.equal(request.checkpointId, prepared.checkpointId);
        env.operations.delete(request.operationId); return undefined;
      }
      case 'session_history_restore': {
        const snapshot = env.checkpoints.get(request.checkpointId); assert(snapshot, 'restore requires an existing checkpoint');
        env.pending.push({ workspaceRoot: request.workspaceRoot, sessionId: request.sessionId, checkpointId: request.checkpointId, session: copy(snapshot) });
        return { session: copy(snapshot), checkpointId: request.checkpointId, restoredFiles: 1, deletedFiles: 0 };
      }
      case 'session_history_recover_pending': return { complete: true, interruptedCheckpoints: [] };
      case 'session_history_pending_restores': return { complete: true, restores: copy(env.pending) };
      case 'session_history_ack_restore': env.pending = env.pending.filter(item => item.sessionId !== request.sessionId || item.checkpointId !== request.checkpointId); return undefined;
      case 'session_history_delete': {
        for (const [id, snapshot] of env.checkpoints) if (snapshot.id === request.sessionId) env.checkpoints.delete(id);
        env.pending = env.pending.filter(item => item.sessionId !== request.sessionId); return undefined;
      }
      case 'session_history_roots': return { complete: true, sessions: [] };
      case 'write_text_file': return { path: args.filePath, bytes: Buffer.byteLength(args.content ?? '', 'utf8') };
      case 'apply_text_patch_for_agent': return { path: args.filePath, replacements: 1 };
      case 'compile_efile': return { success: true, output_path: args.outputPath };
      case 'agent_runtime_request': {
        if (args.input.operation === 'scope.call.open') return { approvalRequired: false };
        if (args.input.operation === 'scope.command.open') return { commandId: `fixture-native-${env.calls.length}` };
        if (args.input.operation === 'command.run') return { exitCode: 0, stdout: 'fixture command', stderr: '' };
        if (['scope.update', 'scope.call.approve', 'scope.check', 'scope.call.close'].includes(args.input.operation)) return undefined;
        break;
      }
      case 'cancel_agent_task': return undefined;
    }
    throw new Error('Unexpected native IPC: ' + command);
  };
  env.invoke = async (command, args) => {
    const call = { command, args: copy(args) }; env.calls.push(call); env.events.push({ command, phase: 'start' });
    try {
      const gate = env.gates.get(command)?.shift();
      if (gate) { gate.entered.resolve(call); await gate.released.promise; }
      const handler = env.handlers.get(command);
      const result = await (handler ? handler(args, call) : env.reply(command, args));
      env.events.push({ command, phase: 'end' }); return copy(result);
    } catch (error) { env.events.push({ command, phase: 'error' }); throw error; }
  };
  globalThis[fixtureKey] = env;
  const api = await import(moduleUrl + '#fixture-' + ++fixtureSequence);
  return { env, api };
}
async function ready(id = 'session') {
  const { env, api } = await fixture(), current = session(id); env.chat.sessions.push(current);
  const context = await api.captureSessionCheckpoint(current, 'A', 'initial'); env.clear();
  return { env, api, current, context };
}
const bind = (api, id) => { const controller = new AbortController(); api.bindHistorySignal(controller.signal, id); return controller; };
const toolContext = (current, extra = {}) => ({ sessionId: current.id, userInput: 'fixture request', allowDialog: false, workspaceRoot: 'A', permissionMode: 'danger-full-access', ...extra });

await check('session deletion waits for a protected write and its receipt, then clears only its own contexts and snapshots', async () => {
  const { env, api, current, context } = await ready();
  const other = await api.captureSessionCheckpoint(session('other'), 'B', 'other-message');
  env.clear();
  const entered = deferred(), release = deferred();
  const writing = api.withHistoryOperation(current.id, 'delete-after-write', ['A/source'], async () => { entered.resolve(); await release.promise; });
  await within(entered.promise, 'write before delete');
  const deleting = api.deleteSessionHistory(current.id); await turn();
  assert.deepEqual(names(env), ['session_history_prepare']);
  assert.deepEqual(api.getHistoryContext(current.id), context);
  release.resolve(); await writing; await deleting;
  assert.deepEqual(names(env), ['session_history_prepare', 'session_history_complete', 'session_history_delete']);
  assert.deepEqual(callsFor(env, 'session_history_delete')[0].args.request, { sessionId: current.id });
  assert.equal(api.getHistoryContext(current.id), undefined); assert.deepEqual(api.getHistoryContext('other'), other);
  assert.equal(env.checkpoints.has(context.checkpointId), false); assert.equal(env.checkpoints.has(other.checkpointId), true);
});

await check('workspace preflight permits idle session checkpoints but still blocks background scopes and unclaimed sessions', async () => {
  const { env, api, current } = await ready();
  const preflight = () => api.preflightWorkspaceHistoryDeletion('A', [current.id]);
  env.handlers.set('session_history_preflight_workspace_delete', () => {});
  await api.prepareScopeHistory('tool', current.id, 'A');
  await api.sealSessionHistory(current);
  await assert.rejects(preflight(), /未完成/);
  await api.completeScopeHistory('tool');
  await assert.rejects(api.preflightWorkspaceHistoryDeletion('A', []), /未完成/);
  await preflight();
  assert.equal(callsFor(env, 'session_history_preflight_workspace_delete').length, 1);
});

await check('session deletion refuses a background scope until all shared scopes have completed', async () => {
  const { env, api, current } = await ready();
  await api.prepareScopeHistory('first', current.id, 'A');
  await api.prepareScopeHistory('second', current.id, 'A');
  await assert.rejects(api.deleteSessionHistory(current.id), /后台工具/);
  await api.completeScopeHistory('first');
  await assert.rejects(api.deleteSessionHistory(current.id), /后台工具/);
  assert.equal(callsFor(env, 'session_history_delete').length, 0);
  await api.completeScopeHistory('second'); await api.deleteSessionHistory(current.id);
  assert.equal(callsFor(env, 'session_history_delete').length, 1);
});

await check('failed native deletion retains its context for retry and successful retry clears interrupted history', async () => {
  const { env, api, current, context } = await ready();
  env.handlers.set('session_history_recover_pending', () => ({ complete: true, interruptedCheckpoints: [context] }));
  await api.loadPendingHistoryRestores();
  assert.equal(api.hasInterruptedHistory(current.id, [context.checkpointId]), true);
  const version = api.historyVersion();
  env.handlers.set('session_history_delete', () => { throw new Error('history_delete_incomplete: retry deletion'); });
  await assert.rejects(api.deleteSessionHistory(current.id), /retry deletion/);
  assert.equal(api.historyVersion(), version); assert.deepEqual(api.getHistoryContext(current.id), context);
  env.handlers.delete('session_history_delete'); await api.deleteSessionHistory(current.id);
  assert.equal(api.historyVersion(), version + 1); assert.equal(api.getHistoryContext(current.id), undefined);
  assert.equal(api.hasInterruptedHistory(current.id, [context.checkpointId]), false);
  await api.deleteSessionHistory(current.id);
  const before = names(env).length; await assert.rejects(api.deleteSessionHistory(''), /会话标识/);
  assert.equal(names(env).length, before);
});

await check('checkpoint object and factory read the latest session at the queue boundary and seal the prior turn first', async () => {
  const { env, api, current, context } = await ready();
  const entered = deferred(), release = deferred();
  const blocked = api.serializeHistory(async () => { entered.resolve(); await release.promise; }); await entered.promise;
  const draft = { text: 'draft at enqueue', files: ['A/input.e'], images: [] };
  const objectCapture = api.captureSessionCheckpoint(current, 'A', 'object-turn', draft);
  let latest = current, factoryReads = 0;
  const factoryCapture = api.captureSessionCheckpoint(() => { factoryReads++; return latest; }, 'A', 'factory-turn');
  assert.equal(factoryReads, 0); assert.deepEqual(names(env), []);
  current.messages.push(message('late-object', 'finished before the queue became safe'));
  latest = { ...current, messages: [...current.messages, message('late-factory', 'new store object')], updatedAt: 2 };
  draft.text = 'mutated draft'; draft.files.push('A/late.e');
  release.resolve(); await blocked; const [objectContext, factoryContext] = await Promise.all([objectCapture, factoryCapture]);
  assert.equal(factoryReads, 1);
  assert.deepEqual(names(env), ['session_history_seal', 'session_history_checkpoint', 'session_history_seal', 'session_history_checkpoint']);
  const [oldSeal, objectCall, objectSeal, factoryCall] = env.calls.map(call => call.args.request);
  assert.equal(oldSeal.checkpointId, context.checkpointId); assert.equal(objectSeal.checkpointId, objectContext.checkpointId);
  assert.deepEqual(objectCall.session.messages.map(item => item.id), ['late-object']);
  assert.deepEqual(oldSeal.session, objectCall.session); assert.deepEqual(objectSeal.session, factoryCall.session);
  assert.deepEqual(factoryCall.session.messages.map(item => item.id), ['late-object', 'late-factory']);
  assert.deepEqual(objectCall.session.historyDraft, { text: 'draft at enqueue', files: ['A/input.e'], images: [] });
  assert.equal(factoryCall.session.historyDraft, undefined); assert.deepEqual(api.getHistoryContext(current.id), factoryContext);
  current.messages[0].content = 'after checkpoint'; assert.notEqual(objectCall.session.messages[0].content, current.messages[0].content);
});

await check('abort while native prepare is pending cancels the reservation without dispatching or completing', async () => {
  const { env, api, current, context } = await ready(); const controller = bind(api, current.id), gate = env.hold('session_history_prepare');
  let dispatched = 0;
  const pending = api.invokeHistoryNative('write_text_file', { filePath: 'A/source.e', content: 'changed' }, controller.signal, async () => { dispatched++; });
  const rejected = assert.rejects(pending, { name: 'AbortError' });
  await within(gate.entered, 'prepare before abort'); controller.abort(); await turn();
  assert.equal(dispatched, 0); assert.deepEqual(names(env), ['session_history_prepare']);
  gate.release(); await rejected;
  assert.equal(dispatched, 0); assert.deepEqual(names(env), ['session_history_prepare', 'session_history_cancel_operation']);
  assert.equal(env.calls[1].args.request.checkpointId, context.checkpointId); assert.equal(env.operations.size, 0);
});

await check('abort after dispatch waits for the action and receipt before a queued restore', async () => {
  const { env, api, current, context } = await ready(); const controller = bind(api, current.id), gate = env.hold('write_text_file');
  let settled = false;
  const pending = api.invokeHistoryNative('write_text_file', { filePath: 'A/source.e', content: 'late bytes' }, controller.signal, (args, protectedWrite) => {
    assert.equal(protectedWrite, true); return env.invoke('write_text_file', args);
  }).finally(() => { settled = true; });
  await within(gate.entered, 'native write dispatch'); controller.abort();
  const restore = api.restoreSessionHistory(context); await turn();
  assert.equal(settled, false); assert.deepEqual(names(env), ['session_history_prepare', 'write_text_file']);
  gate.release(); await pending; const restored = await restore;
  assert.equal(restored.session.id, current.id); assert.equal(api.getHistoryContext(current.id), undefined);
  assert.deepEqual(names(env), ['session_history_prepare', 'write_text_file', 'session_history_complete', 'session_history_restore']);
  assert(eventIndex(env, 'write_text_file', 'end') < eventIndex(env, 'session_history_complete'));
  assert(eventIndex(env, 'session_history_complete', 'end') < eventIndex(env, 'session_history_restore'));
  assert.equal(callsFor(env, 'session_history_ack_restore').length, 0);
});

await check('explicit native CAS or permission rejections cancel without a completion scan and the next native attempt can retry', async () => {
  for (const [command, conflict] of [['write_text_file', 'conflict: expected hash differs'], ['apply_text_patch_for_agent', new Error('conflict: source changed')], ['write_text_file', '权限已改变，原调用许可失效'], ['apply_text_patch_for_agent', new Error('原生调用权限已失效')]]) {
    const { env, api, current } = await ready(command); const controller = bind(api, current.id); let attempt = 0;
    env.handlers.set(command, args => { if (++attempt === 1) throw conflict; return env.reply(command, args); });
    const args = { filePath: 'A/source.e', content: 'retry', search: 'old', replace: 'new', expectedHash: 'hash' };
    const action = (resolved, protectedWrite) => { assert.equal(protectedWrite, true); return env.invoke(command, resolved); };
    await assert.rejects(api.invokeHistoryNative(command, args, controller.signal, action), error => error === conflict);
    assert.equal(callsFor(env, 'session_history_complete').length, 0); assert.equal(env.operations.size, 0);
    await api.invokeHistoryNative(command, args, controller.signal, action);
    assert.deepEqual(names(env), ['session_history_prepare', command, 'session_history_cancel_operation', 'session_history_prepare', command, 'session_history_complete']);
    const prepares = callsFor(env, 'session_history_prepare'); assert.notEqual(prepares[0].args.request.operationId, prepares[1].args.request.operationId);
    assert.equal(env.operations.size, 0);
  }
});

await check('uncertain native write failures still retain the actual completion scan', async () => {
  const { env, api, current } = await ready(); const controller = bind(api, current.id);
  const failure = new Error('write_verification_failed: bytes may already have changed');
  await assert.rejects(api.invokeHistoryNative('write_text_file', { filePath: 'A/source.e' }, controller.signal, async () => { throw failure; }), error => error === failure);
  assert.deepEqual(names(env), ['session_history_prepare', 'session_history_complete']);
  assert.equal(env.operations.size, 0);
});

await check('native path resolution forwards normalized B/foo.exe and protects only the returned write set', async () => {
  const { env, api, current, context } = await ready(); const controller = bind(api, current.id);
  const original = { filePath: 'A/source.e', outputPath: 'B/foo', staticLink: false };
  const resolved = { args: { ...original, outputPath: 'B/foo.exe' }, paths: ['B/foo.exe'] };
  env.handlers.set('session_history_native_paths', () => copy(resolved));
  const result = await api.invokeHistoryNative('compile_efile', original, controller.signal, (args, protectedWrite) => {
    assert.deepEqual(args, resolved.args); assert.equal(protectedWrite, true); return env.invoke('compile_efile', args);
  });
  assert.equal(result.output_path, 'B/foo.exe'); assert.equal(original.outputPath, 'B/foo');
  assert.deepEqual(names(env), ['session_history_native_paths', 'session_history_prepare', 'compile_efile', 'session_history_complete']);
  assert.deepEqual(env.calls[0].args.request, { command: 'compile_efile', args: original, workspaceRoot: 'A' });
  const prepared = env.calls[1].args.request; assert.deepEqual(prepared.paths, ['B/foo.exe']);
  assert.equal(prepared.checkpointId, context.checkpointId); assert(!prepared.paths.includes('A')); assert(!prepared.paths.includes('B'));
});

await check('snapshot creation protects only its manifest path and never expands to a project scan', async () => {
  const { env, api, current } = await ready(); const controller = bind(api, current.id);
  env.handlers.set('snapshot_project', () => ({ complete: true }));
  for (const [request, expectedPaths] of [
    [{ projectDir: 'A/project', snapshotPath: 'B/one.snapshot.json' }, ['B/one.snapshot.json']],
    [{ project_dir: 'A/project', snapshot_path: 'B/legacy.snapshot.json' }, ['B/legacy.snapshot.json']],
    [{ projectDir: 'A/project' }, []],
  ]) {
    env.clear(); const args = { request };
    const result = await api.invokeHistoryNative('snapshot_project', args, controller.signal, (resolved, protectedWrite) => {
      assert.equal(resolved, args); assert.equal(protectedWrite, true); return env.invoke('snapshot_project', resolved);
    });
    assert.equal(result.complete, true);
    assert.deepEqual(names(env), ['session_history_prepare', 'snapshot_project', 'session_history_complete']);
    assert.deepEqual(callsFor(env, 'session_history_prepare')[0].args.request.paths, expectedPaths);
    assert.equal(callsFor(env, 'session_history_native_paths').length, 0);
  }
});

await check('snapshot restore protects only explicit relative hash entries and rejects traversal before prepare or native dispatch', async () => {
  const { env, api, current } = await ready(); const controller = bind(api, current.id); let dispatched = 0;
  env.handlers.set('restore_project_snapshot', () => ({ restoredFiles: 2 }));
  const request = { projectDir: 'A/project', snapshotPath: 'B/project.snapshot.json', expectedCurrentHashes: [
    { relativePath: 'src/main.e', currentHash: 'existing-hash' }, { relativePath: 'new.e', currentHash: null },
  ], allowCreateDeleted: true };
  const action = (resolved, protectedWrite) => { dispatched++; assert.equal(protectedWrite, true); return env.invoke('restore_project_snapshot', resolved); };
  const restore = () => api.invokeHistoryNative('restore_project_snapshot', { request }, controller.signal, action);
  assert.equal((await restore()).restoredFiles, 2);
  assert.deepEqual(names(env), ['session_history_prepare', 'restore_project_snapshot', 'session_history_complete']);
  assert.deepEqual(callsFor(env, 'session_history_prepare')[0].args.request.paths, ['A/project/src/main.e', 'A/project/new.e']);
  assert.equal(callsFor(env, 'session_history_native_paths').length, 0);
  const validEntries = copy(request.expectedCurrentHashes);
  for (const relativePath of ['../escape.e', 'nested/../escape.e', 'nested\\..\\escape.e', '/absolute.e', '\\absolute.e', 'C:/absolute.e', 'C:\\absolute.e', '\\\\server\\share\\file.e', '']) {
    env.clear(); request.expectedCurrentHashes = [validEntries[0], { relativePath, currentHash: 'hash' }];
    await assert.rejects(restore(), /history_snapshot_restore_path_invalid/); assert.deepEqual(names(env), []);
  }
  env.clear(); delete request.expectedCurrentHashes;
  await assert.rejects(restore(), /history_snapshot_restore_paths_required/); assert.deepEqual(names(env), []);
  assert.equal(dispatched, 1, 'invalid paths must never reach the native action');
  request.expectedCurrentHashes = validEntries; await restore(); assert.equal(dispatched, 2, 'path rejection must not poison the queue');
});

await check('queued broad tools use the checkpoint selected by steering and warn only its exact message', async () => {
  for (const appendMessage of [true, false]) {
    const { env, api, current, context } = await ready('broad-' + appendMessage);
    current.messages.push(message('old-turn', 'old user message', context.checkpointId));
    const entered = deferred(), release = deferred();
    const blocked = api.serializeHistory(async () => { entered.resolve(); await release.promise; }); await entered.promise;
    const steering = api.captureSessionCheckpoint(() => current, 'A', 'new-turn');
    const gate = env.hold('session_history_prepare');
    const extensionTools = Object.fromEntries(api.EXTENSION_TOOLS.map(tool => [tool.definition.name, tool]));
    const running = api.executeTool('run_command', 'broad-call', { executable: 'fixture-command', args: [] }, toolContext(current, { extensionTools }));
    release.resolve(); await blocked; const latest = await steering; const prepared = await within(gate.entered, 'broad operation after steering');
    assert.notEqual(latest.checkpointId, context.checkpointId); assert.equal(prepared.args.request.checkpointId, latest.checkpointId);
    if (appendMessage) current.messages.push(message('new-turn', 'new user message', latest.checkpointId));
    gate.release(); const result = await running; assert.equal(result.ok, true, result.error);
    assert.equal(current.messages[0].historyBroadChanges, undefined);
    assert.equal(api.getHistoryContext(current.id).checkpointId, latest.checkpointId);
    assert.equal(api.getHistoryContext(current.id).broadChanges, true, 'warning remains readable before the new user message has been appended');
    assert.deepEqual(env.chat.updates, appendMessage ? [{ sessionId: current.id, messageId: 'new-turn', patch: { historyBroadChanges: true } }] : []);
    assert.equal(callsFor(env, 'session_history_complete')[0].args.request.checkpointId, latest.checkpointId);
  }
});

await check('failed native prepare never dispatches and does not poison the serialized queue', async () => {
  const { env, api, current } = await ready(); const controller = bind(api, current.id), failure = new Error('prepare fixture failure'); let prepares = 0, firstDispatches = 0;
  env.handlers.set('session_history_prepare', args => { if (++prepares === 1) throw failure; return env.reply('session_history_prepare', args); });
  const first = api.invokeHistoryNative('write_text_file', { filePath: 'A/first.e' }, controller.signal, async () => { firstDispatches++; });
  const rejected = assert.rejects(first, error => error === failure);
  const next = api.invokeHistoryNative('write_text_file', { filePath: 'A/next.e', content: 'continued' }, controller.signal, args => env.invoke('write_text_file', args));
  await rejected; assert.equal((await next).path, 'A/next.e'); assert.equal(firstDispatches, 0);
  assert.deepEqual(names(env), ['session_history_prepare', 'session_history_prepare', 'write_text_file', 'session_history_complete']);
  assert.equal(env.operations.size, 0);
});

await check('unknown native write ranges fail closed and the next queued operation remains usable', async () => {
  const { env, api, current } = await ready(); const controller = bind(api, current.id); let dispatched = 0;
  env.handlers.set('session_history_native_paths', () => ({ args: {}, paths: null }));
  await assert.rejects(api.invokeHistoryNative('compile_efile', { outputPath: 'B/foo' }, controller.signal, async () => { dispatched++; }), /写入范围/);
  assert.equal(dispatched, 0); assert.deepEqual(names(env), ['session_history_native_paths']);
  await api.invokeHistoryNative('write_text_file', { filePath: 'A/next.e', content: 'ok' }, controller.signal, args => env.invoke('write_text_file', args));
  assert.equal(callsFor(env, 'session_history_complete').length, 1);
});

await check('restores stay pending until explicit acknowledgement and recovery must finish before pending records are read', async () => {
  const { env, api, current, context } = await ready();
  const restored = await api.restoreSessionHistory(context); assert.equal(restored.checkpointId, context.checkpointId);
  assert.equal(env.pending.length, 1); assert.equal(callsFor(env, 'session_history_ack_restore').length, 0);
  env.handlers.set('session_history_recover_pending', () => ({ complete: true, interruptedCheckpoints: [context] })); env.clear();
  const pending = await api.loadPendingHistoryRestores();
  assert.deepEqual(names(env), ['session_history_recover_pending', 'session_history_pending_restores']);
  assert.equal(pending[0].session.id, current.id); assert.equal(pending[0].checkpointId, context.checkpointId);
  assert.equal(api.hasInterruptedHistory(current.id, [context.checkpointId]), true);
  env.handlers.set('session_history_recover_pending', () => ({ complete: false, interruptedCheckpoints: [] })); env.clear();
  await assert.rejects(api.loadPendingHistoryRestores(), /核对完成/);
  assert.deepEqual(names(env), ['session_history_recover_pending']); assert.equal(env.pending.length, 1);
  assert.equal(api.hasInterruptedHistory(current.id, [context.checkpointId]), true, 'incomplete recovery must retain the last known interruption warning');
  env.handlers.set('session_history_recover_pending', () => ({ complete: true, interruptedCheckpoints: [context] }));
  env.handlers.set('session_history_pending_restores', () => ({ complete: false, restores: copy(env.pending) })); env.clear();
  await assert.rejects(api.loadPendingHistoryRestores(), /读取不完整/);
  assert.deepEqual(names(env), ['session_history_recover_pending', 'session_history_pending_restores']); assert.equal(env.pending.length, 1);
  env.handlers.delete('session_history_pending_restores');
  assert.deepEqual(await api.loadPendingHistoryRestores(), pending, 'retry must still expose the unacknowledged restore');
  assert.equal(callsFor(env, 'session_history_ack_restore').length, 0);
  await api.acknowledgeHistoryRestore(context); assert.equal(env.pending.length, 0);
  assert.equal(env.checkpoints.has(context.checkpointId), true, 'acknowledgement is not a history deletion');
});

await check('a mismatched restore response leaves the active checkpoint available for a safe retry', async () => {
  const { env, api, current, context } = await ready();
  env.handlers.set('session_history_restore', () => ({ session: session('other-session'), checkpointId: context.checkpointId }));
  await assert.rejects(api.restoreSessionHistory(context), /不匹配/); assert.deepEqual(api.getHistoryContext(current.id), context);
  assert.equal(callsFor(env, 'session_history_ack_restore').length, 0);
  env.handlers.delete('session_history_restore'); assert.equal((await api.restoreSessionHistory(context)).session.id, current.id);
});

await check('unbound signals, inactive sessions and read-only commands keep ordinary native calls free of history IPC', async () => {
  const { env, api, current } = await ready(); const args = { filePath: 'A/ordinary.e' };
  const active = bind(api, current.id), inactive = bind(api, 'no-checkpoint'), unbound = new AbortController();
  const removed = new AbortController(); const unbind = api.bindHistorySignal(removed.signal, current.id); unbind();
  for (const [command, signal] of [['write_text_file', undefined], ['write_text_file', unbound.signal], ['write_text_file', inactive.signal], ['write_text_file', removed.signal], ['read_text_file_for_agent', active.signal]]) {
    let calls = 0; const result = await api.invokeHistoryNative(command, args, signal, async (resolved, protectedWrite) => {
      calls++; assert.equal(resolved, args); assert.equal(protectedWrite, undefined); return 'ordinary result';
    });
    assert.equal(result, 'ordinary result'); assert.equal(calls, 1);
  }
  assert.deepEqual(names(env), []);
});

await check('real source tools wait for approval before preparing, then use their native checkpoint and call permit', async () => {
  for (const [toolName, nativeCommand, args] of [
    ['save_text_file', 'write_text_file', { path: 'A/reviewed.e', content: 'reviewed bytes', expected_hash: 'old-hash' }],
    ['apply_search_replace', 'apply_text_patch_for_agent', { path: 'A/reviewed.e', search: 'old', replace: 'new', expected_hash: 'old-hash' }],
  ]) {
    const { env, api, current, context } = await ready(toolName), approvalEntered = deferred(), decision = deferred(), prepare = env.hold('session_history_prepare');
    const scopeId = 'scope-' + toolName; let approvalCount = 0;
    const running = api.executeTool(toolName, 'source-review-call', args, toolContext(current, {
      scopeId, permissionMode: 'workspace-write', requireSourceApproval: true,
      sourceApprovalRequest: { toolName, summary: 'Review exact source', targetPath: args.path, diffPreview: '+ reviewed source' },
      requestPermissionApproval: request => { approvalCount++; assert.equal(request.diffPreview, '+ reviewed source'); assert.equal(request.targetPath, args.path); approvalEntered.resolve(); return decision.promise; },
    }));
    await within(approvalEntered.promise, 'source approval'); await turn();
    assert.equal(approvalCount, 1); assert.equal(callsFor(env, 'session_history_prepare').length, 0); assert.equal(callsFor(env, nativeCommand).length, 0);
    decision.resolve(true); await within(prepare.entered, 'prepare after approval');
    assert.equal(callsFor(env, nativeCommand).length, 0); prepare.release();
    const result = await running; assert.equal(result.ok, true, result.error);
    const native = callsFor(env, nativeCommand)[0], prepared = callsFor(env, 'session_history_prepare')[0];
    assert.equal(native.args.filePath, args.path); assert.equal(native.args.expectedHash, args.expected_hash);
    assert.deepEqual(prepared.args.request.paths, [args.path]); assert.equal(prepared.args.request.checkpointId, context.checkpointId);
    const opened = callsFor(env, 'agent_runtime_request').find(call => call.args.input.operation === 'scope.call.open');
    assert.equal(native.args.agentPermission.scopeId, scopeId);
    assert.equal(native.args.agentPermission.callId, opened.args.input.callId);
    assert.equal(native.args.agentPermission.commandId, native.args.commandId);
    assert.equal(native.args.requestId, undefined, 'protected native writes must wait for their real reply instead of cancellation-racing invokeTask');
    const approvedIndex = env.calls.findIndex(call => call.args?.input?.operation === 'scope.call.approve');
    assert(approvedIndex >= 0 && approvedIndex < env.calls.indexOf(prepared));
    assert(eventIndex(env, nativeCommand, 'end') < eventIndex(env, 'session_history_complete'));
    assert.equal(env.operations.size, 0);
  }
});

await check('rejected or cancelled source approval does not reserve history or dispatch a native write', async () => {
  for (const cancelled of [false, true]) {
    const { env, api, current } = await ready('approval-' + cancelled), entered = deferred(), decision = deferred(), controller = new AbortController();
    const running = api.executeTool('save_text_file', 'approval-not-granted', { path: 'A/denied.e', content: 'not written' }, toolContext(current, {
      signal: controller.signal, requireSourceApproval: true, requestPermissionApproval: () => { entered.resolve(); return decision.promise; },
    }));
    await within(entered.promise, 'approval not granted'); if (cancelled) controller.abort(); else decision.resolve(false);
    const result = await running; assert.equal(result.ok, false); assert.match(result.error, cancelled ? /取消/ : /未批准/);
    decision.resolve(false); assert.deepEqual(names(env), []);
  }
});

await check('real native tool cancellation returns promptly while history waits for late bytes before restore', async () => {
  const { env, api, current, context } = await ready(), controller = new AbortController(), write = env.hold('write_text_file');
  const running = api.executeTool('save_text_file', 'late-native-write', { path: 'A/late.e', content: 'late bytes' }, toolContext(current, { signal: controller.signal }));
  await within(write.entered, 'real tool native write'); controller.abort();
  const result = await within(running, 'cancelled tool result'); assert.equal(result.ok, false); assert.match(result.error, /取消/);
  const restored = api.restoreSessionHistory(context); await turn();
  assert.deepEqual(names(env), ['session_history_prepare', 'write_text_file']);
  write.release(); await within(restored, 'restore behind late native write');
  assert.deepEqual(names(env), ['session_history_prepare', 'write_text_file', 'session_history_complete', 'session_history_restore']);
  assert(eventIndex(env, 'write_text_file', 'end') < eventIndex(env, 'session_history_complete'));
  assert(eventIndex(env, 'session_history_complete', 'end') < eventIndex(env, 'session_history_restore'));
  assert.equal(callsFor(env, 'cancel_agent_task').length, 0); assert.equal(env.operations.size, 0);
});
