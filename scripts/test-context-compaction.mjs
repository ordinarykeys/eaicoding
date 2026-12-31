import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { mockIPC, clearMocks } from '@tauri-apps/api/mocks';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const projectTmp = path.join(root, '.tmp');
await mkdir(projectTmp, { recursive: true });
const temp = await mkdtemp(path.join(projectTmp, 'context-compaction-'));
const environment = Object.fromEntries(['TMP', 'TEMP', 'TMPDIR'].map(key => [key, process.env[key]]));
for (const key of Object.keys(environment)) process.env[key] = temp;
const globals = new Map(['window', 'localStorage', 'fixtureIdb', 'compactionProviderFactory', 'fetch'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
const storage = new Map();
let networkCalls = 0;
const backendCalls = [];
globalThis.window = globalThis;
globalThis.fixtureIdb = new Map();
globalThis.localStorage = { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) };
globalThis.fetch = async () => { networkCalls++; throw new Error('Unexpected network access in context fixture'); };
globalThis.compactionProviderFactory = () => { throw new Error('No synthetic provider installed'); };
mockIPC(command => { backendCalls.push(command); throw new Error('Unexpected Tauri call: ' + command); }, { shouldMockEvents: true });

const config = { provider: 'fixture', protocol: 'openai-chat-completions', model: 'fixture-context-model', apiKey: '', baseUrl: 'https://fixture.invalid', contextWindow: 64_000, maxTokens: 4096 };
const smallConfig = { ...config, contextWindow: 8192, maxTokens: 1024 };
const tests = [];
let api;
const test = (name, run) => tests.push({ name, run });
const message = (id, role, content, extra = {}) => ({ id, role, content, timestamp: 1, ...extra });
const traceOf = (goal = 'Continue the agreed implementation', steps = []) => ({ goal, steps, finalAnswer: '', outcome: 'max_steps', startedAt: 1, endedAt: 2, toolCallCount: steps.reduce((count, step) => count + step.toolCalls.length, 0) });
const textOf = messages => messages.map(item => item.content).join('\n');
const copy = value => structuredClone(value);
const serialized = value => JSON.stringify(value);
const count = (messages, selected = config, tools = []) => api.estimateContextTokens(api.piContext(messages, selected, { tools })).tokens;
const memoryOf = messages => messages.filter(item => item.id === 'agent_compacted_memory');
const exactMessage = (messages, original) => assert.deepEqual(messages.find(item => item.id === original.id), original, original.id + ' must remain complete');
const blob = (label, length) => (label + ' abcdefghijklmnopqrstuvwxyz 0123456789 ').repeat(Math.ceil(length / (label.length + 39))).slice(0, length);
const readTool = { name: 'read_file', description: 'Read fixture evidence only', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } };
const tools = [readTool];
const cycle = (id, content = { path: 'D:/fixture/source.ts', code_hash: 'hash-' + id, text: blob('observed-' + id, 900) }, names = ['read_file']) => {
  const calls = names.map((name, index) => ({ id: id + '-' + index, name, arguments: { path: 'D:/fixture/source.ts' } }));
  return [message('assistant-' + id, 'assistant', 'Observed fixture ' + id, { toolCalls: calls }), ...calls.map(call => message('tool-' + call.id, 'tool', serialized(content), { toolCallId: call.id, toolName: call.name }))];
};
function assertPaired(messages) {
  const consumed = new Set();
  for (let index = 0; index < messages.length; index++) {
    const item = messages[index];
    if (item.role === 'tool') assert(consumed.has(item.toolCallId), 'Orphan tool result: ' + item.toolCallId);
    if (!item.toolCalls?.length) continue;
    const results = [];
    for (let next = index + 1; messages[next]?.role === 'tool'; next++) results.push(messages[next].toolCallId);
    assert.deepEqual([...results].sort(), item.toolCalls.map(call => call.id).sort(), 'All call results must follow their assistant together');
    for (const id of results) { assert(!consumed.has(id), 'Duplicate tool result: ' + id); consumed.add(id); }
  }
}
function pressureHistory(selected = config, recentCycles = 24) {
  const history = [message('system', 'system', 'Synthetic coding assistant; preserve exact user instructions.'), message('goal', 'user', 'Keep the agreed UTF-8 data format and existing user files.'), message('decision', 'assistant', 'DECISION_EVENT_LOG: append-only journal is the agreed implementation; do not replace it with mutable snapshots.')];
  const recent = Array.from({ length: recentCycles }, (_, index) => cycle('recent-' + index)).flat();
  let index = 0;
  while (count([...history, ...recent], selected, tools) < selected.contextWindow * 1.35) {
    history.push(message('archive-' + index, 'assistant', blob('Archived analysis ' + index, selected.contextWindow < 16_000 ? 1200 : 16_000)));
    assert(++index < 160, 'Fixture failed to create measured token pressure');
  }
  return [...history, ...recent, message('latest', 'user', 'Continue from verified state. Do not rerun a completed write.')];
}
const markers = ['EARLY_CONSTRAINT_WAL_ONLY', 'EARLY_CONSTRAINT_NO_DELETE', 'EARLY_GOAL_TAIL_KEEP', 'DECISION_EVENT_LOG'];
function observedSummary(messages) {
  const source = textOf(messages);
  return ['Goal and constraints carried from observed history.', ...markers.filter(marker => source.includes(marker)), 'Continue from completed observations; verify unknown side effects before repeating them.'].join('\n');
}
function assertBreakdown(messages, selected, selectedTools, budget) {
  assert.deepEqual(Object.keys(budget.breakdown).sort(), ['messageTokens', 'systemTokens', 'toolsTokens']);
  for (const value of Object.values(budget.breakdown)) assert(Number.isSafeInteger(value) && value >= 0);
  const total = Object.values(budget.breakdown).reduce((sum, value) => sum + value, 0);
  assert.equal(total, api.estimateAgentRequestTokens(messages, selected, selectedTools), 'Composition must match the current unanchored request estimate');
  return total;
}
function assertFits(messages, selected, budget) {
  const actual = count(messages, selected, tools);
  assertBreakdown(messages, selected, tools, budget);
  assert(budget.inputTokens >= actual, 'Budget must not underestimate the real unanchored pi-ai content estimate');
  assert(actual + budget.outputReserve < selected.contextWindow, 'Replacement must leave space for output');
  return actual;
}
const traceUnchanged = (trace, before) => assert.equal(serialized(trace), before, 'Raw trace and its tool evidence must remain unchanged');

test('manual force summarizes below pressure and preserves the latest balanced turn and system', async () => {
  const system = message('force-system', 'system', 'Protected initial system prompt');
  const latest = message('force-latest', 'user', 'Continue only unfinished work');
  const tail = [latest, ...cycle('force-latest-tools'), message('force-answer', 'assistant', 'Latest verified answer')];
  const history = [system, message('force-old-user', 'user', blob('Earlier exact requirements', 9000)), message('force-old-answer', 'assistant', blob('Earlier completed analysis', 9000)), ...tail];
  const before = copy(history); const input = api.estimateAgentRequestTokens(history, config, tools); let calls = 0;
  assert(input < config.contextWindow / 2, 'Fixture must be below the automatic threshold');
  const budget = await api.compactAgentContext(history, config, tools, traceOf(), { force: true, summarize: async source => {
    calls++; assert(!source.some(item => tail.some(recent => recent.id === item.id))); return 'Earlier agreed requirements and completed analysis remain in force.';
  } });
  assert.equal(calls, 1); assert.equal(budget.compactions, 1); assert.equal(budget.summaryCalls, 1); assertPaired(history); exactMessage(history, system);
  for (const item of tail) exactMessage(history, item); assert.equal(memoryOf(history).length, 1);
  assert(budget.inputTokens < input); assertFits(history, config, budget); assert(!history.some(item => item.id === 'force-old-answer'));
  return { beforeTokens: input, afterTokens: budget.inputTokens, retainedTailMessages: tail.length, originalMessages: before.length };
});

