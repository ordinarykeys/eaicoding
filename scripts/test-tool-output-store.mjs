import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdir, mkdtemp, writeFile, rm, readdir } from 'node:fs/promises';
import { createHash, webcrypto } from 'node:crypto';
import { build } from 'esbuild';
import { createToolOutputIdbFixture } from './helpers/tool-output-idb-fixture.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempRoot = path.join(root, '.tmp'); await mkdir(tempRoot, { recursive: true });
const temp = await mkdtemp(path.join(tempRoot, 'tool-output-store-'));
const previous = new Map(['indexedDB', 'crypto'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
const environment = Object.fromEntries(['TMP', 'TEMP', 'TMPDIR'].map(name => [name, process.env[name]]));
for (const name of Object.keys(environment)) process.env[name] = temp;
const fixture = createToolOutputIdbFixture(); globalThis.indexedDB = fixture.indexedDB;
if (!globalThis.crypto?.subtle) Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
const LF = String.fromCharCode(10);
const tests = []; const test = (name, run) => tests.push({ name, run });
let api; let second; let failed = 0;
const result = (id = 'call', content = { text: 'original evidence' }, extra = {}) => ({ toolCallId: id, toolName: 'read_file', ok: true, content, durationMs: 17, ...extra });
const sha = body => createHash('sha256').update(body, 'utf8').digest('hex');
const storageKey = (scope, ref) => 'eaicoding-tool-output:v1:' + encodeURIComponent(scope) + ':' + ref;
const rejectSoon = async operation => { let timer; try { return await assert.rejects(Promise.race([Promise.resolve().then(operation), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Operation failed to settle')), 1500); })]), error => !String(error).includes('failed to settle')); } finally { clearTimeout(timer); } };
async function readAll(scope, reference, maxChars = 71) {
  const lines = []; let cursor; let pages = 0;
  do {
    const page = await api.readToolOutput(scope, reference, { ...cursor, maxChars, maxLines: 3 });
    assert(['ok', 'partial'].includes(page.status)); assert(page.coverage.returnedChars <= maxChars);
    for (const part of page.lines) { lines[part.line - 1] ??= ''; assert.equal(lines[part.line - 1].length, part.offset, 'No gap or overlap in a long JSON line'); lines[part.line - 1] += part.text; }
    if (page.nextCursor) assert.notDeepEqual(page.nextCursor, cursor, 'Read must make progress'); cursor = page.nextCursor; assert(++pages < 2000);
  } while (cursor);
  return { body: lines.join(LF), pages };
}

test('real idb-keyval uses default database, preserves the complete ToolResult and ignores archive metadata', async () => {
  const original = result('unicode', { text: '中文🙂' + LF + 'line two', path: 'D:/fixture/input.ts', nested: { values: [1, true, null] } }, { sourceChange: { path: 'D:/fixture/input.ts', before: '', after: '中文' }, error: 'retained evidence' });
  const reference = await api.archiveToolOutput('scope:one', 'run', original); const read = await readAll('scope:one', reference);
  assert.deepEqual(JSON.parse(read.body), original); assert.equal(reference.sha256, sha(read.body)); assert.equal(reference.bytes, Buffer.byteLength(read.body, 'utf8')); assert.equal(reference.lineCount, read.body.split(LF).length); assert(reference.bytes > read.body.length);
  assert.deepEqual(await api.archiveToolOutput('scope:one', 'run', { ...original, outputRef: { ref: 'untrusted' }, outputArchiveFailed: true }), reference);
  assert.equal(await api.verifyToolOutput('scope:one', reference), true); assert(!('outputRef' in JSON.parse(read.body))); assert(!('outputArchiveFailed' in JSON.parse(read.body))); assert.deepEqual([...new Set(fixture.stats.opened)], ['keyval-store']);
  return { bytes: reference.bytes, pages: read.pages, database: 'keyval-store/keyval' };
});
test('scope and run isolate stable references and missing refs never read another scope', async () => {
  const one = await api.archiveToolOutput('A', 'run1', result()); const two = await api.archiveToolOutput('B', 'run1', result()); const three = await api.archiveToolOutput('A', 'run2', result());
  assert.notEqual(one.ref, two.ref); assert.notEqual(one.ref, three.ref); assert.equal((await api.readToolOutput('B', one)).status, 'missing'); assert.equal(await api.verifyToolOutput('B', one), false);
  const missing = await api.readToolOutput('A', 'tool-output:v1:' + '0'.repeat(64)); assert.equal(missing.status, 'missing'); assert.equal(missing.coverage.complete, false);
  assert.equal((await api.searchToolOutputs('B', 'original evidence')).matches.length, 1);
});
test('same identity conflicts are rejected atomically across independent module instances', async () => {
  const writes = await Promise.allSettled([api.archiveToolOutput('race', 'run', result('same', { winner: 1 })), second.archiveToolOutput('race', 'run', result('same', { winner: 2 }))]);
  assert.equal(writes.filter(item => item.status === 'fulfilled').length, 1); const rejected = writes.find(item => item.status === 'rejected'); assert.equal(rejected.reason.code, 'conflict');
  const reference = writes.find(item => item.status === 'fulfilled').value; const before = (await readAll('race', reference)).body;
  await assert.rejects(api.archiveToolOutput('race', 'run', result('same', { winner: 3 })), error => error.code === 'conflict'); assert.equal((await readAll('race', reference)).body, before);
  return { accepted: 1, rejected: 2 };
});
test('archive snapshots before await, and concurrent clear waits for earlier writes', async () => {
  const original = result('snapshot', { text: 'before' }); const operation = api.archiveToolOutput('snapshot', 'run', original); original.content.text = 'after'; const reference = await operation; assert.equal(JSON.parse((await readAll('snapshot', reference)).body).content.text, 'before');
  const pendingWrite = api.archiveToolOutput('clear-order', 'run', result()); const clear = api.clearToolOutputs('clear-order'); const archived = await pendingWrite; await clear; assert.equal(await api.verifyToolOutput('clear-order', archived), false);
});
test('single long JSON lines are fully recoverable through character offsets', async () => {
  const text = '开始🙂' + '0123456789'.repeat(550) + 'MIDDLE_MARKER' + 'abcdefghij'.repeat(550) + '终'; const original = result('long', { text });
  const reference = await api.archiveToolOutput('long', 'run', original); const read = await readAll('long', reference, 37); assert.deepEqual(JSON.parse(read.body), original); assert(read.pages > 250); assert(read.body.includes('MIDDLE_MARKER'));
  const eof = await api.readToolOutput('long', reference, { line: reference.lineCount + 1 }); assert.equal(eof.status, 'ok'); assert.deepEqual(eof.lines, []);
  return { pages: read.pages, preservedChars: text.length };
});
test('every read revalidates bytes, SHA256, line count, envelope, scope and identity', async () => {
  const reference = await api.archiveToolOutput('tamper', 'run', result('tamper')); const key = storageKey('tamper', reference.ref); const pristine = structuredClone(fixture.storage.get(key));
  const mutations = [record => { record.body += 'x'; }, record => { record.reference.sha256 = '0'.repeat(64); }, record => { record.reference.bytes++; }, record => { record.reference.lineCount++; }, record => { record.scope = 'another'; }, record => { record.runId = 'another'; }, record => { record.toolCallId = 'another'; }, record => { record.toolName = 'another'; }, record => { record.version = 2; }, record => { const body = JSON.parse(record.body); body.toolCallId = 'another'; record.body = JSON.stringify(body, null, 2); record.reference.sha256 = sha(record.body); record.reference.bytes = Buffer.byteLength(record.body); record.reference.lineCount = record.body.split(LF).length; }];
  for (const mutate of mutations) { const record = structuredClone(pristine); mutate(record); fixture.storage.set(key, record); const read = await api.readToolOutput('tamper', reference.ref); assert.equal(read.status, 'corruption'); assert.deepEqual(read.lines, []); assert.equal(await api.verifyToolOutput('tamper', reference), false); }
  fixture.storage.set(key, pristine); for (const replacement of [{ ...reference, bytes: reference.bytes + 1 }, { ...reference, sha256: '0'.repeat(64) }, { ...reference, lineCount: reference.lineCount + 1 }]) assert.equal(await api.verifyToolOutput('tamper', replacement), false);
  assert.equal(await api.verifyToolOutput('tamper', reference), true); return { mutationsRejected: mutations.length + 3 };
});
test('literal search preserves matches at scan boundaries and resumes every offset without regex', async () => {
  const query = 'A.*[0]'; const originals = [result('first', { text: 'xx'.repeat(70) + query + ' '.repeat(53) + query }), result('second', { text: query + ' aaa ' + query + ' aaa ' + query })];
  for (const item of originals) await api.archiveToolOutput('search', 'run', item);
  const baseline = await api.searchToolOutputs('search', query); assert.equal(baseline.status, 'ok'); assert.equal(baseline.matches.length, 5);
  const actual = []; let cursor; let pages = 0;
  do { const page = await api.searchToolOutputs('search', query, { cursor, maxResults: 1, maxChars: query.length, maxScanChars: 17, maxRecords: 1 }); assert(page.coverage.scannedChars <= 17); assert(page.coverage.scannedRecords <= 1); assert.deepEqual(page.issues, []); for (const match of page.matches) { assert.equal(match.text, query); actual.push([match.reference.ref, match.line, match.offset]); } if (page.nextCursor) assert.notDeepEqual(page.nextCursor, cursor); cursor = page.nextCursor; assert(++pages < 500); } while (cursor);
  assert.deepEqual(actual, baseline.matches.map(match => [match.reference.ref, match.line, match.offset])); assert.equal((await api.searchToolOutputs('search', 'a.*[0]')).matches.length, 0);
  return { matches: actual.length, pages };
});
test('one-position search pages keep overlapping matches that end beyond the scan budget', async () => {
  const item = result('overlap', ['甲甲甲']);
  const reference = await api.archiveToolOutput('overlap', 'run', item);
  const lines = JSON.stringify(item, null, 2).split(LF);
  const line = lines.findIndex(text => text.includes('甲甲甲')) + 1;
  const start = lines[line - 1].indexOf('甲');
  let cursor = { ref: reference.ref, line, offset: start - 1 };
  for (const offset of [start - 1, start, start + 1, start + 2]) {
    const page = await api.searchToolOutputs('overlap', '甲甲', { cursor, maxScanChars: 1 });
    assert.deepEqual(page.matches.map(match => match.offset), offset === start || offset === start + 1 ? [offset] : []);
    assert.deepEqual(page.nextCursor, { ref: reference.ref, line, offset: offset + 1 });
    cursor = page.nextCursor;
  }
});
test('read and search cursors advance across line boundaries without splitting the complete archive', async () => {
  const reference = await api.archiveToolOutput('line-cursors', 'run', result('line-cursors', { text: 'first\nsecond\nthird' }));
  const all = await readAll('line-cursors', reference, 19);
  assert.deepEqual(JSON.parse(all.body), result('line-cursors', { text: 'first\nsecond\nthird' }));
  let cursor; let pages = 0;
  do {
    const page = await api.searchToolOutputs('line-cursors', '__absent__', { cursor, maxScanChars: 1, maxRecords: 1 });
    assert.equal(page.coverage.scannedChars <= 1, true);
    if (page.nextCursor) assert.notDeepEqual(page.nextCursor, cursor, 'single-character scan pages must advance');
    cursor = page.nextCursor;
    assert(++pages < 4000);
  } while (cursor);
  assert(pages > 1);
});
test('search excerpts always contain a complete large query and report verified bytes separately', async () => {
  const query = 'Q'.repeat(512); const reference = await api.archiveToolOutput('large-query', 'run', result('large-query', { text: 'x'.repeat(100) + query + 'y'.repeat(100) }));
  const page = await api.searchToolOutputs('large-query', query, { maxChars: 512, maxScanChars: 1048576 }); assert.equal(page.matches.length, 1); assert.equal(page.matches[0].text, query); assert.equal(page.coverage.verifiedBytes, reference.bytes);
});
test('corrupt archives produce explicit partial coverage instead of false zero-hit success', async () => {
  const reference = await api.archiveToolOutput('corrupt-search', 'run', result('bad', { text: 'NEEDLE' })); await api.archiveToolOutput('corrupt-search', 'run', result('good', { text: 'NEEDLE' }));
  const key = storageKey('corrupt-search', reference.ref); const bad = structuredClone(fixture.storage.get(key)); bad.body += 'corrupt'; fixture.storage.set(key, bad);
  const search = await api.searchToolOutputs('corrupt-search', 'NEEDLE'); assert.equal(search.status, 'partial'); assert.equal(search.matches.length, 1); assert.equal(search.coverage.corruptRecords, 1); assert.equal(search.coverage.complete, false); assert.equal(search.nextCursor, null); assert.equal(search.issues[0].status, 'corruption');
  const missingCursor = await api.searchToolOutputs('corrupt-search', 'NEEDLE', { cursor: { ref: 'tool-output:v1:' + 'f'.repeat(64), line: 1, offset: 0 } }); assert.equal(missingCursor.status, 'partial'); assert.equal(missingCursor.issues[0].status, 'missing');
});
test('read, write, commit, listing and deletion faults reject promptly and rollback', async () => {
  const reference = await api.archiveToolOutput('faults', 'run', result('present'));
  for (const operation of ['get', 'commit']) { fixture.failNext(operation); await rejectSoon(() => api.readToolOutput('faults', reference)); }
  for (const operation of ['get', 'put', 'commit']) { const before = fixture.storage.size; fixture.failNext(operation); await rejectSoon(() => api.archiveToolOutput('faults', 'run-' + operation, result(operation))); assert.equal(fixture.storage.size, before); }
  fixture.failNext('keys'); await rejectSoon(() => api.searchToolOutputs('faults', 'original')); fixture.failNext('get'); await rejectSoon(() => api.searchToolOutputs('faults', 'original'));
  for (const operation of ['keys', 'delete', 'commit']) { fixture.failNext(operation); await rejectSoon(() => api.clearToolOutputs('faults')); assert.equal(await api.verifyToolOutput('faults', reference), true); }
  return { injectedFailures: 10, abortedTransactions: fixture.stats.aborts };
});
test('readonly tools use only trusted context scope and enforce runtime character budgets', async () => {
  assert.equal(api.toolOutputTools.length, 2); assert(api.toolOutputTools.every(tool => tool.readOnly === true));
  const read = api.toolOutputTools.find(tool => tool.definition.name === 'read_tool_output'); const search = api.toolOutputTools.find(tool => tool.definition.name === 'search_tool_outputs');
  const first = await api.archiveToolOutput('tool-A', 'run', result('tool-A', { text: 'TOOL_A_SECRET' })); const second = await api.archiveToolOutput('tool-B', 'run', result('tool-B', { text: 'TOOL_B_SECRET' }));
  const ctx = { toolOutputScope: 'tool-A', toolOutputMaxChars: 900, sessionId: 'tool-B', userInput: '', allowDialog: false };
  const page = await read.executor({ ref: first.ref, maxChars: 30000, sessionId: 'tool-B', scope: 'tool-B' }, ctx); assert(JSON.stringify(page).length <= 900); assert.equal((await read.executor({ ref: second.ref, scope: 'tool-B' }, ctx)).status, 'missing');
  await assert.rejects(read.executor({ ref: first.ref }, { ...ctx, toolOutputMaxChars: 19 }), /超过返回预算/);
  assert.equal((await search.executor({ query: 'TOOL_B_SECRET', scope: 'tool-B' }, ctx)).matches.length, 0);
  await assert.rejects(read.executor({ ref: first.ref }, { ...ctx, toolOutputScope: undefined }));
  const controller = new AbortController(); controller.abort(); await assert.rejects(read.executor({ ref: first.ref }, { ...ctx, signal: controller.signal }));
});
test('clear is scope-exact, preserves unrelated keys, and clears corrupt records too', async () => {
  const a = await api.archiveToolOutput('delete:a', 'run', result()); const b = await api.archiveToolOutput('delete:ab', 'run', result()); fixture.storage.set('unrelated-key', 'keep'); fixture.storage.set(storageKey('delete:a', 'broken'), { body: 'bad' });
  await api.clearToolOutputs('delete:a'); assert.equal(await api.verifyToolOutput('delete:a', a), false); assert.equal(await api.verifyToolOutput('delete:ab', b), true); assert.equal(fixture.storage.get('unrelated-key'), 'keep'); assert(!fixture.storage.has(storageKey('delete:a', 'broken')));
});
test('invalid cursors and budgets reject without silently skipping data', async () => {
  const reference = await api.archiveToolOutput('invalid', 'run', result());
  for (const options of [{ line: 0 }, { offset: -1 }, { line: 99999 }, { offset: 99999 }, { maxChars: 0 }, { maxChars: 30001 }, { maxLines: 201 }]) await assert.rejects(api.readToolOutput('invalid', reference, options));
  for (const options of [{ maxScanChars: 0 }, { maxRecords: 0 }, { maxResults: 101 }, { cursor: { ref: reference.ref, line: 99999, offset: 0 } }, { maxChars: 1 }]) await assert.rejects(api.searchToolOutputs('invalid', 'evidence', options));
  const cyclic = {}; cyclic.self = cyclic; for (const content of [undefined, cyclic, 1n]) await assert.rejects(Promise.resolve().then(() => api.archiveToolOutput('invalid', 'bad', { ...result('invalid'), content })));
});

try {
  const bundle = await build({ stdin: { contents: ["export * from './src/services/agent/tool-output-store';", "export * from './src/services/agent/tool-output-tools';"].join(LF), resolveDir: root, loader: 'ts' }, bundle: true, write: false, platform: 'node', format: 'esm', target: 'node20', external: ['idb-keyval'] });
  const target = path.join(temp, 'runtime.mjs'); await writeFile(target, bundle.outputFiles[0].text, 'utf8');
  api = await import(pathToFileURL(target).href); second = await import(pathToFileURL(target).href + '?independent');
  for (const item of tests) { try { const evidence = await item.run(); console.log('PASS ' + item.name + (evidence ? ' ' + JSON.stringify(evidence) : '')); } catch (error) { failed++; console.error('FAIL ' + item.name); console.error(error.stack ?? error); } }
  console.log(JSON.stringify({ tests: tests.length, passed: tests.length - failed, failed, adapter: 'in-memory IndexedDB subset, real idb-keyval, no browser persistence claim', transactions: fixture.stats.transactions, commits: fixture.stats.commits, aborts: fixture.stats.aborts }));
} finally {
  for (const [name, descriptor] of previous) { if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name]; }
  for (const [name, value] of Object.entries(environment)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  await rm(temp, { recursive: true, force: true }); assert(!(await readdir(tempRoot)).includes(path.basename(temp)), 'Owned temporary directory was not cleaned');
}
if (failed) process.exitCode = 1;
