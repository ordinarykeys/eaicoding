import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { build } from 'esbuild';
import { AgentRuntime } from '../runtime/agent-runtime.mjs';

// Run the real runtime and compile the production tool/history entrypoints.
// Only native IPC, stores and unrelated archive/knowledge dependencies are mocks.
// Native replies are canned receipts: filesystem/rollback algorithms live in Rust tests.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixtureKey = Symbol.for('eaicoding.test.agent-tool-integration');
const previousGlobal = Object.getOwnPropertyDescriptor(globalThis, fixtureKey);
const fixtureRef = "const fixture = globalThis[Symbol.for('eaicoding.test.agent-tool-integration')];";
const replacements = new Map([
  ['@tauri-apps/api/core', fixtureRef + ' export const invoke = (command, args) => fixture.invoke(command, args);'],
  ['@tauri-apps/plugin-dialog', fixtureRef + " export const open = () => { throw new Error('Unexpected native dialog'); }; export const save = options => fixture.save(options);"],
  ['@/stores/chat', fixtureRef + ' export const useChatStore = { getState: () => fixture.chat };'],
  ['@/stores/settings', fixtureRef + ' export const useSettingsStore = { getState: () => fixture.settings };'],
  ['./tool-output-tools', 'export const toolOutputTools = [];'],
  ['@/services/agent/knowledge/jingyi-data', 'export const JINGYI_ITEMS = [];'],
  ['@/services/agent/knowledge/jingyi-docs', "export const enrichJingyiItemsWithDocs = () => { throw new Error('Unexpected documentation search'); };"],
  ['@/services/agent/knowledge/jingyi-vector-search', "export const semanticSearchJingyiModule = () => { throw new Error('Unexpected vector search'); };"],
  ['@/services/knowledge/module-search', "export const searchUserModules = () => { throw new Error('Unexpected module search'); };"],
]);
const compiled = await build({
  absWorkingDir: root, write: false, bundle: true, platform: 'node', format: 'esm', target: 'node22',
  tsconfigRaw: { compilerOptions: { baseUrl: root, paths: { '@/*': ['src/*'] } } },
  stdin: { resolveDir: root, loader: 'ts', contents: [
    "export * from './src/services/session-history';",
    "export { executeTool, isReadOnlyTool } from './src/services/agent/tools';",
    "export { EXTENSION_TOOLS, COMMAND_TOOL_NAMES, prepareExtensions, extensionRequest } from './src/services/agent/extensions';",
  ].join('\n') },
  plugins: [{ name: 'agent-tool-integration-fixture', setup(builder) {
    builder.onResolve({ filter: /.*/ }, args => replacements.has(args.path) ? { path: args.path, namespace: 'integration-fixture' } : undefined);
    builder.onLoad({ filter: /.*/, namespace: 'integration-fixture' }, args => ({ contents: replacements.get(args.path), loader: 'js' }));
  } }],
});
const moduleUrl = 'data:text/javascript;base64,' + Buffer.from(compiled.outputFiles[0].contents).toString('base64');
let fixtureSequence = 0;
after(() => {
  if (previousGlobal) Object.defineProperty(globalThis, fixtureKey, previousGlobal);
  else delete globalThis[fixtureKey];
});
// Windows may need a cold Add-Type launcher compile before the first real child.
// That startup has its own 90s bound and is deliberately outside command runtime.
const check = (name, run) => test(name, { timeout: 120000 }, run);
const config = (commandsEnabled = true) => ({ skillDirectories: [], disabledSkills: [], additionalRoots: [], commandsEnabled, allowedExecutables: [process.execPath], mcpServers: [], idleTimeoutSeconds: 600 });
const nodeCommand = source => ({ executable: process.execPath, args: ['-e', source], timeoutMs: 15000 });
const idleCommand = () => nodeCommand('process.stdout.write("READY\\n"); process.stdin.resume();');
const copy = value => structuredClone(value);
const historyCalls = (env, command) => env.calls.filter(call => call.command === command);
async function within(promise, label, milliseconds = 5000) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Timed out: ' + label)), milliseconds); })]); }
  finally { clearTimeout(timer); }
}
function assertExited(pid) {
  assert(Number.isSafeInteger(pid) && pid > 0, 'a real child PID must be observed before cancellation');
  assert.throws(() => process.kill(pid, 0), error => error.code === 'ESRCH', 'child must be gone when cleanup returns');
}
async function withRuntime(run) {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'eaicoding-tool-runtime-'));
  const runtime = new AgentRuntime(), settings = config();
  const request = input => runtime.operate(input, settings);
  try { await run({ runtime, settings, temp, request }); }
  finally { try { await runtime.close(); } finally { await rm(temp, { recursive: true, force: true }); } }
}
async function readUntil(request, scopeId, jobId, predicate, cursor = 0) {
  const deadline = Date.now() + 5000; let stdout = '', stderr = '', page;
  do {
    page = await request({ operation: 'job.read', scopeId, jobId, cursor, maxChars: 30000, waitMs: 100 });
    stdout += page.stdout; stderr += page.stderr; cursor = page.nextCursor;
    if (predicate({ ...page, stdout, stderr })) return { ...page, stdout, stderr };
    assert.equal(page.status, 'running', 'child exited before the expected output: ' + stdout + stderr);
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for child output: ' + stdout + stderr);
}
async function runningCommand(runtime, request, scopeId) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const job = runtime.jobs.list(scopeId).jobs[0];
    if (job) return readUntil(request, scopeId, job.jobId, page => page.stdout.includes('READY'));
    await delay(10);
  }
  assert.fail('Synchronous command never entered the real process manager');
}

