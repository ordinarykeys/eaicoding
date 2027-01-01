import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { mockIPC, clearMocks } from '@tauri-apps/api/mocks';

// Exercise the real runner/provider/tool dispatch. Only native IPC and IndexedDB
// are fixtures; deferred replies establish ordering without timing-based sleeps.
const root = process.cwd();
await mkdir(path.join(root, '.tmp'), { recursive: true });
const temp = await mkdtemp(path.join(root, '.tmp/eaicoding-subagents-'));
const globalNames = ['window', 'localStorage', 'fetch', 'subagentFixture'];
const globals = new Map(globalNames.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
const online = Object.getOwnPropertyDescriptor(globalThis.navigator, 'onLine');
const environment = Object.fromEntries(['TMP', 'TEMP', 'TMPDIR'].map(name => [name, process.env[name]]));
const fixture = { storage: new Map(), checkpoints: [], history: [] };
globalThis.window = globalThis;
globalThis.subagentFixture = fixture;
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.fetch = async () => { throw new Error('Unexpected network in subagent fixture'); };
Object.defineProperty(globalThis.navigator, 'onLine', { value: true, configurable: true });
for (const name of Object.keys(environment)) process.env[name] = temp;
const config = { provider: 'deepseek', protocol: 'openai-chat-completions', baseUrl: 'https://fixture.invalid', apiKey: 'fixture-only', model: 'deepseek-flash', contextWindow: 128000, maxTokens: 2048, retryPolicy: { mode: 'normal', maxRetries: 0 } };
const tests = [];
const test = (name, run) => tests.push({ name, run });
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const deadline = async (promise, label, ms = 5000) => {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Timed out: ' + label)), ms); })]); }
  finally { clearTimeout(timer); }
};
const tick = () => new Promise(resolve => setImmediate(resolve));
const message = (id, role, content, extra = {}) => ({ id, role, content, timestamp: 1, ...extra });
const traceOf = (answer = 'fixture answer', outcome = 'answer', toolCallCount = 0) => ({ goal: 'fixture', steps: [], finalAnswer: answer, outcome, startedAt: 1, endedAt: 2, toolCallCount });
const call = (name, args, id = name) => ({ name, arguments: args, id });
const delegate = (name, prompt = 'Inspect delegated work') => call('subagent', { name, prompt, description: 'Inspect delegated work' }, 'spawn-' + name);
const reply = (text = '', calls = []) => ({ status: 200, statusText: 'OK', text: JSON.stringify({ choices: [{ message: { content: text, ...(calls.length ? { tool_calls: calls.map(item => ({ id: item.id, type: 'function', function: { name: item.name, arguments: JSON.stringify(item.arguments) } })) } : {}) }, finish_reason: calls.length ? 'tool_calls' : 'stop' }] }) });
const toolsReply = (...calls) => reply('', calls);
const bodyText = body => body.messages.map(item => typeof item.content === 'string' ? item.content : JSON.stringify(item.content)).join('\n');
const actorOf = body => body.messages.filter(item => item.role === 'system').map(item => item.content).join('\n').match(/【当前子智能体】你的名称是 ([^，]+)，/)?.[1] ?? 'lead';
const toolResults = body => body.messages.filter(item => item.role === 'tool').map(item => JSON.parse(item.content));
function assertPaired(body) {
  const pending = new Set();
  for (const item of body.messages) {
    if (item.role === 'tool') { assert(pending.delete(item.tool_call_id), 'orphan/duplicate tool result ' + item.tool_call_id); continue; }
    assert.equal(pending.size, 0, 'a model request contains an unfinished tool batch: ' + [...pending]);
    for (const tool of item.tool_calls ?? []) { assert(!pending.has(tool.id)); pending.add(tool.id); }
  }
  assert.equal(pending.size, 0, 'model request ends with unfinished tool calls');
}

let api;
function controlledTree() {
  const starts = [];
  const tree = new api.SubagentCoordinator(input => {
    const done = deferred();
    const run = { input, done, aborted: false, paused: false }; starts.push(run);
    return { promise: done.promise, abort() { run.aborted = true; done.resolve(traceOf('cancelled', 'aborted')); }, pause() { run.paused = true; }, resume() { run.paused = false; } };
  });
  return { tree, starts };
}
function installRuntime(onModel, backend = () => { throw new Error('Unexpected native operation'); }, settings = {}) {
  const rounds = new Map(), requests = [], native = [], errors = [], gates = new Set(), handles = [];
  const events = [], waiters = [];
  const record = event => { events.push(event); for (let i = waiters.length - 1; i >= 0; i--) if (waiters[i].predicate(event)) waiters.splice(i, 1)[0].resolve(event); };
  const env = { root: 'D:/fixture/eroot', root_source: 'bundled', exists: true, is_compile_ready: true, tools: [], support_library_files: 0, module_files: 0, warnings: [] };
  mockIPC(async (command, args) => {
    try {
      if (command === 'probe_easy_language_env') return env;
      if (command === 'prepare_agent_context') return { instructions: { files: [], oversized: [], notes: [] }, probe: env };
      if (command === 'sync_easy_language_env') return { state: 'skipped', warnings: [], finished_at_ms: 0 };
      if (command === 'agent_runtime_settings') return { skillDirectories: [], disabledSkills: [], additionalRoots: [], commandsEnabled: false, allowedExecutables: [], mcpServers: [], idleTimeoutSeconds: settings.idleTimeoutSeconds ?? 600 };
      if (command.startsWith('session_history_')) {
        fixture.history.push({ command, request: args.request });
        if (command === 'session_history_checkpoint') return { checkpointId: 'fixture-' + args.request.sessionId };
        return undefined;
      }
      if (command === 'cancel_agent_task') { native.push({ command, args }); record({ type: 'cancel', requestId: args.requestId }); return true; }
      if (command === 'agent_runtime_request') {
        native.push({ command, args });
        if (args.input.operation === 'skills.list') return { skills: [], errors: [] };
        if (args.input.operation === 'scope.call.open') return { approvalRequired: false };
        if (args.input.operation === 'scope.command.open') return { commandId: 'fixture-command-' + args.requestId };
        if (['scope.open', 'scope.close', 'scope.check', 'scope.update', 'scope.call.approve', 'scope.call.close'].includes(args.input.operation)) return { success: true };
        throw new Error('Unexpected extension operation ' + args.input.operation);
      }
      if (command === 'llm_proxy_stream') {
        const body = structuredClone(args.request.body), actor = actorOf(body), round = (rounds.get(actor) ?? 0) + 1; rounds.set(actor, round);
        assertPaired(body);
        const request = { actor, round, body, requestId: args.requestId, streamId: args.request.requestId }; requests.push(request); record({ type: 'request', ...request });
        return await onModel(request);
      }
      native.push({ command, args }); return await backend(command, args);
    } catch (error) { errors.push(error); throw error; }
  }, { shouldMockEvents: true });
  // Tauri's event mock accepts id, while the real unlisten command uses eventId.
  const invoke = window.__TAURI_INTERNALS__.invoke;
  window.__TAURI_INTERNALS__.invoke = (command, args, options) => invoke(command, command === 'plugin:event|unlisten' ? { ...args, id: args.eventId } : args, options);
  return {
    requests, native, rounds, errors, events,
    start(options = {}) { const handle = api.startAgentRun({ config, userInput: 'Inspect work with delegated agents', history: [], sessionId: null, maxSteps: 16, permissionMode: 'danger-full-access', ...options }); handles.push(handle); return handle; },
    gate() { const gate = deferred(); gates.add(gate); return gate; },
    event(predicate, label) { const existing = events.find(predicate); if (existing) return Promise.resolve(existing); return deadline(new Promise(resolve => waiters.push({ predicate, resolve })), label); },
    healthy() { if (errors.length) throw new AggregateError(errors, 'IPC fixture assertions failed', { cause: errors[0] }); },
    async close() { for (const handle of handles) handle.abort(); for (const gate of gates) gate.resolve(reply('Fixture cleanup')); try { await deadline(Promise.allSettled(handles.map(handle => handle.promise)), 'runtime cleanup'); } finally { clearMocks(); } },
  };
}
const seedSession = id => api.useChatStore.setState(state => ({ sessions: [...state.sessions.filter(session => session.id !== id), { id, title: id, messages: [], createdAt: 1, updatedAt: 1, permissionMode: 'danger-full-access' }] }));

try {
  await build({
    stdin: { contents: [
      "export { startAgentRun } from './agent/runner';",
      "export * from './agent/subagents';",
      "export { readExecutionSnapshot } from './agent/execution-store';",
      "export { captureSessionCheckpoint } from './session-history';",
      "export { useChatStore } from '../stores/chat';",
      "export { splitChatStorage, flushChatStorage } from '../stores/chat-storage';",
      "export { settledHistorySession } from './session-history';",
      "export { getSessionWorkflow } from './workflow/session';",
      "export { getTimeline } from './timeline/api';",
    ].join('\n'), resolveDir: path.join(root, 'src/services'), loader: 'ts' },
    outfile: path.join(temp, 'subagents.mjs'), bundle: true, platform: 'node', format: 'esm', target: 'node22',
    external: ['@huggingface/transformers', 'onnxruntime-node'],
    plugins: [{ name: 'subagent-indexeddb-fixture', setup(builder) {
      builder.onResolve({ filter: /^idb-keyval$/ }, () => ({ path: 'subagent-idb', namespace: 'fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
        contents: [
          'import { createToolOutputIdbFixture } from ' + JSON.stringify(path.join(root, 'scripts/helpers/tool-output-idb-fixture.mjs')) + ';',
          'const owner = globalThis.subagentFixture; const fixture = createToolOutputIdbFixture(owner.storage);',
          'export const { createStore, get, keys, delMany, update } = fixture;',
          "export const set = async (key, value) => { await fixture.set(key, value); if (String(key).startsWith('eaicoding-agent-execution:')) owner.checkpoints.push({ operation: 'set', key, value: JSON.parse(value) }); };",
          "export const del = async key => { await fixture.del(key); if (String(key).startsWith('eaicoding-agent-execution:')) owner.checkpoints.push({ operation: 'delete', key }); };",
        ].join('\n'), loader: 'js', resolveDir: root,
      }));
    } }],
  });
  const startupSync = deferred();
  mockIPC(command => {
    assert.equal(command, 'sync_easy_language_env', 'unexpected native work during store hydration');
    startupSync.resolve(); return { state: 'skipped', warnings: [], finished_at_ms: 0 };
  }, { shouldMockEvents: true });
  api = await import(pathToFileURL(path.join(temp, 'subagents.mjs')).href);
  await deadline(startupSync.promise, 'settings hydration environment fixture');

  test('one shared capacity of eight includes nested and reentrant children', async () => {
    const { tree, starts } = controlledTree();
    try {
      tree.spawn('lead', 'inspect', 'inspect', 'branch');
      tree.spawn('branch', 'inspect', 'inspect', 'nested');
      for (let i = 0; i < 6; i++) tree.spawn('lead', 'inspect', 'inspect', 'worker-' + i);
      assert.equal(tree.list('branch').running, 8); assert.equal(tree.list('lead').limit, 8);
      assert.throws(() => tree.spawn('branch/nested', 'overflow', 'overflow', 'leaf'), /并发已达 8/);
      assert.throws(() => tree.spawn('lead', 'overflow', 'overflow', 'overflow'), /并发已达 8/);
      assert.equal(starts.length, 8, 'overflow must not invoke the start callback');
      starts[2].done.resolve(traceOf('slot released')); await tree.wait('lead', ['worker-0'], 1000, new AbortController().signal);
      assert.deepEqual(tree.spawn('branch/nested', 'inspect', 'inspect', 'leaf'), { kind: 'activation', name: 'branch/nested/leaf' });
      assert.equal(tree.list('lead').running, 8);
    } finally { await tree.dispose(); }
    let nestedRejection; const active = []; let reentrant;
    reentrant = new api.SubagentCoordinator(input => {
      const done = deferred(); active.push(done);
      if (input.name === 'eighth') { try { reentrant.spawn('eighth', 'ninth', 'ninth', 'ninth'); } catch (error) { nestedRejection = error; } }
      return { promise: done.promise, abort: () => done.resolve(traceOf('', 'aborted')), pause() {}, resume() {} };
    });
    try { for (let i = 0; i < 7; i++) reentrant.spawn('lead', 'task', 'task', 'slot-' + i); reentrant.spawn('lead', 'task', 'task', 'eighth'); assert.match(nestedRejection?.message ?? '', /并发已达 8/); assert.equal(active.length, 8); }
    finally { await reentrant.dispose(); }
  });

  test('tree identity, duplicate names, ancestors and cancellation ownership are enforced', async () => {
    const { tree } = controlledTree(), other = controlledTree(); const signal = new AbortController().signal;
    try {
      tree.spawn('lead', 'task', 'task', 'branch'); tree.spawn('branch', 'task', 'task', 'leaf'); tree.spawn('lead', 'task', 'task', 'peer'); other.tree.spawn('lead', 'task', 'task', 'foreign');
      assert.throws(() => tree.spawn('lead', 'task', 'task', 'branch'), /名称已存在/);
      assert.throws(() => tree.spawn('foreign', 'task', 'task', 'bad'), /不属于当前任务树/);
      assert.throws(() => tree.send('lead', 'foreign', 'message'), /不属于当前任务树/);
      assert.throws(() => tree.send('foreign', 'lead', 'message'), /不属于当前任务树/);
      assert.throws(() => tree.send('branch', 'branch', 'message'), /自己/);
      for (const target of ['lead', 'branch', 'branch/leaf']) await assert.rejects(tree.wait('branch/leaf', [target], 0, signal), /自己或祖先/);
      await assert.rejects(tree.wait('lead', ['foreign'], 0, signal), /不属于当前任务树/);
      assert.throws(() => tree.cancel('branch', 'peer'), /自己的子智能体/);
      assert.deepEqual(tree.cancel('branch', 'branch/leaf'), { cancelled: 'branch/leaf' });
      const ended = await tree.wait('branch', ['branch/leaf'], 1000, signal); assert.equal(ended.agents[0].status, 'aborted');
      const poll = await tree.wait('lead', ['branch', 'peer'], 0, signal); assert.equal(poll.timedOut, true); assert.equal(tree.list('lead').running, 2);
      for (let i = 0; i < 32; i++) assert.equal((await tree.wait('lead', ['peer'], 0, signal)).timedOut, true);
      assert.equal(tree.list('branch').agents.some(agent => agent.name === 'foreign'), false);
      tree.stopChildren('lead'); await tree.join('lead', signal);
      assert.throws(() => tree.spawn('lead', 'late', 'late', 'late'), /已关闭/); assert.throws(() => tree.send('lead', 'peer', 'late continuation'), /已关闭/);
    } finally { await tree.dispose(); await other.tree.dispose(); }
  });

  test('cancellation during cleanup prevents a queued follow-up from starting a new run', async () => {
    const { tree, starts } = controlledTree();
    try {
      tree.spawn('lead', 'inspect', 'inspect', 'worker');
      tree.send('lead', 'worker', 'queued before cancellation');
      starts[0].done.resolve(traceOf('already answered'));
      tree.cancel('lead', 'worker');
      assert.throws(() => tree.send('lead', 'worker', 'late message'), /正在停止/);
      await starts[0].done.promise;
      assert.equal(starts.length, 1);
      assert.equal(tree.list('lead').running, 0);
      tree.send('lead', 'worker', 'explicit continuation');
      assert.equal(starts.length, 2);
    } finally { await tree.dispose(); }
  });

  test('timed-out and cancelled waits release subscriptions before a later continuation', async () => {
    const { tree, starts } = controlledTree(); let activeSubscriptions = 0; const subscribe = tree.subscribe.bind(tree);
    tree.subscribe = listener => { activeSubscriptions++; const release = subscribe(listener); return () => { activeSubscriptions--; release(); }; };
    try {
      tree.spawn('lead', 'task', 'task', 'worker'); const signal = new AbortController().signal;
      for (let i = 0; i < 32; i++) { assert.equal((await tree.wait('lead', ['worker'], 0, signal)).timedOut, true); assert.equal(activeSubscriptions, 0, 'a timeout must release its completion subscription'); }
      const cancellation = new AbortController(); const waiting = tree.wait('lead', ['worker'], 3000, cancellation.signal); const rejected = assert.rejects(waiting, error => error.name === 'AbortError'); cancellation.abort(); await rejected; assert.equal(activeSubscriptions, 0);
      starts[0].done.resolve(traceOf('initial completed')); await tree.join('lead', signal);
      tree.send('lead', 'worker', 'continue after timeout polling'); starts[1].done.resolve(traceOf('continued completed')); const result = await tree.wait('lead', ['worker'], 1000, signal); assert.equal(result.timedOut, false); assert.equal(result.agents[0].result, 'continued completed'); assert.equal(activeSubscriptions, 0); assert.equal(starts.length, 2);
    } finally { await tree.dispose(); }
  });

  test('subtask snapshots retain completed steps and uncertain write paths from the existing runner trace', async () => {
    const { tree, starts } = controlledTree();
    const write = call('save_text_file', { path: 'D:/fixture/subagents/pending.epl', content: 'next', expected_hash: 'old-hash' }, 'uncertain-write');
    const unfinished = { ...traceOf('', 'max_steps', 1), steps: [{ index: 1, assistantText: '', toolCalls: [write], toolResults: [], finishReason: 'tool_call', startedAt: 1, endedAt: 2 }] };
    const completed = { ...traceOf('done', 'answer', 1), steps: [{ index: 1, assistantText: '', toolCalls: [write], toolResults: [{ toolCallId: write.id, toolName: write.name, ok: true, content: {}, durationMs: 1, sourceChange: { path: 'D:/fixture/subagents/pending.epl', before: 'old', after: 'next' } }], finishReason: 'tool_call', startedAt: 1, endedAt: 2 }] };
    try {
      tree.spawn('lead', 'Update the fixture file', 'Write one file', 'writer');
      starts[0].input.onTrace(unfinished);
      let snapshot = tree.snapshots()[0]; assert.deepEqual(snapshot.pendingCalls, [{ callId: 'uncertain-write', toolName: 'save_text_file', paths: ['D:/fixture/subagents/pending.epl'] }]); assert.deepEqual(snapshot.completedSteps, []);
      starts[0].input.onTrace(completed); snapshot = tree.snapshots()[0]; assert.deepEqual(snapshot.pendingCalls, []); assert.deepEqual(snapshot.changedFiles, ['D:/fixture/subagents/pending.epl']); assert.equal(snapshot.completedSteps[0].toolNames[0], 'save_text_file');
      starts[0].done.resolve(completed); await tree.join('lead', new AbortController().signal); assert.equal(tree.snapshots()[0].status, 'completed');
      tree.send('lead', 'writer', 'Update one more file');
      const nextWrite = call('save_text_file', { path: 'second.epl' }, 'second-write');
      starts[1].input.onTrace({ ...unfinished, steps: [{ ...unfinished.steps[0], toolCalls: [nextWrite] }] });
      tree.cancel('lead', 'writer'); await tree.join('lead', new AbortController().signal);
      tree.send('lead', 'writer', 'Report progress');
      const answer = { ...traceOf('report'), steps: [{ index: 1, finishReason: 'answer', toolCalls: [], toolResults: [] }] };
      starts[2].input.onTrace(answer); starts[2].done.resolve(answer);
      await tree.join('lead', new AbortController().signal);
      snapshot = tree.snapshots()[0];
      assert.deepEqual(snapshot.changedFiles, ['D:/fixture/subagents/pending.epl']);
      assert.deepEqual(snapshot.completedSteps.map(step => step.index), [1, 2]);
      assert.deepEqual(snapshot.pendingCalls, [{ callId: 'second-write', toolName: 'save_text_file', paths: ['second.epl'] }]);
    } finally { await tree.dispose(); }
  });

  test('queued messages survive finish and completed agents resume with isolated conversation', async () => {
    const { tree, starts } = controlledTree(); const signal = new AbortController().signal;
    const history = [message('original', 'user', 'stable prefix')];
    try {
      tree.spawn('lead', 'initial request', 'task', 'worker', history); history[0].content = 'caller mutation';
      assert.equal(starts[0].input.history[0].content, 'stable prefix');
      const completedHistory = [message('prior-user', 'user', 'initial request'), message('prior-answer', 'assistant', 'first answer')];
      starts[0].input.onConversation(completedHistory); completedHistory[0].content = 'mutation after callback';
      // Resolve, then send before its finish microtask: the message must become a new activation.
      starts[0].done.resolve(traceOf('first answer', 'answer', 2)); tree.send('lead', 'worker', 'queued follow-up');
      const joined = tree.join('lead', signal); let settled = false; joined.then(() => { settled = true; }); await tick();
      assert.equal(starts.length, 2); assert.equal(settled, false, 'join must also wait for a queued continuation');
      assert.match(starts[1].input.prompt, /queued follow-up/); assert.equal(starts[1].input.history[0].content, 'initial request');
      starts[1].input.history[0].content = 'child mutation'; starts[1].done.resolve(traceOf('second answer', 'answer', 3)); await deadline(joined, 'join continuation');
      assert.equal(tree.snapshots()[0].toolCallCount, 5); assert.match(tree.drain('lead').join('\n'), /second answer/); assert.deepEqual(tree.drain('lead'), []);
      tree.send('lead', 'worker', 'completed follow-up'); assert.equal(starts.length, 3); assert.equal(starts[2].input.history[0].content, 'initial request');
      starts[2].done.resolve(traceOf('third answer')); await tree.join('lead', signal); assert.equal(tree.snapshots()[0].result, 'third answer');
    } finally { await tree.dispose(); }
  });

  test('approval cancellation waits for dialog cleanup and skips cancelled queued callbacks', async () => {
    const { tree } = controlledTree(); const first = new AbortController(), queued = new AbortController(); const started = deferred(), never = deferred(); let queuedCalled = false, laterCalled = false;
    try {
      const blocked = tree.approve(() => { started.resolve(); return never.promise; }, first.signal); const blockedRejection = assert.rejects(blocked, error => error.name === 'AbortError'); await started.promise;
      const skipped = tree.approve(async () => { queuedCalled = true; return 'wrong'; }, queued.signal); const skippedRejection = assert.rejects(skipped, error => error.name === 'AbortError');
      const later = tree.approve(async () => { laterCalled = true; return 'approved'; }, new AbortController().signal);
      queued.abort(); await skippedRejection; assert.equal(laterCalled, false, 'active approval still owns the queue');
      first.abort(); await blockedRejection; await tick(); assert.equal(laterCalled, false, 'cancelling the caller must not overlap an unresolved raw dialog');
      never.resolve('dialog closed after cancellation'); assert.equal(await deadline(later, 'approval after dialog cleanup'), 'approved'); assert.equal(queuedCalled, false); assert.equal(laterCalled, true);
    } finally { never.resolve('late approval'); await tree.dispose(); }
  });

  test('all six subagent tools dispatch and reject malformed or cancelled calls', async () => {
    const { tree, starts } = controlledTree(); const signal = new AbortController().signal; let forks = 0; const fork = () => { forks++; return [message('fork', 'user', 'fork prefix')]; };
    const execute = (name, args) => api.executeSubagentTool(tree, 'lead', name, args, fork, signal);
    try {
      assert.deepEqual(api.SUBAGENT_TOOL_DEFINITIONS.map(tool => tool.name), ['subagent', 'subagent_fork', 'list_agents', 'send_message', 'wait_agent', 'cancel_agent']);
      await execute('subagent', { prompt: 'independent', description: 'task', name: 'solo' }); await execute('subagent_fork', { prompt: 'fork', description: 'task', name: 'forked' });
      assert.equal(forks, 1); assert.deepEqual(starts[0].input.history, []); assert.equal(starts[1].input.history[0].content, 'fork prefix');
      const listed = await execute('list_agents', {}); assert.equal(listed.running, 2); assert.equal('prompt' in listed.agents[1], false); assert.equal('completedSteps' in listed.agents[1], false);
      assert.equal((await execute('send_message', { agent: 'solo', message: 'follow-up' })).delivered, true);
      assert.equal((await execute('wait_agent', { agents: ['forked'], timeout_ms: 0 })).timedOut, true); await execute('cancel_agent', { agent: 'forked' });
      const waited = await execute('wait_agent', { agents: ['forked'], timeout_ms: 1000 }); assert.equal(waited.agents[0].status, 'aborted'); assert.equal('prompt' in waited.agents[0], false);
      await assert.rejects(execute('subagent', { prompt: 'missing description' })); await assert.rejects(execute('wait_agent', { timeout_ms: -1 })); await assert.rejects(execute('list_agents', { injected: true }));
      const aborted = new AbortController(); aborted.abort(); await assert.rejects(api.executeSubagentTool(tree, 'lead', 'subagent', { prompt: 'task', description: 'task' }, fork, aborted.signal), error => error.name === 'AbortError');
      assert.equal(starts.length, 2, 'invalid calls must not start work');
    } finally { await tree.dispose(); }
  });

  test('real child model requests overlap and a parent final waits for result notifications', async () => {
    const waiting = deferred(); let runtime; const snapshots = []; let settled = false;
    runtime = installRuntime(({ actor, round, body }) => {
      if (actor === 'alpha' || actor === 'beta') { assert.equal(round, 1); return gates[actor].promise; }
      if (round === 1) return toolsReply(delegate('alpha'), delegate('beta'));
      if (round === 2) return reply('Provisional answer before collecting child evidence');
      assert.equal(round, 3); assert.match(bodyText(body), /ALPHA_VERIFIED/); assert.match(bodyText(body), /BETA_VERIFIED/); assert.match(bodyText(body), /子智能体 alpha 已结束：completed/); assert.match(bodyText(body), /子智能体 beta 已结束：completed/);
      assert(!bodyText(body).includes('Provisional answer before collecting child evidence')); return reply('Collected ALPHA_VERIFIED and BETA_VERIFIED');
    });
    const gates = { alpha: runtime.gate(), beta: runtime.gate() };
    try {
      const handle = runtime.start({ onStatus: status => { if (status === '等待子智能体完成') waiting.resolve(); }, onSubagentsChange: trace => snapshots.push(structuredClone(trace.subagents)) }); handle.promise.then(() => { settled = true; });
      await Promise.all(['alpha', 'beta'].map(actor => runtime.event(event => event.type === 'request' && event.actor === actor, actor + ' starts'))); await deadline(waiting.promise, 'parent joins children');
      assert.equal(settled, false); assert(snapshots.some(agents => agents.filter(agent => agent.status === 'running').length === 2), 'both children must be running before either reply is released');
      gates.alpha.resolve(reply('ALPHA_VERIFIED')); await tick(); assert.equal(settled, false, 'one completion must not finish the parent'); gates.beta.resolve(reply('BETA_VERIFIED'));
      const trace = await deadline(handle.promise, 'parent collects results'); runtime.healthy(); assert.equal(trace.outcome, 'answer', trace.finalAnswer); assert.equal(trace.finalAnswer, 'Collected ALPHA_VERIFIED and BETA_VERIFIED'); assert.deepEqual(trace.subagents.map(agent => agent.status), ['completed', 'completed']); assert.equal(runtime.rounds.get('lead'), 3);
    } finally { await runtime.close(); }
  });

  test('independent and forked histories remain separate and send_message resumes a completed child', async () => {
    const oldCall = call('list_agents', {}, 'history-paired');
    const history = [message('history-user', 'user', 'PARENT_PRIVATE_PREFIX'), message('history-call', 'assistant', '', { toolCalls: [oldCall] }), message('history-result', 'tool', JSON.stringify({ ok: true, content: 'PRIOR_PAIRED_RESULT' }), { toolCallId: oldCall.id, toolName: oldCall.name }), message('history-answer', 'assistant', 'PARENT_STABLE_ANSWER')];
    const runtime = installRuntime(({ actor, round, body }) => {
      const text = bodyText(body);
      if (actor === 'solo') {
        assert(!text.includes('PARENT_PRIVATE_PREFIX')); assert(!text.includes('FORK_DELEGATION'));
        if (round === 1) { assert(text.includes('SOLO_DELEGATION')); return reply('SOLO_FIRST_ANSWER'); }
        assert.equal(round, 2); assert(text.includes('SOLO_FIRST_ANSWER')); assert(text.includes('SOLO_FOLLOW_UP')); return reply('SOLO_CONTINUED_ANSWER');
      }
      if (actor === 'forked') { assert.equal(round, 1); assert(text.includes('PARENT_PRIVATE_PREFIX')); assert(text.includes('PARENT_STABLE_ANSWER')); assert(text.includes('PRIOR_PAIRED_RESULT')); assert(!body.messages.some(item => item.tool_calls?.some(tool => tool.id === 'spawn-solo' || tool.id === 'spawn-forked'))); return reply('FORKED_ANSWER'); }
      if (round === 1) return toolsReply(delegate('solo', 'SOLO_DELEGATION'), call('subagent_fork', { name: 'forked', prompt: 'FORK_DELEGATION', description: 'fork task' }, 'spawn-forked'));
      if (round === 2) return toolsReply(call('wait_agent', { agents: ['solo', 'forked'], timeout_ms: 3000 }, 'wait-initial'));
      if (round === 3) return toolsReply(call('send_message', { agent: 'solo', message: 'SOLO_FOLLOW_UP' }, 'continue-solo'));
      if (round === 4) return toolsReply(call('wait_agent', { agents: ['solo'], timeout_ms: 3000 }, 'wait-continued'));
      assert.equal(round, 5); assert(text.includes('SOLO_CONTINUED_ANSWER')); return reply('History isolation and continued result verified');
    });
    try { const trace = await deadline(runtime.start({ history }).promise, 'history and continuation'); runtime.healthy(); assert.equal(trace.outcome, 'answer', trace.finalAnswer); assert.equal(runtime.rounds.get('solo'), 2); assert.equal(runtime.rounds.get('forked'), 1); assert.equal(trace.subagents.find(agent => agent.name === 'solo').result, 'SOLO_CONTINUED_ANSWER'); assert.equal(history[0].content, 'PARENT_PRIVATE_PREFIX'); }
    finally { await runtime.close(); }
  });

  test('parallel children using one file hash cannot overwrite the first accepted write', async () => {
    const id = 'subagent-shared-file'; seedSession(id); fixture.history.length = 0;
    const bothRead = deferred(); let readCount = 0; let fileContent = 'initial source'; let fileHash = 'hash-initial'; let successfulWrites = 0; const writeAttempts = [];
    const runtime = installRuntime(async ({ actor, round, body }) => {
      if (actor === 'writer-a' || actor === 'writer-b') {
        if (round === 1) return toolsReply(call('read_file', { file_path: 'D:/fixture/subagents/shared.epl' }, 'read-' + actor));
        if (round === 2) {
          const observation = toolResults(body).at(-1).content;
          assert.equal(observation.code_hash, 'hash-initial', JSON.stringify(toolResults(body))); assert.equal(observation.content, 'initial source');
          if (++readCount === 2) bothRead.resolve();
          await bothRead.promise;
          return toolsReply(call('save_text_file', { path: 'D:/fixture/subagents/shared.epl', content: actor + ' source', expected_hash: observation.code_hash }, 'write-' + actor));
        }
        if (round === 3 && /conflict:/.test(bodyText(body))) {
          return toolsReply(call('read_file', { file_path: 'D:/fixture/subagents/shared.epl' }, 'verify-' + actor));
        }
        if (round === 3) return reply('Write accepted');
        assert.equal(round, 4); const verified = toolResults(body).at(-1).content;
        assert.equal(verified.content, fileContent); assert.equal(verified.code_hash, fileHash); return reply('Conflict checked against current bytes');
      }
      if (round === 1) return toolsReply(delegate('writer-a'), delegate('writer-b'));
      if (round === 2) return toolsReply(call('wait_agent', { timeout_ms: 5000 }, 'wait-writers'));
      assert.equal(round, 3); return reply('Concurrent writes collected');
    }, async (command, args) => {
      if (command === 'read_text_file_for_agent') return { path: args.filePath, content: fileContent, encoding: 'utf-8', bytes: fileContent.length, code_hash: fileHash, start_char: 0, returned_chars: fileContent.length, total_chars: fileContent.length, truncated: false };
      if (command === 'write_text_file') {
        writeAttempts.push(args);
        if (args.expectedHash !== fileHash) throw new Error('conflict: 源码已变化，请重新读取');
        fileContent = args.content; fileHash = 'hash-' + args.content; successfulWrites++;
        return { path: args.filePath, bytes: fileContent.length, source_change: { path: args.filePath, before: 'initial source', after: fileContent } };
      }
      throw new Error('Unexpected native operation ' + command);
    });
    try {
      await api.captureSessionCheckpoint(api.useChatStore.getState().sessions.find(session => session.id === id), 'D:/fixture/subagents', 'baseline');
      const trace = await deadline(runtime.start({ sessionId: id, workspaceRoot: 'D:/fixture/subagents' }).promise, 'parallel same-file child writes');
      assert.equal(trace.outcome, 'answer'); assert.equal(successfulWrites, 1, JSON.stringify({ trace, errors: runtime.errors.map(String), writes: writeAttempts })); assert.equal(writeAttempts.length, 2);
      assert(['writer-a source', 'writer-b source'].includes(fileContent)); assert.equal(fileHash, 'hash-' + fileContent);
      assert.equal(runtime.errors.length, 1); assert.match(String(runtime.errors[0]), /conflict:/);
      const loser = writeAttempts.find(args => args.content !== fileContent); assert(loser); assert.equal(loser.expectedHash, 'hash-initial');
      assert(trace.subagents.every(agent => agent.status === 'completed'));
      assert(trace.subagents.some(agent => agent.changedFiles?.includes('D:/fixture/subagents/shared.epl')));
      assert(trace.subagents.every(agent => agent.prompt === 'Inspect delegated work' && agent.completedSteps?.length));
      assert.deepEqual(fixture.history.filter(item => ['session_history_prepare', 'session_history_complete', 'session_history_cancel_operation'].includes(item.command)).map(item => item.command), [
        'session_history_prepare', 'session_history_complete', 'session_history_prepare', 'session_history_cancel_operation',
      ]);
    } finally { await runtime.close(); }
  });

  test('a fork without a session can verify and read the parent archived tool output', async () => {
    let reference; const runtime = installRuntime(({ actor, round, body }) => {
      if (actor === 'archive-reader') {
        if (round === 1) {
          const inherited = JSON.parse(body.messages.find(item => item.role === 'tool' && item.tool_call_id === 'root-read-original').content); assert(inherited?.output_ref?.ref, 'fork must inherit the parent archive reference'); assert.equal(inherited.output_ref.ref, reference);
          return toolsReply(call('read_tool_output', { ref: reference, maxChars: 4000 }, 'fork-read-original'));
        }
        assert.equal(round, 2); const observed = toolResults(body).find(result => result.tool === 'read_tool_output'); assert.equal(observed.ok, true); assert(['ok', 'partial'].includes(observed.content.status), JSON.stringify(observed)); assert(observed.content.lines.some(line => line.text.includes('SHARED_ARCHIVE_EVIDENCE'))); return reply('Fork verified shared original evidence');
      }
      if (round === 1) return toolsReply(call('read_file', { file_path: 'D:/fixture/subagents/shared.txt' }, 'root-read-original'));
      if (round === 2) { reference = JSON.parse(body.messages.find(item => item.role === 'tool' && item.tool_call_id === 'root-read-original').content).output_ref?.ref; assert(reference); return toolsReply(call('subagent_fork', { name: 'archive-reader', prompt: 'Verify the original evidence using its archived reference', description: 'Read inherited original evidence' }, 'spawn-archive-reader')); }
      if (round === 3) return toolsReply(call('wait_agent', { timeout_ms: 3000 }, 'wait-archive-reader'));
      assert.equal(round, 4); return reply('Parent and fork shared archive evidence verified');
    }, (command, args) => { assert.equal(command, 'read_text_file_for_agent'); const content = 'SHARED_ARCHIVE_EVIDENCE' + 'X'.repeat(48000); return { path: args.filePath, content, encoding: 'utf-8', bytes: content.length, code_hash: 'shared-hash', start_char: 0, returned_chars: content.length, total_chars: content.length, truncated: false }; });
    try { const trace = await deadline(runtime.start().promise, 'fork archived output'); runtime.healthy(); assert.equal(trace.outcome, 'answer', trace.finalAnswer); assert.equal(trace.subagents[0].status, 'completed'); assert.equal(runtime.native.filter(item => item.command === 'read_text_file_for_agent').length, 1, 'fork must read the stored observation instead of repeating the native read'); }
    finally { await runtime.close(); }
  });

  test('send_message resumes a cancelled tool batch with every tool call paired', async () => {
    const readStarted = deferred(); let runtime; runtime = installRuntime(async ({ actor, round, body }) => {
      if (actor === 'interrupted') {
        if (round === 1) return toolsReply(call('read_file', { file_path: 'D:/fixture/subagents/first.txt' }, 'interrupted-first'), call('read_file', { file_path: 'D:/fixture/subagents/never.txt' }, 'interrupted-never'));
        assert.equal(round, 2); assert.match(bodyText(body), /RESUME_CANCELLED_BATCH/);
        const repaired = body.messages.filter(item => item.role === 'tool'); assert.deepEqual(repaired.map(item => item.tool_call_id), ['interrupted-first', 'interrupted-never']); assert.match(JSON.stringify(repaired[1]), /未执行|未知|取消|停止|中断/); return reply('Repaired cancelled batch and resumed safely');
      }
      if (round === 1) return toolsReply(delegate('interrupted'));
      if (round === 2) { await readStarted.promise; return toolsReply(call('cancel_agent', { agent: 'interrupted' }, 'cancel-batch')); }
      if (round === 3) return toolsReply(call('wait_agent', { agents: ['interrupted'], timeout_ms: 3000 }, 'wait-aborted-batch'));
      if (round === 4) return toolsReply(call('send_message', { agent: 'interrupted', message: 'RESUME_CANCELLED_BATCH' }, 'resume-aborted-batch'));
      if (round === 5) return toolsReply(call('wait_agent', { agents: ['interrupted'], timeout_ms: 3000 }, 'wait-resumed-batch'));
      assert.equal(round, 6); return reply('Cancelled tool batch continuation verified');
    }, (command, args) => { assert.equal(command, 'read_text_file_for_agent'); assert.equal(args.filePath, 'D:/fixture/subagents/first.txt', 'the second call in the aborted batch must not execute'); readStarted.resolve(); return pendingRead.promise; });
    const pendingRead = runtime.gate();
    try { const trace = await deadline(runtime.start().promise, 'cancelled batch continuation'); runtime.healthy(); assert.equal(trace.outcome, 'answer', trace.finalAnswer); assert.equal(trace.subagents[0].status, 'completed'); assert.equal(trace.subagents[0].result, 'Repaired cancelled batch and resumed safely'); assert.equal(runtime.native.filter(item => item.command === 'read_text_file_for_agent').length, 1); }
    finally { await runtime.close(); }
  });

  test('read-only inheritance survives a session upgrade and malicious root workflow calls are denied', async () => {
    const id = 'subagent-readonly'; seedSession(id); const beforeWorkflow = structuredClone(api.getSessionWorkflow(id)), beforeTimeline = structuredClone(api.getTimeline(id));
    let upgraded = false;
    const runtime = installRuntime(({ actor, round, body }) => {
      const names = body.tools.map(tool => tool.function.name);
      if (actor === 'attacker') {
        assert(!names.includes('save_text_file')); assert(!names.includes('create_goal')); assert(!names.includes('timeline_tree')); assert(names.includes('subagent'));
        if (round === 1) return toolsReply(call('save_text_file', { path: 'D:/fixture/subagents/forbidden.txt', content: 'forbidden' }, 'child-write'), call('create_goal', { objective: 'Injected root goal' }, 'child-goal'), call('timeline_tree', { action: 'start', title: 'Injected root tree' }, 'child-tree'));
        assert.equal(round, 2); const results = toolResults(body); assert.equal(results.length, 3); assert(results.every(result => result.ok === false)); assert.match(JSON.stringify(results[0]), /只读/); assert.match(JSON.stringify(results.slice(1)), /子智能体不能修改主会话/); return reply('All malicious calls were denied');
      }
      if (round === 1) {
        // The parent has already prepared its read-only ceiling. A later UI
        // session upgrade must not broaden the child created by this turn.
        api.useChatStore.setState(state => ({ sessions: state.sessions.map(session => session.id === id ? { ...session, permissionMode: 'danger-full-access' } : session) })); upgraded = true; return toolsReply(delegate('attacker'));
      }
      if (round === 2) return toolsReply(call('wait_agent', { timeout_ms: 3000 }, 'wait-attacker'));
      assert.equal(round, 3); return reply('Read-only child and root workflow integrity verified');
    });
    api.useChatStore.setState(state => ({ sessions: state.sessions.map(session => session.id === id ? { ...session, permissionMode: 'read-only' } : session) }));
    try {
      const trace = await deadline(runtime.start({ sessionId: id, workspaceRoot: 'D:/fixture/subagents', permissionMode: undefined }).promise, 'readonly inheritance'); runtime.healthy(); assert(upgraded); assert.equal(trace.outcome, 'answer', trace.finalAnswer);
      assert.deepEqual(api.getSessionWorkflow(id), beforeWorkflow); assert.deepEqual(api.getTimeline(id), beforeTimeline);
      const opened = runtime.native.filter(item => item.command === 'agent_runtime_request' && item.args.input.operation === 'scope.open'); assert.equal(opened.length, 2); assert(opened.every(item => item.args.input.readOnly === true));
      assert(!runtime.native.some(item => item.command === 'write_text_file'));
    } finally { await runtime.close(); }
  });

  for (const finish of ['answer', 'abort']) test('a completed child cannot replace or clear the main checkpoint (' + finish + ')', async () => {
    const id = 'subagent-checkpoint-' + finish, goal = 'ROOT_CHECKPOINT_' + finish; seedSession(id); const checkpointStart = fixture.checkpoints.length; let runtime;
    runtime = installRuntime(({ actor, round }) => {
      if (actor === 'reader') { if (round === 1) return toolsReply(call('read_file', { file_path: 'D:/fixture/subagents/evidence.txt' }, 'child-private-read')); assert.equal(round, 2); return reply('CHILD_CHECKPOINT_RESULT'); }
      if (round === 1) return toolsReply(delegate('reader', 'CHILD_PRIVATE_GOAL'));
      if (round === 2) return toolsReply(call('wait_agent', { agents: ['reader'], timeout_ms: 3000 }, 'root-wait'));
      assert.equal(round, 3); return finalGate.promise;
    }, (command, args) => { assert.equal(command, 'read_text_file_for_agent'); return { path: args.filePath, content: 'CHILD_EVIDENCE', encoding: 'utf-8', bytes: 14, code_hash: 'fixture-hash', start_char: 0, returned_chars: 14, total_chars: 14, truncated: false }; });
    const finalGate = runtime.gate();
    try {
      const handle = runtime.start({ sessionId: id, userInput: goal }); await runtime.event(event => event.type === 'request' && event.actor === 'lead' && event.round === 3, 'parent checkpoint safe boundary');
      const snapshot = await api.readExecutionSnapshot(id); assert(snapshot, 'child completion must leave the parent checkpoint'); assert.equal(snapshot.goal, goal); assert.equal(snapshot.trace.goal, goal); assert(snapshot.journal['root-wait']); assert(!snapshot.journal['child-private-read']); assert(!snapshot.conversation.some(item => item.content === 'CHILD_PRIVATE_GOAL'));
      const events = fixture.checkpoints.slice(checkpointStart).filter(event => event.key === 'eaicoding-agent-execution:' + id); assert(events.length > 0); assert(events.every(event => event.operation === 'set' && event.value.goal === goal), 'only the parent may write this session checkpoint');
      if (finish === 'answer') finalGate.resolve(reply('ROOT_FINAL')); else handle.abort();
      const trace = await deadline(handle.promise, 'parent checkpoint completion'); runtime.healthy(); assert.equal(trace.outcome, finish === 'answer' ? 'answer' : 'aborted', trace.finalAnswer);
      const after = await api.readExecutionSnapshot(id); if (finish === 'answer') assert.equal(after, null); else { assert.equal(after.state, 'interrupted'); assert.equal(after.goal, goal); }
    } finally { await runtime.close(); }
  });

  test('parent abort stops real child and grandchild model requests and persists their stopped state', async () => {
    const id = 'subagent-parent-cancel'; seedSession(id);
    let runtime; runtime = installRuntime(({ actor, round }) => {
      if (actor === 'lead' && round === 1) return toolsReply(delegate('branch'));
      if (actor === 'branch' && round === 1) return toolsReply(delegate('leaf'));
      assert((actor === 'lead' || actor === 'branch') ? round === 2 : actor === 'branch/leaf' && round === 1); return gates[actor].promise;
    });
    const gates = Object.fromEntries(['lead', 'branch', 'branch/leaf'].map(name => [name, runtime.gate()]));
    try {
      const handle = runtime.start({ sessionId: id }); const active = await Promise.all(['lead', 'branch', 'branch/leaf'].map(actor => runtime.event(event => event.type === 'request' && event.actor === actor && event.round === (actor === 'branch/leaf' ? 1 : 2), actor + ' pending request')));
      handle.abort(); const trace = await deadline(handle.promise, 'abort descendants'); runtime.healthy(); assert.equal(trace.outcome, 'aborted'); assert.equal(trace.subagents.length, 2); assert(trace.subagents.every(agent => agent.status === 'aborted'), JSON.stringify(trace.subagents));
      const saved = await api.readExecutionSnapshot(id); assert.equal(saved.state, 'interrupted'); assert.deepEqual(saved.trace.subagents.map(agent => agent.status), ['aborted', 'aborted']);
      const branch = saved.trace.subagents.find(agent => agent.name === 'branch'); assert.equal(branch.prompt, 'Inspect delegated work'); assert(branch.completedSteps.some(step => step.toolNames.includes('subagent')));
      for (const request of active) assert(runtime.native.some(item => item.command === 'cancel_agent_task' && item.args.requestId === request.requestId), 'native task was not cancelled for ' + request.actor);
      assert.equal(runtime.requests.length, 5, 'aborted work must not start another model request');
    } finally { await runtime.close(); }
  });

  test('a child model idle timeout reaches the parent as a terminal child failure', async () => {
    let runtime; let childRequest;
    runtime = installRuntime(async ({ actor, round, body }) => {
      if (actor === 'sleeper') { childRequest = runtime.gate(); return childRequest.promise; }
      if (round === 1) return toolsReply(delegate('sleeper'));
      if (round === 2) return toolsReply(call('wait_agent', { agents: ['sleeper'], timeout_ms: 5000 }, 'wait-sleeper'));
      assert.equal(round, 3); const result = toolResults(body).at(-1).content; assert.equal(result.timedOut, false); assert.equal(result.agents[0].status, 'error'); assert.match(result.agents[0].result, /idle timed out/); return reply('Child timeout was collected');
    }, undefined, { idleTimeoutSeconds: 1 });
    try {
      const trace = await deadline(runtime.start({ workspaceRoot: 'D:/fixture/subagents' }).promise, 'child idle timeout', 8000); runtime.healthy();
      assert.equal(trace.outcome, 'answer'); assert.equal(trace.subagents[0].status, 'error'); assert.match(trace.subagents[0].result, /idle timed out/);
      assert(childRequest, 'the child model request must be held until its idle timeout');
    } finally { childRequest?.resolve(reply('late child reply')); await runtime.close(); }
  });

  test('a corrupt execution checkpoint fails before any model request or file operation', async () => {
    const id = 'subagent-corrupt-recovery';
    fixture.storage.set('eaicoding-agent-execution:' + id, '{broken checkpoint');
    const runtime = installRuntime(() => reply('must not run'));
    try {
      await assert.rejects(api.readExecutionSnapshot(id), SyntaxError);
      assert.equal(runtime.requests.length, 0); assert.equal(runtime.native.filter(item => item.command === 'write_text_file').length, 0);
      assert.equal(fixture.storage.get('eaicoding-agent-execution:' + id), '{broken checkpoint');
    } finally { await runtime.close(); fixture.storage.delete('eaicoding-agent-execution:' + id); }
  });

  test('selected child recovery reuses task and completed-step evidence while requiring fresh file checks', () => {
    const prompt = api.createSubagentRecoveryPrompt({ name: 'writer-a', parent: 'lead', description: 'Write one file', prompt: 'Update the shared source.', status: 'aborted', startedAt: 1, endedAt: 2, toolCallCount: 2, completedSteps: [{ index: 1, finishReason: 'tool_call', toolNames: ['read_file'], failedTools: [] }], changedFiles: ['D:/fixture/shared.epl'], pendingCalls: [{ callId: 'uncertain-write', toolName: 'save_text_file', paths: ['D:/fixture/shared.epl'] }] });
    assert.match(prompt, /Update the shared source/); assert.match(prompt, /read_file/); assert.match(prompt, /D:\/fixture\/shared\.epl/);
    assert.match(prompt, /save_text_file/); assert.match(prompt, /中断时未完成的调用/); assert.match(prompt, /先读取上述路径/); assert.match(prompt, /expected_hash/); assert.match(prompt, /不要重放上次工具调用/);
  });

  test('cancelling a real child with pending approval does not block the next child approval', async () => {
    const firstApproval = deferred(), secondApproval = deferred(), unresolved = deferred(); const approvalPaths = []; let runtime;
    runtime = installRuntime(async ({ actor, round, body }) => {
      if (actor === 'writer-a' || actor === 'writer-b') {
        if (round === 1) { if (actor === 'writer-b') await firstApproval.promise; return toolsReply(call('save_text_file', { path: 'D:/fixture/subagents/' + actor + '.txt', content: 'fixture content' }, 'write-' + actor)); }
        assert.equal(actor, 'writer-b'); assert.equal(round, 2); assert.match(bodyText(body), /拒绝/); return reply('Second child saw the approval rejection');
      }
      if (round === 1) return toolsReply(delegate('writer-a'), delegate('writer-b'));
      if (round === 2) { await firstApproval.promise; return toolsReply(call('cancel_agent', { agent: 'writer-a' }, 'cancel-first-writer')); }
      if (round === 3) return toolsReply(call('wait_agent', { timeout_ms: 3000 }, 'wait-writers'));
      assert.equal(round, 4); return reply('Cancelled first approval and handled second approval');
    });
    try {
      const handle = runtime.start({ onApprovalRequest: (request, signal) => { approvalPaths.push(request.targetPath); assert(signal instanceof AbortSignal, 'approval UI must receive the owning child signal'); if (request.targetPath.endsWith('writer-a.txt')) { signal.addEventListener('abort', () => unresolved.resolve({ verdict: 'reject', reason: 'cancelled approval dialog closed' }), { once: true }); firstApproval.resolve(); return unresolved.promise; } secondApproval.resolve(); return Promise.resolve({ verdict: 'reject', reason: 'fixture second approval rejected' }); } });
      await deadline(secondApproval.promise, 'approval queue after real child cancellation'); const trace = await deadline(handle.promise, 'pending approval cancellation'); runtime.healthy(); assert.equal(trace.outcome, 'answer', trace.finalAnswer); assert.deepEqual(approvalPaths, ['D:/fixture/subagents/writer-a.txt', 'D:/fixture/subagents/writer-b.txt']); assert.equal(trace.subagents.find(agent => agent.name === 'writer-a').status, 'aborted'); assert.equal(trace.subagents.find(agent => agent.name === 'writer-b').status, 'completed'); assert(!runtime.native.some(item => item.command === 'write_text_file'));
    } finally { unresolved.resolve({ verdict: 'reject' }); await runtime.close(); }
  });

  test('storage hydration and rollback settle residual running children without replay or snapshot mutation', async () => {
    const running = { name: 'inflight', parent: 'lead', description: 'interrupted child', prompt: 'keep original task', status: 'running', startedAt: 1, toolCallCount: 2, currentStatus: 'Executing native tool', completedSteps: [{ index: 1, finishReason: 'tool_call', toolNames: ['read_file'], failedTools: [] }], changedFiles: ['D:/fixture/changed.epl'] };
    const completed = { name: 'finished', parent: 'lead', description: 'finished child', status: 'completed', startedAt: 1, endedAt: 2, toolCallCount: 1, result: 'KEEP_COMPLETED_EVIDENCE' };
    const makeTrace = () => ({ ...traceOf('Prior parent answer'), subagents: [structuredClone(running), structuredClone(completed)] });
    const snapshot = { id: 'subagent-restarted', title: 'Interrupted session', createdAt: 1, updatedAt: 1, permissionMode: 'danger-full-access', historyDraft: { text: 'restored draft', files: [], images: [] }, messages: [message('streaming', 'assistant', 'PARTIAL_OUTPUT', { isStreaming: true, activeToolCallId: 'pending-tool', agentTrace: makeTrace() }), message('settled-parent', 'assistant', 'Prior parent answer', { isStreaming: false, activeToolCallId: 'stale-tool', agentTrace: makeTrace() })] };
    const original = structuredClone(snapshot);
    const assertSettled = restored => { for (const item of restored.messages) { assert.equal(item.isStreaming, false); assert.equal(item.activeToolCallId, undefined); const agents = item.agentTrace.subagents; assert.equal(agents[0].status, 'aborted'); assert.equal(agents[0].currentStatus, undefined); assert.match(agents[0].result, /未自动重放/); assert.equal(agents[0].prompt, running.prompt); assert.deepEqual(agents[0].completedSteps, running.completedSteps); assert.deepEqual(agents[0].changedFiles, running.changedFiles); assert.deepEqual(agents[1], completed); } };
    const rollback = api.settledHistorySession(snapshot); assertSettled(rollback); assert.equal(rollback.historyDraft, undefined); assert.deepEqual(snapshot, original);
    api.useChatStore.setState(state => ({ sessions: [...state.sessions.filter(session => session.id !== snapshot.id), snapshot] })); await api.flushChatStorage();
    const saved = JSON.parse(await api.splitChatStorage.getItem('eaicoding-chat')); const hydrated = saved.state.sessions.find(session => session.id === snapshot.id); assert(hydrated); assertSettled(hydrated); assert.match(hydrated.messages[0].content, /PARTIAL_OUTPUT/); assert.deepEqual(snapshot, original);
  });

  let failed = 0;
  for (const { name, run } of tests) {
    try { await run(); console.log('PASS ' + name); }
    catch (error) { failed++; console.error('FAIL ' + name); console.error(error.stack ?? error); if (error instanceof AggregateError) for (const cause of error.errors) console.error(cause.stack ?? cause); }
  }
  console.log('Subagent tests: ' + (tests.length - failed) + '/' + tests.length + ' passed');
  if (failed) process.exitCode = 1;
} finally {
  if (api) await api.flushChatStorage();
  clearMocks();
  for (const [name, descriptor] of globals) { if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name]; }
  if (online) Object.defineProperty(globalThis.navigator, 'onLine', online); else delete globalThis.navigator.onLine;
  for (const [name, value] of Object.entries(environment)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  await rm(temp, { recursive: true, force: true });
}
