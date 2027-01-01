import { opendir, lstat, realpath, open } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { Worker } from 'node:worker_threads';

const slash = value => value.replace(/\\/g, '/');
const identity = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const fail = (code, message) => Object.assign(new Error(message), { code });
const fingerprint = info => [info.dev, info.ino, info.mode, info.size, info.mtimeNs, info.ctimeNs].join(':');
const DEFAULT_SKIP = new Set(['node_modules', '.git', '.codegraph', 'target', 'dist', 'build', 'coverage', '.cache', '.tmp', '.venv', 'venv', '__pycache__', '.next', '.nuxt', '.svelte-kit', '.turbo', 'vendor']);
const newDirectoryDigest = () => ({ count: 0, hash: Buffer.alloc(32) });
const directorySignature = digest => digest.count + ':' + digest.hash.toString('hex');
function digestEntry(digest, entry) {
  const type = entry.isDirectory() ? 'd' : entry.isFile() ? 'f' : entry.isSymbolicLink() ? 'l' : 'o';
  const hash = createHash('sha256').update(entry.name).update('\0' + type).digest();
  for (let index = 0; index < hash.length; index++) digest.hash[index] ^= hash[index];
  digest.count++;
}

export const WORKSPACE_SEARCH_LIMITS = Object.freeze({
  maxFileBytes: 8 * 1024 * 1024, maxPageBytes: 32 * 1024 * 1024,
  maxFilesPerPage: 1000, maxEntriesPerPage: 20000, maxLinesPerPage: 100000,
  maxPageMs: 1000, maxOutputChars: 80000, directoryBatchSize: 256, maxDepth: 128,
  maxSessions: 16, cursorTtlMs: 300000, regexTimeoutMs: 500, maxRetainedTextBytes: 16 * 1024 * 1024,
});

function boundedInteger(value, fallback, maximum, name, minimum = 1) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < minimum) throw fail('SEARCH_INVALID_INPUT', name + ' 必须是整数，且至少为 ' + minimum);
  return Math.min(value, maximum);
}

// Deliberately small glob dialect: *, ?, whole-segment ** and non-nested {a,b}.
// Backslashes are path separators; no escaping, character classes or extglobs.
function expandGlob(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 512) throw fail('SEARCH_INVALID_GLOB', 'glob 必须是 1–512 字符的字符串');
  let value = slash(raw);
  if (value.startsWith('!') || /[\[\]]|[?*+@!]\(/.test(value) || value.startsWith('/') || /^[A-Za-z]:/.test(value) || value.split('/').includes('..')) {
    throw fail('SEARCH_INVALID_GLOB', 'glob 不支持否定、字符类、extglob、绝对路径或 ..：' + raw);
  }
  if (value.startsWith('./')) value = value.slice(2);
  if (value.endsWith('/')) value += '**';
  if (!value || value.includes('//')) throw fail('SEARCH_INVALID_GLOB', 'glob 路径无效：' + raw);
  let expanded = [''];
  for (let i = 0; i < value.length;) {
    if (value[i] === '}') throw fail('SEARCH_INVALID_GLOB', 'glob 花括号不匹配：' + raw);
    if (value[i] !== '{') { const char = value[i++]; expanded = expanded.map(item => item + char); continue; }
    const end = value.indexOf('}', i + 1), body = value.slice(i + 1, end);
    if (end < 0 || body.includes('{') || !body.includes(',') || body.split(',').some(item => !item)) throw fail('SEARCH_INVALID_GLOB', 'glob 仅支持非嵌套 {a,b}：' + raw);
    expanded = expanded.flatMap(prefix => body.split(',').map(item => prefix + item));
    if (expanded.length > 32) throw fail('SEARCH_INVALID_GLOB', 'glob 花括号展开最多 32 项');
    i = end + 1;
  }
  return expanded.map(item => {
    const segments = item.split('/');
    if (segments.some(segment => segment.includes('**') && segment !== '**')) throw fail('SEARCH_INVALID_GLOB', '** 必须是完整路径段：' + raw);
    return { segments, basename: segments.length === 1 && segments[0] !== '**' };
  });
}