await check('synchronous runtime commands report actual exit status and forget private job records', async () => {
  await withRuntime(async ({ runtime, request, temp }) => {
    await request({ operation: 'scope.open', scopeId: 'sync', workspaceRoot: temp });
    const success = await request({ operation: 'command.run', scopeId: 'sync', ...nodeCommand('process.stdout.write("actual stdout"); process.stderr.write("actual stderr");') });
    assert.equal(success.success, true); assert.equal(success.exitCode, 0);
    assert.equal(success.stdout, 'actual stdout'); assert.equal(success.stderr, 'actual stderr');
    const failed = await request({ operation: 'command.run', scopeId: 'sync', ...nodeCommand('process.stderr.write("exit-seven"); process.exitCode = 7;') });
    assert.equal(failed.success, false); assert.equal(failed.exitCode, 7); assert.equal(failed.stderr, 'exit-seven');
    assert.deepEqual(runtime.jobs.list('sync').jobs, [], 'synchronous jobs must not consume the retained-job budget');
  });
});

if (process.platform === 'win32') await check('allowlisted Node and CMD names resolve on PATH and preserve arguments', async () => {
  await withRuntime(async ({ settings, request, temp }) => {
    const scopeId = 'command-names', bin = path.join(temp, 'bin'), shim = 'eaicoding-probe.cmd';
    await mkdir(bin);
    await writeFile(path.join(bin, shim), '@echo off\r\necho [%~1][%~2]\r\n');
    settings.allowedExecutables = ['node', shim];
    await request({ operation: 'scope.open', scopeId, workspaceRoot: temp });
    const originalPath = process.env.PATH;
    try {
      process.env.PATH = [bin, path.dirname(process.execPath), originalPath].filter(Boolean).join(path.delimiter);
      const node = await request({ operation: 'command.run', scopeId, executable: 'node', args: ['--version'] });
      assert.equal(node.success, true); assert.equal(node.stdout.trim(), process.version);
      const cmd = await request({ operation: 'command.run', scopeId, executable: shim, args: ['first', 'two words'] });
      assert.equal(cmd.success, true); assert.equal(cmd.stdout.trim(), '[first][two words]');
    } finally {
      if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath;
    }
  });
});

for (const boundary of ['scope.close', 'read-only', 'configure-disabled']) {
  await check('synchronous command is stopped by ' + boundary + ' before cleanup returns', async () => {
    await withRuntime(async ({ runtime, settings, request, temp }) => {
      const scopeId = 'cancel-' + boundary;
      await request({ operation: 'scope.open', scopeId, workspaceRoot: temp });
      const pending = request({ operation: 'command.run', scopeId, ...idleCommand() }).then(value => ({ value }), error => ({ error }));
      const job = await runningCommand(runtime, request, scopeId);
      if (boundary === 'scope.close') await within(request({ operation: 'scope.close', scopeId }), boundary);
      else if (boundary === 'read-only') await within(request({ operation: 'scope.update', scopeId, permissionMode: 'read-only' }), boundary);
      else { settings.commandsEnabled = false; await within(runtime.operate({ operation: 'configure' }, settings), boundary); }
      const outcome = await within(pending, 'cancelled synchronous result');
      assert(outcome.error || outcome.value.success === false, 'a revoked running command cannot report success');
      assertExited(job.pid); assert.equal(runtime.jobs.list(scopeId).totalCount, 0);
      await assert.rejects(request({ operation: 'command.run', scopeId, ...nodeCommand('process.exitCode = 0;') }), /权限已失效|只读模式|命令执行未启用/);
    });
  });
}