test('manual force prices the complete retained turn before reserving summary output in an 8k window', async () => {
  const system = message('small-force-system', 'system', 'Preserve exact system');
  const recent = [message('small-force-user', 'user', 'u'.repeat(500)), message('small-force-answer', 'assistant', 'a'.repeat(7000))];
  const history = [system, message('small-old-user', 'user', 'o'.repeat(2000)), message('small-old-answer', 'assistant', 'p'.repeat(2000)), ...recent];
  let requestedOutput = 0;
  const budget = await api.compactAgentContext(history, smallConfig, tools, traceOf(), { force: true, summarize: async (_messages, maxTokens) => { requestedOutput = maxTokens; return 'Preserve the earlier verified constraints.'; } });
  assert(requestedOutput > 0 && requestedOutput < smallConfig.maxTokens); for (const item of recent) exactMessage(history, item); exactMessage(history, system); assertFits(history, smallConfig, budget);
  return { requestedSummaryOutput: requestedOutput, retainedCharacters: recent.reduce((sum, item) => sum + item.content.length, 0), inputTokens: budget.inputTokens };
});

test('manual force rejects unsafe or non-shrinking summaries without replacing history', async () => {
  for (const mode of ['no-earlier-history', 'not-smaller']) {
    const history = [message('force-system', 'system', 'Keep system'), ...(mode === 'not-smaller' ? [message('old-force-user', 'user', 'Old'), message('old-force-answer', 'assistant', 'Earlier')] : []), message('force-user', 'user', 'Current request'), message('force-answer', 'assistant', 'Current answer')];
    const before = serialized(history); let calls = 0;
    await assert.rejects(api.compactAgentContext(history, config, tools, traceOf(), { force: true, summarize: async () => { calls++; return blob('A longer summary is not useful', 2000); } }), mode === 'no-earlier-history' ? /没有可安全压缩/ : /未减少/);
    assert.equal(serialized(history), before); assert.equal(calls, mode === 'no-earlier-history' ? 0 : 1);
  }
  return { checked: ['no safe older range', 'non-shrinking summary'], originalHistoryPreserved: true };
});

test('manual force detects in-place message and trace mutation while summarizing', async () => {
  for (const mode of ['content', 'trace']) {
    const trace = traceOf(); const history = [message('old-force', 'assistant', blob('Earlier analysis', 9000), { agentTrace: trace }), message('current-force', 'user', 'Continue'), message('answer-force', 'assistant', 'Current answer')];
    await assert.rejects(api.compactAgentContext(history, config, tools, traceOf(), { force: true, summarize: async () => {
      if (mode === 'content') history[0].content += 'Newly edited content'; else history[0].agentTrace.goal = 'A changed trace goal';
      return 'Keep the verified earlier decisions.';
    } }), /历史发生变化/);
    assert.equal(memoryOf(history).length, 0); assert.equal(history.length, 3);
  }
  return { protectedChanges: ['message.content', 'agentTrace.goal'] };
});

test('low pressure keeps exact history and never calls the summarizer', async () => {
  const replay = { role: 'assistant', api: 'openai-completions', provider: 'fixture', model: config.model, content: [{ type: 'text', text: 'Signed answer' }], timestamp: 1, stopReason: 'stop', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 } };
  const history = [message('sys', 'system', 'Keep system'), message('u', 'user', 'Explain the existing design'), message('a', 'assistant', 'Signed answer', { providerMessage: replay })];
  const original = copy(history); const identities = [...history]; const trace = traceOf(); const before = serialized(trace);
  let calls = 0;
  const budget = await api.compactAgentContext(history, config, tools, trace, { summarize: async () => { calls++; return 'unused'; } });
  assert.equal(calls, 0); assert.deepEqual(history, original); identities.forEach((item, index) => assert.equal(history[index], item));
  assert.equal(budget.compactions, 0); traceUnchanged(trace, before);
  return { inputTokens: assertFits(history, config, budget), messages: history.length, summaryCalls: calls };
});

test('request breakdown estimates each real request component independently of provider usage and UI text', async () => {
  const selected = { ...config, systemPrompt: blob('Fallback system prompt', 700) };
  const providerMessage = { role: 'assistant', api: 'openai-completions', provider: 'fixture', model: config.model, content: [{ type: 'text', text: 'Actual provider replay text' }, { type: 'thinking', thinking: blob('Actual provider reasoning', 700) }], timestamp: 1, stopReason: 'stop', usage: { input: 12_000, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 12_020 } };
  const history = [message('u', 'user', 'Original user request'), message('a', 'assistant', 'Visible projection only', { providerMessage }), message('latest', 'user', 'Continue')];
  const before = serialized(history);
  const evaluate = async (messages = history, model = selected, declaredTools = tools) => {
    const budget = await api.compactAgentContext(messages, model, declaredTools, traceOf());
    assert.equal(budget.compactions, 0); assertBreakdown(messages, model, declaredTools, budget); return budget;
  };
  const baseline = await evaluate();
  assert.deepEqual(baseline.breakdown, {
    systemTokens: api.estimateTextTokens(selected.systemPrompt) + 4,
    toolsTokens: api.estimateTextTokens(serialized(tools)),
    messageTokens: api.estimateTextTokens(history[0].content) + api.estimateMessageTokens(providerMessage) + api.estimateTextTokens(history[2].content) + 12,
  });
  assert(baseline.inputTokens > assertBreakdown(history, selected, tools, baseline), 'Measured provider usage must remain separate from heuristic composition');
  const onlyChanged = (budget, key) => {
    assert(budget.breakdown[key] > baseline.breakdown[key], key + ' did not reflect its request change');
    for (const other of Object.keys(baseline.breakdown).filter(name => name !== key)) assert.equal(budget.breakdown[other], baseline.breakdown[other], other + ' changed with an unrelated component');
  };
  const system = await evaluate(history, { ...selected, systemPrompt: selected.systemPrompt + blob('Additional system text', 1400) }); onlyChanged(system, 'systemTokens');
  const largerTool = copy(readTool); largerTool.parameters.properties.path.description = blob('Schema parameter explanation', 1400);
  const schema = await evaluate(history, selected, [largerTool]); onlyChanged(schema, 'toolsTokens');
  const longerHistory = [...history, message('more', 'user', blob('New model history', 1400))];
  const conversation = await evaluate(longerHistory); onlyChanged(conversation, 'messageTokens');
  const replayHistory = copy(history); replayHistory[1].providerMessage.content[1].thinking += blob('More provider reasoning', 1400);
  const replay = await evaluate(replayHistory); onlyChanged(replay, 'messageTokens');
  const visibleHistory = copy(history); visibleHistory[1].content += blob('UI text absent from the wire replay', 7000);
  assert.deepEqual((await evaluate(visibleHistory)).breakdown, baseline.breakdown, 'Display-only projections cannot contribute to request composition');
  assert.equal(serialized(history), before, 'Estimating composition must not reset or mutate provider usage');
  return { inputTokens: baseline.inputTokens, breakdown: baseline.breakdown, changedComponents: ['system', 'tool schema', 'history', 'provider replay'] };
});

