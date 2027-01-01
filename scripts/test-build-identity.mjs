import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build as bundleRunner } from 'esbuild';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
const root = process.cwd();
await mkdir(path.join(root, '.tmp/yi-fixes/runner'), { recursive: true });
await mkdir(path.join(root, 'out/yi-fixes'), { recursive: true });
const temp = await mkdtemp(path.join(root, '.tmp/yi-fixes/runner/identity-'));
await bundleRunner({
  stdin: { contents: "export { collectReadableECodeFiles } from './agent/tools'; export { documentLanguage } from '../components/document-preview-context'; export { createEpackagerConsoleProject, invokeBackend as invokeSmokeBackend, runProcess as runSmokeProcess } from '../../scripts/agent-flow-smoke-entry';", resolveDir: path.join(root, 'src/services'), loader: 'ts' },
  outfile: path.join(temp, 'runner.mjs'), bundle: true, platform: 'node', format: 'esm', target: 'node22',
  external: ['@huggingface/transformers', 'onnxruntime-node'],
  plugins: [{ name: 'fixture', setup(b) {
    b.onResolve({ filter: /^idb-keyval$/ }, () => ({ path: 'idb-fixture', namespace: 'fixture' }));
    b.onLoad({ filter: /closed-loop-workflow/ }, () => ({ contents: 'export const startProjectClosedLoopWorkflow=async()=>({}); export const finishProjectClosedLoopWorkflow=async()=>({}); export const restoreClosedLoopSnapshot=async()=>({});', loader: 'ts' }));
    b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'export const createStore=()=>({}); export const get=async()=>null; export const set=async()=>{}; export const del=async()=>{}; export const keys=async()=>[]; export const delMany=async()=>{}; export const update=async()=>{};', loader: 'js' }));
    b.onLoad({ filter: /[\\/]agent[\\/]tools[.]ts$/ }, async ({ path: file }) => ({ contents: (await readFile(file, 'utf8')) + String.fromCharCode(10) + 'export { collectReadableECodeFiles };', loader: 'ts', resolveDir: path.dirname(file) }));
    b.onLoad({ filter: /agent-flow-smoke-entry[.]ts$/ }, async ({ path: file }) => ({ contents: (await readFile(file, 'utf8')) + String.fromCharCode(10) + 'export { createEpackagerConsoleProject, invokeBackend, runProcess };', loader: 'ts', resolveDir: path.dirname(file) }));
  } }],
});
globalThis.window = globalThis;
globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
mockIPC(command => {
  assert.equal(command, 'sync_easy_language_env', 'format tests must not dispatch agent work');
  return { state: 'skipped', source: null, target: 'D:/fixture/eroot', copied_files: 0, copied_bytes: 0, kept_files: 0, skipped_files: 0, warnings: [], message: null, finished_at_ms: 0 };
});
const api = await import(pathToFileURL(path.join(temp, 'runner.mjs')).href);
const childSource = 'setInterval(() => {}, 1000)';
const parentSource = `const child = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(childSource)}], { stdio: "ignore" }); process.stdout.write(process.pid + "," + child.pid + "\\n"); setInterval(() => {}, 1000);`;
let timeoutError;
try {
  await api.runSmokeProcess(process.execPath, ['-e', parentSource], temp, 1_000);
} catch (error) {
  timeoutError = error;
}
assert(timeoutError instanceof Error, 'a timed-out child process should reject');
assert.match(timeoutError.message, /process timed out after 1000ms/);
const timedPids = timeoutError.message.match(/stdout:\n(\d+),(\d+)/);
assert(timedPids, 'timeout diagnostics should preserve the child process IDs');
for (const pid of timedPids.slice(1).map(Number)) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') break; throw error; }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, `timed out process ${pid} must be reaped`);
}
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
const smokeLinePage = await api.invokeSmokeBackend(root, 'read_text_file_for_agent', { filePath: smokeSource, startLine: 3, maxLines: 1 });
assert.equal(smokeLinePage.content, '.子程序 _启动子程序, 整数型\r\n');
assert.equal(smokeLinePage.start_line, 3); assert.equal(smokeLinePage.total_lines, 4);
assert.equal(smokeLinePage.returned_chars, [...smokeLinePage.content].length);
assert.equal(smokeLinePage.next_start_char, smokeLinePage.start_char + smokeLinePage.returned_chars);
assert.equal(smokeLinePage.truncated, true); assert.equal(smokeLinePage.is_partial, true);
const smokeCharPrecedence = await api.invokeSmokeBackend(root, 'read_text_file_for_agent', { filePath: smokeSource, startChar: 0, startLine: 3, maxLines: 1 });
assert.equal(smokeCharPrecedence.start_line, 1); assert.equal(smokeCharPrecedence.content, '.版本 2\r\n');
const smokeCharCapped = await api.invokeSmokeBackend(root, 'read_text_file_for_agent', { filePath: smokeSource, startLine: 3, maxChars: 2, maxLines: 1 });
assert.equal(smokeCharCapped.content, '.子');
await assert.rejects(api.invokeSmokeBackend(root, 'read_text_file_for_agent', { filePath: smokeSource, startLine: 0 }), /start_line/);
await assert.rejects(api.invokeSmokeBackend(root, 'read_text_file_for_agent', { filePath: smokeSource, startLine: 5 }), /start_line/);
await assert.rejects(api.invokeSmokeBackend(root, 'read_text_file_for_agent', { filePath: smokeSource, startChar: 10000 }), /start_char/);
await assert.rejects(api.invokeSmokeBackend(root, 'read_text_file_for_agent', { filePath: smokeSource, maxLines: 0 }), /max_lines/);
await assert.rejects(api.invokeSmokeBackend(root, 'write_text_file', { filePath: smokeSource, content: 'stale', expectedHash: 'outdated' }), /conflict:/);
const smokeWhole = await api.invokeSmokeBackend(root, 'read_text_file_for_agent', { filePath: smokeSource, maxChars: 10000 });
await api.invokeSmokeBackend(root, 'write_text_file', { filePath: smokeSource, content: smokeWhole.content + String.fromCharCode(10) + String.fromCharCode(39) + ' updated', expectedHash: smokeWhole.code_hash });
const smokeUpdated = await api.invokeSmokeBackend(root, 'read_text_file_for_agent', { filePath: smokeSource, maxChars: 10000 });
assert.notEqual(smokeUpdated.code_hash, smokeWhole.code_hash); assert.match(smokeUpdated.content, /updated/);
const smokeMap = await api.invokeSmokeBackend(root, 'summarize_ecode_project_for_agent', { ecodeDir: smokeProject, maxFiles: 0 });
assert.equal(smokeMap.source_file_count, 5); assert.equal(smokeMap.source_files.length, 5);
assert(smokeMap.source_files.every(file => api.documentLanguage(file.path) === 'epl'));
const largeSourceDir = path.join(temp, 'large-source', 'src'); await mkdir(largeSourceDir, { recursive: true });
await writeFile(path.join(largeSourceDir, '窗口程序集_大文件.txt'), 'x'.repeat(8_000_001) + '\n.程序集 大文件\n.子程序 尾部子程序\n');
const largeSourceMap = await api.invokeSmokeBackend(root, 'summarize_ecode_project_for_agent', { ecodeDir: path.join(temp, 'large-source'), maxFiles: 0 });
assert.equal(largeSourceMap.source_files[0].subprograms.at(-1)?.name, '尾部子程序', 'whole-file summaries must retain declarations beyond the paging limit');
const smokeLegacy = path.join(temp, 'legacy'); await mkdir(smokeLegacy);
await assert.rejects(api.invokeSmokeBackend(root, 'generate_efile_from_ecode', { ecodeDir: smokeLegacy, outputPath: path.join(temp, 'legacy.e') }), /原始 .e 重新导出/);
await assert.rejects(api.createEpackagerConsoleProject(smokeProject, '返回 (0)'), /拒绝覆盖/);
console.log('PASS smoke adapter native console metadata/list contracts, source paging/hash CAS, complete new source scan and legacy build migration');
console.log('PASS e-packager source/XML read ordering, module/native exclusions and preview languages');
console.log(JSON.stringify({ formatFileCases: exportedFormatFiles.length, temp }, null, 2));
clearMocks(); delete globalThis.window; delete globalThis.localStorage;
