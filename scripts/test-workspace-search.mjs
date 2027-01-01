import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, realpath, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { WorkspaceSearch } from '../runtime/workspace-search.mjs';

const slash = value => value.replace(/\\/g, '/');
const code = expected => error => error?.code === expected;
async function fixture(run) {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'eaic-workspace-search-'));
  const root = await realpath(temporary), engines = [];
  const context = { root, checkPath: async file => { const relative = path.relative(root, file); assert(!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative)); return await realpath(file); } };
  const put = async (relative, content) => { const file = path.join(root, relative); await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, content); return file; };
  const engine = options => { const result = new WorkspaceSearch(options); engines.push(result); return result; };
  try { await run({ root, context, put, engine }); } finally { for (const search of engines) for (const state of [...search.states]) search.clearScope(state.config.scopeId); assert(path.basename(temporary).startsWith('eaic-workspace-search-')); await rm(temporary, { recursive: true, force: true }); }
}
async function collect(search, input, context, kind = 'search', maximumPages = 300) {
  const values = [], pages = []; let cursor;
  for (let index = 0; index < maximumPages; index++) {
    const page = await search[kind]({ scopeId: 'test', ...input, ...(cursor ? { cursor } : {}) }, context); pages.push(page);
    assert(JSON.stringify(page).length < 110000, 'each response stays below runtime output limit');
    values.push(...page[kind === 'search' ? 'matches' : 'files']);
    if (!page.nextCursor) { assert.equal(page.coverage.complete, true); return { values, pages, last: page }; }
    assert.equal(typeof page.nextCursor, 'string'); assert.equal(page.truncated, true); assert.equal(page.coverage.complete, false);
    assert.notEqual(page.nextCursor, cursor, 'cursor rotates on each page'); cursor = page.nextCursor;
  }
  assert.fail('pagination made insufficient progress');
}

await test('UTF-8, Chinese GBK, case sensitivity, context, and explicit omissions', () => fixture(async ({ put, engine, context }) => {
  const utf = await put('a-中文.txt', '前文\r\n中文 Needle 后文\r\n末尾');
  await put('b-gbk.txt', Buffer.concat([Buffer.from([0xD6, 0xD0, 0xCE, 0xC4]), Buffer.from(' nEeDlE\n')]));
  await put('c-binary.bin', Buffer.from([78, 0, 78])); await put('d-invalid.txt', Buffer.from([0x81])); await put('e-large.txt', 'x'.repeat(400));
  const search = engine({ maxFileBytes: 128, maxPageBytes: 512 });
  const result = await collect(search, { query: 'needle', contextLines: 1 }, context);
  assert.equal(result.values.length, 2); assert.equal(result.values[0].path, slash(utf));
  assert.deepEqual(result.values[0].context.before.map(item => [item.line, item.text]), [[1, '前文']]);
  assert.deepEqual(result.values[0].context.after.map(item => [item.line, item.text]), [[3, '末尾']]);
  assert.equal(result.values[1].encoding, 'gbk'); assert.match(result.values[1].text, /中文/);
  assert.deepEqual(result.last.coverage.encodings, { utf8: 1, gbk: 1 });
  for (const name of ['binaryFiles', 'oversizedFiles', 'invalidEncoding']) assert.equal(result.last.coverage.skipped[name], 1);
  assert.equal(result.last.coverage.exhaustive, false); assert.equal(result.last.truncated, true); assert.equal(result.last.nextCursor, null);
  assert.equal(result.last.errors[0].code, 'SEARCH_INVALID_ENCODING');
  const sensitive = await collect(search, { query: 'Needle', caseSensitive: true }, context); assert.equal(sensitive.values.length, 1);
  assert(result.values.every(item => !item.path.includes('\\')));
}));

