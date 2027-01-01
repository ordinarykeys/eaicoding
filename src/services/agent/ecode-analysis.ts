import { invokeTask, throwIfAborted } from "../tauri-task";
import { withAgentPermission } from "../permissions";
import { buildECodeProjectImpact, type ECodeProjectImpact } from "./ecode-impact";

export interface ECodeDeclaration { kind: string; name: string; signature: string; line: number; fields: string[]; scope: string | null; }
export interface ECodeProjectFile { path: string; relative_path: string; kind: string; bytes: number; status: string; error?: string | null; }
export interface ECodeProjectObject { path: string; relative_path: string; kind: string; content: unknown; [key: string]: unknown; }
export interface ECodeProjectCoverage { complete: boolean; enumeration_complete: boolean; scan_limit: number; scanned_file_count: number; indexed_source_file_count: number; returned_source_file_count: number; omitted_source_file_count: number; skipped_module_file_count: number; failed_paths: Array<{ path: string; operation: string; error: string }>; truncation_reasons: string[]; analysis_scan_limit?: number; analysis_scanned_file_count?: number; }
export interface ECodeSourceIndexEntry { path: string; relative_path: string; kind: string; bytes: number; assembly: string | null; subprogram_names: string[]; declaration_names: string[]; }
export interface ECodeSubprogramSummary { name: string; signature: string; line: number; line_count: number; locals: string[]; calls: string[]; parameters?: ECodeDeclaration[]; calls_note?: string; }
export interface ECodeSourceFileSummary { path: string; relative_path: string; kind: string; chars: number; lines: number; support_libraries: string[]; assembly: string | null; assembly_variables: string[]; subprograms: ECodeSubprogramSummary[]; declarations?: ECodeDeclaration[]; }
export interface ECodeProjectMapResult { success: boolean; ecode_dir: string; source_file_count: number; skipped_module_file_count: number; support_libraries: string[]; assemblies: string[]; entrypoints: string[]; recommended_read_order: string[]; source_files: ECodeSourceFileSummary[]; project_files?: ECodeProjectFile[]; source_index?: ECodeSourceIndexEntry[]; windows?: ECodeProjectObject[]; configurations?: ECodeProjectObject[]; module_references?: ECodeProjectObject[]; resources?: ECodeProjectFile[]; coverage?: ECodeProjectCoverage; calls_note?: string; summary: string; }
export interface ECodeAnalysisFinding { severity: "info" | "warning" | "risk"; kind: string; title: string; path: string; relative_path: string; line: number; evidence: string; suggestion: string; }
export interface ECodeDuplicateGroup { title: string; normalized_size: number; locations: Array<{ name: string; path: string; relative_path: string; line: number; line_count: number }>; shared_calls: string[]; suggestion: string; }
export interface ECodeAnalysisMetrics { source_file_count: number; analyzed_file_count: number; skipped_module_file_count: number; subprogram_count: number; hardcoded_url_count: number; insecure_http_url_count: number; selector_count: number; network_call_count: number; duplicate_group_count: number; empty_component_count: number; sensitive_field_count: number; findings_total: number; findings_omitted: number; }
export interface ECodeProjectAnalysisResult { success: boolean; ecode_dir: string; summary: string; project_map: ECodeProjectMapResult; metrics: ECodeAnalysisMetrics; findings: ECodeAnalysisFinding[]; impact: ECodeProjectImpact; duplicate_groups: ECodeDuplicateGroup[]; recommended_next_reads: string[]; note: string; coverage?: ECodeProjectCoverage; truncated?: boolean; findings_total?: number; findings_omitted?: number; }
export interface ECodeContextSnippet { path: string; relative_path: string; start_line: number; end_line: number; reason: string; content: string; }
export interface ECodeContextFile { path: string; relative_path: string; kind: string; chars: number; lines: number; support_libraries: string[]; assembly: string | null; assembly_variables: string[]; subprograms: ECodeSubprogramSummary[]; snippets: ECodeContextSnippet[]; declarations?: ECodeDeclaration[]; read_status?: "complete" | "partial" | "failed"; read_error?: string; unread_reason?: string; snippet_omitted_reason?: string; truncated?: boolean; }
export interface ECodeProjectContextSidecar { project_files?: ECodeProjectFile[]; source_index?: ECodeSourceIndexEntry[]; windows?: ECodeProjectObject[]; configurations?: ECodeProjectObject[]; module_references?: ECodeProjectObject[]; resources?: ECodeProjectFile[]; coverage?: ECodeProjectCoverage; calls_note?: string; }
export interface ECodeContextPackResult { success: boolean; ecode_dir: string; summary: string; metrics: ECodeAnalysisMetrics; files: ECodeContextFile[]; findings: ECodeAnalysisFinding[]; impact: ECodeProjectImpact; duplicate_groups: ECodeDuplicateGroup[]; recommended_full_reads: string[]; note: string; project_map?: ECodeProjectMapResult; project_context?: ECodeProjectContextSidecar; coverage?: ECodeProjectCoverage; truncated?: boolean; findings_total?: number; findings_omitted?: number; files_total?: number; files_omitted?: number; snippets_total?: number; snippets_omitted?: number; omitted_files?: Array<{ path: string; reason: string; focus_score: number }>; }
export interface ECodeReadFileResult { path: string; content: string; encoding: string; bytes: number; truncated: boolean; code_hash?: string; start_char?: number; returned_chars?: number; total_chars?: number; next_start_char?: number | null; start_line?: number; total_lines?: number; is_partial?: boolean; }

