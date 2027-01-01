import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// Exercise the actual RegisteredTools and JSON Schema. Only IPC/history transport
// and UI stores are replaced; permission signals use the production WeakMap helper.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const key = Symbol.for('eaicoding.test.batch-edit-tools');
const previous = Object.getOwnPropertyDescriptor(globalThis, key);
const env = { calls: [], history: [], protectedWrite: true, response: { success: true }, resolved: null };
env.native = async (route, command, args, signal) => { env.calls.push({ route, command, args: structuredClone(args), signal }); return env.response; };
globalThis[key] = env;
const fixture = "const fixture = globalThis[Symbol.for('eaicoding.test.batch-edit-tools')];";
const mocks = new Map([
  ['@tauri-apps/api/core', fixture + " export const invoke = (command, args) => fixture.native('core', command, args);"],
  ['@/services/tauri-task', fixture + " export const throwIfAborted = signal => signal?.throwIfAborted(); export const invokeTask = (command, args, signal) => fixture.native('task', command, args, signal);"],
  ['@/services/session-history', fixture + " export const invokeHistoryNative = (command, args, signal, action) => { fixture.history.push({ command, args: structuredClone(args), signal }); return action(fixture.resolved ?? args, fixture.protectedWrite); };"],
  ['@/stores/chat', 'export const useChatStore = { getState: () => ({ sessions: [] }) };'],
  ['@/stores/settings', 'export const useSettingsStore = { getState: () => ({}) };'],
]);
const compiled = await build({
  absWorkingDir: root, write: false, bundle: true, platform: 'node', format: 'esm', target: 'node22',
  tsconfigRaw: { compilerOptions: { baseUrl: root, paths: { '@/*': ['src/*'] } } },
  stdin: { resolveDir: root, loader: 'ts', contents: [
    "export { batchEditTools, batchEditNativeArgs } from './src/services/agent/batch-edit-tools';",
    "export { validateToolArguments } from './src/services/agent/tool-schema';",
    "export { bindPermissionSignal } from './src/services/permissions';",
  ].join('\n') },
  plugins: [{ name: 'batch-edit-boundary-fixture', setup(builder) {
    builder.onResolve({ filter: /.*/ }, args => mocks.has(args.path) ? { path: args.path, namespace: 'batch-fixture' } : undefined);
    builder.onLoad({ filter: /.*/, namespace: 'batch-fixture' }, args => ({ contents: mocks.get(args.path), loader: 'js' }));
  } }],
});
const api = await import('data:text/javascript;base64,' + Buffer.from(compiled.outputFiles[0].contents).toString('base64'));
const apply = api.batchEditTools.find(tool => tool.definition.name === 'apply_batch_edit');
const preview = api.batchEditTools.find(tool => tool.definition.name === 'preview_batch_edit');
const sha = 'a'.repeat(64);
const update = overrides => ({ path: 'D:/workspace/原始.txt', operation: 'update', expected_hash: sha, replacements: [{ search: '旧文本\r\n', replace: '新文本\r\n' }], ...overrides });
const context = signal => ({ sessionId: 'batch-test', userInput: '批量修改', allowDialog: false, signal });
async function execute(tool, args, signal) { api.validateToolArguments(tool.definition, args); return tool.executor(args, context(signal)); }
beforeEach(() => { env.calls.length = 0; env.history.length = 0; env.protectedWrite = true; env.response = { success: true }; env.resolved = null; });
after(() => { if (previous) Object.defineProperty(globalThis, key, previous); else delete globalThis[key]; });

test('apply and preview register distinct write capabilities and complete nested schemas', () => {
  assert(apply && preview);
  assert.equal(apply.readOnly, false); assert.equal(apply.unconfined, false);
  assert.equal(preview.readOnly, true); assert.equal(preview.unconfined, false);
  const schema = apply.definition.parameters;
  assert.equal(schema.properties.edits.maxItems, 50);
  assert.equal(schema.properties.edits.items.properties.replacements.items.additionalProperties, false);
  assert.deepEqual(schema.properties.edits.items.properties.operation.enum, ['update', 'create', 'delete', 'move']);
  assert.deepEqual(preview.definition.parameters, schema);
});

test('production schema rejects malformed nested edits and oversize batches before native dispatch', async () => {
  for (const edits of [[], Array.from({ length: 51 }, () => update()), [update({ operation: 'shell' })], [update({ replacements: [{ search: 123, replace: 'x' }] })], [update({ expectedHash: sha })]]) {
    await assert.rejects(execute(apply, { edits }));
  }
  await assert.rejects(execute(apply, { edits: [update()], dry_run: 'true' }));
  await assert.rejects(execute(apply, { edits: [update()], agentPermission: { scopeId: 'forged', callId: 'forged' } }));
  assert.equal(env.calls.length, 0); assert.equal(env.history.length, 0);
});