test('normalized tool schemas transform nested schema fields but leave literal data intact', async () => {
  const field = { type: 'string', nullable: true };
  const parameters = {
    type: 'object', properties: { label: { oneOf: [field, { type: 'integer' }] } },
    $defs: { list: { type: 'array', items: field } },
    default: { nullable: true }, enum: [{ nullable: true }], additionalProperties: false,
  };
  const before = copy(parameters);
  const request = api.piContext([], config, { tools: [{ ...readTool, parameters }] });
  const schema = request.messages[0].toolsAdded[0].parameters;
  const union = { anyOf: [{ type: 'string' }, { type: 'null' }] };
  assert.deepEqual(schema.properties.label.oneOf, [union, { type: 'integer' }]);
  assert.deepEqual(schema.$defs.list.items, union);
  assert.deepEqual(schema.default, before.default); assert.deepEqual(schema.enum, before.enum);
  assert.equal(schema.additionalProperties, false); assert.deepEqual(parameters, before);
  return { nullableFields: 2, inputUnchanged: true };
});

test('mixed text fast path matches the complete normalized transcript including images and tool calls', async () => {
  const image = { id: 'inline', width: 10, height: 20, name: 'fixture.png', mimeType: 'image/png' };
  const history = [
    message('sys-a', 'system', 'First'), message('u', 'user', '中文😀'), message('a', 'assistant', ''),
    message('sys-b', 'system', 'Second'), message('picture', 'user', 'See attached', { images: [image] }),
    ...cycle('mixed'), message('latest', 'user', 'Continue'),
  ];
  const wire = api.piContext(history, config, { tools }).messages;
  assert.equal(wire[0].content, 'First\n\nSecond');
  assert.deepEqual(wire.map(m => m.role), ['system', 'user', 'assistant', 'user', 'assistant', 'toolResult', 'user']);
  const expected = wire.reduce((total, m) => total + api.estimateMessageTokens(m) + 4, 0);
  assert.equal(api.estimateAgentRequestTokens(history, config, tools), expected);
  const budget = await api.compactAgentContext(history, config, tools, traceOf());
  assert.equal(budget.inputTokens, expected);
  assert.equal(assertBreakdown(history, config, tools, budget), expected);
  return { wireMessages: wire.length, inputTokens: expected };
});

test('request breakdown handles empty requests and normalized explicit system precedence', async () => {
  const selected = { ...config, systemPrompt: blob('Unused fallback prompt', 3500) };
  const empty = await api.compactAgentContext([], config, [], traceOf());
  assert.deepEqual(empty.breakdown, { systemTokens: 0, toolsTokens: 0, messageTokens: 0 }); assert.equal(assertBreakdown([], config, [], empty), 0);
  const toolsOnly = await api.compactAgentContext([], config, tools, traceOf());
  assert.deepEqual(toolsOnly.breakdown, { systemTokens: 4, toolsTokens: api.estimateTextTokens(serialized(tools)), messageTokens: 0 }); assertBreakdown([], config, tools, toolsOnly);
  const history = [message('sys-a', 'system', 'First explicit system'), message('sys-b', 'system', 'Second explicit system'), message('user', 'user', 'Continue')];
  const budget = await api.compactAgentContext(history, selected, tools, traceOf());
  assert.equal(budget.breakdown.systemTokens, api.estimateTextTokens('First explicit system\n\nSecond explicit system') + 4);
  assertBreakdown(history, selected, tools, budget);
  return { empty: empty.breakdown, toolsOnly: toolsOnly.breakdown, explicitSystemTokens: budget.breakdown.systemTokens };
});

test('local tool compaction recalculates composition before persisting the replacement', async () => {
  const history = [message('sys', 'system', 'Keep original system'), message('goal', 'user', 'Continue the agreed task')];
  for (let index = 0; index < 5; index++) {
    const group = cycle('archived-' + index, { ok: true, content: { path: 'D:/fixture/source.ts', text: blob('Archived observation', 15_000) } });
    group[1].toolOutputRef = { ref: 'fixture-archive-' + index, bytes: Buffer.byteLength(group[1].content), sha256: String(index).repeat(64), lineCount: 1 };
    group[1].toolOutputStatus = 'success'; history.push(...group);
  }
  history.push(message('latest-local', 'user', 'Continue using archived evidence'));
  const original = copy(history); const before = api.estimateAgentRequestTokens(history, config, tools); const publications = [];
  const trace = traceOf(); trace.contextBudget = { inputTokens: 1, contextWindow: config.contextWindow, outputReserve: 4096, compactions: 2, removedMessages: 7, breakdown: { systemTokens: 999, toolsTokens: 999, messageTokens: 999 } };
  const budget = await api.compactAgentContext(history, config, tools, trace, {
    requireToolOutputRefs: true, verifyToolOutput: async () => true,
    persist: async (replacement, candidateBudget) => {
      assert.deepEqual(history, original, 'Replacement must be persisted before publication');
      assertBreakdown(replacement, config, tools, candidateBudget); publications.push({ replacement: copy(replacement), budget: copy(candidateBudget) });
    },
  });
  assert.equal(publications.length, 1); assert.equal(budget.compactions, 3); assert.equal(budget.localCompactions, 2); assert.equal(budget.compactedToolMessages, 2);
  assert.equal(budget.removedMessages, 7); assert.equal(budget.summaryCalls, undefined); assert(budget.locallySavedTokens > 0); assertPaired(history);
  assert.deepEqual(publications[0].replacement, history); assert.deepEqual(publications[0].budget, budget);
  const after = assertBreakdown(history, config, tools, budget); assert(after < before); assert.equal(budget.inputTokens, after);
  assert.equal(budget.breakdown.systemTokens, api.estimateTextTokens(history[0].content) + 4); assert.equal(budget.breakdown.toolsTokens, api.estimateTextTokens(serialized(tools)));
  return { before, after, compactedToolMessages: budget.compactedToolMessages, publications: publications.length };
});

test('legacy persisted traces without breakdown restore and gain a fresh composition only on a new budget', async () => {
  const history = [message('legacy-user', 'user', 'Keep the old agreed constraints')];
  const trace = traceOf(); trace.contextBudget = { inputTokens: 180, contextWindow: config.contextWindow, outputReserve: 4096, compactions: 2, removedMessages: 7, summaryTokens: 32 };
  api.captureReplacementHistory(history, trace);
  const snapshot = { version: 1, sessionId: 'legacy-context-budget', runId: 'legacy-context-run', goal: trace.goal, workspaceRoot: 'D:/fixture', state: 'interrupted', updatedAt: 1, trace: JSON.parse(serialized(trace)), conversation: history, journal: {} };
  const callsBefore = backendCalls.length; await api.writeExecutionSnapshot(snapshot);
  try {
    const persisted = await api.readExecutionSnapshot(snapshot.sessionId); assert(persisted);
    assert.deepEqual(persisted.trace.contextBudget, trace.contextBudget); assert.equal(persisted.trace.contextBudget.breakdown, undefined);
    const before = serialized(persisted); const restored = api.recoverConversation(persisted);
    const budget = await api.compactAgentContext(restored, config, tools, persisted.trace);
    assert.equal(budget.compactions, 2); assert.equal(budget.removedMessages, 7); assertBreakdown(restored, config, tools, budget);
    assert.equal(serialized(persisted), before, 'Reading a legacy trace must not invent or backfill its historical composition');
    assert.equal(backendCalls.length, callsBefore); return { restoredMessages: restored.length, legacyBreakdownAvailable: false, liveBreakdown: budget.breakdown };
  } finally { await api.clearExecutionSnapshot(snapshot.sessionId); }
});

