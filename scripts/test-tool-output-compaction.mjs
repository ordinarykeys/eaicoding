import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
const root = process.cwd(); await mkdir(path.join(root, '.tmp'), { recursive: true });
const temp = await mkdtemp(path.join(root, '.tmp/tool-local-'));
globalThis.fixtureIdb = new Map(); globalThis.localStorage = { getItem: () => null, removeItem() {} };
const config = { provider: 'fixture', protocol: 'openai-chat-completions', model: 'fixture', baseUrl: 'https://fixture.invalid', apiKey: '', contextWindow: 128000, maxTokens: 2000 };
const message = (id, role, content, extra = {}) => ({ id, role, content, timestamp: 1, ...extra });
const trace = () => ({ goal: 'Inspect archived diagnostics', steps: [], outcome: 'max_steps', finalAnswer: '', startedAt: 1, endedAt: 2, toolCallCount: 0 });
function history({ noRef = false, failed = false, huge = false } = {}) {
  const messages = [message('human', 'user', 'Keep the existing format and never repeat completed writes.')];
  for (let index = 0; index < 6; index++) {
    const id = 'call-' + index, ref = { ref: 'tool-output:v1:' + String(index).padStart(64, '0'), sha256: 'a'.repeat(64), bytes: 99999, lineCount: 10 };
    const providerMessage = { role: 'assistant', api: 'openai-completions', provider: 'fixture', model: 'fixture', content: [{ type: 'thinking', thinking: 'preserved reasoning', thinkingSignature: 'opaque-signature' }, { type: 'toolCall', id, name: 'read_file', arguments: {} }], usage: { input: 100, output: 20, totalTokens: 120 }, stopReason: 'toolUse', timestamp: 1 };
    messages.push(message('assistant-' + index, 'assistant', 'Preserve this design reason.', { toolCalls: [{ id, name: 'read_file', arguments: {} }], providerMessage }));
    messages.push(message('tool-' + index, 'tool', JSON.stringify({ tool: 'read_file', tool_call_id: id, ok: !failed, content: { success: !failed, stdout: 'diagnostic-data-'.repeat(huge ? 7000 : 700) } }), { toolCallId: id, toolName: 'read_file', ...(noRef ? {} : { toolOutputRef: ref }) }));
  }
  return messages;
}
try {
  await build({ stdin: { contents: ["export * from './src/services/agent/context-budget';", "export * from './src/services/agent/context-history';"].join(String.fromCharCode(10)), resolveDir: root, loader: 'ts' }, outfile: path.join(temp, 'api.mjs'), absWorkingDir: root, bundle: true, format: 'esm', platform: 'node', target: 'node22', external: ['@earendil-works/pi-ai', '@earendil-works/pi-ai/*', '@tauri-apps/api/*', '@huggingface/transformers', 'onnxruntime-node'], plugins: [{ name: 'idb-fixture', setup(builder) { builder.onResolve({ filter: /^idb-keyval$/ }, () => ({ path: 'idb', namespace: 'fixture' })); builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'import {createToolOutputIdbFixture} from ' + JSON.stringify(path.join(root, 'scripts/helpers/tool-output-idb-fixture.mjs')) + '; const fixture=createToolOutputIdbFixture(globalThis.fixtureIdb); export const {createStore,get,set,del,keys,delMany}=fixture;', loader: 'js', resolveDir: root })); } }] });
  const api = await import(pathToFileURL(path.join(temp, 'api.mjs')).href);
  let passed = 0;
  const test = async (name, run) => { await run(); passed++; process.stdout.write('PASS ' + name + String.fromCharCode(10)); };
  await test('local compaction keeps recent groups and signed assistants without a model call', async () => {
    const messages = history(), before = structuredClone(messages); let summaries = 0, writes = 0;
    const budget = await api.compactAgentContext(messages, config, [], trace(), { requireToolOutputRefs: true, verifyToolOutput: async () => true, summarize: async () => { summaries++; return 'unexpected'; }, persist: async replacement => { writes++; assert.deepEqual(messages, before); assert(replacement.some(item => item.toolOutputCompacted)); } });
    assert.equal(summaries, 0); assert.equal(writes, 1); assert.equal(budget.compactedToolMessages, 3); assert(budget.locallySavedTokens > 0);
    for (let index = 0; index < 6; index++) { const assistant = messages.find(item => item.id === 'assistant-' + index); assert.equal(assistant.content, before[index * 2 + 1].content); assert.deepEqual(assistant.providerMessage.content, before[index * 2 + 1].providerMessage.content); const result = messages.find(item => item.id === 'tool-' + index); assert.equal(!!result.toolOutputCompacted, index < 3); }
    const checkpoint = trace(); checkpoint.finalAnswer = 'Done'; api.captureReplacementHistory(messages, checkpoint); const restored = api.shapeHistoryForLLM([message('ui', 'assistant', 'Done', { agentTrace: checkpoint })]); assert.equal(restored.filter(item => item.toolOutputCompacted).length, 3); assert(restored.some(item => item.toolOutputRef));
    const first = JSON.stringify(messages); await api.compactAgentContext(messages, config, [], { ...trace(), contextBudget: budget }, { requireToolOutputRefs: true, verifyToolOutput: async () => true }); assert.equal(JSON.stringify(messages), first);
  });
  await test('hard truncation retains a complete readable reference within budget', async () => {
    const source = history({ huge: true })[2]; const bounded = api.truncateToolMessage(source, 700); const payload = JSON.parse(bounded.content); assert.deepEqual(payload.output_ref, source.toolOutputRef); assert(bounded.content.length < source.content.length);
  });
  await test('failed and unarchived groups keep their original observations', async () => {
    for (const options of [{ failed: true }, { noRef: true }]) { const messages = history(options), before = JSON.stringify(messages); await api.compactAgentContext(messages, config, [], trace(), { requireToolOutputRefs: true, verifyToolOutput: async () => true }); assert.equal(JSON.stringify(messages), before); }
  });
  await test('missing or corrupt references cannot bypass through truncation or global summary', async () => {
    for (const noRef of [false, true]) { const messages = history({ huge: true, noRef }), before = JSON.stringify(messages); let summaries = 0, writes = 0; await assert.rejects(api.compactAgentContext(messages, { ...config, contextWindow: 32000 }, [], trace(), { requireToolOutputRefs: true, verifyToolOutput: async () => false, summarize: async () => { summaries++; return 'MUST_NOT_REPLACE_UNARCHIVED_RESULTS'; }, persist: async () => { writes++; } })); assert.equal(JSON.stringify(messages), before); assert.equal(writes, 0); }
  });
  await test('failed persistence and cancellation never publish the candidate', async () => {
    for (const mode of ['persist-failure', 'cancel', 'concurrent']) { const messages = history(), original = messages.slice(), before = JSON.stringify(messages), controller = new AbortController(); await assert.rejects(api.compactAgentContext(messages, config, [], trace(), { requireToolOutputRefs: true, signal: controller.signal, verifyToolOutput: async () => true, persist: async () => { if (mode === 'persist-failure') throw new Error('commit failed'); if (mode === 'cancel') controller.abort(); if (mode === 'concurrent') messages.push(message('steering', 'user', 'New user input')); } })); if (mode === 'concurrent') { assert.equal(messages.length, original.length + 1); assert(messages.slice(0, -1).every((item, index) => item === original[index])); } else assert.equal(JSON.stringify(messages), before); }
  });
  process.stdout.write('RESULT ' + passed + '/5 groups passed; production modules, model=0, backend=0' + String.fromCharCode(10));
} finally { await rm(temp, { recursive: true, force: true }); delete globalThis.fixtureIdb; delete globalThis.localStorage; }