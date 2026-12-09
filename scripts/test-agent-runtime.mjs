import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { mockIPC, clearMocks } from '@tauri-apps/api/mocks';
import { emit } from '@tauri-apps/api/event';

const root = process.cwd();
await mkdir(path.join(root, '.tmp'), { recursive: true });
const temp = await mkdtemp(path.join(root, '.tmp/eaicoding-runtime-'));
globalThis.window = globalThis;
globalThis.fixtureIdb = new Map();
globalThis.localStorage = { getItem: () => null, removeItem: () => {} };
Object.defineProperty(globalThis.navigator, 'onLine', { value: true, configurable: true });
const config = { provider: 'deepseek', protocol: 'openai-chat-completions', baseUrl: 'https://api.deepseek.com', apiKey: 'fixture-only', model: 'deepseek-flash' };
const response = content => {
  let message = { content };
  try {
    const turn = JSON.parse(content);
    if (Array.isArray(turn.tool_calls)) message = { content: '', tool_calls: turn.tool_calls.map((call, index) => ({ id: call.id ?? 'fixture-' + index, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.arguments) } })) };
    else if (typeof turn.final_answer === 'string') message = { content: turn.final_answer };
  } catch { /* Plain Markdown and reviewer JSON pass through unchanged. */ }
  return { status: 200, statusText: 'OK', text: JSON.stringify({ choices: [{ message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }] }) };
};
const step = (name, content = { success: true }, args = {}) => ({ index: 1, assistantText: '', toolCalls: [{ id: name, name, arguments: args }], toolResults: [{ toolCallId: name, toolName: name, ok: true, content, durationMs: 1 }], finishReason: 'tool_call', startedAt: 0, endedAt: 1 });
const traceOf = steps => ({ goal: '优化工程', steps, finalAnswer: '', outcome: 'max_steps', startedAt: 0, endedAt: 1, toolCallCount: steps.length });
const code = '.版本 2\n.程序集 程序集1\n.子程序 _启动子程序, 整数型\n返回 (0)';
try {
  await build({
    stdin: { contents: `export * from './agent/runner'; export * from './agent/runner-transport'; export * from './agent/epl-syntax'; export * from './agent/answer-compile-check'; export * from './llm/openai'; export * from './llm/index'; export * from './agent/tools'; export * from './agent/tool-output-store'; export { useChatStore } from '../stores/chat'; export { splitChatStorage, flushChatStorage } from '../stores/chat-storage'; export { searchUserModules } from './knowledge/module-search'; export { useSettingsStore, DEFAULT_PROVIDER_PROFILE } from '../stores/settings'; export { DEFAULT_CONTEXT_WINDOW, DEFAULT_CUSTOM_MAX_TOKENS, resolveModelLimits } from '../lib/model-limits'; export {saveNormalizedImage,loadImageData} from './image-attachments'; export {foldHistoryForTurnLimit} from './agent/turn-folding';`, resolveDir: path.join(root, 'src/services'), loader: 'ts' },
    outfile: path.join(temp, 'runtime.mjs'), bundle: true, platform: 'node', format: 'esm', target: 'node22',
    external: ['@huggingface/transformers', 'onnxruntime-node'],
    plugins: [{ name: 'inspect-runner-policies', setup(b) {
      b.onResolve({ filter: /^idb-keyval$/ }, () => ({ path: 'idb-fixture', namespace: 'fixture' }));
      b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
        contents: "import { createToolOutputIdbFixture } from " + JSON.stringify(path.join(root, "scripts/helpers/tool-output-idb-fixture.mjs")) + "; const fixture = createToolOutputIdbFixture(globalThis.fixtureIdb); globalThis.toolOutputIdbFixture = fixture; export const { createStore, get, del, keys, delMany, update } = fixture; export const set = async (key, value) => { if (globalThis.failCompactedSnapshot && String(key).startsWith('eaicoding-agent-execution:') && JSON.parse(value).conversation.some(message => message.toolOutputCompacted)) { globalThis.failCompactedSnapshot = false; throw new Error('fixture compacted checkpoint commit failed'); } return fixture.set(key, value); };",
        loader: 'js', resolveDir: root,
      }));
      b.onLoad({ filter: /[\\/]agent[\\/]runner\.ts$/ }, async ({ path: file }) => ({
        contents: (await readFile(file, 'utf8')) + '\nexport { toolResultToMessage, shapeHistoryForLLM, makeAgentWorkflowState, evaluateContinueAfterFinalAnswer, shouldPrimeJingyiKnowledge, collectSuccessfulReadFilePaths, isSocialTurn, shouldRequireJingyiEvidence, collectBuildVerificationState };',
        loader: 'ts', resolveDir: path.dirname(file),
      }));
    } }],
  });
  const api = await import(pathToFileURL(path.join(temp, 'runtime.mjs')).href);
  const seedSession = id => api.useChatStore.setState(state => ({ sessions: [...state.sessions.filter(session => session.id !== id), { id, title: id, messages: [], createdAt: Date.now(), updatedAt: Date.now(), permissionMode: 'danger-full-access' }] }));
  for (const protocol of ['openai-chat-completions','openai-responses','anthropic-messages','google-generative-ai','bedrock-converse','pi-ai']) assert.equal(api.selectAgentToolTransport({ ...config, protocol }), 'native-openai-tools', protocol);
  console.log('PASS all configured protocols, including native OAuth/cloud providers, use native agent tools');
  assert.equal(api.isCompleteExample(code), true);
  assert(api.findEplAnswerDiagnostics('```epl\n' + code + '\n如果真 (真)\n调试输出 (1)\n```').some(d => d.severity === 'error'));
  mockIPC(cmd => {
    if (cmd === 'generate_efile_from_code') return { success: true, output_path: 'D:\\fixture\\main.e' };
    if (cmd === 'compile_efile') return { success: true, output_path: 'D:\\fixture\\main.exe' };
    throw new Error(cmd);
  }, { shouldMockEvents: true });
  assert.equal((await api.checkAnswerCompiles('```epl\n' + code + '\n```', [])).stage, 'ok');
  assert.equal((await api.checkAnswerCompiles('```epl\n.版本 2\n.程序集 窗口程序集1\n.子程序 _按钮1_被单击\n```', [])).attempted, false);
  clearMocks();
  console.log('PASS Chinese syntax and actual compile gate invocation');

  const source = 'A'.repeat(5990) + 'CRITICAL_SOURCE_IN_MIDDLE' + 'B'.repeat(5990);
  const payload = JSON.parse(api.toolResultToMessage({ toolCallId: 'r', toolName: 'read_file', ok: true, content: { content: source, code_hash: 'h', truncated: false } }).content);
  assert.equal(payload.content.content, source);
  const answer = '解释'.repeat(200) + '\n```epl\n' + code + '\n关键业务处理 (“KEEP_SOURCE”）\n```';
  assert(api.shapeHistoryForLLM([{ id: 'a', role: 'assistant', content: answer, agentTrace: traceOf([]) }])[0].content.includes('KEEP_SOURCE'));
  assert.equal(api.shouldPrimeJingyiKnowledge('你好', []), false);
  assert.equal(api.shouldPrimeJingyiKnowledge('JavaScript 怎么排序数组', []), false);
  assert.equal(api.shouldPrimeJingyiKnowledge('写个多线程POST案例', []), true);
  const srcPath = 'D:\\fixture\\代码\\main.e.txt';
  const page = (start, length, hash = 'h') => step('read_file', { path: srcPath, content: 'source', code_hash: hash, start_char: start, returned_chars: length, total_chars: 100, truncated: start + length < 100, is_partial: length < 100 });
  assert.equal(api.collectSuccessfulReadFilePaths(traceOf([page(0, 50)])).size, 0);
  assert.equal(api.collectSuccessfulReadFilePaths(traceOf([page(0, 50), page(50, 50)])).size, 1);
  assert.equal(api.collectSuccessfulReadFilePaths(traceOf([page(0, 50), page(50, 50, 'new')])).size, 0);
  const projectDir = 'D:\\fixture\\project';
  const sourcePath = projectDir + '\\main.e';
  const statePath = projectDir + '\\.eagent\\workflow.json';
  const identity = { workflow_id: 'w1', workflow_state_path: statePath, ecode_dir: projectDir, source_path: sourcePath, output_path: projectDir + '\\main.exe' };
  const start = step('start_project_closed_loop', { success: true, ...identity }, { ecode_dir: projectDir, goal: '优化' });
  for (const edit of ['save_text_file', 'apply_search_replace']) {
    const t = traceOf([start, step(edit, { path: projectDir + '\\main.e.txt' }, { path: projectDir + '\\main.e.txt' }), step('finish_project_closed_loop', { success: true, ...identity }, { workflow_id: 'w1', workflow_state_path: statePath, ecode_dir: projectDir })]);
    assert.equal(api.evaluateContinueAfterFinalAnswer(t, '完成').shouldContinue, false);
    t.steps.push(step(edit, { path: projectDir + '\\main.e.txt' }, { path: projectDir + '\\main.e.txt' }));
    assert.equal(api.evaluateContinueAfterFinalAnswer(t, '完成').shouldContinue, true, 'a later edit invalidates a previous build');
  }
  const gui = traceOf([step('generate_gui_project', { success: true, output_path: sourcePath, ecode_dir: projectDir }, { output_path: sourcePath, project: { backend: 'native' } })]);
  const guiBuilt = traceOf([step('generate_gui_project', { success: true, output_path: sourcePath, ecode_dir: projectDir }, { output_path: sourcePath, project: { backend: 'native' } }), step('save_text_file', { path: projectDir + '\\main.e.txt' }, { path: projectDir + '\\main.e.txt' }), step('build_ecode_project', { success: true, ...identity }, { ecode_dir: projectDir })]);
  assert.equal(api.evaluateContinueAfterFinalAnswer(guiBuilt, '完成').shouldContinue, false, 'combined build already includes compilation');
  guiBuilt.steps.push(step('apply_search_replace', { path: projectDir + '\\main.e.txt' }, { path: projectDir + '\\main.e.txt' }));
  assert.equal(api.evaluateContinueAfterFinalAnswer(guiBuilt, '完成').shouldContinue, true, 'a combined build still cannot verify later edits');
  const failedBuilds = traceOf([start, step('save_text_file', { path: projectDir + '\\main.e.txt' }, { path: projectDir + '\\main.e.txt' }), ...Array.from({ length: 3 }, () => step('build_ecode_project', { success: false, ...identity, stderr: 'syntax error' }, { ecode_dir: projectDir }))]);
  assert.equal(api.evaluateContinueAfterFinalAnswer(failedBuilds, '构建失败，尚未生成可运行程序。').shouldContinue, false, 'failed builds stop at the retry budget');
  failedBuilds.steps.push(step('apply_search_replace', { path: projectDir + '\\main.e.txt' }, { path: projectDir + '\\main.e.txt' }));
  assert.equal(api.evaluateContinueAfterFinalAnswer(failedBuilds, '完成').shouldContinue, true, 'new edits still need a new build');
  const generated = traceOf([step('generate_gui_project', { success: true, output_path: sourcePath, ecode_dir: projectDir }, { output_path: sourcePath, project: { backend: 'native' } })]);
  assert.equal(api.evaluateContinueAfterFinalAnswer(generated, '完成').shouldContinue, true);
  generated.steps.push(step('compile_efile', { success: true, source_path: sourcePath, output_path: projectDir + '\\main.exe' }, { target_path: sourcePath }));
  assert.equal(api.evaluateContinueAfterFinalAnswer(generated, '完成').shouldContinue, false);
  console.log('PASS exact source pages, recent history, retrieval intent, hash-aware coverage and latest-edit build guard');

  const migrate = api.useSettingsStore.persist.getOptions().migrate;
  for (const [oldModel, expected] of [['deepseek-chat', 'deepseek-flash'], ['deepseek-reasoner', 'deepseek-v4-pro'], ['deepseek-v4-flash', 'deepseek-flash'], ['deepseek-v4-pro', 'deepseek-v4-pro']]) {
    const migrated = migrate({ profiles: [{ id: 'old', provider: 'deepseek', baseUrl: 'https://proxy.example/v1', apiKeyEncrypted: 'KEEP_KEY', model: oldModel, maxTokens: 4096, temperature: 0.3, models: [{ id: 'obsolete' }] }], activeProfileId: 'old', theme: 'dark' }, 5);
    assert.equal(migrated.profiles[0].model, expected);
    assert.equal(migrated.profiles[0].apiKeyEncrypted, '');
    assert.equal(migrated.profiles[0].baseUrl, 'https://api.deepseek.com');
    assert.equal(migrated.profiles[0].maxTokens, 4096);
    assert.equal(migrated.theme, 'dark');
    assert.deepEqual(migrated.modelCatalogs.old.map(model => model.id), ['deepseek-flash', 'deepseek-v4-pro']);
  }
  console.log('PASS supported model migration retains model parameters, clears old keys and fixes the official origin');
  assert.equal(api.DEFAULT_PROVIDER_PROFILE.maxTokens, 128000);
  assert.equal(api.DEFAULT_CONTEXT_WINDOW, 1_000_000);
  assert.equal(api.DEFAULT_CUSTOM_MAX_TOKENS, 128_000);
  assert.deepEqual(api.resolveModelLimits(), { contextWindow: 1_000_000, maxTokens: 128_000 });
  const oldProfile = { id: 'default', ...api.DEFAULT_PROVIDER_PROFILE, apiKeyEncrypted: 'KEEP_KEY', maxTokens: 8192 };
  for (const [baseUrl, version, budget, expected] of [
    ['https://api.deepseek.com', 6, 8192, 128000],
    ['https://api.deepseek.com', 6, 4096, 4096],
    ['https://api.deepseek.com', 7, 8192, 8192],
    ['https://proxy.example/v1', 6, 8192, 8192],
    ['https://api.deepseek.com', 6, undefined, 128000],
  ]) {
    const migrated = migrate({ profiles: [{ ...oldProfile, baseUrl, maxTokens: budget }] }, version);
    assert.equal(migrated.profiles[0].maxTokens, expected);
    assert.equal(migrated.profiles[0].apiKeyEncrypted, '');
  }
  console.log('PASS Harness output default and migration of legacy official default without changing custom limits');

  for (const input of ['你好啊', '你好！', '谢谢你', '你是谁？', '你能做什么']) {
    assert.equal(api.isSocialTurn(input), true);
    let requests = 0;
    const answer = '你好！我是易语言编程助手，可以帮你生成窗口和事件代码，也能查阅精易模块接口。';
    mockIPC((cmd, args) => {
      if (cmd !== 'llm_proxy_stream') assert.fail('social turn reached tool backend: ' + cmd);
      requests++;
      assert.equal(args.request.body.max_tokens, 128000);
      assert.equal(args.request.body.tools, undefined);
      assert.equal(args.request.body.messages.length, 2, 'stale uploads or failed project turns must not hijack greetings');
      return response(answer);
    }, { shouldMockEvents: true });
    const history = [
      { id: 'old', role: 'user', content: '用户上传了以下本地文件，请用工具读取后再分析：\n- D:\\fixture\\old.ec' },
      { id: 'failed', role: 'assistant', content: '检索到32个入口，请选择', agentTrace: { ...traceOf([step('save_text_file')]), pendingUserChoice: { question: '选哪个入口', options: [{ label: 'POST' }, { label: 'GET' }] } } },
    ];
    const trace = await api.startAgentRun({ config, userInput: input, history, sessionId: null }).promise;
    assert.equal(requests, 1); assert.equal(trace.outcome, 'answer');
    assert.equal(trace.finalAnswer, answer); assert.equal(trace.toolCallCount, 0);
    assert.equal(trace.steps.length, 1);
    clearMocks();
  }
  for (const input of ['你好，帮我写登录窗口', '好的继续', '谢谢，继续修改 main.e', '帮我用精易模块写POST']) assert.equal(api.isSocialTurn(input), false);
  assert.equal(api.shouldRequireJingyiEvidence('你能做什么', '可以使用精易模块的 网页_访问 ()', traceOf([])), false);
  assert.equal(api.shouldRequireJingyiEvidence('写易语言窗口', '```epl\n.子程序 _按钮1_被单击\n_按钮1_被单击 ()\n```', traceOf([])), false);
  assert.equal(api.shouldRequireJingyiEvidence('写易语言网络请求', '```epl\n网页_访问 (“https://example.com”)\n```', traceOf([])), true);
  console.log('PASS greetings finish in one request without tools, stale-history retrieval, reviewer or compile checks');

  let release, started;
  const pending = new Promise(resolve => { release = resolve; });
  const ready = new Promise(resolve => { started = resolve; });
  const calls = [];
  mockIPC(cmd => { calls.push(cmd); if (cmd === 'llm_proxy_stream') { started(); return pending; } }, { shouldMockEvents: true });
  const provider = new api.OpenAIChatCompletionsProvider(config);
  let callbacks = 0;
  const running = provider.stream([], { onToken() { callbacks++; }, onComplete() { callbacks++; }, onError() { callbacks++; } }, { nativeTools: false });
  await ready;
  provider.abort();
  await Promise.race([running, new Promise((_, reject) => setTimeout(() => reject(new Error('abort hung')), 300))]);
  assert(calls.includes('cancel_agent_task'));
  release(response('late reply'));
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(callbacks, 0);
  clearMocks();
  console.log('PASS DeepSeek transport cancellation and ignored late reply');

  const truncatedPayload = { choices: [{ message: { content: 'INCOMPLETE_SOURCE', tool_calls: [{ id: 'partial', type: 'function', function: { name: 'save_text_file', arguments: '{"path":"partial' } }] }, finish_reason: 'length' }] };
  for (const text of [JSON.stringify(truncatedPayload), 'data: ' + JSON.stringify(truncatedPayload) + '\n\ndata: [DONE]\n\n']) {
    let attempts = 0;
    mockIPC(cmd => { if (cmd === 'llm_proxy_stream') { attempts++; return { status: 200, statusText: 'OK', text }; } throw new Error(cmd); }, { shouldMockEvents: true });
    let failure;
    const p = new api.OpenAIChatCompletionsProvider(config);
    await p.stream([], { onToken() {}, onToolCall() { assert.fail('truncated tool call executed'); }, onComplete() { assert.fail('truncated output accepted'); }, onError(error) { failure = error; } });
    assert.match(failure?.message ?? '', /Token 上限/);
    assert(failure instanceof api.LLMOutputLimitError);
    attempts = 0;
    const trace = await api.startAgentRun({ config, userInput: '你好', history: [], sessionId: null, maxSteps: 3 }).promise;
    assert.equal(attempts, 3, 'two output recoveries must be bounded within the same turn');
    assert.equal(trace.outcome, 'error');
    assert(!trace.finalAnswer.includes('INCOMPLETE_SOURCE'));
    assert.match(trace.finalAnswer, /Token 上限/);
    assert.match(trace.finalAnswer, /自动尝试拆小本轮输出 2 次/);
    assert.equal(trace.steps[0].assistantText, '');
    clearMocks();
  }
  console.log('PASS truncated JSON/SSE output cannot execute tools or become the final answer');

  // Even complete-looking calls in a truncated batch must be discarded. Retry
  // just that model turn, preserving previously executed file operations.
  const partialBatch = { choices: [{ message: { content: 'INCOMPLETE_SOURCE', tool_calls: [
    { id: 'unsafe-complete', type: 'function', function: { name: 'save_text_file', arguments: JSON.stringify({ path: 'D:/fixture/result.txt', content: 'DO_NOT_WRITE' }) } },
    ...truncatedPayload.choices[0].message.tool_calls,
  ] }, finish_reason: 'length' }] };
  const partialSse = 'data: ' + JSON.stringify({ choices: [{ delta: partialBatch.choices[0].message, finish_reason: null }] }) + '\n\ndata: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'length' }] }) + '\n\ndata: [DONE]\n\n';
  for (const text of [JSON.stringify(partialBatch), partialSse]) {
    let requests = 0, reads = 0, writes = 0, resets = 0;
    const statuses = [];
    mockIPC((cmd, args) => {
      if (cmd === 'read_text_file_for_agent') { reads++; return { path: args.filePath, content: 'old', truncated: false }; }
      if (cmd === 'write_text_file') { writes++; assert.equal(args.content, 'RECOVERED'); return { path: args.filePath, bytes: 9 }; }
      if (cmd !== 'llm_proxy_stream') throw new Error(cmd);
      const body = args.request.body;
      requests++;
      assert.equal(body.max_tokens, 4096, 'recovery must respect an explicit output allowance');
      if (requests === 1) return response(JSON.stringify({ tool_calls: [{ id: 'read-once', name: 'read_file', arguments: { file_path: 'D:/fixture/result.txt' } }] }));
      assert.equal(body.messages.filter(message => message.role === 'tool').length, 1);
      assert(!JSON.stringify(body.messages).includes('INCOMPLETE_SOURCE'));
      assert(!JSON.stringify(body.messages).includes('DO_NOT_WRITE'));
      if (requests === 2) return { status: 200, statusText: 'OK', text };
      assert.match(body.messages[0].content, /输出截断恢复 1\/2/);
      return response(JSON.stringify({ tool_calls: [{ id: 'write-once', name: 'save_text_file', arguments: { path: 'D:/fixture/result.txt', content: 'RECOVERED' } }] }));
    }, { shouldMockEvents: true });
    const trace = await api.startAgentRun({ config: { ...config, maxTokens: 4096 }, userInput: '读取 D:/fixture/result.txt 并更新其中的内容', history: [], sessionId: null, maxSteps: 2, onAssistantStart: () => resets++, onStatus: value => statuses.push(value) }).promise;
    assert.equal(requests, 3); assert.equal(reads, 1); assert.equal(writes, 1);
    assert.equal(trace.steps.length, 2); assert.equal(trace.toolCallCount, 2);
    assert.equal(trace.steps[1].toolResults[0].ok, true);
    assert.equal(resets, 3);
    assert(statuses.some(value => value.includes('自动拆小操作')));
    clearMocks();
  }
  console.log('PASS truncated JSON/SSE turns recover without executing partial batches or replaying completed tools');

  let mixedAttempts = 0;
  mockIPC((cmd, args) => {
    if (cmd !== 'llm_proxy_stream') throw new Error(cmd);
    mixedAttempts++;
    assert.equal(args.request.body.max_tokens, 8192);
    if (mixedAttempts === 1 || mixedAttempts === 3) return { status: 200, statusText: 'OK', text: JSON.stringify(truncatedPayload) };
    if (mixedAttempts === 2) return { status: 503, statusText: 'Unavailable', text: '{"error":{"message":"temporary outage"}}' };
    assert.match(args.request.body.messages[0].content, /输出截断恢复 2\/2/);
    return response('你好！我可以帮你编写易语言代码。');
  }, { shouldMockEvents: true });
  const recoveredAnswer = await api.startAgentRun({ config: { ...config, maxTokens: 8192 }, userInput: '你好', history: [], sessionId: null }).promise;
  assert.equal(mixedAttempts, 4);
  assert.equal(recoveredAnswer.outcome, 'answer'); assert.equal(recoveredAnswer.steps.length, 1);
  assert.equal(recoveredAnswer.finalAnswer, '你好！我可以帮你编写易语言代码。');
  clearMocks();
  console.log('PASS independent network/output retry budgets can recover to a complete answer in the same turn');

  let cancelledRequests = 0;
  const cancelRecovery = new AbortController();
  mockIPC(cmd => {
    if (cmd === 'llm_proxy_stream') { cancelledRequests++; return { status: 200, statusText: 'OK', text: JSON.stringify(truncatedPayload) }; }
    if (cmd !== 'cancel_agent_task') throw new Error(cmd);
  }, { shouldMockEvents: true });
  const cancelledRecoveryTrace = await api.startAgentRun({ config, userInput: '你好', history: [], sessionId: null, signal: cancelRecovery.signal, onStatus: value => { if (value.includes('自动拆小操作')) cancelRecovery.abort(); } }).promise;
  assert.equal(cancelledRecoveryTrace.outcome, 'aborted'); assert.equal(cancelledRequests, 1);
  clearMocks();
  let rejectedRequests = 0;
  mockIPC(cmd => {
    if (cmd === 'llm_proxy_stream') { rejectedRequests++; return { status: 400, statusText: 'Bad Request', text: '{"error":{"message":"invalid max_tokens"}}' }; }
    throw new Error(cmd);
  }, { shouldMockEvents: true });
  const rejected = await api.startAgentRun({ config, userInput: '你好', history: [], sessionId: null }).promise;
  assert.equal(rejected.outcome, 'error'); assert.equal(rejectedRequests, 1);
  clearMocks();
  console.log('PASS output recovery respects cancellation and does not retry unrelated HTTP 400 errors');

  // A successful compile is evidence; do not ask a separate reviewer to
  // rewrite a deliverable or hide it after a global revision budget.
  for (const maxSteps of [3, 12]) {
    let main = 0;
    mockIPC((cmd, args) => {
      if (cmd === 'compile_efile') return { success: true, output_path: 'D:/fixture/main.exe' };
      if (cmd === 'llm_proxy_stream') {
        assert(args.request.body.messages[0].content.startsWith('你是 易语言 AI Coding Agent'), 'no independent reviewer request');
        main++;
        return response(JSON.stringify(main === 1 ? { tool_calls: [{ name: 'compile_efile', arguments: { target_path: 'D:/fixture/main.e' } }] } : { final_answer: '编译通过：D:/fixture/main.exe' }));
      }
      throw new Error(cmd);
    }, { shouldMockEvents: true });
    const trace = await api.startAgentRun({ config, userInput: '检查 D:/fixture/main.e 编译结果', history: [], sessionId: null, allowDialog: false, maxSteps }).promise;
    assert.equal(main, 2);
    assert.equal(trace.outcome, 'answer');
    assert.match(trace.finalAnswer, /main.exe/);
    clearMocks();
  }
  console.log('PASS compiled deliverable completes without reviewer requests or a global revision cap');

  let reads = 0;
  mockIPC((cmd, args) => {
    if (cmd === 'read_text_file_for_agent') return { path: args.filePath, content: 'same source', encoding: 'utf-8', bytes: 11, truncated: false };
    if (cmd === 'llm_proxy_stream') return response(++reads <= 4 ? JSON.stringify({ tool_calls: [{ name: 'read_file', arguments: { file_path: 'D:/fixture/config.json' } }] }) : '配置已读取。');
    throw new Error(cmd);
  }, { shouldMockEvents: true });
  const readTrace = await api.startAgentRun({ config, userInput: '检查配置内容', history: [], sessionId: null }).promise;
  assert.equal(readTrace.outcome, 'answer'); assert.equal(reads, 5);
  clearMocks();
  console.log('PASS repeated successful reads do not trigger a false no-progress stop');

  const uploadedPath = 'D:/fixture/user-modules/fish.ec';
  const uploaded = { id: 'fish', name: '鱼刺类.多线程6', storedPath: uploadedPath, status: 'indexing', apiCount: 1, hasVectorIndex: false };
  const apiEntry = { id: 'start', kind: 'subprogram', name: '启动线程', className: '鱼刺线程池', returnType: '整数型', description: '启动多线程任务', line: 3, params: [], signature: '启动线程 ()', isPublic: true };
  globalThis.fixtureIdb.set('eaicoding-user-module:fish', { moduleId: 'fish', apis: [apiEntry], assemblies: [], vectorIndex: null });
  api.useSettingsStore.setState({ userModules: [uploaded, { ...uploaded, id: 'waiting', name: '正在解析模块', status: 'parsing', apiCount: 0 }] });
  const matches = await api.searchUserModules('启动线程', { useVector: false });
  assert.equal(matches.matches[0].module_path, uploadedPath);
  assert.deepEqual(matches.module_paths, [uploadedPath]);
  assert.deepEqual(matches.searched_modules.map(m => m.id), ['fish']);
  assert.deepEqual(matches.unavailable_modules.map(m => m.id), ['waiting']);
  let moduleRound = 0;
  mockIPC((cmd, args) => {
    if (cmd === 'generate_gui_project') {
      assert.deepEqual(args.modulePaths, [uploadedPath], 'retrieval dependencies reach generation without manually repeating a path');
      return { success: true, output_path: 'D:/fixture/login.e' };
    }
    if (cmd === 'compile_efile') {
      assert.deepEqual(args.modulePaths, [uploadedPath]);
      return { success: true, output_path: 'D:/fixture/login.exe' };
    }
    if (cmd === 'llm_proxy_stream') {
      moduleRound++;
      const messages = args.request.body.messages;
      assert(!messages.some(m => m.tool_calls?.some(c => c.id?.startsWith('auto_jingyi_'))), 'automatic lookup must not impersonate model tool calls');
      if (moduleRound === 1) {
        assert(messages[0].content.includes('鱼刺类.多线程6'));
        assert(messages.some(m => m.role === 'user' && m.content.includes('应用自动预检工具结果') && m.content.includes('module_paths')));
        return response(JSON.stringify({ tool_calls: [{ name: 'generate_gui_project', arguments: { project: { windows: [] } } }, { name: 'compile_efile', arguments: { target_path: 'D:/fixture/login.e' } }] }));
      }
      return response('窗口已生成并编译通过：D:/fixture/login.exe');
    }
    throw new Error(cmd);
  }, { shouldMockEvents: true });
  const moduleTrace = await api.startAgentRun({ config, userInput: '帮我写多线程窗口', history: [], sessionId: null }).promise;
  assert.equal(moduleTrace.outcome, 'answer', moduleTrace.finalAnswer);
  assert.equal(moduleTrace.steps[0].toolCalls[0].name, 'search_user_modules');
  assert(!moduleTrace.steps.some(s => s.toolCalls.some(c => c.name === 'search_jingyi_module')));
  api.useSettingsStore.setState({ userModules: [] });
  clearMocks();
  console.log('PASS indexing lexical search, truthful consulted modules, user-library priority and automatic dependency propagation');

  // Reproduce the live failure: edits in turn 12 must reach a build in 13,
  // followed by a final answer. Neither 12, 20, 32 nor 64 is a default ceiling.
  for (const mutations of [12, 70]) {
    let rounds = 0, builds = 0;
    const projectDir = 'D:/fixture/login-project';
    const sourcePath = projectDir + '/代码/窗口程序集_启动窗口.form.e.txt';
    mockIPC((cmd, args) => {
      if (cmd === 'generate_gui_project') return { success: true, ecode_dir: projectDir, output_path: projectDir + '/最新登录窗口.e' };
      if (cmd === 'read_text_file_for_agent') return { path: args.filePath, content: 'metadata', encoding: 'utf-8', bytes: 8, truncated: false };
      if (cmd === 'write_text_file') return { path: args.filePath, bytes: args.content.length };
      if (cmd === 'generate_efile_from_ecode') { builds++; return { success: true, output_path: projectDir + '/最新登录窗口.e', stdout: 'SUCC:', stderr: '', files: [] }; }
      if (cmd === 'compile_efile') return { success: true, output_path: projectDir + '/最新登录窗口.exe', stdout: '编译成功', stderr: '' };
      if (cmd !== 'llm_proxy_stream') throw new Error(cmd);
      const body = args.request.body;
      if (!body.messages[0].content.startsWith('你是 易语言 AI Coding Agent')) return response('{"pass":true,"confidence":1,"issues":[]}');
      assert(!/最多 (?:12|20|32|64|Infinity) (?:步|轮)/.test(body.messages[0].content));
      assert(body.tools.some(tool => tool.function.name === 'build_ecode_project'));
      rounds++;
      if (rounds === 1) return response(JSON.stringify({ tool_calls: [{ name: 'generate_gui_project', arguments: { project: { windows: [] } } }] }));
      if (rounds < mutations) return response(JSON.stringify({ tool_calls: [{ name: 'read_file', arguments: { file_path: projectDir + '/metadata-' + rounds + '.json' } }] }));
      if (rounds === mutations) return response(JSON.stringify({ tool_calls: [{ name: 'save_text_file', arguments: { path: sourcePath, content: code } }] }));
      if (rounds === mutations + 1) {
        assert.match(body.messages.at(-1).content, /compile_efile/);
        return response(JSON.stringify({ tool_calls: [{ name: 'build_ecode_project', arguments: { ecode_dir: projectDir } }] }));
      }
      assert.equal(builds, 1);
      return response('最新窗口源码已回编并编译通过。');
    }, { shouldMockEvents: true });
    const statuses = [];
    const trace = await api.startAgentRun({ config, userInput: '制作登录窗口，检查界面并完成编译', history: [], sessionId: null, onStatus: status => statuses.push(status) }).promise;
    assert.equal(trace.outcome, 'answer', trace.finalAnswer); assert.equal(rounds, mutations + 2); assert.equal(builds, 1);
    assert.equal(trace.steps.at(-2).toolCalls[0].name, 'build_ecode_project');
    assert.equal(trace.steps.at(-1).finishReason, 'answer');
    assert(!statuses.some(status => /Infinity|第 \d+\/\d+ 步/.test(status)));
    clearMocks();
  }
  console.log('PASS default native loop crosses 12/20/32/64 turns and builds the latest edit before completing');

  let prematureRounds = 0;
  mockIPC((cmd) => {
    if (cmd === 'generate_gui_project') return { success: true, ecode_dir: 'D:/fixture/pending', output_path: 'D:/fixture/pending/main.e' };
    if (cmd === 'llm_proxy_stream') {
      prematureRounds++;
      return response(prematureRounds === 1 ? JSON.stringify({ tool_calls: [{ name: 'generate_gui_project', arguments: { project: { windows: [] } } }] }) : '已经完成，可以使用了。');
    }
    throw new Error(cmd);
  }, { shouldMockEvents: true });
  const premature = await api.startAgentRun({ config, userInput: '制作窗口并编译', history: [], sessionId: null }).promise;
  assert.equal(premature.outcome, 'error'); assert.equal(prematureRounds, 4);
  assert.match(premature.finalAnswer, /没有执行所需工具/);
  assert(!premature.finalAnswer.includes('安全步骤上限'));
  clearMocks();
  console.log('PASS no-tool premature completion stops for lack of progress without a default step cap');

  const sse = events => ({ status: 200, statusText: 'OK', text: events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('') + 'data: [DONE]\n\n' });
  const delta = part => ({ choices: [{ index: 0, delta: part, finish_reason: null }] });
  const finish = { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] };
  const fragments = sse([
    delta({ reasoning_content: 'REPLAY_STATE_' }), delta({ reasoning_content: 'ONE' }),
    delta({ tool_calls: [{ index: 0, id: 'plan-1', function: { name: 'update_plan', arguments: '{"items":[' } }, { index: 1, id: 'plan-2', function: { name: 'update_plan', arguments: '{"items":[' } }] }),
    delta({ tool_calls: [{ index: 1, function: { arguments: '{"title":"第二项","status":"done"}]}' } }, { index: 0, function: { arguments: '{"title":"第一项","status":"done"}]}' } }] }), finish,
  ]);
  let nativeRounds = 0;
  mockIPC((cmd, args) => {
    if (cmd !== 'llm_proxy_stream') throw new Error(cmd);
    const body = args.request.body;
    assert.equal(body.model, 'deepseek-v4-pro');
    assert(body.tools.some(tool => tool.function.name === 'update_plan'), 'native tools must remain enabled after tool results');
    assert(!body.messages[0].content.includes('跨服务商文本 JSON'), 'main prompt must use native tools');
    if (++nativeRounds === 1) return fragments;
    const assistant = body.messages.find(message => message.tool_calls?.some(call => call.id === 'plan-1'));
    assert.equal(assistant.reasoning_content, 'REPLAY_STATE_ONE');
    assert.deepEqual(assistant.tool_calls.map(call => [call.id, JSON.parse(call.function.arguments).items[0].title]), [['plan-1', '第一项'], ['plan-2', '第二项']]);
    assert.deepEqual(body.messages.filter(message => message.role === 'tool').map(message => message.tool_call_id), ['plan-1', 'plan-2']);
    return response('计划已整理完成。');
  }, { shouldMockEvents: true });
  const progress = [], assistantStarts = [], reasoningDeltas = [];
  const nativeTrace = await api.startAgentRun({ config: { ...config, model: 'deepseek-v4-pro' }, userInput: '整理开发步骤', history: [], sessionId: null,
    onAssistantStart: index => assistantStarts.push(index),
    onReasoningToken: (token, index) => reasoningDeltas.push([token, index]),
    onToolProgress: (step, trace, activeToolId) => progress.push({ step, trace, activeToolId }),
  }).promise;
  assert.equal(nativeTrace.outcome, 'answer'); assert.equal(nativeRounds, 2);
  assert.equal(nativeTrace.toolCallCount, 2);
  assert(!nativeTrace.finalAnswer.includes('REPLAY_STATE'));
  assert.deepEqual(reasoningDeltas, [['REPLAY_STATE_', 1], ['ONE', 1]]);
  assert.equal(nativeTrace.steps[0].reasoningContent, 'REPLAY_STATE_ONE');
  assert(progress.every(item => item.step.reasoningContent === 'REPLAY_STATE_ONE'), 'reasoning must survive the transition to pending/running/completed tools');
  assert.deepEqual(assistantStarts, [1, 2]);
  assert.deepEqual(progress.map(item => [item.activeToolId, item.step.toolResults.length]), [['plan-1', 0], [undefined, 1], ['plan-2', 1], [undefined, 2]]);
  assert.equal(progress[0].trace.steps.length, 1, 'a saved progress snapshot must not gain later steps');
  assert.equal(progress[0].step.toolResults.length, 0, 'pending snapshot must stay pending after execution');
  assert(progress.every(item => item.trace.toolCallCount === 2));
  clearMocks();
  console.log('PASS fragmented/interleaved native tools, Reasoner replay, all-round tool definitions and immediate Markdown completion');

  // Exercise the actual official adapter through the runner, not the OpenAI route.
  const messagesResponse = (round, calls = [], text = '') => {
    const events = [{ type: 'message_start', message: { stop_reason: null } }];
    events.push({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: `思考 ${round}：` } });
    events.push({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '依据工具结果继续。' } });
    events.push({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: `signature-${round}` } });
    events.push({ type: 'content_block_stop', index: 0 });
    for (const [index, call] of calls.entries()) {
      events.push({ type: 'content_block_start', index: index + 1, content_block: { type: 'tool_use', id: call.id, name: call.name, input: {} } });
      events.push({ type: 'content_block_delta', index: index + 1, delta: { type: 'input_json_delta', partial_json: JSON.stringify(call.arguments) } });
      events.push({ type: 'content_block_stop', index: index + 1 });
    }
    if (text) {
      events.push({ type: 'content_block_start', index: calls.length + 1, content_block: { type: 'text', text } });
      events.push({ type: 'content_block_stop', index: calls.length + 1 });
    }
    events.push({ type: 'message_delta', delta: { stop_reason: calls.length ? 'tool_use' : 'end_turn' } }, { type: 'message_stop' });
    return sse(events);
  };
  let thinkingRounds = 0;
  const officialConfig = { ...config, protocol: 'anthropic-messages', baseUrl: 'https://api.deepseek.com/anthropic', reasoningEffort: 'high' };
  api.useSettingsStore.setState({ userModules: [uploaded] });
  mockIPC((cmd, args) => {
    if (cmd === 'generate_gui_project') { assert.deepEqual(args.modulePaths, [uploadedPath]); return { success: true, output_path: 'D:/fixture/thinking.e' }; }
    if (cmd === 'compile_efile') return { success: true, output_path: 'D:/fixture/thinking.exe' };
    if (cmd !== 'llm_proxy_stream') throw new Error(cmd);
    const body = args.request.body;
    assert.equal(body.thinking.type, 'enabled');
    const assistant = body.messages.filter(message => message.role === 'assistant');
    for (const message of assistant) assert(message.content.some(block => block.type === 'thinking'), 'DeepSeek rejects tool continuations missing thinking');
    for (const [index, message] of assistant.entries()) assert.deepEqual(message.content[0], { type: 'thinking', thinking: `思考 ${index + 1}：依据工具结果继续。`, signature: `signature-${index + 1}` });
    if (++thinkingRounds === 1) {
      assert.equal(assistant.length, 0, 'automatic knowledge lookup is runtime evidence, never a fabricated model tool call');
      assert(JSON.stringify(body.messages).includes(uploadedPath));
      return messagesResponse(1, [{ id: 'thinking-plan', name: 'update_plan', arguments: { items: [{ title: '生成并编译窗口', status: 'in_progress' }] } }]);
    }
    if (thinkingRounds === 2) return messagesResponse(2, [
      { id: 'thinking-gui', name: 'generate_gui_project', arguments: { project: { windows: [] } } },
      { id: 'thinking-compile', name: 'compile_efile', arguments: { target_path: 'D:/fixture/thinking.e' } },
    ]);
    assert.equal(thinkingRounds, 3);
    return messagesResponse(3, [], '窗口已生成并编译通过：D:/fixture/thinking.exe');
  }, { shouldMockEvents: true });
  const thinkingTrace = await api.startAgentRun({ config: officialConfig, userInput: '帮我写多线程窗口', history: [], sessionId: null }).promise;
  assert.equal(thinkingTrace.outcome, 'answer', thinkingTrace.finalAnswer);
  assert.equal(thinkingRounds, 3);
  assert.equal(thinkingTrace.steps[0].toolCalls[0].name, 'search_user_modules');
  api.useSettingsStore.setState({ userModules: [] });
  clearMocks();
  const persisted = JSON.parse(JSON.stringify(thinkingTrace));
  const oldThinkingMessage = { id: 'old-thinking', role: 'assistant', content: persisted.finalAnswer, reasoningContent: '', agentTrace: persisted };
  const recoveredHistory = api.shapeHistoryForLLM([oldThinkingMessage, { id: 'new-1', role: 'assistant', content: '后续答复一' }, { id: 'new-2', role: 'assistant', content: '后续答复二' }]);
  const recovered = recoveredHistory.find(message => message.role === 'assistant' && message.content === persisted.finalAnswer);
  assert.equal(recoveredHistory.filter(message => message.role === 'assistant' && message.toolCalls?.length).length, 2, 'archived history restores both signed native tool rounds');
  assert.equal(recovered.reasoningContent, '思考 3：依据工具结果继续。', 'older summarized replies recover durable reasoning from saved trace');
  assert.deepEqual(recovered.providerMessage, persisted.steps.at(-1).providerMessage);
  console.log('PASS official thinking: automatic module evidence, two native tool rounds, compilation and persisted older-history recovery');

  for (const malformed of [
    sse([delta({ tool_calls: [{ index: 0, id: 'partial', function: { name: 'update_plan', arguments: '{"items":' } }] })]),
    sse([delta({ tool_calls: [{ index: 0, id: 'invalid', function: { name: 'update_plan', arguments: '{broken' } }] }), finish]),
  ]) {
    mockIPC(cmd => { if (cmd === 'llm_proxy_stream') return malformed; throw new Error(cmd); }, { shouldMockEvents: true });
    let failure;
    await new api.OpenAIChatCompletionsProvider(config).stream([], { onToken() {}, onComplete() { assert.fail('malformed call accepted'); }, onToolCall() { assert.fail('malformed call executed'); }, onError(error) { failure = error; } });
    assert(failure); clearMocks();
  }
  console.log('PASS interrupted SSE and malformed tool arguments fail before any tool is released');

  mockIPC(cmd => {
    if (cmd !== 'llm_proxy_stream') assert.fail('tool example in answer text must never execute');
    return { status: 200, statusText: 'OK', text: JSON.stringify({ choices: [{ message: { content: '下面是协议示例：\n```json\n{"tool_calls":[{"name":"save_text_file","arguments":{"path":"D:/never.txt","content":"example"}}]}\n```' }, finish_reason: 'stop' }] }) };
  }, { shouldMockEvents: true });
  const protocolExample = await api.startAgentRun({ config, userInput: '解释协议格式', history: [], sessionId: null }).promise;
  assert.equal(protocolExample.outcome, 'answer'); assert.equal(protocolExample.toolCallCount, 0);
  clearMocks();

  let repeats = 0;
  const repeatedPlan = JSON.stringify({ tool_calls: [{ name: 'update_plan', arguments: { items: [{ title: 'unchanged' }] } }] });
  mockIPC(cmd => { if (cmd === 'llm_proxy_stream') { repeats++; return response(repeatedPlan); } throw new Error(cmd); }, { shouldMockEvents: true });
  const stalled = await api.startAgentRun({ config, userInput: '整理步骤', history: [], sessionId: null }).promise;
  assert.equal(stalled.outcome, 'error'); assert.equal(repeats, 3); assert.match(stalled.finalAnswer, /重复相同操作/);
  clearMocks();
  for (const mode of ['plan', 'read-only']) {
    let rounds = 0;
    mockIPC((cmd, args) => {
      if (cmd !== 'llm_proxy_stream') assert.fail('restricted mode reached a write/build backend: ' + cmd);
      assert(!args.request.body.tools.some(tool => ['save_text_file', 'generate_gui_project', 'compile_efile'].includes(tool.function.name)));
      return response(++rounds === 1 ? JSON.stringify({ tool_calls: [{ name: 'save_text_file', arguments: { path: 'D:\\fixture\\never-written.txt', content: 'forbidden' } }] }) : '已完成分析，建议先确认依赖，再实现窗口事件。');
    }, { shouldMockEvents: true });
    const trace = await api.startAgentRun({ config, mode, userInput: '分析开发步骤', history: [], sessionId: null }).promise;
    assert.equal(trace.outcome, 'answer'); assert.equal(rounds, 2);
    assert.equal(trace.steps[0].toolResults[0].ok, false);
    clearMocks();
  }
  const choiceArgs = { question: '请选择技术入口', options: [{ label: 'A' }, { label: 'B' }] };
  const technicalChoice = await api.executeTool('ask_user_choice', 'technical', choiceArgs, { sessionId: null, userInput: '帮我实现', allowDialog: false });
  assert.equal(technicalChoice.content.needs_user_choice, false);
  const essentialChoice = await api.executeTool('ask_user_choice', 'essential', { ...choiceArgs, required_information: true }, { sessionId: null, userInput: '帮我实现', allowDialog: false });
  assert.equal(essentialChoice.content.needs_user_choice, true);
  console.log('PASS no-progress termination, plan/read-only enforcement and autonomous technical selection');

  let toolStarted;
  const toolReady = new Promise(resolve => { toolStarted = resolve; });
  let cancelled = false;
  mockIPC((cmd) => {
    if (cmd === 'llm_proxy_stream') return response(JSON.stringify({ tool_calls: [{ name: 'compile_efile', arguments: { target_path: 'D:\\fixture\\main.e' } }] }));
    if (cmd === 'compile_efile') { toolStarted(); return new Promise(() => {}); }
    if (cmd === 'cancel_agent_task') { cancelled = true; return; }
    throw new Error(cmd);
  }, { shouldMockEvents: true });
  const handle = api.startAgentRun({ config, userInput: '编译 D:\\fixture\\main.e', history: [], sessionId: null });
  await toolReady; handle.abort();
  const aborted = await Promise.race([handle.promise, new Promise((_, reject) => setTimeout(() => reject(new Error('tool abort hung')), 300))]);
  assert.equal(aborted.outcome, 'aborted'); assert(cancelled);
  clearMocks();
  assert.throws(() => api.createLLMProvider({ ...config, provider: 'gemini' }), /已保存的模型配置/);
  assert.equal(api.useSettingsStore.getState().profiles[0].provider, 'deepseek');
  assert(api.TOOL_DEFINITIONS.some(t => t.name === 'generate_gui_project'));
  console.log('PASS cancellation during tool execution, provider credential routing and GUI registration');
  let firstSteerRequest, finishSteerRequest;
  const steeringReady = new Promise(resolve => { firstSteerRequest = resolve; });
  const steeringRequests = [];
  let staleWrites = 0;
  mockIPC((cmd, args) => {
    if (cmd === 'write_text_file') { staleWrites++; return { path: args.filePath, bytes: 1 }; }
    if (cmd !== 'llm_proxy_stream') throw new Error(cmd);
    steeringRequests.push(args.request.body);
    if (steeringRequests.length === 1) return new Promise(resolve => { finishSteerRequest = resolve; firstSteerRequest(); });
    return response('我是易语言编程助手。');
  }, { shouldMockEvents: true });
  const steering = api.startAgentRun({ config, userInput: '你好', history: [], sessionId: null });
  await steeringReady;
  assert.equal(steering.steer('请改为一句话说明你是谁'), true);
  finishSteerRequest(response(JSON.stringify({ tool_calls: [{ id: 'stale-write', name: 'save_text_file', arguments: { path: 'D:/fixture/stale.epl', content: code } }] })));
  const steeredTrace = await steering.promise;
  assert.equal(steeredTrace.outcome, 'answer');
  assert.equal(steeredTrace.finalAnswer, '我是易语言编程助手。');
  assert.equal(staleWrites, 0, 'a correction must prevent stale proposed writes');
  assert.equal(steeringRequests.length, 2, 'a greeting can continue past its original single response when steered');
  assert(steeringRequests[1].messages.some(message => message.role === 'user' && message.content.includes('一句话说明你是谁')));
  assert(steeringRequests[1].tools.some(tool => tool.function.name === 'save_text_file'));
  assert.equal(steering.steer('too late'), false);
  clearMocks();
  let releaseRunningTool, signalRunningTool;
  const runningToolReady = new Promise(resolve => { signalRunningTool = resolve; });
  let batchRequests = 0;
  const batchWrites = [];
  mockIPC((cmd, args) => {
    if (cmd === 'llm_proxy_stream') {
      batchRequests++;
      return response(batchRequests === 1 ? JSON.stringify({ tool_calls: [
        { id: 'already-running', name: 'read_file', arguments: { file_path: 'D:/fixture/first.txt' } },
        { id: 'not-started', name: 'save_text_file', arguments: { path: 'D:/fixture/second.txt', content: 'second' } },
      ] }) : '已读到第一个文件的内容，尚未修改文件。');
    }
    if (cmd === 'write_text_file') {
      batchWrites.push(args.filePath);
      return { path: args.filePath, bytes: 5 };
    }
    if (cmd === 'read_text_file_for_agent') return new Promise(resolve => { releaseRunningTool = () => resolve({ path: args.filePath, content: 'first', encoding: 'UTF-8', bytes: 5, truncated: false }); signalRunningTool(); });
    throw new Error(cmd);
  }, { shouldMockEvents: true });
  const batchSteering = api.startAgentRun({ config, userInput: '处理这两个文本文件', history: [], sessionId: null });
  await runningToolReady;
  batchSteering.steer('不要再修改，只说明现状');
  releaseRunningTool();
  const batchTrace = await batchSteering.promise;
  assert.equal(batchTrace.outcome, 'answer', batchTrace.finalAnswer);
  assert.deepEqual(batchWrites, []);
  assert(batchTrace.steps[0].toolResults.some(result => result.toolCallId === 'not-started' && !result.ok));
  clearMocks();
  mockIPC((cmd, args) => {
    if (cmd === 'write_text_file') return { path: args.filePath, bytes: 5, source_change: { path: args.filePath, before: '旧源码', after: '新源码' } };
    throw new Error(cmd);
  });
  const mutation = await api.executeTool('save_text_file', 'capture', { path: 'D:/fixture/capture.epl', content: '新源码' }, { allowDialog: false });
  assert.equal(mutation.sourceChange.before, '旧源码');
  assert(!('source_change' in mutation.content));
  assert(!api.toolResultToMessage(mutation).content.includes('旧源码'), 'review snapshots must not inflate model observations');
  console.log('PASS safe steering, stale-tool cancellation, greeting continuation and UI-only exact mutation snapshots');

  const compactionConfig = { ...config, contextWindow: 32_000, maxTokens: 2000 };
  const compactionHistory = [
    { id: 'initial-rule', role: 'user', content: 'Keep the existing storage format; do not repeat completed writes.', timestamp: 1 },
    ...Array.from({ length: 70 }, (_, index) => ({ id: 'archive-' + index, role: 'assistant', content: ('ARCHIVE_' + index + ': ' + 'observed fixture state; '.repeat(120)), timestamp: index + 2 })),
  ];
  const rawHistory = JSON.stringify(compactionHistory);
  const summarySentinel = 'HANDOFF_KEEP_STORAGE_AND_VERIFY_UNKNOWN_WRITES';
  let summaryRequests = 0, mainRequests = 0;
  let nextRequest;
  const statuses = [];
  const isSummary = body => JSON.stringify(body.messages[0]).includes('为正在执行的编程任务生成交接摘要');
  mockIPC((cmd, args) => {
    if (cmd !== 'llm_proxy_stream') throw new Error('Unexpected compaction backend: ' + cmd);
    const body = args.request.body;
    if (isSummary(body)) {
      summaryRequests++;
      assert(!body.tools?.length, 'summary request must not expose agent tools');
      const reply = response(summarySentinel);
      const parsed = JSON.parse(reply.text);
      parsed.usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 };
      return { ...reply, text: JSON.stringify(parsed) };
    }
    mainRequests++; nextRequest = body;
    assert(JSON.stringify(body.messages).includes(summarySentinel), 'normal inference receives the completed handoff');
    assert(!JSON.stringify(body.messages).includes('ARCHIVE_0:'), 'evicted history must not return to normal inference');
    return response('Read-only architecture analysis complete.');
  }, { shouldMockEvents: true });
  const compactedRun = await api.startAgentRun({ config: compactionConfig, mode: 'read-only', userInput: 'Analyze the current architecture without changing files.', history: compactionHistory, sessionId: null, onStatus: value => statuses.push(value) }).promise;
  assert.equal(compactedRun.outcome, 'answer', compactedRun.finalAnswer);
  assert(summaryRequests > 0); assert.equal(mainRequests, 1);
  assert(compactedRun.contextBudget.compactions > 0);
  assert(compactedRun.replacementHistory.some(item => item.id === 'agent_compacted_memory'));
  assert(compactedRun.usage.input >= summaryRequests * 100, 'summary usage belongs to the task total');
  assert.equal(JSON.stringify(compactionHistory), rawHistory, 'runner cannot modify original saved UI history');
  assert(statuses.some(status => status.includes('交接摘要')));
  const priorSummaryRequests = summaryRequests;
  const continuation = await api.startAgentRun({ config: compactionConfig, mode: 'read-only', userInput: 'Explain the retained design decision.', history: [...compactionHistory, { id: 'compacted-ui-answer', role: 'assistant', content: compactedRun.finalAnswer, agentTrace: compactedRun, timestamp: Date.now() }], sessionId: null }).promise;
  assert.equal(continuation.outcome, 'answer', continuation.finalAnswer);
  assert.equal(mainRequests, 2); assert.equal(summaryRequests, priorSummaryRequests, 'restored compacted history must fit without re-summarizing the evicted prefix');
  assert(JSON.stringify(nextRequest.messages).includes('Explain the retained design decision.'));
  clearMocks();

  let summaryStarted;
  const summaryReady = new Promise(resolve => { summaryStarted = resolve; });
  let releaseLateSummary;
  let cancelledMainRequests = 0;
  mockIPC((cmd, args) => {
    if (cmd === 'cancel_agent_task') return null;
    if (cmd !== 'llm_proxy_stream') throw new Error(cmd);
    if (!isSummary(args.request.body)) { cancelledMainRequests++; return response('This main request must not run.'); }
    summaryStarted();
    return new Promise(resolve => { releaseLateSummary = () => resolve(response('LATE_HANDOFF_MUST_NOT_COMMIT')); });
  }, { shouldMockEvents: true });
  const cancelledCompaction = api.startAgentRun({ config: compactionConfig, mode: 'read-only', userInput: 'Analyze the architecture.', history: compactionHistory, sessionId: null });
  await summaryReady; cancelledCompaction.abort();
  const cancelledTrace = await cancelledCompaction.promise;
  assert.equal(cancelledTrace.outcome, 'aborted'); assert.equal(cancelledMainRequests, 0);
  assert.equal(cancelledTrace.replacementHistory, undefined, 'cancelled summary cannot replace the original transcript');
  releaseLateSummary(); await Promise.resolve();
  assert.equal(JSON.stringify(compactionHistory), rawHistory);
  clearMocks();
  console.log('PASS actual runner compaction, summary usage, cross-turn replacement and cancellation before main inference');

  const rawScope = "tool-output-runtime-fixture"; seedSession(rawScope);
  const rawMarker = "ORIGINAL_MIDDLE_DETAIL_MUST_BE_READ_BACK";
  const rawText = "A".repeat(35000) + rawMarker + "B".repeat(35000);
  let archiveRounds = 0, mutationRuns = 0;
  let archivedReference;
  const originalReadFileTool = api.TOOL_REGISTRY.read_file;
  api.TOOL_REGISTRY.read_file = { readOnly: true, definition: { name: "read_file", description: "fixture", parameters: { type: "object", properties: {} } }, executor: async () => { mutationRuns++; return { success: true, stdout: rawText }; } };
  mockIPC((cmd, args) => {
    if (cmd !== "llm_proxy_stream") throw new Error(cmd);
    const body = args.request.body; archiveRounds++;
    assert(!isSummary(body), "a bounded tool result should not need a model summary");
    assert(body.tools.some(tool => tool.function?.name === "read_tool_output"), "read-only mode exposes raw output recovery");
    if (archiveRounds === 1) return response(JSON.stringify({ tool_calls: [{ id: "archive-long", name: "read_file", arguments: {} }] }));
    if (archiveRounds === 2) {
      const observation = JSON.parse(body.messages.findLast(message => message.role === "tool").content);
      archivedReference = observation.output_ref; assert(archivedReference?.ref);
      assert(!JSON.stringify(observation).includes(rawMarker), "the bounded prompt omits the middle but keeps its reference");
      const record = [...globalThis.fixtureIdb.values()].find(value => value?.reference?.ref === archivedReference.ref);
      const lines = record.body.split("\n"); const line = lines.findIndex(text => text.includes(rawMarker));
      const offset = lines[line].indexOf(rawMarker);
      return response(JSON.stringify({ tool_calls: [{ id: "archive-read", name: "read_tool_output", arguments: { ref: archivedReference.ref, line: line + 1, offset, maxChars: rawMarker.length } }] }));
    }
    assert(JSON.stringify(body.messages.findLast(message => message.role === "tool")).includes(rawMarker), "actual runner read_tool_output recovers the omitted middle");
    return response("只读结果核对完成。");
  }, { shouldMockEvents: true });
  const archiveRun = await api.startAgentRun({ config: compactionConfig, mode: "read-only", userInput: "Inspect the diagnostic fixture using the available tool.", history: [], sessionId: rawScope }).promise;
  assert.equal(archiveRun.outcome, "answer", archiveRun.finalAnswer); assert.equal(mutationRuns, 1); assert.equal(archiveRounds, 3);
  assert(archiveRun.replacementHistory.some(message => message.toolOutputRef?.ref === archivedReference.ref));
  const rawShaped = api.shapeHistoryForLLM([{ id: "raw-ui", role: "assistant", content: archiveRun.finalAnswer, timestamp: 1, agentTrace: archiveRun }]);
  assert(rawShaped.some(message => message.toolOutputRef?.ref === archivedReference.ref));
  assert.equal((await api.readToolOutput("other-session", archivedReference.ref)).status, "missing");
  clearMocks();
  let continuedRounds = 0;
  mockIPC((cmd, args) => {
    if (cmd !== "llm_proxy_stream") throw new Error(cmd);
    continuedRounds++;
    if (continuedRounds === 1) return response(JSON.stringify({ tool_calls: [{ id: "read-next-turn", name: "search_tool_outputs", arguments: { query: rawMarker, maxScanChars: 200000 } }] }));
    assert(JSON.stringify(args.request.body.messages.findLast(message => message.role === "tool")).includes(rawMarker));
    return response("已从原执行记录找到细节。");
  }, { shouldMockEvents: true });
  const archiveNext = await api.startAgentRun({ config: compactionConfig, mode: "read-only", userInput: "Find the original middle detail again.", history: [{ id: "raw-ui", role: "assistant", content: archiveRun.finalAnswer, timestamp: 1, agentTrace: archiveRun }], sessionId: rawScope }).promise;
  assert.equal(archiveNext.outcome, "answer", archiveNext.finalAnswer); assert.equal(mutationRuns, 1);
  clearMocks(); api.TOOL_REGISTRY.read_file = originalReadFileTool;
  await api.clearToolOutputs(rawScope);
  console.log("PASS actual runner archives before truncation, read-only recovery of omitted middle, cross-turn search and session isolation");


  const pageScope = "tool-output-page-budget";
  const pageRef = await api.archiveToolOutput(pageScope, "page-run", { toolCallId: "page-result", toolName: "read_file", ok: true, durationMs: 1, content: { rows: Array.from({ length: 100 }, (_, index) => "PAGE_MATCH_" + index + " ".repeat(30)) } });
  const pageContext = { sessionId: pageScope, toolOutputScope: pageScope, toolOutputMaxChars: 2400, allowDialog: false, readOnly: true };
  const pageResult = await api.executeTool("read_tool_output", "page-read", { ref: pageRef.ref, maxLines: 200, maxChars: 6400 }, pageContext);
  assert.equal(pageResult.ok, true); assert(JSON.stringify(pageResult.content).length <= pageContext.toolOutputMaxChars);
  const pageMessage = JSON.parse(api.toolResultToMessage(pageResult, compactionConfig).content);
  assert.deepEqual(pageMessage.content, pageResult.content, "whole read page and nextCursor must survive model conversion");
  assert(pageResult.content.nextCursor);
  let pageCursor; const allPageMatches = [];
  for (let page = 0; page < 50; page++) {
    const result = await api.executeTool("search_tool_outputs", "page-search-" + page, { query: "PAGE_MATCH_", maxResults: 33, maxChars: 6400, ...(pageCursor ? { cursor: pageCursor } : {}) }, pageContext);
    assert.equal(result.ok, true, result.error); assert(JSON.stringify(result.content).length <= pageContext.toolOutputMaxChars);
    assert.deepEqual(JSON.parse(api.toolResultToMessage(result, compactionConfig).content).content, result.content, "search cursor cannot skip matches removed by generic truncation");
    allPageMatches.push(...result.content.matches); pageCursor = result.content.nextCursor; if (!pageCursor) break;
  }
  assert.equal(allPageMatches.length, 100);
  assert.equal(new Set(allPageMatches.map(match => match.line + ":" + match.offset)).size, 100);
  await api.clearToolOutputs(pageScope);
  console.log("PASS model-facing read/search budgets retain whole pages and cursors without losing any match");

  const failedArchiveScope = "failed-tool-output-fixture"; seedSession(failedArchiveScope);
  const healthyFileTool = api.TOOL_REGISTRY.read_file;
  api.TOOL_REGISTRY.read_file = { readOnly: true, definition: { name: "read_file", description: "fixture", parameters: { type: "object", properties: {} } }, executor: async () => { globalThis.toolOutputIdbFixture.failNext("get"); return { success: true, stdout: rawText }; } };
  let failedArchiveRounds = 0; const failedArchiveStatuses = [];
  mockIPC((cmd, args) => {
    if (cmd !== "llm_proxy_stream") throw new Error(cmd); failedArchiveRounds++;
    if (failedArchiveRounds === 1) return response(JSON.stringify({ tool_calls: [{ id: "failed-archive-call", name: "read_file", arguments: {} }] }));
    const observed = JSON.parse(args.request.body.messages.findLast(message => message.role === "tool").content);
    assert.equal(observed.output_ref, undefined); assert.equal(observed.content.stdout, rawText, "failed archive must preserve all prompt bytes");
    return response("原始诊断已保留。");
  }, { shouldMockEvents: true });
  const failedArchive = await api.startAgentRun({ config: { ...compactionConfig, contextWindow: 128000 }, mode: "read-only", userInput: "Inspect the tool result.", history: [], sessionId: failedArchiveScope, onStatus: status => failedArchiveStatuses.push(status) }).promise;
  assert.equal(failedArchive.outcome, "answer", failedArchive.finalAnswer); assert(failedArchiveStatuses.some(status => status.includes("工具原文保存失败")));
  assert.equal(failedArchive.steps[0].toolResults[0].outputArchiveFailed, true);
  assert.equal((await api.searchToolOutputs(failedArchiveScope, rawMarker)).coverage.totalRecords, 0);
  api.TOOL_REGISTRY.read_file = healthyFileTool; clearMocks();
  const failedCommitScope = "failed-local-commit-fixture"; seedSession(failedCommitScope); const oldToolHistory = [];
  for (let index = 0; index < 5; index++) {
    const id = "persist-call-" + index;
    const result = { toolCallId: id, toolName: "read_file", ok: true, content: { success: true, stdout: "completed-read-".repeat(600) }, durationMs: 1 };
    result.outputRef = await api.archiveToolOutput(failedCommitScope, "persist-seed", result);
    oldToolHistory.push({ id: "persist-assistant-" + index, role: "assistant", content: "Inspect tool results.", timestamp: index, toolCalls: [{ id, name: "read_file", arguments: {} }] }, api.toolResultToMessage(result, { ...compactionConfig, contextWindow: 128000 }));
  }
  let prematureMainRequests = 0; globalThis.failCompactedSnapshot = true;
  mockIPC((cmd) => { if (cmd === "llm_proxy_stream") prematureMainRequests++; throw new Error("model must not run after failed local commit"); }, { shouldMockEvents: true });
  const failedCommit = await api.startAgentRun({ config: { ...compactionConfig, contextWindow: 128000 }, mode: "read-only", userInput: "Analyze the existing observations.", history: oldToolHistory, sessionId: failedCommitScope }).promise;
  assert.equal(failedCommit.outcome, "error"); assert(failedCommit.finalAnswer.includes("compacted checkpoint commit failed")); assert.equal(prematureMainRequests, 0);
  assert.equal(globalThis.failCompactedSnapshot, false, "failure must reach the candidate persist callback");
  const repairedSnapshot = JSON.parse(globalThis.fixtureIdb.get("eaicoding-agent-execution:" + failedCommitScope));
  assert(!repairedSnapshot.conversation.some(message => message.toolOutputCompacted));
  for (const original of oldToolHistory.filter(message => message.role === "tool")) assert.equal(repairedSnapshot.conversation.find(message => message.id === original.id).content, original.content);
  assert(!failedCommit.replacementHistory.some(message => message.toolOutputCompacted));
  await api.clearToolOutputs(failedCommitScope); await api.clearToolOutputs(failedArchiveScope); globalThis.fixtureIdb.delete("eaicoding-agent-execution:" + failedCommitScope);
  delete globalThis.failCompactedSnapshot; clearMocks();
  console.log("PASS actual runner archive failure keeps full output; candidate checkpoint failure preserves history and blocks inference");

  let foldRequests = 0;
  mockIPC((cmd, args) => {
    if (cmd !== "llm_proxy_stream") throw new Error(cmd);
    foldRequests++;
    const body = args.request.body;
    assert(body.messages.some(message => typeof message.content === "string" && message.content.includes("request-0")), "enabled folding must send the archive in the provider request");
    assert(body.messages.some(message => typeof message.content === "string" && message.content.includes("[Archived conversation:")), "provider request must contain the quoted fold marker");
    const assistantMessages = body.messages.filter(message => message.role === "assistant");
    assert(assistantMessages.length <= 12, "folding must keep at most the configured recent assistant tail");
    return response("轮次折叠回归完成。");
  }, { shouldMockEvents: true });
  const foldHistory = Array.from({ length: 90 }, (_, index) => [
    { id: "fold-user-" + index, role: "user", contextOrigin: "user", content: "request-" + index, timestamp: index },
    { id: "fold-assistant-" + index, role: "assistant", content: "analysis-" + index, timestamp: index },
  ]).flat();
  const foldHistoryBefore = JSON.stringify(foldHistory);
  const foldTrace = await api.startAgentRun({ config: { ...config, contextWindow: 1_000_000, maxTokens: 128_000, foldHistoryForTurnLimit: true }, mode: "read-only", userInput: "Inspect the retained architecture.", history: foldHistory, sessionId: null }).promise;
  assert.equal(foldTrace.outcome, "answer", foldTrace.finalAnswer); assert.equal(foldRequests, 1);
  assert.equal(JSON.stringify(foldHistory), foldHistoryBefore, "folding only projects a provider request and never rewrites UI history");
  assert(!foldTrace.replacementHistory || foldTrace.replacementHistory.every(message => !message.id.startsWith("__turn_fold_archive__:")), "fold archive must not be persisted in the durable transcript");
  clearMocks();
  let disabledFoldRequests = 0;
  mockIPC((cmd, args) => {
    if (cmd !== "llm_proxy_stream") throw new Error(cmd); disabledFoldRequests++;
    const body = args.request.body;
    assert.equal(body.messages.some(message => typeof message.content === "string" && message.content.includes("[Archived conversation:")), false);
    assert.equal(body.messages.filter(message => message.role === "assistant").length, 90);
    return response("默认未启用。");
  }, { shouldMockEvents: true });
  const disabledTrace = await api.startAgentRun({ config: { ...config, contextWindow: 1_000_000, maxTokens: 128_000 }, mode: "read-only", userInput: "Continue without folding.", history: foldHistory, sessionId: null }).promise;
  assert.equal(disabledTrace.outcome, "answer", disabledTrace.finalAnswer); assert.equal(disabledFoldRequests, 1);
  clearMocks();
  console.log("PASS model-level turn folding is opt-in, request-only, and leaves durable run history unchanged");

  for (const useSdk of [false, true]) {
    const gatewayConfig = useSdk ? { ...config, provider: 'fixture', profileId: 'fixture-route' } : config;
    for (const scenario of ['forbidden', 'recover', 'exhausted', 'cancel']) {
      let attempts = 0; const statuses = []; let handle;
      mockIPC(async (cmd, args) => {
        if (cmd === 'cancel_agent_task') return null;
        if (cmd !== 'llm_proxy_stream') throw new Error(cmd);
        attempts++;
        const status = scenario === 'forbidden' ? 403 : scenario === 'recover' && attempts > 1 ? 200 : 503;
        await emit('llm-proxy-stream-start', { requestId: args.request.requestId, status, statusText: 'Fixture', headers: { 'retry-after-ms': '1', 'content-type': status === 200 ? 'text/event-stream' : 'text/html' } });
        if (status === 200) {
          const text = 'data: ' + JSON.stringify({ choices: [{ delta: { content: 'Recovered safely.' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n';
          const answer = { status: 200, statusText: 'OK', text };
          await emit('llm-proxy-stream-chunk', { requestId: args.request.requestId, text: answer.text });
          return answer;
        }
        return { status, statusText: 'Fixture', text: '<!DOCTYPE html><html><title>Just a moment...</title><body>network challenge</body></html>' };
      }, { shouldMockEvents: true });
      const mockInvoke = window.__TAURI_INTERNALS__.invoke;
      window.__TAURI_INTERNALS__.invoke = (cmd, args, options) => mockInvoke(cmd, cmd === 'plugin:event|unlisten' ? { ...args, id: args.eventId } : args, options);
      handle = api.startAgentRun({ config: gatewayConfig, mode: 'read-only', userInput: 'Inspect existing architecture.', history: [], sessionId: null, onStatus: status => { statuses.push(status); if (scenario === 'cancel' && status.includes('重试中')) queueMicrotask(() => handle.abort()); } });
      const trace = await handle.promise;
      assert.equal(attempts, scenario === 'exhausted' ? 6 : scenario === 'recover' ? 2 : 1, scenario);
      assert.equal(trace.outcome, scenario === 'recover' ? 'answer' : scenario === 'cancel' ? 'aborted' : 'error', trace.finalAnswer);
      assert(!/DOCTYPE|<html|network challenge/.test(trace.finalAnswer), scenario);
      if (scenario === 'forbidden') assert.equal(statuses.some(status => status.includes('重试中')), false);
      if (scenario === 'recover') assert.equal(trace.finalAnswer, 'Recovered safely.');
      clearMocks();
    }
  }
  console.log('PASS legacy and SDK runner gateway errors: terminal 403, recovery, bounded retries, clean final messages and cancellation during backoff');

  const imageData = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
  const image = await api.saveNormalizedImage({ bytes: imageData, width: 1, height: 1, name: 'fixture.png' });
  const imageConfig = { ...config, inputModalities: ['text', 'image'] };
  const historyWithImage = [{ id: 'image-history-user', role: 'user', contextOrigin: 'user', content: 'Earlier diagram', images: [image], timestamp: 1 }];
  assert.deepEqual(api.shapeHistoryForLLM(historyWithImage)[0].images, [image]);
  const foldWithImage = foldHistory.map((message, i) => i === 0 ? { ...message, images: [image] } : message);
  assert.equal(api.foldHistoryForTurnLimit(foldWithImage, { maxAssistantTurns: 90, keepRecentAssistantTurns: 12 }).folded, false, 'history folding cannot silently turn images into text');
  for (const history of [[], historyWithImage]) {
    let requests = 0;
    mockIPC(async (cmd, args) => {
      if (cmd !== 'llm_proxy_stream') throw new Error(cmd); requests++;
      const images = args.request.body.messages.filter(message => Array.isArray(message.content)).flatMap(message => message.content).filter(part => part.type === 'image_url');
      assert.equal(images.length, history.length + 1);
      assert(images.every(part => part.image_url.url.endsWith(Buffer.from(imageData).toString('base64'))));
      if (requests === 1) return { status: 503, statusText: 'Busy', headers: { 'retry-after-ms': '1' }, text: '<html>busy</html>' };
      return response('Inspected the diagram.');
    }, { shouldMockEvents: true });
    const scope = history.length ? 'image-history-fixture' : 'image-new-fixture'; seedSession(scope);
    const trace = await api.startAgentRun({ config: imageConfig, userInput: 'Inspect the attached diagram.', userImages: [image], history, sessionId: scope, mode: 'read-only' }).promise;
    assert.equal(trace.outcome, 'answer', trace.finalAnswer); assert.equal(requests, 2);
    clearMocks();
  }
  let interruptedHandle, interruptedStatuses = [];
  mockIPC(async (cmd) => {
    if (cmd !== 'llm_proxy_stream') throw new Error(cmd);
    return { status: 503, statusText: 'Busy', headers: { 'retry-after-ms': '5000' }, text: '<html>busy</html>' };
  }, { shouldMockEvents: true });
  const interruptedScope = 'image-interrupted-fixture'; seedSession(interruptedScope);
  interruptedHandle = api.startAgentRun({ config: imageConfig, userInput: 'Inspect interrupted diagram.', userImages: [image], history: [], sessionId: interruptedScope, mode: 'read-only',
    onStatus: status => { interruptedStatuses.push(status); if (status.includes('重试中')) queueMicrotask(() => interruptedHandle.abort()); } });
  const interruptedTrace = await interruptedHandle.promise;
  assert.equal(interruptedTrace.outcome, 'aborted');
  const snapshotText = globalThis.fixtureIdb.get('eaicoding-agent-execution:' + interruptedScope);
  assert(snapshotText, 'an interrupted run must retain its checkpoint');
  const checkpoint = JSON.parse(snapshotText);
  assert.equal(checkpoint.state, 'interrupted');
  assert(checkpoint.conversation.some(message => message.images?.[0]?.id === image.id));
  assert(!snapshotText.includes(Buffer.from(imageData).toString('base64')), 'checkpoints must not persist image bytes');
  clearMocks();
  let imageHandle, rounds = 0;
  mockIPC((cmd, args) => {
    if (cmd !== 'llm_proxy_stream') throw new Error(cmd); rounds++;
    if (rounds === 1) { assert(imageHandle.steer('', () => 'image-steered', [image])); return response('Earlier draft.'); }
    const corrected = args.request.body.messages.find(message => Array.isArray(message.content));
    assert(corrected.content.some(part => part.type === 'image_url')); return response('Inspected the new image.');
  }, { shouldMockEvents: true });
  imageHandle = api.startAgentRun({ config: imageConfig, userInput: 'Inspect architecture.', history: [], sessionId: null, mode: 'read-only' });
  const steeredImage = await imageHandle.promise; assert.equal(steeredImage.outcome, 'answer', steeredImage.finalAnswer); assert.equal(rounds, 2);
  clearMocks();
  console.log('PASS image pixels survive actual runner retries, image-only steering, JSON checkpoints and prior-history projection');

} finally {
  clearMocks(); delete globalThis.window;
  await rm(temp, { recursive: true, force: true });
}
