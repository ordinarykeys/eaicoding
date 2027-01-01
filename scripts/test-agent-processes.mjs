import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { ProcessJobs } from '../runtime/agent-processes.mjs';

const managers = new Set();
const idle = 'process.stdin.resume(); setInterval(() => {}, 1000);';
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; } };
async function dead(pid) {
  const until = Date.now() + 5000;
  while (alive(pid) && Date.now() < until) await delay(20);
  assert.equal(alive(pid), false, 'child ' + pid + ' must be reaped before cleanup resolves');
}
async function fixture(options, run) {
  const jobs = new ProcessJobs(options); managers.add(jobs);
  try { await run(jobs); } finally { await jobs.close(); managers.delete(jobs); }
}
const start = (jobs, scope, code, options = {}) => jobs.start(scope, process.execPath, ['-e', code], { cwd: process.cwd(), ...options });
async function collect(jobs, scope, jobId, options = {}) {
  let cursor = options.cursor ?? 0, stdout = '', stderr = '', chunks = [], result;
  const deadline = Date.now() + 10_000;
  do {
    assert(Date.now() < deadline, 'background job did not finish within test budget');
    result = await jobs.read(scope, { jobId, cursor, maxChars: options.maxChars ?? 4096, waitMs: 100 });
    assert(result.nextCursor >= cursor); assert(result.nextCursor <= result.endOffset);
    stdout += result.stdout; stderr += result.stderr; chunks.push(...result.chunks); cursor = result.nextCursor;
  } while (result.status === 'running' || result.hasMore);
  return { ...result, stdout, stderr, chunks };
}
async function until(jobs, scope, jobId, predicate, { cursor = 0, maxChars = 4096 } = {}) {
  let stdout = '', stderr = ''; const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const result = await jobs.read(scope, { jobId, cursor, maxChars, waitMs: 100 });
    stdout += result.stdout; stderr += result.stderr; cursor = result.nextCursor;
    if (predicate(stdout, stderr, result)) return { ...result, stdout, stderr };
    assert.equal(result.status, 'running', 'process exited before expected output: ' + JSON.stringify(result));
  }
  assert.fail('expected output was not observed');
}
async function assertStartupReaped(waiting) {
  const result = await waiting;
  assert.equal(result.status, 'cancelled');
  assert(result.pid > 0); await dead(result.pid);
}
let passed = 0;
async function test(name, run) { await run(); passed++; console.log('PASS ' + name); }