function matchSegment(pattern, text) {
  // Dynamic programming, bounded by pattern length, with no RegExp backtracking.
  text = Array.from(text);
  let row = new Uint8Array(text.length + 1); row[0] = 1;
  for (const char of pattern) {
    const next = new Uint8Array(text.length + 1);
    if (char === '*') next[0] = row[0];
    for (let j = 1; j <= text.length; j++) next[j] = char === '*' ? row[j] || next[j - 1] : row[j - 1] && (char === '?' || char === text[j - 1]) ? 1 : 0;
    row = next;
  }
  return !!row[text.length];
}

function matchesGlob(compiled, relative) {
  const parts = relative.split('/');
  return compiled.some(({ segments, basename }) => {
    if (basename) return matchSegment(segments[0], parts.at(-1));
    let row = new Uint8Array(parts.length + 1); row[0] = 1;
    for (const segment of segments) {
      const next = new Uint8Array(parts.length + 1);
      if (segment === '**') next[0] = row[0];
      for (let j = 1; j <= parts.length; j++) next[j] = segment === '**' ? row[j] || next[j - 1] : row[j - 1] && matchSegment(segment, parts[j - 1]) ? 1 : 0;
      row = next;
    }
    return !!row[parts.length];
  });
}

function filters(value, name) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 32 || value.some(item => typeof item !== 'string')) throw fail('SEARCH_INVALID_INPUT', name + ' 必须是最多 32 项的字符串数组');
  return [...new Set(value)].sort(compare);
}

function normalize(kind, input, root) {
  if (typeof input.scopeId !== 'string' || !input.scopeId || input.scopeId.length > 256) throw fail('SEARCH_INVALID_INPUT', 'scopeId 无效');
  if (typeof root !== 'string' || !path.isAbsolute(root)) throw fail('SEARCH_INVALID_INPUT', 'root 必须是绝对路径');
  const directory = input.directory ?? root;
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) throw fail('SEARCH_INVALID_INPUT', 'directory 必须由调用方解析为 canonical 绝对路径');
  const include = filters(input.include, 'include'), exclude = filters(input.exclude, 'exclude');
  const config = { kind, scopeId: input.scopeId, root: identity(root), directory: path.resolve(directory), include, exclude };
  if (kind === 'search') {
    if (typeof input.query !== 'string' || !input.query || input.query.length > 2000) throw fail('SEARCH_INVALID_INPUT', '搜索词不能为空且最多 2000 字符');
    for (const key of ['regex', 'caseSensitive']) if (input[key] !== undefined && typeof input[key] !== 'boolean') throw fail('SEARCH_INVALID_INPUT', key + ' 必须是布尔值');
    Object.assign(config, { query: input.query, regex: input.regex ?? false, caseSensitive: input.caseSensitive ?? false, contextLines: boundedInteger(input.contextLines, 0, 5, 'contextLines', 0), limit: boundedInteger(input.maxMatches, 100, 300, 'maxMatches') });
  } else {
    Object.assign(config, { pattern: input.pattern ?? '**/*', limit: boundedInteger(input.maxResults, 200, 1000, 'maxResults') });
  }
  const compiled = { include: include.flatMap(expandGlob), exclude: exclude.flatMap(expandGlob), pattern: kind === 'findFiles' ? expandGlob(config.pattern) : null };
  return { config, compiled, key: createHash('sha256').update(JSON.stringify(config)).digest('hex') };
}

// A max heap retains only the next lexical batch while streaming any size directory.
function retainEntry(heap, entry, maximum) {
  if (heap.length === maximum && compare(entry.name, heap[0].name) >= 0) return;
  if (heap.length < maximum) {
    heap.push(entry); let index = heap.length - 1;
    while (index > 0) { const parent = (index - 1) >> 1; if (compare(heap[parent].name, heap[index].name) >= 0) break; [heap[parent], heap[index]] = [heap[index], heap[parent]]; index = parent; }
  } else {
    heap[0] = entry; let index = 0;
    for (;;) { let next = index, left = index * 2 + 1, right = left + 1; if (left < heap.length && compare(heap[left].name, heap[next].name) > 0) next = left; if (right < heap.length && compare(heap[right].name, heap[next].name) > 0) next = right; if (next === index) break; [heap[next], heap[index]] = [heap[index], heap[next]]; index = next; }
  }
}