test('measured provider usage triggers compaction and replacement resets only the old anchor', async () => {
  const providerMessage = { role: 'assistant', api: 'openai-completions', provider: 'fixture', model: config.model, content: [{ type: 'text', text: 'Signed earlier decision', textSignature: 'text-signature-fixture' }], signature: 'opaque-provider-signature', timestamp: 1, stopReason: 'stop', usage: { input: 70_000, output: 40, cacheRead: 500, cacheWrite: 0, totalTokens: 70_540, cost: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, total: 1 } } };
  const signed = message('signed-usage', 'assistant', 'Signed earlier decision', { providerMessage });
  const history = [message('sys', 'system', 'Fixture'), message('initial', 'user', 'Keep original goal'), signed, message('latest-usage', 'user', 'Continue the same task')];
  assert(count(history, config) > config.contextWindow, 'Real pi-ai usage anchor must create the pressure');
  const trace = traceOf('Keep original goal', [{ index: 1, assistantText: signed.content, providerMessage, toolCalls: [], toolResults: [], finishReason: 'answer', startedAt: 1, endedAt: 2 }]);
  const traceBefore = serialized(trace); const signedBefore = serialized(signed); let calls = 0;
  const budget = await api.compactAgentContext(history, config, tools, trace, { summarize: async messages => { calls++; return observedSummary(messages); } });
  assert(calls > 0, 'Measured usage cannot silently bypass compaction when rendered text is small');
  const replacement = history.find(item => item.id === signed.id); assert(replacement?.providerMessage);
  assert.equal(replacement.providerMessage.usage.totalTokens, 0); assert.equal(replacement.providerMessage.usage.input, 0); assert.equal(replacement.providerMessage.usage.output, 0);
  assert.equal(replacement.providerMessage.signature, providerMessage.signature); assert.deepEqual(replacement.providerMessage.content, providerMessage.content);
  assert.equal(serialized(signed), signedBefore); traceUnchanged(trace, traceBefore);
  return { measuredInitialUsage: providerMessage.usage.totalTokens, summaryCalls: calls, replacementTokens: assertFits(history, config, budget), retainedSignature: replacement.providerMessage.signature };
});

test('plain history preserves more than 24 messages and long earlier instructions', async () => {
  const history = Array.from({ length: 42 }, (_, index) => message('plain-' + index, index % 2 ? 'assistant' : 'user', blob('Turn ' + index, index === 1 ? 6000 : 80)));
  history[1].content = history[1].content.slice(0, 3000) + 'CRITICAL_MIDDLE_DECISION' + history[1].content.slice(3000);
  history[1].agentTrace = traceOf();
  const original = copy(history); const shaped = api.shapeHistoryForLLM(history);
  assert.equal(shaped.length, history.length);
  for (const item of original) assert.equal(shaped.find(saved => saved.id === item.id)?.content, item.content);
  assert(shaped[1].content.includes('CRITICAL_MIDDLE_DECISION')); assert.deepEqual(history, original);
  return { retainedMessages: shaped.length, earlierAssistantCharacters: shaped[1].content.length };
});

test('token retention keeps many complete groups and summarizes older assistant decisions', async () => {
  const history = pressureHistory();
  history.find(item => item.id === 'decision').content += '\n' + blob('Old decision rationale', 100_000);
  const latest = history.at(-1); latest.content = blob('Latest exact instruction', 6000) + 'LATEST_TAIL_MUST_SURVIVE';
  const originalGroups = history.filter(item => item.toolCalls?.length).map(item => item.id);
  const trace = traceOf(); const traceBefore = serialized(trace); const requests = [];
  const beforeTokens = api.estimateAgentRequestTokens(history, config, tools);
  const budget = await api.compactAgentContext(history, config, tools, trace, { summarize: async (messages, maxTokens) => {
    requests.push({ messages: copy(messages), maxTokens }); return observedSummary(messages);
  } });
  assert(requests.length > 0, 'Measured pressure must trigger model summarization');
  assert(requests.some(request => textOf(request.messages).includes('DECISION_EVENT_LOG')), 'The discarded assistant decision must reach the summarizer');
  assert(memoryOf(history).some(item => item.content.includes('DECISION_EVENT_LOG')), 'Observed assistant decision must remain available after replacement');
  const retained = history.filter(item => originalGroups.includes(item.id)).length;
  assert(retained > 3, 'Available tokens must preserve more than a fixed three groups');
  assertPaired(history); exactMessage(history, latest); traceUnchanged(trace, traceBefore);
  assert(assertBreakdown(history, config, tools, budget) < beforeTokens, 'Summary replacement must publish the smaller current composition');
  return { retainedToolGroups: retained, summaryCalls: requests.length, inputTokens: assertFits(history, config, budget), breakdown: budget.breakdown };
});

test('runtime observations cannot replace the latest real user instruction', async () => {
  const history = pressureHistory(config, 8);
  const latest = history.at(-1); latest.content = blob('Human exact requirement', 90_000) + 'REAL_USER_FINAL_CONSTRAINT'; latest.contextOrigin = 'user';
  assert(count([latest], config) > 20_000, 'Fixture must exceed ordinary historical user carryover');
  history.push(message('runtime-observation', 'user', blob('Runtime tool observation', 40_000), { contextOrigin: 'runtime' }));
  const trace = traceOf(); let calls = 0;
  const budget = await api.compactAgentContext(history, config, tools, trace, { summarize: async messages => { calls++; return observedSummary(messages); } });
  exactMessage(history, latest); assert(calls > 0); assertPaired(history);
  return { exactHumanCharacters: latest.content.length, summaryCalls: calls, inputTokens: assertFits(history, config, budget) };
});

test('three compactions preserve early constraints from a long goal without nested history growth', async () => {
  const history = pressureHistory(config, 16);
  history.find(item => item.id === 'goal').content = 'EARLY_CONSTRAINT_WAL_ONLY and EARLY_CONSTRAINT_NO_DELETE.\n' + blob('Long original objective', 28_000) + '\nEARLY_GOAL_TAIL_KEEP';
  const trace = traceOf(); const evidence = []; let oldGoalWasReplaced = false;
  for (let round = 0; round < 3; round++) {
    if (round) {
      for (let index = 0; index < 24; index++) history.push(message('correction-' + round + '-' + index, 'user', blob('Later human correction ' + index, 5000), { contextOrigin: 'user' }), message('reply-' + round + '-' + index, 'assistant', blob('Later analysis ' + index, 8000)));
      history.push(message('current-' + round, 'user', 'Continue the same original task and all earlier constraints.'));
    }
    const observed = [];
    const budget = await api.compactAgentContext(history, config, tools, trace, { summarize: async (messages, maxTokens) => { observed.push(copy(messages)); assert(maxTokens > 0 && maxTokens <= 8192); return observedSummary(messages); } });
    assert(observed.length > 0, 'Each measured long-history round must compact');
    for (const marker of markers) assert(textOf(history).includes(marker), 'Earlier agreed state disappeared: ' + marker);
    assert.equal(memoryOf(history).length, 1, 'Repeated compaction must replace the prior memory');
    const summaryTokens = count(memoryOf(history), config); assert(summaryTokens <= 8192 + 32, 'Summary must remain globally bounded');
    oldGoalWasReplaced ||= !history.some(item => item.id === 'goal');
    assertPaired(history); trace.contextBudget = budget;
    evidence.push({ round: round + 1, summaryCalls: observed.length, summaryTokens, inputTokens: assertFits(history, config, budget) });
  }
  assert(oldGoalWasReplaced, 'Fixture must force early user content through the summary, beyond direct carryover');
  return evidence;
});