await test('glob braces, **, *, ?, include/exclude, Unicode, and skipped dependencies', () => fixture(async ({ put, engine, context, root }) => {
  for (const file of ['src/file1.ts', 'src/nested/file2.js', 'src/skip/file3.ts', 'src/file9.test.ts', 'test/file4.ts', 'root.ts', 'node_modules/file5.ts', 'dist/file6.ts', 'build/file7.ts', '😀.txt']) await put(file, 'needle');
  const search = engine({ directoryBatchSize: 2 });
  const options = { pattern: '{src,test}/**/*.{ts,js}', include: ['**/file?.*'], exclude: ['**/skip/**', '**/*.test.ts'] };
  const found = await collect(search, options, context, 'findFiles');
  assert.deepEqual(found.values.map(file => slash(path.relative(root, file))), ['src/file1.ts', 'src/nested/file2.js', 'test/file4.ts']);
  assert.equal(found.last.coverage.skipped.dependencyDirectories, 3); assert.equal(found.last.coverage.skipped.excludedDirectories, 1);
  const searched = await collect(search, { query: 'needle', include: ['{src,test}/**/*.{ts,js}', '**/file?.*'], exclude: options.exclude }, context);
  assert.equal(searched.values.length, 3);
  const unicode = await collect(search, { pattern: '?.txt' }, context, 'findFiles'); assert.deepEqual(unicode.values, [slash(path.join(root, '😀.txt'))]);
  const windowsSeparators = await collect(search, { pattern: 'src\\**\\*.js' }, context, 'findFiles'); assert.equal(windowsSeparators.values.length, 1);
  for (const pattern of ['[ab].txt', '!*.ts', 'a**/x', '{a,{b,c}}', '@(x)', '../x', 'a//b', '']) await assert.rejects(search.findFiles({ scopeId: 'test', pattern }, context), code('SEARCH_INVALID_GLOB'));
  await assert.rejects(search.search({ scopeId: 'test', query: 'needle', include: '*.ts' }, context), code('SEARCH_INVALID_INPUT'));
}));

await test('deterministic component ordering and resumable streaming directory batches', () => fixture(async ({ put, engine, context, root }) => {
  for (const file of ['z.txt', 'b.txt', 'a.txt', 'a/2.txt', 'a/1.txt']) await put(file, 'needle');
  const search = engine({ directoryBatchSize: 2, maxEntriesPerPage: 3, maxFilesPerPage: 2 });
  const first = await collect(search, { pattern: '**/*', maxResults: 1 }, context, 'findFiles');
  const second = await collect(search, { pattern: '**/*', maxResults: 1 }, context, 'findFiles');
  assert.deepEqual(first.values, second.values); assert.deepEqual(first.values.map(file => slash(path.relative(root, file))), ['a/1.txt', 'a/2.txt', 'a.txt', 'b.txt', 'z.txt']);
  assert(first.pages.some(page => page.coverage.stopReason === 'entryBudget'));
  assert(first.pages.every(page => page.coverage.page.directoryEntriesRead <= 3));
  assert.equal(first.last.coverage.filesVisited, 5); assert.equal(first.last.coverage.exhaustive, true); assert.equal(first.last.truncated, false);
}));

await test('regex syntax, literal mode, anchors and empty matches', () => fixture(async ({ put, engine, context }) => {
  await put('one.txt', 'FOO 12\nfoo 34\na.b\naxb\n'); const search = engine();
  const regex = await collect(search, { query: '^foo\\s+\\d+$', regex: true, maxMatches: 1 }, context); assert.deepEqual(regex.values.map(item => item.line), [1, 2]);
  const literal = await collect(search, { query: 'a.b' }, context); assert.equal(literal.values.length, 1); assert.equal(literal.values[0].line, 3);
  const empty = await collect(search, { query: '^', regex: true, maxMatches: 1 }, context); assert.deepEqual(empty.values.map(item => item.line), [1, 2, 3, 4, 5]);
  await assert.rejects(search.search({ scopeId: 'test', query: '[', regex: true }, context), code('SEARCH_INVALID_REGEX'));
  assert.equal(search.states.size, 0);
}));

