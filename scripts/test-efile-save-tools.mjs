import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';

// Execute the production RegisteredTool executors; only IPC, stores and IndexedDB are fixtures.
const root = fileURLToPath(new URL('..', import.meta.url));
await mkdir(path.join(root, '.tmp'), { recursive: true });
const temp = await mkdtemp(path.join(root, '.tmp/efile-save-tools-'));
const sourcePath = 'D:/original project/原名.e';
const ecodeDir = 'D:/exported/原名.ecode';
const saveAsPath = 'D:/saved elsewhere/另存.e';
const context = { sessionId: null, userInput: 'save fixture', allowDialog: false, permissionMode: 'danger-full-access' };
const settings = { easyLanguageGenerateDir: '', easyLanguageCompileDir: '', userModules: [] };
const pending = [], calls = [], tests = [];
const test = (name, run) => tests.push({ name, run });
const normalize = value => value.replace(/\\/g, '/');
const generated = (outputPath = sourcePath) => ({ success: true, source_path: sourcePath, ecode_dir: ecodeDir, output_path: outputPath, files: [], stdout: 'packed', stderr: '' });
const exported = (overrides = {}) => ({ ...generated(null), files: [ecodeDir + '/src/main.txt'], ...overrides });
const compiled = outputPath => ({ success: true, output_path: outputPath, stdout: 'compiled', stderr: '' });
const expect = (command, check, response) => pending.push({ command, check, response });
let api, failed = 0;

globalThis.window = globalThis;
globalThis.__efileSaveToolSettings = settings;
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error('Save tools tests must never access the network'); };
mockIPC(async (command, args) => {
  calls.push({ command, args: structuredClone(args) });
  const planned = pending.shift();
  assert(planned, 'Unexpected IPC: ' + command);
  assert.equal(command, planned.command);
  planned.check(args);
  return typeof planned.response === 'function' ? planned.response(args) : planned.response;
}, { shouldMockEvents: true });

async function runTool(name, args) {
  const tool = api.TOOL_REGISTRY[name];
  assert(tool, 'Missing production RegisteredTool: ' + name);
  api.validateToolArguments(tool.definition, args);
  const result = await tool.executor(args, context);
  assert.equal(pending.length, 0, 'Expected IPC calls were not consumed');
  return result;
}

test('export returns the native source_path and falls back to the requested source', async () => {
  for (const origin of ['D:/canonical/原名.e', null]) {
    expect('export_efile_to_ecode', args => { assert.equal(args.sourcePath, sourcePath); assert.equal(args.outputDir, ecodeDir); }, exported({ source_path: origin }));
    const result = await runTool('export_efile_to_ecode', { target_path: sourcePath, output_path: ecodeDir });
    assert.equal(result.source_path, origin ?? sourcePath);
    assert.equal(result.ecode_dir, ecodeDir);
  }
});

test('existing repack passes an empty output to native for omitted, null or blank paths', async () => {
  for (const generateDir of ['', 'D:/configured/new-programs']) {
    settings.easyLanguageGenerateDir = generateDir;
    for (const supplied of [undefined, null, '', '   ']) {
      expect('generate_efile_from_ecode', args => { assert.equal(args.ecodeDir, ecodeDir); assert.equal(args.outputPath, ''); }, generated());
      const args = supplied === undefined ? { ecode_dir: ecodeDir } : { ecode_dir: ecodeDir, output_path: supplied };
      const result = await runTool('generate_efile_from_ecode', args);
      assert.equal(result.output_path, sourcePath);
    }
  }
});

