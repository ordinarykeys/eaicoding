import { invoke } from "@tauri-apps/api/core";
import { invokeHistoryNative } from '@/services/session-history';
import { bindAgentNativeCommand, invokeTask as nativeInvokeTask, throwIfAborted } from "@/services/tauri-task";
import { useSettingsStore } from "@/stores/settings";
import { isECodeBackendPath, isECodeTextSourcePath } from "./ecode-paths";
import {
  findEplSourceDiagnostics,
  type EplSyntaxDiagnostic,
} from "@/services/agent/epl-syntax";
import type {
  CompileResult,
  EclDiagnostic,
  ECodeBaselineBuildResult,
  ECodeContextPackResult,
  ECodeProjectAnalysisResult,
  ECodeProjectBuildResult,
  ECodeProjectMapResult,
  ECodeProjectResult,
  ParseResult,
  ReadFileResult,
  WriteTextResult,
} from "@/services/agent/tools";

import { withAgentPermission } from '@/services/permissions';
function invokeTask<T>(command: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  const permission = withAgentPermission({}, signal);
  return invokeHistoryNative(command, args, signal, (resolved, protectedWrite) => protectedWrite
    ? bindAgentNativeCommand(command, { ...resolved, ...permission }, signal)
      .then((authorized) => invoke<T>(command, authorized))
    : nativeInvokeTask<T>(command, { ...resolved, ...permission }, signal));
}

const SNAPSHOT_READ_MAX_CHARS = 8_000_000;
const DEFAULT_WORKFLOW_MAX_FILES = 500;

export interface ClosedLoopWorkflowDeps {
  analyzeProject: (
    ecodeDir: string,
    includeModules: boolean,
    maxFiles: number | null,
    signal?: AbortSignal,
  ) => Promise<ECodeProjectAnalysisResult>;
  buildContextPack: (
    ecodeDir: string,
    focus: string | null,
    includeModules: boolean,
    maxFiles: number | null,
    maxSnippets: number | null,
    signal?: AbortSignal,
    analysisMaxFiles?: number | null,
  ) => Promise<ECodeContextPackResult>;
}

export interface ClosedLoopWorkflowInput {
  signal?: AbortSignal;
  targetPath?: string | null;
  ecodeDir?: string | null;
  goal: string;
  includeModules?: boolean;
  maxFiles?: number | null;
  modulePaths?: string[];
  staticLink?: boolean;
  runBaseline?: boolean;
  continueOnBaselineFailure?: boolean;
  sourceOutputPath?: string | null;
  exeOutputPath?: string | null;
  onStatus?: (status: string) => void;
}

export interface ClosedLoopFinishInput {
  chooseOutput?: (dir: string, path: string) => Promise<string>;
  signal?: AbortSignal;
  workflowId?: string | null;
  workflowStatePath?: string | null;
  snapshotPath?: string | null;
  ecodeDir?: string | null;
  modulePaths?: string[];
  staticLink?: boolean;
  sourceOutputPath?: string | null;
  exeOutputPath?: string | null;
  onStatus?: (status: string) => void;
}

export interface ClosedLoopRestoreInput {
  signal?: AbortSignal;
  workflowId?: string | null;
  workflowStatePath?: string | null;
  snapshotPath?: string | null;
  ecodeDir?: string | null;
  expectedCurrentHashes: Array<{ relativePath: string; currentHash: string | null }>;
  allowCreateDeleted?: boolean;
  onStatus?: (status: string) => void;
}

export interface ClosedLoopStageLog {
  stage: string;
  ok: boolean;
  startedAt: number;
  endedAt: number;
  summary: string;
  detail?: unknown;
  error?: string;
}

export interface ClosedLoopSnapshotFile {
  path: string;
  relativePath: string;
  bytes: number;
  hash: string;
}

export interface ClosedLoopSnapshot {
  id: string;
  workflowId: string;
  createdAt: number;
  goal: string;
  ecodeDir: string;
  sourcePath?: string | null;
  sourceFileCount: number;
  capturedFileCount: number;
  complete: boolean;
  rootHash: string;
  files: ClosedLoopSnapshotFile[];
}

export interface ClosedLoopChangedFile {
  path: string;
  relativePath: string;
  beforeHash: string;
  afterHash: string;
  beforeBytes: number;
  afterBytes: number;
  addedLines: number;
  removedLines: number;
  preview: string;
}

export interface ClosedLoopWorkflowState {
  workflowId: string;
  createdAt: number;
  updatedAt: number;
  goal: string;
  sourcePath?: string | null;
  ecodeDir: string;
  snapshotPath: string;
  statePath: string;
  buildReportPath?: string | null;
  modulePaths: string[];
  staticLink: boolean;
  includeModules: boolean;
  maxFiles: number | null;
  projectMap?: ECodeProjectMapResult;
  analysis?: ECodeProjectAnalysisResult;
  contextPack?: ECodeContextPackResult;
  baseline?: ECodeBaselineBuildResult | null;
}

export interface ClosedLoopStartResult {
  success: boolean;
  ready_for_edit: boolean;
  workflow_id: string;
  source_path?: string | null;
  ecode_dir?: string | null;
  snapshot_path?: string | null;
  workflow_state_path?: string | null;
  logs: ClosedLoopStageLog[];
  parse?: ParseResult | null;
  project_map?: ECodeProjectMapResult;
  analysis?: ECodeProjectAnalysisResult;
  context_pack?: ECodeContextPackResult;
  baseline?: ECodeBaselineBuildResult | null;
  recommended_reads: string[];
  next_instruction: string;
}

/** A control-structure pairing error found by pre-flight, before compile. */
export interface ClosedLoopPreflightFinding {
  relativePath: string;
  path: string;
  line: number;
  message: string;
  source: string;
}