test('tool truncation keeps valid JSON, evidence identifiers and the untouched source object', async () => {
  const payload = { tool: 'read_file', tool_call_id: 'huge-json', ok: false, content: { path: 'D:/fixture/important.ts', code_hash: 'sha256-exact-fixture', exitCode: 7, error: 'E_FIXTURE_EXACT', truncated: false, findings: Array.from({ length: 80 }, (_, index) => ({ nested: { path: 'D:/fixture/part-' + index + '.ts', source: blob('body ' + index, 6000) } })) } };
  const original = message('huge-json', 'tool', serialized(payload), { toolCallId: 'huge-json', toolName: 'read_file', providerMessage: { signature: 'raw-signature' } });
  const before = serialized(original); const clipped = api.truncateToolMessage(original, 512); const parsed = JSON.parse(clipped.content);
  assert.equal(serialized(original), before); assert.notEqual(clipped.content, original.content);
  assert.equal(clipped.toolCallId, original.toolCallId); assert.equal(clipped.toolName, original.toolName);
  for (const marker of ['D:/fixture/important.ts', 'sha256-exact-fixture', 'E_FIXTURE_EXACT']) assert(serialized(parsed).includes(marker), 'Truncation lost key locator: ' + marker);
  assert.match(serialized(parsed), /"exitCode":7/);
  assert(!serialized(parsed).includes('"truncated":false'), 'A clipped payload cannot still claim it is complete');
  const actual = count([clipped], smallConfig); assert(actual <= 544, 'Structured output exceeded its token budget: ' + actual);
  const small = message('small-json', 'tool', '{"path":"D:/fixture/small.ts","ok":true}', { toolCallId: 'small', toolName: 'read_file' });
  assert.deepEqual(api.truncateToolMessage(small, 512), small, 'Already small JSON must not be damaged');
  const raw = message('raw', 'tool', blob('plain log', 30_000), { toolCallId: 'raw', toolName: 'read_file' });
  const rawBefore = serialized(raw); const rawClipped = api.truncateToolMessage(raw, 512);
  assert.equal(serialized(raw), rawBefore); assert(count([rawClipped], smallConfig) <= 544);
  for (const selected of [undefined, smallConfig, config]) { const limit = api.toolOutputTokenLimit(selected); assert(Number.isSafeInteger(limit) && limit > 0); if (selected) assert(limit < selected.contextWindow); }
  return { originalCharacters: original.content.length, clippedTokens: actual, smallWindowToolLimit: api.toolOutputTokenLimit(smallConfig) };
});

test('deep tool evidence stays globally bounded and tool results remain grouped', async () => {
  const nested = { path: 'D:/fixture/nested.ts', code_hash: 'nested-hash', ok: true, output: Array.from({ length: 50 }, (_, index) => ({ nested: { deeper: { detail: blob('Nested evidence ' + index, 5000) } } })) };
  const history = [message('system', 'system', 'Fixture'), message('goal', 'user', 'Preserve goal and verify tool observations.')];
  const steps = [];
  for (let index = 0; index < 12; index++) {
    const group = cycle('nested-' + index, nested, ['read_file', 'read_file']); history.push(...group);
    steps.push({ index: index + 1, assistantText: group[0].content, toolCalls: copy(group[0].toolCalls), toolResults: group.slice(1).map(item => ({ toolCallId: item.toolCallId, toolName: item.toolName, ok: true, content: nested, durationMs: 1 })), finishReason: 'tool_call', startedAt: 1, endedAt: 2 });
  }
  history.push(message('current', 'user', 'Continue using the bounded evidence.'));
  const trace = traceOf('Nested evidence goal', steps); const before = serialized(trace); const requests = [];
  const budget = await api.compactAgentContext(history, config, tools, trace, { summarize: async (messages, maxTokens) => {
    const inputTokens = count(messages, config); assert(inputTokens + maxTokens < config.contextWindow, 'Summary input/output exceeded the actual model window');
    requests.push({ inputTokens, maxTokens }); return observedSummary(messages);
  } });
  assert(requests.length > 0); assertPaired(history);
  for (const item of history.filter(item => item.role === 'tool')) JSON.parse(item.content);
  assert.equal(memoryOf(history).length, 1); assert(count(memoryOf(history), config) <= config.maxTokens + 32); traceUnchanged(trace, before);
  return { summaryCalls: requests.length, largestSummaryInput: Math.max(...requests.map(item => item.inputTokens)), replacementTokens: assertFits(history, config, budget), rawTraceCharacters: before.length };
});

test('summary errors, missing callbacks, empty and excessive results preserve original history', async () => {
  const failure = new Error('Synthetic summary failure'); const cases = [
    ['provider-error', { summarize: async () => { throw failure; } }],
    ['missing-callback', {}],
    ['empty-summary', { summarize: async () => '   ' }],
    ['oversized-summary', { summarize: async () => blob('Unbounded summary', 200_000) }],
  ];
  for (const [name, options] of cases) {
    const history = pressureHistory(smallConfig, 5); const trace = traceOf(); const before = serialized(history); const traceBefore = serialized(trace);
    await assert.rejects(api.compactAgentContext(history, smallConfig, tools, trace, options), undefined, name + ' must fail explicitly');
    assert.equal(serialized(history), before, name + ' partially replaced history'); traceUnchanged(trace, traceBefore);
  }
  return { checkedFailures: cases.map(([name]) => name) };
});

test('pre-abort and in-flight cancellation never commit a partial replacement', async () => {
  const beforeStart = new AbortController(); beforeStart.abort();
  const history = pressureHistory(smallConfig, 4); const trace = traceOf(); const before = serialized(history); const traceBefore = serialized(trace); let calls = 0;
  await assert.rejects(api.compactAgentContext(history, smallConfig, tools, trace, { signal: beforeStart.signal, summarize: async () => { calls++; return 'Never accepted'; } }));
  assert.equal(calls, 0); assert.equal(serialized(history), before); traceUnchanged(trace, traceBefore);
  let release; let ready; const begun = new Promise(resolve => { ready = resolve; }); const pending = new Promise(resolve => { release = resolve; });
  const controller = new AbortController();
  const running = api.compactAgentContext(history, smallConfig, tools, trace, { signal: controller.signal, summarize: async () => { ready(); return pending; } });
  const rejection = assert.rejects(running);
  try { await begun; assert.equal(serialized(history), before, 'History changed before summary completed'); controller.abort(); } finally { release('A completed but cancelled summary'); }
  await rejection; assert.equal(serialized(history), before); traceUnchanged(trace, traceBefore);
  return { preAbortSummaryCalls: calls, cancellationPreservedMessages: history.length };
});

test('8k windows compact multiple small older groups within summary request limits', async () => {
  const history = pressureHistory(smallConfig, 4); const requests = []; const trace = traceOf();
  const budget = await api.compactAgentContext(history, smallConfig, tools, trace, { summarize: async (messages, maxTokens) => {
    requests.push({ inputTokens: count(messages, smallConfig), maxTokens }); return observedSummary(messages);
  } });
  assert(requests.length > 0); assert.equal(memoryOf(history).length, 1); assertPaired(history);
  for (const request of requests) assert(request.inputTokens + request.maxTokens < smallConfig.contextWindow);
  return { summaryCalls: requests.length, inputTokens: assertFits(history, smallConfig, budget), contextWindow: smallConfig.contextWindow };
});