test('existing build passes an empty output and compiles the native-resolved source', async () => {
  for (const generateDir of ['', 'D:/configured/new-programs']) {
    settings.easyLanguageGenerateDir = generateDir;
    for (const supplied of [undefined, null, '', '   ']) {
      expect('generate_efile_from_ecode', args => { assert.equal(args.ecodeDir, ecodeDir); assert.equal(args.outputPath, ''); }, generated());
      expect('compile_efile', args => { assert.equal(args.sourcePath, sourcePath); assert.equal(args.staticLink, true); }, compiled('D:/compiled/原名.exe'));
      const args = supplied === undefined ? { ecode_dir: ecodeDir } : { ecode_dir: ecodeDir, source_output_path: supplied };
      const result = await runTool('build_ecode_project', args);
      assert.equal(result.source_path, sourcePath);
      assert.equal(result.stage, 'done');
    }
  }
});

test('explicit repack and build save-as paths retain the caller-selected filenames', async () => {
  settings.easyLanguageGenerateDir = 'D:/configured/new-programs';
  expect('generate_efile_from_ecode', args => assert.equal(args.outputPath, saveAsPath), generated(saveAsPath));
  assert.equal((await runTool('generate_efile_from_ecode', { ecode_dir: ecodeDir, output_path: saveAsPath })).output_path, saveAsPath);
  const exePath = 'D:/saved elsewhere/另存.exe';
  expect('generate_efile_from_ecode', args => assert.equal(args.outputPath, saveAsPath), generated(saveAsPath));
  expect('compile_efile', args => { assert.equal(args.sourcePath, saveAsPath); assert.equal(args.outputPath, exePath); assert.equal(args.staticLink, false); }, compiled(exePath));
  const result = await runTool('build_ecode_project', { ecode_dir: ecodeDir, source_output_path: saveAsPath, exe_output_path: exePath, static_link: false });
  assert.equal(result.source_path, saveAsPath);
  assert.equal(result.output_path, exePath);
});

test('failed repacking stops build before compile without inventing a new source path', async () => {
  const failure = { ...generated(null), success: false, stderr: 'pack failed' };
  expect('generate_efile_from_ecode', args => assert.equal(args.outputPath, ''), failure);
  const before = calls.length;
  const result = await runTool('build_ecode_project', { ecode_dir: ecodeDir });
  assert.equal(calls.length - before, 1);
  assert.equal(result.success, false);
  assert.equal(result.stage, 'ecode_to_efile');
  assert.equal(result.compiled, null);
});

test('baseline explicitly repacks into a fixed internal artifact instead of the original .e', async () => {
  for (const generateDir of ['', 'D:/configured/new-programs']) {
    settings.easyLanguageGenerateDir = generateDir;
    const baselinePath = ecodeDir + '/.eagent/artifacts/baseline.e';
    expect('export_efile_to_ecode', args => assert.equal(args.sourcePath, sourcePath), exported());
    expect('generate_efile_from_ecode', args => { assert.equal(args.ecodeDir, ecodeDir); assert.equal(normalize(args.outputPath), baselinePath); assert.notEqual(args.outputPath, sourcePath); }, generated(baselinePath));
    expect('compile_efile', args => assert.equal(normalize(args.sourcePath), baselinePath), compiled(baselinePath.replace(/\.e$/, '.exe')));
    const result = await runTool('build_original_efile_baseline', { target_path: sourcePath });
    assert.equal(result.source_path, sourcePath);
    assert.equal(result.generated.output_path, baselinePath);
    assert.equal(result.stage, 'done');
  }
});