export interface ClosedLoopFinishResult {
  success: boolean;
  workflow_id?: string | null;
  ecode_dir: string;
  snapshot_path?: string | null;
  workflow_state_path?: string | null;
  build_report_path?: string | null;
  /** "preflight" → rejected by EL syntax pre-flight before the compile
   *  round-trip; the others are the regenerate/compile stages. */
  stage: "preflight" | "ecode_to_efile" | "ecl_compile" | "done";
  source_path?: string | null;
  output_path?: string | null;
  logs: ClosedLoopStageLog[];
  build: ECodeProjectBuildResult | null;
  changed_files: ClosedLoopChangedFile[];
  /** EL pre-flight findings (control-structure pairing errors) when the build
   *  was skipped because the edited source is obviously broken. */
  preflight_findings?: ClosedLoopPreflightFinding[];
  repair_instruction?: string;
  next_instruction: string;
}

export interface ClosedLoopRestoreResult {
  success: boolean;
  workflow_id?: string | null;
  snapshot_path: string;
  ecode_dir: string;
  restored_count: number;
  restored_files: string[];
  deleted_count?: number;
  deleted_files?: string[];
  logs: ClosedLoopStageLog[];
}

function makeWorkflowId(): string {
  const stamp = new Date()
    .toISOString()
    .replace(/[-:TZ.]/g, "")
    .slice(0, 14);
  const random = globalThis.crypto?.randomUUID?.().slice(0, 8)
    ?? Math.random().toString(36).slice(2, 10);
  return `cl_${stamp}_${random}`;
}

function trimOutput(text: string | null | undefined, maxChars = 4_000): string {
  if (!text) return "";
  if (text.length <= maxChars) return text;
  const head = text.slice(0, Math.floor(maxChars * 0.42));
  const tail = text.slice(-Math.floor(maxChars * 0.58));
  return `${head}\n... [truncated ${text.length - maxChars} chars] ...\n${tail}`;
}