await check('background commands preserve stdin after start, read incremental output and isolate scopes', async () => {
  await withRuntime(async ({ runtime, request, temp }) => {
    for (const scopeId of ['owner', 'other']) await request({ operation: 'scope.open', scopeId, workspaceRoot: temp });
    const controller = new AbortController();
    const started = await request({ operation: 'command.start', scopeId: 'owner', signal: controller.signal, ...nodeCommand([
      'process.stdout.write("READY\\n");',
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", value => process.stdout.write("echo:" + value));',
      'process.stdin.on("end", () => process.stderr.write("EOF\\n"));',
    ].join('\n')) });
    controller.abort(); // Returning from the start call must detach its lifetime signal.
    const first = await readUntil(request, 'owner', started.jobId, page => page.stdout.includes('READY'));
    assert.equal(first.status, 'running'); assert.equal((await request({ operation: 'job.list', scopeId: 'owner' })).activeCount, 1);
    assert.equal((await request({ operation: 'job.list', scopeId: 'other' })).totalCount, 0);
    for (const operation of ['job.read', 'job.write', 'job.cancel']) {
      await assert.rejects(request({ operation, scopeId: 'other', jobId: started.jobId, input: 'intruder\n' }), error => error.code === 'PROCESS_JOB_NOT_FOUND');
    }
    const written = await request({ operation: 'job.write', scopeId: 'owner', jobId: started.jobId, input: '你好\n' });
    assert.equal(written.bytesWritten, Buffer.byteLength('你好\n'));
    const echoed = await readUntil(request, 'owner', started.jobId, page => page.stdout.includes('echo:你好\n'), first.nextCursor);
    assert(!echoed.stdout.includes('READY'), 'cursor continuation must not repeat consumed output');
    await request({ operation: 'job.write', scopeId: 'owner', jobId: started.jobId, closeStdin: true });
    const finished = await within(runtime.jobs.wait('owner', started.jobId), 'stdin EOF exit');
    assert.equal(finished.success, true); assert.equal(finished.exitCode, 0); assert.equal(finished.stdinClosed, true);
    const end = await request({ operation: 'job.read', scopeId: 'owner', jobId: started.jobId, cursor: echoed.nextCursor });
    assert.equal(end.stdout, ''); assert.equal(end.stderr, 'EOF\n'); assert.equal(end.status, 'completed'); assertExited(started.pid);
    await assert.rejects(request({ operation: 'job.write', scopeId: 'owner', jobId: started.jobId, input: 'late' }), error => error.code === 'PROCESS_STDIN_CLOSED');
    const cancelled = await request({ operation: 'command.start', scopeId: 'other', ...idleCommand() });
    const receipt = await request({ operation: 'job.cancel', scopeId: 'other', jobId: cancelled.jobId });
    assert.equal(receipt.cancelled, true); assert.equal(receipt.status, 'cancelled'); assertExited(cancelled.pid);
  });
});