test('new code and GUI generation keep configured defaults and explicit outputs', async () => {
  const project = { windows: [{ name: '_启动窗口', title: '新窗口', width: 320, height: 200, controls: [] }] };
  for (const generateDir of ['', 'D:/configured/new-programs']) {
    settings.easyLanguageGenerateDir = generateDir;
    expect('generate_efile_from_code', args => {
      assert.equal(args.code, '.版本 2');
      if (generateDir) assert.match(normalize(args.outputPath), /^D:\/configured\/new-programs\/generated-\d+\.e$/);
      else assert.equal(args.outputPath, '');
    }, generated('D:/new/generated.e'));
    assert.equal((await runTool('generate_efile_from_code', { code: '.版本 2' })).output_path, 'D:/new/generated.e');
    expect('generate_gui_project', args => {
      assert.deepEqual(args.project, project);
      if (generateDir) assert.match(normalize(args.outputPath), /^D:\/configured\/new-programs\/窗口程序-\d+\.e$/);
      else assert.equal(args.outputPath, null);
    }, generated('D:/new/window.e'));
    assert.equal((await runTool('generate_gui_project', { project })).output_path, 'D:/new/window.e');
  }
  for (const [name, args] of [['generate_efile_from_code', { code: '.版本 2' }], ['generate_gui_project', { project }]]) {
    expect(name, native => assert.equal(native.outputPath, saveAsPath), generated(saveAsPath));
    assert.equal((await runTool(name, { ...args, output_path: saveAsPath })).output_path, saveAsPath);
  }
});

test('environment context distinguishes new generation from existing in-place saves', () => {
  const text = api.renderEasyLanguageEnvironment({ root: 'D:/e', root_source: 'bundled', exists: false, sync_source: null }, { generateDir: 'D:/new', compileDir: 'D:/exe' });
  assert.match(text, /源码生成目录：D:\/new（仅新建程序使用）/);
  assert.match(text, /已有 \.e 回编：默认按原路径原名原位覆盖/);
  assert.match(text, /Git 恢复/);
  assert.match(text, /仅用户明确另存/);
});

try {
  const outfile = path.join(temp, 'runtime.mjs');
  await build({
    stdin: { contents: ["export { TOOL_REGISTRY } from './services/agent/tools';", "export { validateToolArguments } from './services/agent/tool-schema';", "export { renderEasyLanguageEnvironment } from './services/agent/context-injection';"].join('\n'), resolveDir: path.join(root, 'src'), loader: 'ts' },
    absWorkingDir: root, outfile, bundle: true, platform: 'node', format: 'esm', target: 'node22',
    external: ['@tauri-apps/api/*', '@huggingface/transformers', 'onnxruntime-node'],
    plugins: [{ name: 'save-tools-isolation', setup(build) {
      build.onResolve({ filter: /^@\/stores\/(chat|settings)$/ }, args => ({ path: args.path, namespace: 'save-tools-store' }));
      build.onLoad({ filter: /.*/, namespace: 'save-tools-store' }, args => ({ contents: args.path.endsWith('/settings')
        ? 'export const useSettingsStore = { getState: () => globalThis.__efileSaveToolSettings };'
        : 'export const useChatStore = { getState() { throw new Error("Save tools tests must not access session state"); } };', loader: 'js' }));
      build.onResolve({ filter: /^idb-keyval$/ }, () => ({ path: 'idb', namespace: 'save-tools-idb' }));
      build.onLoad({ filter: /.*/, namespace: 'save-tools-idb' }, () => ({ contents: 'const data = new Map(); export const createStore = () => data; export const get = async key => data.get(key); export const set = async (key, value) => { data.set(key, value); }; export const del = async key => { data.delete(key); }; export const keys = async () => [...data.keys()]; export const delMany = async keys => { for (const key of keys) data.delete(key); }; export const update = async (key, fn) => { data.set(key, fn(data.get(key))); };', loader: 'js' }));
    } }],
  });
  api = await import(pathToFileURL(outfile).href);
  for (const { name, run } of tests) {
    try { await run(); console.log('PASS ' + name); }
    catch (error) { failed++; console.error('FAIL ' + name); console.error(error.stack ?? error); }
    finally { pending.length = 0; }
  }
  console.log('RESULT ' + (tests.length - failed) + '/' + tests.length + ' groups passed; ' + calls.length + ' production-tool IPC calls');
  if (failed) process.exitCode = 1;
} finally {
  clearMocks();
  globalThis.fetch = originalFetch;
  delete globalThis.__efileSaveToolSettings;
  await rm(temp, { recursive: true, force: true });
}
