import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build as bundleRunner } from 'esbuild';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
const root = process.cwd();
await mkdir(path.join(root, '.tmp/yi-fixes/runner'), { recursive: true });
await mkdir(path.join(root, 'out/yi-fixes'), { recursive: true });
const temp = await mkdtemp(path.join(root, '.tmp/yi-fixes/runner/identity-'));
await bundleRunner({
  stdin: { contents: "export { collectReadableECodeFiles } from './agent/tools'; export { documentLanguage } from '../components/document-preview-context'; export { createEpackagerConsoleProject, invokeBackend as invokeSmokeBackend } from '../../scripts/agent-flow-smoke-entry';", resolveDir: path.join(root, 'src/services'), loader: 'ts' },
  outfile: path.join(temp, 'runner.mjs'), bundle: true, platform: 'node', format: 'esm', target: 'node22',
  external: ['@huggingface/transformers', 'onnxruntime-node'],
  plugins: [{ name: 'fixture', setup(b) {
    b.onResolve({ filter: /^idb-keyval$/ }, () => ({ path: 'idb-fixture', namespace: 'fixture' }));
    b.onLoad({ filter: /closed-loop-workflow/ }, () => ({ contents: 'export const startProjectClosedLoopWorkflow=async()=>({}); export const finishProjectClosedLoopWorkflow=async()=>({}); export const restoreClosedLoopSnapshot=async()=>({});', loader: 'ts' }));
    b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'export const createStore=()=>({}); export const get=async()=>null; export const set=async()=>{}; export const del=async()=>{}; export const keys=async()=>[]; export const delMany=async()=>{}; export const update=async()=>{};', loader: 'js' }));
    b.onLoad({ filter: /[\\/]agent[\\/]tools[.]ts$/ }, async ({ path: file }) => ({ contents: (await readFile(file, 'utf8')) + String.fromCharCode(10) + 'export { collectReadableECodeFiles };', loader: 'ts', resolveDir: path.dirname(file) }));
    b.onLoad({ filter: /agent-flow-smoke-entry[.]ts$/ }, async ({ path: file }) => ({ contents: (await readFile(file, 'utf8')) + String.fromCharCode(10) + 'export { createEpackagerConsoleProject, invokeBackend };', loader: 'ts', resolveDir: path.dirname(file) }));
  } }],
});
globalThis.window = globalThis;
globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
mockIPC(command => {
  assert.equal(command, 'sync_easy_language_env', 'format tests must not dispatch agent work');
  return { state: 'skipped', source: null, target: 'D:/fixture/eroot', copied_files: 0, copied_bytes: 0, kept_files: 0, skipped_files: 0, warnings: [], message: null, finished_at_ms: 0 };
});
const api = await import(pathToFileURL(path.join(temp, 'runner.mjs')).href);
const exportedFormatFiles = ['D:/A/src/窗口程序集_启动窗口.txt', 'D:/A/src/_启动窗口.xml', 'D:/A/project/_meta.json',
  'D:/A/src/.全局变量.txt', 'D:/A/代码/legacy.e.txt', 'ecom/dep.txt', 'D:/A/ECOM/dep/src/module.txt', '模块/旧依赖.e.txt',
  ...['.native_source.bin', '.native_source_map.json', '.native_symbol_map.json', '.source_identity.json', '.call_bindings.json', '.module.json'].map(name => 'D:/A/project/' + name),
  'D:/A/.eagent/closed-loop/workflow.state.json'];