await test('single-file esbuild CJS bundles execute regex workers, including minified output', () => fixture(async ({ put, context, root }) => {
  await put('one.txt', 'FOO 12\nfoo 34\nother'); const require = createRequire(import.meta.url);
  for (const minify of [false, true]) {
    const outfile = path.join(root, minify ? 'minified.cjs' : 'regular.cjs');
    const built = await build({ entryPoints: [fileURLToPath(new URL('../runtime/workspace-search.mjs', import.meta.url))], bundle: true, platform: 'node', target: 'node22', format: 'cjs', minify, outfile, logLevel: 'silent' }); assert.equal(built.warnings.length, 0);
    const BundledSearch = require(outfile).WorkspaceSearch, search = new BundledSearch();
    try { const result = await collect(search, { query: '^foo\\s+\\d+$', regex: true, maxMatches: 1, include: ['one.txt'] }, context); assert.deepEqual(result.values.map(item => item.line), [1, 2]); assert.equal(search.states.size, 0); } finally { search.clearScope('test'); }
  }
}));

await test('case folding preserves original columns for expanding Unicode lowercase mappings', () => fixture(async ({ put, engine, context }) => {
  await put('one.txt', 'İNeedle'); const result = await collect(engine(), { query: 'needle' }, context); assert.equal(result.values.length, 1); assert.equal(result.values[0].column, 2);
}));

await test('long-line pagination advances exactly once across lines and files', () => fixture(async ({ put, engine, context, root }) => {
  await put('a.txt', 'x'.repeat(150000) + 'needle' + 'x'.repeat(2000) + '\nneedle two\nneedle three'); await put('b.txt', 'needle four');
  const search = engine(); const result = await collect(search, { query: 'needle', maxMatches: 1 }, context);
  assert.deepEqual(result.values.map(item => [path.basename(item.path), item.line]), [['a.txt', 1], ['a.txt', 2], ['a.txt', 3], ['b.txt', 1]]);
  assert.equal(result.values[0].column, 150001); assert(result.values[0].textStartColumn > 100000); assert(result.values[0].text.includes('needle')); assert.equal(result.values[0].textTruncated, true);
  assert.equal(result.last.coverage.filesScanned, 2); assert.equal(result.last.coverage.filesSearched, 2); assert.equal(result.last.coverage.resultsReturned, 4);
  const initial = await search.search({ scopeId: 'replay', query: 'needle', maxMatches: 1 }, context);
  await search.search({ scopeId: 'replay', query: 'needle', maxMatches: 1, cursor: initial.nextCursor }, context);
  await assert.rejects(search.search({ scopeId: 'replay', query: 'needle', maxMatches: 1, cursor: initial.nextCursor }, context), code('SEARCH_INVALID_CURSOR')); search.clearScope('replay');
  assert.equal(result.values[0].path, slash(path.join(root, 'a.txt')));
}));

await test('partial-file cursors reuse bounded decoded text and release it when complete', () => fixture(async ({ put, engine, context }) => {
  const source = 'needle\n'.repeat(12);
  await put('many.txt', source);
  const search = engine({ maxLinesPerPage: 1 });
  const readBounded = search.readBounded.bind(search); let reads = 0;
  search.readBounded = (...args) => { reads++; return readBounded(...args); };
  const result = await collect(search, { query: 'needle' }, context);
  assert.equal(result.values.length, 12);
  assert.equal(reads, 1, 'each partial-file cursor must reuse the bounded text buffer');
  assert.equal(result.last.coverage.bytesRead, Buffer.byteLength(source));
  assert.equal(search.retainedTextBytes, 0, 'completed searches release cached text');
  const abandoned = await search.search({ scopeId: 'abandoned', query: 'needle' }, context);
  assert(abandoned.nextCursor);
  assert(search.retainedTextBytes > 0);
  search.clearScope('abandoned');
  assert.equal(search.retainedTextBytes, 0, 'closed scopes release cached text');
}));

