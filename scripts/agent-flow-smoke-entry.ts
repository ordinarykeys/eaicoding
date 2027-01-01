import { spawn, type ChildProcess } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { TextDecoder } from "node:util";
import { createHash } from "node:crypto";

import { startAgentRun } from "@/services/agent/runner";
import { isECodeBackendPath, isECodeModulePath, isECodeTextSourcePath } from "@/services/agent/ecode-paths";
import type { AgentTrace, LLMConfig } from "@/types/llm";

interface SmokeOptions {
  repoRoot: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  userInput: string;
  maxSteps?: number;
}

interface RunProcessResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const gbkDecoder = new TextDecoder("gbk");

function terminateProcessTree(child: ChildProcess): Promise<void> {
  if (!child.pid) {
    child.kill();
    return Promise.resolve();
  }

  if (process.platform !== "win32") {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    let settled = false;
    const killer = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(fallback);
      killer.kill();
      child.kill();
      resolve();
    };
    const fallback = setTimeout(finish, 5_000);
    killer.once("error", finish);
    killer.once("close", finish);
  });
}

function decodeBytes(bytes: Uint8Array): string {
  try {
    return utf8Decoder.decode(bytes);
  } catch {
    return gbkDecoder.decode(bytes);
  }
}

async function runProcess(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs = 180_000,
): Promise<RunProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let finished = false;
    let timedOut = false;

    const timeout = setTimeout(() => {
      if (finished) return;
      timedOut = true;
      void terminateProcessTree(child);
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("error", (error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      reject(error);
    });
    child.on("close", (exitCode) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      const result = {
        exitCode,
        stdout: decodeBytes(Buffer.concat(stdoutChunks)),
        stderr: decodeBytes(Buffer.concat(stderrChunks)),
      };
      if (timedOut) {
        const output = [
          result.stderr.trim() && `stderr:\n${result.stderr.trim()}`,
          result.stdout.trim() && `stdout:\n${result.stdout.trim()}`,
        ].filter(Boolean).join("\n");
        reject(new Error(`process timed out after ${timeoutMs}ms: ${command}${output ? `\n${output}` : ""}`));
      } else {
        resolve(result);
      }
    });
  });
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function waitForPath(
  targetPath: string,
  timeoutMs: number,
  pollIntervalMs: number,
): Promise<boolean> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (await pathExists(targetPath)) return true;
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }
  return pathExists(targetPath);
}

async function stageModuleDependencies(erootDir: string, modulePaths: string[]): Promise<string[]> {
  if (modulePaths.length === 0) return [];

  const ecomDir = path.join(erootDir, "ecom");
  await fs.mkdir(ecomDir, { recursive: true });
  const staged: string[] = [];

  for (const modulePath of modulePaths) {
    const fileName = path.basename(modulePath);
    const targetPath = path.join(ecomDir, fileName);
    await fs.copyFile(modulePath, targetPath);
    staged.push(targetPath);
  }

  return staged;
}

async function updateEpackagerDependencies(repoRoot: string, ecodeDir: string, modulePaths: string[]): Promise<string[]> {
  if (!modulePaths.length) return [];
  const tools = makeToolchain(repoRoot);
  const args = ["--e-dir", tools.erootDir, "update", ecodeDir];
  for (const modulePath of modulePaths) args.push(path.extname(modulePath).toLowerCase() === '.fne' ? '--add-elib' : '--add-ecom', modulePath);
  const result = await runProcess(tools.epackagerExe, args, ecodeDir, 300_000);
  if (result.exitCode !== 0) throw new Error(["更新工程依赖失败", result.stdout, result.stderr].join(String.fromCharCode(10)));
  return modulePaths;
}

async function writePackagerText(filePath: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, '\uFEFF' + text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/\n/g, '\r\n'), 'utf8');
}

async function isEpackagerProject(root: string): Promise<boolean> {
  return await pathExists(path.join(root, 'info.json')) && await pathExists(path.join(root, 'project/_meta.json')) &&
    (await fs.stat(path.join(root, 'src')).catch(() => null))?.isDirectory() === true;
}

