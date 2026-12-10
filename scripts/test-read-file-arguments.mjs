import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';

// Load the production registry, validator, executor and invokeTask; native reads are fixtures only.
const root = fileURLToPath(new URL('..', import.meta.url));
await mkdir(path.join(root, '.tmp'), { recursive: true });
const temp = await mkdtemp(path.join(root, '.tmp/read-file-arguments-'));
const filePath = 'D:/read-file-arguments-fixture/source.txt';
const source = '首行😀\n第二行\n尾部。';
const context = { sessionId: null, userInput: 'read argument fixture', allowDialog: false, permissionMode: 'danger-full-access' };
const calls = [], pendingReads = [], tests = [];
let api, readTool, invalidCases = 0, failed = 0;
const test = (name, run) => tests.push({ name, run });
const nativeArgs = (overrides = {}) => ({ filePath, maxChars: 6000, startChar: null, startLine: null, maxLines: null, ...overrides });
const page = (content = source, start = 0, next = null, startLine = 1) => ({
  path: filePath, content, encoding: 'UTF-8', bytes: Buffer.byteLength(source), code_hash: 'a'.repeat(64),
  start_char: start, returned_chars: Array.from(content).length, total_chars: Array.from(source).length,
  start_line: startLine, total_lines: 3, next_start_char: next, truncated: next !== null, is_partial: start > 0 || next !== null,
});
const expectRead = (expected, response = page()) => pendingReads.push({ expected, response });
const publicRead = args => api.executeTool('read_file', 'read-arguments-fixture', { file_path: filePath, ...args }, context);

globalThis.window = globalThis;
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error('Read argument tests must never access the network'); };
mockIPC(async (command, args) => {
  calls.push({ command, args });
  assert.equal(command, 'read_text_file_for_agent', 'Unexpected native command');
  const planned = pendingReads.shift();
  assert(planned, 'Unexpected native read: invalid arguments must stop before invokeTask');
  const { requestId, ...payload } = args;
  if (requestId !== undefined) assert.equal(typeof requestId, 'string', 'invokeTask request metadata is preserved');
  assert.deepEqual(payload, planned.expected);
  return planned.response;
}, { shouldMockEvents: true });

async function succeeds(args, expected, response = page()) {
  const input = { file_path: filePath, ...args };
  assert.doesNotThrow(() => api.validateToolArguments(readTool.definition, input));
  expectRead(expected, response);
  assert.deepEqual(await readTool.executor(input, context), response, 'Direct executor preserves the native result');
  expectRead(expected, response);
  const result = await publicRead(args);
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(result.content, response, 'Public tool preserves pagination metadata');
  assert.equal(pendingReads.length, 0);
}

async function rejectsBeforeNative(args, message) {
  const input = { file_path: filePath, ...args }, before = calls.length;
  assert.throws(() => api.validateToolArguments(readTool.definition, input), /工具参数不符合 Schema/);
  await assert.rejects(readTool.executor(input, context), message);
  const result = await publicRead(args);
  assert.equal(result.ok, false);
  assert.match(result.error, /工具参数不符合 Schema/);
  assert.equal(calls.length, before, 'Rejected arguments reached Tauri/invokeTask');
  assert.equal(pendingReads.length, 0);
  invalidCases++;
}

test('published schema constrains safe integer ranges and mutually exclusive selectors', () => {
  const properties = readTool.definition.parameters.properties;
  for (const [key, minimum] of [['start_char', 0], ['start_line', 1], ['max_lines', 1], ['max_chars', 1]]) {
    assert.equal(properties[key].type, 'integer');
    assert.equal(properties[key].minimum, minimum);
    assert.equal(properties[key].maximum, Number.MAX_SAFE_INTEGER);
    assert.equal(properties[key].nullable, true);
  }
  assert.equal(properties.max_chars.default, 6000);
  for (const key of ['start_char', 'start_line', 'max_lines', 'max_chars']) {
    assert.doesNotThrow(() => api.validateToolArguments(readTool.definition, { file_path: filePath, [key]: Number.MAX_SAFE_INTEGER }));
  }
});

test('first reads accept omission, null, undefined, zero offset and one-based lines', async () => {
  for (const args of [{}, { max_chars: null, start_char: null, start_line: null, max_lines: null },
    { max_chars: undefined, start_char: undefined, start_line: undefined, max_lines: undefined },
    { start_char: 0 }, { start_char: 0, start_line: null }, { start_char: null, start_line: 1 },
    { start_line: 1 }, { start_char: null }, { start_line: null }]) {
    await succeeds(args, nativeArgs({ startChar: args.start_char ?? null, startLine: args.start_line ?? null }));
  }
});

test('invalid numeric, nonnumeric and unsafe values never reach native reads', async () => {
  const invalid = [-1, -0.5, 0.5, 1.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, Number.MAX_VALUE, '1', true, false, {}, [], 1n];
  for (const key of ['start_char', 'start_line', 'max_lines', 'max_chars']) {
    for (const value of [...invalid, ...(key === 'start_char' ? [] : [0])]) {
      await rejectsBeforeNative({ [key]: value }, new RegExp('read_file 参数 ' + key));
    }
  }
});