await test('completed continuation validation is retained until traversal advances', () => fixture(async ({ put, engine, context }) => {
  await put('one.txt', 'needle\nneedle');
  const search = engine();
  const first = await search.search({ scopeId: 'test', query: 'needle', maxMatches: 1 }, context);
  const state = search.cursors.get(first.nextCursor);
  assert(state);
  state.validation = { index: state.stack.length, enumeration: null, complete: true };
  const validation = await search.validateContinuation(
    state,
    { page: { directoryEntriesRead: 0 }, deadline: Date.now() + 1 },
    async () => { throw new Error('completed validation must not reopen directories'); },
    new AbortController().signal,
    () => assert.fail('completed validation must not enumerate directory entries'),
  );
  assert.equal(validation, null);
  assert.equal(state.validation.complete, true);
  search.clearScope('test');
}));

await test('JSON output budgeting paginates without repeating a rejected next match', () => fixture(async ({ put, engine, context }) => {
  await put('many.txt', Array.from({ length: 80 }, (_, index) => '\"'.repeat(900) + 'needle ' + index + 'x'.repeat(900)).join('\n'));
  const result = await collect(engine(), { query: 'needle', maxMatches: 300, contextLines: 5 }, context);
  assert.equal(result.values.length, 80); assert.deepEqual(result.values.map(item => item.line), Array.from({ length: 80 }, (_, index) => index + 1));
  assert(result.pages.some(page => page.coverage.stopReason === 'outputBudget')); assert(result.pages.every(page => page.matches.length > 0 || page.coverage.complete));
}));

await test('cursor binds scope, operation, root, all query parameters, and survives rejected mismatches', () => fixture(async ({ put, engine, context, root }) => {
  await put('one.txt', 'needle\nneedle\nneedle'); const search = engine(); const input = { scopeId: 'test', query: 'needle', maxMatches: 1 };
  const first = await search.search(input, context); assert(first.nextCursor);
  for (const changed of [{ scopeId: 'other' }, { query: 'other' }, { regex: true }, { caseSensitive: true }, { contextLines: 1 }, { maxMatches: 2 }, { include: ['*.txt'] }, { exclude: ['*.js'] }, { directory: path.dirname(root) }]) await assert.rejects(search.search({ ...input, ...changed, cursor: first.nextCursor }, context), code('SEARCH_CURSOR_MISMATCH'));
  await assert.rejects(search.findFiles({ scopeId: 'test', cursor: first.nextCursor }, context), code('SEARCH_CURSOR_MISMATCH'));
  const second = await search.search({ ...input, cursor: first.nextCursor }, context); assert.equal(second.matches[0].line, 2); search.clearScope('test');
  await assert.rejects(search.search({ ...input, cursor: second.nextCursor }, context), code('SEARCH_INVALID_CURSOR')); assert.equal(search.states.size, 0);
}));

await test('partial-file changes, deletion, and active directory changes abort continuation explicitly', () => fixture(async ({ put, engine, context }) => {
  const file = await put('one.txt', 'needle\nneedle'); const search = engine(), input = { scopeId: 'test', query: 'needle', maxMatches: 1 };
  let first = await search.search(input, context); await writeFile(file, 'needle changed\nneedle');
  await assert.rejects(search.search({ ...input, cursor: first.nextCursor }, context), code('WORKSPACE_SEARCH_CHANGED')); assert.equal(search.states.size, 0);
  first = await search.search(input, context); await rm(file);
  await assert.rejects(search.search({ ...input, cursor: first.nextCursor }, context), code('WORKSPACE_SEARCH_CHANGED'));
  await put('one.txt', 'needle\nneedle'); first = await search.search(input, context); await put('two.txt', 'needle');
  await assert.rejects(search.search({ ...input, cursor: first.nextCursor }, context), code('WORKSPACE_SEARCH_CHANGED'));
}));