async function fixture(run, { commandsEnabled = true, readOnly = false } = {}) {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'eaicoding-tool-history-'));
  const workspaceRoot = path.join(temp, 'workspace'), outsideRoot = path.join(temp, 'outside');
  const runtime = new AgentRuntime(), scopes = new Set(), controllers = new Map();
  let api;
  const env = { runtime, calls: [], operations: new Map(), completeFailures: [], config: config(commandsEnabled), settings: {}, checkpointSequence: 0,
    batchReply: { success: true, dry_run: false, source_changes: [] } };
  const session = { id: 'integration-session', title: 'Integration fixture', permissionMode: readOnly ? 'read-only' : 'danger-full-access', messages: [], createdAt: 1, updatedAt: 1 };
  env.chat = { sessions: [session], updateMessage(sessionId, messageId, patch) {
    assert.equal(sessionId, session.id); const message = session.messages.find(value => value.id === messageId); assert(message); Object.assign(message, copy(patch));
  } };
  env.invoke = async (command, args) => {
    env.calls.push({ command, args: copy(args) });
    const request = args?.request;
    const contextProbe = { root: '', root_source: 'missing', exists: false, is_compile_ready: false, tools: [], lib_dir: '', ecom_dir: '', static_lib_dir: '', support_library_files: 0, module_files: 0, warnings: [] };
    if (command === 'agent_runtime_settings') return copy(env.config);
    if (command === 'agent_runtime_request') {
      if (args.input?.operation === 'scope.command.open') return { commandId: 'fixture-context-command' };
      const controller = new AbortController(); if (args.requestId) controllers.set(args.requestId, controller);
      try { return await runtime.operate({ ...args.input, signal: controller.signal }, env.config); }
      finally { if (args.requestId) controllers.delete(args.requestId); }
    }
    if (command === 'prepare_agent_context') return { instructions: { files: [], oversized: [], notes: [] }, probe: contextProbe };
    if (command === 'probe_easy_language_env') return contextProbe;
    if (command === 'cancel_agent_task') { controllers.get(args.requestId)?.abort(); return; }
    if (command === 'session_history_checkpoint') return { checkpointId: 'checkpoint-' + ++env.checkpointSequence };
    if (command === 'session_history_seal') return;
    if (command === 'session_history_prepare') { assert(!env.operations.has(request.operationId)); env.operations.set(request.operationId, copy(request)); return; }
    if (command === 'session_history_complete' || command === 'session_history_cancel_operation') {
      const prepared = env.operations.get(request.operationId); assert(prepared, 'completion requires a pending native preparation');
      assert.equal(request.sessionId, prepared.sessionId); assert.equal(request.checkpointId, prepared.checkpointId);
      if (command === 'session_history_complete' && env.completeFailures.length) throw env.completeFailures.shift();
      env.operations.delete(request.operationId); return;
    }
    if (command === 'write_text_file') return { path: args.filePath, bytes: Buffer.byteLength(args.content), source_change: { path: args.filePath, before: 'old\n', after: args.content } };
    if (command === 'apply_text_patch_for_agent') return { path: args.filePath, replacements: 1, changed: true };
    if (command === 'apply_batch_edit_for_agent') return copy({ ...env.batchReply, dry_run: args.dryRun });
    throw new Error('Unexpected native IPC: ' + command);
  };
  try {
    await mkdir(workspaceRoot); await mkdir(outsideRoot);
    await writeFile(path.join(workspaceRoot, 'search.txt'), 'first line\nneedle integration evidence\n', 'utf8');
    globalThis[fixtureKey] = env; api = await import(moduleUrl + '#fixture-' + ++fixtureSequence);
    const history = await api.captureSessionCheckpoint(session, workspaceRoot, 'first-message');
    session.messages.push({ id: 'first-message', role: 'user', content: 'fixture', timestamp: 1, historyCheckpointId: history.checkpointId });
    const openScope = async (scopeId, options = {}) => {
      scopes.add(scopeId);
      const prepared = await api.prepareExtensions({ scopeId, workspaceRoot, readOnly, permissionMode: readOnly ? 'read-only' : 'danger-full-access', sessionId: session.id, ...options });
      return { scopeId, sessionId: session.id, userInput: 'integration request', allowDialog: false, workspaceRoot, permissionMode: readOnly ? 'read-only' : 'danger-full-access', readOnly, extensionTools: prepared.tools };
    };
    const ctx = await openScope('scope-main'); let toolSequence = 0;
    const execute = (name, args, context = ctx) => api.executeTool(name, 'integration-tool-' + ++toolSequence, args, context);
    const closeScope = async scopeId => { await api.extensionRequest({ operation: 'scope.close', scopeId }); await api.completeScopeHistory(scopeId); };
    await run({ api, env, session, history, ctx, workspaceRoot, outsideRoot, openScope, closeScope, execute });
  } finally {
    try {
      await runtime.close();
      if (api) { env.completeFailures.length = 0; for (const scopeId of scopes) await api.completeScopeHistory(scopeId); }
    } finally { await rm(temp, { recursive: true, force: true }); }
  }
}

