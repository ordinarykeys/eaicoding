import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

const DEFAULT_LIMITS = Object.freeze({
  maxConcurrent: 4, maxJobs: 128, maxOutputChars: 262_144, maxReadChars: 65_536,
  maxTotalOutputChars: 8_388_608, maxInputBytes: 1_048_576, maxWriteBytes: 65_536,
  maxCommandBytes: 65_536, defaultTimeoutMs: 120_000, maxTimeoutMs: 600_000,
  maxWaitMs: 30_000, maxPendingReads: 16,
});

// This module manages lifetimes only. The caller must check executable allowlists,
// cwd grants and approvals before start/write; a cwd is not a process sandbox.
function safeEnvironment() {
  const env = {};
  for (const name of ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'COMSPEC', 'WINDIR', 'USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR', 'LANG']) if (process.env[name]) env[name] = process.env[name];
  return env;
}

function fail(message, code = 'PROCESS_JOB_INVALID') { return Object.assign(new Error(message), { code }); }
function integer(value, name, min = 1) {
  if (!Number.isSafeInteger(value) || value < min) throw fail(name + ' 必须是至少 ' + min + ' 的安全整数');
  return value;
}
function scopeKey(scopeId) {
  if (typeof scopeId !== 'string' || !scopeId || scopeId.length > 512) throw fail('后台任务作用域无效');
  return scopeId;
}
function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
const lowSurrogate = value => value >= 0xdc00 && value <= 0xdfff;
const highSurrogate = value => value >= 0xd800 && value <= 0xdbff;
function boundary(text, offset, forward = false) {
  if (offset > 0 && offset < text.length && highSurrogate(text.charCodeAt(offset - 1)) && lowSurrogate(text.charCodeAt(offset))) return offset + (forward ? 1 : -1);
  return offset;
}

// Offsets count UTF-16 code units across BOTH streams in arrival order. Retaining
// stream tags allows clients to display stderr separately without losing a cursor.
class OutputRing {
  chunks = []; head = 0; baseOffset = 0; endOffset = 0;
  constructor(limit) { this.limit = limit; }
  append(stream, text) {
    if (!text) return;
    const last = this.chunks.at(-1);
    if (last && this.head < this.chunks.length && last.stream === stream && last.text.length + text.length <= 8192) last.text += text;
    else this.chunks.push({ stream, text, offset: this.endOffset });
    this.endOffset += text.length;
    const earliest = this.endOffset - this.limit;
    while (this.head < this.chunks.length) {
      const first = this.chunks[this.head];
      if (first.offset + first.text.length <= earliest || this.chunks.length - this.head > 2048) { this.chunks[this.head++] = null; continue; }
      if (first.offset < earliest) { const cut = boundary(first.text, earliest - first.offset, true); first.text = first.text.slice(cut); first.offset += cut; }
      break;
    }
    this.baseOffset = this.chunks[this.head]?.offset ?? this.endOffset;
    if (this.head > 64 && this.head * 2 >= this.chunks.length) { this.chunks = this.chunks.slice(this.head); this.head = 0; }
  }
  read(requestedCursor, maxChars) {
    if (requestedCursor > this.endOffset) throw fail('输出游标超出当前日志范围');
    let cursor = Math.max(requestedCursor, this.baseOffset), remaining = maxChars;
    const chunks = []; let nextCursor = cursor;
    for (let i = this.head; i < this.chunks.length && remaining > 0; i++) {
      const chunk = this.chunks[i], end = chunk.offset + chunk.text.length;
      if (end <= cursor) continue;
      const from = boundary(chunk.text, Math.max(0, cursor - chunk.offset), true);
      if (!chunks.length) { cursor = chunk.offset + from; nextCursor = cursor; }
      const to = boundary(chunk.text, Math.min(chunk.text.length, from + remaining));
      if (to === from) break;
      const text = chunk.text.slice(from, to);
      chunks.push({ stream: chunk.stream, text, offset: chunk.offset + from });
      remaining -= text.length; nextCursor = chunk.offset + to;
      // A surrogate boundary can leave one unused character of budget. Do not
      // skip the rest of this chunk to consume a later stream's shorter chunk.
      if (to < chunk.text.length) break;
    }
    return { cursor, baseOffset: this.baseOffset, nextCursor, endOffset: this.endOffset,
      truncated: requestedCursor !== cursor, hasMore: nextCursor < this.endOffset, chunks,
      stdout: chunks.filter(chunk => chunk.stream === 'stdout').map(chunk => chunk.text).join(''),
      stderr: chunks.filter(chunk => chunk.stream === 'stderr').map(chunk => chunk.text).join('') };
  }
}