const readableFormatFiles = api.collectReadableECodeFiles(exportedFormatFiles);
assert.equal(readableFormatFiles[0], 'D:/A/src/.全局变量.txt');
assert.equal(readableFormatFiles.length, 5, 'dependencies and backend native data stay out of recommended reads');
assert(readableFormatFiles.indexOf('D:/A/src/窗口程序集_启动窗口.txt') < readableFormatFiles.indexOf('D:/A/src/_启动窗口.xml'));
assert.equal(api.documentLanguage('D:/A/src/窗口程序集_启动窗口.txt'), 'epl');
assert.equal(api.documentLanguage('D:/A/src/_启动窗口.xml'), 'xml');
assert.equal(api.documentLanguage('D:/A/代码/legacy.e.txt'), 'epl');
assert.equal(api.documentLanguage('D:/A/text/help.txt'), 'txt');
const smokeProject = path.join(temp, 'packager-console');
const smokeSource = await api.createEpackagerConsoleProject(smokeProject, '.版本 2\n.程序集 程序集1\n.子程序 _启动子程序, 整数型\n返回 (0)');
const smokeJson = async relative => JSON.parse((await readFile(path.join(smokeProject, relative), 'utf8')).replace(/^\uFEFF/, ''));
const smokeMeta = await smokeJson('project/_meta.json');
assert.equal(smokeMeta.formatVersion, 8); assert.equal(smokeMeta.systemInfo.compileType, 1);
assert.equal(smokeMeta.sourceFiles[0].relativePath, 'src/程序集1.txt');
assert.equal(smokeMeta.sourceFiles[0].identityBindings, false); assert.equal(smokeMeta.sourceFiles[0].callBindings, false);
assert.deepEqual(await smokeJson('image/list.json'), { items: [] }); assert.deepEqual(await smokeJson('audio/list.json'), { items: [] });
assert.deepEqual(await smokeJson('text/list.json'), { formatVersion: 1, constants: [] });
for (const name of ['.source_identity.json', '.call_bindings.json']) assert.deepEqual(await smokeJson('project/' + name), { formatVersion: 1, pages: {} });
const smokePage = await api.invokeSmokeBackend(root, 'read_text_file_for_agent', { filePath: smokeSource, maxChars: 12 });
assert.match(smokePage.code_hash, /^[0-9a-f]{64}$/); assert.equal(smokePage.next_start_char, 12); assert.equal(smokePage.content.length, 12);
assert.doesNotMatch(smokePage.content, /已截断/);
const smokeNext = await api.invokeSmokeBackend(root, 'read_text_file_for_agent', { filePath: smokeSource, maxChars: 12, startChar: smokePage.next_start_char });
assert.equal(smokeNext.start_char, 12); assert.equal(smokeNext.code_hash, smokePage.code_hash);
await assert.rejects(api.invokeSmokeBackend(root, 'write_text_file', { filePath: smokeSource, content: 'stale', expectedHash: 'outdated' }), /conflict:/);
const smokeWhole = await api.invokeSmokeBackend(root, 'read_text_file_for_agent', { filePath: smokeSource, maxChars: 10000 });
await api.invokeSmokeBackend(root, 'write_text_file', { filePath: smokeSource, content: smokeWhole.content + String.fromCharCode(10) + String.fromCharCode(39) + ' updated', expectedHash: smokeWhole.code_hash });
const smokeUpdated = await api.invokeSmokeBackend(root, 'read_text_file_for_agent', { filePath: smokeSource, maxChars: 10000 });
assert.notEqual(smokeUpdated.code_hash, smokeWhole.code_hash); assert.match(smokeUpdated.content, /updated/);
const smokeMap = await api.invokeSmokeBackend(root, 'summarize_ecode_project_for_agent', { ecodeDir: smokeProject, maxFiles: 0 });
assert.equal(smokeMap.source_file_count, 5); assert.equal(smokeMap.source_files.length, 5);
assert(smokeMap.source_files.every(file => api.documentLanguage(file.path) === 'epl'));
const smokeLegacy = path.join(temp, 'legacy'); await mkdir(smokeLegacy);
await assert.rejects(api.invokeSmokeBackend(root, 'generate_efile_from_ecode', { ecodeDir: smokeLegacy, outputPath: path.join(temp, 'legacy.e') }), /原始 .e 重新导出/);
await assert.rejects(api.createEpackagerConsoleProject(smokeProject, '返回 (0)'), /拒绝覆盖/);
console.log('PASS smoke adapter native console metadata/list contracts, source paging/hash CAS, complete new source scan and legacy build migration');
console.log('PASS e-packager source/XML read ordering, module/native exclusions and preview languages');
console.log(JSON.stringify({ formatFileCases: exportedFormatFiles.length, temp }, null, 2));
clearMocks(); delete globalThis.window; delete globalThis.localStorage;
