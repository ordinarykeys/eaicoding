import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { createToolOutputIdbFixture } from './helpers/tool-output-idb-fixture.mjs';

// Production Zustand, chat/execution adapters and idb-keyval run unchanged.
// IndexedDB's transaction API, the 500ms clock and startup native IPC are fixtures.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
await mkdir(path.join(root, '.tmp'), { recursive: true });
const temp = await mkdtemp(path.join(root, '.tmp/chat-storage-'));
const fixture = createToolOutputIdbFixture();
const globals = new Map(['indexedDB', 'window', 'localStorage', '__TAURI_INTERNALS__'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
const local = new Map();
globalThis.indexedDB = fixture.indexedDB; globalThis.window = globalThis;
globalThis.localStorage = { getItem: key => local.get(key) ?? null, setItem: (key, value) => local.set(key, value), removeItem: key => local.delete(key) };
globalThis.__TAURI_INTERNALS__ = { invoke: async command => { assert.equal(command, 'sync_easy_language_env'); return null; } };
const nativeTimers = { setTimeout, clearTimeout }; const timers = new Map(); let timerId = 0;
const calls = []; const tests = []; const unhandled = [];
const onUnhandled = error => unhandled.push(error); process.on('unhandledRejection', onUnhandled);
const CHAT = 'eaicoding-chat', INDEX = 'eaicoding-chat-index';
const sessionKey = id => 'eaicoding-chat-session:' + id;
const executionKey = id => 'eaicoding-agent-execution:' + id;
const envelope = (sessions, activeSessionId = sessions[0]?.id ?? null, workspaces = []) => ({ state: { sessions, activeSessionId, workspaces }, version: 3 });
const session = (id, text = id) => ({ id, title: id, messages: [{ id: id + '-message', role: 'assistant', content: text, timestamp: 1 }], createdAt: 1, updatedAt: 1, permissionMode: 'read-only' });
const checkpoint = id => ({ version: 1, sessionId: id, runId: 'run', goal: 'fixture', conversation: [], trace: { goal: 'fixture', steps: [], finalAnswer: '', outcome: 'aborted', startedAt: 1, toolCallCount: 0 }, updatedAt: 1, state: 'interrupted', journal: {} });
const raw = key => { const value = fixture.storage.get(key); return value === undefined ? null : JSON.parse(value); };
const turn = () => new Promise(resolve => setImmediate(resolve));
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
let api, setGate, getGate, failure;
function block(operation, key) { const entered = deferred(), released = deferred(); const gate = { key, entered, released }; if (operation === 'set') setGate = gate; else getGate = gate; return { entered: entered.promise, release: () => released.resolve() }; }
function fireTimers() { for (const [id, timer] of [...timers]) { timers.delete(id); timer(); } }
function spyJson() { const original = JSON.stringify, values = []; JSON.stringify = function(value, ...args) { values.push(value); return original.call(this, value, ...args); }; return { values, restore: () => { JSON.stringify = original; } }; }
function test(name, run) { tests.push({ name, run }); }
async function reset() {
  failure = null; setGate = null; getGate = null;
  await api.cancelPendingChatStorage().catch(() => {}); api.setChatPersistThrottling(false);
  await api.splitChatJsonStorage.removeItem(CHAT); fixture.storage.clear(); local.clear(); calls.length = 0;
  assert.equal(timers.size, 0);
}

test('500ms coalescing performs no serialization or deep message clones before flush', async () => {
  const historical = Array.from({ length: 24 }, (_, index) => ({ ...session('history-' + index), messages: Array.from({ length: 18 }, (_, message) => ({ id: 'm-' + message, role: 'assistant', content: 'history'.repeat(800), timestamp: 1 })) }));
  let active = session('active', '');
  active.messages[0].agentTrace = { goal: 'large trace', steps: Array.from({ length: 80 }, (_, index) => ({
    index: index + 1, assistantText: '', toolCalls: [{ id: 'call-' + index, name: 'read_file', arguments: {} }],
    toolResults: [{ toolCallId: 'call-' + index, toolName: 'read_file', ok: true, content: { stdout: 'bulk'.repeat(1024) }, durationMs: 1 }],
    finishReason: 'tool_call', startedAt: 1, endedAt: 2,
  })), finalAnswer: '', outcome: 'running', startedAt: 1, endedAt: 0, toolCallCount: 80 };
  await api.splitChatJsonStorage.setItem(CHAT, envelope([active, ...historical])); calls.length = 0;
  api.setChatPersistThrottling(true);
  const json = spyJson(), originalClone = structuredClone; let messageClones = 0;
  globalThis.structuredClone = value => { if (value?.role) messageClones++; return originalClone(value); };
  try {
    for (let index = 1; index <= 90; index++) {
      active = { ...active, updatedAt: index, messages: [{ ...active.messages[0], content: 'token '.repeat(index) }] };
      await api.splitChatJsonStorage.setItem(CHAT, envelope([active, ...historical]));
    }
    assert.equal(json.values.length, 0); assert.equal(messageClones, 0); assert.equal(calls.length, 0); assert.equal(timers.size, 1);
    fireTimers(); assert.equal(messageClones, 1, 'flush snapshots only the changed assistant message'); await api.flushChatStorage();
    assert.deepEqual(json.values.filter(value => value?.messages).map(value => value.id), ['active']);
    assert(!json.values.some(value => value?.state?.sessions), 'No entire-store stringify');
    assert.deepEqual(calls.filter(call => call.op === 'set').map(call => call.key), [sessionKey('active')]);
    assert.equal(raw(sessionKey('active')).messages[0].content, 'token '.repeat(90));
  } finally { json.restore(); globalThis.structuredClone = originalClone; }
  return { tokens: 90, historicalMessages: 432, serializedSessions: 1, throttleMs: 500 };
});

test('stream history reuse keeps exact JSON across edits, retries and a changed message count', async () => {
  api.setChatPersistThrottling(true);
  const { messages, ...metadata } = session('stream', '旧记录 ]},"abc"\n');
  const key = sessionKey(metadata.id);
  const tail = { ...messages[0], id: 'tail', isStreaming: true };
  const stringify = JSON.stringify;
  const flush = async (history, content) => {
    const value = { ...metadata, title: '标题 ' + content, messages: [...history, { ...tail, content }] };
    await api.splitChatJsonStorage.setItem(CHAT, envelope([value]));
    await api.flushChatStorage();
    assert.equal(fixture.storage.get(key), stringify(value));
  };
  await flush(messages, 'first');
  const spy = spyJson();
  try {
    await flush(messages, '续写\n" ]}');
    assert(!spy.values.some(value => value?.messages?.length || (Array.isArray(value) && value[0]?.id === messages[0].id)),
      'unchanged history should not be serialized again');
  } finally { spy.restore(); }
  const edited = [{ ...messages[0], content: 'edited', images: [{ data: 'image' }] }];
  const before = fixture.storage.get(key);
  failure = { key, error: new Error('stream write failed') };
  await assert.rejects(flush(edited, 'retry'), /stream write failed/);
  assert.equal(fixture.storage.get(key), before);
  await flush(edited, 'retry');
  await flush([...edited, { ...tail, id: 'extra', isStreaming: false }], 'appended');
  await flush([], 'truncated');
});

test('successive stream flushes reuse only an unchanged committed index', async () => {
  const two = session('two');
  const flush = async (content, active = 'one') => {
    await api.splitChatJsonStorage.setItem(CHAT, envelope([session('one', content), two], active));
    await api.flushChatStorage();
  };
  api.setChatPersistThrottling(true);
  await flush('a');
  const before = fixture.stats.transactions;
  await flush('b');
  assert.equal(fixture.stats.transactions - before, 1, 'only the updated session is written');
  assert.equal(raw(sessionKey('one')).messages[0].content, 'b');
  await flush('c', 'two');
  assert.equal(raw(INDEX).activeSessionId, two.id);
  api.setChatPersistThrottling(false);
  const after = fixture.stats.transactions;
  await flush('d', 'two');
  assert.equal(fixture.stats.transactions - after, 2, 'after streaming, read the durable index again');
});

test('stream and trace patches preserve other sessions, earlier snapshots, and late updates', async () => {
  const store = api.useChatStore;
  const first = session('stable'), live = session('live'), tail = session('tail').messages[0];
  live.messages.push(tail);
  await store.setState({ sessions: [first, live], activeSessionId: live.id, workspaces: [] });
  api.setChatPersistThrottling(true);
  store.getState().updateMessage(live.id, tail.id, { content: 'token' });
  const afterToken = store.getState().sessions;
  assert.equal(afterToken[0], first); assert.notEqual(afterToken[1], live);
  assert.equal(afterToken[1].messages[0], live.messages[0]); assert.equal(tail.content, 'tail');
  store.getState().setAgentTrace(live.id, live.messages[0].id, checkpoint(live.id).trace);
  assert.equal(afterToken[1].messages[0].agentTrace, undefined);
  assert.equal(store.getState().sessions[1].messages[1], afterToken[1].messages[1]);
  await api.flushChatStorage();
  const saved = raw(sessionKey(live.id));
  assert.equal(saved.messages[0].agentTrace.goal, 'fixture'); assert.equal(saved.messages[1].content, 'token');
});

test('batch writes commit before the index, retry on abort, and skip unchanged sessions', async () => {
  const sessions = Array.from({ length: 70 }, (_, i) => session('batch-' + i));
  const save = () => api.splitChatJsonStorage.setItem(CHAT, envelope(sessions));
  const gate = block('set', sessionKey(sessions[35].id));
  const pending = save();
  await gate.entered;
  fixture.failNext('put');
  gate.release();
  await assert.rejects(pending, /Injected IndexedDB put failure/);
  assert.equal(raw(INDEX), null);
  assert.deepEqual(raw(sessionKey(sessions[31].id)), sessions[31]);
  assert.equal(raw(sessionKey(sessions[32].id)), null);
  const start = fixture.stats.transactions;
  await save();
  const transactions = fixture.stats.transactions - start;
  assert.equal(transactions, 4, 'read index, retry two uncommitted batches, then commit index');
  assert.deepEqual(raw(INDEX).sessionIds, sessions.map(s => s.id));
  for (const s of sessions) assert.deepEqual(raw(sessionKey(s.id)), s);
  const before = fixture.stats.transactions;
  await save();
  assert.equal(fixture.stats.transactions - before, 1, 'read only the index');
  return { sessions: sessions.length, transactions };
});

test('index commit failure leaves retired sessions reachable until a successful retry', async () => {
  const previous = session('previous'), next = session('next');
  await api.splitChatJsonStorage.setItem(CHAT, envelope([previous]));
  const replacement = envelope([next]);
  failure = { key: INDEX, error: new Error('index write failed') };
  await assert.rejects(api.splitChatJsonStorage.setItem(CHAT, replacement), /index write failed/);
  assert.deepEqual(raw(INDEX).sessionIds, [previous.id]);
  assert.deepEqual(raw(sessionKey(previous.id)), previous, 'the prior index must still reference an intact session');
  assert.deepEqual(raw(sessionKey(next.id)), next, 'the unindexed replacement can be retried');
  await api.splitChatJsonStorage.setItem(CHAT, replacement);
  assert.deepEqual(raw(INDEX).sessionIds, [next.id]);
  assert.equal(raw(sessionKey(previous.id)), null);
  assert.deepEqual(raw(sessionKey(next.id)), next);
});

test('retired-session cleanup resumes from its durable index marker', async () => {
  const previous = session('cleanup-previous'), next = session('cleanup-next');
  await api.splitChatJsonStorage.setItem(CHAT, envelope([previous]));
  failure = { key: sessionKey(previous.id), error: new Error('retired session cleanup failed') };
  await assert.rejects(api.splitChatJsonStorage.setItem(CHAT, envelope([next])), /retired session cleanup failed/);
  assert.deepEqual(raw(INDEX).sessionIds, [next.id, previous.id]);
  assert.deepEqual(raw(INDEX).cleanupSessionIds, [previous.id]);
  assert.deepEqual(raw(sessionKey(previous.id)), previous);
  const loaded = await api.splitChatJsonStorage.getItem(CHAT);
  assert.deepEqual(loaded.state.sessions.map(value => value.id), [next.id, previous.id], 'failed retirement must stay recoverable after reload');
  assert.deepEqual(raw(INDEX).cleanupSessionIds, [previous.id]);
  await api.splitChatJsonStorage.setItem(CHAT, envelope([next]));
  assert.equal(raw(sessionKey(previous.id)), null);
  assert.equal(raw(INDEX).cleanupSessionIds, undefined);
});

test('hydration reuses stored bytes and snapshots the full session once', async () => {
  const value = session('hydrated');
  value.messages.push(...session('later').messages);
  const key = sessionKey(value.id);
  await api.splitChatJsonStorage.setItem(CHAT, envelope([value]));
  const spy = spyJson(), clone = structuredClone;
  let loaded, sessions = 0, messages = 0;
  globalThis.structuredClone = item => {
    if (item?.messages) sessions++;
    if (item?.role) messages++;
    return clone(item);
  };
  try {
    loaded = await api.splitChatJsonStorage.getItem(CHAT);
    assert.equal(spy.values.length, 0, 'avoid serializing history again during startup');
    assert.equal(sessions, 1);
    calls.length = 0;
    await api.splitChatJsonStorage.setItem(CHAT, envelope([{ ...loaded.state.sessions[0] }]));
    assert.equal(calls.filter(c => c.op === 'set').length, 0);
    assert.equal(messages, 0, 'hydration also warms the message cache');
  } finally { spy.restore(); globalThis.structuredClone = clone; }
  const original = loaded.state.sessions[0];
  original.messages[0].content = 'updated'; original.updatedAt++;
  await api.splitChatJsonStorage.setItem(CHAT, loaded);
  assert.equal(raw(key).messages[0].content, 'updated');
});

test('split hydration batches transactions in index order, skipping missing records and migrating legacy keys', async () => {
  const ids = Array.from({ length: 70 }, (_, i) => 'batch-' + i);
  fixture.storage.set(INDEX, JSON.stringify({ sessionIds: ids, activeSessionId: ids[2], workspaces: [] }));
  for (const id of ids.slice(2)) fixture.storage.set(sessionKey(id), JSON.stringify(session(id)));
  local.set(sessionKey(ids[1]), JSON.stringify(session(ids[1])));
  const before = fixture.stats.transactions;
  const loaded = await api.splitChatJsonStorage.getItem(CHAT);
  assert.deepEqual(loaded.state.sessions.map(value => value.id), ids.slice(1));
  assert.equal(local.has(sessionKey(ids[1])), false); assert.equal(raw(sessionKey(ids[1])).id, ids[1]);
  assert.ok(fixture.stats.transactions - before < 10, 'avoid one read transaction per session');
});

test('setItem captures wrapper, arrays and nested mutable data before its first await', async () => {
  const original = session('immutable', 'before'); original.messages[0].agentTrace = checkpoint('immutable').trace;
  const value = envelope([original], original.id, ['D:/workspace']); const gate = block('get', INDEX);
  const write = api.splitChatJsonStorage.setItem(CHAT, value); await gate.entered;
  value.state.activeSessionId = 'wrong'; value.state.sessions.push(session('injected')); value.state.workspaces.push('D:/injected');
  original.title = 'mutated'; original.messages[0].content = 'after'; original.messages[0].agentTrace.goal = 'after';
  gate.release(); await write;
  assert.deepEqual(raw(INDEX).sessionIds, ['immutable']); assert.equal(raw(INDEX).activeSessionId, 'immutable');
  assert.deepEqual(raw(INDEX).workspaces, ['D:/workspace']);
  const persisted = raw(sessionKey('immutable')); assert.equal(persisted.title, 'immutable'); assert.equal(persisted.messages[0].content, 'before'); assert.equal(persisted.messages[0].agentTrace.goal, 'fixture');
});

test('dirty dedup skips unchanged refs, byte-identical replacements and unchanged indexes', async () => {
  let one = session('one'), two = session('two'); await api.splitChatJsonStorage.setItem(CHAT, envelope([one, two])); calls.length = 0;
  const json = spyJson();
  try { await api.splitChatJsonStorage.setItem(CHAT, envelope([one, two])); assert.equal(json.values.length, 0); assert.equal(calls.filter(call => call.op === 'set').length, 0); } finally { json.restore(); }
  await api.splitChatJsonStorage.setItem(CHAT, envelope([one, two], 'two')); assert.deepEqual(calls.filter(call => call.op === 'set').map(call => call.key), [INDEX]); calls.length = 0;
  one = { ...one }; await api.splitChatJsonStorage.setItem(CHAT, envelope([one, two], 'two')); assert.equal(calls.filter(call => call.op === 'set').length, 0);
  one.messages[0].content = 'revision-only change'; one.updatedAt++;
  await api.splitChatJsonStorage.setItem(CHAT, envelope([one, two], 'two'));
  assert.deepEqual(calls.filter(call => call.op === 'set').map(call => call.key), [sessionKey('one')]); assert.equal(raw(sessionKey('one')).messages[0].content, 'revision-only change');
});

test('overlapping writes and session deletion serialize index updates, clear execution and retain archives', async () => {
  const one = session('one'), two = session('two'); await api.splitChatJsonStorage.setItem(CHAT, envelope([one, two]));
  await api.writeExecutionSnapshot(checkpoint('one'));
  const reference = await api.archiveToolOutput('one', 'run', { toolCallId: 'call', toolName: 'read_file', ok: true, content: 'historical evidence', durationMs: 1 });
  const gate = block('set', sessionKey('one')); const writing = api.splitChatJsonStorage.setItem(CHAT, envelope([{ ...one, title: 'in flight' }, two])); await gate.entered;
  const deleting = api.splitChatJsonStorage.setItem(CHAT, envelope([two])); gate.release(); await Promise.all([writing, deleting]); await api.flushChatStorage();
  assert.deepEqual(raw(INDEX), { sessionIds: ['two'], activeSessionId: 'two', workspaces: [] }); assert.equal(raw(sessionKey('one')), null); assert.equal(raw(executionKey('one')), null);
  assert.equal(await api.verifyToolOutput('one', reference), true);
});

test('removeItem drops pending tail and waits for in-flight writes without resurrecting deleted sessions', async () => {
  const one = session('one'), two = session('two'); await api.splitChatJsonStorage.setItem(CHAT, envelope([one, two])); await api.writeExecutionSnapshot(checkpoint('two'));
  const reference = await api.archiveToolOutput('two', 'run', { toolCallId: 'call', toolName: 'read_file', ok: true, content: 'pinned by Git', durationMs: 1 });
  const gate = block('set', sessionKey('one')); const writing = api.splitChatJsonStorage.setItem(CHAT, envelope([{ ...one, title: 'in flight' }, two])); await gate.entered;
  api.setChatPersistThrottling(true); await api.splitChatJsonStorage.setItem(CHAT, envelope([one, two, session('stale-tail')]));
  const deleting = api.splitChatJsonStorage.removeItem(CHAT); gate.release(); await Promise.all([writing, deleting]); await api.flushChatStorage(); fireTimers(); await api.flushChatStorage();
  for (const key of [CHAT, INDEX, sessionKey('one'), sessionKey('two'), sessionKey('stale-tail'), executionKey('two')]) assert.equal(raw(key), null, key);
  assert.equal(await api.verifyToolOutput('two', reference), true);
});

test('execution clear waits behind an earlier checkpoint write and captures its session key before awaiting', async () => {
  const gate = block('set', executionKey('checkpoint')); const snapshot = checkpoint('checkpoint'); const writing = api.writeExecutionSnapshot(snapshot);
  snapshot.sessionId = 'mutated'; snapshot.goal = 'mutated'; await gate.entered; const clearing = api.clearExecutionSnapshot('checkpoint'); gate.release(); await Promise.all([writing, clearing]);
  assert.equal(await api.readExecutionSnapshot('checkpoint'), null); assert.equal(raw(executionKey('mutated')), null);
});

test('rollback cancels stale tail, preserves permission/identity and flushes after the old in-flight snapshot', async () => {
  const current = { ...session('rollback', 'future'), permissionMode: 'danger-full-access', createdAt: 123, updatedAt: 200 };
  const other = session('other'); api.useChatStore.setState({ sessions: [current, other], activeSessionId: current.id }); await api.flushChatStorage();
  const gate = block('set', sessionKey(current.id)); api.useChatStore.getState().updateMessage(current.id, current.messages[0].id, { content: 'in-flight future' }); await gate.entered;
  api.setChatPersistThrottling(true); api.useChatStore.getState().updateMessage(current.id, current.messages[0].id, { content: 'obsolete pending tail' });
  const cancelling = api.cancelPendingChatStorage(); const restored = { ...session(current.id, 'restored past'), permissionMode: 'read-only', createdAt: 0, updatedAt: 0 };
  assert.equal(api.useChatStore.getState().replaceSession(current.id, restored), true); restored.messages[0].content = 'caller mutation';
  gate.release(); await cancelling; await api.flushChatStorage(); fireTimers(); await api.flushChatStorage();
  const persisted = raw(sessionKey(current.id)); assert.equal(persisted.messages[0].content, 'restored past'); assert.equal(persisted.permissionMode, 'danger-full-access'); assert.equal(persisted.createdAt, 123); assert(persisted.updatedAt > 200);
  assert.deepEqual(raw(INDEX).sessionIds, ['rollback', 'other']);
  assert.throws(() => api.useChatStore.getState().replaceSession(current.id, session('wrong')), /不一致/);
  assert.equal(api.useChatStore.getState().replaceSession('missing', session('missing')), false);
  assert.deepEqual(api.useChatStore.getState().sessions.map(value => value.id), ['rollback', 'other']);
  const messageId = api.useChatStore.getState().appendMessage(current.id, { id: 'checkpoint-message-id', role: 'user', content: 'preselected id' }); assert.equal(messageId, 'checkpoint-message-id'); await api.flushChatStorage();
  assert.equal(raw(sessionKey(current.id)).messages.at(-1).id, 'checkpoint-message-id');
});

test('cancelPendingChatStorage also invalidates queued snapshots that have not started', async () => {
  const one = api.splitChatJsonStorage.setItem(CHAT, envelope([session('queued-one')]));
  const two = api.splitChatJsonStorage.setItem(CHAT, envelope([session('queued-two')]));
  const cancellation = api.cancelPendingChatStorage(); await Promise.all([one, two, cancellation]); assert.equal(raw(INDEX), null);
  await api.splitChatJsonStorage.setItem(CHAT, envelope([session('replacement')])); await api.flushChatStorage(); assert.deepEqual(raw(INDEX).sessionIds, ['replacement']);
});

test('timer and ignored Zustand failures remain observable through flush and later writes recover the chain', async () => {
  api.setChatPersistThrottling(true); await api.splitChatJsonStorage.setItem(CHAT, envelope([session('failure')]));
  failure = { key: sessionKey('failure'), error: new Error('fixture disk write failed') }; fireTimers();
  await assert.rejects(api.flushChatStorage(), /fixture disk write failed/); await assert.rejects(api.flushChatStorage(), /fixture disk write failed/);
  api.setChatPersistThrottling(false); api.useChatStore.setState({ sessions: [session('ignored-failure')], activeSessionId: 'ignored-failure' });
  failure = { key: sessionKey('ignored-failure'), error: new Error('ignored store write failed') }; await assert.rejects(api.flushChatStorage(), /ignored store write failed/); await turn();
  assert.deepEqual(unhandled, []); await api.splitChatJsonStorage.setItem(CHAT, envelope([session('recovered')])); await api.flushChatStorage(); assert.deepEqual(raw(INDEX).sessionIds, ['recovered']);
});

test('legacy localStorage migration restores interrupted tasks and commits session records before the split index', async () => {
  const interrupted = session('legacy', 'saved partial'); interrupted.messages[0].isStreaming = true; interrupted.messages[0].activeToolCallId = 'tool'; interrupted.messages[0].agentTrace = { ...checkpoint('legacy').trace, outcome: 'running' };
  local.set(CHAT, JSON.stringify({ state: { sessions: [interrupted, session('second')], activeSessionId: 'second' }, version: 1 }));
  const loaded = await api.splitChatJsonStorage.getItem(CHAT); assert.equal(loaded.version, 3); assert.equal(loaded.state.activeSessionId, 'second'); assert.deepEqual(loaded.state.sessions.map(value => value.id), ['legacy', 'second']);
  const message = loaded.state.sessions[0].messages[0]; assert.equal(message.isStreaming, false); assert.equal(message.activeToolCallId, undefined); assert.match(message.content, /上次执行已中断/); assert.equal(message.agentTrace.outcome, 'aborted');
  const writes = calls.filter(call => call.op === 'set').map(call => call.key); assert.deepEqual(writes, [sessionKey('legacy'), sessionKey('second'), INDEX]);
  assert.equal(fixture.storage.has(CHAT), false); assert.equal(local.has(CHAT), false);
  const restored = JSON.parse(await api.splitChatStorage.getItem(CHAT)); assert.equal(restored.version, 3); assert.deepEqual(restored.state.sessions.map(value => value.id), ['legacy', 'second']);
  calls.length = 0; await api.splitChatJsonStorage.setItem(CHAT, loaded); assert.equal(calls.filter(call => call.op === 'set').length, 0, 'Hydration warms dirty dedup');
});

test('failed legacy split-index commit keeps the original recoverable and supports retry/string compatibility', async () => {
  await api.idbStorage.setItem(CHAT, JSON.stringify(envelope([session('legacy-retry')]))); failure = { key: INDEX, error: new Error('legacy index failed') };
  await assert.rejects(api.splitChatJsonStorage.getItem(CHAT), /legacy index failed/); assert.equal(fixture.storage.has(CHAT), true); assert.equal(raw(INDEX), null);
  const loaded = await api.splitChatJsonStorage.getItem(CHAT); assert.equal(loaded.state.sessions[0].id, 'legacy-retry'); assert.equal(fixture.storage.has(CHAT), false);
  await api.splitChatStorage.setItem(CHAT, JSON.stringify(envelope([session('string-compatible')]))); await api.flushChatStorage(); assert.deepEqual(raw(INDEX).sessionIds, ['string-compatible']); assert.equal(raw(sessionKey('legacy-retry')), null);
});

test('workspace-only changes commit the index without rewriting session records and survive empty reads', async () => {
  const current = { ...session('workspace-index'), workspacePath: 'D:/project' };
  await api.splitChatJsonStorage.setItem(CHAT, envelope([current], current.id, ['D:/project', 'D:/empty'])); calls.length = 0;
  const workspaces = ['D:/project', 'D:/empty', 'D:/another-empty'];
  await api.splitChatJsonStorage.setItem(CHAT, envelope([current], current.id, workspaces));
  assert.deepEqual(calls.filter(call => call.op === 'set').map(call => call.key), [INDEX]);
  assert.deepEqual(raw(INDEX).workspaces, workspaces);
  calls.length = 0; await api.splitChatJsonStorage.setItem(CHAT, envelope([current], current.id, [...workspaces]));
  assert.equal(calls.filter(call => call.op === 'set').length, 0, 'Equal workspace lists keep the index deduplicated');
  await api.splitChatJsonStorage.setItem(CHAT, envelope([], null, workspaces));
  const loaded = JSON.parse(await api.splitChatStorage.getItem(CHAT));
  assert.deepEqual(loaded.state, { sessions: [], activeSessionId: null, workspaces });
  assert.equal(raw(sessionKey(current.id)), null);
});

test('older split v3 indexes derive unique workspaces including archived sessions and repair archived selection', async () => {
  const sessions = [
    { ...session('old-archived'), workspacePath: 'D:/alpha', archivedAt: 42 },
    { ...session('old-live'), workspacePath: 'D:/beta' },
    { ...session('old-duplicate'), workspacePath: 'D:/alpha' },
    { ...session('old-blank'), workspacePath: '  ' }, session('old-unassigned'),
  ];
  for (const current of sessions) fixture.storage.set(sessionKey(current.id), JSON.stringify(current));
  fixture.storage.set(INDEX, JSON.stringify({ sessionIds: sessions.map(current => current.id), activeSessionId: 'old-archived' }));
  const loaded = await api.splitChatJsonStorage.getItem(CHAT);
  assert.equal(loaded.version, 3); assert.deepEqual(loaded.state.workspaces, ['D:/alpha', 'D:/beta']);
  assert.equal(loaded.state.activeSessionId, 'old-live'); assert.equal(loaded.state.sessions[0].archivedAt, 42);
  assert.deepEqual(loaded.state.sessions.map(current => current.id), sessions.map(current => current.id));
  calls.length = 0; await api.splitChatJsonStorage.setItem(CHAT, loaded);
  assert.deepEqual(calls.filter(call => call.op === 'set').map(call => call.key), [INDEX]);
  assert.deepEqual(raw(INDEX).workspaces, ['D:/alpha', 'D:/beta']);
  fixture.storage.set(INDEX, JSON.stringify({ ...raw(INDEX), workspaces: [] }));
  assert.deepEqual((await api.splitChatJsonStorage.getItem(CHAT)).state.workspaces, ['D:/alpha', 'D:/beta']);
  await api.splitChatJsonStorage.setItem(CHAT, envelope([], null, loaded.state.workspaces));
  assert.deepEqual((await api.splitChatJsonStorage.getItem(CHAT)).state.workspaces, ['D:/alpha', 'D:/beta']);
});

test('split index retains independent workspace order and supplements missing session paths', async () => {
  const current = { ...session('indexed-path'), workspacePath: 'D:/derived', archivedAt: 0 };
  fixture.storage.set(sessionKey(current.id), JSON.stringify(current));
  fixture.storage.set(INDEX, JSON.stringify({ sessionIds: [current.id], activeSessionId: current.id, workspaces: ['D:/empty', 'D:/saved', 'D:/empty'] }));
  const loaded = await api.splitChatJsonStorage.getItem(CHAT);
  assert.deepEqual(loaded.state.workspaces, ['D:/empty', 'D:/saved', 'D:/derived']);
  assert.equal(loaded.state.activeSessionId, null); assert.equal(loaded.state.sessions[0].archivedAt, 0);
  await api.splitChatJsonStorage.setItem(CHAT, loaded);
  assert.deepEqual(raw(INDEX).workspaces, loaded.state.workspaces);
});

test('legacy monolithic v3 migration derives workspaces and preserves archive and history metadata', async () => {
  const archived = { ...session('legacy-v3-archived'), workspacePath: 'D:/legacy', archivedAt: 123 };
  archived.messages[0].historyCheckpointId = 'native-checkpoint'; archived.messages[0].historyWorkspaceRoot = 'D:/legacy';
  const live = { ...session('legacy-v3-live'), workspacePath: 'D:/legacy' };
  for (const workspaces of [undefined, []]) {
    await api.splitChatJsonStorage.removeItem(CHAT);
    fixture.storage.set(CHAT, JSON.stringify({ state: { sessions: [archived, live], activeSessionId: archived.id, workspaces }, version: 3 }));
    const loaded = await api.splitChatJsonStorage.getItem(CHAT);
    assert.equal(loaded.version, 3); assert.deepEqual(loaded.state.workspaces, ['D:/legacy']); assert.equal(loaded.state.activeSessionId, live.id);
    assert.equal(loaded.state.sessions[0].archivedAt, 123); assert.equal(loaded.state.sessions[0].messages[0].historyCheckpointId, 'native-checkpoint');
    assert.equal(raw(sessionKey(archived.id)).archivedAt, 123); assert.deepEqual(raw(INDEX).workspaces, ['D:/legacy']); assert.equal(raw(CHAT), null);
    const reread = await api.splitChatJsonStorage.getItem(CHAT);
    assert.deepEqual(reread.state, loaded.state);
  }
});

test('creating a session during hydration cannot delete unread conversations', async () => {
  const store = api.useChatStore;
  store.setState({ sessions: [], activeSessionId: null, workspaces: [] });
  await api.flushChatStorage();
  await api.splitChatJsonStorage.setItem(CHAT, envelope([session('unread')], 'unread', ['D:/old']));
  const gate = block('get', sessionKey('unread'));
  const loading = store.persist.rehydrate();
  await gate.entered;
  let next, saving;
  try {
    next = store.getState().createSession('new', 'D:/new');
    let saved = false;
    saving = api.flushChatStorage().then(() => { saved = true; });
    await turn();
    assert.equal(saved, false, 'exit must not report a successful save while hydration is blocked');
    assert.deepEqual(raw(INDEX).sessionIds, ['unread']);
    assert.ok(raw(sessionKey('unread')));
  } finally { gate.release(); await loading; }
  assert.equal(store.getState().activeSessionId, next);
  assert.deepEqual(store.getState().sessions.map(item => item.id), [next, 'unread']);
  await saving;
  assert.deepEqual(raw(INDEX).sessionIds, [next, 'unread']);
  assert.deepEqual(raw(INDEX).workspaces, ['D:/new', 'D:/old']);
});

test('chat startup reports failed reads and shares a single explicit retry', async () => {
  const { persist } = api.useChatStore;
  const read = api.idbStorage.getItem;
  api.useChatStore.setState({ sessions: [], activeSessionId: null, workspaces: [] });
  await api.flushChatStorage();
  await api.splitChatJsonStorage.setItem(CHAT, envelope([session('previous')]));
  try {
    api.idbStorage.getItem = async () => { throw new Error('startup read failed'); };
    const loading = persist.rehydrate();
    await assert.rejects(api.waitForChatHydration(), /startup read failed/);
    await loading;
    await assert.rejects(api.waitForChatHydration(), /startup read failed/);
    await assert.rejects(api.waitForChatHydration(persist.rehydrate), /startup read failed/);
    assert.equal(persist.hasHydrated(), false);
    const id = api.useChatStore.getState().createSession('deferred');
    assert.deepEqual(raw(INDEX).sessionIds, ['previous']);
    api.idbStorage.getItem = read;
    const gate = block('get', sessionKey('previous'));
    let attempts = 0;
    const retry = () => { attempts++; return persist.rehydrate(); };
    const first = api.waitForChatHydration(retry);
    await gate.entered;
    const second = api.waitForChatHydration(retry);
    gate.release();
    await Promise.all([first, second]);
    assert.equal(attempts, 1);
    assert.equal(persist.hasHydrated(), true);
    await api.flushChatStorage();
    assert.deepEqual(raw(INDEX).sessionIds, [id, 'previous']);
    await api.waitForChatHydration(retry);
    assert.equal(attempts, 1);
  } finally { api.idbStorage.getItem = read; }
});

test('failed hydration rejects flushes until a successful retry saves deferred changes', async () => {
  const store = api.useChatStore;
  const read = api.idbStorage.getItem;
  try {
    api.idbStorage.getItem = async () => { throw new Error('fixture read failed'); };
    await store.persist.rehydrate();
    const id = store.getState().createSession('retry');
    await assert.rejects(api.flushChatStorage(), /fixture read failed/);
    assert.equal(raw(INDEX), null);
    api.idbStorage.getItem = read;
    await store.persist.rehydrate();
    await api.flushChatStorage();
    assert.equal(raw(sessionKey(id)).id, id);
  } finally { api.idbStorage.getItem = read; }
});

let passed = 0;
try {
  await build({ absWorkingDir: root, bundle: true, platform: 'node', format: 'esm', target: 'node22', logLevel: 'error', outfile: path.join(temp, 'fixture.mjs'), tsconfig: path.join(root, 'tsconfig.json'), stdin: { resolveDir: root, sourcefile: 'chat-storage-fixture.ts', loader: 'ts', contents: [
    "export * from './src/stores/chat-storage';",
    "export { useChatStore } from './src/stores/chat';",
    "export { useSettingsStore } from './src/stores/settings';",
    "export { idbStorage } from './src/lib/idb-storage';",
    "export * from './src/services/agent/execution-store';",
    "export { archiveToolOutput, verifyToolOutput } from './src/services/agent/tool-output-store';",
  ].join('\n') } });
  api = await import(pathToFileURL(path.join(temp, 'fixture.mjs')).href); await api.useSettingsStore.persist.rehydrate(); await api.useChatStore.persist.rehydrate(); await api.flushChatStorage(); await turn();
  const production = { ...api.idbStorage };
  api.idbStorage.getItem = async key => { const gate = getGate?.key === key ? getGate : null; if (gate) { getGate = null; gate.entered.resolve(); await gate.released.promise; } return production.getItem(key); };
  const beforeSet = async key => { calls.push({ op: 'set', key }); const gate = setGate?.key === key ? setGate : null; if (gate) { setGate = null; gate.entered.resolve(); await gate.released.promise; } if (failure?.key === key) { const error = failure.error; failure = null; throw error; } };
  api.idbStorage.setItem = async (key, value) => { await beforeSet(key); await production.setItem(key, value); };
  api.idbStorage.setMany = async entries => {
    for (const [key] of entries) await beforeSet(key);
    await production.setMany(entries);
  };
  api.idbStorage.removeItem = async key => {
    calls.push({ op: 'remove', key });
    if (failure?.key === key) { const error = failure.error; failure = null; throw error; }
    await production.removeItem(key);
  };
  globalThis.setTimeout = (callback, ms, ...args) => { if (ms !== 500) return nativeTimers.setTimeout(callback, ms, ...args); const id = ++timerId; timers.set(id, () => callback(...args)); return id; };
  globalThis.clearTimeout = id => { if (!timers.delete(id)) nativeTimers.clearTimeout(id); };
  for (const item of tests) { await reset(); const detail = await item.run(); passed++; console.log('PASS ' + item.name + (detail ? ' ' + JSON.stringify(detail) : '')); }
  await reset(); assert.deepEqual(unhandled, []); assert.deepEqual([...new Set(fixture.stats.opened)], ['keyval-store']);
  console.log('PASS ' + passed + '/' + tests.length + ' isolated chat-storage fixtures; production idb-keyval / keyval-store / keyval');
} finally {
  if (api) { await api.cancelPendingChatStorage().catch(() => {}); api.setChatPersistThrottling(false); await api.flushChatStorage().catch(() => {}); }
  globalThis.setTimeout = nativeTimers.setTimeout; globalThis.clearTimeout = nativeTimers.clearTimeout; process.off('unhandledRejection', onUnhandled);
  for (const [name, descriptor] of globals) { if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name]; }
  await rm(temp, { recursive: true, force: true });
}
