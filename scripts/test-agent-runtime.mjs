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
globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
Object.defineProperty(globalThis.navigator, 'onLine', { value: true, configurable: true });
const config = { provider: 'deepseek', protocol: 'openai-chat-completions', baseUrl: 'https://api.deepseek.com', apiKey: 'fixture-only', model: 'deepseek-flash' };
const response = content => {
  let message = { content };
  try {
    const turn = JSON.parse(content);
    if (Array.isArray(turn.tool_calls)) message = { content: '', tool_calls: turn.tool_calls.map((call, index) => ({ id: call.id ?? 'fixture-' + index, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.arguments) } })) };
  } catch { /* Plain Markdown and JSON answers pass through unchanged. */ }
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
        contents: (await readFile(file, 'utf8')) + '\nexport { toolResultToMessage, shapeHistoryForLLM };',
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
  console.log('PASS Chinese syntax diagnostics and explicit compile-helper invocation');

  const source = 'A'.repeat(5990) + 'CRITICAL_SOURCE_IN_MIDDLE' + 'B'.repeat(5990);
  const payload = JSON.parse(api.toolResultToMessage({ toolCallId: 'r', toolName: 'read_file', ok: true, content: { content: source, code_hash: 'h', truncated: false } }).content);
  assert.equal(payload.content.content, source);
  const answer = '解释'.repeat(200) + '\n```epl\n' + code + '\n关键业务处理 (“KEEP_SOURCE”）\n```';
  assert(api.shapeHistoryForLLM([{ id: 'a', role: 'assistant', content: answer, agentTrace: traceOf([]) }])[0].content.includes('KEEP_SOURCE'));
  console.log('PASS complete tool observations and source-bearing recent history survive model projection');

  // Run the real provider, native tool dispatch and executor registry together.
  // Assertions observe model requests and native work rather than private gates.
  const autonomyProject = 'D:/fixture/autonomy/project';
  const autonomySource = autonomyProject + '/src/程序集1.txt';
  const autonomyInput = 'D:/fixture/autonomy/original.e';
  const autonomyOutput = 'D:/fixture/autonomy/rebuilt.e';
  const autonomyMap = {
    success: true, ecode_dir: autonomyProject, source_file_count: 1, skipped_module_file_count: 0,
    support_libraries: [], assemblies: ['程序集1'], entrypoints: ['_启动子程序'], recommended_read_order: [autonomySource],
    source_files: [{ path: autonomySource, relative_path: 'src/程序集1.txt', kind: '程序集', chars: code.length, lines: 4, support_libraries: [], assembly: '程序集1', assembly_variables: [],
      subprograms: [{ name: '_启动子程序', signature: '.子程序 _启动子程序, 整数型', line: 3, line_count: 2, locals: [], calls: [] }] }],
    summary: '一个主工程源码文件。',
  };
  const nativeModelReply = ({ text = '', toolCalls = [] }) => ({ status: 200, statusText: 'OK', text: JSON.stringify({ choices: [{ message: { content: text, ...(toolCalls.length ? { tool_calls: toolCalls.map((call, index) => ({ id: call.id ?? 'autonomy-' + index, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.arguments) } })) } : {}) }, finish_reason: toolCalls.length ? 'tool_calls' : 'stop' }] }) });
  const nativeFixture = (command, args) => {
    switch (command) {
      case 'export_efile_to_ecode': return { success: true, ecode_dir: autonomyProject, source_path: autonomyInput, files: [autonomySource, autonomyProject + '/src/_启动窗口.xml'], stderr: '' };
      case 'summarize_ecode_project_for_agent': return autonomyMap;
      case 'read_text_file_for_agent': return { path: args.filePath, content: code, encoding: 'utf-8', bytes: code.length, code_hash: 'autonomy-source-hash', start_char: 0, returned_chars: code.length, total_chars: code.length, truncated: false };
      case 'parse_efile': return { success: true, output: code, summary: { subprogram_count: 1 } };
      case 'write_text_file': return { path: args.filePath, bytes: args.content.length };
      case 'generate_efile_from_ecode': return { success: true, ecode_dir: args.ecodeDir, output_path: args.outputPath || autonomyOutput, files: [], stdout: 'SUCC:', stderr: '' };
      case 'compile_efile': return { success: true, source_path: args.sourcePath, output_path: args.outputPath || 'D:/fixture/autonomy/rebuilt.exe', stdout: '编译成功', stderr: '' };
      default: assert.fail('unexpected native work: ' + command);
    }
  };
  const runNativeScenario = async ({ name, input, turns, expectedTools = [], expectedNative = [], expectedAnswer = turns.at(-1).text, options = {}, backend = nativeFixture }) => {
    const requests = [], nativeCalls = [];
    mockIPC((command, args) => {
      // Application environment context is setup work, outside agent tool dispatch.
      if (command === 'probe_easy_language_env') return { root: 'D:/fixture/eroot', root_source: 'bundled', exists: true, is_compile_ready: true, tools: [], support_library_files: 0, module_files: 0, warnings: [] };
      if (command === 'sync_easy_language_env') return { state: 'skipped', source: null, target: 'D:/fixture/eroot', copied_files: 0, copied_bytes: 0, kept_files: 0, skipped_files: 0, warnings: [], message: null, finished_at_ms: 0 };
      if (command === 'llm_proxy_stream') {
        const turn = turns[requests.length]; requests.push(args.request.body);
        assert(turn, name + ': runtime requested an extra model turn');
        turn.observe?.(args.request.body);
        return nativeModelReply(turn);
      }
      nativeCalls.push({ command, args });
      return backend(command, args);
    }, { shouldMockEvents: true });
    try {
      const trace = await api.startAgentRun({ config, userInput: input, history: [], sessionId: null, maxSteps: turns.length + 2, ...options }).promise;
      assert.equal(requests.length, turns.length, name + ': model request count');
      assert.deepEqual(trace.steps.flatMap(step => step.toolCalls.map(call => call.name)), expectedTools, name + ': model tool sequence');
      assert.deepEqual(nativeCalls.map(call => call.command), expectedNative, name + ': native work sequence');
      assert.equal(trace.toolCallCount, expectedTools.length, name + ': tool call count');
      assert.equal(trace.outcome, 'answer', name + ': ' + trace.finalAnswer);
      assert.equal(trace.finalAnswer, expectedAnswer, name + ': final text');
      return { trace, requests, nativeCalls };
    } finally { clearMocks(); }
  };
  const call = (name, arguments_, id = name) => ({ name, arguments: arguments_, id });
  const uploadedModuleInput = '用户上传了以下本地文件，请用工具读取后再分析：\n- D:/fixture/autonomy/fish.ec\n用户补充说明：用这个模块写多线程 POST 案例';
  const selectedHistory = [{ id: 'choice-question', role: 'assistant', content: '请选择实现方式', agentTrace: { ...traceOf([]), outcome: 'needs_input', pendingUserChoice: { question: '请选择实现方式', options: [{ label: '网页_访问' }, { label: '网页_访问_对象' }] } } }];
  for (const scenario of [
    { name: 'ordinary direct answer', input: '说明如何整理一个已有工程', text: '可以先确定入口、依赖和目标，再决定要查看的文件。' },
    { name: 'uploaded module direct answer', input: uploadedModuleInput, text: '这个需求可以按线程池提交任务，再集中等待并收集结果。' },
    { name: 'knowledge intent direct answer', input: '帮我用精易模块写多线程 POST 示例', text: '先将任务封装为子程序，再按并发数量调度。' },
    { name: 'selected implementation direct answer', input: '我选网页_访问_对象', text: '已记录你选择的网页_访问_对象实现。', options: { history: selectedHistory } },
    { name: 'native structured content', input: '返回一个 JSON 对象表示任务状态', text: JSON.stringify({ final_answer: '准备完成', detail: '模型返回的 JSON 内容保持原样' }) },
    { name: 'plain clarification', input: '帮我选择后续开发内容', text: '需要先确认目标平台，你希望生成窗口程序还是命令行程序？' },
    { name: 'read-only syntax explanation', input: '只解释这个不完整的易语言语法示例', text: '这是尚未配对的分支示例：\n```epl\n.版本 2\n如果真 (真)\n调试输出 (1)\n```', options: { mode: 'read-only' } },
    { name: 'code answer without automatic compilation', input: '给出一个最小易语言启动子程序示例', text: '```epl\n' + code + '\n```' },
  ]) await runNativeScenario({ ...scenario, turns: [{ text: scenario.text }] });
  console.log('PASS direct answers, uploads, knowledge intent, choices, native JSON and read-only syntax each finish in one request with unchanged text');

  await runNativeScenario({
    name: 'export map generate compile final', input: '导出工程地图，并按需要回编和编译 ' + autonomyInput,
    turns: [
      { toolCalls: [call('export_efile_to_ecode', { target_path: autonomyInput, output_path: autonomyProject })] },
      { toolCalls: [call('summarize_ecode_project', { ecode_dir: autonomyProject })] },
      { toolCalls: [call('generate_efile_from_ecode', { ecode_dir: autonomyProject, output_path: autonomyOutput })] },
      { toolCalls: [call('compile_efile', { target_path: autonomyOutput })] },
      { text: '工程地图和回编、编译已完成。' },
    ],
    expectedTools: ['export_efile_to_ecode', 'summarize_ecode_project', 'generate_efile_from_ecode', 'compile_efile'],
    expectedNative: ['export_efile_to_ecode', 'summarize_ecode_project_for_agent', 'generate_efile_from_ecode', 'compile_efile'],
  });
  await runNativeScenario({
    name: 'model final after map', input: '查看 ' + autonomyInput + ' 的项目地图',
    turns: [{ toolCalls: [call('export_efile_to_ecode', { target_path: autonomyInput, output_path: autonomyProject })] }, { toolCalls: [call('summarize_ecode_project', { ecode_dir: autonomyProject })] }, { text: '项目有一个入口，地图已整理完成。' }],
    expectedTools: ['export_efile_to_ecode', 'summarize_ecode_project'], expectedNative: ['export_efile_to_ecode', 'summarize_ecode_project_for_agent'],
  });
  console.log('PASS model-selected export/map/generate/compile chain and map-only completion add no analysis or source reads');

  const failedNative = await runNativeScenario({
    name: 'failed tool followed by truthful final', input: '读取缺失文件并说明现状',
    turns: [{ toolCalls: [call('read_file', { file_path: 'D:/fixture/autonomy/missing.txt' })] }, { text: '读取失败：指定文件不存在，因此还没有可分析的内容。', observe: body => assert.match(body.messages.findLast(message => message.role === 'tool').content, /fixture file is missing/) }],
    expectedTools: ['read_file'], expectedNative: ['read_text_file_for_agent'], backend: () => { throw new Error('fixture file is missing'); },
  });
  assert.equal(failedNative.trace.steps[0].toolResults[0].ok, false);
  const readAnalyze = await runNativeScenario({
    name: 'explicit read and analysis', input: '根据需要读取源码并做分析',
    turns: [{ toolCalls: [call('read_file', { file_path: autonomySource })] }, { toolCalls: [call('analyze_ecode_project', { ecode_dir: autonomyProject })] }, { text: '已按模型请求读取源码并完成静态分析。' }],
    expectedTools: ['read_file', 'analyze_ecode_project'], expectedNative: ['read_text_file_for_agent', 'summarize_ecode_project_for_agent', 'read_text_file_for_agent'],
  });
  assert.equal(readAnalyze.trace.steps[1].toolResults[0].content.metrics.analyzed_file_count, 1);

  const parseAnalyzeBuild = await runNativeScenario({
    name: 'parse analyze save build are not replaced', input: '改进 ' + autonomyInput + ' 的启动代码',
    turns: [
      { toolCalls: [call('parse_efile', { target_path: autonomyInput })] },
      { toolCalls: [call('analyze_ecode_project', { ecode_dir: autonomyProject })] },
      { toolCalls: [call('save_text_file', { path: autonomySource, content: code + '\n调试输出 (1)', expected_hash: 'autonomy-source-hash' })] },
      { toolCalls: [call('build_ecode_project', { ecode_dir: autonomyProject, source_output_path: autonomyOutput })] },
      { text: '源码修改和构建已完成。' },
    ],
    expectedTools: ['parse_efile', 'analyze_ecode_project', 'save_text_file', 'build_ecode_project'],
    expectedNative: ['parse_efile', 'summarize_ecode_project_for_agent', 'read_text_file_for_agent', 'write_text_file', 'generate_efile_from_ecode', 'compile_efile'],
  });
  assert.equal(parseAnalyzeBuild.nativeCalls.find(call => call.command === 'write_text_file').args.expectedHash, 'autonomy-source-hash');
  assert.equal(parseAnalyzeBuild.nativeCalls.find(call => call.command === 'generate_efile_from_ecode').args.outputPath, autonomyOutput);
  assert(parseAnalyzeBuild.trace.steps.slice(0, -1).every(step => step.toolResults.every(result => result.ok)));
  console.log('PASS failed-tool final, explicit read/analysis and parse/analyze/save/build preserve model choices without baseline substitution');

  seedSession('timeline-repeat-failure');
  let timelineRequests = 0;
  mockIPC((command, args) => {
    if (command !== 'llm_proxy_stream') assert.fail('Timeline metadata reached native work: ' + command);
    timelineRequests++;
    const prompt = args.request.body.messages.find(message => message.role === 'system').content;
    assert(!prompt.includes('复杂任务用 update_plan'), 'The model must receive one planning policy');
    assert(!prompt.includes('Use update_plan for the existing execution checklist'), 'Goal guidance must not reintroduce a duplicate plan');
    if (timelineRequests > 5) return nativeModelReply({ text: 'UNEXPECTED_EXTRA_TIMELINE_REQUEST' });
    const read = timelineRequests % 2 === 0;
    const parameters = timelineRequests === 3 ? { limit: 12, tree: 'missing-tree' } : { tree: 'missing-tree', limit: 12 };
    return nativeModelReply({ toolCalls: [call(read ? 'timeline_read' : 'timeline_pull', read ? {} : parameters, 'timeline-repeat-' + timelineRequests)] });
  }, { shouldMockEvents: true });
  try {
    const trace = await api.startAgentRun({ config, userInput: '继续修复当前任务并验证结果', history: [], sessionId: 'timeline-repeat-failure' }).promise;
    assert.equal(trace.outcome, 'error'); assert.equal(timelineRequests, 5);
    assert.equal(trace.toolCallCount, 5); assert.equal(trace.steps.flatMap(step => step.toolResults).filter(result => !result.ok).length, 3);
    assert.match(trace.finalAnswer, /timeline_pull.*相同.*失败调用/); assert.match(trace.finalAnswer, /Unknown task tree/);
    const saved = JSON.parse(globalThis.fixtureIdb.get('eaicoding-agent-execution:timeline-repeat-failure'));
    assert.equal(saved.state, 'interrupted'); assert.equal(saved.trace.toolCallCount, 5);
  } finally { clearMocks(); }
  seedSession('timeline-corrected-failure');
  const badTimelineCall = index => ({ toolCalls: [call('timeline_pull', { tree: 'missing-tree', limit: 12 }, 'timeline-corrected-' + index)] });
  const correctedTimeline = await runNativeScenario({
    name: 'Timeline failures reset after concrete metadata progress', input: '继续任务并修正计划参数', options: { sessionId: 'timeline-corrected-failure' },
    turns: [badTimelineCall(1), badTimelineCall(2), { toolCalls: [call('timeline_tree', { action: 'start', title: 'Corrected plan' }, 'timeline-corrected-tree')] }, badTimelineCall(3), badTimelineCall(4), { text: '已保留新计划，记录了无法读取的旧任务树。' }],
    expectedTools: ['timeline_pull', 'timeline_pull', 'timeline_tree', 'timeline_pull', 'timeline_pull'],
  });
  assert.equal(correctedTimeline.trace.steps[2].toolResults[0].ok, true);
  console.log('PASS Timeline repeated errors stop after three identical failures despite interleaved reads, while concrete progress permits later retries');
  seedSession('timeline-steering-recovery');
  let steeredTimelineRequests = 0, timelineSteeringAccepted = false;
  mockIPC((command, args) => {
    if (command !== 'llm_proxy_stream') assert.fail('Timeline steering reached native work: ' + command);
    steeredTimelineRequests++;
    if (steeredTimelineRequests <= 3) return nativeModelReply(badTimelineCall('steer-' + steeredTimelineRequests));
    assert(args.request.body.messages.some(message => message.role === 'user' && message.content.includes('USE_SELECTED_TIMELINE_TREE')), 'Accepted steering must reach the next model request');
    if (steeredTimelineRequests === 4) return nativeModelReply({ toolCalls: [call('timeline_pull', {}, 'timeline-steer-corrected')] });
    return nativeModelReply({ text: '已按新指令使用当前任务树继续。' });
  }, { shouldMockEvents: true });
  try {
    const handle = api.startAgentRun({ config, userInput: '修复现有任务', history: [], sessionId: 'timeline-steering-recovery', onStep: step => {
      if (step.index === 3) timelineSteeringAccepted = handle.steer('USE_SELECTED_TIMELINE_TREE：请省略 tree 并继续当前任务。');
    } });
    const trace = await handle.promise;
    assert.equal(timelineSteeringAccepted, true); assert.equal(steeredTimelineRequests, 5); assert.equal(trace.outcome, 'answer');
    assert.equal(trace.finalAnswer, '已按新指令使用当前任务树继续。');
    assert.equal(trace.steps[3].toolResults[0].ok, true);
    console.log('PASS a user correction accepted during the third failed Timeline call takes precedence and resets its failure streak');
  } finally { clearMocks(); }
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
    let requests = 0;
    const answer = '你好！我是易语言编程助手，可以帮你生成窗口和事件代码，也能查阅精易模块接口。';
    mockIPC((cmd, args) => {
      if (cmd !== 'llm_proxy_stream') assert.fail('social turn reached tool backend: ' + cmd);
      requests++;
      assert.equal(args.request.body.max_tokens, 128000);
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
        return response(main === 1 ? JSON.stringify({ tool_calls: [{ name: 'compile_efile', arguments: { target_path: 'D:/fixture/main.e' } }] }) : '编译通过：D:/fixture/main.exe');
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
      if (moduleRound === 1) return response(JSON.stringify({ tool_calls: [{ id: 'model-module-search', name: 'search_user_modules', arguments: { query: '启动线程' } }] }));
      if (moduleRound === 2) {
        assert(messages.some(message => message.role === 'tool' && message.content.includes(uploadedPath)), 'the model receives its requested module search results');
        return response(JSON.stringify({ tool_calls: [{ name: 'generate_gui_project', arguments: { project: { windows: [] } } }, { name: 'compile_efile', arguments: { target_path: 'D:/fixture/login.e' } }] }));
      }
      return response('窗口已生成并编译通过：D:/fixture/login.exe');
    }
    throw new Error(cmd);
  }, { shouldMockEvents: true });
  const moduleTrace = await api.startAgentRun({ config, userInput: '帮我写多线程窗口', history: [], sessionId: null }).promise;
  assert.equal(moduleTrace.outcome, 'answer', moduleTrace.finalAnswer);
  assert.equal(moduleRound, 3);
  assert.deepEqual(moduleTrace.steps.flatMap(step => step.toolCalls.map(call => call.name)), ['search_user_modules', 'generate_gui_project', 'compile_efile']);
  assert.equal(moduleTrace.steps[0].toolCalls[0].name, 'search_user_modules');
  assert(!moduleTrace.steps.some(s => s.toolCalls.some(c => c.name === 'search_jingyi_module')));
  api.useSettingsStore.setState({ userModules: [] });
  clearMocks();
  console.log('PASS indexing lexical search, model-requested user-library lookup and dependency propagation');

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
      assert(body.messages[0].content.startsWith('你是 易语言 AI Coding Agent'), 'tool continuation uses the main model loop');
      assert(!/最多 (?:12|20|32|64|Infinity) (?:步|轮)/.test(body.messages[0].content));
      assert(body.tools.some(tool => tool.function.name === 'build_ecode_project'));
      rounds++;
      if (rounds === 1) return response(JSON.stringify({ tool_calls: [{ name: 'generate_gui_project', arguments: { project: { windows: [] } } }] }));
      if (rounds < mutations) return response(JSON.stringify({ tool_calls: [{ name: 'read_file', arguments: { file_path: projectDir + '/metadata-' + rounds + '.json' } }] }));
      if (rounds === mutations) return response(JSON.stringify({ tool_calls: [{ name: 'save_text_file', arguments: { path: sourcePath, content: code } }] }));
      if (rounds === mutations + 1) {
        assert(body.messages.at(-1).content.includes(sourcePath), 'the next model turn receives the actual write result');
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
  console.log('PASS the model can choose tools beyond 12/20/32/64 turns and finish after its requested build');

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
  assert.equal(premature.outcome, 'answer', premature.finalAnswer); assert.equal(prematureRounds, 2);
  assert.equal(premature.finalAnswer, '已经完成，可以使用了。');
  assert.deepEqual(premature.steps.flatMap(step => step.toolCalls.map(call => call.name)), ['generate_gui_project']);
  clearMocks();
  console.log('PASS a model final answer ends after generation without runtime build or verification requests');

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
      assert.equal(assistant.length, 0, 'the first model turn has no fabricated tool call history');
      return messagesResponse(1, [{ id: 'thinking-plan', name: 'update_plan', arguments: { items: [{ title: '生成并编译窗口', status: 'in_progress' }] } }]);
    }
    if (thinkingRounds === 2) return messagesResponse(2, [
      { id: 'thinking-gui', name: 'generate_gui_project', arguments: { project: { windows: [] }, module_paths: [uploadedPath] } },
      { id: 'thinking-compile', name: 'compile_efile', arguments: { target_path: 'D:/fixture/thinking.e', module_paths: [uploadedPath] } },
    ]);
    assert.equal(thinkingRounds, 3);
    return messagesResponse(3, [], '窗口已生成并编译通过：D:/fixture/thinking.exe');
  }, { shouldMockEvents: true });
  const thinkingTrace = await api.startAgentRun({ config: officialConfig, userInput: '帮我写多线程窗口', history: [], sessionId: null }).promise;
  assert.equal(thinkingTrace.outcome, 'answer', thinkingTrace.finalAnswer);
  assert.equal(thinkingRounds, 3);
  assert.deepEqual(thinkingTrace.steps.flatMap(step => step.toolCalls.map(call => call.name)), ['update_plan', 'generate_gui_project', 'compile_efile']);
  api.useSettingsStore.setState({ userModules: [] });
  clearMocks();
  const persisted = JSON.parse(JSON.stringify(thinkingTrace));
  const oldThinkingMessage = { id: 'old-thinking', role: 'assistant', content: persisted.finalAnswer, reasoningContent: '', agentTrace: persisted };
  const recoveredHistory = api.shapeHistoryForLLM([oldThinkingMessage, { id: 'new-1', role: 'assistant', content: '后续答复一' }, { id: 'new-2', role: 'assistant', content: '后续答复二' }]);
  const recovered = recoveredHistory.find(message => message.role === 'assistant' && message.content === persisted.finalAnswer);
  assert.equal(recoveredHistory.filter(message => message.role === 'assistant' && message.toolCalls?.length).length, 2, 'archived history restores both signed native tool rounds');
  assert.equal(recovered.reasoningContent, '思考 3：依据工具结果继续。', 'older summarized replies recover durable reasoning from saved trace');
  assert.deepEqual(recovered.providerMessage, persisted.steps.at(-1).providerMessage);
  console.log('PASS official thinking: model-selected native tools, explicit module dependencies, compilation and persisted older-history recovery');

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
  mockIPC(cmd => { if (cmd === 'llm_proxy_stream') return response(++repeats <= 4 ? repeatedPlan : '步骤已确认。'); throw new Error(cmd); }, { shouldMockEvents: true });
  const stalled = await api.startAgentRun({ config, userInput: '整理步骤', history: [], sessionId: null }).promise;
  assert.equal(stalled.outcome, 'answer', stalled.finalAnswer); assert.equal(repeats, 5);
  assert.equal(stalled.toolCallCount, 4); assert.equal(stalled.finalAnswer, '步骤已确认。');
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
  const businessChoice = { question: '请选择目标平台', required_information: true, options: [{ label: '桌面程序', value: 'desktop' }, { label: '命令行程序', value: 'console' }] };
  for (const supplyChoiceDuringTool of [false, true]) {
    let choiceHandle, requests = 0, steeringAccepted = false;
    const chosenAnswer = '已按你的选择继续：目标平台为桌面程序。';
    mockIPC((command, args) => {
      if (command !== 'llm_proxy_stream') assert.fail('user-choice handling reached a native backend: ' + command);
      requests++;
      if (requests === 1) return nativeModelReply({ toolCalls: [call('ask_user_choice', businessChoice, 'business-choice')] });
      assert.equal(requests, 2, 'a selected choice must finish on the next model response');
      assert(args.request.body.messages.some(message => message.role === 'user' && message.content.includes('我选择桌面程序')));
      return nativeModelReply({ text: chosenAnswer });
    }, { shouldMockEvents: true });
    choiceHandle = api.startAgentRun({ config, userInput: '帮我实现一个程序，请先确认目标平台', history: [], sessionId: null, maxSteps: 4, allowDialog: false,
      onStep: step => {
        if (supplyChoiceDuringTool && !steeringAccepted && step.toolResults.some(result => result.toolName === 'ask_user_choice' && result.content?.needs_user_choice)) {
          steeringAccepted = choiceHandle.steer('我选择桌面程序');
          assert(steeringAccepted, 'a choice supplied after tool execution must be accepted');
        }
      },
    });
    const choiceTrace = await choiceHandle.promise;
    assert.equal(requests, supplyChoiceDuringTool ? 2 : 1);
    assert.equal(choiceTrace.toolCallCount, 1);
    assert.deepEqual(choiceTrace.steps.flatMap(step => step.toolCalls.map(call => call.name)), ['ask_user_choice']);
    assert.equal(choiceTrace.steps[0].toolResults[0].content.needs_user_choice, true);
    assert.equal(choiceTrace.outcome, supplyChoiceDuringTool ? 'answer' : 'needs_input', choiceTrace.finalAnswer);
    assert.equal(choiceTrace.finalAnswer, supplyChoiceDuringTool ? chosenAnswer : businessChoice.question);
    assert.equal(choiceTrace.pendingUserChoice?.question, supplyChoiceDuringTool ? undefined : businessChoice.question);
    clearMocks();
  }
  console.log('PASS explicit essential choice pauses; a choice supplied during tool completion preserves the next model final');
  console.log('PASS repeated model-chosen tools, plan/read-only enforcement and autonomous technical selection');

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
      const checkpoint = JSON.parse(globalThis.fixtureIdb.get('eaicoding-agent-execution:' + rawScope));
      const journalResult = checkpoint.journal['archive-long'].result;
      assert.equal(journalResult.outputRef.ref, archivedReference.ref);
      assert.equal(journalResult.content.output_ref.ref, archivedReference.ref);
      assert(!JSON.stringify(journalResult).includes(rawMarker), 'durable journal keeps the reference and bounded excerpt, not the original bulk output');
      assert(!JSON.stringify(checkpoint.trace).includes(rawMarker), 'persisted trace keeps only the bounded excerpt');
      assert(!JSON.stringify(checkpoint.conversation).includes(rawMarker), 'model conversation omits the archived middle');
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

  const quickBackoff = { initialDelayMs: 1, maxDelayMs: 2, jitterRatio: 0 };
  for (const route of ['legacy', 'sdk', 'native']) {
    const routeConfig = route === 'legacy' ? config : { ...config, provider: 'fixture', profileId: 'fixture-route', ...(route === 'native' ? { protocol: 'pi-ai' } : {}) };
    for (const scenario of ['all-errors', 'normal-budget', 'disabled', 'cancel-always']) {
      let attempts = 0, handle; const statuses = [], requests = [];
      const codes = [400, 401, 402, 403, 413, 418, 503];
      mockIPC(async (cmd, args) => {
        if (cmd === 'cancel_agent_task') return null;
        if (cmd !== (route === 'native' ? 'model_runtime_run' : 'llm_proxy_stream')) throw new Error(cmd);
        attempts++; requests.push(JSON.stringify(route === 'native' ? args.input.context : args.request.body.messages));
        const status = scenario === 'all-errors' ? codes[attempts - 1] ?? 200 : scenario === 'cancel-always' ? 403 : 503;
        if (route === 'native') {
          if (status !== 200) return { failure: { message: 'fixture request rejected', status, providerRetryAfterMs: 1 } };
          await emit('model-runtime-event', { requestId: args.requestId, event: { type: 'text_delta', delta: 'Configured recovery.' } });
          await emit('model-runtime-event', { requestId: args.requestId, event: { type: 'done', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Configured recovery.' }] } } });
          return { completed: true };
        }
        await emit('llm-proxy-stream-start', { requestId: args.request.requestId, status, statusText: 'Fixture', headers: { 'retry-after-ms': '1', 'content-type': 'application/json' } });
        if (status !== 200) return { status, statusText: 'Fixture', text: JSON.stringify({ error: { message: 'fixture request rejected' } }) };
        const answer = sse([{ choices: [{ delta: { content: 'Configured recovery.' }, finish_reason: 'stop' }] }]);
        await emit('llm-proxy-stream-chunk', { requestId: args.request.requestId, text: answer.text });
        return answer;
      }, { shouldMockEvents: true });
      const mockInvoke = window.__TAURI_INTERNALS__.invoke;
      window.__TAURI_INTERNALS__.invoke = (cmd, args, options) => mockInvoke(cmd, cmd === 'plugin:event|unlisten' ? { ...args, id: args.eventId } : args, options);
      const retryPolicy = scenario === 'all-errors' || scenario === 'cancel-always' ? { mode: 'always', backoff: quickBackoff } : { mode: 'normal', maxRetries: scenario === 'disabled' ? 0 : 2, backoff: quickBackoff };
      handle = api.startAgentRun({ config: { ...routeConfig, retryPolicy }, userInput: '你好', history: [], sessionId: null, signal: AbortSignal.timeout(5000), onStatus: status => { statuses.push(status); if (scenario === 'cancel-always' && status.includes('重试中')) queueMicrotask(() => handle.abort()); } });
      const trace = await handle.promise;
      assert.equal(attempts, scenario === 'all-errors' ? 8 : scenario === 'normal-budget' ? 3 : 1, route + '/' + scenario);
      assert.equal(trace.outcome, scenario === 'all-errors' ? 'answer' : scenario === 'cancel-always' ? 'aborted' : 'error', trace.finalAnswer);
      assert.equal(new Set(requests).size, 1, 'a failed request cannot append an incomplete assistant turn');
      if (scenario === 'all-errors') { assert.equal(trace.finalAnswer, 'Configured recovery.'); assert(statuses.includes('重试中（7/∞）')); }
      if (scenario === 'normal-budget') assert(statuses.includes('重试中（2/2）'));
      if (scenario === 'disabled') assert(!statuses.some(status => status.includes('重试中')));
      clearMocks();
    }
  }
  console.log('PASS provider normal/always policies cover every HTTP error beyond five retries, configurable limits and cancellation across legacy, SDK and native routes');

  // These fixtures enter the real SDK/native adapters; no provider or fold helper is replaced.
  const turnChainHistory = count => [
    { id: 'turn-chain-user', role: 'user', contextOrigin: 'user', content: 'Read the fixture source files.', timestamp: 1 },
    ...Array.from({ length: count }, (_, index) => {
      const id = 'turn-chain-call-' + index;
      const toolCall = { id, name: 'read_file', arguments: { file_path: 'D:/fixture/turn-chain/source-' + index + '.txt' } };
      const text = 'turn-chain-step-' + index;
      return [
        { id: 'turn-chain-assistant-' + index, role: 'assistant', content: text, toolCalls: [toolCall], timestamp: index + 2,
          providerMessage: { role: 'assistant', content: [{ type: 'text', text }, { type: 'toolCall', ...toolCall }], api: 'openai-completions', provider: 'fixture', model: config.model, stopReason: 'toolUse', timestamp: index + 2,
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } },
        { id: 'turn-chain-result-' + index, role: 'tool', toolCallId: id, toolName: 'read_file', content: JSON.stringify({ ok: true, content: 'turn-chain-result-' + index }), timestamp: index + 2 },
      ];
    }).flat(),
  ];
  const turnLimitScenario = async ({ route, name, history = turnChainHistory(4), errors = ['session_turn_limit_exceeded'], enabled = true, always = false, partial, cancel = false, contextWindow = 1_000_000 }) => {
    const requests = [], statuses = [], tokens = [], reasoning = [];
    const before = JSON.stringify(history);
    let handle;
    mockIPC(async (cmd, args) => {
      if (cmd === 'cancel_agent_task') return null;
      if (cmd !== (route === 'native' ? 'model_runtime_run' : 'llm_proxy_stream')) throw new Error('unexpected turn-limit fixture work: ' + cmd);
      requests.push(structuredClone(route === 'native' ? args.input.context.messages : args.request.body.messages));
      const failure = errors[requests.length - 1];
      const errorFacts = typeof failure === 'string' ? { message: failure } : failure;
      if (route === 'native') {
        if (partial && requests.length === 1) await emit('model-runtime-event', { requestId: args.requestId, event: { type: partial === 'text' ? 'text_delta' : 'thinking_delta', delta: 'DELIVERED_' + partial } });
        if (cancel) handle.abort();
        if (failure) return { failure: { status: 400, ...errorFacts } };
        await emit('model-runtime-event', { requestId: args.requestId, event: { type: 'text_delta', delta: 'Turn limit recovered.' } });
        await emit('model-runtime-event', { requestId: args.requestId, event: { type: 'done', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Turn limit recovered.' }] } } });
        return { completed: true };
      }
      const requestId = args.request.requestId;
      await emit('llm-proxy-stream-start', { requestId, status: failure ? 400 : 200, statusText: 'Fixture', headers: { 'content-type': failure ? 'application/json' : 'text/event-stream' } });
      if (cancel) handle.abort();
      if (failure) return { status: 400, statusText: 'Fixture', text: JSON.stringify({ error: errorFacts }) };
      const answer = sse([{ choices: [{ index: 0, delta: { content: 'Turn limit recovered.' }, finish_reason: 'stop' }] }]);
      await emit('llm-proxy-stream-chunk', { requestId, text: answer.text });
      return answer;
    }, { shouldMockEvents: true });
    const mockInvoke = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = (cmd, args, options) => mockInvoke(cmd, cmd === 'plugin:event|unlisten' ? { ...args, id: args.eventId } : args, options);
    try {
      handle = api.startAgentRun({ config: { ...config, provider: 'fixture', profileId: 'fixture-route', ...(route === 'native' ? { protocol: 'pi-ai' } : {}), contextWindow, maxTokens: 128_000, foldHistoryForTurnLimit: enabled, retryPolicy: { mode: always ? 'always' : 'normal', maxRetries: 0, backoff: quickBackoff } },
        mode: 'read-only', userInput: 'Inspect the retained fixture observations.', history, sessionId: null, signal: AbortSignal.timeout(5000),
        onStatus: status => statuses.push(status), onAssistantToken: token => tokens.push(token), onReasoningToken: token => reasoning.push(token) });
      const trace = await handle.promise;
      assert.equal(JSON.stringify(history), before, name + ': provider recovery must not rewrite original history');
      assert(!trace.replacementHistory?.some(message => message.id.startsWith('__turn_fold_archive__:')), name + ': archive must stay out of durable history');
      if (trace.outcome === 'answer') assert.equal(trace.finalAnswer, 'Turn limit recovered.', name);
      return { trace, requests, statuses, tokens, reasoning };
    } finally { clearMocks(); }
  };
  const assistantCount = messages => messages.filter(message => message.role === 'assistant').length;
  for (const route of ['sdk', 'native']) {
    const foldedChain = await turnLimitScenario({ route, name: 'one-user SDK tool history', history: turnChainHistory(100), errors: [] });
    assert.equal(foldedChain.trace.outcome, 'answer', foldedChain.trace.finalAnswer);
    assert.equal(foldedChain.requests.length, 1);
    assert.equal(assistantCount(foldedChain.requests[0]), 12, route + ': keep a complete twelve-turn tail of the single-user tool chain');
    assert(JSON.stringify(foldedChain.requests[0]).includes('[Archived conversation:'));
    assert(JSON.stringify(foldedChain.requests[0]).includes('turn-chain-result-0'));
    const retainedCalls = foldedChain.requests[0].filter(message => message.role === 'assistant').flatMap(message => message.tool_calls?.map(call => call.id) ?? message.content.filter(part => part.type === 'toolCall').map(part => part.id));
    const retainedResults = foldedChain.requests[0].filter(message => message.role === 'tool' || message.role === 'toolResult').map(message => message.tool_call_id ?? message.toolCallId);
    assert.equal(retainedCalls.length, 12); assert.deepEqual(retainedResults, retainedCalls, route + ': no orphaned tool calls or results');
    for (const message of ['session_turn_limit_exceeded', 'reached 96 model turns', '已回复96轮', 'turn limit exceeded']) {
      const recovered = await turnLimitScenario({ route, name: 'below proactive threshold: ' + message, errors: [message] });
      assert.equal(recovered.trace.outcome, 'answer', route + '/' + message + ': ' + recovered.trace.finalAnswer);
      assert.equal(recovered.requests.length, 2, route + '/' + message);
      assert.deepEqual(recovered.requests.map(assistantCount), [4, 0]);
      assert(JSON.stringify(recovered.requests[1]).includes('[Archived conversation:'));
      assert(JSON.stringify(recovered.requests[1]).includes('turn-chain-result-3'));
    }
    const codeOnly = await turnLimitScenario({ route, name: 'structured provider error code', errors: [{ code: 'session_turn_limit_exceeded', message: 'Limit reached' }] });
    assert.equal(codeOnly.trace.outcome, 'answer', route + ': ' + codeOnly.trace.finalAnswer);
    assert.equal(codeOnly.requests.length, 2); assert.deepEqual(codeOnly.requests.map(assistantCount), [4, 0]);
    const proactiveRecovery = await turnLimitScenario({ route, name: 'proactive fold then upstream limit', history: turnChainHistory(100) });
    assert.equal(proactiveRecovery.trace.outcome, 'answer', proactiveRecovery.trace.finalAnswer);
    assert.equal(proactiveRecovery.requests.length, 2);
    assert.deepEqual(proactiveRecovery.requests.map(assistantCount), [12, 0], route + ': retry must force beyond the proactive tail');
    const repeated = await turnLimitScenario({ route, name: 'always policy still bounded', always: true, errors: ['session_turn_limit_exceeded', 'session_turn_limit_exceeded'] });
    assert.equal(repeated.trace.outcome, 'error', repeated.trace.finalAnswer);
    assert.equal(repeated.requests.length, 2, route + ': even always policy must stop after one forced recovery');
    assert.deepEqual(repeated.requests.map(assistantCount), [4, 0]);
    const disabledRetry = await turnLimitScenario({ route, name: 'disabled folding preserves always retries', enabled: false, always: true });
    assert.equal(disabledRetry.trace.outcome, 'answer', disabledRetry.trace.finalAnswer);
    assert.equal(disabledRetry.requests.length, 2); assert.deepEqual(disabledRetry.requests.map(assistantCount), [4, 4]);
    assert(disabledRetry.requests.every(messages => !JSON.stringify(messages).includes('[Archived conversation:')));
    assert(!disabledRetry.statuses.some(status => /轮数兼容|正在重新整理历史/.test(status)), route + ': disabled folding must leave provider retry policy intact');
    for (const scenario of [
      { name: 'disabled', enabled: false },
      { name: 'unrelated 400', errors: ['invalid request: unsupported temperature'] },
      { name: 'already zero assistant turns', history: [], always: true },
      { name: 'incomplete tool group', history: turnChainHistory(4).filter(message => message.id !== 'turn-chain-result-0'), always: true },
      // Compact SDK replay text fits; the readable public history archive does not.
      { name: 'archive exceeds budget', contextWindow: 64_000, always: true, history: turnChainHistory(4).map(message => message.role === 'assistant' ? { ...message, content: 'x'.repeat(80_000) } : message) },
      { name: 'cancelled', cancel: true, always: true },
    ]) {
      const stopped = await turnLimitScenario({ route, ...scenario });
      assert.equal(stopped.requests.length, 1, route + '/' + scenario.name + ': must not replay a failed request');
      assert.equal(stopped.trace.outcome, scenario.cancel ? 'aborted' : 'error', stopped.trace.finalAnswer);
      if (scenario.name === 'archive exceeds budget') assert(stopped.statuses.some(status => status.includes('上下文预算')), route + ': must actually reach the folded request budget check');
    }
    // Native events deliver these callbacks before the structured request failure.
    // The SDK rejects the 400 envelope before exposing deltas, so it is not a delivery fixture.
    if (route === 'native') for (const partial of ['text', 'thinking']) {
      const stopped = await turnLimitScenario({ route, name: 'already delivered ' + partial, partial });
      assert.equal(stopped.requests.length, 1, partial + ': delivered output must prevent forced replay');
      assert.equal(stopped.trace.outcome, 'error', stopped.trace.finalAnswer);
      assert.equal((partial === 'text' ? stopped.tokens : stopped.reasoning).join(''), 'DELIVERED_' + partial);
    }
  }
  console.log('PASS real SDK/native turn-limit requests: one-user replay history, proactive and forced folds, bounded always recovery, disabled/unrelated errors, incomplete tools, delivered output and cancellation');

  let allLimitAttempts = 0;
  mockIPC(cmd => {
    if (cmd !== 'llm_proxy_stream') throw new Error(cmd);
    return ++allLimitAttempts <= 4 ? { status: 200, statusText: 'OK', text: JSON.stringify(truncatedPayload) } : response('Recovered after repeated output limits.');
  }, { shouldMockEvents: true });
  const allLimit = await api.startAgentRun({ config: { ...config, retryPolicy: { mode: 'always', backoff: quickBackoff } }, userInput: '你好', history: [], sessionId: null, signal: AbortSignal.timeout(5000) }).promise;
  assert.equal(allLimitAttempts, 5); assert.equal(allLimit.outcome, 'answer'); assert.equal(allLimit.toolCallCount, 0);
  assert.equal(allLimit.finalAnswer, 'Recovered after repeated output limits.'); clearMocks();

  let allToolRequests = 0, allToolReads = 0, allToolWrites = 0;
  mockIPC((cmd, args) => {
    if (cmd === 'read_text_file_for_agent') { allToolReads++; return { path: args.filePath, content: 'source', truncated: false }; }
    if (cmd === 'write_text_file') { allToolWrites++; throw new Error('incomplete tools must not execute'); }
    if (cmd !== 'llm_proxy_stream') throw new Error(cmd);
    allToolRequests++;
    if (allToolRequests === 1) return response(JSON.stringify({ tool_calls: [{ id: 'prior-read', name: 'read_file', arguments: { file_path: 'D:/fixture/source.txt' } }] }));
    assert.equal(args.request.body.messages.filter(message => message.role === 'tool').length, 1);
    assert(!JSON.stringify(args.request.body.messages).includes('FAILED_ATTEMPT_PREFIX'));
    if (allToolRequests === 2) return { status: 200, statusText: 'OK', text: 'data: ' + JSON.stringify({ choices: [{ delta: { content: 'FAILED_ATTEMPT_PREFIX', tool_calls: [{ index: 0, id: 'unsafe-write', function: { name: 'save_text_file', arguments: JSON.stringify({ path: 'D:/fixture/no.txt', content: 'bad' }) } }] }, finish_reason: null }] }) + String.fromCharCode(10, 10) };
    return response('Recovered without replay.');
  }, { shouldMockEvents: true });
  const allTools = await api.startAgentRun({ config: { ...config, retryPolicy: { mode: 'always', backoff: quickBackoff } }, userInput: '读取源码并分析', history: [], sessionId: null, signal: AbortSignal.timeout(5000) }).promise;
  assert.equal(allTools.outcome, 'answer', allTools.finalAnswer); assert.equal(allToolRequests, 3); assert.equal(allToolReads, 1); assert.equal(allToolWrites, 0);
  assert.equal(allTools.toolCallCount, 1); clearMocks();
  console.log('PASS always policy falls back after output recovery, discards partial streamed tools and preserves already completed work');

  const imageData = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
  const image = await api.saveNormalizedImage({ bytes: imageData, width: 1, height: 1, name: 'fixture.png' });
  const imageConfig = { ...config, inputModalities: ['text', 'image'] };
  const historyWithImage = [{ id: 'image-history-user', role: 'user', contextOrigin: 'user', content: 'Earlier diagram', images: [image], timestamp: 1 }];
  assert.deepEqual(api.shapeHistoryForLLM(historyWithImage)[0].images, [image]);
  const foldWithImage = foldHistory.map((message, i) => i === 0 ? { ...message, images: [image] } : message);
  const foldedImageHistory = api.foldHistoryForTurnLimit(foldWithImage, { maxAssistantTurns: 90, keepRecentAssistantTurns: 12 });
  assert.equal(foldedImageHistory.folded, true);
  const archivedImages = foldedImageHistory.messages.filter(message => message.id.startsWith('__turn_fold_archive__:')).flatMap(message => message.images ?? []);
  assert.equal(archivedImages.length, 1); assert.strictEqual(archivedImages[0], image, 'folding must preserve the original image reference on its archive');
  assert.strictEqual(foldWithImage[0].images[0], image, 'image projection must not rewrite original history');
  for (const history of [[], historyWithImage, foldWithImage]) {
    let requests = 0;
    mockIPC(async (cmd, args) => {
      if (cmd !== 'llm_proxy_stream') throw new Error(cmd); requests++;
      const images = args.request.body.messages.filter(message => Array.isArray(message.content)).flatMap(message => message.content).filter(part => part.type === 'image_url');
      assert.equal(images.length, history.filter(message => message.images?.length).length + 1);
      assert(images.every(part => part.image_url.url.endsWith(Buffer.from(imageData).toString('base64'))));
      if (history === foldWithImage) {
        assert.equal(args.request.body.messages.filter(message => message.role === 'assistant').length, 12);
        assert(JSON.stringify(args.request.body.messages).includes('[Archived conversation:'));
      }
      if (requests === 1) return { status: 503, statusText: 'Busy', headers: { 'retry-after-ms': '1' }, text: '<html>busy</html>' };
      return response('Inspected the diagram.');
    }, { shouldMockEvents: true });
    const scope = history === foldWithImage ? 'image-folded-fixture' : history.length ? 'image-history-fixture' : 'image-new-fixture'; seedSession(scope);
    const trace = await api.startAgentRun({ config: { ...imageConfig, contextWindow: 1_000_000, maxTokens: 128_000, foldHistoryForTurnLimit: true }, userInput: 'Inspect the attached diagram.', userImages: [image], history, sessionId: scope, mode: 'read-only' }).promise;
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