const MAX_SOURCE_CHARS = 8_000_000;
const ANALYSIS_READ_CHARS = MAX_SOURCE_CHARS;
const CONTEXT_READ_CHARS = 120_000;
const MAX_SCAN_FILES = 1_000;
const DEFAULT_ANALYSIS_FILE_LIMIT = 40;
const ANALYSIS_FINDING_LIMIT = 120;
const CONTEXT_FINDING_LIMIT = 40;

function compact(value: string, max = 260): string { return value.replace(/\s+/g, " ").trim().slice(0, max); }
function addFinding(findings: ECodeAnalysisFinding[], finding: ECodeAnalysisFinding): void { findings.push({ ...finding, evidence: compact(finding.evidence) }); }
function stripCommentPreserveStrings(line: string): string {
  let quote = "";
  let out = "";
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote === "double") { out += ch; if (ch === "\"" && line[i - 1] !== "\\") quote = ""; continue; }
    if (quote === "curly") { out += ch; if (ch === "”") quote = ""; continue; }
    if (ch === "\"") { quote = "double"; out += ch; continue; }
    if (ch === "“") { quote = "curly"; out += ch; continue; }
    if (ch === "'") break;
    out += ch;
  }
  return out;
}
function maskStringsAndComments(line: string): string {
  let quote = "";
  let out = "";
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote === "double") { if (ch === "\"" && line[i - 1] !== "\\") quote = ""; out += " "; continue; }
    if (quote === "curly") { if (ch === "”") quote = ""; out += " "; continue; }
    if (ch === "\"") { quote = "double"; out += " "; continue; }
    if (ch === "“") { quote = "curly"; out += " "; continue; }
    if (ch === "'") { out += " ".repeat(line.length - i); break; }
    out += ch;
  }
  return out;
}
function normalizeECodeBodyForDuplicate(body: string): string {
  return body.split(/\r?\n/).map(stripCommentPreserveStrings).map(line => line.trim()).filter(Boolean).join("\n").replace(/[ \t]+/g, " ").replace(/[，]+/g, ",").trim();
}
function extractSubprogramBody(content: string, subprogram: ECodeSubprogramSummary): string { const lines = content.replace(/\r\n/g, "\n").split("\n"); const start = Math.max(0, subprogram.line - 1); return lines.slice(start, Math.min(lines.length, start + Math.max(1, subprogram.line_count))).join("\n"); }
function commonCalls(items: ECodeSubprogramSummary[]): string[] { if (!items.length) return []; const sets = items.map(item => new Set(item.calls)); const first = sets[0]; return first ? [...first].filter(call => sets.slice(1).every(set => set.has(call))).slice(0, 12) : []; }
function uniquePathsFromFindings(findings: ECodeAnalysisFinding[], limit = 10): string[] { const out: string[] = []; for (const f of findings) { if (!out.includes(f.path)) out.push(f.path); if (out.length >= limit) break; } return out; }
function cjk(value: string): boolean { return /[\u3400-\u9fff]/u.test(value); }
export function tokenizeFocus(text: string): string[] {
  const lower = text.toLowerCase();
  const words = lower.split(/[^\p{L}\p{N}_]+/u).filter(item => [...item].length >= 2);
  const grams: string[] = [];
  for (const word of words) {
    if (cjk(word)) { const chars = [...word]; for (let size = 2; size <= 4; size += 1) for (let i = 0; i + size <= chars.length; i += 1) grams.push(chars.slice(i, i + size).join("")); }
    else grams.push(word);
  }
  return [...new Set([...words, ...grams])].filter(item => item.length >= 2).slice(0, 160);
}
function scoreECodeFileForFocus(file: ECodeSourceFileSummary, focusTokens: string[]): number {
  if (!focusTokens.length) return 0;
  const pathText = `${file.relative_path} ${file.path}`.toLowerCase();
  const names = file.subprograms.flatMap(item => [item.name, item.signature, ...item.calls]).join(" ").toLowerCase();
  const haystack = [pathText, file.kind, file.assembly ?? "", ...file.support_libraries, names].join(" ").toLowerCase();
  return focusTokens.reduce((score, token) => { const exact = names.split(/\s+/).some(name => name === token) ? 30 : 0; const path = pathText.includes(token) ? 24 : 0; return score + exact + path + (haystack.includes(token) ? Math.min(12, [...token].length) : 0); }, 0);
}
function focusScore(value: string, tokens: string[]): number {
  const text = value.toLowerCase(); return tokens.reduce((score, token) => score + (text.includes(token) ? [...token].length : 0), 0);
}
function bestFocusLine(file: ECodeSourceFileSummary, content: string, tokens: string[], fallback: number): number {
  if (!tokens.length) return fallback;
  const lines = content.replace(/\r\n/g, "\n").split("\n"); let best = 0; let anchor = fallback;
  for (let index = 0; index < lines.length; index += 1) { const score = focusScore(stripCommentPreserveStrings(lines[index]), tokens); if (score > best) { best = score; anchor = index + 1; } }
  for (const declaration of file.declarations ?? []) { const score = focusScore(declaration.name + " " + declaration.signature, tokens) * 2; if (score > best) { best = score; anchor = declaration.line; } }
  for (const sub of file.subprograms) { const score = focusScore(sub.name + " " + sub.signature, tokens) * 2; if (score > best) { best = score; anchor = sub.line; } }
  return anchor;
}
function scoreFinding(finding: ECodeAnalysisFinding, tokens: string[]): number { const text = `${finding.path} ${finding.relative_path} ${finding.title} ${finding.evidence}`.toLowerCase(); return tokens.reduce((score, token) => score + (text.includes(token) ? 10 : 0), 0); }
function makeSourceSnippet(file: ECodeSourceFileSummary, content: string, line: number, reason: string, radius = 6): ECodeContextSnippet { const lines = content.replace(/\r\n/g, "\n").split("\n"); const startLine = Math.max(1, line - radius); const endLine = Math.min(lines.length, line + radius); return { path: file.path, relative_path: file.relative_path, start_line: startLine, end_line: endLine, reason, content: lines.slice(startLine - 1, endLine).map((item, index) => `${String(startLine + index).padStart(4, " ")} | ${item}`).join("\n").slice(0, 4000) }; }
function lineRangesOverlap(a: ECodeContextSnippet, b: ECodeContextSnippet): boolean { return a.path === b.path && a.start_line <= b.end_line && b.start_line <= a.end_line; }

