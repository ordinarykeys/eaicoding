import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

const DEFAULT_LIMITS = Object.freeze({
  maxConcurrent: 4, maxJobs: 128, maxOutputChars: 262_144, maxReadChars: 65_536,
  maxTotalOutputChars: 8_388_608, maxInputBytes: 1_048_576, maxWriteBytes: 65_536,
  maxCommandBytes: 65_536, defaultTimeoutMs: 120_000, maxTimeoutMs: 600_000,
  maxWaitMs: 30_000, maxPendingReads: 16,
});
const STARTUP_TIMEOUT_MS = 90_000;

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

export const WINDOWS_POWERSHELL = path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

// The target must join the kill-on-close job before executing any user code.
const WINDOWS_PROCESS_LAUNCHER_SOURCE = String.raw`
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
public static class EaiProcessLauncher {
    [StructLayout(LayoutKind.Sequential)] public struct BasicLimit {
        public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit;
        public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)] public struct IoCounters {
        public ulong ReadOperationCount; public ulong WriteOperationCount; public ulong OtherOperationCount;
        public ulong ReadTransferCount; public ulong WriteTransferCount; public ulong OtherTransferCount;
    }
    [StructLayout(LayoutKind.Sequential)] public struct ExtendedLimit {
        public BasicLimit BasicLimitInformation; public IoCounters IoInfo;
        public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit; public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed;
    }
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct StartupInfo {
        public uint cb; public string reserved; public string desktop; public string title;
        public uint x; public uint y; public uint xSize; public uint ySize; public uint xChars; public uint yChars;
        public uint fill; public uint flags; public ushort showWindow; public ushort reserved2; public IntPtr reservedPtr;
        public IntPtr stdin; public IntPtr stdout; public IntPtr stderr;
    }
    [StructLayout(LayoutKind.Sequential)] public struct ProcessInfo { public IntPtr process; public IntPtr thread; public uint processId; public uint threadId; }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref ExtendedLimit info, uint length);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CreateProcessW(string app, StringBuilder command, IntPtr processAttributes, IntPtr threadAttributes, bool inherit, uint flags, IntPtr environment, string cwd, ref StartupInfo startup, out ProcessInfo info);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError=true)] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateJobObject(IntPtr job, uint code);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr GetStdHandle(int kind);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
    const uint CREATE_SUSPENDED=0x00000004, CREATE_NO_WINDOW=0x08000000, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE=0x2000;
    const uint INFINITE=0xffffffff, WAIT_OBJECT_0=0, STARTF_USESTDHANDLES=0x100, HANDLE_FLAG_INHERIT=1;
    static void Close(IntPtr handle) { if(handle!=IntPtr.Zero && handle!=new IntPtr(-1)) CloseHandle(handle); }
    static string ResolveExecutable(string name) {
        if (Path.GetFileName(name) != name) return Path.GetFullPath(name);
        var files = Path.HasExtension(name) ? new[]{name} : new[]{name+".com", name+".exe"};
        foreach (string entry in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';')) {
            string dir = entry.Trim('"');
            if (!Path.IsPathRooted(dir)) continue;
            foreach (string file in files) {
                string candidate = Path.Combine(dir, file);
                if (File.Exists(candidate)) return candidate;
            }
        }
        throw new Win32Exception(2, "Executable not found");
    }
    public static int Run(string executable) {
        var startup=new StartupInfo(); startup.cb=(uint)Marshal.SizeOf(typeof(StartupInfo)); startup.flags=STARTF_USESTDHANDLES;
        startup.stdin=GetStdHandle(-10); startup.stdout=GetStdHandle(-11); startup.stderr=GetStdHandle(-12);
        foreach(IntPtr handle in new[]{startup.stdin,startup.stdout,startup.stderr}) if(handle!=IntPtr.Zero && handle!=new IntPtr(-1)) SetHandleInformation(handle,HANDLE_FLAG_INHERIT,HANDLE_FLAG_INHERIT);
        var info=new ProcessInfo(); IntPtr job=IntPtr.Zero;
        try {
            job=CreateJobObjectW(IntPtr.Zero,null); if(job==IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(),"CreateJobObject");
            var limits=new ExtendedLimit(); limits.BasicLimitInformation.LimitFlags=JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if(!SetInformationJobObject(job,9,ref limits,(uint)Marshal.SizeOf(typeof(ExtendedLimit)))) throw new Win32Exception(Marshal.GetLastWin32Error(),"SetInformationJobObject");
            if(!CreateProcessW(executable,new StringBuilder(Environment.CommandLine),IntPtr.Zero,IntPtr.Zero,true,CREATE_SUSPENDED|CREATE_NO_WINDOW,IntPtr.Zero,null,ref startup,out info)) throw new Win32Exception(Marshal.GetLastWin32Error(),"CreateProcess");
            if(!AssignProcessToJobObject(job,info.process)) throw new Win32Exception(Marshal.GetLastWin32Error(),"AssignProcessToJobObject");
            byte[] marker=Encoding.ASCII.GetBytes("\u001eEAIPID:"+info.processId+"\u001f\n"); var stream=Console.OpenStandardOutput(); stream.Write(marker,0,marker.Length); stream.Flush();
            if(ResumeThread(info.thread)==0xffffffff) throw new Win32Exception(Marshal.GetLastWin32Error(),"ResumeThread");
            if(WaitForSingleObject(info.process,INFINITE)!=WAIT_OBJECT_0) throw new Win32Exception(Marshal.GetLastWin32Error(),"WaitForSingleObject");
            uint code; if(!GetExitCodeProcess(info.process,out code)) throw new Win32Exception(Marshal.GetLastWin32Error(),"GetExitCodeProcess");
            return unchecked((int)code);
        } catch {
            if(job!=IntPtr.Zero) TerminateJobObject(job,127);
            if(info.process!=IntPtr.Zero) { TerminateProcess(info.process,127); WaitForSingleObject(info.process,5000); }
            throw;
        } finally { Close(info.thread); Close(info.process); Close(job); }
    }
    public static int Main() {
        try {
            string target = Environment.GetEnvironmentVariable("EAICODING_PROCESS_TARGET");
            Environment.SetEnvironmentVariable("EAICODING_PROCESS_TARGET", null);
            if (String.IsNullOrEmpty(target)) throw new ArgumentException("Missing executable");
            return Run(ResolveExecutable(target));
        } catch(Exception error) {
            var native=error.GetBaseException() as Win32Exception;
            int code=native==null?0:native.NativeErrorCode;
            byte[] marker=Encoding.ASCII.GetBytes("\u001eEAIERR:"+code+"\u001f\n"); var stream=Console.OpenStandardOutput(); stream.Write(marker,0,marker.Length); stream.Flush();
            Console.Error.WriteLine(error.GetBaseException().Message); return 127;
        }
    }
}`;
let windowsLauncherPath;
let windowsLauncherPromise;
function windowsCompileScript(outputPath) {
  const source=Buffer.from(WINDOWS_PROCESS_LAUNCHER_SOURCE,'utf8').toString('base64');
  const output=Buffer.from(outputPath,'utf8').toString('base64');
  return "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; $source=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('"+source+"')); $output=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('"+output+"')); [void](Add-Type -TypeDefinition $source -OutputAssembly $output -OutputType ConsoleApplication)";
}
function ensureWindowsLauncher() {
  if (windowsLauncherPath) return windowsLauncherPath;
  if (!windowsLauncherPromise) {
    const executable=path.join(os.tmpdir(),'eaicoding-process-launcher-'+randomUUID()+'.exe');
    const script=windowsCompileScript(executable);
    windowsLauncherPromise=new Promise((resolve,reject)=>{
      let helper,timer,stderr='',settled=false;
      const finish=error=>{if(settled)return; settled=true; clearTimeout(timer); if(error){try{unlinkSync(executable);}catch{} reject(error);} else {windowsLauncherPath=executable; process.once('exit',()=>{try{unlinkSync(executable);}catch{}}); resolve(executable);}};
      try { helper=spawn(WINDOWS_POWERSHELL,['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{env:safeEnvironment(),windowsHide:true,stdio:['ignore','ignore','pipe']}); }
      catch(error) { finish(error); return; }
      helper.stderr.setEncoding('utf8').on('data',text=>{if(stderr.length<4096)stderr+=text.slice(0,4096-stderr.length);});
      helper.once('error',error=>finish(error));
      helper.once('close',code=>finish(code===0?null:fail('Windows 启动器构建失败'+(stderr?': '+stderr.trim():''),'PROCESS_START_FAILED')));
      // A cold Add-Type compile can exceed 30s on loaded Windows hosted runners.
      timer=setTimeout(()=>{helper.kill('SIGKILL'); finish(fail('Windows 启动器构建超时','PROCESS_START_FAILED'));},90_000);
    }).catch(error=>{windowsLauncherPromise=undefined; throw error;});
  }
  return windowsLauncherPromise;
}
function spawnProcess(executable, args, options, launcherPath) {
  if (process.platform !== 'win32') return spawn(executable, args, options);
  // Let libuv quote the target command exactly once. The launcher inherits cwd
  // and forwards the raw command line, without adding its own path or arguments.
  options.env.EAICODING_PROCESS_TARGET = executable;
  try {
    return spawn(launcherPath, args, { ...options, argv0: executable });
  } catch (error) {
    if (error.code === 'ENAMETOOLONG' || error.code === 'E2BIG') throw fail('Windows 命令行超过 32767 个字符的限制（含结束符）', 'E2BIG');
    throw error;
  }
}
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

async function killTree(child) {
  if (!child?.pid) return;
  try { process.kill(-child.pid, 'SIGKILL'); } catch (error) {
    if (error.code !== 'ESRCH' && !child.kill('SIGKILL')) throw fail('无法清理后台进程组', 'PROCESS_CLEANUP_FAILED');
  }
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
    return { jobId: job.jobId, status: job.status, pid: job.launcherManaged ? job.targetPid : (job.child?.pid ?? null), executable: job.executable, cwd: job.cwd,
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
  #cleanupTree(job) {
    if (job.killPromise) return job.killPromise;
    const child = job.child;
    job.killPromise = (async () => {
      if (!job.launcherManaged) return killTree(child);
      // Do not interrupt the launcher between CreateProcess and job assignment.
      if (job.targetPid === null && child.exitCode === null && child.signalCode === null) await job.ready.promise.catch(() => {});
      if (child.pid && child.exitCode === null && child.signalCode === null && !child.kill('SIGKILL')) {
        try { process.kill(child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw fail('无法关闭 Windows 后台进程启动器', 'PROCESS_CLEANUP_FAILED'); }
      }
    })();
    job.killPromise.catch(error => { job.error ||= error.message; this.#notify(job); });
    return job.killPromise;
  }
  #stop(job, reason) {
    if (job.finished) return job.killPromise || job.done.promise;
    job.stopReason ||= reason;
    if (!job.child) return this.#finish(job, null, null);
    this.#notify(job);
    return Promise.all([this.#cleanupTree(job), job.done.promise]).then(() => {});
  }
  async #finish(job, exitCode, exitSignal) {
    if (job.finishing) return; job.finishing = true;
    if (job.child && job.launcherManaged && !job.launchResolved) {
      job.launchResolved = true;
      const error = fail('Windows 启动器未返回目标进程 PID', 'PROCESS_START_FAILED');
      job.error ||= error.message;
      job.ready.reject(error);
    }
    clearTimeout(job.startupTimer); clearTimeout(job.timer); job.startSignal?.removeEventListener('abort', job.onAbort);
    if (job.child) {
      try { await this.#cleanupTree(job); } catch (error) { job.error ||= error.message; }
    }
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
      startSignal: signal, finished: false, finishing: false, writing: false, launcherManaged: process.platform === 'win32', launchBuffer: Buffer.alloc(0), targetPid: null, launchResolved: false };
    scope.jobs.set(job.jobId, job); this.#active++; this.#count++;
    job.onAbort = () => { void this.#stop(job, 'cancelled').catch(() => {}); };
    signal?.addEventListener('abort', job.onAbort, { once: true });
    // Bound launcher compilation / target spawn independently from command runtime.
    job.startupTimer = setTimeout(() => { void this.#stop(job, 'timeout').catch(() => {}); }, STARTUP_TIMEOUT_MS);
    try {
      let launcherPath;
      if (job.launcherManaged) {
        const launcher = ensureWindowsLauncher();
        if (typeof launcher === 'string') launcherPath = launcher;
        else {
          // Cancelling one cold start must not cancel the shared build or spawn later.
          launcherPath = await Promise.race([launcher, job.done.promise]);
          signal?.throwIfAborted();
          if (scope.closing || this.#closed) throw fail('后台任务作用域已关闭', 'PROCESS_SCOPE_CLOSED');
          if (job.finished) return this.#snapshot(job);
        }
      }
      job.child = spawnProcess(executable, args, { cwd: job.cwd, env: safeEnvironment(), shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] }, launcherPath);
    } catch (error) {
      if (!job.finished) { job.error = error.message; await this.#finish(job, null, null); }
      throw error;
    }
    const child = job.child;
    child.once('spawn', () => { job.spawned = true; if (!job.launcherManaged) job.ready.resolve(); });
    child.on('error', error => { job.error = error.message; if (!job.spawned) job.ready.reject(error); });
    child.once('exit', () => {
      clearTimeout(job.timer);
      // On POSIX descendants can keep the pipes open and prevent close forever.
      if (!job.launcherManaged) this.#cleanupTree(job);
    });
    child.once('close', (code, exitSignal) => { void this.#finish(job, code, exitSignal); });
    child.stdin.on('error', error => { job.stdinError = error; this.#notify(job); });
    child.stdin.once('close', () => { job.stdinClosed = true; this.#notify(job); });
    for (const stream of ['stdout', 'stderr']) {
      const decoder = new StringDecoder('utf8'); let ended = false;
      const append = chunk => {
        if (stream === 'stdout' && job.launcherManaged && !job.launchResolved) {
          job.launchBuffer = Buffer.concat([job.launchBuffer, chunk]);
          const newline = job.launchBuffer.indexOf(10);
          if (newline < 0 && job.launchBuffer.length < 128) return;
          const end = newline < 0 ? job.launchBuffer.length : newline;
          const firstLine = job.launchBuffer.subarray(0, end).toString('ascii').replace(/\r$/, '');
          const match = firstLine.match(/^\x1eEAIPID:(\d+)\x1f$/);
          const failure = firstLine.match(/^\x1eEAIERR:(\d+)\x1f$/);
          const remainder = newline < 0 ? Buffer.alloc(0) : job.launchBuffer.subarray(newline + 1);
          const buffered = job.launchBuffer; job.launchBuffer = Buffer.alloc(0); job.launchResolved = true;
          if (match) { job.targetPid = Number(match[1]); job.ready.resolve(); if (remainder.length) this.#append(job, 'stdout', decoder.write(remainder)); }
          else if (failure) {
            const nativeCode = Number(failure[1]);
            const code = nativeCode === 2 || nativeCode === 3 ? 'ENOENT' : nativeCode === 5 ? 'EACCES' : nativeCode === 193 ? 'EINVAL' : 'PROCESS_START_FAILED';
            const error = fail('Windows 启动器无法启动目标进程 (' + code + ')', code);
            job.error ||= error.message; job.ready.reject(error);
            if (remainder.length) this.#append(job, 'stdout', decoder.write(remainder));
          } else {
            const error = fail('Windows 启动器的启动响应无效', 'PROCESS_START_FAILED');
            job.error ||= error.message; job.ready.reject(error);
            if (buffered.length) this.#append(job, 'stdout', decoder.write(buffered));
          }
          return;
        }
        this.#append(job, stream, decoder.write(chunk));
      };
      job.child[stream].on('data', append);
      const end = () => { if (!ended) { ended = true; if (stream === 'stdout' && job.launcherManaged && !job.launchResolved && job.launchBuffer.length) { this.#append(job, 'stdout', decoder.write(job.launchBuffer)); job.launchBuffer = Buffer.alloc(0); } this.#append(job, stream, decoder.end()); } };
      child[stream].once('end', end); child[stream].once('close', end);
      child[stream].on('error', error => { job.error ||= error.message; });
    }
    try { await job.ready.promise; } catch (error) { await job.done.promise; throw error; }
    // Timeout budgets describe target-process execution. PowerShell Add-Type and
    // CreateProcess/job assignment are startup overhead and can be slow on a cold,
    // loaded Windows runner. Launcher compilation has its own bounded timeout.
    clearTimeout(job.startupTimer);
    if (!job.finished && !job.stopReason) job.timer = setTimeout(() => { void this.#stop(job, 'timeout').catch(() => {}); }, timeout);
    if (job.stopReason) await job.done.promise;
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
    if (!job.finished && !job.stopReason && job.launcherManaged && job.targetPid === null) throw fail('后台任务尚未启动完成', 'PROCESS_STDIN_NOT_READY');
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