await test('pre-abort, in-flight regex abort, and scope revocation during initialization release state', () => fixture(async ({ put, engine, context }) => {
  await put('one.txt', 'a'.repeat(30000) + '!'); const search = engine({ regexTimeoutMs: 1000 });
  const pre = new AbortController(); pre.abort(new Error('pre-cancel')); await assert.rejects(search.search({ scopeId: 'test', query: 'x', signal: pre.signal }, context), /pre-cancel/);
  const running = new AbortController(); let timer; const abortContext = { ...context, checkPath: async file => { if (path.basename(file) === 'one.txt') timer = setTimeout(() => running.abort(new Error('running-cancel')), 25); return await context.checkPath(file); } };
  try { await assert.rejects(search.search({ scopeId: 'test', query: '(a+)+$', regex: true, signal: running.signal }, abortContext), /running-cancel/); } finally { clearTimeout(timer); }
  assert.equal(search.states.size, 0);
  let release, entered; const gate = new Promise(resolve => { release = resolve; }), ready = new Promise(resolve => { entered = resolve; });
  const pending = search.search({ scopeId: 'revoked', query: 'x' }, { ...context, checkPath: async file => { entered(); await gate; return await context.checkPath(file); } });
  await ready; search.clearScope('revoked'); release(); await assert.rejects(pending, code('SEARCH_SCOPE_CLOSED')); assert.equal(search.states.size, 0);
}));

await test('catastrophic regex is terminated while main event-loop timers keep running', () => fixture(async ({ put, engine, context }) => {
  await put('one.txt', 'a'.repeat(30000) + '!'); const search = engine({ regexTimeoutMs: 60 }); let ticks = 0; const timer = setInterval(() => ticks++, 5), started = Date.now();
  try { await assert.rejects(search.search({ scopeId: 'test', query: '(a+)+$', regex: true }, context), code('SEARCH_REGEX_TIMEOUT')); } finally { clearInterval(timer); }
  assert(ticks > 2, 'worker must leave main event loop responsive'); assert(Date.now() - started < 2500); assert.equal(search.states.size, 0);
  const normal = await collect(search, { query: '^a+$', regex: true }, context); assert.equal(normal.values.length, 0);
}));

await test('scan byte, file, line and depth budgets report resumable coverage and omissions', () => fixture(async ({ put, engine, context }) => {
  await put('a.txt', 'n'.repeat(50)); await put('b.txt', 'n'.repeat(50)); await put('c.txt', 'n'.repeat(50));
  const bytes = await collect(engine({ maxFileBytes: 64, maxPageBytes: 80 }), { query: 'none' }, context); assert(bytes.pages.some(page => page.coverage.stopReason === 'byteBudget')); assert(bytes.pages.every(page => page.coverage.page.bytesRead <= 80)); assert.equal(bytes.last.coverage.filesScanned, 3);
  const files = await collect(engine({ maxFilesPerPage: 1 }), { query: 'none' }, context); assert(files.pages.some(page => page.coverage.stopReason === 'fileBudget')); assert(files.pages.every(page => page.filesScanned <= 1));
  await put('lines.txt', 'n\n'.repeat(20)); const lines = await collect(engine({ maxLinesPerPage: 2 }), { query: 'none', include: ['lines.txt'] }, context); assert(lines.pages.some(page => page.coverage.stopReason === 'lineBudget')); assert(lines.pages.every(page => page.coverage.page.linesScanned <= 2)); assert.equal(lines.last.coverage.linesScanned, 21);
  await put('deep/too-deep/one.txt', 'needle'); const depth = await collect(engine({ maxDepth: 2 }), { query: 'needle' }, context); assert.equal(depth.last.coverage.skipped.depthLimit, 1); assert.equal(depth.last.coverage.exhaustive, false); assert(depth.pages.some(page => page.errors.some(error => error.code === 'SEARCH_DEPTH_LIMIT')));
}));