await check('pack target approval precedes execution and uses the selected .e path', async () => {
  await fixture(async ({ env, execute, workspaceRoot, ctx }) => {
    const originalPath = path.join(workspaceRoot, '原件.e');
    const copyPath = path.join(workspaceRoot, '工程副本.e');
    const outputs = [];
    const invoke = env.invoke;
    env.invoke = async (command, args) => {
      if (command === 'session_history_native_paths') {
        const resolved = args.request.args;
        const outputPath = resolved.outputPath || originalPath;
        return { args: { ...resolved, outputPath }, paths: [outputPath] };
      }
      if (command !== 'generate_efile_from_ecode') return invoke(command, args);
      outputs.push(args.outputPath);
      return { success: true, output_path: args.outputPath, ecode_dir: workspaceRoot, files: [], stdout: '', stderr: '' };
    };
    const pack = (decision, args = {}) => execute('generate_efile_from_ecode', { ecode_dir: workspaceRoot, ...args }, {
      ...ctx, allowDialog: true, requestPackTarget: async request => {
        assert.equal(request.packTarget, true);
        assert.equal(request.targetPath, args.output_path ?? originalPath);
        return decision;
      },
    });
    assert.equal((await pack({ verdict: 'reject' })).ok, false);
    env.save = async () => null;
    assert.equal((await pack({ verdict: 'approve', saveAs: true })).ok, false);
    assert.deepEqual(outputs, []);
    env.save = async () => originalPath;
    assert.equal((await pack({ verdict: 'approve', saveAs: true })).ok, false);
    assert.deepEqual(outputs, []);
    env.save = async () => copyPath;
    const copy = await pack({ verdict: 'approve', saveAs: true });
    assert.equal(copy.ok, true, copy.error);
    assert.equal(copy.content.pack_target, 'save-as');
    assert.equal((await pack({ verdict: 'approve' })).ok, true);
    assert.equal((await pack({ verdict: 'approve' }, { output_path: copyPath })).ok, true);
    assert.deepEqual(outputs, [copyPath, originalPath, copyPath]);
  });
});

await check('finish_project_closed_loop inherits the link mode unless explicitly overridden', async () => {
  await fixture(async ({ env, execute, workspaceRoot }) => {
    const workflowId = 'link_mode';
    const base = path.join(workspaceRoot, '.eagent', 'closed-loop', workflowId);
    const state = { workflowId, ecodeDir: workspaceRoot, modulePaths: [], statePath: base + '.state.json', snapshotPath: base + '.snapshot.json' };
    const invoke = env.invoke;
    const compiled = [];
    let savedMode;
    env.invoke = async (command, args) => {
      if (command === 'session_history_native_paths') return { args: args.request.args, paths: [workspaceRoot] };
      if (command === 'read_text_file_for_agent') {
        if (savedMode === undefined || !args.filePath.endsWith('.state.json')) throw new Error('not_found:' + args.filePath);
        return { content: JSON.stringify({ ...state, staticLink: savedMode }), code_hash: 'a'.repeat(64) };
      }
      if (command === 'diff_project_snapshot') return { changes: [], snapshot: {
        version: 1, workflow_id: workflowId, project_dir: workspaceRoot, complete: true, file_count: 0, files: [],
      } };
      if (command === 'compile_efile') compiled.push(args.staticLink);
      if (command === 'generate_efile_from_ecode' || command === 'compile_efile') return { success: true, output_path: args.outputPath, stdout: '', stderr: '' };
      return invoke(command, args);
    };
    for (const [mode, overrides, expected] of [
      [false, {}, false], [false, { static_link: true }, true],
      [true, { static_link: false }, false], [undefined, {}, true],
    ]) {
      savedMode = mode;
      const result = await execute('finish_project_closed_loop', { workflow_id: workflowId, ecode_dir: workspaceRoot, ...overrides });
      assert.equal(result.ok, true, result.error);
      assert.deepEqual(compiled.splice(0), [expected], `stored=${mode}, explicit=${overrides.static_link}`);
    }
  });
});