test('summary batches match full JSON accounting including escapes and complete tool groups', async () => {
  const groups = Array.from({ length: 18 }, (_, i) => cycle('escaped-' + i, { text: '中文\n\t\0"\\😀'.repeat(12 + i) }));
  const history = [...groups.flat(), message('keep', 'user', 'Latest turn')];
  const shape = ({ role, contextOrigin, content, toolCalls, toolCallId, toolName, toolOutputRef }) =>
    ({ role, contextOrigin, content, toolCalls, toolCallId, toolName, toolOutputRef });
  let cursor = 0;
  const budget = await api.compactAgentContext(history, smallConfig, [], traceOf(), { force: true, summarize: async (batch, maxTokens) => {
    const expected = cursor ? [batch[0]] : [];
    if (cursor) assert.equal(batch[0].id, 'agent_compacted_memory');
    while (cursor < groups.length) {
      const input = api.estimateTextTokens(JSON.stringify([...expected, ...groups[cursor]].map(shape)));
      if (input + 4096 + 2048 + maxTokens > smallConfig.contextWindow) break;
      expected.push(...groups[cursor++]);
    }
    assert.deepEqual(batch, expected);
    return 'Carry forward the previous observations.';
  } });
  assert.equal(cursor, groups.length); assert(budget.summaryCalls > 1);
  return { summaryCalls: budget.summaryCalls, completeGroups: cursor };
});

test('small-window core batches run through the real summary helper with a synthetic provider', async () => {
  const requests = []; const usages = [];
  const instances = syntheticProvider(async (messages, callbacks, options, provider) => {
    assert.deepEqual(options, { tools: [], nativeTools: false });
    const source = JSON.parse(messages.find(item => item.id === 'compact_source').content);
    requests.push({ inputTokens: count(messages, smallConfig), maxTokens: provider.config.maxTokens }); callbacks.onUsage?.(usage); callbacks.onComplete(observedSummary(source));
  });
  const history = pressureHistory(smallConfig, 4); const trace = traceOf();
  const budget = await api.compactAgentContext(history, smallConfig, tools, trace, { summarize: api.createContextSummarizer(smallConfig, { onUsage: value => usages.push(value) }) });
  assert(requests.length > 1); assert.equal(instances.length, requests.length); assert.equal(usages.length, requests.length); assertPaired(history);
  return { providerRequests: requests.length, largestWrappedSummaryInput: Math.max(...requests.map(item => item.inputTokens)), replacementTokens: assertFits(history, smallConfig, budget) };
});

test('large system prompts count toward replacement but are not charged again to summary input', async () => {
  const selected = { ...config, contextWindow: 32_000, maxTokens: 2000 };
  const system = message('large-system', 'system', 's'.repeat(60_000));
  const latest = message('latest-system-budget', 'user', 'Continue');
  const history = [system, message('old-large-user', 'user', 'o'.repeat(35_000)), latest]; const requests = [];
  const instances = syntheticProvider(async (messages, callbacks, _options, provider) => {
    const source = JSON.parse(messages.find(item => item.id === 'compact_source').content);
    assert(!source.some(item => item.content === system.content), 'Original system prompt is not part of the handoff source');
    requests.push({ inputTokens: count(messages, selected), maxTokens: provider.config.maxTokens }); callbacks.onComplete(observedSummary(source));
  });
  const budget = await api.compactAgentContext(history, selected, [], traceOf(), { summarize: api.createContextSummarizer(selected) });
  assert(requests.length > 0, 'Large system must not block a valid model summary request'); assert.equal(instances.length, requests.length); exactMessage(history, system); exactMessage(history, latest);
  assert(budget.inputTokens >= count([system], selected), 'Final budget must still include the original system prompt');
  assert(count(history, selected) + budget.outputReserve < selected.contextWindow);
  return { summaryCalls: requests.length, largestWrappedSummaryInput: Math.max(...requests.map(item => item.inputTokens)), replacementTokens: count(history, selected), retainedSystemCharacters: system.content.length };
});

test('a later summary batch failure leaves every original message and trace unchanged', async () => {
  const history = pressureHistory(smallConfig, 4); const trace = traceOf(); const before = serialized(history); const traceBefore = serialized(trace); let calls = 0;
  await assert.rejects(api.compactAgentContext(history, smallConfig, tools, trace, { summarize: async messages => { calls++; if (calls === 3) throw new Error('Synthetic third-batch failure'); return observedSummary(messages); } }), /third-batch/);
  assert.equal(calls, 3); assert.equal(serialized(history), before); traceUnchanged(trace, traceBefore);
  return { completedSummaryBatchesBeforeFailure: calls - 1, originalMessages: history.length };
});

test('latest instructions larger than the model window fail before any summary without edits', async () => {
  const history = [message('system', 'system', 'Fixture'), message('oversized-latest', 'user', blob('Exact latest instruction', 40_000))];
  const trace = traceOf(); const before = serialized(history); const traceBefore = serialized(trace); let calls = 0;
  await assert.rejects(api.compactAgentContext(history, smallConfig, tools, trace, { summarize: async () => { calls++; return 'Cannot make the latest exact input disappear'; } }));
  assert.equal(calls, 0); assert.equal(serialized(history), before); traceUnchanged(trace, traceBefore);
  return { rejectedLatestCharacters: history.at(-1).content.length, summaryCalls: calls };
});

test('already consumed UI steering appears once before the final answer and new instructions remain', async () => {
  const original = message('original-ui-user', 'user', 'Implement the agreed change');
  const steering = message('agent-steer', 'user', 'Keep the exact existing output format', { contextOrigin: 'user' });
  const conversation = [message('agent_compacted_memory', 'user', 'Earlier decisions remain in force.', { contextOrigin: 'runtime' }), original, steering];
  const trace = traceOf(); trace.outcome = 'answer'; trace.finalAnswer = 'The steered change is complete.'; trace.steeringMessageIds = ['ui-steering'];
  api.captureReplacementHistory(conversation, trace);
  const fresh = message('fresh-user', 'user', 'Now inspect the next component', { contextOrigin: 'user' });
  const ui = [original, message('ui-answer', 'assistant', trace.finalAnswer, { agentTrace: trace }), message('ui-steering', 'user', steering.content, { contextOrigin: 'user' }), fresh];
  const before = serialized(ui); const shaped = api.shapeHistoryForLLM(ui);
  const consumed = shaped.filter(item => item.role === 'user' && item.content === steering.content);
  assert.equal(consumed.length, 1, 'A correction already consumed by the run cannot be replayed after its final answer');
  assert(shaped.findIndex(item => item.content === steering.content) < shaped.findIndex(item => item.content === trace.finalAnswer));
  assert.equal(shaped.filter(item => item.id === fresh.id).length, 1); assert.equal(serialized(ui), before);
  const repeated = { ...fresh, content: steering.content }; const repeatedHistory = api.shapeHistoryForLLM([...ui.slice(0, -1), repeated]);
  assert.equal(repeatedHistory.filter(item => item.content === steering.content).length, 2, 'A genuinely new request with the same text must remain');
  assert.equal(repeatedHistory.at(-1).id, repeated.id);
  return { consumedSteeringCopies: consumed.length, freshInstructions: shaped.filter(item => item.id === fresh.id).length };
});

