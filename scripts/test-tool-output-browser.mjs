import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const projectTmp = path.join(root, '.tmp');
await mkdir(projectTmp, { recursive: true });
const temp = await mkdtemp(path.join(projectTmp, 'tool-output-browser-'));
const environment = Object.fromEntries(['TMP', 'TEMP', 'TMPDIR', 'XDG_CACHE_HOME'].map(key => [key, process.env[key]]));
for (const key of Object.keys(environment)) process.env[key] = temp;
const contexts = new Set();
const pageErrors = [];
const externalRequests = [];
const evidence = [];
let server;
let context;
let page;
let origin;
let passed = 0;
let failed = 0;
const serialize = result => JSON.stringify(result, null, 2);
const hash = text => createHash('sha256').update(text, 'utf8').digest('hex');
const resultOf = (id, content) => ({ toolCallId: id, toolName: 'read_file', ok: true, content, durationMs: 7 });
const archiveKey = (scope, reference) => 'eaicoding-tool-output:v1:' + encodeURIComponent(scope) + ':' + reference.ref;
const call = (target, method, ...args) => target.evaluate(({ method, args }) => window.fixture.store[method](...args), { method, args });
const rejectArchive = (target, scope, runId, result) => target.evaluate(async args => {
  try { return { status: 'fulfilled', reference: await window.fixture.store.archiveToolOutput(...args) }; }
  catch (error) { return { status: 'rejected', name: error.name, code: error.code, message: error.message }; }
}, [scope, runId, result]);
async function test(name, run) {
  const started = Date.now();
  let timer;
  try {
    await Promise.race([run(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Browser case timed out after 45 seconds')), 45_000); })]);
    passed++; console.log('PASS ' + name);
    evidence.push({ name, status: 'pass', elapsedMs: Date.now() - started });
  } catch (error) {
    failed++; console.error('FAIL ' + name + ': ' + (error.stack ?? error));
    evidence.push({ name, status: 'fail', error: String(error) });
  } finally { clearTimeout(timer); }
}
async function readyPage(selected = context) {
  const next = await selected.newPage();
  next.on('pageerror', error => pageErrors.push(error.message));
  await next.goto(origin, { waitUntil: 'load' });
  await next.waitForFunction(() => Boolean(window.fixture));
  return next;
}
async function openProfile(chromium) {
  const next = await chromium.launchPersistentContext(path.join(temp, 'profile'), {
    headless: true, acceptDownloads: false, serviceWorkers: 'block',
    downloadsPath: path.join(temp, 'downloads'), tracesDir: path.join(temp, 'traces'),
    env: { ...process.env },
    args: ['--disable-background-networking', '--disable-component-update', '--no-first-run', '--no-default-browser-check', '--disk-cache-dir=' + path.join(temp, 'cache')],
  });
  contexts.add(next);
  next.setDefaultTimeout(15_000);
  await next.route('**/*', route => {
    const url = route.request().url();
    if (url.startsWith(origin + '/')) return route.continue();
    externalRequests.push(url); return route.abort();
  });
  return next;
}
async function closeProfile(selected) { await selected.close(); contexts.delete(selected); }
async function readAll(target, scope, reference, maxChars = 4096) {
  const lines = []; let cursor = { line: 1, offset: 0 }; let pages = 0; let midLinePages = 0;
  do {
    const chunk = await call(target, 'readToolOutput', scope, reference, { ...cursor, maxLines: 3, maxChars });
    assert(['ok', 'partial'].includes(chunk.status));
    assert(chunk.coverage.returnedChars <= maxChars);
    assert(chunk.lines.length <= 3);
    for (const line of chunk.lines) {
      const accumulated = lines[line.line - 1] ?? '';
      assert.equal(line.offset, accumulated.length, 'Read cursors must neither skip nor duplicate UTF-16 code units');
      lines[line.line - 1] = accumulated + line.text;
    }
    if (chunk.nextCursor?.offset) midLinePages++;
    if (chunk.nextCursor) assert.notDeepEqual(chunk.nextCursor, cursor, 'Read cursor must advance');
    assert.equal(chunk.status, chunk.nextCursor ? 'partial' : 'ok');
    cursor = chunk.nextCursor; pages++;
    assert(pages < 200, 'Read pagination must terminate');
  } while (cursor);
  return { text: lines.join('\n'), pages, midLinePages };
}

try {
  const modulePath = process.env.EAICODING_PLAYWRIGHT_MODULE;
  let playwright;
  try {
    playwright = await import(modulePath ? (modulePath.startsWith('file:') ? modulePath : pathToFileURL(path.resolve(modulePath)).href) : 'playwright');
  } catch (cause) {
    throw new Error('Playwright is required for this browser test. Install it in the project or set EAICODING_PLAYWRIGHT_MODULE to its absolute entry path.', { cause });
  }
  const { chromium } = playwright;
  const bundle = await build({
    absWorkingDir: root, bundle: true, platform: 'browser', format: 'iife', write: false, logLevel: 'silent',
    alias: { '@': path.join(root, 'src') },
    stdin: { resolveDir: root, sourcefile: 'tool-output-browser-fixture.ts', loader: 'ts', contents: [
      "import * as store from './src/services/agent/tool-output-store';",
      "import * as idb from 'idb-keyval';",
      "import { mockIPC } from '@tauri-apps/api/mocks';",
      "import { createSessionHistoryFixture } from './scripts/helpers/session-history-fixture.mjs';",
      "import * as historyApi from './src/services/session-history';",
      "const history = createSessionHistoryFixture({ storage: idb });",
      "mockIPC((command, args) => history.invoke(command, args));",
      "import { splitChatStorage, flushChatStorage } from './src/stores/chat-storage';",
      "import * as execution from './src/services/agent/execution-store';",
      'window.fixture = { store, idb, chat: splitChatStorage, flushChatStorage, execution, history, historyApi };',
    ].join('\n') },
  });
  const script = bundle.outputFiles[0].contents;
  server = http.createServer((request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    if (request.url === '/fixture.js') { response.setHeader('Content-Type', 'text/javascript'); response.end(script); }
    else if (request.url === '/') { response.setHeader('Content-Type', 'text/html'); response.end('<!doctype html><meta charset="utf-8"><title>Isolated tool output test</title><script src="/fixture.js"></script>'); }
    else { response.statusCode = request.url === '/favicon.ico' ? 204 : 404; response.end(); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  origin = 'http://127.0.0.1:' + server.address().port;
  context = await openProfile(chromium); page = await readyPage();
  console.log('Isolated Chromium fixture: ' + origin + '; production TS + real idb-keyval/IndexedDB');

  await test('archive and checkpoint survive page close and complete browser/profile reopen', async () => {
    const scope = 'persist-session';
    const result = resultOf('persist-tool', { text: 'Durable Chinese 中文 and emoji 🙂 observation', path: 'D:/fixture/source.ts' });
    const expected = serialize(result);
    const reference = await call(page, 'archiveToolOutput', scope, 'persist-run', result);
    assert.equal(reference.sha256, hash(expected));
    assert.equal(reference.bytes, Buffer.byteLength(expected, 'utf8'));
    assert.equal(reference.lineCount, expected.split('\n').length);
    const snapshot = { version: 1, sessionId: scope, runId: 'persist-run', goal: 'Use already completed observation', conversation: [{ id: 'persist-result', role: 'tool', toolCallId: result.toolCallId, toolName: result.toolName, content: JSON.stringify(result), toolOutputRef: reference, timestamp: 1 }], trace: { goal: 'Persist fixture', steps: [], finalAnswer: '', outcome: 'max_steps', startedAt: 1, endedAt: 2, toolCallCount: 1 }, journal: { [result.toolCallId]: { call: { id: result.toolCallId, name: result.toolName, arguments: {} }, state: 'completed', result: { ...result, outputRef: reference } } }, state: 'interrupted', updatedAt: 1 };
    await page.evaluate(snapshot => window.fixture.execution.writeExecutionSnapshot(snapshot), snapshot);
    await page.close(); page = await readyPage();
    assert.equal((await readAll(page, scope, reference)).text, expected);
    await closeProfile(context); context = await openProfile(chromium); page = await readyPage();
    assert.equal((await readAll(page, scope, reference)).text, expected);
    assert.equal(await call(page, 'verifyToolOutput', scope, reference), true);
    const recovered = await page.evaluate(scope => window.fixture.execution.readExecutionSnapshot(scope), scope);
    assert.deepEqual(recovered.conversation, snapshot.conversation);
    assert.deepEqual(recovered.journal, snapshot.journal);
    evidence.push({ persistedBytes: reference.bytes, independentSha256: reference.sha256, reopenedBrowsers: 1 });
  });

  await test('session scope is authoritative for ref read, verify and literal search', async () => {
    const result = resultOf('same-tool-id', { text: 'scope-private-marker' });
    const left = await call(page, 'archiveToolOutput', 'session:left', 'same-run', result);
    const right = await call(page, 'archiveToolOutput', 'session:left:child', 'same-run', result);
    assert.notEqual(left.ref, right.ref);
    for (const reference of [left, left.ref, { ...left, scope: 'session:left' }]) {
      const missing = await call(page, 'readToolOutput', 'foreign-session', reference);
      assert.equal(missing.status, 'missing'); assert.deepEqual(missing.lines, []);
    }
    assert.equal(await call(page, 'verifyToolOutput', 'foreign-session', left), false);
    const search = await call(page, 'searchToolOutputs', 'foreign-session', 'scope-private-marker');
    assert.equal(search.status, 'ok'); assert.equal(search.coverage.totalRecords, 0); assert.deepEqual(search.matches, []);
  });

  await test('concurrent independent pages elect one durable writer and reject conflicting same-ref payload', async () => {
    const peer = await readyPage();
    try {
      const scope = 'concurrent-session'; const first = resultOf('racing-tool', { text: 'first writer payload' }); const second = resultOf('racing-tool', { text: 'second writer payload' });
      const settled = await Promise.all([rejectArchive(page, scope, 'racing-run', first), rejectArchive(peer, scope, 'racing-run', second)]);
      assert.equal(settled.filter(item => item.status === 'fulfilled').length, 1);
      const loser = settled.find(item => item.status === 'rejected'); assert.equal(loser.code, 'conflict');
      const winnerIndex = settled.findIndex(item => item.status === 'fulfilled'); const winner = [first, second][winnerIndex]; const reference = settled[winnerIndex].reference;
      assert.equal((await readAll(peer, scope, reference)).text, serialize(winner));
      assert.deepEqual(await call(page, 'archiveToolOutput', scope, 'racing-run', winner), reference);
      assert.equal((await rejectArchive(peer, scope, 'racing-run', [second, first][winnerIndex])).code, 'conflict');
      assert.equal((await readAll(page, scope, reference)).text, serialize(winner));
      evidence.push({ concurrentPages: 2, durableWriters: 1, rejectedCode: loser.code });
    } finally { await peer.close(); }
  });

  const needle = '[literal.*+?中]';
  const longResult = resultOf('long-tool', { text: 'L'.repeat(41001) + needle + '中🙂'.repeat(6000) + needle + 'R'.repeat(9000) });
  let longReference;
  await test('bounded UTF-16 line pagination reconstructs every middle character of a long JSON line', async () => {
    longReference = await call(page, 'archiveToolOutput', 'long-session', 'long-run', longResult);
    const expected = serialize(longResult); const lines = expected.split('\n'); const lineIndex = lines.findIndex(line => line.includes(needle));
    const middle = await call(page, 'readToolOutput', 'long-session', longReference, { line: lineIndex + 1, offset: 40990, maxLines: 1, maxChars: 79 });
    assert.equal(middle.status, 'partial'); assert.equal(middle.lines[0].text, lines[lineIndex].slice(40990, 41069));
    assert.deepEqual(middle.nextCursor, { line: lineIndex + 1, offset: 41069 });
    const all = await readAll(page, 'long-session', longReference, 3071);
    assert.equal(all.text, expected); assert.equal(hash(all.text), longReference.sha256); assert(all.midLinePages > 10);
    evidence.push({ longLineChars: lines[lineIndex].length, readPages: all.pages, midLineContinuations: all.midLinePages });
  });

  await test('literal search resumes through scan budgets and finds late long-line matches once each', async () => {
    assert(longReference, 'Long-line archive must exist');
    const source = serialize(longResult).split('\n'); const lineIndex = source.findIndex(line => line.includes(needle));
    const expectedOffsets = []; let from = 0; let offset;
    while ((offset = source[lineIndex].indexOf(needle, from)) >= 0) { expectedOffsets.push(offset); from = offset + 1; }
    const found = []; let cursor; let pages = 0; let emptyPartialPages = 0;
    do {
      const chunk = await call(page, 'searchToolOutputs', 'long-session', needle, { cursor, maxResults: 1, maxChars: 64, maxScanChars: 2048, maxRecords: 1 });
      assert(chunk.coverage.scannedChars <= 2048); assert(chunk.matches.reduce((sum, match) => sum + match.text.length, 0) <= 64);
      assert.equal(chunk.issues.length, 0);
      for (const match of chunk.matches) { assert.equal(match.line, lineIndex + 1); assert.equal(match.reference.ref, longReference.ref); assert(match.text.includes(needle)); found.push(match.offset); }
      if (chunk.status === 'partial' && !chunk.matches.length) emptyPartialPages++;
      if (chunk.nextCursor) assert.notDeepEqual(chunk.nextCursor, cursor, 'Search cursor must advance');
      else { assert.equal(chunk.status, 'ok'); assert.equal(chunk.coverage.complete, true); }
      cursor = chunk.nextCursor; pages++; assert(pages < 100, 'Search pagination must terminate');
    } while (cursor);
    assert.deepEqual(found, expectedOffsets); assert(emptyPartialPages > 10);
    evidence.push({ literalMatches: found.length, searchPages: pages, emptyPartialPages, matchOffsets: found });
  });

  await test('real IndexedDB body/hash corruption fails read and verification and remains visible in search coverage', async () => {
    const scope = 'corrupt-session'; const reference = await call(page, 'archiveToolOutput', scope, 'corrupt-run', resultOf('corrupt-tool', { text: 'trusted-hash-marker' })); const key = archiveKey(scope, reference);
    const original = await page.evaluate(key => window.fixture.idb.get(key), key);
    assert.equal(hash(original.body), reference.sha256);
    await page.evaluate(async ({ key, original }) => window.fixture.idb.set(key, { ...original, body: original.body.replace('trusted-hash-marker', 'damaged-hash-marker') }), { key, original });
    for (const expected of [reference, reference.ref]) { const denied = await call(page, 'readToolOutput', scope, expected); assert.equal(denied.status, 'corruption'); assert.deepEqual(denied.lines, []); }
    assert.equal(await call(page, 'verifyToolOutput', scope, reference), false);
    const search = await call(page, 'searchToolOutputs', scope, 'damaged-hash-marker');
    assert.equal(search.status, 'partial'); assert.equal(search.coverage.complete, false); assert.equal(search.coverage.corruptRecords, 1); assert.deepEqual(search.matches, []); assert.equal(search.issues[0].status, 'corruption');
    await page.evaluate(async ({ key, original }) => window.fixture.idb.set(key, { ...original, reference: { ...original.reference, sha256: '0'.repeat(64) } }), { key, original });
    assert.equal((await call(page, 'readToolOutput', scope, reference.ref)).status, 'corruption');
    assert.equal(await call(page, 'verifyToolOutput', scope, reference), false);
  });

  await test('session cleanup drains pending writes and preserves sibling archives and unrelated IndexedDB keys', async () => {
    const sibling = await call(page, 'archiveToolOutput', 'cleanup:child', 'run', resultOf('child-tool', { text: 'keep child' }));
    const outcome = await page.evaluate(async () => {
      await window.fixture.idb.set('browser-unrelated-sentinel', 'keep');
      const pending = window.fixture.store.archiveToolOutput('cleanup', 'run', { toolCallId: 'queued-tool', toolName: 'read_file', ok: true, content: 'delete queued', durationMs: 1 });
      const cleared = window.fixture.store.clearToolOutputs('cleanup'); const reference = await pending; await cleared; return reference;
    });
    assert.equal((await call(page, 'readToolOutput', 'cleanup', outcome)).status, 'missing');
    assert.equal(await call(page, 'verifyToolOutput', 'cleanup:child', sibling), true);
    assert.equal(await page.evaluate(() => window.fixture.idb.get('browser-unrelated-sentinel')), 'keep');
    const scan = await call(page, 'searchToolOutputs', 'cleanup', 'delete'); assert.equal(scan.coverage.totalRecords, 0);
  });

  await test('session deletion and all-chat removal retain tool archives referenced by Git history roots', async () => {
    const deletedResult = resultOf('delete-tool', 'retained by deleted-session history');
    const keptResult = resultOf('keep-tool', 'retained by history after remove all');
    const deleted = await call(page, 'archiveToolOutput', 'chat-delete', 'run', deletedResult);
    const kept = await call(page, 'archiveToolOutput', 'chat-keep', 'run', keptResult);
    const unrelated = await call(page, 'archiveToolOutput', 'not-in-chat-index', 'run', resultOf('outside-tool', 'unrelated archive survives'));
    const session = (id, reference) => ({ id, title: id, messages: [{ id: id + '-tool', role: 'tool', content: 'Archived observation', toolOutputRef: reference, timestamp: 1 }], createdAt: 1, updatedAt: 1 });
    const sessions = [session('chat-delete', deleted), session('chat-keep', kept)];
    await page.evaluate(async sessions => {
      for (const session of sessions) {
        await window.fixture.historyApi.captureSessionCheckpoint(session, 'D:/fixture/history-archives', session.id + '-send');
        await window.fixture.historyApi.sealSessionHistory(session);
      }
    }, sessions);
    const persist = sessions => page.evaluate(async sessions => { await window.fixture.chat.setItem('eaicoding-chat', JSON.stringify({ state: { sessions, activeSessionId: sessions[0]?.id ?? null }, version: 3 })); await window.fixture.flushChatStorage(); }, sessions);
    await persist(sessions); await persist(sessions.slice(1));
    assert.deepEqual(JSON.parse((await readAll(page, 'chat-delete', deleted)).text), deletedResult);
    assert.equal(await call(page, 'verifyToolOutput', 'chat-keep', kept), true);
    await page.evaluate(() => window.fixture.chat.removeItem('eaicoding-chat'));
    assert.deepEqual(JSON.parse((await readAll(page, 'chat-keep', kept)).text), keptResult);
    assert.equal(await page.evaluate(() => window.fixture.chat.getItem('eaicoding-chat')), null, 'Live chat index is removed independently of archive roots');
    await page.reload(); await page.waitForFunction(() => Boolean(window.fixture));
    const roots = await page.evaluate(() => window.fixture.historyApi.loadHistoryRoots());
    assert.equal(roots.complete, true); assert.equal(roots.sessions.length, 4, 'Both pre and sealed snapshots remain roots after live chat removal/reload');
    for (const [scope, reference, original] of [['chat-delete', deleted, deletedResult], ['chat-keep', kept, keptResult]]) {
      assert(roots.sessions.some(session => session.id === scope && session.messages.some(message => message.toolOutputRef?.ref === reference.ref)), 'Retained history root references ' + scope);
      assert.deepEqual(JSON.parse((await readAll(page, scope, reference)).text), original, 'History archive stays readable after reload');
    }
    assert.equal(await call(page, 'verifyToolOutput', 'not-in-chat-index', unrelated), true);
    assert.equal(await page.evaluate(() => window.fixture.idb.get('browser-unrelated-sentinel')), 'keep');
  });
  assert.deepEqual(pageErrors, [], 'No unhandled browser errors');
  assert.deepEqual(externalRequests, [], 'Fixture must not request external endpoints');
  console.log(JSON.stringify({ browser: context.browser()?.version() ?? 'persistent Chromium', passed, failed, pageErrors, externalRequests, evidence }, null, 2));
  if (failed) process.exitCode = 1;
} catch (error) {
  process.exitCode = 1; console.error(error.stack ?? error);
} finally {
  const cleanupErrors = [];
  for (const owned of contexts) { try { await owned.close(); } catch (error) { cleanupErrors.push(String(error)); } }
  if (server?.listening) { try { await new Promise((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); }); } catch (error) { cleanupErrors.push(String(error)); } }
  for (const [key, value] of Object.entries(environment)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  try {
    assert.equal(path.dirname(temp), projectTmp); assert(path.basename(temp).startsWith('tool-output-browser-'));
    await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    await assert.rejects(readFile(path.join(temp, 'profile', 'Local State')), { code: 'ENOENT' });
    console.log('CLEANUP owned profile/temp removed; isolated server closed');
  } catch (error) { cleanupErrors.push(String(error)); }
  if (cleanupErrors.length) { process.exitCode = 1; console.error('Cleanup failed: ' + cleanupErrors.join('; ')); }
}