async function runCleanup(executable, args) {
  return await new Promise(resolve => {
    let helper, timer, settled = false;
    const finish = code => { if (settled) return; settled = true; clearTimeout(timer); resolve(code); };
    try { helper = spawn(executable, args, { windowsHide: true, env: safeEnvironment(), stdio: 'ignore' }); } catch { finish(-1); return; }
    helper.once('error', () => finish(-1)); helper.once('close', code => finish(code));
    timer = setTimeout(() => { helper.kill('SIGKILL'); }, 10_000);
  });
}

async function killTree(child) {
  if (!child?.pid) return;
  if (process.platform !== 'win32') {
    try { process.kill(-child.pid, 'SIGKILL'); } catch (error) {
      if (error.code !== 'ESRCH') { if (!child.kill('SIGKILL')) throw fail('无法清理后台进程组', 'PROCESS_CLEANUP_FAILED'); }
    }
    return;
  }
  const system32 = path.join(process.env.SystemRoot || process.env.SYSTEMROOT || ('C:' + path.sep + 'Windows'), 'System32');
  if (child.exitCode === null && child.signalCode === null) {
    if (await runCleanup(path.join(system32, 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F']) === 0) return;
  }
  // taskkill cannot resolve an exited root even when descendants still own its
  // inherited pipes. Snapshot parent IDs and clean those descendants explicitly.
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$all = @(Get-CimInstance Win32_Process)',
    '$queue = New-Object System.Collections.Generic.Queue[uint32]',
    '$queue.Enqueue(' + child.pid + ')',
    '$seen = @{}; $targets = @(); $seen[' + child.pid + '] = $true',
    'while ($queue.Count) { $parentId = $queue.Dequeue(); foreach ($entry in $all) { if ($entry.ParentProcessId -eq $parentId -and !$seen.ContainsKey([uint32]$entry.ProcessId)) { $childId = [uint32]$entry.ProcessId; $seen[$childId] = $true; $targets += $childId; $queue.Enqueue($childId) } } }',
    'for ($index = $targets.Count - 1; $index -ge 0; $index--) { $targetId = $targets[$index]; Stop-Process -Id $targetId -Force -ErrorAction SilentlyContinue; Wait-Process -Id $targetId -Timeout 5 -ErrorAction SilentlyContinue; if (Get-Process -Id $targetId -ErrorAction SilentlyContinue) { throw "后台后代进程未退出" } }',
  ].join('; ');
  const result = await runCleanup(path.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')]);
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  if (result !== 0) throw fail('无法确认后台进程树清理完成', 'PROCESS_CLEANUP_FAILED');
}

/**
 * Bounded background jobs, isolated by scopeId. No shell or ambient secrets.
 * Limits are constructor options named in DEFAULT_LIMITS. Input limits count
 * UTF-8 bytes; output limits/cursors count UTF-16 code units over both streams.
 * read.cursor is the actual starting position (advanced after eviction),
 * baseOffset is the oldest retained position, nextCursor resumes this page, and
 * truncated marks lost output. hasMore means another page is already available.
 * Only an in-flight start is controlled by its signal; later aborts do not kill
 * the background job. close/closeScope await cleanup and close is reusable.
 */
export class ProcessJobs {
  #scopes = new Map(); #active = 0; #count = 0; #closed = false; #closing; #limits;
  constructor(options = {}) {
    this.#limits = { ...DEFAULT_LIMITS };
    for (const key of Object.keys(DEFAULT_LIMITS)) if (options[key] !== undefined) this.#limits[key] = integer(options[key], key, ['maxOutputChars', 'maxReadChars', 'maxTotalOutputChars'].includes(key) ? 2 : 1);
    if (this.#limits.defaultTimeoutMs > this.#limits.maxTimeoutMs) this.#limits.defaultTimeoutMs = this.#limits.maxTimeoutMs;
  }
  #get(scopeId, jobId) {
    const job = this.#scopes.get(scopeKey(scopeId))?.jobs.get(jobId);
    if (!job) throw fail('后台任务不存在或不属于当前作用域', 'PROCESS_JOB_NOT_FOUND');
    return job;
  }
  #snapshot(job) {
    return { jobId: job.jobId, status: job.status, pid: job.child?.pid ?? null, executable: job.executable, cwd: job.cwd,
      startedAt: job.startedAt, finishedAt: job.finishedAt, success: job.finished ? job.status === 'completed' : null,
      exitCode: job.exitCode, signal: job.exitSignal, timedOut: job.stopReason === 'timeout',
      cancelled: job.stopReason === 'cancelled', stdinClosed: job.stdinClosed || !!job.child?.stdin.destroyed,
      inputBytes: job.inputBytes, outputChars: job.outputChars, outputLimitExceeded: job.outputLimitExceeded,
      ...(job.error ? { error: job.error } : {}) };
  }
  #notify(job) { for (const wake of [...job.readers]) wake(); }
  #append(job, stream, text) {
    if (!text || job.outputLimitExceeded) return;
    const available = this.#limits.maxTotalOutputChars - job.outputChars;
    const accepted = text.slice(0, boundary(text, Math.min(available, text.length)));
    job.output.append(stream, accepted); job.outputChars += accepted.length; this.#notify(job);
    if (accepted.length !== text.length) {
      job.outputLimitExceeded = true; job.error = '后台任务输出超过总预算';
      void this.#stop(job, 'output_limit').catch(() => {});
    }
  }
  #stop(job, reason) {
    if (job.finished) return job.killPromise || job.done.promise;
    job.stopReason ||= reason;
    if (!job.killPromise) {
      job.killPromise = killTree(job.child);
      job.killPromise.catch(error => { job.error ||= error.message; this.#notify(job); });
    }
    this.#notify(job);
    return Promise.all([job.killPromise, job.done.promise]).then(() => {});
  }
  async #finish(job, exitCode, exitSignal) {
    if (job.finishing) return; job.finishing = true;
    clearTimeout(job.timer); job.startSignal?.removeEventListener('abort', job.onAbort);
    try { await job.killPromise; } catch (error) { job.error ||= error.message; }
    job.child?.stdin.destroy(); job.stdinClosed = true;
    job.exitCode = exitCode; job.exitSignal = exitSignal; job.finished = true; job.finishedAt = new Date().toISOString();
    job.status = job.stopReason === 'timeout' ? 'timed_out' : job.stopReason === 'cancelled' ? 'cancelled' : job.error || exitCode !== 0 ? 'failed' : 'completed';
    this.#active--; this.#notify(job); for (const wake of [...job.waiters]) wake(); job.done.resolve();
  }
  async start(scopeId, executable, args, { cwd, timeoutMs, signal } = {}) {
    scopeKey(scopeId); signal?.throwIfAborted();
    if (this.#closed) throw fail('后台任务管理器已关闭', 'PROCESS_JOBS_CLOSED');
    if (this.#scopes.get(scopeId)?.closing) throw fail('后台任务作用域正在关闭', 'PROCESS_SCOPE_CLOSED');
    if (typeof executable !== 'string' || !executable || executable.includes(String.fromCharCode(0))) throw fail('可执行文件无效');
    if (!Array.isArray(args) || args.length > 1024 || args.some(arg => typeof arg !== 'string' || arg.includes(String.fromCharCode(0)))) throw fail('命令参数必须是字符串数组');
    if (cwd !== undefined && (typeof cwd !== 'string' || !cwd || cwd.includes(String.fromCharCode(0)))) throw fail('工作目录无效');
    const commandBytes = Buffer.byteLength(executable) + args.reduce((total, arg) => total + Buffer.byteLength(arg) + 1, 0) + Buffer.byteLength(cwd || '');
    if (commandBytes > this.#limits.maxCommandBytes) throw fail('命令参数超过预算', 'PROCESS_JOB_LIMIT');
    const timeout = timeoutMs === undefined ? this.#limits.defaultTimeoutMs : Math.min(integer(timeoutMs, 'timeoutMs'), this.#limits.maxTimeoutMs);
    if (this.#active >= this.#limits.maxConcurrent) throw fail('后台任务并发达到上限', 'PROCESS_JOB_LIMIT');
    if (this.#count >= this.#limits.maxJobs) throw fail('后台任务总数达到上限，请先关闭已结束的作用域', 'PROCESS_JOB_LIMIT');
    let scope = this.#scopes.get(scopeId);
    if (!scope) { scope = { jobs: new Map(), closing: null }; this.#scopes.set(scopeId, scope); }
    const job = { jobId: randomUUID(), executable, cwd: cwd || process.cwd(), status: 'running',
      startedAt: new Date().toISOString(), finishedAt: null, exitCode: null, exitSignal: null,
      output: new OutputRing(this.#limits.maxOutputChars), outputChars: 0, outputLimitExceeded: false,
      inputBytes: 0, stdinClosed: false, readers: new Set(), waiters: new Set(), ready: deferred(), done: deferred(),
      startSignal: signal, finished: false, finishing: false, writing: false };
    scope.jobs.set(job.jobId, job); this.#active++; this.#count++;
    try {
      job.child = spawn(executable, args, { cwd: job.cwd, env: safeEnvironment(), shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      job.error = error.message; await this.#finish(job, null, null); throw error;
    }
    const child = job.child;
    child.once('spawn', () => { job.spawned = true; job.ready.resolve(); });
    child.on('error', error => { job.error = error.message; if (!job.spawned) job.ready.reject(error); });
    child.once('exit', () => {
      clearTimeout(job.timer);
      // Descendants may use inherited or ignored stdio. Cleanup at root exit,
      // while its parent identity is fresh, instead of retaining orphaned daemons.
      if (!job.killPromise) {
        job.killPromise = killTree(child);
        job.killPromise.catch(error => { job.error ||= error.message; this.#notify(job); });
      }
    });
    child.once('close', (code, exitSignal) => { void this.#finish(job, code, exitSignal); });
    child.stdin.on('error', error => { job.stdinError = error; this.#notify(job); });
    child.stdin.once('close', () => { job.stdinClosed = true; this.#notify(job); });
    for (const stream of ['stdout', 'stderr']) {
      const decoder = new StringDecoder('utf8'); let ended = false;
      child[stream].on('data', chunk => this.#append(job, stream, decoder.write(chunk)));
      const end = () => { if (!ended) { ended = true; this.#append(job, stream, decoder.end()); } };
      child[stream].once('end', end); child[stream].once('close', end);
      child[stream].on('error', error => { job.error ||= error.message; });
    }
    job.onAbort = () => { void this.#stop(job, 'cancelled').catch(() => {}); };
    signal?.addEventListener('abort', job.onAbort, { once: true });
    job.timer = setTimeout(() => { void this.#stop(job, 'timeout').catch(() => {}); }, timeout);
    if (signal?.aborted) job.onAbort();
    try { await job.ready.promise; } catch (error) { await job.done.promise; throw error; }
    if (signal?.aborted) { await this.#stop(job, 'cancelled'); signal.throwIfAborted(); }
    if (scope.closing || this.#closed) { await this.#stop(job, 'cancelled'); throw fail('后台任务作用域已关闭', 'PROCESS_SCOPE_CLOSED'); }
    signal?.removeEventListener('abort', job.onAbort); job.startSignal = undefined;
    return this.#snapshot(job);
  }
  async read(scopeId, { jobId, cursor = 0, maxChars = this.#limits.maxReadChars, waitMs = 0 }, signal) {
    signal?.throwIfAborted(); const job = this.#get(scopeId, jobId);
    integer(cursor, 'cursor', 0); integer(maxChars, 'maxChars', 2); integer(waitMs, 'waitMs', 0);
    const limit = Math.min(maxChars, this.#limits.maxReadChars);
    const initial = job.output.read(cursor, limit);
    if (!job.finished && !initial.hasMore && initial.nextCursor === cursor && !initial.truncated && waitMs > 0) {
      if (job.readers.size + job.waiters.size >= this.#limits.maxPendingReads) throw fail('等待日志的请求达到上限', 'PROCESS_JOB_LIMIT');
      await new Promise((resolve, reject) => {
        let timer;
        const cleanup = () => { clearTimeout(timer); job.readers.delete(wake); signal?.removeEventListener('abort', abort); };
        const wake = () => { cleanup(); resolve(); };
        const abort = () => { cleanup(); try { signal.throwIfAborted(); } catch (error) { reject(error); } };
        job.readers.add(wake); signal?.addEventListener('abort', abort, { once: true });
        timer = setTimeout(wake, Math.min(waitMs, this.#limits.maxWaitMs));
        if (signal?.aborted) abort();
      });
    }
    signal?.throwIfAborted(); this.#get(scopeId, jobId);
    const output = job.output.read(cursor, limit);
    return { ...this.#snapshot(job), ...output, truncated: output.truncated || job.outputLimitExceeded };
  }
  // Await completion without polling; aborting only detaches this waiter. A waiter
  // already authorized for this scope may receive its cancelled final snapshot
  // while closeScope removes the stored record.
  async wait(scopeId, jobId, signal) {
    signal?.throwIfAborted(); const job = this.#get(scopeId, jobId);
    if (!job.finished) {
      if (job.readers.size + job.waiters.size >= this.#limits.maxPendingReads) throw fail('等待后台任务的请求达到上限', 'PROCESS_JOB_LIMIT');
      await new Promise((resolve, reject) => {
        const cleanup = () => { job.waiters.delete(wake); signal?.removeEventListener('abort', abort); };
        const wake = () => { cleanup(); resolve(); };
        const abort = () => { cleanup(); try { signal.throwIfAborted(); } catch (error) { reject(error); } };
        job.waiters.add(wake); signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
      });
    }
    signal?.throwIfAborted();
    const output = job.output.read(0, this.#limits.maxOutputChars);
    return { ...this.#snapshot(job), ...output, truncated: output.truncated || job.outputLimitExceeded };
  }
  async forget(scopeId, jobId) {
    const job = this.#get(scopeId, jobId);
    if (!job.finished) throw fail('后台任务仍在运行，不能删除记录', 'PROCESS_JOB_RUNNING');
    if (job.killPromise) await job.killPromise;
    const scope = this.#scopes.get(scopeId);
    if (scope?.jobs.get(jobId) !== job) return { jobId, forgotten: true };
    scope.jobs.delete(jobId); this.#count--;
    if (!scope.jobs.size && !scope.closing) this.#scopes.delete(scopeId);
    return { jobId, forgotten: true };
  }
  async write(scopeId, { jobId, input = '', closeStdin = false }, signal) {
    signal?.throwIfAborted(); const job = this.#get(scopeId, jobId);
    if (typeof input !== 'string' || typeof closeStdin !== 'boolean') throw fail('标准输入必须是字符串，closeStdin 必须是布尔值');
    const bytes = Buffer.byteLength(input);
    if (bytes > this.#limits.maxWriteBytes || job.inputBytes + bytes > this.#limits.maxInputBytes) throw fail('标准输入超过预算', 'PROCESS_JOB_LIMIT');
    if (this.#scopes.get(scopeId).closing || job.finished || job.stopReason || job.stdinClosed || job.child.stdin.destroyed || job.child.stdin.writableEnded || job.stdinError) throw fail('后台任务标准输入已关闭', 'PROCESS_STDIN_CLOSED');
    if (job.writing) throw fail('该后台任务已有标准输入写入正在进行', 'PROCESS_STDIN_BUSY');
    job.writing = true; job.inputBytes += bytes; if (closeStdin) job.stdinClosed = true;
    try {
      await new Promise((resolve, reject) => {
        const stream = job.child.stdin; let settled = false;
        const finish = error => { if (settled) return; settled = true; signal?.removeEventListener('abort', abort); stream.removeListener('error', finish); stream.removeListener('close', closed); if (error) reject(error); else resolve(); };
        const closed = () => finish(fail('后台任务标准输入已关闭', 'PROCESS_STDIN_CLOSED'));
        const abort = () => { try { signal.throwIfAborted(); } catch (error) { finish(error); } };
        stream.once('error', finish); stream.once('close', closed); signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) { abort(); return; }
        try { if (closeStdin) stream.end(input, 'utf8', finish); else if (input) stream.write(input, 'utf8', finish); else finish(); } catch (error) { finish(error); }
      });
    } finally { job.writing = false; }
    return { ...this.#snapshot(job), bytesWritten: bytes };
  }
  list(scopeId) {
    const scope = this.#scopes.get(scopeKey(scopeId));
    const jobs = [...(scope?.jobs.values() ?? [])].map(job => this.#snapshot(job));
    return { jobs, activeCount: jobs.filter(job => job.status === 'running').length, totalCount: jobs.length };
  }
  async cancel(scopeId, jobId) { const job = this.#get(scopeId, jobId); await this.#stop(job, 'cancelled'); return this.#snapshot(job); }
  async closeScope(scopeId) {
    scopeKey(scopeId); const scope = this.#scopes.get(scopeId); if (!scope) return;
    if (!scope.closing) scope.closing = (async () => {
      const settled = await Promise.allSettled([...scope.jobs.values()].map(job => this.#stop(job, 'cancelled')));
      const errors = settled.filter(result => result.status === 'rejected').map(result => result.reason);
      if (errors.length) throw new AggregateError(errors, '后台任务作用域清理失败');
      this.#count -= scope.jobs.size; this.#scopes.delete(scopeId);
    })();
    await scope.closing;
  }
  async close() {
    if (!this.#closing) {
      this.#closed = true;
      this.#closing = (async () => {
        const settled = await Promise.allSettled([...this.#scopes.keys()].map(scopeId => this.closeScope(scopeId)));
        const errors = settled.filter(result => result.status === 'rejected').map(result => result.reason);
        if (errors.length) throw new AggregateError(errors, '后台任务清理失败');
      })();
    }
    try { await this.#closing; } finally { this.#closing = undefined; this.#closed = false; }
  }
}