// Keep the native format contract aligned with epackager.rs create_project/add_source.
// The existing build-identity fixture verifies required sidecars and readable source paths.
async function createEpackagerConsoleProject(root: string, code: string): Promise<string> {
  if (await pathExists(path.join(root, 'info.json'))) throw new Error('拒绝覆盖已有文本工程');
  const normalized = normalizeCodeForTemplate(code);
  const assembly = /^\s*\.程序集\s+([^,，\r\n]+)/m.exec(normalized)?.[1]?.trim();
  if (!assembly || /[/\\:\u0000]/.test(assembly)) throw new Error('程序集名不能用于文件路径');
  for (const directory of ['src', 'project', 'image', 'audio', 'text']) await fs.mkdir(path.join(root, directory), { recursive: true });
  const sourceRelative = `src/${assembly}.txt`, key = `class:${assembly}`;
  const json = (relative: string, value: unknown) => writePackagerText(path.join(root, relative), JSON.stringify(value, null, 2));
  await json('info.json', { version: 1, sourceFileKind: 'e', sourceFileName: '控制台程序.e', sourcePath: '', toolUrl: 'https://github.com/aiqinxuancai/e-packager' });
  await json('project/_meta.json', {
    formatVersion: 8, sourceFileKind: 'e', projectSubsystem: 'console', programTextFormat: 'ide-literals-v1',
    programIdentityFormat: 'native-views-v1', programCallFormat: 'provenance-v1', constantTextFormat: 'ide-long-text-v1',
    sourceFiles: [{ key, logicalName: assembly, relativePath: sourceRelative, literalFormat: 'ide', callBindings: false, identityBindings: false }],
    formFiles: [], windowBindings: [], folders: [], rootChildKeys: [key], folderAllocatedKey: 0,
    systemInfo: { fileType: 1, compileMajor: 5, compileMinor: 6, compileType: 1, unknown1: 1, unknown2: 1, unknown3: 0, unknownType: 458753, reserved: [0, 0, 0, 0, 0, 0, 0, 0], extensionBytes: [] },
  });
  await json('project/.module.json', { projectName: '控制台程序', versionText: '1.7', sourcePath: '', dependencies: [{ kind: 'elib', name: '系统核心支持库', fileName: 'krnln', guid: 'd09f2340818511d396f6aaf844c7e325', versionText: '5.7', path: '', resolvedPath: '', reExport: false }] });
  for (const file of ['.source_identity.json', '.call_bindings.json']) await json('project/' + file, { formatVersion: 1, pages: {} });
  for (const directory of ['image', 'audio']) await json(directory + '/list.json', { items: [] });
  await json('text/list.json', { formatVersion: 1, constants: [] });
  for (const file of ['.全局变量.txt', '.数据类型.txt', '.DLL声明.txt', '.常量.txt']) await writePackagerText(path.join(root, 'src', file), '');
  const codePath = path.join(root, sourceRelative); await writePackagerText(codePath, normalized); return codePath;
}

async function listFiles(root: string, limit: number): Promise<string[]> {
  const files: string[] = [];

  async function visit(currentPath: string): Promise<void> {
    if (files.length >= limit) return;
    const entries = await fs.readdir(currentPath, { withFileTypes: true });
    for (const entry of entries) {
      if (files.length >= limit) return;
      const fullPath = path.join(currentPath, entry.name);
      if (entry.isDirectory()) {
        await visit(fullPath);
      } else {
        files.push(fullPath);
      }
    }
  }

  await visit(root);
  return files;
}

