import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { mockIPC, clearMocks } from '@tauri-apps/api/mocks';
import { createToolOutputIdbFixture } from './helpers/tool-output-idb-fixture.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
await mkdir(path.join(root, '.tmp'), { recursive: true });
const temp = await mkdtemp(path.join(root, '.tmp', 'manual-compaction-'));
const environment = Object.fromEntries(['TMP', 'TEMP', 'TMPDIR'].map(name => [name, process.env[name]]));
for (const name of Object.keys(environment)) process.env[name] = temp;
const globals = new Map(['window', 'localStorage', 'manualFixture', 'manualPrepare', 'manualProviderFactory', 'fetch'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
const fixture = createToolOutputIdbFixture();
globalThis.manualFixture = fixture; globalThis.window = globalThis;
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
let networkCalls = 0; const backendCalls = [];
globalThis.fetch = async () => { networkCalls++; throw new Error('Unexpected network in manual compaction fixture'); };
mockIPC(command => { backendCalls.push(command); throw new Error('Unexpected backend: ' + command); }, { shouldMockEvents: true });
const config = { provider: 'fixture', protocol: 'openai-chat-completions', model: 'manual-model', apiKey: '', baseUrl: 'https://fixture.invalid', contextWindow: 64000, maxTokens: 2048, systemPrompt: 'Exact prepared system prompt with current session policy.' };
const tool = { name: 'read_tool_output', description: 'Read the original archived observation', parameters: { type: 'object', properties: { ref: { type: 'string' } }, required: ['ref'] } };
const message = (id, role, content, extra = {}) => ({ id, role, content, timestamp: 1, ...extra });
const traceOf = (answer = 'Current verified answer') => ({ goal: 'Preserve the agreed constraints', steps: [{ index: 1, assistantText: answer, toolCalls: [], toolResults: [], finishReason: 'answer', startedAt: 1, endedAt: 2 }], finalAnswer: answer, outcome: 'answer', startedAt: 1, endedAt: 2, toolCallCount: 0 });
const sessionOf = id => ({ id, title: 'Manual compaction fixture', createdAt: 1, updatedAt: 2, workspacePath: 'D:/fixture', messages: [message('old-user', 'user', 'OLD_CONSTRAINT_KEEP_FORMAT ' + 'u'.repeat(14000)), message('old-answer', 'assistant', 'Completed and verified old analysis. ' + 'a'.repeat(9000)), message('current-user', 'user', 'Continue the same task without repeating completed writes'), message('current-answer', 'assistant', 'Current verified answer', { agentTrace: traceOf() })] });
const clone = value => structuredClone(value); const json = value => JSON.stringify(value);
const tests = []; const test = (name, run) => tests.push({ name, run });
let api; let prepared = 0; let disposed = 0; const providers = [];
const current = id => api.useChatStore.getState().sessions.find(session => session.id === id);
const modelHistory = id => api.shapeHistoryForLLM(current(id).messages);
const modelRequests = () => providers.reduce((sum, provider) => sum + provider.requests.length, 0);
const defaultSummary = async (_messages, callbacks) => { callbacks.onUsage?.({ input: 420, output: 31, total: 451 }); callbacks.onComplete('Preserve OLD_CONSTRAINT_KEEP_FORMAT and the already verified changes. Continue only unfinished work.'); };
let stream = defaultSummary;
const defaultPrepare = async (id, selected) => {
  prepared++; const session = current(id); assert(session);
  return { conversation: [message('prepared-system', 'system', selected.systemPrompt), ...api.shapeHistoryForLLM(session.messages)], tools: [tool], dispose: async () => { disposed++; } };
};
let prepare = defaultPrepare;
globalThis.manualPrepare = (...args) => prepare(...args);
globalThis.manualProviderFactory = selected => {
  const provider = { config: clone(selected), aborts: 0, requests: [], abort() { this.aborts++; }, async stream(messages, callbacks, options) { this.requests.push({ messages: clone(messages), options: clone(options) }); return stream(messages, callbacks, options, this); } };
  providers.push(provider); return provider;
};
async function seed(session) { api.useChatStore.setState({ sessions: [clone(session)], activeSessionId: session.id }); await api.flushChatStorage(); return current(session.id); }
async function unchangedFailure(id, operation, pattern) { const before = json(current(id)); await assert.rejects(operation, pattern); assert.equal(json(current(id)), before); assert.equal(api.isSessionBusy(id), false); }
function assertPairing(messages) {
  const consumed = new Set();
  for (let index = 0; index < messages.length; index++) {
    const item = messages[index]; if (item.role === 'tool') assert(consumed.has(item.toolCallId), 'Orphan tool result');
    if (!item.toolCalls?.length) continue; const results = [];
    for (let next = index + 1; messages[next]?.role === 'tool'; next++) results.push(messages[next].toolCallId);
    assert.deepEqual(results.sort(), item.toolCalls.map(call => call.id).sort()); for (const id of results) { assert(!consumed.has(id)); consumed.add(id); }
  }
}
async function readAll(id, reference) { let cursor; const lines = []; do { const page = await api.readToolOutput(id, reference, { ...cursor, maxChars: 257 }); assert(['ok', 'partial'].includes(page.status)); for (const part of page.lines) { lines[part.line - 1] ??= ''; lines[part.line - 1] += part.text; } cursor = page.nextCursor; } while (cursor); return lines.join('\n'); }

test('low-pressure manual request uses the real summarizer and persists a smaller replay without deleting UI evidence', async () => {
  const session = await seed(sessionOf('low-pressure')); const original = clone(session); const statuses = []; const beforeCalls = modelRequests();
  const beforeTokens = api.estimateAgentRequestTokens([message('sys', 'system', config.systemPrompt), ...modelHistory(session.id)], config, [tool]);
  assert(beforeTokens < config.contextWindow / 2);
  const budget = await api.compactSession(session.id, config, { onStatus: status => statuses.push(status) });
  assert.equal(modelRequests() - beforeCalls, 1); assert.equal(budget.compactions, 1); assert.equal(budget.summaryCalls, 1); assert(budget.inputTokens < beforeTokens);
  const saved = current(session.id); assert.equal(saved.messages.length, original.messages.length);
  for (let index = 0; index < saved.messages.length; index++) { const { agentTrace: actualTrace, ...actual } = saved.messages[index]; const { agentTrace: oldTrace, ...old } = original.messages[index]; assert.deepEqual(actual, old); if (oldTrace) assert.deepEqual(actualTrace.steps, oldTrace.steps); }
  assert.deepEqual(saved.messages.at(-1).agentTrace.contextBudget, budget); assert(saved.messages.at(-1).agentTrace.replacementHistory.some(item => item.id === 'agent_compacted_memory'));
  const expected = api.estimateAgentRequestTokens([message('sys', 'system', config.systemPrompt), ...modelHistory(session.id)], config, [tool]);
  assert.equal(budget.inputTokens, expected); assert.equal(Object.values(budget.breakdown).reduce((sum, value) => sum + value, 0), expected);
  assert.equal(statuses.length, 1); assert.match(statuses[0], /手动压缩/); assert(!statuses[0].includes('接近上限'));
  const provider = providers.at(-1); assert.equal(provider.config.reasoningEffort, 'off'); assert.equal(provider.config.systemPrompt, undefined); assert.deepEqual(provider.requests[0].options, { tools: [], nativeTools: false });
  assert.equal(api.isSessionBusy(session.id), false); assert.equal(prepared, disposed);
  return { beforeTokens, afterTokens: budget.inputTokens, uiMessages: saved.messages.length, providerRequests: 1, breakdown: budget.breakdown };
});

test('a persisted legacy context budget without breakdown gains only the current forced composition', async () => {
  const session = sessionOf('legacy-budget'); const previous = { inputTokens: 12000, contextWindow: config.contextWindow, outputReserve: 2048, compactions: 2, removedMessages: 7, summaryTokens: 40 };
  session.messages.at(-1).agentTrace.contextBudget = previous; await seed(session); const oldSteps = json(session.messages.at(-1).agentTrace.steps);
  assert.equal(current(session.id).messages.at(-1).agentTrace.contextBudget.breakdown, undefined);
  const budget = await api.compactSession(session.id, config); assert.equal(budget.compactions, 3); assert(budget.removedMessages >= previous.removedMessages); assert(budget.breakdown);
  assert.equal(json(current(session.id).messages.at(-1).agentTrace.steps), oldSteps); assert.deepEqual(session.messages.at(-1).agentTrace.contextBudget, previous);
  return { previousBreakdownAvailable: false, compactions: budget.compactions, breakdown: budget.breakdown };
});

test('plain assistants remain usable and compression survives an independent store reload', async () => {
  const session = sessionOf('reload-legacy'); delete session.messages.at(-1).agentTrace; await seed(session);
  const budget = await api.compactSession(session.id, config); const first = clone(current(session.id));
  assert.deepEqual(first.messages.at(-1).agentTrace.contextBudget, budget); assert.equal(first.messages.at(-1).content, session.messages.at(-1).content);
  const reload = await import(pathToFileURL(path.join(temp, 'runtime.mjs')).href + '?reload=legacy'); await reload.useChatStore.persist.rehydrate();
  const restored = reload.useChatStore.getState().sessions.find(item => item.id === session.id); assert(restored); assert.deepEqual(JSON.parse(json(restored.messages)), JSON.parse(json(first.messages)));
  const shaped = reload.shapeHistoryForLLM(restored.messages); assert.equal(shaped.filter(item => item.id === 'agent_compacted_memory').length, 1); assert.equal(shaped.filter(item => item.content === 'Current verified answer').length, 1);
  assert(!shaped.some(item => item.agentTrace)); assert.equal(shaped.at(-2).id, 'current-user'); assertPairing(shaped);
  return { restoredMessages: restored.messages.length, projectedMessages: shaped.length, oldMessagesKept: true };
});

test('no assistant or no safe older range rejects before making a model request', async () => {
  for (const mode of ['no-assistant', 'one-turn']) {
    const session = sessionOf(mode); session.messages = mode === 'no-assistant' ? [message('user', 'user', 'Only user content')] : session.messages.slice(-2); await seed(session);
    const before = modelRequests(); await unchangedFailure(session.id, () => api.compactSession(session.id, config), mode === 'no-assistant' ? /尚无助手回复/ : /没有可安全压缩/); assert.equal(modelRequests(), before);
  } return { modelRequests: 0 };
});

test('model errors, empty responses and non-shrinking output preserve the complete original trace', async () => {
  for (const mode of ['error', 'empty', 'not-smaller']) {
    const session = sessionOf('failure-' + mode); if (mode === 'not-smaller') { session.messages[0].content = 'Old request'; session.messages[1].content = 'Old answer'; } await seed(session);
    stream = async (_messages, callbacks) => { if (mode === 'error') callbacks.onError(new Error('Synthetic summary error')); else callbacks.onComplete(mode === 'empty' ? '   ' : 'A larger summary. '.repeat(100)); };
    await unchangedFailure(session.id, () => api.compactSession(session.id, config), mode === 'error' ? /Synthetic summary error/ : mode === 'empty' ? /摘要为空/ : /未减少/);
  } return { failures: ['provider', 'empty', 'not smaller'], originalHistoryPreserved: true };
});

test('pre-abort and in-flight cancellation release only the compaction lock and ignore late model completion', async () => {
  const session = await seed(sessionOf('cancel')); const pre = new AbortController(); pre.abort(); const before = modelRequests();
  await unchangedFailure(session.id, () => api.compactSession(session.id, config, { signal: pre.signal })); assert.equal(modelRequests(), before);
  const controller = new AbortController(); let begin; const started = new Promise(resolve => { begin = resolve; }); let finish; const pending = new Promise(resolve => { finish = resolve; });
  stream = async (_messages, callbacks) => { begin(); await pending; callbacks.onComplete('Late summary must never be committed.'); };
  const original = json(current(session.id)); const running = api.compactSession(session.id, config, { signal: controller.signal }); const rejection = assert.rejects(running);
  await started; assert.equal(api.claimSessionActivity(session.id, 'run'), null); controller.abort(); await rejection; finish(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(json(current(session.id)), original); assert.equal(api.isSessionBusy(session.id), false); assert(providers.at(-1).aborts > 0); assert.equal(prepared, disposed);
  return { preAbortRequests: 0, abortedProvider: true, lateCommit: false };
});

test('busy runs, streaming messages and pending user choices reject without interrupting the owner', async () => {
  for (const mode of ['run', 'streaming', 'needs-input']) {
    const session = sessionOf('busy-' + mode); if (mode === 'streaming') session.messages.at(-1).isStreaming = true; if (mode === 'needs-input') session.messages.at(-1).agentTrace.outcome = 'needs_input'; await seed(session);
    const release = mode === 'run' ? api.claimSessionActivity(session.id, 'run') : null; const before = json(current(session.id)); const calls = modelRequests();
    try { await assert.rejects(api.compactSession(session.id, config), /会话正在执行|会话仍在执行/); assert.equal(json(current(session.id)), before); assert.equal(modelRequests(), calls); if (release) assert.equal(api.sessionActivityKind(session.id), 'run'); } finally { release?.(); }
    assert.equal(api.isSessionBusy(session.id), false);
  } return { busyStates: ['run reservation', 'streaming', 'needs_input'], modelRequests: 0 };
});

test('simultaneous manual calls are isolated while another session may compact independently', async () => {
  const first = sessionOf('parallel-a'); const second = sessionOf('parallel-b'); api.useChatStore.setState({ sessions: [first, second], activeSessionId: first.id }); await api.flushChatStorage();
  let begin; const started = new Promise(resolve => { begin = resolve; }); let finish; const pending = new Promise(resolve => { finish = resolve; }); let calls = 0;
  stream = async (_messages, callbacks) => { calls++; if (calls === 1) { begin(); await pending; } callbacks.onComplete('Keep the old verified constraints and finish remaining work.'); };
  const running = api.compactSession(first.id, config); await started; await assert.rejects(api.compactSession(first.id, config), /会话正在执行/);
  const other = await api.compactSession(second.id, config); assert.equal(other.compactions, 1); assert.equal(api.sessionActivityKind(first.id), 'compaction'); finish(); await running;
  assert.equal(calls, 2); assert.equal(api.isSessionBusy(first.id), false); assert.equal(api.isSessionBusy(second.id), false); return { independentModelCalls: calls, sameSessionDuplicateCalls: 0 };
});

test('same-id content changes, nested trace changes and appended messages invalidate the full snapshot', async () => {
  for (const mode of ['content', 'trace', 'append']) {
    const session = await seed(sessionOf('changed-' + mode)); const oldTrace = clone(session.messages.at(-1).agentTrace);
    stream = async (_messages, callbacks) => { if (mode === 'content') api.useChatStore.getState().updateMessage(session.id, 'old-user', { content: 'User changed existing content with the same id' }); else if (mode === 'trace') current(session.id).messages.at(-1).agentTrace.steps[0].assistantText = 'Changed nested execution evidence'; else api.useChatStore.getState().appendMessage(session.id, { role: 'user', content: 'New concurrent instruction' }); callbacks.onComplete('A summary built from the old content cannot commit.'); };
    await assert.rejects(api.compactSession(session.id, config), /历史发生变化/); const saved = current(session.id); assert.equal(saved.messages.at(-1).agentTrace?.replacementHistory, undefined);
    const carrier = saved.messages.find(item => item.id === 'current-answer'); assert.equal(carrier.agentTrace.contextBudget, undefined); if (mode !== 'trace') assert.deepEqual(carrier.agentTrace.steps, oldTrace.steps); else assert.equal(carrier.agentTrace.steps[0].assistantText, 'Changed nested execution evidence');
    if (mode === 'content') assert.equal(saved.messages[0].content, 'User changed existing content with the same id'); if (mode === 'append') assert.equal(saved.messages.at(-1).content, 'New concurrent instruction'); assert.equal(api.isSessionBusy(session.id), false);
  } return { invalidations: ['same message id new content', 'in-place trace.steps edit', 'new user message'] };
});

test('changes during asynchronous request preparation reject before the model and still dispose the temporary scope', async () => {
  const session = await seed(sessionOf('prepare-change')); const calls = modelRequests();
  prepare = async (...args) => { const request = await defaultPrepare(...args); api.useChatStore.getState().updateMessage(session.id, 'old-answer', { content: 'Changed during prepare await' }); return request; };
  await assert.rejects(api.compactSession(session.id, config), /历史发生变化/); assert.equal(modelRequests(), calls); assert.equal(current(session.id).messages[1].content, 'Changed during prepare await'); assert.equal(prepared, disposed); assert.equal(api.isSessionBusy(session.id), false);
  return { modelRequests: 0, temporaryScopeDisposed: true };
});

test('deleting or replacing a session during summary never resurrects it', async () => {
  for (const mode of ['delete', 'recreate']) {
    const session = await seed(sessionOf('gone-' + mode));
    stream = async (_messages, callbacks) => { api.useChatStore.getState().deleteSession(session.id); if (mode === 'recreate') { const replacement = sessionOf(session.id); replacement.createdAt = 99; api.useChatStore.setState({ sessions: [replacement] }); } callbacks.onComplete('Do not write this stale summary into a missing session.'); };
    await assert.rejects(api.compactSession(session.id, config), /变化或已删除/); await api.flushChatStorage();
    const index = JSON.parse(fixture.storage.get('eaicoding-chat-index')); if (mode === 'delete') { assert.equal(current(session.id), undefined); assert(!index.sessionIds.includes(session.id)); assert.equal(fixture.storage.has('eaicoding-chat-session:' + session.id), false); } else { assert.equal(current(session.id).createdAt, 99); assert.equal(current(session.id).messages.at(-1).agentTrace.contextBudget, undefined); } assert.equal(api.isSessionBusy(session.id), false);
  } return { deletedSessionResurrected: false, recreatedSessionOverwritten: false };
});

test('temporary scope cleanup failure prevents projection commit', async () => {
  const session = await seed(sessionOf('dispose-failure'));
  prepare = async (...args) => { const request = await defaultPrepare(...args); return { ...request, dispose: async () => { disposed++; throw new Error('Synthetic scope cleanup failure'); } }; };
  await unchangedFailure(session.id, () => api.compactSession(session.id, config), /scope cleanup failure/); assert.equal(prepared, disposed); return { originalHistoryPreserved: true };
});

test('session and index persistence failures reject and restore the original in-memory and stored trace', async () => {
  for (const mode of ['session-put', 'index-put']) {
    const session = await seed(sessionOf('persist-' + mode)); const before = json(session); let injected = false;
    if (mode === 'index-put') {
      // Force the index write this scenario is meant to fail; unchanged indexes are skipped.
      const key = 'eaicoding-chat-index'; const index = JSON.parse(fixture.storage.get(key));
      fixture.storage.set(key, json({ ...index, workspaces: [...(index.workspaces ?? []), 'D:/fixture/index-put-trigger'] }));
    }
    const unsubscribe = api.useChatStore.subscribe(state => {
      if (injected || !state.sessions.find(item => item.id === session.id)?.messages.at(-1)?.agentTrace?.contextBudget) return;
      injected = true; if (mode === 'index-put') fixture.failNext('put', null); fixture.failNext('put', new Error('Synthetic persistence failure at ' + mode));
    });
    try { await assert.rejects(api.compactSession(session.id, config), /Synthetic persistence failure/); } finally { unsubscribe(); }
    await api.flushChatStorage(); assert(injected); assert.equal(json(current(session.id)), before); assert.equal(fixture.storage.get('eaicoding-chat-session:' + session.id), before); assert.equal(api.isSessionBusy(session.id), false);
  }
  return { storageFailures: ['session body put', 'index put after session write'], oldTraceRestored: true };
});

test('cancellation, edits and deletion at the persistence boundary roll back only the owned projection', async () => {
  for (const mode of ['cancel', 'edit', 'delete']) {
    const session = await seed(sessionOf('commit-' + mode)); const before = clone(session); const controller = new AbortController(); let observed = false;
    const unsubscribe = api.useChatStore.subscribe(state => {
      const current = state.sessions.find(item => item.id === session.id);
      if (observed || !current?.messages.find(item => item.id === 'current-answer')?.agentTrace?.contextBudget) return;
      observed = true;
      if (mode === 'cancel') controller.abort(); else if (mode === 'edit') api.useChatStore.getState().updateMessage(session.id, 'old-user', { content: 'Concurrent edit during projection persistence' }); else api.useChatStore.getState().deleteSession(session.id);
    });
    try { await assert.rejects(api.compactSession(session.id, config, { signal: controller.signal })); } finally { unsubscribe(); }
    await api.flushChatStorage(); assert(observed, 'The test must reach the actual projection commit boundary');
    if (mode === 'delete') { assert.equal(current(session.id), undefined); assert.equal(fixture.storage.has('eaicoding-chat-session:' + session.id), false); }
    else {
      const saved = current(session.id); const persisted = JSON.parse(fixture.storage.get('eaicoding-chat-session:' + session.id));
      if (mode === 'cancel') { assert.equal(json(saved), json(before)); assert.equal(json(persisted), json(before)); }
      else { assert.equal(saved.messages[0].content, 'Concurrent edit during projection persistence'); assert.deepEqual(saved.messages.at(-1).agentTrace, before.messages.at(-1).agentTrace); assert.equal(persisted.messages[0].content, saved.messages[0].content); assert.equal(persisted.messages.at(-1).agentTrace.replacementHistory, undefined); }
    }
    assert.equal(api.isSessionBusy(session.id), false);
  }
  return { rollbackModes: ['cancel during commit', 'concurrent content edit', 'delete during commit'], staleProjectionPersisted: false };
});

test('archived tool groups stay paired, the latest group stays exact and original results remain readable', async () => {
  const session = sessionOf('tool-evidence'); const source = { toolCallId: 'old-tool-call', toolName: 'read_file', ok: true, content: { path: 'D:/fixture/source.ts', code_hash: 'original-exact-hash', text: 'ARCHIVED_ORIGINAL_EVIDENCE '.repeat(250) }, durationMs: 7 };
  await seed(session); const ref = await api.archiveToolOutput(session.id, 'original-run', source); const latestCall = { id: 'recent-tool-call', name: 'read_file', arguments: { path: 'D:/fixture/recent.ts' } };
  const oldCall = { id: source.toolCallId, name: source.toolName, arguments: { path: source.content.path } };
  const replacement = [message('old-user', 'user', session.messages[0].content), message('old-tool-assistant', 'assistant', 'Previously observed source', { toolCalls: [oldCall] }), message('old-tool-result', 'tool', json(source), { toolCallId: oldCall.id, toolName: oldCall.name, toolOutputRef: ref }), message('current-user', 'user', session.messages[2].content), message('recent-tool-assistant', 'assistant', 'Latest complete read', { toolCalls: [latestCall] }), message('recent-tool-result', 'tool', '{"ok":true,"content":"Exact recent evidence"}', { toolCallId: latestCall.id, toolName: latestCall.name }), message('current-answer', 'assistant', session.messages.at(-1).content)];
  const originalTrace = traceOf(); originalTrace.steps.unshift({ index: 0, assistantText: 'Previously observed source', toolCalls: [oldCall], toolResults: [source], finishReason: 'tool_call', startedAt: 0, endedAt: 1 }); originalTrace.toolCallCount = 1; originalTrace.replacementHistory = replacement; api.useChatStore.getState().setAgentTrace(session.id, 'current-answer', originalTrace); await api.flushChatStorage(); const originalSteps = json(originalTrace.steps); const archivedBody = await readAll(session.id, ref);
  let sourceHadReference = false; stream = async (request, callbacks) => { const data = JSON.parse(request.find(item => item.id === 'compact_source').content); sourceHadReference = data.some(item => item.toolOutputRef?.ref === ref.ref); callbacks.onComplete('Keep the observed source hash and archive reference ' + ref.ref + '; never repeat completed writes.'); };
  const budget = await api.compactSession(session.id, config); const projected = modelHistory(session.id); assertPairing(projected); assert(sourceHadReference); assert(!projected.some(item => item.id === 'old-tool-result'));
  for (const id of ['recent-tool-assistant', 'recent-tool-result', 'current-answer']) assert.deepEqual(JSON.parse(json(projected.find(item => item.id === id))), JSON.parse(json(replacement.find(item => item.id === id))));
  assert.equal(json(current(session.id).messages.at(-1).agentTrace.steps), originalSteps); assert.equal(await readAll(session.id, ref), archivedBody); assert.deepEqual(JSON.parse(archivedBody), source); assert.equal(await api.verifyToolOutput('different-session', ref), false);
  return { pairedLatestTools: true, originalArchiveBytes: ref.bytes, rawExecutionEvidencePreserved: true, inputTokens: budget.inputTokens };
});

test('unarchived or corrupt tool observations cannot be discarded by a forced summary', async () => {
  for (const mode of ['unarchived', 'missing-ref']) {
    const session = sessionOf('blocked-' + mode); const call = { id: 'unsafe-call', name: 'read_file', arguments: {} }; const observation = message('unsafe-result', 'tool', 'UNBACKED_TOOL_EVIDENCE '.repeat(60), { toolCallId: call.id, toolName: call.name, ...(mode === 'missing-ref' ? { toolOutputRef: { ref: 'tool-output:v1:' + 'a'.repeat(64), sha256: 'b'.repeat(64), bytes: 100, lineCount: 1 } } : {}) });
    const projection = [message('old-user', 'user', session.messages[0].content), message('unsafe-assistant', 'assistant', 'Keep the old observation', { toolCalls: [call] }), observation, message('current-user', 'user', 'Current request'), message('current-answer', 'assistant', 'Current verified answer')]; session.messages.at(-1).agentTrace.replacementHistory = projection; await seed(session);
    await api.compactSession(session.id, config); const replay = modelHistory(session.id); assertPairing(replay); assert.deepEqual(JSON.parse(json(replay.find(item => item.id === observation.id))), JSON.parse(json(observation)));
  } return { protected: ['unarchived result', 'missing archive reference'], discardedUnverifiedResults: 0 };
});

let failed = 0;
try {
  await build({
    stdin: { contents: ["export * from './src/services/agent/manual-compaction';", "export * from './src/services/agent/context-budget';", "export * from './src/services/agent/context-history';", "export * from './src/services/agent/session-activity';", "export * from './src/services/agent/tool-output-store';", "export { useChatStore } from './src/stores/chat';", "export { flushChatStorage } from './src/stores/chat-storage';"].join('\n'), resolveDir: root, loader: 'ts' },
    outfile: path.join(temp, 'runtime.mjs'), absWorkingDir: root, bundle: true, format: 'esm', platform: 'node', target: 'node22',
    external: ['@earendil-works/pi-ai', '@earendil-works/pi-ai/*', '@tauri-apps/api/*', '@huggingface/transformers', 'onnxruntime-node'],
    plugins: [{ name: 'manual-compaction-boundaries', setup(builder) {
      builder.onResolve({ filter: /^idb-keyval$/ }, () => ({ path: 'idb', namespace: 'manual-fixture' }));
      builder.onResolve({ filter: /^@\/stores\/settings$/ }, () => ({ path: 'settings', namespace: 'manual-fixture' }));
      builder.onResolve({ filter: /^@\/services\/llm$/ }, () => ({ path: 'provider', namespace: 'manual-fixture' }));
      builder.onResolve({ filter: /^\.\/runner$/ }, args => args.importer.endsWith('manual-compaction.ts') ? { path: 'request', namespace: 'manual-fixture' } : undefined);
      builder.onLoad({ filter: /.*/, namespace: 'manual-fixture' }, ({ path: fixture }) => ({ loader: 'js', contents: ({
        idb: 'export const { createStore,get,set,del,keys,delMany } = globalThis.manualFixture;',
        settings: "export const useSettingsStore = { getState: () => ({ defaultPermissionMode: 'danger-full-access' }) };",
        provider: 'export const createLLMProvider = config => globalThis.manualProviderFactory(config);',
        request: 'export const prepareSessionCompaction = (...args) => globalThis.manualPrepare(...args);',
      })[fixture] }));
    } }],
  });
  api = await import(pathToFileURL(path.join(temp, 'runtime.mjs')).href); await api.useChatStore.persist.rehydrate();
  for (const item of tests) {
    stream = defaultSummary; prepare = defaultPrepare;
    try { const evidence = await item.run(); assert.equal(prepared, disposed, 'Temporary request scopes leaked'); await api.flushChatStorage(); console.log('PASS ' + item.name + ' ' + json(evidence)); }
    catch (error) { failed++; console.error('FAIL ' + item.name); console.error(error.stack ?? error); }
  }
  assert.equal(networkCalls, 0); assert.deepEqual(backendCalls, []);
  console.log('RESULT ' + (tests.length - failed) + '/' + tests.length + ' groups passed; production service/store/summarizer/archive, synthetic provider and request preparation only; network=0, backend=0');
  if (failed) process.exitCode = 1;
} finally {
  clearMocks();
  for (const [name, descriptor] of globals) { if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name]; }
  for (const [name, value] of Object.entries(environment)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  await rm(temp, { recursive: true, force: true }); await assert.rejects(access(temp), error => error.code === 'ENOENT');
  console.log('CLEANUP removed owned project temporary directory: ' + path.relative(root, temp));
}