interface CachedSource { result: ECodeReadFileResult; content: string; error?: string; }
function countSourceChars(text: string): number { let count = 0; for (const _ of text) count += 1; return count; }
async function readCompleteSource(filePath: string, maxChars: number, cache: Map<string, CachedSource>, signal?: AbortSignal): Promise<CachedSource> {
  throwIfAborted(signal);
  const cached = cache.get(filePath); if (cached) return cached;
  let startChar = 0; let expectedHash: string | undefined; let continuationOffset: number | null = null; let collectedChars = 0; let bytes = 0; let encoding = "UTF-8"; let expectedTotalChars: number | undefined; let totalLines = 0; const parts: string[] = []; let first: ECodeReadFileResult | undefined; let truncated = false;
  try {
    while (true) {
      throwIfAborted(signal);
      const requestChars = Math.min(maxChars, MAX_SOURCE_CHARS - collectedChars); if (requestChars <= 0) { truncated = true; break; }
      const page = await invokeTask<ECodeReadFileResult>("read_text_file_for_agent", withAgentPermission({ filePath, maxChars: requestChars, startChar }, signal), signal);
      if (typeof page.content !== "string") throw new Error("源码分页返回的 content 不是字符串");
      const pageStart = page.start_char === undefined ? startChar : page.start_char;
      if (pageStart !== startChar) throw new Error(`源码分页起点不连续：请求 ${startChar}，返回 ${pageStart}`);
      const pageCharCount = countSourceChars(page.content);
      const returnedChars = page.returned_chars === undefined ? pageCharCount : page.returned_chars;
      if (!Number.isSafeInteger(returnedChars) || returnedChars !== pageCharCount) throw new Error("源码分页返回字符数与 content 码点数不一致");
      if (returnedChars > requestChars) throw new Error("源码分页返回字符数超过请求上限");
      if (!first) {
        first = page; expectedHash = page.code_hash; bytes = page.bytes; encoding = page.encoding;
        expectedTotalChars = page.total_chars;
        totalLines = page.total_lines ?? page.content.split(/\r?\n/).length;
      } else {
        if (!expectedHash || page.code_hash !== expectedHash) throw new Error("源码分页期间 code_hash 缺失或变化");
        if (page.total_chars !== undefined && expectedTotalChars !== undefined && page.total_chars !== expectedTotalChars) throw new Error("源码分页期间 total_chars 变化");
        if (expectedTotalChars === undefined && page.total_chars !== undefined) expectedTotalChars = page.total_chars;
      }
      if (page.total_chars !== undefined && (!Number.isSafeInteger(page.total_chars) || page.total_chars < 0)) throw new Error("源码分页 total_chars 无效");
      const nextOffset = startChar + returnedChars;
      if (!Number.isSafeInteger(nextOffset)) throw new Error("源码分页偏移超出安全范围");
      if (expectedTotalChars !== undefined && nextOffset > expectedTotalChars) throw new Error("源码分页内容超过 total_chars");
      if (page.next_start_char !== undefined && page.next_start_char !== null && page.next_start_char !== nextOffset) throw new Error("源码分页 next_start_char 与返回内容不连续");
      const next = page.next_start_char !== undefined ? page.next_start_char : (page.truncated ? nextOffset : null);
      if (page.truncated !== undefined && page.truncated !== (next !== null)) throw new Error("源码分页 truncated 与 next_start_char 不一致");
      if (next !== null && (!Number.isSafeInteger(next) || next <= startChar)) throw new Error("源码分页偏移未前进");
      const hasPagingMetadata = page.start_char !== undefined
        || page.returned_chars !== undefined
        || page.total_chars !== undefined
        || page.next_start_char !== undefined;
      if (next !== null && !hasPagingMetadata) {
        // Older readers return a prefix but cannot continue it safely.
        parts.push(page.content);
        collectedChars += returnedChars;
        truncated = true;
        continuationOffset = null;
        break;
      }
      if (next !== null && !page.code_hash) throw new Error("源码分页读取缺少 code_hash，无法确认源码版本一致");
      parts.push(page.content); collectedChars += returnedChars;
      continuationOffset = next;
      if (next === null) {
        if (expectedTotalChars !== undefined && collectedChars !== expectedTotalChars) throw new Error(`源码分页提前结束：已读取 ${collectedChars}/${expectedTotalChars} 个字符`);
        break;
      }
      if (collectedChars >= MAX_SOURCE_CHARS) { truncated = true; break; }
      startChar = next;
    }
    if (!first) throw new Error("read_text_file_for_agent 未返回结果");
    const content = parts.join("");
    const result: ECodeReadFileResult = { ...first, content, bytes, encoding, truncated, is_partial: truncated, returned_chars: collectedChars, total_chars: expectedTotalChars ?? collectedChars, total_lines: totalLines, next_start_char: truncated ? continuationOffset : null };
    const entry = { result, content }; cache.set(filePath, entry); return entry;
  } catch (error) { if (signal?.aborted) throw error; const entry = { result: { path: filePath, content: "", encoding, bytes, truncated: false }, content: "", error: String(error) }; cache.set(filePath, entry); return entry; }
}