async function readTextAuto(
  filePath: string,
  maxChars = 12_000,
  startChar?: number,
  startLine?: number,
  maxLines?: number,
) {
  const bytes = await fs.readFile(filePath), chars = [...decodeBytes(bytes)];
  let start = startChar ?? 0;
  if (startChar === undefined && startLine !== undefined) {
    if (!Number.isInteger(startLine) || startLine < 1) throw new Error("start_line 从 1 开始");
    if (startLine > 1) {
      let line = 1;
      let found = false;
      for (let index = 0; index < chars.length; index++) {
        if (chars[index] === "\n" && ++line === startLine) {
          start = index + 1;
          found = true;
          break;
        }
      }
      if (!found) throw new Error("start_line 超出文件范围");
    }
  }
  if (!Number.isInteger(start) || start < 0 || start > chars.length) throw new Error("start_char 超出文件范围");
  if (!Number.isInteger(maxChars) || maxChars < 0) throw new Error("max_chars 无效");
  const requestedEnd = Math.min(chars.length, start + Math.max(1, Math.min(maxChars, 8_000_000)));
  let end = requestedEnd;
  if (maxLines !== undefined) {
    if (!Number.isInteger(maxLines) || maxLines < 1) throw new Error("max_lines 必须大于 0");
    let line = 0;
    for (let index = start; index < requestedEnd; index++) {
      if (chars[index] === "\n" && ++line === maxLines) {
        end = index + 1;
        break;
      }
    }
  }
  let startActualLine = 1;
  let totalLines = 1;
  for (let index = 0; index < chars.length; index++) {
    if (chars[index] === "\n") {
      totalLines++;
      if (index < start) startActualLine++;
    }
  }
  const content = chars.slice(start, end).join("");
  const nextStartChar = end < chars.length ? end : null;
  return { path: filePath, content, encoding: "UTF-8/GBK", bytes: bytes.length, truncated: nextStartChar !== null,
    code_hash: createHash("sha256").update(bytes).digest("hex"), start_char: start, returned_chars: end - start, total_chars: chars.length,
    start_line: startActualLine, total_lines: totalLines, next_start_char: nextStartChar, is_partial: start > 0 || nextStartChar !== null };
}

function relativeWinPath(root: string, filePath: string): string {
  return path.relative(root, filePath).replace(/\//g, "\\");
}

function isEcodeSourceFile(filePath: string): boolean {
  return isECodeTextSourcePath(filePath);
}

async function countEcodeSourceFiles(root: string): Promise<number> {
  const stat = await fs.stat(root).catch(() => null);
  if (!stat) return 0;
  if (stat.isFile()) return isEcodeSourceFile(root) ? 1 : 0;

  let count = 0;
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    count += await countEcodeSourceFiles(path.join(root, entry.name));
  }
  return count;
}

async function collectEcodeSourceFiles(
  root: string,
  includeModules: boolean,
  out: string[],
  skipped: { count: number },
): Promise<void> {
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const fullPath = path.join(root, entry.name);
    if (entry.isDirectory()) {
      if (isECodeBackendPath(fullPath)) continue;
      if (!includeModules && isECodeModulePath(fullPath)) {
        skipped.count += await countEcodeSourceFiles(fullPath);
        continue;
      }
      await collectEcodeSourceFiles(fullPath, includeModules, out, skipped);
    } else if (isEcodeSourceFile(fullPath)) {
      out.push(fullPath);
    }
  }
}

function ecodeReadRank(relativePath: string): number {
  const name = path.basename(relativePath.replaceAll(String.fromCharCode(92), "/"));
  if ([".全局变量.txt", "全局变量.txt", "全局变量.e.txt"].includes(name)) return 0;
  if (name.startsWith("窗口程序集_") || name.endsWith(".form.e.txt")) return 1;
  return isECodeTextSourcePath(relativePath) ? 2 : 9;
}

function ecodeFileKind(filePath: string): string {
  const name = path.basename(filePath);
  if (name.startsWith("窗口程序集_") && name.endsWith(".txt")) return "窗口程序集";
  if ([".全局变量.txt", "全局变量.txt"].includes(name)) return "全局变量";
  if (name === ".常量.txt") return "常量";
  if (name === ".数据类型.txt") return "自定义类型";
  if (name.endsWith(".form.e.txt")) return "窗口程序集";
  if (name.endsWith(".class.e.txt")) return "类模块";
  if (name.endsWith(".static.e.txt")) return "程序集";
  if (name === "全局变量.e.txt") return "全局变量";
  if (name === "常量.e.txt") return "常量";
  if (name === "自定义类型.e.txt") return "自定义类型";
  return "源码";
}