await check('single-file patches only split on marker lines and require an explicit replacement', async () => {
  await fixture(async ({ env, execute, workspaceRoot }) => {
    const pathName = path.join(workspaceRoot, 'search.txt');
    const patch = [`PATH: ${pathName}`, '<<<<<<< SEARCH', 'prefix=======suffix', '=======', 'a >>>>>>> REPLACE b', 'last', '>>>>>>> REPLACE'].join('\r\n');
    const apply = args => execute('apply_search_replace', { expected_hash: 'a'.repeat(64), ...args });
    const result = await apply({ patch });
    assert.equal(result.ok, true, result.error);
    const edits = () => env.calls.filter(call => call.command === 'apply_text_patch_for_agent').map(call => call.args);
    assert.equal(edits()[0].filePath, pathName);
    assert.equal(edits()[0].search, 'prefix=======suffix');
    assert.equal(edits()[0].replace, 'a >>>>>>> REPLACE b\r\nlast');
    assert.equal((await apply({ patch: patch + '\n' + patch })).ok, false);
    assert.equal((await apply({ path: pathName, search: 'first' })).ok, false);
    assert.equal(edits().length, 1);
    const deletion = await apply({ path: pathName, search: 'first', replace: '', patch: '' });
    assert.equal(deletion.ok, true, deletion.error);
    assert.equal(edits()[1].replace, '');
  });
});

await check('disabled command settings hide every command/terminal tool while searches remain usable in read-only mode', async () => {
  await fixture(async ({ api, env, ctx, execute }) => {
    for (const name of api.COMMAND_TOOL_NAMES) assert(!Object.hasOwn(ctx.extensionTools, name), name + ' must be hidden');
    for (const name of ['search_workspace', 'find_workspace_files']) assert(api.isReadOnlyTool(name, ctx.extensionTools), name + ' must stay read-only');
    const searched = await execute('search_workspace', { query: 'needle', include: ['**/*.txt'] });
    assert.equal(searched.ok, true, searched.error); assert.match(JSON.stringify(searched.content), /needle integration evidence/);
    const found = await execute('find_workspace_files', { pattern: '**/*.txt' });
    assert.equal(found.ok, true, found.error); assert.match(JSON.stringify(found.content), /search[.]txt/);
    assert.equal(historyCalls(env, 'session_history_prepare').length, 0);
    const denied = await execute('run_command', nodeCommand('process.exitCode = 0;'));
    assert.equal(denied.ok, false); assert.match(denied.error, /只读模式|unknown tool/);
  }, { commandsEnabled: false, readOnly: true });
});

await check('production tool schemas reject model-selected scope, request and permission metadata before dispatch', async () => {
  await fixture(async ({ env, execute, workspaceRoot }) => {
    const examples = [
      ['search_workspace', { query: 'needle' }], ['run_command', nodeCommand('process.exitCode = 0;')],
      ['start_command', idleCommand()], ['apply_batch_edit', { edits: [{ operation: 'create', path: path.join(workspaceRoot, 'create.e'), content: 'new' }] }],
    ];
    for (const [name, args] of examples) for (const [reserved, value] of Object.entries({ scopeId: 'other-scope', operation: 'scope.close', requestId: 'forged-request', agentPermission: { scopeId: 'other', callId: 'forged' } })) {
      const before = env.calls.length; const result = await execute(name, { ...args, [reserved]: value });
      assert.equal(result.ok, false, name + '/' + reserved); assert.match(result.error, /Schema|未知批量编辑参数/);
      assert.equal(env.calls.length, before, 'invalid metadata must not even open a runtime permission call');
    }
    assert.equal(env.runtime.jobs.list('scope-main').totalCount, 0); assert.equal(env.operations.size, 0);
  });
});

await check('synchronous command tools with a live scope keep history pending until scope cleanup', async () => {
  await fixture(async ({ api, env, ctx, session, workspaceRoot, execute, closeScope }) => {
    for (const name of ['run_command', 'run_tests']) {
      const result = await execute(name, nodeCommand('process.stdout.write("sync scope receipt");'));
      assert.equal(result.ok, true, result.error); assert.equal(result.content.success, true); assert.equal(result.content.stdout, 'sync scope receipt');
      assert.equal(env.runtime.jobs.list(ctx.scopeId).totalCount, 0, 'the synchronous child has exited and its job is forgotten');
      assert.equal(historyCalls(env, 'session_history_prepare').length, 1); assert.equal(historyCalls(env, 'session_history_complete').length, 0);
      assert.equal(env.operations.size, 1, 'successful return must not release scope-owned history protection');
    }
    await assert.rejects(api.captureSessionCheckpoint(session, workspaceRoot, 'blocked-after-sync-return'), /后台工具尚未清理/);
    await closeScope(ctx.scopeId); assert.equal(env.operations.size, 0); assert.equal(historyCalls(env, 'session_history_complete').length, 1);
    await api.captureSessionCheckpoint(session, workspaceRoot, 'after-sync-cleanup');
  });
});