test('ordinary continuation repairs interrupted call groups without inventing successful writes', async () => {
  const evidence = [];
  for (const state of ['started', 'completed', 'trace-completed', 'no-journal']) {
    const call = { id: 'write-' + state, name: 'save_text_file', arguments: { path: 'D:/fixture/' + state + '.txt', content: 'fixture only' } };
    const result = { toolCallId: call.id, toolName: call.name, ok: true, content: { path: call.arguments.path, code_hash: 'actual-completed-hash', completed: true }, durationMs: 1 };
    const step = { index: 1, assistantText: 'Writing fixture', toolCalls: [call], toolResults: state === 'trace-completed' ? [result] : [], finishReason: 'tool_call', startedAt: 1, endedAt: 2 };
    const trace = traceOf('Continue safely', [step]); trace.outcome = state === 'started' ? 'aborted' : 'error'; trace.finalAnswer = 'Interrupted; verify the result of ' + call.id + ' before deciding the next action.';
    const conversation = [message('agent_compacted_memory', 'user', 'Use the agreed constraints.', { contextOrigin: 'runtime' }), message('human', 'user', 'Finish the current phase'), message('active', 'assistant', '', { toolCalls: [call] })];
    const before = serialized(conversation); const stepsBefore = serialized(trace.steps);
    const journal = ['trace-completed', 'no-journal'].includes(state) ? {} : { [call.id]: { call, state, ...(state === 'completed' ? { result } : {}) } }; const journalBefore = serialized(journal);
    api.captureReplacementHistory(conversation, trace, journal);
    assert.equal(serialized(journal), journalBefore, 'Capturing continuation cannot rewrite the durable journal');
    const shaped = api.shapeHistoryForLLM([message('visible-human', 'user', 'Finish the current phase'), message('visible-interrupted', 'assistant', trace.finalAnswer, { agentTrace: trace }), message('new-user', 'user', 'Continue only after checking current state')]);
    assertPaired(shaped); assert.equal(serialized(conversation), before); assert.equal(serialized(trace.steps), stepsBefore);
    const observations = shaped.filter(item => item.role === 'tool' && item.toolCallId === call.id);
    if (['completed', 'trace-completed'].includes(state)) { assert.equal(observations.length, 1, 'Known completed result must remain available on ordinary continuation'); assert.deepEqual(JSON.parse(observations[0].content), result); }
    else { for (const item of observations) { const payload = JSON.parse(item.content); assert.notEqual(payload.ok, true); assert(payload.executionUncertain === true || payload.error, 'Unknown write must stay explicit'); } assert(textOf(shaped).includes(call.id)); }
    evidence.push({ state, recoveredObservations: observations.length });
  }
  return evidence;
});

function syntheticProvider(stream) {
  const instances = [];
  globalThis.compactionProviderFactory = selected => {
    const instance = { config: copy(selected), abortCount: 0, abort() { this.abortCount++; }, async stream(messages, callbacks, options) { return stream(messages, callbacks, options, this); } };
    instances.push(instance); return instance;
  };
  return instances;
}
const usage = { inputTokens: 120, outputTokens: 20, totalTokens: 140 };
test('summary provider disables tools, budgets output and reports real usage and lifetime', async () => {
  const events = []; const providers = []; const usages = []; let request; let streamOptions;
  const instances = syntheticProvider(async (messages, callbacks, options) => { request = copy(messages); streamOptions = copy(options); callbacks.onActivity?.(); callbacks.onToken('Draft '); callbacks.onUsage?.(usage); callbacks.onComplete('  Preserved decision and current constraints.  '); });
  const source = [message('human', 'user', 'Keep UTF-8'), message('decision', 'assistant', 'DECISION_EVENT_LOG')];
  const summarizer = api.createContextSummarizer(config, { onStatus: value => events.push(value), onProvider: value => providers.push(value), onUsage: value => usages.push(value) });
  const result = await summarizer(source, 700);
  assert.equal(result, 'Preserved decision and current constraints.'); assert.equal(instances.length, 1);
  assert.deepEqual(streamOptions, { tools: [], nativeTools: false }); assert.equal(instances[0].config.maxTokens, 700); assert.equal(instances[0].config.reasoningEffort, 'off');
  assert.deepEqual(usages, [usage]); assert.equal(providers[0], instances[0]); assert.equal(providers.at(-1), null); assert(events.length > 0);
  const supplied = JSON.parse(request.find(item => item.id === 'compact_source').content); assert.equal(supplied[1].content, 'DECISION_EVENT_LOG');
  assert(count(request, config) + instances[0].config.maxTokens < config.contextWindow);
  return { providerRequests: instances.length, requestedOutput: instances[0].config.maxTokens, observedUsage: usages[0] };
});

test('summary provider rejects empty, interrupted, tool-call and failed responses', async () => {
  const source = [message('source', 'user', 'Summarize observed constraints')]; const results = [];
  for (const [name, emit] of [
    ['empty', callbacks => callbacks.onComplete('  ')],
    ['interrupted', callbacks => callbacks.onToken('Incomplete summary')],
    ['tool-call', callbacks => { callbacks.onToolCall?.({ id: 'forbidden', name: 'save_text_file', arguments: {} }); callbacks.onComplete('Not accepted'); }],
    ['provider-error', callbacks => { callbacks.onUsage?.(usage); callbacks.onError(new Error('Synthetic provider rejection')); }],
    ['complete-then-error', callbacks => { callbacks.onUsage?.(usage); callbacks.onComplete('A complete but rejected summary'); callbacks.onError(new Error('Synthetic late provider error')); }],
  ]) {
    const providers = []; const usages = []; const instances = syntheticProvider(async (_messages, callbacks) => emit(callbacks));
    await assert.rejects(api.createContextSummarizer(config, { onProvider: value => providers.push(value), onUsage: value => usages.push(value) })(source, 700));
    assert.equal(instances.length, 1); if (name !== 'empty') assert(instances[0].abortCount > 0); assert.equal(providers.at(-1), null);
    if (name === 'provider-error' || name === 'complete-then-error') assert.deepEqual(usages, [usage], 'Failed requests still consume reported tokens');
    results.push(name);
  }
  return { rejectedResponses: results };
});

test('summary provider cancellation and idle timeout settle and ignore late callbacks', async () => {
  const controller = new AbortController(); const usages = []; const providers = []; let callbacks; let release; let ready;
  const begun = new Promise(resolve => { ready = resolve; }); const pending = new Promise(resolve => { release = resolve; });
  const instances = syntheticProvider(async (_messages, observed) => { callbacks = observed; ready(); await pending; });
  const running = api.createContextSummarizer(config, { signal: controller.signal, idleTimeoutMs: 250, onUsage: value => usages.push(value), onProvider: value => providers.push(value) })([message('source', 'user', 'Keep state')], 700);
  const rejection = assert.rejects(running);
  try { await begun; controller.abort(); await rejection; callbacks.onToken('Late token'); callbacks.onUsage?.(usage); callbacks.onComplete('Late complete'); assert.equal(usages.length, 0); assert.equal(providers.at(-1), null); assert(instances[0].abortCount > 0); } finally { release(); }
  const idleInstances = syntheticProvider(async () => new Promise(() => {}));
  await assert.rejects(api.createContextSummarizer(config, { idleTimeoutMs: 25 })([message('source', 'user', 'Keep state')], 700), /超时/);
  assert(idleInstances[0].abortCount > 0);
  return { cancelledProviderAborts: instances[0].abortCount, timedOutProviderAborts: idleInstances[0].abortCount, lateUsageEvents: usages.length };
});