await test('permission errors and symlinks are visible without following targets', () => fixture(async ({ put, engine, context, root }) => {
  await put('ok.txt', 'needle'); await put('blocked.txt', 'needle'); await put('forbidden/hidden.txt', 'needle');
  let linked = false; try { await symlink(path.join(root, 'forbidden'), path.join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir'); linked = true; } catch (error) { if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) throw error; }
  const checked = { ...context, checkPath: async file => { if (['blocked.txt', 'forbidden'].includes(path.basename(file))) throw Object.assign(new Error('fixture permission denied'), { code: 'EACCES' }); return await context.checkPath(file); } };
  const found = await collect(engine(), { query: 'needle' }, checked); assert.equal(found.values.length, 1); assert.equal(found.last.coverage.skipped.unreadableFiles, 1); assert.equal(found.last.coverage.skipped.unreadableDirectories, 1); assert.equal(found.last.coverage.skipped.symbolicLinks, linked ? 1 : 0); assert.equal(found.last.coverage.exhaustive, false); assert.equal(found.last.coverage.errors, 2);
}));

await test('cursor capacity, TTL, and concurrent replay remain bounded', () => fixture(async ({ put, engine, context }) => {
  await put('one.txt', 'needle\nneedle\nneedle'); const search = engine({ maxSessions: 1, cursorTtlMs: 1000 }), input = { scopeId: 'test', query: 'needle', maxMatches: 1 };
  const first = await search.search(input, context); await assert.rejects(search.search({ ...input, scopeId: 'other' }, context), code('SEARCH_CURSOR_CAPACITY'));
  const replay = await Promise.allSettled([search.search({ ...input, cursor: first.nextCursor }, context), search.search({ ...input, cursor: first.nextCursor }, context)]); assert.equal(replay.filter(item => item.status === 'fulfilled').length, 1); assert.equal(replay.filter(item => item.status === 'rejected' && item.reason.code === 'SEARCH_INVALID_CURSOR').length, 1); search.clearScope('test');
  const expiring = engine({ cursorTtlMs: 5 }); const page = await expiring.search(input, context); await new Promise(resolve => setTimeout(resolve, 15)); await assert.rejects(expiring.search({ ...input, cursor: page.nextCursor }, context), code('SEARCH_INVALID_CURSOR')); assert.equal(expiring.states.size, 0);
}));

await test('more than 10000 real files are fully searchable and findable over continuation pages', { timeout: 180000 }, () => fixture(async ({ put, engine, context, root }) => {
  const total = 10050;
  for (let offset = 0; offset < total; offset += 64) await Promise.all(Array.from({ length: Math.min(64, total - offset) }, (_, step) => { const index = offset + step, group = String(Math.floor(index / 500)).padStart(2, '0'), file = String(index).padStart(5, '0'); return put(group + '/' + file + '.txt', index === total - 1 ? 'found-sentinel' : 'ordinary'); }));
  const search = engine({ maxPageMs: 4000, maxFilesPerPage: 750 });
  const result = await collect(search, { query: 'found-sentinel' }, context); assert.equal(result.values.length, 1); assert.equal(result.values[0].path, slash(path.join(root, '20/10049.txt'))); assert.equal(result.last.coverage.filesVisited, total); assert.equal(result.last.coverage.filesScanned, total); assert.equal(result.last.coverage.filesSearched, total); assert(result.pages.length > 10); assert.equal(result.last.coverage.exhaustive, true); assert.equal(result.last.truncated, false);
  const found = await collect(search, { pattern: '**/*.txt', maxResults: 1000 }, context, 'findFiles'); assert.equal(found.values.length, total); assert.equal(new Set(found.values).size, total); assert.equal(found.last.coverage.filesScanned, total); assert.equal(found.last.coverage.complete, true); assert(found.pages.length > 10);
}));