function uniqueStrings(items: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const value = item?.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function normalizeWinPath(path: string): string {
  return path.replace(/\//g, "\\");
}

function joinPath(dir: string, name: string): string {
  return `${normalizeWinPath(dir).replace(/[\\]+$/, "")}\\${name.replace(/^[\\]+/, "")}`;
}

function basename(path: string): string {
  return normalizeWinPath(path).split("\\").pop()?.trim() || "";
}

function fileStem(path: string, fallback = "project"): string {
  const name = basename(path) || fallback;
  const stem = name.replace(/\.[^.]+$/, "").trim();
  return stem || fallback;
}

function sanitizeFileName(name: string, fallback = "project"): string {
  const clean = name
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/g, "");
  return clean || fallback;
}

function looksLikeEFile(path: string | null | undefined): boolean {
  return Boolean(path && /\.e$/i.test(path.trim()));
}

function configuredGenerateDir(): string | null {
  return useSettingsStore.getState().easyLanguageGenerateDir?.trim() || null;
}

function configuredCompileDir(): string | null {
  return useSettingsStore.getState().easyLanguageCompileDir?.trim() || null;
}

function makeExportDir(sourcePath: string, workflowId: string): string | null {
  const dir = configuredGenerateDir();
  if (!dir) return null;
  const stem = sanitizeFileName(fileStem(sourcePath, "project"), "project");
  return joinPath(dir, `${stem}-${workflowId}.ecode`);
}

function workflowRoot(ecodeDir: string): string {
  return joinPath(ecodeDir, ".eagent\\closed-loop");
}

function artifactRoot(ecodeDir: string): string {
  return joinPath(ecodeDir, ".eagent\\artifacts");
}

function snapshotPathFor(ecodeDir: string, workflowId: string): string {
  return joinPath(workflowRoot(ecodeDir), `${workflowId}.snapshot.json`);
}

function statePathFor(ecodeDir: string, workflowId: string): string {
  return joinPath(workflowRoot(ecodeDir), `${workflowId}.state.json`);
}

function buildReportPathFor(ecodeDir: string, workflowId: string): string {
  return joinPath(workflowRoot(ecodeDir), `${workflowId}.build-report.json`);
}

function generatedSourcePathFor(
  ecodeDir: string,
  workflowId: string,
  sourceHint: string | null | undefined,
): string {
  if (looksLikeEFile(sourceHint)) return normalizeWinPath(sourceHint!.trim());
  const explicitDir = configuredGenerateDir();
  const baseDir = explicitDir || artifactRoot(ecodeDir);
  const stem = sanitizeFileName(fileStem(sourceHint || ecodeDir, "project"), "project");
  return joinPath(baseDir, `${stem}-${workflowId}.e`);
}

function compiledExePathFor(
  ecodeDir: string,
  workflowId: string,
  sourceHint: string | null | undefined,
): string {
  const explicitDir = configuredCompileDir();
  const baseDir = explicitDir || artifactRoot(ecodeDir);
  const stem = sanitizeFileName(fileStem(sourceHint || ecodeDir, "project"), "project");
  return joinPath(baseDir, `${stem}-${workflowId}.exe`);
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function makeDiffPreview(before: string, after: string): {
  addedLines: number;
  removedLines: number;
  preview: string;
} {
  const a = normalizeNewlines(before).split("\n");
  const b = normalizeNewlines(after).split("\n");

  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;

  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const removed = a.slice(prefix, a.length - suffix);
  const added = b.slice(prefix, b.length - suffix);
  const startLine = prefix + 1;
  const previewLines = [
    `@@ line ${startLine} @@`,
    ...removed.slice(0, 8).map((line) => `- ${line}`),
    ...added.slice(0, 8).map((line) => `+ ${line}`),
  ];
  if (removed.length > 8 || added.length > 8) {
    previewLines.push("... diff preview truncated ...");
  }

  return {
    // added/removed are the exact changed-line slices between the common
    // prefix and suffix, so their lengths are the real +/- line counts.
    addedLines: added.length,
    removedLines: removed.length,
    preview: trimOutput(previewLines.join("\n"), 3_000),
  };
}

async function readTextFile(filePath: string, maxChars: number, signal?: AbortSignal): Promise<ReadFileResult> {
  return invokeTask<ReadFileResult>("read_text_file_for_agent", {
    filePath,
    maxChars,
  }, signal);
}

async function writeTextFile(
  filePath: string,
  content: string,
  encoding: "gbk" | "utf-8" = "utf-8",
  signal?: AbortSignal,
): Promise<WriteTextResult> {
  let expectedHash: string | null = null;
  try {
    const current = await readTextFile(filePath, 1, signal);
    if (!current.code_hash) throw new Error("workflow_state_hash_missing");
    expectedHash = current.code_hash;
  } catch (error) {
    if (!/not_found:/.test(String(error))) throw error;
  }
  return invokeTask<WriteTextResult>("write_text_file", {
    filePath,
    content,
    encoding,
    expectedHash,
  }, signal);
}

async function runStage<T>(
  logs: ClosedLoopStageLog[],
  stage: string,
  summary: string,
  onStatus: ((status: string) => void) | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const startedAt = Date.now();
  onStatus?.(summary);
  try {
    const detail = await fn();
    logs.push({
      stage,
      ok: true,
      startedAt,
      endedAt: Date.now(),
      summary,
      detail: compactStageDetail(detail),
    });
    return detail;
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    logs.push({
      stage,
      ok: false,
      startedAt,
      endedAt: Date.now(),
      summary,
      error,
    });
    throw err;
  }
}

function compactStageDetail(detail: unknown): unknown {
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) return detail;
  const raw = detail as Record<string, unknown>;
  const compact: Record<string, unknown> = { ...raw };
  const snapshot = compact.snapshot;
  if (snapshot && typeof snapshot === "object" && !Array.isArray(snapshot)) {
    const item = snapshot as Record<string, unknown>;
    compact.snapshot = {
      id: item.id,
      workflowId: item.workflowId,
      ecodeDir: item.ecodeDir,
      sourceFileCount: item.sourceFileCount,
      capturedFileCount: item.capturedFileCount,
      complete: item.complete,
    };
  }
  for (const key of ["stdout", "stderr", "output", "content"]) {
    if (typeof compact[key] === "string") compact[key] = trimOutput(compact[key] as string, 1_200);
  }
  if (Array.isArray(compact.files)) {
    compact.files = compact.files.slice(0, 20).map(compactSourceLikeObject);
  }
  if (Array.isArray(compact.source_files) && compact.source_files.length > 12) {
    compact.source_files = compact.source_files.slice(0, 12).map(compactSourceLikeObject);
  } else if (Array.isArray(compact.source_files)) {
    compact.source_files = compact.source_files.map(compactSourceLikeObject);
  }
  if (Array.isArray(compact.findings) && compact.findings.length > 12) {
    compact.findings = compact.findings.slice(0, 12);
  }
  if (Array.isArray(compact.duplicate_groups) && compact.duplicate_groups.length > 6) {
    compact.duplicate_groups = compact.duplicate_groups.slice(0, 6);
  }
  return compact;
}

function compactSourceLikeObject(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const raw = value as Record<string, unknown>;
  return {
    path: raw.path,
    relative_path: raw.relative_path ?? raw.relativePath,
    kind: raw.kind,
    chars: raw.chars,
    lines: raw.lines,
    assembly: raw.assembly,
    subprogram_count: Array.isArray(raw.subprograms) ? raw.subprograms.length : undefined,
    snippet_count: Array.isArray(raw.snippets) ? raw.snippets.length : undefined,
  };
}

interface NativeSnapshot {
  version: number; workflow_id: string; project_dir: string; root_hash: string;
  file_count: number; total_bytes: number; complete: boolean;
  files: Array<{relative_path: string; absolute_path: string; bytes: number; hash: string}>;
}
interface NativeSnapshotChange {
  path: string; relative_path: string; change_kind: string;
  before_hash: string | null; after_hash: string | null; before_bytes: number; after_bytes: number;
  before_text: string | null; after_text: string | null;
}
function identityPath(path: string): string {
  let value = path.trim().replace(/\\/g, "/");
  if (/^\/\/\?\/UNC\//i.test(value)) value = "//" + value.slice(8);
  else value = value.replace(/^\/\/\?\//, "");
  const drive = /^[a-z]:\//i.test(value);
  if (!drive && !value.startsWith("//") && !value.startsWith("/")) throw new Error("project_identity_requires_absolute_path");
  const prefix = drive ? value.slice(0, 3) : value.startsWith("//") ? "//" : "/";
  value = value.slice(prefix.length);
  const parts: string[] = [];
  for (const part of value.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") { if (!parts.length) throw new Error("project_identity_path_escape"); parts.pop(); } else parts.push(part);
  }
  return (prefix + parts.join("/")).replace(/\/$/, "").toLowerCase();
}
function sameIdentityPath(a: string, b: string): boolean { return identityPath(a) === identityPath(b); }
function checkWorkflowId(id: string): void { if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new Error("workflow_id_invalid"); }
function snapshotFromNative(raw: NativeSnapshot, workflowId: string, ecodeDir: string): ClosedLoopSnapshot {
  if (raw.version !== 1 || !raw.complete || raw.workflow_id !== workflowId || !sameIdentityPath(raw.project_dir, ecodeDir)
      || raw.file_count !== raw.files.length) throw new Error("snapshot_identity_or_completeness_mismatch");
  return { id: `${workflowId}_snapshot`, workflowId, ecodeDir: raw.project_dir, goal: "", createdAt: 0,
    sourceFileCount: raw.file_count, capturedFileCount: raw.file_count, complete: true, rootHash: raw.root_hash,
    files: raw.files.map(file => ({path: file.absolute_path, relativePath: file.relative_path, bytes: file.bytes, hash: file.hash})) };
}
async function createSnapshot(input: {signal?: AbortSignal; workflowId: string; goal: string; ecodeDir: string; sourcePath?: string | null; projectMap: ECodeProjectMapResult}): Promise<{snapshot: ClosedLoopSnapshot; snapshotPath: string}> {
  checkWorkflowId(input.workflowId);
  const path = snapshotPathFor(input.ecodeDir, input.workflowId);
  const raw = await invokeTask<NativeSnapshot>("snapshot_project", {request: {projectDir: input.ecodeDir, snapshotPath: path, workflowId: input.workflowId}}, input.signal);
  const created = snapshotFromNative(raw, input.workflowId, input.ecodeDir);
  const persisted = await readSnapshot(path, input.workflowId, input.ecodeDir, input.signal);
  if (persisted.rootHash !== created.rootHash || persisted.capturedFileCount !== created.capturedFileCount) {
    throw new Error("snapshot_readback_mismatch");
  }
  return {snapshot: {...persisted, goal: input.goal, sourcePath: input.sourcePath ?? null, createdAt: Date.now()}, snapshotPath: path};
}
async function readSnapshot(path: string, workflowId: string, ecodeDir: string, signal?: AbortSignal): Promise<ClosedLoopSnapshot> {
  const raw = await invokeTask<NativeSnapshot>("read_project_snapshot", {request: {projectDir: ecodeDir, snapshotPath: path, workflowId}}, signal);
  return snapshotFromNative(raw, workflowId, ecodeDir);
}
async function writeWorkflowState(state: ClosedLoopWorkflowState, signal?: AbortSignal): Promise<string> {
  await writeTextFile(state.statePath, JSON.stringify(state, null, 2), "utf-8", signal); return state.statePath;
}
async function readWorkflowState(path: string, signal?: AbortSignal): Promise<ClosedLoopWorkflowState> {
  const read = await readTextFile(path, SNAPSHOT_READ_MAX_CHARS, signal);
  if (read.truncated) throw new Error(`workflow_state_truncated:${path}`);
  const state = JSON.parse(read.content) as ClosedLoopWorkflowState;
  if (!state || typeof state.workflowId !== "string" || typeof state.ecodeDir !== "string" || typeof state.snapshotPath !== "string" || typeof state.statePath !== "string" || !Array.isArray(state.modulePaths)) throw new Error(`workflow_state_invalid:${path}`);
  checkWorkflowId(state.workflowId);
  if (!sameIdentityPath(path, state.statePath) || !sameIdentityPath(state.statePath, statePathFor(state.ecodeDir, state.workflowId))
      || !sameIdentityPath(state.snapshotPath, snapshotPathFor(state.ecodeDir, state.workflowId))) throw new Error("workflow_state_path_mismatch");
  return state;
}
async function maybeReadWorkflowState(input: {workflowStatePath?: string | null; ecodeDir?: string | null; workflowId?: string | null}, signal?: AbortSignal): Promise<ClosedLoopWorkflowState | null> {
  const explicit = input.workflowStatePath?.trim();
  if (input.workflowId) checkWorkflowId(input.workflowId);
  const path = explicit || (input.ecodeDir && input.workflowId ? statePathFor(input.ecodeDir, input.workflowId) : null);
  if (!path) return null;
  try { return await readWorkflowState(path, signal); } catch (error) {
    if (!explicit && /not_found:/.test(String(error))) return null;
    throw error;
  }
}
async function resolveWorkflowIdentity(input: ClosedLoopFinishInput | ClosedLoopRestoreInput) {
  const state = await maybeReadWorkflowState(input, input.signal);
  if (state && ((input.workflowId && input.workflowId !== state.workflowId) || (input.ecodeDir && !sameIdentityPath(input.ecodeDir, state.ecodeDir))
      || (input.snapshotPath && !sameIdentityPath(input.snapshotPath, state.snapshotPath)))) throw new Error("workflow_input_state_identity_mismatch");
  const workflowId = input.workflowId?.trim() || state?.workflowId;
  const ecodeDir = input.ecodeDir?.trim() || state?.ecodeDir;
  if (!workflowId || !ecodeDir) throw new Error("workflow_identity_required: provide state or workflowId + ecodeDir");
  checkWorkflowId(workflowId);
  const snapshotPath = input.snapshotPath?.trim() || state?.snapshotPath || snapshotPathFor(ecodeDir, workflowId);
  if (!sameIdentityPath(snapshotPath, snapshotPathFor(ecodeDir, workflowId))) throw new Error("snapshot_path_identity_mismatch");
  return {state, workflowId, ecodeDir, snapshotPath};
}

async function buildECodeProjectForWorkflow(input: {
  signal?: AbortSignal;
  workflowId: string;
  ecodeDir: string;
  modulePaths: string[];
  staticLink: boolean;
  sourceOutputPath?: string | null;
  exeOutputPath?: string | null;
  sourceHint?: string | null;
}): Promise<ECodeProjectBuildResult> {
  const sourceOutputPath =
    input.sourceOutputPath?.trim()
    || generatedSourcePathFor(input.ecodeDir, input.workflowId, input.sourceHint);
  const generated = await invokeTask<ECodeProjectResult>("generate_efile_from_ecode", {
    ecodeDir: input.ecodeDir,
    outputPath: sourceOutputPath,
  }, input.signal);

  if (!generated.success || !generated.output_path) {
    return {
      success: false,
      ecode_dir: input.ecodeDir,
      diagnostics: [],
      stage: "ecode_to_efile",
      source_path: generated.output_path,
      output_path: null,
      generated: {
        success: generated.success,
        output_path: generated.output_path,
        stdout: trimOutput(generated.stdout, 2_000),
        stderr: trimOutput(generated.stderr, 4_000),
      },
      compiled: null,
      module_paths_used: input.modulePaths,
      stdout: trimOutput(generated.stdout, 2_500),
      stderr: trimOutput(generated.stderr, 4_500),
    };
  }

  const exeOutputPath =
    input.exeOutputPath?.trim()
    || compiledExePathFor(input.ecodeDir, input.workflowId, generated.output_path);

  const compiled = await invokeTask<CompileResult>("compile_efile", {
    sourcePath: generated.output_path,
    outputPath: exeOutputPath,
    staticLink: input.staticLink,
    modulePaths: input.modulePaths.length > 0 ? input.modulePaths : null,
  }, input.signal);

  return {
    success: compiled.success,
    ecode_dir: input.ecodeDir,
    diagnostics: compiled.diagnostics ?? [],
    stage: compiled.success ? "done" : "ecl_compile",
    source_path: generated.output_path,
    output_path: compiled.output_path,
    generated: {
      success: generated.success,
      output_path: generated.output_path,
      stdout: trimOutput(generated.stdout, 1_500),
      stderr: trimOutput(generated.stderr, 1_500),
    },
    compiled: {
      success: compiled.success,
      source_path: compiled.source_path ?? generated.output_path,
      output_path: compiled.output_path,
      input_sha256: compiled.input_sha256,
      output_sha256: compiled.output_sha256,
      diagnostics: compiled.diagnostics ?? [],
      stdout: trimOutput(compiled.stdout, 2_500),
      stderr: trimOutput(compiled.stderr, 5_000),
    },
    module_paths_used: input.modulePaths,
    stdout: trimOutput([generated.stdout, compiled.stdout].filter(Boolean).join("\n\n"), 3_500),
    stderr: trimOutput([generated.stderr, compiled.stderr].filter(Boolean).join("\n\n"), 5_500),
  };
}

function baselineFromBuild(input: {
  sourcePath?: string | null;
  ecodeDir: string;
  build: ECodeProjectBuildResult;
  exported?: ECodeProjectResult | null;
}): ECodeBaselineBuildResult {
  return {
    success: input.build.success,
    diagnostics: input.build.diagnostics ?? [],
    source_path: input.sourcePath || input.ecodeDir,
    ecode_dir: input.ecodeDir,
    output_path: input.build.output_path,
    stage: input.build.stage,
    exported: input.exported
      ? {
          success: input.exported.success,
          ecode_dir: input.exported.ecode_dir,
          stdout: trimOutput(input.exported.stdout, 1_000),
          stderr: trimOutput(input.exported.stderr, 1_000),
        }
      : null,
    generated: input.build.generated,
    compiled: input.build.compiled,
    module_paths_used: input.build.module_paths_used,
    stdout: input.build.stdout,
    stderr: input.build.stderr,
    note: input.build.success
      ? "Baseline passed: exported text project can be regenerated and compiled before any AI edit."
      : "Baseline failed before AI edits. Fix toolchain/module/environment issues first, otherwise later compile failures cannot be attributed to AI changes.",
  };
}

function recommendedReadsFrom(
  map: ECodeProjectMapResult | undefined,
  analysis: ECodeProjectAnalysisResult | undefined,
  context: ECodeContextPackResult | undefined,
): string[] {
  return uniqueStrings([
    ...(context?.recommended_full_reads ?? []),
    ...(analysis?.recommended_next_reads ?? []),
    ...(map?.recommended_read_order ?? []),
  ]).slice(0, 16);
}

function formatCompilerDiagnostics(diagnostics: EclDiagnostic[] = []): string {
  if (!diagnostics.length) return "";
  const details = diagnostics.slice(0, 12).map(diagnostic => JSON.stringify(diagnostic));
  return `ecl diagnostics with compiler-reported coordinates\n${trimOutput(details.join("\n"), 4_000)}`;
}

function makeStartInstruction(result: {
  ready: boolean;
  snapshotComplete: boolean;
  recommendedReads: string[];
  baseline?: ECodeBaselineBuildResult | null;
}): string {
  if (!result.ready) {
    return [
      "STOP before editing source.",
      "The original project baseline did not compile/regenerate successfully.",
      "Ask the user to provide missing .ec modules or fix the EasyLanguage/ecl environment, then run start_project_closed_loop again.",
      formatCompilerDiagnostics(result.baseline?.diagnostics),
      result.baseline?.stderr ? `Key stderr:\n${trimOutput(result.baseline.stderr, 1_200)}` : "",
    ].filter(Boolean).join("\n");
  }
  const reads = result.recommendedReads
    .slice(0, 8)
    .map((path, index) => `${index + 1}. ${path}`)
    .join("\n");
  const baselineNote = result.baseline && !result.baseline.success
    ? "The unmodified project failed its baseline ECL compile. This is pre-existing evidence. Continue only with the requested compile repair, keep the original diagnostics separate from new failures, and do not report the project as building until a later finish_project_closed_loop succeeds."
    : "";
  return [
    "Closed-loop project workspace is ready.",
    baselineNote,
    result.snapshotComplete
      ? "A complete rollback snapshot has been captured."
      : "Snapshot is partial because the project has more files than the current map returned; only edit files included in recommended reads/snapshot.",
    "Next: read the relevant src/*.txt source and src/*.xml windows, edit with apply_search_replace/save_text_file, then call finish_project_closed_loop. Preserve project/_meta.json and all hidden native files; IDs and bindings are maintained by the backend.",
    reads ? `Recommended reads:\n${reads}` : "",
  ].filter(Boolean).join("\n");
}

function makeRepairInstruction(build: ECodeProjectBuildResult, changedFiles: ClosedLoopChangedFile[]): string {
  const changed = changedFiles
    .slice(0, 8)
    .map((file) => `- ${file.relativePath || file.path} (+${file.addedLines}/-${file.removedLines})`)
    .join("\n");
  if (build.success) {
    return "Build passed. Summarize changed files and provide artifact paths to the user.";
  }
  if (build.stage === "ecode_to_efile") {
    return [
      "Regenerating .e with e-packager failed. Read stderr and fix the relevant src/*.txt source or src/*.xml window. Legacy e2txt projects must be re-exported from the original .e before building.",
      "Priority checks: variable declaration lines must not contain default values; EasyLanguage control blocks must use real paired syntax; do not rewrite GUI structure into a single file.",
      changed ? `Changed files:\n${changed}` : "No changed file was detected against the snapshot.",
      build.stderr ? `stderr:\n${trimOutput(build.stderr, 1_800)}` : "",
    ].filter(Boolean).join("\n");
  }
  return [
    "ecl compile failed. Use diagnostics and the original compiler output to locate missing modules/support libraries or syntax errors, then read and patch the corresponding src/*.txt source or src/*.xml window and call finish_project_closed_loop again. Confirm the exported source location by its assembly/subprogram before applying a compiler line number.",
    formatCompilerDiagnostics(build.diagnostics),
    changed ? `Changed files:\n${changed}` : "No changed file was detected against the snapshot.",
    build.stderr ? `stderr:\n${trimOutput(build.stderr, 2_200)}` : "",
  ].filter(Boolean).join("\n");
}

// ---------------------------------------------------------------------------
// EL pre-flight: cheap control-structure pairing check on edited src/*.txt (or legacy .e.txt) files,
// run before the expensive regenerate + ecl compile. ecl would reject these
// too, but at the cost of a binary round-trip; catching them here is instant
// and gives line-precise Chinese-keyword diagnostics instead of raw stderr.
// ---------------------------------------------------------------------------

function preflightChangedFiles(
  changedFiles: ClosedLoopChangedFile[],
  currentContentByPath: Map<string, string>,
): ClosedLoopPreflightFinding[] {
  const findings: ClosedLoopPreflightFinding[] = [];
  for (const file of changedFiles) {
    if (!isECodeTextSourcePath(file.relativePath || file.path)) continue;
    const content = currentContentByPath.get(file.path);
    if (content === undefined) continue;
    for (const diag of findEplSourceDiagnostics(content)) {
      // Only hard control-structure errors gate the build; repeated-executable
      // warnings are advisory and must not block a legitimate compile.
      if (diag.severity !== "error" || diag.kind !== "control_structure") continue;
      findings.push({
        relativePath: file.relativePath,
        path: file.path,
        line: diag.line,
        message: diag.message,
        source: diag.source,
      });
    }
  }
  return findings;
}

function makePreflightRepairInstruction(findings: ClosedLoopPreflightFinding[]): string {
  const lines = findings
    .slice(0, 10)
    .map((f) => `- ${f.relativePath || f.path} 第 ${f.line} 行：${f.message}${f.source ? `\n  源码：${f.source}` : ""}`)
    .join("\n");
  return [
    "跳过回编/编译：修改后的易语言文本源码存在控制结构配对错误，ecl 必然会拒绝。",
    "请先修复下列配对问题（如果/如果结束、计次循环首/计次循环尾 等必须成对且类型匹配），再调用 finish_project_closed_loop。",
    lines,
    "提醒：不要把控制结构开始语句拼成结束语句；结束语句必须来自真实配对表。",
  ].filter(Boolean).join("\n");
}

async function computeChangedFiles(snapshotPath: string, workflowId: string, ecodeDir: string, signal?: AbortSignal): Promise<{snapshot: ClosedLoopSnapshot; changedFiles: ClosedLoopChangedFile[]; currentContentByPath: Map<string, string>}> {
  const raw = await invokeTask<{snapshot: NativeSnapshot; changes: NativeSnapshotChange[]}>("diff_project_snapshot", {request: {projectDir: ecodeDir, snapshotPath, workflowId}}, signal);
  const snapshot = snapshotFromNative(raw.snapshot, workflowId, ecodeDir);
  const currentContentByPath = new Map<string, string>();
  const changedFiles = raw.changes.map(file => {
    const backendOnly = isECodeBackendPath(file.relative_path);
    if (!backendOnly && file.after_text !== null) currentContentByPath.set(file.path, file.after_text);
    const diff = !backendOnly && (file.before_text !== null || file.after_text !== null)
      ? makeDiffPreview(file.before_text ?? "", file.after_text ?? "")
      : {addedLines: 0, removedLines: 0, preview: `${file.change_kind}: byte-level change (${file.before_bytes} -> ${file.after_bytes})`};
    return {path: file.path, relativePath: file.relative_path, beforeHash: file.before_hash ?? "missing", afterHash: file.after_hash ?? "missing",
      beforeBytes: file.before_bytes, afterBytes: file.after_bytes, ...diff};
  });
  return {snapshot, changedFiles, currentContentByPath};
}

export async function startProjectClosedLoopWorkflow(
  input: ClosedLoopWorkflowInput,
  deps: ClosedLoopWorkflowDeps,
): Promise<ClosedLoopStartResult> {
  const stage = workflowStages(input.signal);
  const logs: ClosedLoopStageLog[] = [];
  const workflowId = makeWorkflowId();
  const goal = input.goal.trim();
  const includeModules = input.includeModules ?? false;
  const maxFiles = input.maxFiles === null
    ? null
    : Math.max(1, Math.min(input.maxFiles ?? DEFAULT_WORKFLOW_MAX_FILES, DEFAULT_WORKFLOW_MAX_FILES));
  const staticLink = input.staticLink ?? true;
  const modulePaths = uniqueStrings(input.modulePaths ?? []);
  const sourcePath = input.targetPath?.trim() || null;
  let ecodeDir = input.ecodeDir?.trim() || null;
  let parse: ParseResult | null = null;
  let exported: ECodeProjectResult | null = null;

  if (!goal) throw new Error("Missing closed-loop goal.");
  if (!sourcePath && !ecodeDir) throw new Error("Provide targetPath (.e) or ecodeDir.");
  if (sourcePath && ecodeDir) throw new Error("ambiguous_project_identity: provide targetPath or ecodeDir, not both");
  if (sourcePath && !looksLikeEFile(sourcePath)) throw new Error("target_path_must_be_efile");

  try {
    if (sourcePath && looksLikeEFile(sourcePath)) {
      parse = await stage(logs, "parse_efile", "Parsing original .e metadata", input.onStatus, () =>
        invokeTask<ParseResult>("parse_efile", { filePath: sourcePath }, input.signal));
    }

    if (!ecodeDir) {
      if (!sourcePath) throw new Error("Missing targetPath for ecode export.");
      exported = await stage(logs, "export_efile_to_ecode", "Exporting .e to editable ecode project", input.onStatus, () =>
        invokeTask<ECodeProjectResult>("export_efile_to_ecode", {
          sourcePath,
          outputDir: makeExportDir(sourcePath, workflowId),
        }, input.signal));
      if (!exported.success || !exported.ecode_dir) {
        return {
          success: false,
          ready_for_edit: false,
          workflow_id: workflowId,
          source_path: sourcePath,
          ecode_dir: exported.ecode_dir,
          logs,
          parse,
          baseline: null,
          recommended_reads: [],
          next_instruction: `Export failed. Fix e-packager/toolchain first.\n${trimOutput(exported.stderr || exported.stdout, 1_800)}`,
        };
      }
      ecodeDir = exported.ecode_dir;
    }

    let baseline: ECodeBaselineBuildResult | null = null;
    if (input.runBaseline ?? true) {
      const baselineBuild = await stage(
        logs,
        "baseline_build",
        "Running unmodified baseline regenerate + compile",
        input.onStatus,
        () => buildECodeProjectForWorkflow({
          workflowId: `${workflowId}_baseline`,
          ecodeDir: ecodeDir!,
          modulePaths,
          staticLink,
          sourceOutputPath: null,
          exeOutputPath: null,
          sourceHint: sourcePath || ecodeDir,
          signal: input.signal,
        }),
      );
      baseline = baselineFromBuild({
        sourcePath,
        ecodeDir,
        build: baselineBuild,
        exported,
      });
    }

    // Single project scan, after baseline normalization: the pre-baseline map
    // was only ever used as a fallback for this call, so the same project was
    // read twice for nothing.
    const projectMap = await stage(
      logs,
      "summarize_ecode_project",
      "Building project map",
      input.onStatus,
      () => invokeTask<ECodeProjectMapResult>("summarize_ecode_project_for_agent", {
        ecodeDir,
        includeModules,
        maxFiles,
      }, input.signal),
    );

    // Static analysis and the focused context pack scan the same tree but are
    // independent of each other — run them concurrently.
    const [analysis, contextPack] = await Promise.all([
      stage(
        logs,
        "analyze_ecode_project",
        "Running static project analysis",
        input.onStatus,
        () => deps.analyzeProject(ecodeDir!, includeModules, maxFiles, input.signal),
      ),
      stage(
        logs,
        "inspect_ecode_context",
        "Building focused context package",
        input.onStatus,
        () => deps.buildContextPack(ecodeDir!, goal, includeModules, maxFiles, 16, input.signal, maxFiles),
      ),
    ]);

    const { snapshot, snapshotPath } = await stage(
      logs,
      "snapshot",
      "Capturing rollback snapshot",
      input.onStatus,
      () => createSnapshot({
        signal: input.signal,
        workflowId,
        goal,
        ecodeDir: ecodeDir!,
        sourcePath,
        projectMap,
      }),
    );

    const statePath = statePathFor(ecodeDir!, workflowId);
    const state: ClosedLoopWorkflowState = {
      workflowId,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      goal,
      sourcePath,
      ecodeDir: ecodeDir!,
      snapshotPath,
      statePath,
      modulePaths,
      staticLink,
      includeModules,
      maxFiles,
      projectMap,
      analysis,
      contextPack,
      baseline,
    };
    await stage(logs, "write_workflow_state", "Writing closed-loop workflow state", input.onStatus, () =>
      writeWorkflowState(state, input.signal));

    const canRepairCompileFailure = input.continueOnBaselineFailure === true
      && baseline?.success === false
      && baseline.stage === "ecl_compile";
    const readyForEdit = baseline ? baseline.success || canRepairCompileFailure : true;
    const recommendedReads = recommendedReadsFrom(projectMap, analysis, contextPack);

    return {
      success: readyForEdit,
      ready_for_edit: readyForEdit,
      workflow_id: workflowId,
      source_path: sourcePath,
      ecode_dir: ecodeDir,
      snapshot_path: snapshotPath,
      workflow_state_path: statePath,
      logs,
      parse,
      project_map: projectMap,
      analysis,
      context_pack: contextPack,
      baseline,
      recommended_reads: recommendedReads,
      next_instruction: makeStartInstruction({
        ready: readyForEdit,
        snapshotComplete: snapshot.complete,
        recommendedReads,
        baseline,
      }),
    };
  } catch (err) {
    return {
      success: false,
      ready_for_edit: false,
      workflow_id: workflowId,
      source_path: sourcePath,
      ecode_dir: ecodeDir,
      logs,
      parse,
      baseline: null,
      recommended_reads: [],
      next_instruction: `Closed-loop start failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export async function finishProjectClosedLoopWorkflow(
  input: ClosedLoopFinishInput,
): Promise<ClosedLoopFinishResult> {
  const stage = workflowStages(input.signal);
  const logs: ClosedLoopStageLog[] = [];
  const {state, workflowId, ecodeDir, snapshotPath} = await resolveWorkflowIdentity(input);
  const modulePaths = uniqueStrings([...(state?.modulePaths ?? []), ...(input.modulePaths ?? [])]);
  const staticLink = input.staticLink ?? state?.staticLink ?? true;

  const { changedFiles, currentContentByPath } = await stage(
    logs,
    "diff_from_snapshot",
    "Computing source diff against snapshot",
    input.onStatus,
    () => computeChangedFiles(snapshotPath, workflowId, ecodeDir, input.signal),
  );

  // EL pre-flight: reject obvious control-structure pairing errors before the
  // expensive regenerate + ecl compile. Only hard errors gate; warnings pass.
  const preflightFindings = preflightChangedFiles(changedFiles, currentContentByPath);
  stage(logs, "el_preflight", "Validating EL control-structure pairing", input.onStatus, async () => ({
    changed: changedFiles.length,
    findings: preflightFindings.length,
  })).catch(() => {});
  if (preflightFindings.length > 0) {
    const repairInstruction = makePreflightRepairInstruction(preflightFindings);
    const reportPath = buildReportPathFor(ecodeDir, workflowId);
    await writeTextFile(
      reportPath,
      JSON.stringify({ workflowId, ecodeDir, snapshotPath, changedFiles, preflightFindings, repairInstruction }, null, 2),
      "utf-8",
      input.signal,
    ).catch(() => {});
    return {
      success: false,
      workflow_id: workflowId,
      ecode_dir: ecodeDir,
      snapshot_path: snapshotPath,
      workflow_state_path: state?.statePath ?? statePathFor(ecodeDir, workflowId),
      build_report_path: reportPath,
      stage: "preflight",
      source_path: state?.sourcePath ?? null,
      output_path: null,
      logs,
      build: null,
      changed_files: changedFiles,
      preflight_findings: preflightFindings,
      repair_instruction: repairInstruction,
      next_instruction:
        "EL 预检发现控制结构配对错误，已跳过回编/编译。请按 repair_instruction 修复对应 src/*.txt 源码的配对问题后再次调用 finish_project_closed_loop。",
    };
  }

  const proposed = input.sourceOutputPath?.trim() || generatedSourcePathFor(ecodeDir, workflowId, state?.sourcePath || ecodeDir);
  const sourceOutputPath = input.chooseOutput ? await input.chooseOutput(ecodeDir, proposed) : proposed;
  const build = await stage(
    logs,
    "build_ecode_project",
    "Regenerating .e and compiling executable",
    input.onStatus,
    () => buildECodeProjectForWorkflow({
      workflowId,
      ecodeDir,
      modulePaths,
      staticLink,
      sourceOutputPath,
      exeOutputPath: input.exeOutputPath ?? null,
      sourceHint: state?.sourcePath || ecodeDir,
      signal: input.signal,
    }),
  );

  const reportPath = buildReportPathFor(ecodeDir, workflowId);
  const repairInstruction = makeRepairInstruction(build, changedFiles);
  const resultWithoutLogs = {
    workflowId,
    ecodeDir,
    snapshotPath,
    changedFiles,
    build,
    repairInstruction,
  };
  await stage(logs, "write_build_report", "Writing build report", input.onStatus, () =>
    writeTextFile(reportPath, JSON.stringify(resultWithoutLogs, null, 2), "utf-8", input.signal));

  if (state) {
    await writeWorkflowState({
      ...state,
      updatedAt: Date.now(),
      buildReportPath: reportPath,
    }, input.signal);
  }

  return {
    success: build.success,
    workflow_id: workflowId,
    ecode_dir: ecodeDir,
    snapshot_path: snapshotPath,
    workflow_state_path: state?.statePath ?? statePathFor(ecodeDir, workflowId),
    build_report_path: reportPath,
    stage: build.stage,
    source_path: build.source_path,
    output_path: build.output_path,
    logs,
    build,
    changed_files: changedFiles,
    repair_instruction: repairInstruction,
    next_instruction: build.success
      ? "Closed-loop build passed. Return final answer with changed-file summary, .e path, .exe path, report path, and rollback snapshot path."
      : "Closed-loop build failed. Read repair_instruction/stderr, patch source, and call finish_project_closed_loop again. If the change is wrong, call restore_project_snapshot.",
  };
}

export async function restoreClosedLoopSnapshot(input: ClosedLoopRestoreInput): Promise<ClosedLoopRestoreResult> {
  const stage = workflowStages(input.signal); const logs: ClosedLoopStageLog[] = [];
  const {workflowId, ecodeDir, snapshotPath} = await resolveWorkflowIdentity(input);
  if (!Array.isArray(input.expectedCurrentHashes)) throw new Error("expected_current_hashes_required");
  const snapshot = await stage(logs, "read_snapshot", "Validating rollback snapshot identity", input.onStatus, () => readSnapshot(snapshotPath, workflowId, ecodeDir, input.signal));
  const restored = await stage(logs, "restore_files", "Restoring original bytes with explicit batch CAS", input.onStatus, () =>
    invokeTask<{restored_files: string[]; deleted_files: string[]; restored_count: number; deleted_count: number}>("restore_project_snapshot",
      {request: {projectDir: ecodeDir, snapshotPath, workflowId, expectedCurrentHashes: input.expectedCurrentHashes, allowCreateDeleted: input.allowCreateDeleted ?? false}}, input.signal));
  return {success: true, workflow_id: workflowId, snapshot_path: snapshotPath, ecode_dir: snapshot.ecodeDir, ...restored, logs};
}

function workflowStages(signal?: AbortSignal) {
  return async function<T>(...args: Parameters<typeof runStage<T>>): Promise<T> {
    throwIfAborted(signal);
    const result = await runStage(...args);
    throwIfAborted(signal);
    return result;
  };
}