test('both non-null selectors are rejected even when start_char is zero', async () => {
  for (const args of [{ start_char: 0, start_line: 1 }, { start_char: 4, start_line: 2 }]) {
    await rejectsBeforeNative(args, /start_char 与 start_line 不能同时为非 null/);
  }
});

test('valid max_chars keeps the 6000 cap without coercing invalid limits', async () => {
  for (const maxChars of [1, 4, 6000, 6001, Number.MAX_SAFE_INTEGER]) {
    const response = maxChars === 1 ? page('首', 0, 1) : maxChars === 4 ? page('首行😀\n', 0, 4) : page();
    await succeeds({ max_chars: maxChars }, nativeArgs({ maxChars: Math.min(maxChars, 6000) }), response);
  }
});

test('next_start_char pages preserve Unicode text, offsets and completion metadata', async () => {
  const responses = [page('首行😀\n', 0, 4, 1), page('第二行\n', 4, 8, 2), page('尾部。', 8, null, 3)];
  let next = null, content = '';
  for (const response of responses) {
    const args = { max_chars: 4, ...(next === null ? {} : { start_char: next }) };
    expectRead(nativeArgs({ maxChars: 4, startChar: next }), response);
    const result = await publicRead(args);
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(result.content, response);
    content += result.content.content;
    next = result.content.next_start_char;
  }
  assert.equal(content, source);
  assert.equal(next, null);
  assert.equal(pendingReads.length, 0);
});

test('line reads and character reads with max_lines forward independent valid limits', async () => {
  await succeeds({ start_line: 2, max_lines: 1 }, nativeArgs({ startLine: 2, maxLines: 1 }), page('第二行\n', 4, 8, 2));
  await succeeds({ start_line: 2, start_char: null, max_lines: 1 }, nativeArgs({ startLine: 2, maxLines: 1 }), page('第二行\n', 4, 8, 2));
  await succeeds({ start_char: 4, start_line: null, max_lines: 1 }, nativeArgs({ startChar: 4, maxLines: 1 }), page('第二行\n', 4, 8, 2));
  await succeeds({ max_lines: Number.MAX_SAFE_INTEGER }, nativeArgs({ maxLines: Number.MAX_SAFE_INTEGER }));
});

try {
  const outfile = path.join(temp, 'read-file-runtime.mjs');
  await build({
    stdin: { contents: ["export { TOOL_REGISTRY, executeTool } from './services/agent/tools';", "export { validateToolArguments } from './services/agent/tool-schema';"].join('\n'), resolveDir: path.join(root, 'src'), loader: 'ts' },
    absWorkingDir: root, outfile, bundle: true, platform: 'node', format: 'esm', target: 'node22',
    external: ['@tauri-apps/api/*', '@huggingface/transformers', 'onnxruntime-node'],
    plugins: [{ name: 'read-arguments-isolation', setup(build) {
      // Prevent real account/session stores or IndexedDB from loading; all tool logic stays real.
      build.onResolve({ filter: /^@\/stores\/(chat|settings)$/ }, args => ({ path: args.path, namespace: 'read-fixture-store' }));
      build.onLoad({ filter: /.*/, namespace: 'read-fixture-store' }, () => ({ contents: 'const store = { getState() { throw new Error("Read tests must not access account/session/settings state"); } }; export { store as useChatStore, store as useSettingsStore };', loader: 'js' }));
      build.onResolve({ filter: /^idb-keyval$/ }, () => ({ path: 'idb', namespace: 'read-fixture-idb' }));
      build.onLoad({ filter: /.*/, namespace: 'read-fixture-idb' }, () => ({ contents: 'const data = new Map(); export const createStore = () => data; export const get = async key => data.get(key); export const set = async (key, value) => { data.set(key, value); }; export const del = async key => { data.delete(key); }; export const keys = async () => [...data.keys()]; export const delMany = async keys => { for (const key of keys) data.delete(key); }; export const update = async (key, fn) => { data.set(key, fn(data.get(key))); };', loader: 'js' }));
    } }],
  });
  api = await import(pathToFileURL(outfile).href);
  readTool = api.TOOL_REGISTRY.read_file;
  assert(readTool, 'Production read_file registry entry is missing');
  for (const { name, run } of tests) {
    try { await run(); console.log('PASS ' + name); }
    catch (error) { failed++; console.error('FAIL ' + name); console.error(error.stack ?? error); }
  }
  assert.equal(pendingReads.length, 0, 'Unconsumed expected native reads');
  console.log('RESULT ' + (tests.length - failed) + '/' + tests.length + ' groups passed; ' + invalidCases + ' invalid argument cases blocked before native IPC');
  if (failed) process.exitCode = 1;
} finally {
  clearMocks();
  globalThis.fetch = originalFetch;
  await rm(temp, { recursive: true, force: true });
}