// Kept self-contained so its source also runs inside an eval Worker after CJS bundling.
function textScannerFactory() {
const fail = (code, message) => Object.assign(new Error(message), { code });
function snippet(text, column, maximum) {
  let start = Math.max(0, column - Math.floor(maximum / 3));
  if (start && text.charCodeAt(start) >= 0xDC00 && text.charCodeAt(start) <= 0xDFFF) start--;
  let end = Math.min(text.length, start + maximum);
  if (end < text.length && text.charCodeAt(end - 1) >= 0xD800 && text.charCodeAt(end - 1) <= 0xDBFF) end--;
  return { text: text.slice(start, end), textStartColumn: start + 1, textTruncated: start > 0 || end < text.length };
}

function contextFor(text, start, newline, lineNumber, count) {
  const before = [], after = []; let end = start - 1, number = lineNumber - 1;
  for (let i = 0; i < count && end >= 0; i++) {
    const previous = text.lastIndexOf('\n', end - 1), line = text.slice(previous + 1, end).replace(/\r$/, '');
    before.unshift({ line: number--, ...snippet(line, 0, 400) }); end = previous;
  }
  let offset = newline < 0 ? text.length + 1 : newline + 1; number = lineNumber + 1;
  for (let i = 0; i < count && offset <= text.length; i++) {
    const next = text.indexOf('\n', offset), line = text.slice(offset, next < 0 ? text.length : next).replace(/\r$/, '');
    after.push({ line: number++, ...snippet(line, 0, 400) }); offset = next < 0 ? text.length + 1 : next + 1;
  }
  return { before, after };
}

function literalIndex(original, query, caseSensitive) {
  if (caseSensitive) return original.indexOf(query);
  const folded = original.toLowerCase(), index = folded.indexOf(query);
  if (index < 0 || folded.length === original.length) return index;
  let sourceOffset = 0, foldedOffset = 0;
  for (const char of original) { const next = foldedOffset + char.toLowerCase().length; if (index < next) return sourceOffset; foldedOffset = next; sourceOffset += char.length; }
  return sourceOffset;
}

async function scanText(task, matcher, signal) {
  const matches = []; let offset = task.offset, line = task.line, linesScanned = 0, outputChars = 0, reason = null, done = false;
  while (offset <= task.text.length) {
    signal?.throwIfAborted();
    if (linesScanned >= task.maxLines) { reason = 'lineBudget'; break; }
    if (matches.length >= task.maxMatches) { reason = 'maxMatches'; break; }
    if (linesScanned && Date.now() >= task.deadline) { reason = 'timeBudget'; break; }
    const newline = task.text.indexOf('\n', offset), end = newline < 0 ? task.text.length : newline;
    const original = task.text.slice(offset, end).replace(/\r$/, '');
    let index;
    if (matcher instanceof RegExp) { const match = matcher.exec(original); index = match?.index ?? -1; }
    else index = literalIndex(original, matcher, task.caseSensitive);
    if (index >= 0) {
      const match = { path: task.path, line, column: index + 1, ...snippet(original, index, 1200), encoding: task.encoding };
      if (task.contextLines) match.context = contextFor(task.text, offset, newline, line, task.contextLines);
      const size = JSON.stringify(match).length + 1;
      if (outputChars + size > task.maxOutputChars) {
        if (!task.outputNonEmpty && !matches.length) throw fail('SEARCH_OUTPUT_LIMIT', '单条匹配路径超过输出预算，请缩小搜索目录');
        reason = 'outputBudget'; break;
      }
      matches.push(match); outputChars += size;
    }
    linesScanned++; line++; offset = newline < 0 ? task.text.length + 1 : newline + 1;
    if (newline < 0) { done = true; break; }
    if (linesScanned % 256 === 0) await new Promise(resolve => setImmediate(resolve));
  }
  return { matches, offset, line, done, linesScanned, outputChars, reason };
}
return scanText;
}
const scanText = textScannerFactory();

// Every user regex executes only in this disposable worker. A timeout terminates
// V8 execution, including catastrophic backtracking; the main event loop stays live.
function regexWorkerMain(parentPort, factory) {
  let matcher; const scanText = factory();
  parentPort.on('message', async message => {
    try {
      if (message.type === 'init') { matcher = new RegExp(message.query, message.caseSensitive ? 'u' : 'iu'); parentPort.postMessage({ ok: true }); }
      else parentPort.postMessage({ ok: true, result: await scanText(message.task, matcher) });
    } catch (error) { parentPort.postMessage({ ok: false, error: error.message, code: error.code ?? 'SEARCH_INVALID_REGEX' }); }
  });
}