export async function loadECodeProjectMap(ecodeDir: string, includeModules: boolean, maxFiles: number | null, signal?: AbortSignal): Promise<ECodeProjectMapResult> { return invokeTask<ECodeProjectMapResult>("summarize_ecode_project_for_agent", withAgentPermission({ ecodeDir, includeModules, maxFiles: 0 }, signal), signal); }

function derivedCoverage(
  projectMap: ECodeProjectMapResult,
  failed: Array<{ path: string; operation: string; error: string }>,
  sourceReadLimitReached: boolean,
  analyzedFileCount = projectMap.source_files.length,
  analysisScanLimit = MAX_SCAN_FILES,
): ECodeProjectCoverage {
  const existing = projectMap.coverage;
  const scanLimitReached = projectMap.source_files.length > analysisScanLimit;
  const truncationReasons = [
    ...(scanLimitReached ? ["analysis_scan_limit"] : []),
    ...(sourceReadLimitReached ? ["source_read_limit"] : []),
  ];
  if (existing) {
    return {
      ...existing,
      analysis_scan_limit: analysisScanLimit,
      analysis_scanned_file_count: analyzedFileCount,
      failed_paths: [...existing.failed_paths, ...failed],
      complete: existing.complete && !failed.length && !scanLimitReached && !sourceReadLimitReached,
      truncation_reasons: [...new Set([
        ...existing.truncation_reasons,
        ...failed.map(item => `${item.operation}:${item.path}`),
        ...truncationReasons,
      ])],
    };
  }
  const count = projectMap.source_files.length;
  return {
    complete: projectMap.success && !failed.length && !scanLimitReached && !sourceReadLimitReached && count >= projectMap.source_file_count,
    enumeration_complete: count >= projectMap.source_file_count,
    scan_limit: 0,
    scanned_file_count: count,
    indexed_source_file_count: projectMap.source_file_count || count,
    returned_source_file_count: count,
    omitted_source_file_count: Math.max(0, (projectMap.source_file_count || count) - count),
    skipped_module_file_count: projectMap.skipped_module_file_count || 0,
    failed_paths: failed,
    analysis_scan_limit: analysisScanLimit,
    analysis_scanned_file_count: analyzedFileCount,
    truncation_reasons: truncationReasons,
  };
}