test('persisted replacement history and journal recover completed side effects without backend replay', async () => {
  const completedCall = { id: 'write-once', name: 'save_text_file', arguments: { path: 'D:/fixture/output.txt', content: 'already written' } };
  const unknownCall = { id: 'unknown-write', name: 'save_text_file', arguments: { path: 'D:/fixture/unknown.txt', content: 'unknown' } };
  const completedResult = { toolCallId: completedCall.id, toolName: completedCall.name, ok: true, content: { path: completedCall.arguments.path, code_hash: 'verified-after-write', completed: true }, durationMs: 1 };
  const compacted = [message('old-system', 'system', 'Do not reinject stale system'), message('agent_compacted_memory', 'system', 'Keep constraints; write-once has completed.'), message('exact-user', 'user', 'Continue only unfinished work', { contextOrigin: 'user' }), message('effect', 'assistant', '', { toolCalls: [completedCall] }), message('effect-result', 'tool', serialized(completedResult), { toolCallId: completedCall.id, toolName: completedCall.name })];
  const trace = traceOf(); trace.outcome = 'answer'; trace.finalAnswer = 'First phase is complete.';
  trace.steps.push({ index: 1, assistantText: trace.finalAnswer, reasoningContent: 'Persisted final reasoning', providerMessage: { signature: 'final-replay-state' }, toolCalls: [], toolResults: [], finishReason: 'answer', startedAt: 1, endedAt: 2 });
  api.captureReplacementHistory(compacted, trace); assert(trace.replacementHistory?.length);
  const frozenReplacement = serialized(trace.replacementHistory); compacted[1].content = 'Mutated live input'; assert.equal(serialized(trace.replacementHistory), frozenReplacement, 'Replacement must be a durable copy');
  const uiHistory = [message('obsolete-user', 'user', 'Old uncompressed content'), message('ui-final', 'assistant', trace.finalAnswer, { agentTrace: trace }), message('new-user', 'user', 'Now finish the next phase', { contextOrigin: 'user' }), message('runtime-later', 'user', 'Runtime observation', { contextOrigin: 'runtime' })];
  const shaped = api.shapeHistoryForLLM(JSON.parse(serialized(uiHistory)));
  assert(!shaped.some(item => item.id === 'obsolete-user')); assert.equal(shaped.filter(item => item.id === 'agent_compacted_memory').length, 1);
  assert.equal(shaped.filter(item => item.role === 'assistant' && item.content === trace.finalAnswer).length, 1);
  assert.equal(shaped.find(item => item.id === 'exact-user').contextOrigin, 'user'); assert.equal(shaped.at(-1).contextOrigin, 'runtime');
  assert.equal(shaped.find(item => item.content === trace.finalAnswer).reasoningContent, 'Persisted final reasoning'); assertPaired(shaped);
  const snapshot = { version: 1, sessionId: 'context-fixture', runId: 'fixture-run', goal: trace.goal, workspaceRoot: 'D:/fixture', state: 'interrupted', updatedAt: 1, trace: JSON.parse(serialized(trace)), conversation: [...shaped.filter(item => item.id !== 'effect-result'), message('unknown-effect', 'assistant', '', { toolCalls: [unknownCall] })], journal: { [completedCall.id]: { call: completedCall, state: 'completed', result: completedResult }, [unknownCall.id]: { call: unknownCall, state: 'started' } } };
  const callsBefore = backendCalls.length; await api.writeExecutionSnapshot(snapshot); const persisted = await api.readExecutionSnapshot(snapshot.sessionId); assert(persisted);
  assert.equal(serialized(persisted.trace.replacementHistory), serialized(trace.replacementHistory));
  const snapshotBefore = serialized(persisted);
  const recovered = api.recoverConversation(persisted); const again = api.recoverConversation({ ...persisted, conversation: recovered });
  assert.equal(serialized(persisted), snapshotBefore, 'Recovery must not rewrite the trace or durable journal');
  assertPaired(recovered);
  const completed = recovered.filter(item => item.role === 'tool' && item.toolCallId === completedCall.id); assert.equal(completed.length, 1); assert.deepEqual(JSON.parse(completed[0].content), completedResult);
  assert.equal(again.filter(item => item.role === 'tool' && item.toolCallId === completedCall.id).length, 1, 'Completed result must not duplicate on repeated recovery');
  assert.equal(JSON.parse(recovered.find(item => item.toolCallId === unknownCall.id).content).executionUncertain, true); assert.equal(backendCalls.length, callsBefore, 'Restoring completed or unknown writes must not call a backend');
  await api.clearExecutionSnapshot(snapshot.sessionId); assert.equal(await api.readExecutionSnapshot(snapshot.sessionId), null);
  const uncompactedTrace = traceOf(); api.captureReplacementHistory([message('ordinary', 'user', 'No compaction')], uncompactedTrace); assert.equal(uncompactedTrace.replacementHistory, undefined);
  return { restoredMessages: shaped.length, completedObservations: completed.length, backendReplays: backendCalls.length - callsBefore };
});

let failed = 0;
try {
  await build({
    stdin: { contents: ["export * from './agent/context-budget';", "export * from './agent/context-history';", "export * from './agent/context-compaction';", "export * from './agent/execution-store';", "export { piContext } from './llm/pi-provider';", "export { estimateContextTokens, estimateMessageTokens, estimateTextTokens } from '@earendil-works/pi-ai/utils/estimate';"].join('\n'), resolveDir: path.join(root, 'src/services'), loader: 'ts' },
    absWorkingDir: root, outfile: path.join(temp, 'runtime.mjs'), bundle: true, platform: 'node', format: 'esm', target: 'node22',
    external: ['@earendil-works/pi-ai', '@earendil-works/pi-ai/*', '@tauri-apps/api/*', '@huggingface/transformers', 'onnxruntime-node'],
    plugins: [{ name: 'context-compaction-fixtures', setup(builder) {
      builder.onResolve({ filter: /^idb-keyval$/ }, () => ({ path: 'idb', namespace: 'context-fixture' }));
      builder.onResolve({ filter: /^@\/services\/llm$/ }, () => ({ path: 'provider', namespace: 'context-fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'context-fixture' }, ({ path: fixture }) => ({ loader: 'js', contents: fixture === 'idb'
        ? `const request = result => {
            const item = { result, error: null }; queueMicrotask(() => item.onsuccess?.({ target: item })); return item;
          };
          export const createStore = () => (_mode, callback) => callback({
            get: key => request(globalThis.fixtureIdb.get(key)),
            put: (value, key) => { globalThis.fixtureIdb.set(key, value); return request(key); },
            delete: key => { globalThis.fixtureIdb.delete(key); return request(undefined); },
          });
          export const get = async key => globalThis.fixtureIdb.get(key);
          export const set = async (key, value) => { globalThis.fixtureIdb.set(key, value); };
          export const del = async key => { globalThis.fixtureIdb.delete(key); };`
        : 'export const createLLMProvider = config => globalThis.compactionProviderFactory(config);' }));
    } }],
  });
  api = await import(pathToFileURL(path.join(temp, 'runtime.mjs')).href);
  for (const name of ['compactAgentContext', 'truncateToolMessage', 'toolOutputTokenLimit', 'createContextSummarizer', 'shapeHistoryForLLM', 'captureReplacementHistory', 'recoverConversation', 'estimateContextTokens', 'piContext']) assert.equal(typeof api[name], 'function', 'Missing actual production export: ' + name);
  for (const item of tests) {
    try { const evidence = await item.run(); console.log('PASS ' + item.name + ' ' + serialized(evidence)); }
    catch (error) { failed++; console.error('FAIL ' + item.name); console.error(error.stack ?? error); }
  }
  assert.equal(networkCalls, 0, 'Tests attempted network access'); assert.deepEqual(backendCalls, [], 'Tests attempted real backend calls');
  console.log('RESULT ' + (tests.length - failed) + '/' + tests.length + ' groups passed; real pi-ai estimates, synthetic model callbacks only; network=0, backend=0');
  if (failed) process.exitCode = 1;
} finally {
  clearMocks(); globalThis.fixtureIdb.clear();
  for (const [key, descriptor] of globals) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key]; }
  for (const [key, value] of Object.entries(environment)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  await rm(temp, { recursive: true, force: true });
  await assert.rejects(access(temp), error => error.code === 'ENOENT');
  console.log('CLEANUP removed owned project temporary directory: ' + path.relative(root, temp));
}