await check('background history stays pending after start and covers subsequent save, batch and synchronous command writes', async () => {
  await fixture(async ({ api, env, ctx, session, history, workspaceRoot, outsideRoot, execute, closeScope }) => {
    const started = await execute('start_command', idleCommand()); assert.equal(started.ok, true, started.error);
    assert.equal(historyCalls(env, 'session_history_prepare').length, 1); assert.equal(historyCalls(env, 'session_history_complete').length, 0);
    assert.deepEqual(historyCalls(env, 'session_history_prepare')[0].args.request.paths, [workspaceRoot]);
    assert.equal(env.operations.size, 1); assert.equal(session.messages[0].historyBroadChanges, true); assert.equal(history.broadChanges, true);
    const saved = await execute('save_text_file', { path: path.join(workspaceRoot, 'save.e'), content: 'saved\n', expected_hash: 'a'.repeat(64) });
    assert.equal(saved.ok, true, saved.error); assert.equal(saved.sourceChange.after, 'saved\n');
    const moved = await execute('apply_batch_edit', { edits: [{ operation: 'move', path: path.join(workspaceRoot, 'old.e'), destination: path.join(workspaceRoot, 'new.e'), expected_hash: 'b'.repeat(64) }] });
    assert.equal(moved.ok, true, moved.error);
    const command = await execute('run_command', nodeCommand('process.stdout.write("covered command");'));
    assert.equal(command.ok, true, command.error); assert.equal(command.content.stdout, 'covered command');
    assert.equal(historyCalls(env, 'session_history_prepare').length, 1, 'covered native and broad writes must reuse the pending root');
    assert.equal(historyCalls(env, 'session_history_complete').length, 0, 'short tools must not complete background protection');
    const external = path.join(outsideRoot, 'moved.e');
    const mixed = await execute('apply_batch_edit', { edits: [{ operation: 'move', path: path.join(workspaceRoot, 'inside.e'), destination: external, expected_hash: 'c'.repeat(64) }] });
    assert.equal(mixed.ok, true, mixed.error);
    assert.deepEqual(historyCalls(env, 'session_history_prepare')[1].args.request.paths, [external], 'a mixed move must still protect its external destination');
    const sibling = workspaceRoot + '-sibling/source.e';
    assert.equal(await api.withHistoryOperation(session.id, 'mixed-broad-write', [path.join(workspaceRoot, 'covered.e'), sibling], async () => 'done'), 'done');
    assert.deepEqual(historyCalls(env, 'session_history_prepare')[2].args.request.paths, [sibling], 'prefix siblings are outside the covered root');
    assert.equal(env.operations.size, 1, 'only the long-running root remains pending');
    await closeScope(ctx.scopeId); assertExited(started.content.pid); assert.equal(env.operations.size, 0);
    assert.equal(historyCalls(env, 'session_history_complete').length, 3);
  });
});

await check('same-checkpoint scopes share one pending root, reject checkpoint changes and complete on the last reference', async () => {
  await fixture(async ({ api, env, ctx, session, history, workspaceRoot, openScope, closeScope, execute }) => {
    const second = await openScope('scope-second');
    const firstJob = await execute('start_command', idleCommand()); const secondJob = await execute('start_command', idleCommand(), second);
    assert.equal(firstJob.ok, true, firstJob.error); assert.equal(secondJob.ok, true, secondJob.error);
    assert.equal(historyCalls(env, 'session_history_prepare').length, 1); assert.equal(env.operations.size, 1);
    await assert.rejects(api.captureSessionCheckpoint(session, workspaceRoot, 'blocked-message'), /后台工具尚未清理/);
    assert.equal(historyCalls(env, 'session_history_checkpoint').length, 1); assert.equal(historyCalls(env, 'session_history_seal').length, 0);
    assert.equal(api.getHistoryContext(session.id).checkpointId, history.checkpointId);
    await closeScope(ctx.scopeId); assertExited(firstJob.content.pid);
    assert.equal(historyCalls(env, 'session_history_complete').length, 0); assert.equal(env.operations.size, 1);
    await assert.rejects(api.captureSessionCheckpoint(session, workspaceRoot, 'still-blocked'), /后台工具尚未清理/);
    await closeScope(second.scopeId); assertExited(secondJob.content.pid);
    assert.equal(historyCalls(env, 'session_history_complete').length, 1); assert.equal(env.operations.size, 0);
    const next = await api.captureSessionCheckpoint(session, workspaceRoot, 'next-message');
    assert.notEqual(next.checkpointId, history.checkpointId); assert.equal(historyCalls(env, 'session_history_seal').length, 1);
  });
});