class RegexScanner {
  constructor(timeoutMs) {
    this.timeoutMs = timeoutMs; this.pending = null;
    const source = '(' + regexWorkerMain.toString() + ')(require("node:worker_threads").parentPort,(' + textScannerFactory.toString() + '))';
    this.worker = new Worker(source, { eval: true, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 } });
    this.worker.on('message', message => this.pending?.finish(message.ok ? null : fail(message.code, '正则扫描失败：' + message.error), message.result));
    this.worker.on('error', error => this.pending?.finish(fail('SEARCH_REGEX_WORKER_FAILED', error.message)));
    this.worker.on('exit', code => this.pending?.finish(fail('SEARCH_REGEX_WORKER_FAILED', '正则 Worker 已退出：' + code)));
  }
  request(message, signal, timeout = this.timeoutMs) {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(fail('SEARCH_REGEX_TIMEOUT', '正则扫描超时（' + timeout + ' ms），已终止 Worker；请简化正则或缩小搜索范围')), timeout);
      const abort = () => finish(signal.reason ?? fail('ABORT_ERR', '搜索已取消'));
      const finish = (error, value) => { if (!this.pending) return; clearTimeout(timer); signal?.removeEventListener('abort', abort); this.pending = null; error ? reject(error) : resolve(value); };
      this.pending = { finish }; signal?.addEventListener('abort', abort, { once: true });
      try { this.worker.postMessage(message); } catch (error) { finish(error); }
    });
  }
  async init(config, signal) { await this.request({ type: 'init', query: config.query, caseSensitive: config.caseSensitive }, signal, 2000); }
  async close() { await this.worker.terminate(); }
}

/**
 * Stateful, bounded workspace retrieval, with single-use opaque cursors.
 * Caller canonicalizes directory and supplies checkPath(absolutePath).
 * Results use deterministic depth-first, code-unit lexical component order.
 * Continuations must repeat all effective query/filter/page-size parameters.
 * This is a live traversal, not a filesystem snapshot: active ancestor directories
 * and partially scanned files are checked; completed files are not revalidated.
 */