try {
  // Must run first: the Windows launcher is compiled once and shared by all starts.
  if (process.platform === 'win32') await test('cold starts handle cancellation, timeout and early stdin independently', () => fixture({}, async jobs => {
    const code = 'process.stdout.write("ran");';
    const starting = start(jobs, 'cold-cancel', code);
    const expiring = start(jobs, 'cold-timeout', 'process.stdin.resume();', { timeoutMs: 1 });
    const other = start(jobs, 'cold-input', code);
    const cancelling = jobs.cancel('cold-cancel', jobs.list('cold-cancel').jobs[0].jobId);
    await assert.rejects(jobs.write('cold-input', { jobId: jobs.list('cold-input').jobs[0].jobId, input: 'early' }), { code: 'PROCESS_STDIN_NOT_READY' });
    const [started, cancelled, timedStart, running] = await Promise.all([starting, cancelling, expiring, other]);
    const timed = await jobs.wait('cold-timeout', timedStart.jobId);
    assert.deepEqual(started, cancelled); assert.equal(cancelled.status, 'cancelled'); assert.equal(timed.status, 'timed_out');
    assert.equal(cancelled.pid, null); assert.equal(cancelled.outputChars, 0);
    assert(timed.pid > 0); assert.equal(timed.outputChars, 0);
    assert.equal((await collect(jobs, 'cold-input', running.jobId)).stdout, 'ran');
  }));

  if (process.platform === 'win32') await test('Windows preserves long argument lists, quoting and backslashes', () => fixture({}, async jobs => {
    const args = [...Array(1000).fill('a'.repeat(30)), '', 'two words', 'a\tb', 'a"b', 'a\\"b', 'trailing space\\', 'plain\\', '你好🙂'];
    const job = await jobs.start('argv', process.execPath, ['-e', 'console.log(JSON.stringify(process.argv.slice(1)))', ...args]);
    const result = await collect(jobs, 'argv', job.jobId);
    assert.equal(result.success, true); assert.deepEqual(JSON.parse(result.stdout), args);
    await assert.rejects(jobs.start('too-long', process.execPath, ['-e', '0', 'a'.repeat(32768)]), { code: 'E2BIG' });
  }));

  await test('start returns a live pid; incremental stdout/stderr and successful final metadata', () => fixture({}, async jobs => {
    const job = await start(jobs, 'basic', 'process.stdout.write("early\\n"); setTimeout(() => { process.stdout.write("late\\n"); process.stderr.write("diagnostic\\n"); }, 150);');
    assert.equal(job.status, 'running'); assert.equal(job.success, null); assert(job.pid > 0); assert.equal(alive(job.pid), true);
    const first = await until(jobs, 'basic', job.jobId, text => text.includes('early\n'));
    assert.equal(first.status, 'running'); assert.equal(first.truncated, false);
    const final = await collect(jobs, 'basic', job.jobId, { cursor: first.nextCursor });
    assert.equal(first.stdout + final.stdout, 'early\nlate\n'); assert.equal(final.stderr, 'diagnostic\n');
    assert.equal(final.status, 'completed'); assert.equal(final.success, true); assert.equal(final.exitCode, 0);
    assert.equal(final.signal, null); assert.equal(final.timedOut, false); assert.equal(final.cancelled, false); assert(final.finishedAt);
    assert.deepEqual(jobs.list('basic').jobs.map(item => item.jobId), [job.jobId]);
  }));

  await test('stdin writes preserve newlines, unicode and explicit EOF including a final partial line', () => fixture({}, async jobs => {
    const program = 'const rl = require("node:readline").createInterface({input:process.stdin}); rl.on("line", line => process.stdout.write("line:" + line + "\\n")); rl.on("close", () => process.stderr.write("EOF\\n")); process.stdout.write("READY\\n");';
    const job = await start(jobs, 'input', program);
    const ready = await until(jobs, 'input', job.jobId, text => text === 'READY\n');
    const input = '你好\r\nsecond\n';
    const written = await jobs.write('input', { jobId: job.jobId, input }); assert.equal(written.bytesWritten, Buffer.byteLength(input));
    await jobs.write('input', { jobId: job.jobId, input: 'tail', closeStdin: true });
    const result = await collect(jobs, 'input', job.jobId, { cursor: ready.nextCursor });
    assert.equal(result.stdout, 'line:你好\nline:second\nline:tail\n'); assert.equal(result.stderr, 'EOF\n');
    assert.equal(result.success, true); assert.equal(result.stdinClosed, true);
    await assert.rejects(jobs.write('input', { jobId: job.jobId, input: 'too late' }), { code: 'PROCESS_STDIN_CLOSED' });
  }));

  await test('all job operations isolate scope IDs and reject forged IDs', () => fixture({}, async jobs => {
    const job = await start(jobs, 'owner', idle);
    assert.deepEqual(jobs.list('other').jobs, []);
    await assert.rejects(jobs.read('other', { jobId: job.jobId }), { code: 'PROCESS_JOB_NOT_FOUND' });
    await assert.rejects(jobs.write('other', { jobId: job.jobId, input: 'x' }), { code: 'PROCESS_JOB_NOT_FOUND' });
    await assert.rejects(jobs.cancel('other', job.jobId), { code: 'PROCESS_JOB_NOT_FOUND' });
    await assert.rejects(jobs.read('owner', { jobId: 'forged' }), { code: 'PROCESS_JOB_NOT_FOUND' });
    assert.equal(alive(job.pid), true);
    await jobs.closeScope('other'); assert.equal(jobs.list('owner').activeCount, 1);
  }));

  await test('nonzero exits, signals and spawn errors cannot be reported as success', () => fixture({}, async jobs => {
    const failed = await start(jobs, 'failure', 'process.stderr.write("failed\\n"); process.exitCode = 7;');
    const result = await collect(jobs, 'failure', failed.jobId);
    assert.equal(result.success, false); assert.equal(result.status, 'failed'); assert.equal(result.exitCode, 7); assert.equal(result.signal, null);
    assert.equal(result.stderr, 'failed\n'); assert.equal(result.timedOut, false);
    await assert.rejects(jobs.start('missing', process.execPath + '.does-not-exist', [], {}), { code: 'ENOENT' });
    assert.equal(jobs.list('missing').jobs[0].status, 'failed'); assert.match(jobs.list('missing').jobs[0].error, /ENOENT/);
    if (process.platform !== 'win32') {
      const killed = await start(jobs, 'signal', 'process.kill(process.pid, "SIGTERM");');
      const signalled = await collect(jobs, 'signal', killed.jobId); assert.equal(signalled.exitCode, null); assert.equal(signalled.signal, 'SIGTERM'); assert.equal(signalled.success, false);
    }
  }));

  await test('timeout and explicit cancellation remain distinct and wait for process cleanup', () => fixture({}, async jobs => {
    const timed = await start(jobs, 'timeout', idle, { timeoutMs: 150 });
    const timeout = await collect(jobs, 'timeout', timed.jobId);
    assert.equal(timeout.status, 'timed_out'); assert.equal(timeout.timedOut, true); assert.equal(timeout.cancelled, false); assert.equal(timeout.success, false); await dead(timed.pid);
    const job = await start(jobs, 'cancel', idle);
    const result = await jobs.cancel('cancel', job.jobId);
    assert.equal(result.status, 'cancelled'); assert.equal(result.cancelled, true); assert.equal(result.timedOut, false); assert.equal(result.success, false);
    await dead(job.pid); assert.deepEqual(await jobs.cancel('cancel', job.jobId), result);
  }));

  await test('aborting start before spawn completion reaps child; startup signal detaches after return', () => fixture({}, async jobs => {
    const pre = new AbortController(); pre.abort();
    await assert.rejects(start(jobs, 'pre-aborted', idle, { signal: pre.signal }), { name: 'AbortError' }); assert.equal(jobs.list('pre-aborted').totalCount, 0);
    const controller = new AbortController(); const pending = start(jobs, 'startup', idle, { signal: controller.signal });
    const stopped = jobs.wait('startup', jobs.list('startup').jobs[0].jobId);
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' }); await assertStartupReaped(stopped);
    const after = new AbortController(); const persistent = await start(jobs, 'persistent', idle, { signal: after.signal });
    after.abort(); await delay(30); assert.equal(jobs.list('persistent').jobs[0].status, 'running'); assert.equal(alive(persistent.pid), true);
  }));

  await test('read long-poll wakes on output, times out, and aborts without cancelling the job', () => fixture({ maxPendingReads: 1 }, async jobs => {
    const program = 'process.stdout.write("READY\\n"); process.stdin.on("data", value => setTimeout(() => process.stdout.write(value), 80)); process.stdin.resume();';
    const job = await start(jobs, 'poll', program); const ready = await until(jobs, 'poll', job.jobId, text => text === 'READY\n');
    const empty = await jobs.read('poll', { jobId: job.jobId, cursor: ready.nextCursor, waitMs: 20 }); assert.equal(empty.stdout, ''); assert.equal(empty.nextCursor, ready.nextCursor);
    const controller = new AbortController();
    const pending = jobs.read('poll', { jobId: job.jobId, cursor: ready.nextCursor, waitMs: 1000 }, controller.signal);
    await assert.rejects(jobs.read('poll', { jobId: job.jobId, cursor: ready.nextCursor, waitMs: 1000 }), { code: 'PROCESS_JOB_LIMIT' });
    controller.abort(); await assert.rejects(pending, { name: 'AbortError' }); assert.equal(jobs.list('poll').jobs[0].status, 'running');
    const waiting = jobs.read('poll', { jobId: job.jobId, cursor: ready.nextCursor, waitMs: 1000 });
    await jobs.write('poll', { jobId: job.jobId, input: 'wake\n' }); const output = await waiting; assert.equal(output.stdout, 'wake\n');
    const cancelled = new AbortController(); cancelled.abort();
    await assert.rejects(jobs.write('poll', { jobId: job.jobId, input: 'never sent' }, cancelled.signal), { name: 'AbortError' });
  }));

  await test('a partial Unicode chunk never skips into the next stderr chunk', () => fixture({}, async jobs => {
    const code = 'process.stdout.write(' + JSON.stringify('a🙂b') + '); process.stdin.once("data", () => process.stderr.write("c"));';
    const job = await start(jobs, 'unicode-cursor', code);
    await until(jobs, 'unicode-cursor', job.jobId, text => text === 'a🙂b');
    await jobs.write('unicode-cursor', { jobId: job.jobId, input: 'go', closeStdin: true });
    const complete = await collect(jobs, 'unicode-cursor', job.jobId, { maxChars: 2 });
    assert.equal(complete.stdout, 'a🙂b'); assert.equal(complete.stderr, 'c'); assert.equal(complete.endOffset, 5);
    const first = await jobs.read('unicode-cursor', { jobId: job.jobId, maxChars: 2 });
    assert.equal(first.stdout, 'a'); assert.equal(first.stderr, ''); assert.equal(first.nextCursor, 1);
    const unaligned = await jobs.read('unicode-cursor', { jobId: job.jobId, cursor: 2, maxChars: 2 });
    assert.equal(unaligned.cursor, 3); assert.equal(unaligned.truncated, true); assert.equal(unaligned.stdout, 'b'); assert.equal(unaligned.stderr, 'c');
  }));

  await test('StringDecoder, complete surrogate pairs and retained-ring cursors support bounded continuation', () => fixture({ maxOutputChars: 32 }, async jobs => {
    const program = [
      'const rl = require("node:readline").createInterface({input:process.stdin});',
      'rl.on("line", line => { if (line === "unicode") { const bytes = Buffer.from("你好🙂|\\n"); let index = 0; const timer = setInterval(() => { process.stdout.write(bytes.subarray(index,index+1)); if (++index === bytes.length) clearInterval(timer); }, 3); } else { process.stdout.write("0123456789".repeat(30) + "🧪end\\n"); process.stderr.write("err-end\\n"); } });',
      'process.stdout.write("READY\\n");',
    ].join('');
    const job = await start(jobs, 'ring', program); const ready = await until(jobs, 'ring', job.jobId, text => text === 'READY\n');
    await jobs.write('ring', { jobId: job.jobId, input: 'unicode\n' });
    const unicode = await until(jobs, 'ring', job.jobId, text => text.endsWith('|\n'), { cursor: ready.nextCursor, maxChars: 3 });
    assert.equal(unicode.stdout, '你好🙂|\n'); assert.equal(unicode.stdout.includes('�'), false);
    await jobs.write('ring', { jobId: job.jobId, input: 'flood\n', closeStdin: true });
    // Wait for completion without consuming the retained output, then resume from stale zero.
    const untilDone = Date.now() + 10_000; while (jobs.list('ring').activeCount) { assert(Date.now() < untilDone); await delay(20); }
    let cursor = 0, combined = '', stderr = '', initial = true, result;
    do {
      result = await jobs.read('ring', { jobId: job.jobId, cursor, maxChars: 5 });
      if (initial) { assert(result.baseOffset > 0); assert.equal(result.truncated, true); assert.equal(result.cursor, result.baseOffset); initial = false; } else assert.equal(result.truncated, false);
      assert(result.stdout.length + result.stderr.length <= 5); assert.equal(result.stdout.includes('�'), false);
      for (const chunk of result.chunks) { assert.equal(chunk.text.isWellFormed(), true); assert(['stdout', 'stderr'].includes(chunk.stream)); }
      combined += result.chunks.map(chunk => chunk.text).join(''); stderr += result.stderr; cursor = result.nextCursor;
    } while (result.hasMore);
    assert(combined.length <= 32); assert(combined.includes('🧪end\n')); assert.equal(stderr, 'err-end\n'); assert.equal(cursor, result.endOffset);
    await assert.rejects(jobs.read('ring', { jobId: job.jobId, cursor: cursor + 1 }), /游标/);
    await assert.rejects(jobs.read('ring', { jobId: job.jobId, cursor: -1 }), /cursor/);
  }));

  await test('concurrency, total jobs, stdin bytes, output and read budgets are enforced', () => fixture({ maxConcurrent: 1, maxJobs: 2, maxInputBytes: 12, maxWriteBytes: 8, maxReadChars: 8 }, async jobs => {
    const job = await start(jobs, 'limits', idle);
    await assert.rejects(start(jobs, 'limits', idle), { code: 'PROCESS_JOB_LIMIT' });
    await assert.rejects(jobs.write('limits', { jobId: job.jobId, input: '你你你' }), { code: 'PROCESS_JOB_LIMIT' });
    await jobs.write('limits', { jobId: job.jobId, input: '12345678' });
    await assert.rejects(jobs.write('limits', { jobId: job.jobId, input: '12345' }), { code: 'PROCESS_JOB_LIMIT' });
    assert.equal((await jobs.write('limits', { jobId: job.jobId, input: 'éé' })).inputBytes, 12);
    await jobs.cancel('limits', job.jobId);
    const second = await start(jobs, 'limits', 'process.stdout.write("0123456789abcdef");');
    await collect(jobs, 'limits', second.jobId);
    const limited = await jobs.read('limits', { jobId: second.jobId, maxChars: 1000 }); assert.equal(limited.stdout.length, 8); assert.equal(limited.hasMore, true);
    await assert.rejects(start(jobs, 'new', idle), { code: 'PROCESS_JOB_LIMIT' });
    await jobs.closeScope('limits'); const again = await start(jobs, 'limits', idle); await jobs.cancel('limits', again.jobId);
  }));

  await test('output flood terminates at total budget while retained memory stays bounded', () => fixture({ maxOutputChars: 16, maxTotalOutputChars: 64 }, async jobs => {
    const job = await start(jobs, 'flood', 'process.stdout.write("x".repeat(100000)); setInterval(() => {}, 1000);');
    const result = await collect(jobs, 'flood', job.jobId);
    assert.equal(result.status, 'failed'); assert.equal(result.success, false); assert.equal(result.outputLimitExceeded, true); assert.equal(result.outputChars, 64);
    assert.equal(result.truncated, true); assert.equal(result.stdout.length, 16); assert.match(result.error, /输出/); await dead(job.pid);
  }));

  await test('closeScope kills process trees, isolates other scopes, and invalidates old cursors', () => fixture({}, async jobs => {
    const program = 'const child = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {stdio:"ignore"}); console.log(child.pid); setInterval(() => {}, 1000);';
    const root = await start(jobs, 'tree', program); const output = await until(jobs, 'tree', root.jobId, text => /^\d+\r?\n$/.test(text)); const descendant = Number(output.stdout.trim());
    const other = await start(jobs, 'survivor', idle); assert.equal(alive(descendant), true);
    await jobs.closeScope('tree'); await dead(root.pid); await dead(descendant);
    assert.equal(alive(other.pid), true); assert.equal(jobs.list('tree').totalCount, 0);
    await assert.rejects(jobs.read('tree', { jobId: root.jobId }), { code: 'PROCESS_JOB_NOT_FOUND' });
  }));

  await test('cleanup finds descendants after the root exits while inherited pipes remain open', () => fixture({}, async jobs => {
    const code = 'const child = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {stdio:["ignore","inherit","inherit"]}); console.log(child.pid); child.unref();';
    const root = await start(jobs, 'exited-root', code);
    const output = await until(jobs, 'exited-root', root.jobId, text => /^\d+\r?\n$/.test(text));
    const descendant = Number(output.stdout.trim());
    try {
      const result = await collect(jobs, 'exited-root', root.jobId);
      assert.equal(result.success, true); await dead(root.pid); await dead(descendant);
    } finally { if (alive(descendant)) process.kill(descendant, 'SIGKILL'); }
  }));

  if (process.platform === 'win32') await test('Windows launcher reaps detached descendants with ignored stdio', () => fixture({}, async jobs => {
    const code = 'const child = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {detached:true,stdio:"ignore"}); console.log(child.pid); child.unref();';
    const root = await start(jobs, 'ignored-stdio', code);
    const output = await until(jobs, 'ignored-stdio', root.jobId, text => /^\d+\r?\n$/.test(text));
    const descendant = Number(output.stdout.trim());
    try {
      const result = await jobs.wait('ignored-stdio', root.jobId);
      assert.equal(result.success, true);
      await jobs.closeScope('ignored-stdio'); await dead(descendant);
    } finally { if (alive(descendant)) process.kill(descendant, 'SIGKILL'); }
  }));

  await test('closeScope/start and close/start races cannot leak children; close is reusable', () => fixture({}, async jobs => {
    const starting = start(jobs, 'racing', idle);
    const stopped = jobs.wait('racing', jobs.list('racing').jobs[0].jobId);
    const rejected = assert.rejects(starting, { code: 'PROCESS_SCOPE_CLOSED' });
    const closingScope = jobs.closeScope('racing');
    await assert.rejects(start(jobs, 'racing', idle), { code: 'PROCESS_SCOPE_CLOSED' });
    await Promise.all([rejected, closingScope]); await assertStartupReaped(stopped); assert.equal(jobs.list('racing').totalCount, 0);
    const again = start(jobs, 'global-race', idle);
    const globalStopped = jobs.wait('global-race', jobs.list('global-race').jobs[0].jobId);
    const globalRejected = assert.rejects(again, { code: 'PROCESS_SCOPE_CLOSED' });
    const closing = jobs.close(); await assert.rejects(start(jobs, 'new-during-close', idle), { code: 'PROCESS_JOBS_CLOSED' });
    await Promise.all([globalRejected, closing, jobs.close()]); await assertStartupReaped(globalStopped); assert.equal(jobs.list('global-race').totalCount, 0);
    const reused = await start(jobs, 'after-close', 'process.stdout.write("reused");');
    assert.equal((await collect(jobs, 'after-close', reused.jobId)).stdout, 'reused');
  }));

  await test('wait returns the final retained ring beyond a read page, preserving failure and timeout metadata', () => fixture({ maxOutputChars: 16, maxReadChars: 2 }, async jobs => {
    const code = 'process.stdout.write("0123456789ABCDEFGHIJ"); setTimeout(() => process.stderr.write("err"), 30); process.exitCode = 7;';
    const job = await start(jobs, 'wait-output', code);
    await assert.rejects(jobs.forget('wait-output', job.jobId), { code: 'PROCESS_JOB_RUNNING' });
    await assert.rejects(jobs.wait('other', job.jobId), { code: 'PROCESS_JOB_NOT_FOUND' });
    await assert.rejects(jobs.forget('other', job.jobId), { code: 'PROCESS_JOB_NOT_FOUND' });
    const result = await jobs.wait('wait-output', job.jobId);
    assert.equal(result.status, 'failed'); assert.equal(result.exitCode, 7); assert.equal(result.success, false); assert.equal(result.timedOut, false);
    assert.equal(result.stdout, '789ABCDEFGHIJ'); assert.equal(result.stderr, 'err'); assert.equal(result.truncated, true); assert.equal(result.hasMore, false);
    assert.equal(result.nextCursor, 23); assert.equal(result.baseOffset, 7); assert.equal(result.cwd, process.cwd());
    await jobs.forget('wait-output', job.jobId); assert.equal(jobs.list('wait-output').totalCount, 0);
    const timed = await start(jobs, 'wait-timeout', idle, { timeoutMs: 100 }); const timeout = await jobs.wait('wait-timeout', timed.jobId);
    assert.equal(timeout.status, 'timed_out'); assert.equal(timeout.timedOut, true); assert.equal(timeout.success, false); await dead(timed.pid);
    await jobs.forget('wait-timeout', timed.jobId);
  }));

  await test('wait cancellation supports synchronous caller cleanup and scope close returns the held final entry', () => fixture({ maxPendingReads: 1 }, async jobs => {
    const job = await start(jobs, 'wait-cancel', idle); const controller = new AbortController();
    const waiting = jobs.wait('wait-cancel', job.jobId, controller.signal);
    await assert.rejects(jobs.wait('wait-cancel', job.jobId), { code: 'PROCESS_JOB_LIMIT' });
    controller.abort(); await assert.rejects(waiting, { name: 'AbortError' }); assert.equal(alive(job.pid), true);
    // A synchronous caller always performs this cleanup before surfacing abort.
    await jobs.cancel('wait-cancel', job.jobId); await dead(job.pid); await jobs.forget('wait-cancel', job.jobId);
    const scoped = await start(jobs, 'wait-scope-close', 'process.stdout.write("retained"); process.stdin.resume(); setInterval(() => {},1000);');
    await until(jobs, 'wait-scope-close', scoped.jobId, text => text === 'retained');
    const held = jobs.wait('wait-scope-close', scoped.jobId); const closing = jobs.closeScope('wait-scope-close');
    const result = await held; await closing;
    assert.equal(result.status, 'cancelled'); assert.equal(result.success, false); assert.equal(result.stdout, 'retained'); assert.equal(result.hasMore, false);
    assert.equal(jobs.list('wait-scope-close').totalCount, 0); await dead(scoped.pid);
  }));

  await test('repeated synchronous wait/forget releases total job capacity without closing the scope', () => fixture({ maxJobs: 1 }, async jobs => {
    for (let index = 0; index < 3; index++) {
      const job = await start(jobs, 'sync-reuse', 'process.stdout.write(' + JSON.stringify('sync-') + ' + ' + index + ');');
      const result = await jobs.wait('sync-reuse', job.jobId); assert.equal(result.stdout, 'sync-' + index); assert.equal(result.success, true);
      const removed = await jobs.forget('sync-reuse', job.jobId); assert.deepEqual(removed, { jobId: job.jobId, forgotten: true });
      assert.equal(jobs.list('sync-reuse').totalCount, 0);
      await assert.rejects(jobs.read('sync-reuse', { jobId: job.jobId }), { code: 'PROCESS_JOB_NOT_FOUND' });
    }
  }));

  await test('child environment excludes arbitrary parent secrets and injected Node options', () => fixture({}, async jobs => {
    const key = 'EAICODING_PROCESS_TEST_SECRET'; const previous = process.env[key]; process.env[key] = 'fixture-not-forwarded';
    try {
      const job = await start(jobs, 'environment', 'console.log(JSON.stringify({secret:process.env.EAICODING_PROCESS_TEST_SECRET ?? null,nodeOptions:process.env.NODE_OPTIONS ?? null}));');
      const result = await collect(jobs, 'environment', job.jobId); assert.deepEqual(JSON.parse(result.stdout), { secret: null, nodeOptions: null });
    } finally { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; }
  }));
  console.log('PASS all ' + passed + ' process management tests (real Node child processes; no project build)');
} finally { await Promise.all([...managers].map(jobs => jobs.close())); }
