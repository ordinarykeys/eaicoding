import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { mockIPC, clearMocks } from '@tauri-apps/api/mocks';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
await mkdir(path.join(root, '.tmp'), { recursive: true });
const temp = await mkdtemp(path.join(root, '.tmp', 'timeline-host-'));
const oldEnv = new Map(['TMP', 'TEMP', 'TMPDIR'].map(key => [key, process.env[key]]));
for (const key of oldEnv.keys()) process.env[key] = temp;
const oldGlobals = new Map(['window', 'localStorage', 'fetch', 'timelineHostDb', 'setInterval', 'clearInterval'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
const oldNow = Date.now;
const intervals = new Map(), requests = [], backendCalls = [], prototypes = [];
let clock = 1800000000000, networkCalls = 0, api, cleanup, signedIn = true, accountStatus;
Date.now = () => clock;
globalThis.window = globalThis;
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.timelineHostDb = new Map();
globalThis.fetch = async () => { networkCalls++; throw new Error('Unexpected Timeline host network'); };
globalThis.setInterval = (callback, ms) => { const id = {}; intervals.set(id, { callback, ms }); return id; };
globalThis.clearInterval = id => intervals.delete(id);
mockIPC((command, args) => {
  // Settings hydration synchronizes the environment independently of report queries.
  if (command === 'sync_easy_language_env') { assert.equal(typeof args.sourcePath, 'string'); return null; }
  backendCalls.push(command);
  if (command === 'deepseek_account_status') return accountStatus ? accountStatus() : { signedIn };
  throw new Error('Unexpected native command: ' + command);
}, { shouldMockEvents: true });
const clone = value => structuredClone(value), json = value => JSON.stringify(value);
const summary = label => ({ progress: [label], uncertainties: [], userActions: [] });
const valid = summary('The inspection confirmed the requested behavior.');
const defaultStream = async call => { const text = json(valid); call.callbacks.onToken(text.slice(0, 12)); call.callbacks.onToken(text.slice(12)); call.callbacks.onComplete(text); };
let stream = defaultStream;
const tests = [], test = (name, run) => tests.push({ name, run });
const current = id => api.useChatStore.getState().sessions.find(session => session.id === id);
const reports = id => api.getTimeline(id).view.reports;
const chat = id => json(current(id)?.messages);
const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(predicate) { for (let attempt = 0; attempt < 40; attempt++) { if (predicate()) return; await tick(); } assert(predicate(), 'Expected report state did not settle'); }
const model = id => ({ id, name: id, contextWindow: 64000, maxTokens: 8192, protocol: 'openai-responses' });
const customProfile = (id = 'reports-provider') => ({ id, authMode: 'api-key', name: 'Saved report provider', provider: 'report-fixture', protocol: 'openai-chat-completions', baseUrl: 'https://saved.invalid', apiKeyEncrypted: '', credentialConfigured: true, model: 'model-a', models: [model('model-a'), { ...model('model-b'), baseUrl: 'https://model-route.invalid', protocol: 'anthropic-messages' }], maxTokens: 8192, temperature: 0.3 });
const message = (id, role, content, timestamp, extra = {}) => ({ id, role, content, timestamp, ...extra });
function messagesFor(id, start) {
  const step = (index, endedAt, text, callId) => ({ index, assistantText: text, startedAt: endedAt - 10, endedAt, finishReason: 'tool_call', toolCalls: [{ id: callId, name: 'inspect_workspace', arguments: { target: id } }], toolResults: [{ toolCallId: callId, toolName: 'inspect_workspace', success: true, content: 'OBSERVATION_' + id + '_' + text }] });
  return [
    message('goal-' + id, 'user', 'GOAL_' + id + ': verify the requested behavior', start - 1000),
    message('old-' + id, 'assistant', 'OLD_RESULT_EXCLUDE_' + id, start - 100),
    message('trace-' + id, 'assistant', 'PARTIAL_DRAFT_EXCLUDE_' + id, start - 50, { isStreaming: true, providerMessage: { private: 'PROVIDER_REPLAY_EXCLUDE' }, agentTrace: {
      goal: 'GOAL_' + id, steps: [step(1, start - 1, 'OLD_STEP_EXCLUDE', 'old-tool-' + id), step(2, clock - 1000, 'CURRENT_RESULT_' + id, 'new-tool-' + id), step(3, clock + 1000, 'FUTURE_STEP_EXCLUDE', 'future-tool-' + id), step(4, 0, 'PARTIAL_STEP_EXCLUDE', 'partial-tool-' + id)],
      finalAnswer: 'PARTIAL_DRAFT_EXCLUDE', outcome: 'answer', startedAt: start, endedAt: clock, toolCallCount: 2, replacementHistory: [message('private', 'user', 'REPLACEMENT_HISTORY_EXCLUDE', start)],
    } }),
  ];
}
function seed(id, { enabled = false, tools = 1, previous = false, evidence = true } = {}) {
  const start = clock - 120000;
  const session = { id, title: 'Report fixture ' + id, createdAt: start, updatedAt: start, messages: evidence ? messagesFor(id, start) : [] };
  api.useChatStore.setState(state => ({ sessions: [...state.sessions, session], activeSessionId: id }));
  api.updateTimeline(id, state => ({ ...state, settings: { reportsEnabled: enabled, intervalMs: 60000, rollupFactors: [] }, toolCount: tools, covered: previous ? 1 : 0, lastReportEnd: start, activity: { ...state.activity, ranges: [[start, clock - 500]], open: null },
    view: { ...state.view, reports: previous ? [{ id: 'report-prior-' + id, level: 0, start: start - 60000, end: start, createdAt: start, policy: json([60000]), children: [], source: 'model', toolCount: 1, covered: 1, contextSeq: 1, summary: summary('PRIOR_CONTEXT_ONLY') }] : [] },
  }));
  return { id, start, original: chat(id) };
}
function mount() { assert.equal(cleanup, undefined); cleanup = api.mountTimelineReports(); return cleanup; }
function holdStream() {
  let enter, release, call; const entered = new Promise(resolve => { enter = resolve; }); const waiting = new Promise(resolve => { release = resolve; });
  stream = async request => { call = request; enter(request); await waiting; };
  return { entered, finish(text = json(valid)) { assert(call); call.callbacks.onToken('LATE'); call.callbacks.onComplete(text); release(); } };
}
async function reset() {
  cleanup?.(); cleanup = undefined; api.cancelTimelineReports();
  api.useChatStore.setState({ sessions: [], activeSessionId: null }); await api.flushChatStorage();
  api.useSettingsStore.setState({ profiles: [customProfile()], activeProfileId: 'reports-provider', systemPrompt: 'CHAT_SYSTEM_PROMPT_EXCLUDE' });
  signedIn = true; accountStatus = undefined; stream = defaultStream; clock += 1000000;
  assert.equal(intervals.size, 0, 'Leaked report scheduler');
}

test('disabled defaults create no provider, credential lookup, timer, or chat message', async () => {
  const item = seed('default-off'); const before = requests.length, nativeBefore = backendCalls.length; mount();
  api.recordTimelineActivity(item.id, { running: true, toolCount: 1, at: item.start }); await tick();
  assert.equal(api.getTimeline(item.id).settings.reportsEnabled, false); assert.equal(intervals.size, 0);
  assert.equal(requests.length, before); assert.equal(backendCalls.length, nativeBefore); assert.equal(chat(item.id), item.original);
  return { providerRequests: 0, credentialLookups: 0, reportTimers: 0 };
});

test('manual request uses real selected-model helpers, scoped evidence, validation, and durable reports', async () => {
  const item = seed('manual', { tools: 2, previous: true }); mount(); const before = requests.length;
  const result = await api.requestTimelineReport(item.id); assert.equal(result.length, 1); assert.equal(requests.length, before + 1);
  const request = requests.at(-1); assert.equal(request.className, 'PiProvider');
  assert.equal(request.config.profileId, 'reports-provider'); assert.equal(request.config.apiKey, ''); assert.equal(request.config.model, 'model-a');
  assert.equal(request.config.protocol, 'openai-responses'); assert.equal(request.config.baseUrl, 'https://saved.invalid');
  assert.equal(request.config.reasoningEffort, 'off'); assert.equal(request.config.systemPrompt, undefined); assert.equal(request.config.maxTokens, 4096);
  assert.deepEqual(request.options, { tools: [], nativeTools: false }); assert.deepEqual(request.messages.map(message => message.role), ['system', 'user']);
  assert(request.messages[0].content.includes(api.reportStyle)); assert(request.messages[0].content.includes(String.fromCharCode(10)));
  const text = request.messages[1].content, evidence = JSON.parse(text);
  assert.equal(evidence.goal, 'GOAL_manual: verify the requested behavior'); assert.equal(evidence.previous.progress[0], 'PRIOR_CONTEXT_ONLY');
  assert(text.includes('CURRENT_RESULT_manual')); assert(text.includes('OBSERVATION_manual'));
  for (const excluded of ['OLD_RESULT_EXCLUDE', 'OLD_STEP_EXCLUDE', 'FUTURE_STEP_EXCLUDE', 'PARTIAL_STEP_EXCLUDE', 'PARTIAL_DRAFT_EXCLUDE', 'PROVIDER_REPLAY_EXCLUDE', 'REPLACEMENT_HISTORY_EXCLUDE', 'CHAT_SYSTEM_PROMPT_EXCLUDE']) assert(!text.includes(excluded), excluded);
  assert.deepEqual(result[0].summary, valid); assert.equal(api.getTimeline(item.id).covered, 2); assert.equal(chat(item.id), item.original);
  const saved = JSON.parse(globalThis.timelineHostDb.get('eaicoding-chat-session:' + item.id)); assert.deepEqual(saved.timeline.view.reports.at(-1).summary, valid);
  assert.equal(json(saved.messages), item.original); return { requests: 1, selectedProtocol: request.config.protocol, chatMessagesAdded: 0, savedReports: saved.timeline.view.reports.length };
});

test('account selection uses native status and credential isolation through the real factory', async () => {
  const item = seed('account'); api.useSettingsStore.setState({ profiles: [{ id: 'account', ...api.DEFAULT_PROVIDER_PROFILE, apiKeyEncrypted: '' }], activeProfileId: 'account' }); mount();
  const nativeBefore = backendCalls.length; await api.requestTimelineReport(item.id); const request = requests.at(-1);
  assert.equal(request.className, 'DeepSeekMessagesProvider'); assert.equal(request.config.profileId, undefined); assert.equal(request.config.apiKey, '');
  assert.equal(request.config.protocol, 'anthropic-messages'); assert.equal(request.config.baseUrl, 'https://api.deepseek.com/anthropic');
  assert.deepEqual(backendCalls.slice(nativeBefore), ['deepseek_account_status']); assert.equal(chat(item.id), item.original);
  const denied = seed('signed-out'); signedIn = false; const before = requests.length;
  await assert.rejects(api.requestTimelineReport(denied.id), /请先登录/); assert.equal(requests.length, before); assert.equal(reports(denied.id).length, 0);
  assert.equal(chat(denied.id), denied.original); return { savedCredentialsRead: false, signedOutProviderRequests: 0 };
});

test('only enabled running sessions retain schedulers and automatic/manual requests share one query', async () => {
  const item = seed('scheduled', { enabled: true }); mount(); assert.equal(intervals.size, 0); const held = holdStream(), before = requests.length;
  api.recordTimelineActivity(item.id, { running: true, at: item.start }); const request = await held.entered;
  assert.equal(intervals.size, 1); assert.equal([...intervals.values()][0].ms, 60000); const timer = [...intervals.values()][0];
  const manual = api.requestTimelineReport(item.id); await tick(); assert.equal(requests.length, before + 1); held.finish(); await manual;
  assert.equal(request.signal.aborted, false); assert.equal(reports(item.id).length, 1);
  timer.callback(); await tick(); assert.equal(requests.length, before + 1);
  api.recordTimelineActivity(item.id, { running: false, at: clock }); assert.equal(intervals.size, 0); timer.callback(); await tick();
  assert.equal(requests.length, before + 1); assert.equal(chat(item.id), item.original); return { concurrentRequests: 1, idleTimers: 0 };
});

test('selected model changes abort an in-flight query and discard its late report', async () => {
  const item = seed('model-change'); mount(); const held = holdStream(); const operation = api.requestTimelineReport(item.id);
  const rejected = assert.rejects(operation, /取消|changed|aborted/i), request = await held.entered;
  await api.useSettingsStore.getState().selectModel('reports-provider', 'model-b'); await rejected; assert(request.signal.aborted);
  held.finish(); await tick(); assert.equal(reports(item.id).length, 0); assert.equal(api.getTimeline(item.id).covered, 0); assert.equal(api.getTimeline(item.id).view.error, null);
  stream = defaultStream; await api.requestTimelineReport(item.id); const next = requests.at(-1);
  assert.equal(next.config.model, 'model-b'); assert.equal(next.config.protocol, 'anthropic-messages'); assert.equal(next.config.baseUrl, 'https://model-route.invalid');
  assert.equal(chat(item.id), item.original); return { canceledSignal: true, lateReportsSaved: 0, nextModel: next.config.model };
});

test('model changes during asynchronous credential readiness prevent provider creation', async () => {
  const item = seed('account-pending'); api.useSettingsStore.setState({ profiles: [{ id: 'account', ...api.DEFAULT_PROVIDER_PROFILE, apiKeyEncrypted: '' }, customProfile()], activeProfileId: 'account' }); mount();
  let enter, release; const entered = new Promise(resolve => { enter = resolve; }); const status = new Promise(resolve => { release = resolve; }); accountStatus = () => { enter(); return status; };
  const before = requests.length, operation = api.requestTimelineReport(item.id), rejected = assert.rejects(operation, /取消|changed|aborted/i);
  await entered; api.useSettingsStore.getState().setActiveProfile('reports-provider'); await rejected; release({ signedIn: true }); await tick();
  assert.equal(requests.length, before); assert.equal(reports(item.id).length, 0); assert.equal(chat(item.id), item.original); return { lateProviderCreations: 0 };
});

test('theme changes and active-session selection preserve each independent report source', async () => {
  const first = seed('first-session'), second = seed('second-session'); mount(); const held = holdStream();
  const operation = api.requestTimelineReport(first.id); const request = await held.entered;
  api.useSettingsStore.setState({ theme: 'dark' }); api.useChatStore.getState().setActiveSession(second.id); await tick();
  assert.equal(request.signal.aborted, false); assert(request.messages[1].content.includes('GOAL_first-session')); assert(!request.messages[1].content.includes('GOAL_second-session'));
  held.finish(); await operation; assert.equal(reports(first.id).length, 1); assert.equal(reports(second.id).length, 0);
  assert.equal(chat(first.id), first.original); assert.equal(chat(second.id), second.original); return { crossSessionWrites: 0, canceledByTheme: false };
});

test('disabling reports aborts automatic work and removes its scheduler', async () => {
  const item = seed('disable', { enabled: true }); mount(); const held = holdStream(); api.recordTimelineActivity(item.id, { running: true, at: item.start });
  const request = await held.entered; assert.equal(intervals.size, 1); api.setTimelineReportSettings(item.id, { reportsEnabled: false });
  await until(() => request.signal.aborted); assert.equal(intervals.size, 0); held.finish(); await tick();
  assert.equal(reports(item.id).length, 0); assert.equal(api.getTimeline(item.id).covered, 0); assert.equal(chat(item.id), item.original); return { staleReports: 0, timers: 0 };
});

test('session deletion aborts its automatic stream without resurrecting storage or chat', async () => {
  const item = seed('deleted', { enabled: true }); mount(); const held = holdStream(); api.recordTimelineActivity(item.id, { running: true, at: item.start });
  const request = await held.entered; api.useChatStore.getState().deleteSession(item.id); await until(() => request.signal.aborted);
  held.finish(); await tick(); await api.flushChatStorage(); assert.equal(current(item.id), undefined); assert.equal(intervals.size, 0);
  assert.equal(globalThis.timelineHostDb.has('eaicoding-chat-session:' + item.id), false); return { sessionResurrections: 0, pendingTimers: 0 };
});

test('archiving cancels automatic reports and preserves transcript and report settings', async () => {
  const item = seed('archived-report', { enabled: true });
  api.useChatStore.setState(state => ({ sessions: state.sessions.map(session => session.id !== item.id ? session : {
    ...session, messages: session.messages.map(message => ({ ...message, isStreaming: false })),
  }) }));
  const original = chat(item.id); mount(); const held = holdStream();
  api.recordTimelineActivity(item.id, { running: true, at: item.start });
  const request = await held.entered; assert.equal(intervals.size, 1);
  api.useChatStore.getState().archiveSession(item.id);
  await until(() => request.signal.aborted); assert.equal(intervals.size, 0);
  held.finish(); await tick();
  assert.equal(reports(item.id).length, 0); assert.equal(chat(item.id), original);
  assert.equal(api.getTimeline(item.id).settings.reportsEnabled, true);
  cleanup(); cleanup = undefined; mount(); await tick();
  assert.equal(intervals.size, 0, 'Archived sessions must not remount a report scheduler');
  return { archiveTimers: 0, lateReportsSaved: 0, transcriptPreserved: true };
});

test('unmount aborts a manual stream, unregisters callbacks, and supports a clean remount', async () => {
  const item = seed('unmount'); const dispose = mount(), held = holdStream(); const operation = api.requestTimelineReport(item.id);
  const rejected = assert.rejects(operation, /取消|unmounted|aborted/i), request = await held.entered; dispose(); dispose(); cleanup = undefined; await rejected;
  assert(request.signal.aborted); held.finish(); await tick(); assert.equal(reports(item.id).length, 0); assert.equal(intervals.size, 0);
  await assert.rejects(api.requestTimelineReport(item.id), /unavailable/); assert.equal(chat(item.id), item.original);
  stream = defaultStream; mount(); await api.requestTimelineReport(item.id); assert.equal(reports(item.id).length, 1); return { oldStreamCanceled: true, remountReports: 1 };
});

test('archiving also cancels manual reports and rejects new requests until restoration', async () => {
  const item = seed('archived-manual', { evidence: false }); mount();
  const held = holdStream(); const operation = api.requestTimelineReport(item.id);
  const rejected = assert.rejects(operation, /取消|changed|aborted/i), request = await held.entered;
  api.useChatStore.getState().archiveSession(item.id); await rejected; assert(request.signal.aborted);
  held.finish(); await tick(); assert.equal(reports(item.id).length, 0);
  await assert.rejects(api.requestTimelineReport(item.id), /已归档/);
  api.useChatStore.getState().unarchiveSession(item.id); stream = defaultStream;
  await api.requestTimelineReport(item.id); assert.equal(reports(item.id).length, 1);
  return { lateManualReports: 0, restoredReports: 1 };
});

test('provider failures, invalid output, incomplete responses, and unexpected tools never commit reports', async () => {
  const variants = [
    ['provider-error', async call => { call.callbacks.onError(new Error('Report provider refused')); call.callbacks.onComplete(json(valid)); }, /provider refused/],
    ['provider-reject', async () => { throw new Error('Report transport rejected'); }, /transport rejected/],
    ['empty', async call => { call.callbacks.onComplete(''); }, /为空/],
    ['incomplete', async call => { call.callbacks.onToken(json(valid)); }, /未完整结束/],
    ['invalid-json', async call => { call.callbacks.onComplete('not-json'); }, /JSON|Unexpected/],
    ['invalid-schema', async call => { call.callbacks.onComplete(json({ ...valid, unexpected: true })); }, /unrecognized|unexpected/i],
    ['overlong-cjk', async call => { call.callbacks.onComplete(json(summary('中'.repeat(161)))); }, /160/],
    ['tool-call', async call => { call.callbacks.onToolCall({ id: 'unwanted', name: 'write_file', arguments: {} }); }, /工具调用/],
  ];
  mount(); for (const [id, behavior, pattern] of variants) {
    const item = seed(id); stream = behavior; const before = requests.length; await assert.rejects(api.requestTimelineReport(id), pattern);
    assert.equal(requests.length, before + 1); if (['provider-error', 'provider-reject', 'incomplete', 'tool-call'].includes(id)) assert(requests.at(-1).signal.aborted, id);
    assert.equal(reports(id).length, 0); assert.equal(api.getTimeline(id).covered, 0);
    assert.equal(chat(id), item.original); assert(api.getTimeline(id).view.error);
  } return { rejectedVariants: variants.length, reportCommits: 0, chatMessagesAdded: 0 };
});

test('rollups use saved child summaries and interval evidence without replaying chat', async () => {
  const item = seed('rollup', { tools: 2 }); const policy = json([60000, 2]);
  const child = (id, start, end, covered) => ({ id, level: 0, start, end, createdAt: end, policy, children: [], source: 'model', toolCount: 1, covered, contextSeq: 2, workMs: end - start, summary: summary('CHILD_EVIDENCE_' + id) });
  api.updateTimeline(item.id, state => ({ ...state, settings: { reportsEnabled: false, intervalMs: 60000, rollupFactors: [2] }, covered: 2, lastReportEnd: clock - 60000, activity: { ...state.activity, ranges: [], open: null },
    view: { ...state.view, reports: [child('report-child-a', clock - 300000, clock - 240000, 1), child('report-child-b', clock - 240000, clock - 180000, 2)] },
  })); mount(); const before = requests.length, result = await api.requestTimelineReport(item.id);
  assert.equal(result.length, 1); assert.equal(result[0].level, 1); assert.equal(requests.length, before + 1);
  const evidence = JSON.parse(requests.at(-1).messages[1].content); assert.equal(evidence.children.length, 2); assert.equal(evidence.observations, undefined); assert.equal(evidence.goal, undefined);
  assert(evidence.children.every(child => child.summary.progress[0].startsWith('CHILD_EVIDENCE_'))); assert(!json(evidence).includes('CURRENT_RESULT_rollup'));
  assert.equal(chat(item.id), item.original); return { childSummaries: 2, rawChatReplays: 0 };
});

test('missing profiles and oversized evidence fail before constructing a provider', async () => {
  mount(); const missing = seed('no-model'); api.useSettingsStore.setState({ profiles: [], activeProfileId: null }); const before = requests.length;
  await assert.rejects(api.requestTimelineReport(missing.id), /选择可用的模型/); assert.equal(requests.length, before); assert.equal(chat(missing.id), missing.original);
  api.useSettingsStore.setState({ profiles: [customProfile()], activeProfileId: 'reports-provider' }); const oversized = seed('too-large');
  api.useChatStore.getState().updateMessage(oversized.id, 'goal-' + oversized.id, { content: 'x'.repeat(300000) }); const original = chat(oversized.id);
  await assert.rejects(api.requestTimelineReport(oversized.id), /context|token|上下文|预算/i); assert.equal(requests.length, before); assert.equal(chat(oversized.id), original);
  assert.equal(reports(oversized.id).length, 0); return { providerRequests: 0 };
});

let failed = 0;
try {
  const built = await build({
    stdin: { contents: [
      "export { mountTimelineReports } from './src/services/timeline-host';",
      "export * from './src/services/timeline/reports';",
      "export { reportStyle } from './src/services/timeline/prompt';",
      "export { getTimeline, updateTimeline, setTimelineReportSettings } from './src/services/timeline/storage';",
      "export { useChatStore } from './src/stores/chat';",
      "export { flushChatStorage } from './src/stores/chat-storage';",
      "export { useSettingsStore, DEFAULT_PROVIDER_PROFILE } from './src/stores/settings';",
      "export { PiProvider } from './src/services/llm/pi-provider';",
      "export { DeepSeekMessagesProvider } from './src/services/llm/deepseek-messages';",
    ].join(String.fromCharCode(10)), resolveDir: root, loader: 'ts' },
    outfile: path.join(temp, 'runtime.mjs'), bundle: true, platform: 'node', format: 'esm', target: 'node22', packages: 'external', metafile: true, tsconfig: path.join(root, 'tsconfig.json'), logLevel: 'silent',
    plugins: [{ name: 'timeline-host-storage-only', setup(builder) {
      const stubs = new Map([['@/lib/idb-storage', 'idb'], ['@/services/agent/tool-output-store', 'outputs']]);
      builder.onResolve({ filter: new RegExp('^@/') }, args => stubs.has(args.path) ? { path: stubs.get(args.path), namespace: 'timeline-host-fixture' } : undefined);
      builder.onLoad({ filter: /.*/, namespace: 'timeline-host-fixture' }, args => ({ loader: 'ts', contents: args.path === 'idb'
        ? 'export const idbStorage = { async getItem(key) { return globalThis.timelineHostDb.get(key) ?? null; }, async setItem(key, value) { globalThis.timelineHostDb.set(key, value); }, async removeItem(key) { globalThis.timelineHostDb.delete(key); } };'
        : 'export async function clearToolOutputs() {}' }));
    } }],
  });
  assert(!Object.keys(built.metafile.inputs).some(file => file.split(String.fromCharCode(92)).join('/').endsWith('/agent/runner.ts')), 'Report host imported agent runner');
  api = await import(pathToFileURL(path.join(temp, 'runtime.mjs')).href); await api.useSettingsStore.persist.rehydrate(); await api.useChatStore.persist.rehydrate();
  for (const Provider of [api.PiProvider, api.DeepSeekMessagesProvider]) {
    const original = Provider.prototype.stream; prototypes.push([Provider.prototype, original]);
    Provider.prototype.stream = async function(messages, callbacks, options) {
      const controller = new AbortController(); this.abortController = controller;
      const call = { className: this.constructor.name, config: clone(this.config), messages: clone(messages), options: clone(options), callbacks, signal: controller.signal };
      requests.push(call); return stream(call);
    };
  }
  for (const item of tests) {
    await reset();
    try { const evidence = await item.run(); await api.flushChatStorage(); console.log('PASS ' + item.name + ' ' + json(evidence)); }
    catch (error) { failed++; console.error('FAIL ' + item.name); console.error(error.stack ?? error); }
    finally { cleanup?.(); cleanup = undefined; await api.flushChatStorage(); assert.equal(intervals.size, 0); }
  }
  assert.equal(networkCalls, 0); assert(backendCalls.every(command => command === 'deepseek_account_status'));
  console.log('Timeline host checks: ' + (tests.length - failed) + '/' + tests.length + '; external network=' + networkCalls + '; real model settings/factory/budget/parser/store imported; provider streams mocked');
} finally {
  cleanup?.(); api?.cancelTimelineReports(); if (api) await api.flushChatStorage();
  for (const [prototype, original] of prototypes) prototype.stream = original;
  clearMocks(); Date.now = oldNow;
  for (const [key, descriptor] of oldGlobals) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key]; }
  for (const [key, value] of oldEnv) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  await rm(temp, { recursive: true, force: true });
}
if (failed) process.exitCode = 1;