export class WorkspaceSearch {
  constructor(options = {}) {
    this.limits = { ...WORKSPACE_SEARCH_LIMITS };
    for (const [name, maximum] of Object.entries(WORKSPACE_SEARCH_LIMITS)) this.limits[name] = boundedInteger(options[name], maximum, maximum * 4, name);
    if (this.limits.maxPageBytes < this.limits.maxFileBytes || this.limits.maxOutputChars < 8000) throw fail('SEARCH_INVALID_INPUT', '页字节预算不能小于单文件预算，输出预算至少 8000 字符');
    this.cursors = new Map(); this.states = new Set(); this.retainedTextBytes = 0;
  }
  clearScope(scopeId) { for (const state of this.states) if (state.config.scopeId === scopeId) this.dispose(state); }
  releasePendingText(pending) {
    if (!pending?.retainedTextBytes) return;
    this.retainedTextBytes -= pending.retainedTextBytes;
    pending.retainedTextBytes = 0;
    pending.text = undefined;
  }
  dispose(state) {
    state.closed = true; state.controller.abort(fail('SEARCH_SCOPE_CLOSED', '搜索作用域已关闭或游标已失效'));
    if (state.token) this.cursors.delete(state.token); this.states.delete(state);
    this.releasePendingText(state.pending);
    for (const frame of state.stack) if (frame.enumeration) { const directory = frame.enumeration.directory; frame.enumeration = null; void directory.close().catch(() => {}); }
    if (state.validation?.enumeration) { const directory = state.validation.enumeration.directory; state.validation.enumeration = null; void directory.close().catch(() => {}); }
  }
  async search(input, context) { return await this.run('search', input, context); }
  async findFiles(input, context) { return await this.run('findFiles', input, context); }
  async checked(file, checkPath, signal) {
    signal.throwIfAborted(); const info = await lstat(file, { bigint: true });
    if (info.isSymbolicLink()) throw fail('SEARCH_SYMLINK', '跳过符号链接');
    const authorized = await checkPath(file);
    if (typeof authorized === 'string' && identity(authorized) !== identity(file)) throw fail('SEARCH_PATH_CHANGED', '路径解析已变化：' + slash(file));
    if (identity(await realpath(file)) !== identity(file)) throw fail('SEARCH_PATH_CHANGED', '跳过经过符号链接的路径：' + slash(file));
    signal.throwIfAborted(); return info;
  }
  async validateFrame(frame, checkPath, signal) {
    let info; try { info = await this.checked(frame.path, checkPath, signal); } catch (error) { signal.throwIfAborted(); throw fail('WORKSPACE_SEARCH_CHANGED', '搜索目录已变化或不可访问，请重新搜索：' + slash(frame.path) + '；' + error.message); }
    if (!info.isDirectory() || fingerprint(info) !== frame.signature) throw fail('WORKSPACE_SEARCH_CHANGED', '搜索目录在分页期间变化，请重新搜索：' + slash(frame.path));
  }
  async run(kind, input, { root, checkPath }) {
    if (typeof checkPath !== 'function') throw fail('SEARCH_INVALID_INPUT', '必须提供 checkPath 回调');
    input.signal?.throwIfAborted();
    const now = Date.now(); for (const state of this.states) if (!state.busy && state.expires <= now) this.dispose(state);
    const normalized = normalize(kind, input, root); let state, fresh = false;
    if (input.cursor !== undefined && input.cursor !== null) {
      if (typeof input.cursor !== 'string' || input.cursor.length > 128) throw fail('SEARCH_INVALID_CURSOR', '无效搜索游标');
      state = this.cursors.get(input.cursor);
      if (!state || state.closed) throw fail('SEARCH_INVALID_CURSOR', '搜索游标无效、已使用或已过期，请重新搜索');
      if (state.key !== normalized.key) throw fail('SEARCH_CURSOR_MISMATCH', '搜索游标绑定的 scope、目录、查询或分页参数不匹配；继续时请重复原参数');
      this.cursors.delete(input.cursor); state.token = null;
    } else {
      if (this.states.size >= this.limits.maxSessions) throw fail('SEARCH_CURSOR_CAPACITY', '活动搜索过多，请清理已完成的作用域或等待游标过期');
      const controller = new AbortController();
      state = { ...normalized, controller, stack: [], pending: null, token: null, closed: false, busy: false, expires: now + this.limits.cursorTtlMs, counts: { directoriesVisited: 1, directoryEntriesRead: 0, filesVisited: 0, filesScanned: 0, filesSearched: 0, bytesRead: 0, linesScanned: 0, resultsReturned: 0, errors: 0 }, skipped: { dependencyDirectories: 0, symbolicLinks: 0, excludedDirectories: 0, filteredFiles: 0, binaryFiles: 0, oversizedFiles: 0, unreadableFiles: 0, unreadableDirectories: 0, depthLimit: 0, otherEntries: 0, invalidEncoding: 0 }, encodings: { utf8: 0, gbk: 0 } };
      this.states.add(state); fresh = true;
    }
    state.busy = true; const signal = input.signal ? AbortSignal.any([input.signal, state.controller.signal]) : state.controller.signal;
    const page = { directoryEntriesRead: 0, filesVisited: 0, filesScanned: 0, bytesRead: 0, linesScanned: 0 }, results = [], errors = [];
    const budget = { page, started: Date.now(), deadline: Date.now() + this.limits.maxPageMs, outputChars: 0 }; let scanner;
    const count = (key, amount = 1) => { state.counts[key] += amount; if (key in page) page[key] += amount; };
    const report = (file, error, category) => { state.skipped[category]++; count('errors'); if (errors.length < 10) errors.push({ path: slash(file), code: error.code ?? 'SEARCH_IO_ERROR', error: String(error.message ?? error).slice(0, 300) }); };
    let reason = null;
    try {
      if (fresh) {
        const info = await this.checked(state.config.directory, checkPath, signal);
        if (!info.isDirectory()) throw fail('SEARCH_INVALID_INPUT', '搜索目录不是目录');
        state.stack.push({ path: state.config.directory, relative: '', signature: fingerprint(info), after: null, batch: [], index: 0, enumeration: null });
      }
      for (const frame of state.stack) await this.validateFrame(frame, checkPath, signal);
      budget.deadline = Date.now() + this.limits.maxPageMs;
      if (!fresh) reason = await this.validateContinuation(state, budget, checkPath, signal, count);
      if (!reason && kind === 'search' && state.config.regex) { scanner = new RegexScanner(this.limits.regexTimeoutMs); await scanner.init(state.config, signal); }
      while (!reason) {
        signal.throwIfAborted();
        if (!state.pending && !state.stack.length) break;
        if (results.length >= state.config.limit) { reason = 'maxMatches'; break; }
        if (page.filesScanned >= this.limits.maxFilesPerPage) { reason = 'fileBudget'; break; }
        if (page.linesScanned >= this.limits.maxLinesPerPage) { reason = 'lineBudget'; break; }
        if (Date.now() >= budget.deadline) { reason = 'timeBudget'; break; }
        if (!state.pending) {
          const next = await this.nextFile(state, budget, checkPath, signal, count, report);
          if (next.paused) { reason = next.paused; break; }
          if (!next.file) break;
          state.pending = { path: next.file, relative: next.relative, offset: 0, line: 1, started: false, text: undefined, retainedTextBytes: 0 };
        }
        const pending = state.pending;
        try {
          const info = await this.checked(pending.path, checkPath, signal), signature = fingerprint(info);
          if (!info.isFile() || (pending.signature && pending.signature !== signature)) throw fail('WORKSPACE_SEARCH_CHANGED', '续查文件已变化，请重新搜索：' + slash(pending.path));
          if (kind === 'findFiles') {
            const file = slash(pending.path), size = JSON.stringify(file).length + 1;
            if (budget.outputChars + size > this.limits.maxOutputChars) { if (!results.length) throw fail('SEARCH_OUTPUT_LIMIT', '单个路径超过输出预算'); reason = 'outputBudget'; break; }
            results.push(file); budget.outputChars += size; count('filesScanned'); count('resultsReturned'); state.pending = null; continue;
          }
          if (Number(info.size) > this.limits.maxFileBytes) { report(pending.path, fail('SEARCH_FILE_TOO_LARGE', '文件为 ' + info.size + ' 字节，超过单文件预算 ' + this.limits.maxFileBytes + ' 字节'), 'oversizedFiles'); state.pending = null; continue; }
          pending.signature = signature;
          if (typeof pending.text !== 'string' && page.bytesRead + Number(info.size) > this.limits.maxPageBytes) { reason = 'byteBudget'; break; }
          if (!pending.started) { pending.started = true; count('filesScanned'); }
          let text = pending.text, encoding = pending.encoding ?? 'utf8';
          if (typeof text !== 'string') {
            const bytes = await this.readBounded(pending.path, info, signal); count('bytesRead', bytes.length);
            const digest = createHash('sha256').update(bytes).digest('hex');
            if (pending.digest && pending.digest !== digest) throw fail('WORKSPACE_SEARCH_CHANGED', '续查文件内容已变化，请重新搜索：' + slash(pending.path));
            pending.digest = digest;
            if (bytes.includes(0)) { state.skipped.binaryFiles++; state.pending = null; continue; }
            try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { encoding = 'gbk'; try { text = new TextDecoder('gbk', { fatal: true }).decode(bytes); } catch { report(pending.path, fail('SEARCH_INVALID_ENCODING', '文件既不是有效 UTF-8 也不是有效 GBK'), 'invalidEncoding'); state.pending = null; continue; } }
            if (!pending.encoding) { pending.encoding = encoding; state.encodings[encoding]++; }
          }
          const task = { text, offset: pending.offset, line: pending.line, path: slash(pending.path), encoding, caseSensitive: state.config.caseSensitive, contextLines: state.config.contextLines, maxMatches: state.config.limit - results.length, maxLines: this.limits.maxLinesPerPage - page.linesScanned, maxOutputChars: this.limits.maxOutputChars - budget.outputChars, outputNonEmpty: results.length > 0, deadline: budget.deadline };
          if (scanner) task.deadline = Math.min(task.deadline, Date.now() + Math.max(1, Math.floor(this.limits.regexTimeoutMs * 0.75)));
          const scanned = scanner ? await scanner.request({ type: 'scan', task }, signal) : await scanText(task, state.config.caseSensitive ? state.config.query : state.config.query.toLowerCase(), signal);
          results.push(...scanned.matches); budget.outputChars += scanned.outputChars; count('linesScanned', scanned.linesScanned); count('resultsReturned', scanned.matches.length);
          pending.offset = scanned.offset; pending.line = scanned.line;
          if (scanned.linesScanned > 0 || scanned.done) state.validation = null;
          if (scanned.done) { count('filesSearched'); this.releasePendingText(pending); state.pending = null; }
          else if (typeof pending.text !== 'string') {
            const retainedTextBytes = text.length * 2;
            if (retainedTextBytes <= this.limits.maxRetainedTextBytes - this.retainedTextBytes) {
              pending.text = text; pending.retainedTextBytes = retainedTextBytes; this.retainedTextBytes += retainedTextBytes;
            }
          }
          if (scanned.reason) { reason = scanned.reason; break; }
        } catch (error) {
          signal.throwIfAborted();
          if (error.code?.startsWith('SEARCH_REGEX') || ['WORKSPACE_SEARCH_CHANGED', 'SEARCH_OUTPUT_LIMIT', 'SEARCH_INVALID_REGEX'].includes(error.code)) throw error;
          if (pending.digest) throw fail('WORKSPACE_SEARCH_CHANGED', '续查文件已变化或不可访问，请重新搜索：' + slash(pending.path) + '；' + error.message);
          report(pending.path, error, error.code === 'SEARCH_SYMLINK' ? 'symbolicLinks' : 'unreadableFiles'); this.releasePendingText(pending); state.pending = null;
        }
      }
      signal.throwIfAborted();
      const complete = !state.pending && !state.stack.length; let nextCursor = null;
      if (!complete) { nextCursor = randomBytes(24).toString('base64url'); state.token = nextCursor; state.expires = Date.now() + this.limits.cursorTtlMs; this.cursors.set(nextCursor, state); }
      const omitted = state.skipped.oversizedFiles + state.skipped.unreadableFiles + state.skipped.unreadableDirectories + state.skipped.depthLimit + state.skipped.invalidEncoding;
      const coverage = { ...state.counts, skipped: { ...state.skipped }, encodings: { ...state.encodings }, complete, exhaustive: complete && omitted === 0, stopReason: complete ? 'complete' : reason ?? 'pageBudget', page: { ...page, elapsedMs: Date.now() - budget.started }, limits: { ...this.limits }, consistency: { mode: 'live', activeDirectoriesAndPartialFilesValidated: true, completedFilesRevalidated: false, partialFileCacheBudgetBytes: this.limits.maxRetainedTextBytes, notice: '分页会校验活动目录和续扫文件的文件系统签名。在可用内存预算内，未完成文件会复用首次完整读取并校验后的文本；已扫描完的文件不会重读。需要同一时刻的全工程快照时，请在搜索期间暂停修改。' }, ordering: 'depth-first; path components sorted by UTF-16 code units', cursorExpiresAt: nextCursor ? new Date(state.expires).toISOString() : null };
      const response = { [kind === 'search' ? 'matches' : 'files']: results, filesScanned: page.filesScanned, truncated: !complete || omitted > 0, errors, nextCursor, coverage };
      if (complete) this.dispose(state); return response;
    } catch (error) { this.dispose(state); throw error; } finally { state.busy = false; if (scanner) await scanner.close(); }
  }
  async nextFile(state, budget, checkPath, signal, count, report) {
    while (state.stack.length) {
      signal.throwIfAborted();
      if (Date.now() >= budget.deadline) return { paused: 'timeBudget' };
      const frame = state.stack.at(-1);
      if (frame.index >= frame.batch.length) {
        try {
          if (!frame.enumeration) { await this.validateFrame(frame, checkPath, signal); frame.enumeration = { directory: await opendir(frame.path), heap: [], digest: newDirectoryDigest() }; }
          while (true) {
            signal.throwIfAborted();
            if (budget.page.directoryEntriesRead >= this.limits.maxEntriesPerPage) return { paused: 'entryBudget' };
            if (Date.now() >= budget.deadline) return { paused: 'timeBudget' };
            const entry = await frame.enumeration.directory.read();
            if (!entry) {
              await frame.enumeration.directory.close(); const batch = frame.enumeration.heap, contentSignature = directorySignature(frame.enumeration.digest); frame.enumeration = null;
              if (frame.contentSignature && frame.contentSignature !== contentSignature) throw fail('WORKSPACE_SEARCH_CHANGED', '搜索目录项已变化，请重新搜索：' + slash(frame.path));
              frame.contentSignature = contentSignature;
              await this.validateFrame(frame, checkPath, signal); frame.batch = batch.sort((a, b) => compare(a.name, b.name)); frame.index = 0; break;
            }
            count('directoryEntriesRead');
            digestEntry(frame.enumeration.digest, entry);
            if (frame.after === null || compare(entry.name, frame.after) > 0) retainEntry(frame.enumeration.heap, entry, this.limits.directoryBatchSize);
          }
        } catch (error) {
          signal.throwIfAborted(); if (error.code === 'WORKSPACE_SEARCH_CHANGED') throw error;
          report(frame.path, error, 'unreadableDirectories'); if (frame.enumeration) { await frame.enumeration.directory.close().catch(() => {}); frame.enumeration = null; } state.stack.pop(); state.validation = null; continue;
        }
        if (!frame.batch.length) { state.stack.pop(); state.validation = null; continue; }
      }
      const entry = frame.batch[frame.index++]; frame.after = entry.name; state.validation = null;
      const file = path.join(frame.path, entry.name), relative = frame.relative ? frame.relative + '/' + entry.name : entry.name;
      if (entry.isSymbolicLink()) { state.skipped.symbolicLinks++; continue; }
      if (entry.isDirectory()) {
        if (DEFAULT_SKIP.has(entry.name.toLowerCase())) { state.skipped.dependencyDirectories++; continue; }
        if (matchesGlob(state.compiled.exclude, relative)) { state.skipped.excludedDirectories++; continue; }
        if (state.stack.length >= this.limits.maxDepth) { report(file, fail('SEARCH_DEPTH_LIMIT', '目录层级超过 ' + this.limits.maxDepth), 'depthLimit'); continue; }
        try { const info = await this.checked(file, checkPath, signal); if (!info.isDirectory()) throw fail('SEARCH_PATH_CHANGED', '目录类型已变化'); state.stack.push({ path: file, relative, signature: fingerprint(info), after: null, batch: [], index: 0, enumeration: null }); count('directoriesVisited'); }
        catch (error) { signal.throwIfAborted(); report(file, error, error.code === 'SEARCH_SYMLINK' ? 'symbolicLinks' : 'unreadableDirectories'); }
        continue;
      }
      if (!entry.isFile()) { state.skipped.otherEntries++; continue; }
      count('filesVisited');
      if ((state.compiled.include.length && !matchesGlob(state.compiled.include, relative)) || matchesGlob(state.compiled.exclude, relative) || (state.compiled.pattern && !matchesGlob(state.compiled.pattern, relative))) { state.skipped.filteredFiles++; continue; }
      return { file, relative };
    }
    return {};
  }
  async validateContinuation(state, budget, checkPath, signal, count) {
    // Directory timestamps alone miss changes on NTFS. Validate an order-independent
    // name/type digest, streaming within the same page budgets and retaining progress.
    const validation = state.validation ??= { index: 0, enumeration: null, complete: false };
    if (validation.complete) return null;
    while (validation.index < state.stack.length) {
      signal.throwIfAborted(); const frame = state.stack[validation.index];
      if (!frame.contentSignature) { validation.index++; continue; }
      if (!validation.enumeration) validation.enumeration = { directory: await opendir(frame.path), digest: newDirectoryDigest() };
      while (true) {
        signal.throwIfAborted();
        if (budget.page.directoryEntriesRead >= this.limits.maxEntriesPerPage) return 'entryBudget';
        if (Date.now() >= budget.deadline) return 'timeBudget';
        const entry = await validation.enumeration.directory.read();
        if (!entry) {
          await validation.enumeration.directory.close(); const signature = directorySignature(validation.enumeration.digest); validation.enumeration = null;
          if (signature !== frame.contentSignature) throw fail('WORKSPACE_SEARCH_CHANGED', '分页期间目录项已变化，请重新搜索：' + slash(frame.path));
          await this.validateFrame(frame, checkPath, signal); validation.index++; break;
        }
        count('directoryEntriesRead'); digestEntry(validation.enumeration.digest, entry);
      }
    }
    validation.complete = true; return null;
  }
  async readBounded(file, before, signal) {
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      if (fingerprint(await handle.stat({ bigint: true })) !== fingerprint(before)) throw fail('WORKSPACE_SEARCH_CHANGED', '读取前文件已变化：' + slash(file));
      const buffer = Buffer.alloc(Number(before.size) + 1); let length = 0;
      while (length < buffer.length) { signal.throwIfAborted(); const result = await handle.read(buffer, length, Math.min(65536, buffer.length - length), length); if (!result.bytesRead) break; length += result.bytesRead; }
      if (length !== Number(before.size) || fingerprint(await handle.stat({ bigint: true })) !== fingerprint(before) || fingerprint(await lstat(file, { bigint: true })) !== fingerprint(before)) throw fail('WORKSPACE_SEARCH_CHANGED', '读取期间文件已变化：' + slash(file));
      return buffer.subarray(0, length);
    } finally { await handle.close(); }
  }
}