test('native argument adapter enforces operation-specific contracts when called directly', () => {
  const invalid = [
    update({ expected_hash: undefined }), update({ expected_hash: 'stale' }),
    update({ content: 'both' }), update({ replacements: [] }),
    update({ operation: 'create', content: 'x', replacements: undefined }),
    update({ operation: 'create', expected_hash: undefined, replacements: undefined }),
    update({ operation: 'delete' }), update({ operation: 'move' }),
    update({ path: 'relative.txt' }), update({ path: 'C:relative.txt' }),
    update({ operation: 'move', destination: 'relative.txt' }),
    update({ destination: 'D:/unapproved.txt' }), update({ encoding: 'gb18030' }),
    update({ replacements: [{ search: '', replace: '' }] }),
    update({ replacements: [{ search: 'old', replace: 'new', path: 'D:/another.txt' }] }),
  ];
  for (const edit of invalid) assert.throws(() => api.batchEditNativeArgs({ edits: [edit] }));
  assert.throws(() => api.batchEditNativeArgs({ edits: [update()], dryRun: true }));
  assert.equal(env.calls.length, 0);
});

test('actual edits retain snake_case hashes, exact CRLF and blank content across IPC', async () => {
  const edits = [update(), { path: 'D:/workspace/empty.txt', operation: 'create', content: '' }, { path: 'D:/workspace/remove.txt', operation: 'delete', expected_hash: sha }, { path: 'D:/workspace/from.txt', operation: 'move', expected_hash: sha, destination: 'D:/workspace/to.txt', content: '  保留空白\n', encoding: 'gbk' }];
  await execute(apply, { edits });
  assert.equal(env.calls.length, 1);
  const call = env.calls[0];
  assert.equal(call.command, 'apply_batch_edit_for_agent'); assert.equal(call.route, 'core');
  assert.deepEqual(call.args, { edits, dryRun: false });
  assert.deepEqual(env.history[0].args, { edits, dryRun: false });
  assert(!('expectedHash' in call.args.edits[0]));
  assert.notEqual(call.args.edits, edits);
});

test('trusted permission metadata comes from the executor signal for protected writes', async () => {
  const controller = new AbortController();
  const permission = { scopeId: 'trusted-scope', callId: 'trusted-call' };
  const unbind = api.bindPermissionSignal(controller.signal, permission);
  try {
    await execute(apply, { edits: [update()] }, controller.signal);
    assert.deepEqual(env.calls[0].args.agentPermission, permission);
    assert.equal(env.history[0].signal, controller.signal);
    assert.equal(env.calls[0].signal, undefined, 'protected writes finish independently of cancellation');
  } finally { unbind(); }
});

test('history-resolved canonical arguments reach native together with permission metadata', async () => {
  const controller = new AbortController(); const permission = { scopeId: 'scope', callId: 'call' };
  const unbind = api.bindPermissionSignal(controller.signal, permission);
  env.resolved = { edits: [update({ path: 'D:/canonical/source.txt' })], dryRun: false };
  try {
    await execute(apply, { edits: [update()] }, controller.signal);
    assert.deepEqual(env.calls[0].args, { ...env.resolved, agentPermission: permission });
    assert.equal(env.history[0].args.edits[0].path, 'D:/workspace/原始.txt');
  } finally { unbind(); }
});

test('unprotected calls use the cancellable native task path after history coordination', async () => {
  env.protectedWrite = false; const controller = new AbortController();
  await execute(apply, { edits: [update()] }, controller.signal);
  assert.equal(env.history.length, 1); assert.equal(env.calls[0].route, 'task');
  assert.equal(env.calls[0].signal, controller.signal);
});

test('apply dry_run validates through native but never enters write history', async () => {
  const controller = new AbortController(); const permission = { scopeId: 'scope', callId: 'dry-call' };
  const unbind = api.bindPermissionSignal(controller.signal, permission);
  try {
    await execute(apply, { edits: [update()], dry_run: true }, controller.signal);
    assert.equal(env.history.length, 0); assert.equal(env.calls[0].route, 'task');
    assert.deepEqual(env.calls[0].args, { edits: [update()], dryRun: true, agentPermission: permission });
  } finally { unbind(); }
});

test('read-only preview always forces dryRun true and never enters write history', async () => {
  for (const supplied of [undefined, false, true]) {
    const args = { edits: [update()], ...(supplied === undefined ? {} : { dry_run: supplied }) };
    await execute(preview, args);
    assert.equal(env.calls.at(-1).args.dryRun, true);
  }
  assert.equal(env.history.length, 0);
  assert(env.calls.every(call => call.route === 'task'));
});

test('structured partial failure and source changes survive the executor intact', async () => {
  env.response = { success: false, partial: true, rolled_back: false, dry_run: false, files: [{ path: 'D:/workspace/原始.txt', status: 'partial', current_hash: 'external-hash' }], source_changes: [], partial_source_changes: [{ path: 'D:/workspace/原始.txt', before: 'old', after: 'external newer' }], errors: [{ phase: 'rollback', message: 'conflict: external edit retained' }] };
  const result = await execute(apply, { edits: [update()] });
  assert.equal(result, env.response); assert.equal(result.success, false);
  assert.equal(result.files[0].current_hash, 'external-hash');
  assert.equal(result.errors[0].phase, 'rollback');
  assert.deepEqual(result.source_changes, []);
  assert.equal(result.partial_source_changes[0].after, 'external newer');
});

test('aborted apply and preview do not dispatch native work or prepare history', async () => {
  const controller = new AbortController(); controller.abort();
  await assert.rejects(execute(apply, { edits: [update()] }, controller.signal));
  await assert.rejects(execute(preview, { edits: [update()] }, controller.signal));
  assert.equal(env.calls.length, 0); assert.equal(env.history.length, 0);
});
