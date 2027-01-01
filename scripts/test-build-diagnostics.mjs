import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempRoot = path.join(root, '.tmp', 'build-diagnostics');
await mkdir(tempRoot, { recursive: true });
const temp = await mkdtemp(path.join(tempRoot, 'fixture-'));
const digest = value => createHash('sha256').update(value).digest('hex');
const diagnostic = {
  severity: 'error', message: '变量指定格式错误', raw: '错误(10031): 变量指定格式错误',
  file: 'D:/project.e', line: 42, column: 3, assembly: '启动窗口', subprogram: '按钮_被单击', code: '10031',
};
const context = { sessionId: null, userInput: 'compile fixture', allowDialog: false, permissionMode: 'danger-full-access' };
const originalFetch = globalThis.fetch;
let tools, workflow;

async function bundleTools() {
  const outfile = path.join(temp, 'tools.mjs');
  await build({
    stdin: { contents: "export { TOOL_REGISTRY, executeTool } from './services/agent/tools'; export { validateToolArguments } from './services/agent/tool-schema';", resolveDir: path.join(root, 'src'), loader: 'ts' },
    absWorkingDir: root, outfile, bundle: true, platform: 'node', format: 'esm', target: 'node22',
    external: ['@tauri-apps/api/*', '@huggingface/transformers', 'onnxruntime-node'],
    plugins: [{ name: 'diagnostics-tools-isolation', setup(builder) {
      builder.onResolve({ filter: /^@\/stores\/(chat|settings)$/ }, args => ({ path: args.path, namespace: 'store-fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'store-fixture' }, args => ({ contents: args.path.endsWith('/settings')
        ? 'export const useSettingsStore={getState:()=>({easyLanguageGenerateDir:"",easyLanguageCompileDir:"",userModules:[]})};'
        : 'export const useChatStore={getState:()=>({})};', loader: 'js' }));
      builder.onResolve({ filter: /^idb-keyval$/ }, () => ({ path: 'idb', namespace: 'idb-fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'idb-fixture' }, () => ({ contents: 'export const createStore=()=>new Map(); export const get=async()=>null; export const set=async()=>{}; export const del=async()=>{}; export const keys=async()=>[]; export const delMany=async()=>{}; export const update=async()=>{};', loader: 'js' }));
    } }],
  });
  tools = await import(pathToFileURL(outfile).href);
}

async function bundleWorkflow() {
  const outfile = path.join(temp, 'workflow.mjs');
  await build({
    stdin: { contents: "export { finishProjectClosedLoopWorkflow } from './services/agent/closed-loop-workflow';", resolveDir: path.join(root, 'src'), loader: 'ts' },
    absWorkingDir: root, outfile, bundle: true, platform: 'node', format: 'esm', target: 'node22',
    external: ['@tauri-apps/api/*'],
    plugins: [{ name: 'diagnostics-workflow-isolation', setup(builder) {
      builder.onResolve({ filter: /^@\/stores\/settings$/ }, () => ({ path: 'settings', namespace: 'workflow-fixture' }));
      builder.onResolve({ filter: /^@\/services\/permissions$/ }, () => ({ path: 'permissions', namespace: 'workflow-fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'workflow-fixture' }, args => ({ contents: args.path === 'settings'
        ? 'export const useSettingsStore={getState:()=>({easyLanguageGenerateDir:"",easyLanguageCompileDir:""})};'
        : 'export const withAgentPermission=args=>args;', loader: 'js' }));
      builder.onResolve({ filter: /^idb-keyval$/ }, () => ({ path: 'idb', namespace: 'workflow-idb-fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'workflow-idb-fixture' }, () => ({ contents: 'export const createStore=()=>new Map(); export const get=async()=>null; export const set=async()=>{}; export const del=async()=>{}; export const keys=async()=>[]; export const delMany=async()=>{}; export const update=async()=>{};', loader: 'js' }));
      builder.onResolve({ filter: /^@\// }, args => ({ path: path.join(root, 'src', args.path.slice(2) + '.ts') }));
    } }],
  });
  workflow = await import(pathToFileURL(outfile).href);
}

let toolSequence = 0;
const runTool = async (name, args) => {
  const entry = tools.TOOL_REGISTRY[name];
  assert(entry, `Missing production tool ${name}`);
  tools.validateToolArguments(entry.definition, args);
  const result = await tools.executeTool(name, `diagnostics-${++toolSequence}`, args, context);
  assert.equal(result.ok, true, result.error);
  return result.content;
};
function mockCompile(reply) {
  const calls = [];
  mockIPC((command, args) => {
    calls.push({ command, args });
    if (command === 'compile_efile') return typeof reply === 'function' ? reply(calls.filter(call => call.command === command).length, args) : reply;
    if (command === 'generate_efile_from_code') return { success: true, output_path: args.outputPath || 'D:/generated.e', stdout: '', stderr: '' };
    if (command === 'generate_efile_from_ecode') return { success: true, output_path: args.outputPath || 'D:/generated.e', stdout: '', stderr: '' };
    if (command === 'export_efile_to_ecode') return { success: true, ecode_dir: 'D:/fixture/project.ecode', output_path: null, stdout: '', stderr: '', files: [] };
    throw new Error('Unexpected IPC ' + command);
  }, { shouldMockEvents: true });
  return calls;
}

function workflowFixture() {
  const ecodeDir = 'D:/fixture/project.ecode';
  const workflowId = 'diagnostics_workflow';
  const statePath = `${ecodeDir}/.eagent/closed-loop/${workflowId}.state.json`;
  const snapshotPath = `${ecodeDir}/.eagent/closed-loop/${workflowId}.snapshot.json`;
  const source = `${ecodeDir}/src/main.txt`;
  const changedText = '.版本 2\n.程序集 启动窗口\n.子程序 按钮_被单击\n返回 ()\n';
  const rawSnapshot = {
    version: 1, workflow_id: workflowId, project_dir: ecodeDir, root_hash: digest('root'),
    file_count: 1, total_bytes: 64, complete: true,
    files: [{ relative_path: 'src/main.txt', absolute_path: source, bytes: 64, hash: digest('source') }],
  };
  const state = { workflowId, createdAt: 1, updatedAt: 1, goal: 'diagnostics', ecodeDir, snapshotPath, statePath,
    modulePaths: [], staticLink: true, includeModules: false, maxFiles: 500 };
  const values = new Map([[statePath.toLowerCase(), JSON.stringify(state)]]);
  const calls = [];
  mockIPC((command, args = {}) => {
    calls.push({ command, args });
    if (command === 'read_text_file_for_agent') {
      const content = values.get(String(args.filePath).toLowerCase());
      if (content === undefined) throw new Error('not_found:' + args.filePath);
      return { path: args.filePath, content, encoding: 'UTF-8', bytes: Buffer.byteLength(content), code_hash: digest(content), truncated: false };
    }
    if (command === 'diff_project_snapshot') return { snapshot: rawSnapshot, changes: [{
      path: source, relative_path: 'src/main.txt', change_kind: 'modified', before_hash: digest('before'), after_hash: digest('after'),
      before_bytes: 40, after_bytes: Buffer.byteLength(changedText), before_text: changedText, after_text: changedText,
    }] };
    if (command === 'generate_efile_from_ecode') return { success: true, output_path: 'D:/fixture/generated.e', stdout: '', stderr: '' };
    if (command === 'compile_efile') return {
      success: false,
      source_path: args.sourcePath,
      input_sha256: digest('workflow source'),
      output_path: null,
      stdout: 'compile failed',
      stderr: diagnostic.raw,
      diagnostics: [diagnostic],
    };
    if (command === 'write_text_file') {
      const old = values.get(String(args.filePath).toLowerCase());
      assert.equal(args.expectedHash, old === undefined ? null : digest(old));
      values.set(String(args.filePath).toLowerCase(), args.content);
      return { path: args.filePath, bytes: Buffer.byteLength(args.content) };
    }
    if (command === 'cancel_agent_task') return;
    throw new Error('Unexpected workflow IPC ' + command);
  }, { shouldMockEvents: true });
  return { ecodeDir, workflowId, statePath, snapshotPath, source, values, calls };
}

try {
  globalThis.window = globalThis;
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  globalThis.fetch = async () => { throw new Error('Diagnostics tests must not access the network'); };
  await bundleTools();
  await bundleWorkflow();

  const sourceSha256 = digest('compiled source');
  const outputSha256 = digest('compiled executable');
  const directWarning = { ...diagnostic, severity: 'warning', message: 'warning', code: '20001' };
  mockCompile({ success: true, source_path: 'D:/fixture/input.e', input_sha256: sourceSha256,
    output_path: 'D:/fixture/input.exe', output_sha256: outputSha256, stdout: '', stderr: '', diagnostics: [directWarning] });
  const direct = await runTool('compile_efile', { target_path: 'D:/fixture/input.e' });
  assert.equal(direct.source_path, 'D:/fixture/input.e');
  assert.equal(direct.input_sha256, sourceSha256);
  assert.equal(direct.output_sha256, outputSha256);
  assert.deepEqual(direct.diagnostics, [directWarning], 'compile_efile must preserve native diagnostics');

  const projectModule = 'D:/fixture/project.ecode/ecom/utility.ec';
  const projectCalls = mockCompile({ success: true, source_path: 'D:/fixture/project.e', input_sha256: sourceSha256,
    output_path: 'D:/fixture/project.exe', output_sha256: outputSha256, stdout: '', stderr: '', diagnostics: [] });
  const project = await runTool('build_ecode_project', {
    ecode_dir: 'D:/fixture/project.ecode', source_output_path: 'D:/fixture/project.e', module_paths: [projectModule],
  });
  assert.equal(project.source_path, 'D:/fixture/project.e');
  assert.equal(project.output_path, 'D:/fixture/project.exe');
  assert.deepEqual(project.compiled, {
    success: true,
    source_path: 'D:/fixture/project.e',
    output_path: 'D:/fixture/project.exe',
    input_sha256: sourceSha256,
    output_sha256: outputSha256,
    diagnostics: [],
    stdout: '',
    stderr: '',
  });
  assert.deepEqual(project.module_paths_used, [projectModule]);
  assert.deepEqual(projectCalls.find(call => call.command === 'compile_efile').args.modulePaths, [projectModule]);

  mockCompile({ success: false, output_path: null, stdout: '', stderr: diagnostic.raw, diagnostics: [diagnostic] });
  const baseline = await runTool('build_original_efile_baseline', { target_path: 'D:/fixture/input.e' });
  assert.deepEqual(baseline.diagnostics, [diagnostic]);
  assert.deepEqual(baseline.compiled.diagnostics, [diagnostic]);

  let callCount = 0;
  const loopModule = 'D:/fixture/loop.ec';
  const loopCalls = mockCompile((count, args) => {
    callCount = count;
    return count === 1
      ? { success: false, output_path: null, stdout: '', stderr: diagnostic.raw, diagnostics: [diagnostic] }
      : { success: true, source_path: args.sourcePath, input_sha256: sourceSha256,
        output_path: 'D:/fixture/generated.exe', output_sha256: outputSha256, stdout: '', stderr: '',
        diagnostics: [{ ...diagnostic, severity: 'warning', message: 'warning', code: '20001' }] };
  });
  const retried = await runTool('closed_loop_build', { code: '.版本 2', max_attempts: 2, module_paths: [loopModule] });
  assert.equal(callCount, 2);
  assert.equal(retried.success, true);
  assert.equal(retried.source_path, 'D:/generated.e');
  assert.equal(retried.input_sha256, sourceSha256);
  assert.equal(retried.output_sha256, outputSha256);
  assert.deepEqual(retried.module_paths_used, [loopModule]);
  assert.deepEqual(loopCalls.filter(call => call.command === 'compile_efile').map(call => call.args.modulePaths), [[loopModule], [loopModule]]);
  assert.deepEqual(loopCalls.filter(call => call.command === 'generate_efile_from_code').map(call => call.args.modulePaths), [[loopModule], [loopModule]]);
  assert.equal(retried.diagnostics[0].severity, 'warning', 'success returns the final attempt diagnostics');

  mockCompile({ success: false, output_path: null, stdout: '', stderr: diagnostic.raw, diagnostics: [diagnostic] });
  const retryFailed = await runTool('closed_loop_build', { code: '.版本 2', max_attempts: 2 });
  assert.equal(retryFailed.success, false);
  assert.deepEqual(retryFailed.diagnostics, [diagnostic], 'failed retries return the final compiler diagnostics');

  mockCompile({ success: false, output_path: null, stdout: '', stderr: diagnostic.raw });
  const legacy = await runTool('compile_efile', { target_path: 'D:/fixture/legacy.e' });
  assert.deepEqual(legacy.diagnostics, [], 'older native responses without diagnostics remain supported');

  const fixture = workflowFixture();
  const result = await workflow.finishProjectClosedLoopWorkflow({ workflowId: fixture.workflowId, ecodeDir: fixture.ecodeDir, snapshotPath: fixture.snapshotPath });
  assert.equal(result.success, false);
  assert.deepEqual(result.build.diagnostics, [diagnostic]);
  assert.deepEqual(result.build.compiled.diagnostics, [diagnostic]);
  assert.equal(result.build.compiled.source_path, 'D:/fixture/generated.e');
  assert.equal(result.build.compiled.input_sha256, digest('workflow source'));
  assert.match(result.repair_instruction, /错误\(10031\)/);
  assert.match(result.repair_instruction, /42/);
  assert.match(result.repair_instruction, /compiler-reported coordinates/);
  const report = JSON.parse(fixture.values.get(result.build_report_path.toLowerCase()));
  assert.deepEqual(report.build.diagnostics, [diagnostic], 'build report retains structured diagnostics');
  assert.deepEqual(report.build.compiled.diagnostics, [diagnostic]);
  assert.equal(report.build.compiled.input_sha256, digest('workflow source'));

  console.log('PASS compile, project, baseline, retry and closed-loop build provenance/diagnostics');
  console.log('PASS legacy native response without diagnostics');
} finally {
  clearMocks();
  delete globalThis.window;
  delete globalThis.localStorage;
  if (typeof originalFetch !== 'undefined') globalThis.fetch = originalFetch;
  else delete globalThis.fetch;
  await rm(temp, { recursive: true, force: true });
}