interface AnalysisInternal { result: ECodeProjectAnalysisResult; cache: Map<string, CachedSource>; allFindings: ECodeAnalysisFinding[]; }
async function analyzeWithMap(projectMap: ECodeProjectMapResult, signal?: AbortSignal, maxFiles?: number | null): Promise<AnalysisInternal> {
  const findings: ECodeAnalysisFinding[] = []; const duplicateIndex = new Map<string, Array<{ file: ECodeSourceFileSummary; subprogram: ECodeSubprogramSummary; body: string }>>(); const cache = new Map<string, CachedSource>();
  const analysisScanLimit = maxFiles === undefined
    ? MAX_SCAN_FILES
    : Math.max(1, Math.min(maxFiles ?? DEFAULT_ANALYSIS_FILE_LIMIT, MAX_SCAN_FILES));
  let hardcodedUrlCount = 0, insecureHttpUrlCount = 0, selectorCount = 0, networkCallCount = 0, emptyComponentCount = 0, sensitiveFieldCount = 0, analyzedFileCount = 0; const failed: Array<{ path: string; operation: string; error: string }> = []; let sourceReadLimitReached = false;
  const subprogramCount = projectMap.source_files.reduce((total, file) => total + file.subprograms.length, 0);
  for (const file of projectMap.source_files.slice(0, analysisScanLimit)) {
    throwIfAborted(signal);
    const read = await readCompleteSource(file.path, ANALYSIS_READ_CHARS, cache, signal); if (read.error) { failed.push({ path: file.path, operation: "read_text_file_for_agent", error: read.error }); continue; } analyzedFileCount += 1; sourceReadLimitReached ||= Boolean(read.result.truncated); const content = read.content.replace(/\r\n/g, "\n"); const lines = content.split("\n");
    if (read.result.truncated) addFinding(findings, { severity: "warning", kind: "truncated_source", title: "源码读取被截断", path: file.path, relative_path: file.relative_path, line: 1, evidence: `${read.result.bytes} bytes`, suggestion: "需要优化该文件时先单独分页读取并确认 code_hash 一致，避免基于截断内容修改。" });
    if ((file.kind === "类模块" || file.kind === "窗口程序集") && file.subprograms.length === 0) { emptyComponentCount += 1; addFinding(findings, { severity: "info", kind: "empty_component", title: "空壳组件", path: file.path, relative_path: file.relative_path, line: 1, evidence: `${file.kind} ${file.assembly ?? ""} 没有子程序`, suggestion: "确认是否为预留组件；如果长期不用，可移除或补充职责。" }); }
    for (const subprogram of file.subprograms) { const body = extractSubprogramBody(content, subprogram); const executable = normalizeECodeBodyForDuplicate(body.split("\n").filter(line => !/^\s*(?:子程序|过程|函数|事件)(?:\s|$)/.test(line) && !/^\s*\.(?:参数|局部变量|子程序)(?:\s|$)/.test(line)).join("\n")); if (executable.length >= 70 && subprogram.line_count >= 3) { const bucket = duplicateIndex.get(executable) ?? []; bucket.push({ file, subprogram, body }); duplicateIndex.set(executable, bucket); } if (subprogram.line_count <= 3 && !subprogram.calls.length && !subprogram.locals.length) { emptyComponentCount += 1; addFinding(findings, { severity: "info", kind: "empty_subprogram", title: "空子程序", path: file.path, relative_path: file.relative_path, line: subprogram.line, evidence: subprogram.signature, suggestion: "确认是否为事件占位；不需要时可清理，或说明预留原因。" }); } }
    lines.forEach((line, index) => { const lineNo = index + 1; const code = stripCommentPreserveStrings(line); const executable = maskStringsAndComments(line); const urls = [...code.matchAll(/https?:\/\/[^\s"'“”）)>,，]+/g)].map(match => match[0]); for (const url of urls) { hardcodedUrlCount += 1; if (url.startsWith("http://")) insecureHttpUrlCount += 1; addFinding(findings, { severity: url.startsWith("http://") ? "risk" : "warning", kind: url.startsWith("http://") ? "insecure_hardcoded_url" : "hardcoded_url", title: url.startsWith("http://") ? "明文 HTTP 地址硬编码" : "URL 硬编码", path: file.path, relative_path: file.relative_path, line: lineNo, evidence: line, suggestion: "把远程地址集中到配置/常量，并优先使用 HTTPS；更新/日志地址建议加超时、失败提示和内容校验。" }); } const selectors = [...code.matchAll(/[“"]#[^“"\s,，）)]+[”"]?/g)].map(match => match[0]); if (selectors.length) { selectorCount += selectors.length; addFinding(findings, { severity: "warning", kind: "hardcoded_selector", title: "页面选择器硬编码", path: file.path, relative_path: file.relative_path, line: lineNo, evidence: line, suggestion: "把选择器集中管理，并在写入元素前检查元素是否存在。" }); } if (/(?:网页_访问S?|网络_[\p{L}\p{N}_]+)\s*[(（]/u.test(executable)) { networkCallCount += 1; addFinding(findings, { severity: "warning", kind: "network_call_hint", title: "网络调用线索（需核实失败处理）", path: file.path, relative_path: file.relative_path, line: lineNo, evidence: line, suggestion: "这是词法命中线索，不代表缺少处理；请读取完整子程序核实返回值、超时和错误分支。" }); } if (/(identitynumber|mobile|身份证|手机号|txt_name|姓名)/i.test(code)) { sensitiveFieldCount += 1; addFinding(findings, { severity: "risk", kind: "sensitive_form_field", title: "涉及个人信息字段", path: file.path, relative_path: file.relative_path, line: lineNo, evidence: line, suggestion: "填写身份证、手机号、姓名前应做格式校验；日志和错误提示不要泄露完整个人信息。" }); } });
  }
  const duplicateGroups: ECodeDuplicateGroup[] = []; for (const group of duplicateIndex.values()) { if (group.length < 2) continue; const summaries = group.map(item => item.subprogram); duplicateGroups.push({ title: `重复逻辑：${group.map(item => item.subprogram.name).join(" / ")}`, normalized_size: normalizeECodeBodyForDuplicate(group[0].body).length, locations: group.map(item => ({ name: item.subprogram.name, path: item.file.path, relative_path: item.file.relative_path, line: item.subprogram.line, line_count: item.subprogram.line_count })), shared_calls: commonCalls(summaries), suggestion: "抽成公共子程序或类方法，窗口事件只传入 URL/控件/选择器等差异参数。" }); } duplicateGroups.sort((a, b) => b.normalized_size - a.normalized_size); for (const group of duplicateGroups) { const first = group.locations[0]; addFinding(findings, { severity: "warning", kind: "duplicate_logic", title: group.title, path: first.path, relative_path: first.relative_path, line: first.line, evidence: group.locations.map(item => `${item.relative_path}:${item.line} ${item.name}`).join(" | "), suggestion: group.suggestion }); }
  const rank: Record<ECodeAnalysisFinding["severity"], number> = { risk: 0, warning: 1, info: 2 };
  findings.sort((a, b) => rank[a.severity] - rank[b.severity] || a.relative_path.localeCompare(b.relative_path, "zh-CN") || a.line - b.line);
  const coverage = derivedCoverage(projectMap, failed, sourceReadLimitReached, analyzedFileCount, analysisScanLimit);
  const impact = buildECodeProjectImpact(projectMap);
  const metrics: ECodeAnalysisMetrics = {
    source_file_count: projectMap.source_file_count || projectMap.source_files.length,
    analyzed_file_count: analyzedFileCount,
    skipped_module_file_count: projectMap.skipped_module_file_count || 0,
    subprogram_count: subprogramCount,
    hardcoded_url_count: hardcodedUrlCount,
    insecure_http_url_count: insecureHttpUrlCount,
    selector_count: selectorCount,
    network_call_count: networkCallCount,
    duplicate_group_count: duplicateGroups.length,
    empty_component_count: emptyComponentCount,
    sensitive_field_count: sensitiveFieldCount,
    findings_total: findings.length,
    findings_omitted: Math.max(0, findings.length - ANALYSIS_FINDING_LIMIT),
  };
  const outputFindings = findings.slice(0, ANALYSIS_FINDING_LIMIT);
  const result: ECodeProjectAnalysisResult = {
    success: true,
    ecode_dir: projectMap.ecode_dir,
    summary: `已分析 ${analyzedFileCount}/${metrics.source_file_count} 个主工程源码文件：发现 ${duplicateGroups.length} 组重复逻辑、${hardcodedUrlCount} 个硬编码 URL、${selectorCount} 个页面选择器、${networkCallCount} 处网络调用线索、${emptyComponentCount} 个空壳组件/子程序。`,
    project_map: { ...projectMap, source_files: projectMap.source_files.slice(0, 20) },
    metrics,
    findings: outputFindings,
    impact,
    duplicate_groups: duplicateGroups,
    recommended_next_reads: uniquePathsFromFindings(findings),
    note: "这是基于导出文本工程的静态分析事实，用来帮助模型选择要读取和修改的文件；真正改代码前仍应 read_file 读取目标 src/*.txt 源码的完整内容（兼容旧 .e.txt）。",
    coverage,
    truncated: coverage.complete === false,
    findings_total: findings.length,
    findings_omitted: Math.max(0, findings.length - outputFindings.length),
  };
  return { result, cache, allFindings: findings };
}

function contextSidecar(projectMap: ECodeProjectMapResult): ECodeProjectContextSidecar { return { project_files: projectMap.project_files, source_index: projectMap.source_index, windows: projectMap.windows, configurations: projectMap.configurations, module_references: projectMap.module_references, resources: projectMap.resources, coverage: projectMap.coverage, calls_note: projectMap.calls_note }; }
export async function analyzeECodeProjectContent(ecodeDir: string, includeModules: boolean, maxFiles: number | null, signal?: AbortSignal): Promise<ECodeProjectAnalysisResult> { const map = await loadECodeProjectMap(ecodeDir, includeModules, maxFiles, signal); return (await analyzeWithMap(map, signal, maxFiles)).result; }

export async function buildECodeContextPack(ecodeDir: string, focus: string | null, includeModules: boolean, maxFiles: number | null, maxSnippets: number | null, signal?: AbortSignal, analysisMaxFiles?: number | null): Promise<ECodeContextPackResult> {
  const map = await loadECodeProjectMap(ecodeDir, includeModules, maxFiles, signal); const analysisInternal = await analyzeWithMap(map, signal, analysisMaxFiles); const analysis = analysisInternal.result; const cache = analysisInternal.cache; const tokens = tokenizeFocus(focus ?? ""); const scores = new Map(map.source_files.map(file => [file.path, scoreECodeFileForFocus(file, tokens)]));
  const recommended = analysis.recommended_next_reads.map(path => map.source_files.find(file => file.path === path)).filter((file): file is ECodeSourceFileSummary => Boolean(file)); const recommendedSet = new Set(recommended.map(file => file.path)); const candidates = [...map.source_files].sort((a, b) => { const scoreDiff = (scores.get(b.path) ?? 0) - (scores.get(a.path) ?? 0); if (tokens.length && scoreDiff !== 0) return scoreDiff; const recommendedDiff = Number(recommendedSet.has(b.path)) - Number(recommendedSet.has(a.path)); return recommendedDiff || a.relative_path.localeCompare(b.relative_path, "zh-CN"); }); const ordered = candidates; const fileLimit = maxFiles != null && maxFiles > 0 ? Math.min(maxFiles, 12) : 6; const snippetLimit = Math.max(1, Math.min(maxSnippets ?? 24, 60)); const selected = ordered.slice(0, fileLimit); const files: ECodeContextFile[] = []; let usedSnippets = 0; let snippetsTotal = 0; let snippetsCandidatesTotal = 0; let unread = 0;
  for (const file of selected) { const read = await readCompleteSource(file.path, CONTEXT_READ_CHARS, cache, signal); const snippets: ECodeContextSnippet[] = []; const fileFindings = analysisInternal.allFindings.filter(finding => finding.path === file.path).sort((a, b) => scoreFinding(b, tokens) - scoreFinding(a, tokens) || a.line - b.line); if (read.error) { unread += 1; files.push({ ...file, subprograms: file.subprograms.slice(0, 80), assembly_variables: file.assembly_variables.slice(0, 40), snippets, read_status: "failed", read_error: read.error, unread_reason: "源码读取失败，未生成片段" }); continue; } const proposals: ECodeContextSnippet[] = []; if (tokens.length && (scores.get(file.path) ?? 0) > 0) { const first = [...file.subprograms].sort((a, b) => focusScore(b.name + " " + b.signature, tokens) - focusScore(a.name + " " + a.signature, tokens))[0]; const anchor = bestFocusLine(file, read.content, tokens, first?.line ?? 1); proposals.push(makeSourceSnippet(file, read.content, anchor, first ? `focus 子程序：${first.name}` : "focus 相关声明/源码", first ? 8 : 6)); } for (const finding of fileFindings) { const snippet = makeSourceSnippet(file, read.content, finding.line, finding.title); if (!proposals.some(existing => lineRangesOverlap(existing, snippet))) proposals.push(snippet); } if (!proposals.length) { const first = [...file.subprograms].sort((a, b) => focusScore(b.name + " " + b.signature, tokens) - focusScore(a.name + " " + a.signature, tokens))[0]; const line = bestFocusLine(file, read.content, tokens, first?.line ?? 1); proposals.push(makeSourceSnippet(file, read.content, line, tokens.length ? "focus 相关源码" : first ? `入口子程序：${first.name}` : "文件开头", first ? 8 : 10)); } snippetsCandidatesTotal += proposals.length; for (const snippet of proposals) { if (usedSnippets >= snippetLimit) break; snippets.push(snippet); usedSnippets += 1; } const snippetOmitted = snippets.length < proposals.length; snippetsTotal += snippets.length; files.push({ ...file, subprograms: file.subprograms.slice(0, 80), assembly_variables: file.assembly_variables.slice(0, 40), snippets, declarations: file.declarations, read_status: read.result.truncated ? "partial" : "complete", truncated: read.result.truncated, unread_reason: read.result.truncated ? "源码超过安全读取上限，片段来自前缀" : undefined, snippet_omitted_reason: snippetOmitted ? "片段输出预算已用尽" : undefined }); }
  const coverage = analysis.coverage ?? derivedCoverage(map, [], false); const outputMap = { ...map, source_files: map.source_files.slice(0, 20) }; const sidecar = contextSidecar(outputMap); const findingsTotal = analysis.findings_total ?? analysis.findings.length; const findings = analysis.findings.slice(0, CONTEXT_FINDING_LIMIT); const findingsOmitted = Math.max(0, findingsTotal - findings.length); const snippetsOmitted = Math.max(0, snippetsCandidatesTotal - usedSnippets); return { success: true, ecode_dir: analysis.ecode_dir, summary: `已生成上下文包：${files.length}/${map.source_files.length} 个候选文件、${snippetsTotal} 段源码片段。${unread ? `未读取 ${unread} 个文件。` : ""}${snippetsOmitted ? `另有 ${snippetsOmitted} 段候选片段超过输出预算。` : ""}${tokens.length ? ` focus=${tokens.slice(0, 12).join(", ")}` : ""}`, metrics: { ...analysis.metrics, findings_total: findingsTotal, findings_omitted: findingsOmitted }, files, findings, impact: analysis.impact, duplicate_groups: analysis.duplicate_groups.slice(0, 20), recommended_full_reads: files.filter(file => file.read_status !== "failed").map(file => file.path), note: "这是面向模型的项目上下文包；文件选择优先匹配 focus，未读取原因和 coverage 会显式保留。真正覆盖保存前仍应 read_file 读取目标文件完整内容。", project_map: outputMap, project_context: sidecar, coverage, truncated: coverage.complete === false || unread > 0 || files.length < map.source_files.length || snippetsOmitted > 0, findings_total: findingsTotal, findings_omitted: findingsOmitted, files_total: map.source_files.length, files_omitted: Math.max(0, map.source_files.length - files.length), snippets_total: snippetsCandidatesTotal, snippets_omitted: snippetsOmitted, omitted_files: ordered.slice(fileLimit).map(file => ({ path: file.path, reason: `${(scores.get(file.path) ?? 0) > 0 ? "focus 匹配但" : ""}超过上下文文件输出预算，未读取`, focus_score: scores.get(file.path) ?? 0 })) };
}
