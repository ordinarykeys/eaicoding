import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { mockIPC, clearMocks } from '@tauri-apps/api/mocks';

// Exercise the production TS orchestration. Native commands are DTO fixtures,
// not a JavaScript port of the Rust filesystem/snapshot/restore algorithms.
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(repo, 'out', 'yi-fixes');
const tempRoot = path.join(repo, '.tmp', 'yi-fixes', 'identity');
const sourcePath = path.join(repo, 'src/services/agent/closed-loop-workflow.ts');
const logPath = path.join(out, 'closed-loop-identity.log');
const reportPath = path.join(out, 'review-workflow.md');
await mkdir(out, { recursive: true });
await mkdir(tempRoot, { recursive: true });
const temp = await mkdtemp(path.join(tempRoot, 'closed-loop-identity-'));
const digest = input => createHash('sha256').update(input).digest('hex');
const sourceHash = digest(await readFile(sourcePath));
const oldEnv = new Map(['TMP', 'TEMP', 'TMPDIR'].map(key => [key, process.env[key]]));
for (const key of oldEnv.keys()) process.env[key] = temp;
const oldWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
const oldFetch = globalThis.fetch;
globalThis.window = globalThis;
let networkCalls = 0;
globalThis.fetch = async () => { networkCalls++; throw new Error('Network forbidden by identity fixture'); };
const logs = [], evidence = [];
let failures = 0, api;
const A = 'D:/closed-loop-identity/A.ecode', B = 'D:/closed-loop-identity/B.ecode';
const WF = 'fixture_workflow';
const absolute = (root, relative) => root + '/' + relative;
const statePath = (root = A, id = WF) => absolute(root, '.eagent/closed-loop/' + id + '.state.json');
const snapshotPath = (root = A, id = WF) => absolute(root, '.eagent/closed-loop/' + id + '.snapshot.json');
const key = value => path.win32.normalize(value).toLowerCase();
const sourceRel = 'src/窗口程序集_启动窗口.txt', formRel = 'src/_启动窗口.xml';
const manifestPaths = [sourceRel, formRel, 'project/_meta.json', 'image/logo.bin', 'ecom/支持模块.ec',
  ...['.native_source.bin', '.native_source_map.json', '.native_symbol_map.json', '.source_identity.json', '.call_bindings.json', '.module.json'].map(name => 'project/' + name)];
