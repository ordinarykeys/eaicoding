import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { createToolOutputIdbFixture } from './helpers/tool-output-idb-fixture.mjs';

// Exercise production Zustand actions, split persistence and archive resources together.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
await mkdir(path.join(root, '.tmp'), { recursive: true });
const temp = await mkdtemp(path.join(root, '.tmp/session-lifecycle-'));
const fixture = createToolOutputIdbFixture();
const globals = new Map(['indexedDB', 'window', 'localStorage', '__TAURI_INTERNALS__'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
const local = new Map();
globalThis.indexedDB = fixture.indexedDB; globalThis.window = globalThis;
globalThis.localStorage = { getItem: key => local.get(key) ?? null, setItem: (key, value) => local.set(key, value), removeItem: key => local.delete(key) };
globalThis.__TAURI_INTERNALS__ = { invoke: async command => { assert.equal(command, 'sync_easy_language_env'); return null; } };
const CHAT = 'eaicoding-chat', INDEX = 'eaicoding-chat-index';
const sessionKey = id => 'eaicoding-chat-session:' + id;
const raw = key => { const value = fixture.storage.get(key); return value === undefined ? null : JSON.parse(value); };
const session = id => ({ id, title: id, messages: [{ id: id + '-message', role: 'user', content: id, timestamp: 1, historyCheckpointId: id + '-checkpoint', historyWorkspaceRoot: 'D:/project' }], workspacePath: 'D:/project', createdAt: 1, updatedAt: 1, permissionMode: 'read-only' });
const checkpoint = id => ({ version: 1, sessionId: id, runId: 'run', goal: 'fixture', conversation: [], trace: { goal: 'fixture', steps: [], finalAnswer: '', outcome: 'aborted', startedAt: 1, toolCallCount: 0 }, updatedAt: 1, state: 'interrupted', journal: {} });
const tests = [];
let api;
const state = () => api.useChatStore.getState();
const seed = (sessions, activeSessionId = sessions[0]?.id ?? null, workspaces = ['D:/project']) => api.useChatStore.setState({ sessions, activeSessionId, workspaces });
function test(name, run) { tests.push({ name, run }); }
async function reset() {
  await api.cancelPendingChatStorage(); api.setChatPersistThrottling(false);
  seed([], null, []); await api.flushChatStorage();
}

test('workspace registration survives deleting its last session and a fresh store restart', async () => {
  state().registerWorkspace('D:/empty'); state().registerWorkspace('D:/empty'); state().registerWorkspace('  ');
  assert.deepEqual(state().workspaces, ['D:/empty']); assert.equal(state().sessions.length, 0);
  const id = state().createSession('workspace session'); state().setWorkspace(id, 'D:/project'); state().setWorkspace(id, 'D:/project');
  assert.deepEqual(state().workspaces, ['D:/empty', 'D:/project']);
  state().deleteSession(id); await api.flushChatStorage();
  assert.equal(state().activeSessionId, null); assert.deepEqual(raw(INDEX).sessionIds, []);
  assert.deepEqual(raw(INDEX).workspaces, ['D:/empty', 'D:/project']); assert.equal(raw(sessionKey(id)), null);
  const reopened = await import(pathToFileURL(path.join(temp, 'fixture.mjs')).href + '?restart');
  await reopened.useChatStore.persist.rehydrate();
  assert.deepEqual(reopened.useChatStore.getState().workspaces, ['D:/empty', 'D:/project']);
  assert.deepEqual(reopened.useChatStore.getState().sessions, []); assert.equal(reopened.useChatStore.getState().activeSessionId, null);
});

test('clearAll retains registered workspaces after live and archived sessions are cleared', async () => {
  seed([session('clear-live'), { ...session('clear-archived'), archivedAt: 2 }], 'clear-live', ['D:/empty', 'D:/project']);
  state().clearAll(); await api.flushChatStorage();
  assert.deepEqual(state().sessions, []); assert.equal(state().activeSessionId, null);
  assert.deepEqual(state().workspaces, ['D:/empty', 'D:/project']);
  assert.deepEqual((await api.splitChatJsonStorage.getItem(CHAT)).state, { sessions: [], activeSessionId: null, workspaces: ['D:/empty', 'D:/project'] });
});

test('archiving preserves order, transcript, checkpoints and tool archives while selecting the next live session', async () => {
  const reference = await api.archiveToolOutput('archive-target', 'run', { toolCallId: 'call', toolName: 'read_file', ok: true, content: 'checkpoint evidence', durationMs: 1 });
  const target = session('archive-target'); target.messages.push({ id: 'tool-message', role: 'tool', content: 'checkpoint evidence', timestamp: 2, toolCallId: 'call', toolName: 'read_file', toolOutputRef: reference });
  const alreadyArchived = { ...session('archive-already'), archivedAt: 2 }, next = session('archive-next');
  seed([target, alreadyArchived, next], target.id); await api.writeExecutionSnapshot(checkpoint(target.id));
  state().archiveSession(target.id); const archived = state().sessions[0];
  assert.equal(typeof archived.archivedAt, 'number'); assert(archived.updatedAt > target.updatedAt);
  assert.equal(archived.messages, target.messages); assert.equal(state().sessions[1], alreadyArchived); assert.equal(state().sessions[2], next);
  assert.deepEqual(state().sessions.map(current => current.id), [target.id, alreadyArchived.id, next.id]);
  assert.equal(state().activeSessionId, next.id); assert.deepEqual(state().workspaces, ['D:/project']);
  state().archiveSession(target.id); assert.equal(state().sessions[0].archivedAt, archived.archivedAt);
  state().archiveSession('missing'); await api.flushChatStorage();
  assert.deepEqual(raw(INDEX).sessionIds, [target.id, alreadyArchived.id, next.id]);
  const loaded = await api.splitChatJsonStorage.getItem(CHAT);
  assert.equal(loaded.state.sessions[0].archivedAt, archived.archivedAt); assert.deepEqual(raw(sessionKey(target.id)).messages, target.messages);
  assert.deepEqual(loaded.state.sessions[0].messages, target.messages.map(message => ({ ...message, activeToolCallId: undefined })));
  assert.equal(await api.verifyToolOutput(target.id, reference), true); assert.equal((await api.readExecutionSnapshot(target.id)).sessionId, target.id);
  state().unarchiveSession(target.id); assert.equal(state().sessions[0].archivedAt, undefined); assert.equal(state().sessions[0].messages, target.messages);
  assert(state().sessions[0].updatedAt > archived.updatedAt); assert.equal(state().activeSessionId, next.id);
  await api.flushChatStorage(); assert.equal((await api.splitChatJsonStorage.getItem(CHAT)).state.sessions[0].archivedAt, undefined);
});

test('archiving the only live session opens an empty view and archived or missing sessions cannot be selected', async () => {
  const archived = { ...session('select-archived'), archivedAt: 0 }, target = session('select-target');
  seed([archived, target], target.id); state().archiveSession(target.id);
  assert.equal(state().activeSessionId, null); state().setActiveSession(archived.id); state().setActiveSession(target.id); state().setActiveSession('missing');
  assert.equal(state().activeSessionId, null);
  state().unarchiveSession(archived.id); assert.equal(state().activeSessionId, null); state().setActiveSession(archived.id);
  assert.equal(state().activeSessionId, archived.id); assert.equal(state().sessions[0].archivedAt, undefined);
  state().unarchiveSession('missing'); await api.flushChatStorage(); assert.equal(raw(INDEX).activeSessionId, archived.id);
});

test('deleting the selected session skips archived records and falls back to an empty view', async () => {
  const archived = { ...session('delete-archived'), archivedAt: 0 }, current = session('delete-current'), next = session('delete-next');
  seed([archived, current, next], current.id); state().deleteSession(current.id);
  assert.equal(state().activeSessionId, next.id); state().deleteSession(next.id);
  assert.equal(state().activeSessionId, null); assert.deepEqual(state().sessions.map(value => value.id), [archived.id]);
  assert.deepEqual(state().workspaces, ['D:/project']); await api.flushChatStorage();
  assert.equal((await api.splitChatJsonStorage.getItem(CHAT)).state.activeSessionId, null);
});

test('streaming, active tools and running subagents reject direct store archival until they settle', async () => {
  const agentTrace = { ...checkpoint('busy').trace, subagents: [{ name: 'worker', parent: 'lead', description: 'fixture', status: 'running', startedAt: 1, toolCallCount: 0 }] };
  for (const patch of [{ isStreaming: true }, { activeToolCallId: 'running-tool' }, { agentTrace }]) {
    const target = session('busy-' + Object.keys(patch)[0]), next = session('busy-next'); target.messages[0] = { ...target.messages[0], ...patch };
    seed([target, next], target.id); assert.throws(() => state().archiveSession(target.id), /正在执行任务/);
    assert.equal(state().sessions[0], target); assert.equal(state().sessions[0].archivedAt, undefined); assert.equal(state().activeSessionId, target.id);
    const settledTrace = patch.agentTrace ? { ...patch.agentTrace, subagents: patch.agentTrace.subagents.map(agent => ({ ...agent, status: 'completed' })) } : undefined;
    state().updateMessage(target.id, target.messages[0].id, { isStreaming: false, activeToolCallId: undefined, agentTrace: settledTrace }); state().archiveSession(target.id);
    assert.equal(typeof state().sessions[0].archivedAt, 'number'); assert.equal(state().activeSessionId, next.id);
  }
  await api.flushChatStorage();
});

test('rollback snapshots preserve current archive metadata in both directions', async () => {
  const current = { ...session('rollback-archive'), archivedAt: 123, permissionMode: 'danger-full-access' }, other = session('rollback-other');
  seed([current, other], other.id);
  const oldSnapshot = { ...session(current.id), createdAt: 0, updatedAt: 0 }; oldSnapshot.messages[0].content = 'restored snapshot';
  assert.equal(state().replaceSession(current.id, oldSnapshot), true); oldSnapshot.messages[0].content = 'caller mutation';
  assert.equal(state().sessions[0].archivedAt, 123); assert.equal(state().sessions[0].permissionMode, 'danger-full-access');
  assert.equal(state().sessions[0].messages[0].content, 'restored snapshot'); assert.equal(state().activeSessionId, other.id);
  state().unarchiveSession(current.id); assert.equal(state().replaceSession(current.id, { ...session(current.id), archivedAt: 999 }), true);
  assert.equal(state().sessions[0].archivedAt, undefined); assert.deepEqual(state().sessions.map(value => value.id), [current.id, other.id]);
  await api.flushChatStorage(); assert.equal(raw(sessionKey(current.id)).archivedAt, undefined);
});

let passed = 0;
try {
  await build({ absWorkingDir: root, bundle: true, platform: 'node', format: 'esm', target: 'node22', logLevel: 'error', outfile: path.join(temp, 'fixture.mjs'), tsconfig: path.join(root, 'tsconfig.json'), stdin: { resolveDir: root, sourcefile: 'session-lifecycle-fixture.ts', loader: 'ts', contents: [
    "export * from './src/stores/chat-storage';",
    "export { useChatStore } from './src/stores/chat';",
    "export { useSettingsStore } from './src/stores/settings';",
    "export { writeExecutionSnapshot, readExecutionSnapshot } from './src/services/agent/execution-store';",
    "export { archiveToolOutput, verifyToolOutput } from './src/services/agent/tool-output-store';",
  ].join('\n') } });
  api = await import(pathToFileURL(path.join(temp, 'fixture.mjs')).href);
  await api.useSettingsStore.persist.rehydrate(); await api.useChatStore.persist.rehydrate(); await api.flushChatStorage();
  for (const item of tests) { await reset(); await item.run(); passed++; console.log('PASS ' + item.name); }
  await reset(); console.log('PASS ' + passed + '/' + tests.length + ' production session-lifecycle fixtures');
} finally {
  if (api) { await api.cancelPendingChatStorage().catch(() => {}); api.setChatPersistThrottling(false); await api.flushChatStorage().catch(() => {}); }
  for (const [name, descriptor] of globals) { if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name]; }
  await rm(temp, { recursive: true, force: true });
}