await check('history completion failure after scope cleanup retains protection and can be retried', async () => {
  await fixture(async ({ api, env, ctx, session, workspaceRoot, execute }) => {
    const started = await execute('start_command', idleCommand()); assert.equal(started.ok, true, started.error);
    await api.extensionRequest({ operation: 'scope.close', scopeId: ctx.scopeId }); assertExited(started.content.pid);
    env.completeFailures.push(new Error('fixture native completion failed'));
    await assert.rejects(api.completeScopeHistory(ctx.scopeId), /fixture native completion failed/);
    assert.equal(env.operations.size, 1); assert.equal(historyCalls(env, 'session_history_prepare').length, 1);
    await assert.rejects(api.captureSessionCheckpoint(session, workspaceRoot, 'blocked-after-failed-complete'), /后台工具尚未清理/);
    await api.completeScopeHistory(ctx.scopeId); assert.equal(env.operations.size, 0);
    assert.equal(historyCalls(env, 'session_history_complete').length, 2);
    assert.equal(historyCalls(env, 'session_history_prepare').length, 1, 'retry must finish the original receipt');
    await api.completeScopeHistory(ctx.scopeId); assert.equal(historyCalls(env, 'session_history_complete').length, 2, 'successful completion is idempotent');
    await api.captureSessionCheckpoint(session, workspaceRoot, 'unblocked-after-retry');
  });
});

await check('batch native receipts expose create/delete/move sourceChanges only for applied edits', async () => {
  await fixture(async ({ env, workspaceRoot, execute }) => {
    const created = path.join(workspaceRoot, 'created.e'), deleted = path.join(workspaceRoot, 'deleted.e');
    const oldPath = path.join(workspaceRoot, 'old.e'), newPath = path.join(workspaceRoot, 'new.e');
    const sourceChanges = [{ path: created, before: null, after: 'created\n' }, { path: deleted, before: 'deleted\n', after: null },
      { path: oldPath, before: 'moved\n', after: null }, { path: newPath, before: null, after: 'moved\n' }];
    const omitted = { path: path.join(workspaceRoot, 'large.e'), before: null, after: null, content_omitted: true };
    env.batchReply = { success: true, dry_run: false, source_changes: [...sourceChanges, omitted] };
    const edits = [{ operation: 'create', path: created, content: 'created\n' }, { operation: 'delete', path: deleted, expected_hash: 'd'.repeat(64) },
      { operation: 'move', path: oldPath, destination: newPath, expected_hash: 'e'.repeat(64) },
      { operation: 'update', path: omitted.path, content: 'large native receipt', expected_hash: 'f'.repeat(64) }];
    const applied = await execute('apply_batch_edit', { edits }); assert.equal(applied.ok, true, applied.error);
    assert.deepEqual(applied.sourceChanges, sourceChanges); assert(!Object.hasOwn(applied.content, 'source_changes'));
    assert(!applied.sourceChanges.some(change => change.path === omitted.path), 'omitted large-file images must not appear as deletions in UI review');
    assert.deepEqual(historyCalls(env, 'session_history_prepare')[0].args.request.paths, [created, deleted, oldPath, newPath, omitted.path]);
    const preview = await execute('preview_batch_edit', { edits }); const dryRun = await execute('apply_batch_edit', { edits, dry_run: true });
    for (const result of [preview, dryRun]) {
      assert.equal(result.ok, true, result.error); assert.equal(result.content.dry_run, true); assert.equal(result.sourceChanges, undefined);
      assert.deepEqual(result.content.source_changes, [...sourceChanges, omitted], 'the model must receive the native preview even when no applied UI diff is emitted');
    }
    assert.equal(historyCalls(env, 'session_history_prepare').length, 1); assert.equal(historyCalls(env, 'session_history_complete').length, 1);
    const native = historyCalls(env, 'apply_batch_edit_for_agent');
    assert.deepEqual(native.map(call => call.args.dryRun), [false, true, true]); assert.deepEqual(native[0].args.edits, edits);
  });
});