const manifestTotalBytes = 64_000_000 + (manifestPaths.length - 1) * 64;
const sourceText = ['.版本 2', '.程序集 程序集1', '.子程序 测试', '返回 ()', ''].join(String.fromCharCode(13, 10));
const testManifest = (root = A, id = WF) => ({
  version: 1, workflow_id: id, project_dir: root, root_hash: digest('root:' + root + ':' + id),
  file_count: manifestPaths.length, total_bytes: manifestTotalBytes, complete: true,
  files: manifestPaths.map((relative_path, i) => ({
    relative_path, absolute_path: absolute(root, relative_path), bytes: i === 3 ? 64_000_000 : 64, hash: digest(relative_path),
  })),
});
const state = (root = A, id = WF) => ({
  workflowId: id, ecodeDir: root, snapshotPath: snapshotPath(root, id), statePath: statePath(root, id),
  createdAt: 1, updatedAt: 1, goal: 'identity test', modulePaths: [], staticLink: true, includeModules: false, maxFiles: 500,
});
let files, snapshots, calls, hooks, changes, restoreResult;
function reset({ seed = true } = {}) {
  files = new Map(); snapshots = new Map(); calls = []; hooks = new Map(); changes = [];
  restoreResult = { restored_files: [absolute(A, sourceRel)], restored_count: 1, deleted_files: [], deleted_count: 0 };
  if (seed) { files.set(key(statePath()), JSON.stringify(state())); snapshots.set(key(snapshotPath()), testManifest()); }
}
function putState(value, at = value.statePath) { files.set(key(at), JSON.stringify(value)); }
const commands = () => calls.map(call => call.command);
const commandCalls = name => calls.filter(call => call.command === name);
const mutating = () => calls.filter(call => ['snapshot_project', 'write_text_file', 'generate_efile_from_ecode', 'compile_efile', 'restore_project_snapshot'].includes(call.command));
function projectMap(root) {
  return { success: true, ecode_dir: root, source_file_count: 1, source_files: [], recommended_read_order: [], support_libraries: [], assemblies: [], entrypoints: [], summary: 'fixture' };
}
function installMock() {
  mockIPC(async (command, args = {}) => {
    calls.push({ command, args: structuredClone(args) });
    if (hooks.has(command)) return hooks.get(command)(args);
    if (command === 'cancel_agent_task') return;
    if (command === 'read_text_file_for_agent') {
      const content = files.get(key(args.filePath));
      if (content === undefined) throw new Error('not_found:' + args.filePath);
      const chars = Array.from(content); const count = Math.min(chars.length, args.maxChars ?? 12000);
      return { path: args.filePath, content: chars.slice(0, count).join(''), encoding: 'UTF-8', bytes: Buffer.byteLength(content),
        code_hash: digest(content), truncated: count < chars.length, start_char: 0, returned_chars: count, total_chars: chars.length, is_partial: count < chars.length };
    }
    if (command === 'write_text_file') {
      const before = files.get(key(args.filePath));
      assert.equal(args.expectedHash, before === undefined ? null : digest(before), 'TS state/report write must forward observed hash');
      files.set(key(args.filePath), args.content);
      return { path: args.filePath, bytes: Buffer.byteLength(args.content) };
    }
    if (command === 'snapshot_project') {
      const r = args.request; const value = testManifest(r.projectDir, r.workflowId);
      snapshots.set(key(r.snapshotPath), value); return structuredClone(value);
    }
    if (command === 'read_project_snapshot' || command === 'diff_project_snapshot') {
      const value = snapshots.get(key(args.request.snapshotPath));
      if (!value) throw new Error('snapshot_not_found');
      // Deliberately do not reject identity here: the test must observe real TS validation.
      return command === 'read_project_snapshot' ? structuredClone(value) : { snapshot: structuredClone(value), changes: structuredClone(changes) };
    }
    if (command === 'restore_project_snapshot') return structuredClone(restoreResult);
    if (command === 'summarize_ecode_project_for_agent') return projectMap(args.ecodeDir);
    if (command === 'generate_efile_from_ecode') return { success: true, ecode_dir: args.ecodeDir, output_path: args.outputPath, stdout: '', stderr: '' };
    if (command === 'compile_efile') return { success: true, output_path: args.outputPath, stdout: '', stderr: '' };
    throw new Error('Unexpected IPC: ' + command);
  }, { shouldMockEvents: true });
}
const deps = { analyzeProject: async () => ({ recommended_next_reads: [] }), buildContextPack: async () => ({ recommended_full_reads: [] }) };
const finish = extras => api.finishProjectClosedLoopWorkflow({ workflowStatePath: statePath(), ...extras });
const restore = extras => api.restoreClosedLoopSnapshot({ workflowStatePath: statePath(), expectedCurrentHashes: [], ...extras });
async function rejects(operation, pattern) {
  let caught; try { await operation(); } catch (error) { caught = error; }
  assert(caught, 'Expected production TS rejection'); assert.match(String(caught.message ?? caught), pattern);
  return String(caught.message ?? caught);
}
async function test(name, run) {
  reset(); const began = Date.now();
  try { const details = await run(); evidence.push({ name, status: 'PASS', elapsedMs: Date.now() - began, details }); logs.push('PASS ' + name); }
  catch (error) { failures++; evidence.push({ name, status: 'FAIL', error: String(error.stack ?? error), commands: commands() }); logs.push('FAIL ' + name + ': ' + String(error.stack ?? error)); }
}
function changed(relativePath = sourceRel, kind = 'modified') {
  return { path: absolute(A, relativePath), relative_path: relativePath, change_kind: kind,
    before_hash: kind === 'added' ? null : digest('before:' + relativePath), after_hash: kind === 'deleted' ? null : digest('after:' + relativePath),
    before_bytes: kind === 'added' ? 0 : 40, after_bytes: kind === 'deleted' ? 0 : 41,
    before_text: (relativePath === sourceRel || relativePath.endsWith('.e.txt')) && kind !== 'added' ? sourceText : null,
    after_text: (relativePath === sourceRel || relativePath.endsWith('.e.txt')) && kind !== 'deleted' ? sourceText : null };
}
function assertIdentityRequest(request, root = A, id = WF) {
  assert.equal(key(request.projectDir), key(root)); assert.equal(request.workflowId, id);
  assert.equal(key(request.snapshotPath), key(snapshotPath(root, id)));
}
try {
  await build({ entryPoints: [sourcePath], outfile: path.join(temp, 'workflow.mjs'), bundle: true, platform: 'node', format: 'esm', target: 'node22',
    absWorkingDir: repo, external: ['@tauri-apps/api/core'], plugins: [{ name: 'identity-test-settings', setup(builder) {
      builder.onResolve({ filter: new RegExp('^@/stores/settings$') }, () => ({ path: 'settings', namespace: 'fixture' }));
      builder.onResolve({ filter: new RegExp('^@/services/permissions$') }, () => ({ path: 'permissions', namespace: 'fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: name }) => ({ contents: name === 'settings'
        ? 'export const useSettingsStore={getState:()=>({easyLanguageGenerateDir:null,easyLanguageCompileDir:null,easyLanguageRoot:null})};'
        : 'export const withAgentPermission=args=>args;', loader: 'js' }));
      builder.onResolve({ filter: new RegExp('^@/') }, args => ({ path: path.join(repo, 'src', args.path.slice(2) + '.ts') }));
    } }] });
  api = await import(pathToFileURL(path.join(temp, 'workflow.mjs')).href); installMock();

  await test('start verifies native readback and writes state for the returned identity', async () => {
    reset({ seed: false }); const controller = new AbortController();
    const result = await api.startProjectClosedLoopWorkflow({ ecodeDir: A, goal: 'identity test', runBaseline: false, signal: controller.signal }, deps);
    assert.equal(result.ready_for_edit, true, result.next_instruction); const id = result.workflow_id;
    assert.equal(key(result.snapshot_path), key(snapshotPath(A, id))); assert.equal(key(result.workflow_state_path), key(statePath(A, id)));
    const saved = JSON.parse(files.get(key(result.workflow_state_path))); assert.equal(saved.workflowId, id); assert.equal(saved.ecodeDir, A);
    for (const command of ['snapshot_project', 'read_project_snapshot']) { const call = commandCalls(command)[0]; assert(call); assertIdentityRequest(call.args.request, A, id); assert.match(call.args.requestId, /^[a-f0-9-]{36}$/); }
    assert(commands().indexOf('snapshot_project') < commands().indexOf('read_project_snapshot'));
    assert(commands().indexOf('read_project_snapshot') < commands().indexOf('write_text_file'));
    assert.deepEqual(snapshots.get(key(result.snapshot_path)).files.map(file => file.relative_path), manifestPaths, 'all native sidecars, modules and resources stay in the snapshot manifest');
    return { workflowId: id, commands: commands(), manifestFileCount: snapshots.get(key(result.snapshot_path)).file_count };
  });

  await test('start forwards the active signal to nested ECode analysis and context reads', async () => {
    reset({ seed: false });
    const signal = new AbortController().signal;
    let analysisSignal, contextSignal;
    const scopedDeps = {
      analyzeProject: async (_ecodeDir, _includeModules, _maxFiles, activeSignal) => {
        analysisSignal = activeSignal;
        return { recommended_next_reads: [] };
      },
      buildContextPack: async (_ecodeDir, _focus, _includeModules, _maxFiles, _maxSnippets, activeSignal) => {
        contextSignal = activeSignal;
        return { recommended_full_reads: [] };
      },
    };
    const result = await api.startProjectClosedLoopWorkflow({
      ecodeDir: A, goal: 'signal propagation', runBaseline: false, signal,
    }, scopedDeps);
    assert.equal(result.ready_for_edit, true, result.next_instruction);
    assert.equal(analysisSignal, signal);
    assert.equal(contextSignal, signal);
    return { analysisSignalForwarded: analysisSignal === signal, contextSignalForwarded: contextSignal === signal };
  });

  await test('compile repair can continue from a failed ECL baseline while preserving diagnostics and snapshot identity', async () => {
    hooks.set('compile_efile', args => ({ success: false, source_path: args.sourcePath, output_path: null, stdout: '', stderr: 'baseline compile failure', diagnostics: [] }));
    const blocked = await api.startProjectClosedLoopWorkflow({ ecodeDir: A, goal: '修复原有编译失败', runBaseline: true }, deps);
    assert.equal(blocked.baseline?.success, false);
    assert.equal(blocked.ready_for_edit, false);
    assert.match(blocked.next_instruction, /STOP before editing source/);

    reset({ seed: false });
    hooks.set('compile_efile', args => ({ success: false, source_path: args.sourcePath, output_path: null, stdout: '', stderr: 'baseline compile failure', diagnostics: [] }));
    const start = await api.startProjectClosedLoopWorkflow({
      ecodeDir: A, goal: '修复原有编译失败', runBaseline: true, continueOnBaselineFailure: true,
    }, deps);
    assert.equal(start.baseline?.stage, 'ecl_compile');
    assert.equal(start.baseline?.success, false);
    assert.equal(start.ready_for_edit, true, start.next_instruction);
    assert.match(start.next_instruction, /pre-existing evidence/);
    assert(!start.next_instruction.includes('STOP before editing source'));
    const saved = JSON.parse(files.get(key(start.workflow_state_path)));
    assert.equal(saved.baseline.success, false);
    hooks.delete('compile_efile');
    changes = [changed()];
    const finished = await api.finishProjectClosedLoopWorkflow({
      workflowId: start.workflow_id,
      workflowStatePath: start.workflow_state_path,
      snapshotPath: start.snapshot_path,
      ecodeDir: A,
    });
    assert.equal(finished.success, true, finished.repair_instruction);
    return { baselineStage: start.baseline.stage, baselineWasRecorded: saved.baseline.success === false, repairedBuildSucceeded: finished.success };
  });

  await test('returned start state supports finish then explicit restore in one lifecycle', async () => {
    reset({ seed: false });
    const start = await api.startProjectClosedLoopWorkflow({ ecodeDir: A, goal: 'lifecycle', runBaseline: false }, deps);
    assert.equal(start.ready_for_edit, true, start.next_instruction);
    changes = [changed()];
    const built = await api.finishProjectClosedLoopWorkflow({ workflowStatePath: start.workflow_state_path });
    assert.equal(built.success, true); assert.equal(built.workflow_id, start.workflow_id);
    const expected = built.changed_files.map(file => ({ relativePath: file.relativePath, currentHash: file.afterHash === 'missing' ? null : file.afterHash }));
    const restored = await api.restoreClosedLoopSnapshot({ workflowStatePath: start.workflow_state_path, expectedCurrentHashes: expected });
    assert.equal(restored.success, true); assert.equal(restored.workflow_id, start.workflow_id);
    assert.deepEqual(commandCalls('restore_project_snapshot')[0].args.request.expectedCurrentHashes, expected);
    for (const call of calls.filter(item => ['snapshot_project', 'read_project_snapshot', 'diff_project_snapshot', 'restore_project_snapshot'].includes(item.command))) {
      assertIdentityRequest(call.args.request, A, start.workflow_id);
    }
    const saved = JSON.parse(files.get(key(start.workflow_state_path)));
    assert.equal(saved.workflowId, start.workflow_id); assert.equal(key(saved.buildReportPath), key(built.build_report_path));
    assert.equal(calls.filter(call => call.command === 'read_text_file_for_agent' && key(call.args.filePath) === key(start.snapshot_path)).length, 0, 'raw snapshot JSON must not cross the text read ceiling');
    return { workflowId: start.workflow_id, manifestTotalBytes, commands: commands() };
  });

  await test('start rejects changed readback root hash before writing usable state', async () => {
    reset({ seed: false }); hooks.set('read_project_snapshot', args => ({ ...snapshots.get(key(args.request.snapshotPath)), root_hash: digest('different') }));
    const result = await api.startProjectClosedLoopWorkflow({ ecodeDir: A, goal: 'identity test', runBaseline: false }, deps);
    assert.equal(result.ready_for_edit, false); assert.match(result.next_instruction, /snapshot_readback_mismatch/); assert.equal(commandCalls('write_text_file').length, 0);
    return { error: result.next_instruction, commands: commands() };
  });

  await test('start rejects incomplete or wrong-workflow snapshot DTO before state write', async () => {
    for (const patch of [{ complete: false }, { workflow_id: 'different' }, { project_dir: B }, { file_count: 99 }]) {
      reset({ seed: false }); hooks.set('snapshot_project', args => ({ ...testManifest(args.request.projectDir, args.request.workflowId), ...patch }));
      const result = await api.startProjectClosedLoopWorkflow({ ecodeDir: A, goal: 'identity test', runBaseline: false }, deps);
      assert.equal(result.ready_for_edit, false); assert.match(result.next_instruction, /snapshot_identity_or_completeness_mismatch/); assert.equal(commandCalls('write_text_file').length, 0);
    } return { variants: 4 };
  });

  await test('start rejects ambiguous source and project identity before IPC', async () => {
    const error = await rejects(() => api.startProjectClosedLoopWorkflow({ ecodeDir: A, targetPath: 'D:/input/project.e', goal: 'identity test' }, deps), /ambiguous_project_identity/);
    assert.equal(calls.length, 0); return { error };
  });

  await test('same-project finish forwards one identity to diff/build/report/state', async () => {
    changes = [changed(), changed(formRel, 'deleted'), changed('image/new.bin', 'added')];
    const signal = new AbortController().signal; const result = await finish({ signal });
    assert.equal(result.success, true); assert.equal(result.workflow_id, WF); assert.equal(key(result.ecode_dir), key(A));
    assert.equal(result.changed_files.length, 3); assert.equal(result.changed_files.find(f => f.relativePath === formRel).afterHash, 'missing');
    assert.equal(result.changed_files.find(f => f.relativePath === 'image/new.bin').beforeHash, 'missing');
    const diff = commandCalls('diff_project_snapshot')[0]; assertIdentityRequest(diff.args.request); assert.match(diff.args.requestId, /^[a-f0-9-]{36}$/);
    assert.equal(key(commandCalls('generate_efile_from_ecode')[0].args.ecodeDir), key(A));
    assert.equal(commandCalls('compile_efile').length, 1); assert.equal(key(result.build_report_path), key(absolute(A, '.eagent/closed-loop/' + WF + '.build-report.json')));
    const rewritten = JSON.parse(files.get(key(statePath()))); assert.equal(key(rewritten.buildReportPath), key(result.build_report_path));
    return { workflowId: result.workflow_id, changed: result.changed_files.map(f => [f.relativePath, f.beforeHash, f.afterHash]), commands: commands() };
  });

  await test('Windows separator and case aliases retain same-project finish', async () => {
    const result = await finish({ ecodeDir: A.toUpperCase().replaceAll('/', String.fromCharCode(92)) });
    assert.equal(result.success, true); assert.equal(result.workflow_id, WF); return { commands: commands() };
  });

  await test('new src text and legacy source both stop on invalid EL before native build', async () => {
    for (const relativePath of [sourceRel, '代码/legacy.e.txt']) {
      reset(); const file = changed(relativePath);
      file.after_text = ['.版本 2', '.程序集 程序集1', '.子程序 测试', '.如果真 (真)', '调试输出 ()'].join(String.fromCharCode(13, 10));
      changes = [file]; const result = await finish();
      assert.equal(result.stage, 'preflight'); assert.equal(result.success, false);
      assert.equal(result.preflight_findings[0].relativePath, relativePath);
      assert.equal(commandCalls('generate_efile_from_ecode').length, 0); assert.equal(commandCalls('compile_efile').length, 0);
    } return { sourcePaths: [sourceRel, '代码/legacy.e.txt'], nativeBuilds: 0 };
  });

  await test('window XML and text resources skip EL preflight while native maps stay opaque', async () => {
    const xml = changed(formRel), resource = changed('text/readme.txt'), native = changed('project/.native_source_map.json');
    xml.before_text = '<窗口 />'; xml.after_text = ['<窗口>', '<![CDATA[', '如果真 (真)', ']]>', '</窗口>'].join(String.fromCharCode(10));
    resource.before_text = ''; resource.after_text = '如果真 (真)';
    native.before_text = 'PRIVATE_NATIVE_BEFORE'; native.after_text = 'PRIVATE_NATIVE_AFTER';
    changes = [xml, resource, native]; const result = await finish();
    assert.equal(result.success, true); assert.equal(commandCalls('generate_efile_from_ecode').length, 1);
    assert.equal(commandCalls('compile_efile').length, 1); assert.equal(result.changed_files.length, 3);
    const privateChange = result.changed_files.find(file => file.relativePath === native.relative_path);
    assert.match(privateChange.preview, /byte-level change/); assert.doesNotMatch(privateChange.preview, /PRIVATE_NATIVE/);
    assert.equal(privateChange.beforeHash, native.before_hash); assert.equal(privateChange.afterHash, native.after_hash);
    return { changed: result.changed_files.map(file => file.relativePath), nativePreview: privateChange.preview };
  });

  await test('finish rejects project/workflow/snapshot mismatch with explicit state before side effects', async () => {
    const errors = [];
    for (const extra of [{ ecodeDir: B }, { workflowId: 'other' }, { snapshotPath: snapshotPath(B) }, { ecodeDir: B, workflowId: 'other', snapshotPath: snapshotPath() }]) {
      reset(); errors.push(await rejects(() => finish(extra), /workflow_input_state_identity_mismatch/));
      assert.equal(mutating().length, 0); assert.equal(commandCalls('diff_project_snapshot').length, 0);
    } return { variants: errors.length, errors };
  });

  await test('explicit missing malformed truncated and invalid state never falls back', async () => {
    const errors = [];
    for (const variant of ['missing', 'json', 'shape', 'path', 'truncated']) {
      reset(); const at = statePath(A, 'bad');
      if (variant === 'json') files.set(key(at), '{broken json');
      if (variant === 'shape') files.set(key(at), JSON.stringify({ workflowId: WF }));
      if (variant === 'path') files.set(key(at), JSON.stringify(state()));
      if (variant === 'truncated') hooks.set('read_text_file_for_agent', () => ({ content: JSON.stringify(state()), truncated: true }));
      errors.push(await rejects(() => api.finishProjectClosedLoopWorkflow({ workflowStatePath: at, workflowId: WF, ecodeDir: A, snapshotPath: snapshotPath() }), /not_found:|JSON|position|Unexpected|workflow_state_/i));
      assert.equal(mutating().length, 0); assert.equal(commandCalls('diff_project_snapshot').length, 0);
    } return { variants: errors.length, errors };
  });

  await test('state snapshot identity and no-state snapshot location are validated', async () => {
    putState({ ...state(), snapshotPath: snapshotPath(B) });
    const one = await rejects(() => finish(), /workflow_state_path_mismatch/); assert.equal(mutating().length, 0);
    reset({ seed: false }); const two = await rejects(() => api.finishProjectClosedLoopWorkflow({ workflowId: WF, ecodeDir: B, snapshotPath: snapshotPath(A) }), /snapshot_path_identity_mismatch/);
    assert.equal(mutating().length, 0); return { errors: [one, two] };
  });

  await test('finish validates native diff snapshot project workflow count and completeness', async () => {
    const errors = []; for (const patch of [{ project_dir: B }, { workflow_id: 'wrong' }, { file_count: 7 }, { complete: false }]) {
      reset(); hooks.set('diff_project_snapshot', () => ({ snapshot: { ...testManifest(), ...patch }, changes: [] }));
      errors.push(await rejects(() => finish(), /snapshot_identity_or_completeness_mismatch/)); assert.equal(mutating().length, 0);
    } return { variants: errors.length, errors };
  });

  await test('restore requires explicit CAS list and forwards no automatic current hashes', async () => {
    for (const expectedCurrentHashes of [undefined, null, {}]) {
      reset(); await rejects(() => restore({ expectedCurrentHashes }), /expected_current_hashes_required/);
      assert.equal(commandCalls('restore_project_snapshot').length, 0); assert.equal(mutating().length, 0);
    } return { variants: 3 };
  });

  await test('same-project restore preserves explicit modified added deleted CAS and authorization', async () => {
    const expected = [{ relativePath: sourceRel, currentHash: digest('edited source') }, { relativePath: formRel, currentHash: null }, { relativePath: 'image/new.bin', currentHash: digest('added bytes') }];
    restoreResult = { restored_files: [absolute(A, sourceRel), absolute(A, formRel)], restored_count: 2, deleted_files: [absolute(A, 'image/new.bin')], deleted_count: 1 };
    const result = await restore({ expectedCurrentHashes: expected, allowCreateDeleted: true, signal: new AbortController().signal });
    assert.equal(result.success, true); assert.equal(result.workflow_id, WF); assert.equal(key(result.ecode_dir), key(A));
    const read = commandCalls('read_project_snapshot')[0], write = commandCalls('restore_project_snapshot')[0];
    assertIdentityRequest(read.args.request); assertIdentityRequest(write.args.request);
    assert.deepEqual(write.args.request.expectedCurrentHashes, expected); assert.equal(write.args.request.allowCreateDeleted, true);
    for (const call of [read, write]) assert.match(call.args.requestId, /^[a-f0-9-]{36}$/);
    assert.deepEqual(result.restored_files, restoreResult.restored_files); assert.deepEqual(result.deleted_files, restoreResult.deleted_files);
    assert.equal(result.restored_count, 2); assert.equal(result.deleted_count, 1);
    assert.equal(commandCalls('diff_project_snapshot').length, 0); assert.equal(commandCalls('read_text_file_for_agent').length, 1); assert.equal(commandCalls('write_text_file').length, 0);
    return { request: write.args.request, requestIds: [read.args.requestId, write.args.requestId], result: { restored: result.restored_files, deleted: result.deleted_files } };
  });

  await test('restore defaults deletion authorization false and propagates native refusal', async () => {
    hooks.set('restore_project_snapshot', args => { assert.equal(args.request.allowCreateDeleted, false); throw new Error('deletion_not_authorized:image/new.bin'); });
    const error = await rejects(() => restore({ expectedCurrentHashes: [{ relativePath: 'image/new.bin', currentHash: digest('added') }] }), /deletion_not_authorized/);
    assert.equal(commandCalls('restore_project_snapshot').length, 1); assert.equal(commandCalls('write_text_file').length, 0); return { error };
  });

  await test('restore surfaces native stale CAS conflict without silently refreshing it', async () => {
    const expected = [{ relativePath: sourceRel, currentHash: digest('old observation') }];
    hooks.set('restore_project_snapshot', args => { assert.deepEqual(args.request.expectedCurrentHashes, expected); throw new Error('conflict:' + sourceRel); });
    const error = await rejects(() => restore({ expectedCurrentHashes: expected }), /conflict:/); assert.equal(commandCalls('restore_project_snapshot').length, 1);
    assert.equal(commandCalls('diff_project_snapshot').length, 0); assert.equal(commandCalls('write_text_file').length, 0); return { error };
  });

  await test('restore rejects state input and native snapshot identity mismatches', async () => {
    const errors = []; for (const extra of [{ ecodeDir: B }, { workflowId: 'other' }, { snapshotPath: snapshotPath(B) }]) {
      reset(); errors.push(await rejects(() => restore(extra), /workflow_input_state_identity_mismatch/)); assert.equal(mutating().length, 0);
    } reset(); hooks.set('read_project_snapshot', () => ({ ...testManifest(), workflow_id: 'other' }));
    errors.push(await rejects(() => restore(), /snapshot_identity_or_completeness_mismatch/)); assert.equal(mutating().length, 0); return { errors };
  });

  await test('cancellation of each snapshot command forwards its exact requestId and stops later stages', async () => {
    const observed = [];
    for (const command of ['snapshot_project', 'read_project_snapshot', 'diff_project_snapshot', 'restore_project_snapshot']) {
      reset({ seed: command !== 'snapshot_project' }); const controller = new AbortController();
      let began; const ready = new Promise(resolve => { began = resolve; }); let release;
      hooks.set(command, args => { began(args); return new Promise(resolve => { release = resolve; }); });
      const operation = command === 'snapshot_project'
        ? api.startProjectClosedLoopWorkflow({ ecodeDir: A, goal: 'cancel', runBaseline: false, signal: controller.signal }, deps)
        : command === 'diff_project_snapshot' ? finish({ signal: controller.signal }) : restore({ signal: controller.signal });
      const operationResult = operation.then(value => ({ value }), error => ({ error }));
      const started = await Promise.race([ready, new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('snapshot command not reached:' + command)), 1000); timer.unref(); })]);
      assert.match(started.requestId, /^[a-f0-9-]{36}$/); controller.abort();
      const settled = await operationResult; await Promise.resolve();
      const cancelCall = commandCalls('cancel_agent_task').find(call => call.args.requestId === started.requestId); assert(cancelCall, command + ' must cancel exact native request');
      if (command === 'snapshot_project') { assert.equal(settled.value?.ready_for_edit, false); assert.match(settled.value?.next_instruction ?? '', /取消|abort/i); }
      else assert.equal(settled.error?.name, 'AbortError');
      assert.equal(commandCalls('write_text_file').length, 0); assert.equal(commandCalls('generate_efile_from_ecode').length, 0);
      if (command !== 'restore_project_snapshot') assert.equal(commandCalls('restore_project_snapshot').length, 0);
      release(command === 'diff_project_snapshot' ? { snapshot: testManifest(), changes: [] } : command === 'restore_project_snapshot' ? restoreResult : testManifest());
      await Promise.resolve(); observed.push({ command, requestId: started.requestId, cancelled: true });
    } return { observed };
  });
  assert.equal(networkCalls, 0); assert.equal(digest(await readFile(sourcePath)), sourceHash, 'Production TS changed while test ran');
} catch (error) { failures++; logs.push('FATAL ' + String(error.stack ?? error)); }
finally {
  try { clearMocks(); } catch {}
  globalThis.fetch = oldFetch; if (oldWindow) Object.defineProperty(globalThis, 'window', oldWindow); else delete globalThis.window;
  for (const [name, value] of oldEnv) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  await rm(temp, { recursive: true, force: true });
  const unchanged = sourceHash === digest(await readFile(sourcePath));
  const summary = { total: evidence.length, passed: evidence.filter(item => item.status === 'PASS').length, failures, sourceSha256: sourceHash, sourceUnchanged: unchanged, networkCalls, nativeCommandsExecuted: 0 };
  logs.push('SUMMARY ' + JSON.stringify(summary));
  logs.push('EVIDENCE ' + JSON.stringify(evidence));
  await writeFile(logPath, logs.join(String.fromCharCode(10)) + String.fromCharCode(10));
  const link = (relative, label) => '[' + label + '](<' + repo.replaceAll(String.fromCharCode(92), '/') + '/' + relative + '>)';
  const report = [
    '# 生产闭环身份、快照与恢复接线复验', '',
    'Timeline：tree-53ca9c993d207261 / identity、snapshot、verification；共享 task-14。', '',
    '结果：' + summary.passed + '/' + summary.total + ' 个用例通过；失败数 ' + failures + '；测试退出码 ' + (failures ? 1 : 0) + '。', '',
    '入口：' + link('scripts/test-closed-loop-identity.mjs', 'test-closed-loop-identity.mjs') + '；日志与每项实际请求证据：' + link('out/yi-fixes/closed-loop-identity.log', 'closed-loop-identity.log') + '。', '',
    '本测试通过 esbuild 加载未修改的生产 closed-loop-workflow.ts、tauri-task.ts 和 EPL 诊断；仅替换 settings 值与权限元数据函数。原生 Tauri IPC 是受控 DTO fixture，不复制 Rust 文件扫描/恢复算法；编译命令只模拟回复。', '',
    '验证范围：start/native snapshot 写后读回、读取错配拒绝、同工程 finish、project/workflow/state/snapshot 错配与显式坏状态拒绝、restore 必填显式 CAS、增删文件 null/hash 和 allowCreateDeleted 转发、native conflict/refusal 透传，以及四条 native snapshot 命令的 requestId/取消转发。', '',
    ...evidence.map(item => '- ' + item.status + ' — ' + item.name + (item.error ? '：' + item.error.split(String.fromCharCode(10))[0] : '')), '',
    '源码 SHA-256：`' + sourceHash + '`；运行期间未变化：' + unchanged + '；networkCalls=' + networkCalls + '。', '',
    '证据边界：通过只证明生产 TypeScript 编排、输入拒绝和 IPC 参数/回包契约；模拟恢复结果不是 Rust 磁盘恢复成功，不能证明 junction、原始字节、批量 CAS 或原生取消已执行。未启动 IDE/GUI，未运行 cargo/e2txt/ecl，也未修改生产文件。', '',
    '临时落点：项目内 .tmp/yi-fixes/identity/closed-loop-identity-*，finally 已清理；只留下授权的新测试、报告和日志。', '',
  ].join(String.fromCharCode(10));
  await writeFile(reportPath, report);
  for (const line of logs) if (!line.startsWith('EVIDENCE ')) process.stdout.write(line + String.fromCharCode(10));
  if (failures) process.exitCode = 1;
}