function afterPrefix(line: string, prefix: string): string | null {
  const trimmed = line.trimStart();
  return trimmed.startsWith(prefix) ? trimmed.slice(prefix.length).trim() : null;
}

function splitESignatureName(text: string): string {
  return text.split(/[,，]/, 1)[0]?.trim() || text.trim();
}

function pushLimitedUnique(items: string[], value: string, limit: number): void {
  const clean = value.trim();
  if (!clean || items.includes(clean) || items.length >= limit) return;
  items.push(clean);
}

function collectLineCalls(line: string, calls: string[]): void {
  for (const marker of [" (", "（"]) {
    let start = 0;
    while (true) {
      const index = line.indexOf(marker, start);
      if (index < 0) break;
      const before = line.slice(0, index).trimEnd();
      const candidate = before
        .split(/[\s＝=+＋]+/)
        .filter(Boolean)
        .at(-1)
        ?.replace(/^[（(]+/g, "")
        .replace(/[.:：]+$/g, "")
        .trim() ?? "";
      if (
        candidate &&
        !candidate.startsWith(".") &&
        [...candidate].length <= 40 &&
        (candidate.includes("_") || candidate.includes(".") || /[\u4e00-\u9fff]/.test(candidate))
      ) {
        pushLimitedUnique(calls, candidate, 16);
      }
      start = index + marker.length;
    }
  }
}

async function summarizeEcodeSourceFile(ecodeDir: string, filePath: string) {
  const text = decodeBytes(await fs.readFile(filePath));
  const lines = text.split(/\r?\n/);
  const supportLibraries: string[] = [];
  const assemblyVariables: string[] = [];
  const subprograms: Array<{
    name: string;
    signature: string;
    line: number;
    line_count: number;
    locals: string[];
    calls: string[];
  }> = [];
  let assembly: string | null = null;
  let current = -1;

  lines.forEach((line, index) => {
    const support = afterPrefix(line, ".支持库");
    if (support) {
      pushLimitedUnique(supportLibraries, support, 80);
      return;
    }

    const assemblyVariable = afterPrefix(line, ".程序集变量");
    if (assemblyVariable) {
      pushLimitedUnique(assemblyVariables, assemblyVariable, 80);
      return;
    }

    const assemblyName = afterPrefix(line, ".程序集");
    if (assemblyName && !line.trimStart().startsWith(".程序集变量")) {
      assembly = splitESignatureName(assemblyName);
      return;
    }

    const subprogram = afterPrefix(line, ".子程序");
    if (subprogram) {
      subprograms.push({
        name: splitESignatureName(subprogram),
        signature: line.trim(),
        line: index + 1,
        line_count: 0,
        locals: [],
        calls: [],
      });
      current = subprograms.length - 1;
      return;
    }

    const local = afterPrefix(line, ".局部变量");
    if (local && current >= 0) {
      pushLimitedUnique(subprograms[current].locals, local, 40);
      return;
    }

    if (current >= 0) collectLineCalls(line, subprograms[current].calls);
  });

  subprograms.forEach((subprogram, index) => {
    const endLine = subprograms[index + 1]?.line - 1 || lines.length;
    subprogram.line_count = Math.max(1, endLine - subprogram.line + 1);
  });

  return {
    path: filePath,
    relative_path: relativeWinPath(ecodeDir, filePath),
    kind: ecodeFileKind(filePath),
    chars: [...text].length,
    lines: lines.length,
    support_libraries: supportLibraries,
    assembly,
    assembly_variables: assemblyVariables,
    subprograms,
  };
}

function replaceExtension(filePath: string, nextExtension: string): string {
  return path.join(
    path.dirname(filePath),
    `${path.basename(filePath, path.extname(filePath))}.${nextExtension}`,
  );
}

function normalizeCodeForTemplate(code: string): string {
  const trimmed = code.trim();
  if (trimmed.includes(".版本") && trimmed.includes(".程序集")) {
    return trimmed;
  }

  const body = trimmed
    .split(/\r?\n/)
    .map((line) => (line.trim() ? `    ${line}` : ""))
    .join("\n");

  return [
    ".版本 2",
    "",
    ".程序集 程序集1",
    "",
    ".子程序 _启动子程序, 整数型, , 本子程序在程序启动后最先执行",
    "",
    body,
    "",
    "    返回 (0)",
  ].join("\n");
}

function trimOutput(text: string, maxChars: number): string {
  if (!text || text.length <= maxChars) return text;
  const head = text.slice(0, Math.floor(maxChars * 0.4));
  const tail = text.slice(-Math.floor(maxChars * 0.6));
  return `${head}\n... [truncated ${text.length - maxChars} chars] ...\n${tail}`;
}

function makeToolchain(repoRoot: string) {
  const resourceRoot = path.join(repoRoot, "src-tauri", "resources", "eagent-tools");
  const appDataRoot = path.join(
    process.env.LOCALAPPDATA ?? os.tmpdir(),
    "eaicoding-desktop",
    "eagent-tools",
  );
  const erootDir = process.env.EAICODING_EROOT || path.join(appDataRoot, "eroot");
  const eExe = path.join(erootDir, "e.exe");
  const eparserExe = path.join(resourceRoot, "eparser32", "eparser32.exe");
  const eparserDll = path.join(resourceRoot, "ecodeparser", "ECodeParser.dll");
  const epackagerExe = path.join(resourceRoot, "e-packager", "e-packager.exe");
  const eclExe = path.join(resourceRoot, "ecl", "ecl.exe");
  const eclCwd = path.join(resourceRoot, "ecl");
  const generatedRoot = path.join(
    process.env.LOCALAPPDATA ?? os.tmpdir(),
    "eaicoding-desktop",
    "generated-ecode",
  );
  const autoRunsRoot = path.join(
    process.env.LOCALAPPDATA ?? os.tmpdir(),
    "eaicoding-desktop",
    "auto-runs",
  );

  return {
    resourceRoot,
    erootDir,
    eExe,
    eparserExe,
    eparserDll,
    epackagerExe,
    eclExe,
    eclCwd,
    generatedRoot,
    autoRunsRoot,
  };
}

async function invokeBackend(
  repoRoot: string,
  command: string,
  rawArgs: Record<string, unknown>,
): Promise<unknown> {
  const tools = makeToolchain(repoRoot);

  if (command === "llm_proxy_request") {
    const request = rawArgs.request && typeof rawArgs.request === "object"
      ? rawArgs.request as {
        url?: unknown;
        method?: unknown;
        headers?: unknown;
        body?: unknown;
        timeoutSecs?: unknown;
      }
      : {};
    const url = typeof request.url === "string" ? request.url : "";
    const method = typeof request.method === "string" ? request.method : "POST";
    const headers = request.headers && typeof request.headers === "object"
      ? request.headers as Record<string, string>
      : {};
    const timeoutSecs = typeof request.timeoutSecs === "number"
      ? Math.max(1, Math.min(request.timeoutSecs, 300))
      : 120;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutSecs * 1000);
    try {
      const response = await fetch(url, {
        method,
        headers,
        body: method.toUpperCase() === "GET" ? undefined : JSON.stringify(request.body ?? {}),
        signal: controller.signal,
      });
      return {
        status: response.status,
        statusText: response.statusText,
        text: await response.text(),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  if (command === "read_text_file_for_agent") {
    const filePath = String(rawArgs.filePath ?? "");
    const maxChars =
      typeof rawArgs.maxChars === "number" ? rawArgs.maxChars : 12_000;
    return readTextAuto(
      filePath,
      maxChars,
      typeof rawArgs.startChar === "number" ? rawArgs.startChar : undefined,
      typeof rawArgs.startLine === "number" ? rawArgs.startLine : undefined,
      typeof rawArgs.maxLines === "number" ? rawArgs.maxLines : undefined,
    );
  }

  if (command === "write_text_file") {
    const filePath = String(rawArgs.filePath ?? "");
    const content = String(rawArgs.content ?? "");
    const previous = await fs.readFile(filePath).catch(error => { if (error.code === "ENOENT") return null; throw error; });
    const previousHash = previous === null ? null : createHash("sha256").update(previous).digest("hex");
    if (previous !== null && rawArgs.expectedHash !== previousHash) throw new Error("conflict:" + filePath);
    if (previous === null && rawArgs.expectedHash) throw new Error("conflict:" + filePath);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const bytes = Buffer.from(content, "utf8");
    await fs.writeFile(filePath, bytes, { flag: previous === null ? "wx" : "w" });
    return {
      path: filePath,
      bytes: bytes.length,
    };
  }

  if (command === "parse_efile") {
    const filePath = String(rawArgs.filePath ?? "");
    const outputPath = replaceExtension(filePath, "parse_output.txt");
    const result = await runProcess(
      tools.eparserExe,
      [tools.eparserDll, tools.erootDir, filePath, outputPath],
      path.dirname(tools.eparserExe),
      180_000,
    );
    const success = result.exitCode === 0;
    const output = (await pathExists(outputPath))
      ? decodeBytes(await fs.readFile(outputPath))
      : result.stdout;
    const summaryPath = replaceExtension(filePath, "summary.json");
    let summary: unknown = null;
    if (await pathExists(summaryPath)) {
      summary = JSON.parse(await fs.readFile(summaryPath, "utf8"));
    }
    return {
      success,
      output,
      summary,
      error: result.stderr || null,
    };
  }

  if (command === "export_efile_to_ecode") {
    const sourcePath = String(rawArgs.sourcePath ?? "");
    const outputDir =
      typeof rawArgs.outputDir === "string" && rawArgs.outputDir.trim()
        ? rawArgs.outputDir.trim()
        : path.join(
          process.env.LOCALAPPDATA ?? os.tmpdir(),
          "eaicoding-desktop",
          "ecode",
          `${path.basename(sourcePath, path.extname(sourcePath))}-${Date.now()}`,
        );
    if (await pathExists(outputDir) && (await fs.readdir(outputDir)).length) throw new Error("导出目录已有内容，请选择新的目录，避免覆盖现有工程");
    await fs.mkdir(outputDir, { recursive: true });
    const result = await runProcess(tools.epackagerExe, ["--e-dir", tools.erootDir, "unpack", sourcePath, outputDir, "--no-tool-output"], outputDir, 300_000);
    return {
      success: result.exitCode === 0 && await isEpackagerProject(outputDir),
      stdout: result.stdout,
      stderr: result.stderr,
      source_path: sourcePath,
      ecode_dir: outputDir,
      output_path: null,
      files: await listFiles(outputDir, 200),
    };
  }

  if (command === "summarize_ecode_project_for_agent") {
    const ecodeDir = String(rawArgs.ecodeDir ?? "");
    const includeModules = rawArgs.includeModules === true;
    const maxFiles = typeof rawArgs.maxFiles === "number" && rawArgs.maxFiles > 0 ? Math.min(rawArgs.maxFiles, 120) : Number.MAX_SAFE_INTEGER;
    const skipped = { count: 0 };
    const sourcePaths: string[] = [];
    await collectEcodeSourceFiles(ecodeDir, includeModules, sourcePaths, skipped);
    sourcePaths.sort((left, right) => {
      const leftRel = relativeWinPath(ecodeDir, left);
      const rightRel = relativeWinPath(ecodeDir, right);
      return ecodeReadRank(leftRel) - ecodeReadRank(rightRel) ||
        leftRel.localeCompare(rightRel, "zh-CN");
    });

    const sourceFiles = await Promise.all(
      sourcePaths.slice(0, maxFiles).map((filePath) => summarizeEcodeSourceFile(ecodeDir, filePath)),
    );
    const supportLibraries = [...new Set(sourceFiles.flatMap((item) => item.support_libraries))].sort();
    const assemblies = [...new Set(sourceFiles.map((item) => item.assembly).filter(Boolean) as string[])].sort();
    const entrypoints: string[] = [];
    for (const file of sourceFiles) {
      for (const subprogram of file.subprograms) {
        if (
          subprogram.name.startsWith("_") ||
          subprogram.name.includes("创建完毕") ||
          subprogram.name.includes("被单击") ||
          subprogram.name.includes("周期事件")
        ) {
          pushLimitedUnique(
            entrypoints,
            `${file.relative_path}:${subprogram.line} ${subprogram.name}`,
            40,
          );
        }
      }
    }
    const subprogramCount = sourceFiles.reduce((total, file) => total + file.subprograms.length, 0);

    return {
      success: true,
      ecode_dir: ecodeDir,
      source_file_count: sourcePaths.length,
      skipped_module_file_count: skipped.count,
      support_libraries: supportLibraries,
      assemblies,
      entrypoints,
      recommended_read_order: sourceFiles.slice(0, 12).map((item) => item.path),
      source_files: sourceFiles,
      summary:
        `发现主工程源码文件 ${sourcePaths.length} 个，本次摘要返回 ${sourceFiles.length} 个，` +
        `跳过模块源码 ${skipped.count} 个；程序集 ${assemblies.length} 个，` +
        `子程序 ${subprogramCount} 个，支持库 ${supportLibraries.length} 个。`,
    };
  }

  if (command === "generate_efile_from_ecode") {
    const ecodeDir = String(rawArgs.ecodeDir ?? "");
    const explicitOutputPath = String(rawArgs.outputPath ?? "").trim();
    if (!await isEpackagerProject(ecodeDir)) throw new Error("这是旧版文本工程；请用 export_efile_to_ecode 从原始 .e 重新导出为 e-packager 工程后编辑回包，以保留控件ID与子夹归属。");
    const outputPath =
      explicitOutputPath ||
      path.join(tools.autoRunsRoot, `run-${Date.now()}`, "generated-from-ecode.e");
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    const pendingDir = await fs.mkdtemp(path.join(path.dirname(outputPath), "eaicoding-pack-"));
    const pendingOutput = path.join(pendingDir, "generated.e");
    let result: RunProcessResult, success = false;
    try {
      result = await runProcess(tools.epackagerExe, ["--e-dir", tools.erootDir, "pack", ecodeDir, pendingOutput], ecodeDir, 300_000);
      success = result.exitCode === 0 && await waitForPath(pendingOutput, 3_000, 50);
      if (success) await fs.copyFile(pendingOutput, outputPath);
    } finally { await fs.rm(pendingDir, { recursive: true, force: true }); }
    return {
      success,
      stdout: result.stdout,
      stderr: result.exitCode === 0 && !success ? [result.stderr, "e-packager 已退出，但没有生成本次目标 .e 文件。"].join(String.fromCharCode(10)).trim() : result.stderr,
      source_path: null,
      ecode_dir: ecodeDir,
      output_path: success ? outputPath : null,
      files: await listFiles(ecodeDir, 200),
    };
  }

  if (command === "generate_efile_from_code") {
    const code = String(rawArgs.code ?? "");
    const explicitOutputPath = String(rawArgs.outputPath ?? "");
    const modulePaths = Array.isArray(rawArgs.modulePaths)
      ? rawArgs.modulePaths.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : [];
    const timestamp = Date.now();
    const workDir = path.join(tools.generatedRoot, `project-${timestamp}`);
    await createEpackagerConsoleProject(workDir, code);
    const moduleRefs = await updateEpackagerDependencies(repoRoot, workDir, modulePaths);

    const outputPath =
      explicitOutputPath.trim() ||
      path.join(tools.autoRunsRoot, `run-${timestamp}`, "generated.e");
    const result = await invokeBackend(repoRoot, "generate_efile_from_ecode", {
      ecodeDir: workDir,
      outputPath,
    });
    if (result && typeof result === "object" && moduleRefs.length > 0) {
      const r = result as { stdout?: string };
      r.stdout = `已写入模块引用：\n${moduleRefs.join("\n")}\n\n${r.stdout ?? ""}`;
    }
    return result;
  }

  if (command === "compile_efile") {
    const sourcePath = String(rawArgs.sourcePath ?? "");
    const outputPath =
      typeof rawArgs.outputPath === "string" && rawArgs.outputPath.trim()
        ? rawArgs.outputPath.trim()
        : replaceExtension(sourcePath, "exe");
    const staticLink = rawArgs.staticLink !== false;
    const modulePaths = Array.isArray(rawArgs.modulePaths)
      ? rawArgs.modulePaths.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : [];
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    const stagedModules = await stageModuleDependencies(tools.erootDir, modulePaths);
    const result = await runProcess(
      tools.eclExe,
      [
        "make",
        sourcePath,
        outputPath,
        "-epath",
        tools.eExe,
        "-nologo",
        staticLink ? "-s" : "-d",
      ],
      tools.eclCwd,
      staticLink ? 180_000 : 120_000,
    );
    const outputExists = await pathExists(outputPath);
    const statusOk = result.exitCode === 0 || result.exitCode === 1;
    const stderr = statusOk && !outputExists
      ? [
        `ecl.exe 未生成目标 EXE：${outputPath}`,
        `退出码：${result.exitCode ?? "未知"}`,
        `静态链接：${staticLink}`,
        result.stderr.trim() || result.stdout.trim()
          ? `编译器输出：\n${[result.stderr.trim(), result.stdout.trim()].filter(Boolean).join("\n")}`
          : "没有捕获到编译器输出。",
      ].join("\n")
      : result.stderr;
    return {
      success: statusOk && outputExists,
      stdout:
        stagedModules.length > 0
          ? `已放置依赖模块：\n${stagedModules.join("\n")}\n\n${result.stdout}`
          : result.stdout,
      stderr,
      source_path: sourcePath,
      output_path: outputExists ? outputPath : null,
    };
  }

  throw new Error(`unsupported invoke command in smoke harness: ${command}`);
}

export async function runSmoke(options: SmokeOptions): Promise<{
  trace: AgentTrace;
  steps: Array<{
    index: number;
    finishReason: string;
    toolCalls: string[];
    toolOk: boolean[];
  }>;
}> {
  const globalObject = globalThis as typeof globalThis & {
    __EAICODING_LOCAL_EMBEDDING_MODEL_PATH__?: string;
    window: typeof globalThis & {
      __TAURI_INTERNALS__?: {
        invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
        transformCallback: (callback?: unknown, once?: boolean) => number;
        unregisterCallback: (id: number) => void;
      };
    };
  };

  globalObject.window = globalObject;
  globalObject.window.addEventListener ??= () => { };
  globalObject.window.removeEventListener ??= () => { };
  globalObject.__EAICODING_LOCAL_EMBEDDING_MODEL_PATH__ = path.join(
    options.repoRoot,
    "public",
    "models",
    "Xenova",
    "bge-small-zh-v1.5",
  );

  const nativeFetch = globalObject.fetch.bind(globalObject);
  globalObject.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    if (url.startsWith("/models/")) {
      const normalizedAssetPath = url
        .replace(/^\/models\//, "")
        .split(/[?#]/, 1)[0]
        .replace(/\//g, path.sep);
      const filePath = path.join(options.repoRoot, "public", "models", normalizedAssetPath);
      if (await pathExists(filePath)) {
        return new Response(await fs.readFile(filePath), { status: 200 });
      }
      return new Response("", { status: 404, statusText: "Not Found" });
    }

    return nativeFetch(input, init);
  };

  let callbackId = 1;
  globalObject.window.__TAURI_INTERNALS__ = {
    invoke: (cmd, args = {}) => invokeBackend(options.repoRoot, cmd, args),
    transformCallback: () => callbackId++,
    unregisterCallback: () => { },
  };

  const config: LLMConfig = {
    provider: "deepseek",
    baseUrl: options.baseUrl,
    apiKey: options.apiKey,
    model: options.model,
    temperature: 0,
    maxTokens: 4096,
  };

  const handle = startAgentRun({
    config,
    userInput: options.userInput,
    history: [],
    sessionId: null,
    maxSteps: options.maxSteps ?? 12,
    allowDialog: false,
  });
  const trace = await handle.promise;

  return {
    trace,
    steps: trace.steps.map((step) => ({
      index: step.index,
      finishReason: step.finishReason,
      toolCalls: step.toolCalls.map((call) => call.name),
      toolOk: step.toolResults.map((result) => result.ok),
    })),
  };
}
