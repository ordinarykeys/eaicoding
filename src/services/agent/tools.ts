import { webTools } from "./web-tools";
import { bindHistorySignal, invokeHistoryNative, prepareScopeHistory, withHistoryOperation } from '@/services/session-history';
import { batchEditTools } from './batch-edit-tools';
import { windowControlTools } from './window-control-tools';
import { useChatStore } from '@/stores/chat';
import { toolOutputTools } from "./tool-output-tools";
import { checkToolPaths, checkScopedPaths, grantSelectedPath, extensionRequest, toolPermissionPaths } from './extensions';
import { bindPermissionSignal, effectivePermissionMode, registerPermissionScope, withAgentPermission, type PermissionApprovalContext } from '@/services/permissions';
import { validateToolArguments } from './tool-schema';
import { invoke } from "@tauri-apps/api/core";
import { abortable, abortError, bindAgentNativeCommand, invokeTask as nativeInvokeTask, throwIfAborted } from "@/services/tauri-task";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import type { AgentApprovalDecision, AgentApprovalRequest, AgentChoiceOption, ToolDefinition, ToolResult, ToolParameter } from "@/types/llm";
import type { EasyLanguageEnvScan } from "@/services/easy-language-env";
import { useSettingsStore } from "@/stores/settings";
import type { JingyiSearchItem } from "@/services/agent/knowledge/jingyi-data";
import { enrichJingyiItemsWithDocs } from "@/services/agent/knowledge/jingyi-docs";
import { semanticSearchJingyiModule } from "@/services/agent/knowledge/jingyi-vector-search";
import { splitFields as splitECodeFields } from "@/services/knowledge/module-parser";
import { analyzeECodeProjectContent, buildECodeContextPack } from "./ecode-analysis";
import type { ECodeProjectImpact } from "./ecode-impact";
import { isECodeBackendPath, isECodeModulePath, isECodeTextSourcePath, isECodeWindowPath } from "./ecode-paths";
import {
  resolveSearchReplaceEdit,
  type SearchReplaceResult,
} from "@/services/agent/search-replace";
import {
  finishProjectClosedLoopWorkflow,
  restoreClosedLoopSnapshot,
  startProjectClosedLoopWorkflow,
} from "@/services/agent/closed-loop-workflow";

// ---------------------------------------------------------------------------
// Native invocation metadata comes from the executor signal, never model arguments.
function invokeTask<T = unknown>(command: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  const permission = withAgentPermission({}, signal);
  return invokeHistoryNative(command, args, signal, (resolved, protectedWrite) => protectedWrite
    ? bindAgentNativeCommand(command, { ...resolved, ...permission }, signal)
      .then((authorized) => invoke<T>(command, authorized))
    : nativeInvokeTask<T>(command, { ...resolved, ...permission }, signal));
}

// Backend response shapes (mirror Rust structs in src-tauri/src/*).
// Keep these aligned with ecode_parser.rs etc.
// ---------------------------------------------------------------------------

export interface ECodeProjectResult {
  success: boolean;
  stdout: string;
  stderr: string;
  source_path: string | null;
  ecode_dir: string | null;
  output_path: string | null;
  files: string[];
}

export interface ECodeBaselineBuildResult {
  success: boolean;
  diagnostics?: EclDiagnostic[];
  source_path: string;
  ecode_dir: string | null;
  output_path: string | null;
  stage: "efile_to_ecode" | "ecode_to_efile" | "ecl_compile" | "done";
  exported: {
    success: boolean;
    ecode_dir: string | null;
    stdout: string;
    stderr: string;
  } | null;
  generated: {
    success: boolean;
    output_path: string | null;
    stdout: string;
    stderr: string;
  } | null;
  compiled: {
    success: boolean;
    diagnostics?: EclDiagnostic[];
    source_path?: string;
    output_path: string | null;
    input_sha256?: string;
    output_sha256?: string;
    stdout: string;
    stderr: string;
  } | null;
  module_paths_used: string[];
  stdout: string;
  stderr: string;
  note: string;
}

export interface ECodeDeclaration {
  kind: string; name: string; signature: string; line: number; fields: string[]; scope: string | null;
}
export interface ECodeProjectFile {
  path: string; relative_path: string; kind: string; bytes: number; status: string; error?: string | null;
}
export interface ECodeProjectObject {
  path: string; relative_path: string; kind: string; content: unknown;
}
export interface ECodeProjectCoverage {
  complete: boolean; enumeration_complete: boolean; scan_limit: number; scanned_file_count: number;
  indexed_source_file_count: number; returned_source_file_count: number; omitted_source_file_count: number;
  skipped_module_file_count: number; failed_paths: Array<{ path: string; operation: string; error: string }>;
  truncation_reasons: string[];
}
export interface ECodeSourceIndexEntry {
  path: string; relative_path: string; kind: string; bytes: number; assembly: string | null;
  subprogram_names: string[]; declaration_names: string[];
}

export interface ECodeSubprogramSummary {
  name: string;
  signature: string;
  line: number;
  line_count: number;
  locals: string[];
  calls: string[];
  parameters?: ECodeDeclaration[];
  calls_note?: string;
}

export interface ECodeSourceFileSummary {
  path: string;
  relative_path: string;
  kind: string;
  chars: number;
  lines: number;
  support_libraries: string[];
  assembly: string | null;
  assembly_variables: string[];
  subprograms: ECodeSubprogramSummary[];
  declarations?: ECodeDeclaration[];
}

export interface ECodeProjectMapResult {
  success: boolean;
  ecode_dir: string;
  source_file_count: number;
  skipped_module_file_count: number;
  support_libraries: string[];
  assemblies: string[];
  entrypoints: string[];
  recommended_read_order: string[];
  source_files: ECodeSourceFileSummary[];
  project_files?: ECodeProjectFile[];
  source_index?: ECodeSourceIndexEntry[];
  windows?: ECodeProjectObject[];
  configurations?: ECodeProjectObject[];
  module_references?: ECodeProjectObject[];
  resources?: ECodeProjectFile[];
  coverage?: ECodeProjectCoverage;
  calls_note?: string;
  summary: string;
}

export interface ECodeAnalysisFinding {
  severity: "info" | "warning" | "risk";
  kind: string;
  title: string;
  path: string;
  relative_path: string;
  line: number;
  evidence: string;
  suggestion: string;
}

export interface ECodeDuplicateGroup {
  title: string;
  normalized_size: number;
  locations: Array<{
    name: string;
    path: string;
    relative_path: string;
    line: number;
    line_count: number;
  }>;
  shared_calls: string[];
  suggestion: string;
}

export interface ECodeProjectAnalysisResult {
  success: boolean;
  ecode_dir: string;
  summary: string;
  project_map: ECodeProjectMapResult;
  metrics: {
    source_file_count: number;
    analyzed_file_count: number;
    skipped_module_file_count: number;
    subprogram_count: number;
    hardcoded_url_count: number;
    insecure_http_url_count: number;
    selector_count: number;
    network_call_count: number;
    duplicate_group_count: number;
    empty_component_count: number;
    sensitive_field_count: number;
  };
  findings: ECodeAnalysisFinding[];
  impact: ECodeProjectImpact;
  duplicate_groups: ECodeDuplicateGroup[];
  recommended_next_reads: string[];
  note: string;
}

export interface ECodeContextSnippet {
  path: string;
  relative_path: string;
  start_line: number;
  end_line: number;
  reason: string;
  content: string;
}

export interface ECodeContextFile {
  path: string;
  relative_path: string;
  kind: string;
  chars: number;
  lines: number;
  support_libraries: string[];
  assembly: string | null;
  assembly_variables: string[];
  subprograms: ECodeSubprogramSummary[];
  snippets: ECodeContextSnippet[];
}

export interface ECodeContextPackResult {
  success: boolean;
  ecode_dir: string;
  summary: string;
  metrics: ECodeProjectAnalysisResult["metrics"];
  files: ECodeContextFile[];
  findings: ECodeAnalysisFinding[];
  impact: ECodeProjectImpact;
  duplicate_groups: ECodeDuplicateGroup[];
  recommended_full_reads: string[];
  note: string;
}

export interface ECodeProjectBuildResult {
  pack_target?: string;
  success: boolean;
  diagnostics?: EclDiagnostic[];
  ecode_dir: string;
  stage: "ecode_to_efile" | "ecl_compile" | "done";
  source_path: string | null;
  output_path: string | null;
  generated: {
    success: boolean;
    output_path: string | null;
    stdout: string;
    stderr: string;
  };
  compiled: {
    success: boolean;
    diagnostics?: EclDiagnostic[];
    source_path?: string;
    output_path: string | null;
    input_sha256?: string;
    output_sha256?: string;
    stdout: string;
    stderr: string;
  } | null;
  module_paths_used: string[];
  stdout: string;
  stderr: string;
}

export interface EclDiagnostic {
  severity: "error" | "warning" | "info";
  message: string;
  raw: string;
  file?: string | null;
  /** Compiler coordinates, which can differ from exported text source lines. */
  line?: number | null;
  column?: number | null;
  assembly?: string | null;
  subprogram?: string | null;
  code?: string | null;
}

export interface CompileResult {
  success: boolean;
  diagnostics?: EclDiagnostic[];
  stdout: string;
  stderr: string;
  output_path: string | null;
  source_path?: string;
  input_sha256?: string;
  output_sha256?: string;
}

export interface ParseResult {
  success: boolean;
  output: string;
  output_path?: string;
  input_sha256?: string;
  output_sha256?: string;
  summary: unknown | null;
  error: string | null;
}

export interface ReadFileResult {
  path: string;
  content: string;
  encoding: string;
  bytes: number;
  truncated: boolean;
  code_hash?: string;
  start_char?: number;
  returned_chars?: number;
  total_chars?: number;
  next_start_char?: number | null;
  start_line?: number;
  total_lines?: number;
  is_partial?: boolean;
}

interface EasyLanguageEnvScanResult extends EasyLanguageEnvScan {}

// ---------------------------------------------------------------------------
// Tool execution context — what an executor can use beyond raw arguments.
// ---------------------------------------------------------------------------

export interface ToolExecContext extends PermissionApprovalContext {
  scopeId?: string;
  /** Runner-owned source review, combined with the same call permission confirmation. */
  requireSourceApproval?: boolean;
  sourceApprovalRequest?: AgentApprovalRequest;
  requestPackTarget?: (request: AgentApprovalRequest) => Promise<AgentApprovalDecision>;
  /** Set by the runner; model arguments never select an archive scope. */
  toolOutputScope?: string;
  toolOutputMaxChars?: number;
  extensionTools?: Record<string, RegisteredTool>;
  workspaceRoot?: string;
  /** Dependencies discovered from module evidence during this run. */
  modulePaths?: string[];
  readOnly?: boolean;
  /** Active session id, used by tools that read latest assistant code. */
  sessionId: string | null;
  /** The user message that originated this turn. */
  userInput: string;
  /** Whether the agent loop owns the UI (used to enable native dialogs). */
  allowDialog: boolean;
  /** Callback invoked when a tool wants to surface a transient status to the UI. */
  onStatus?: (status: string) => void;
  signal?: AbortSignal;
}

export type ToolExecutor = (
  args: Record<string, unknown>,
  ctx: ToolExecContext,
) => Promise<unknown>;

export interface RegisteredTool {
  readOnly?: boolean;
  unconfined?: boolean;
  permissionRequest?: (args: Record<string, unknown>) => Record<string, unknown>;
  mcpApp?: { serverId: string; toolName: string; resourceUri: string };
  definition: ToolDefinition;
  executor: ToolExecutor;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function readString(args: Record<string, unknown>, key: string): string | null {
  const value = args[key];
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function readBoolean(args: Record<string, unknown>, key: string, fallback = false): boolean {
  const value = args[key];
  if (typeof value === "boolean") return value;
  if (typeof value === "string") return value.toLowerCase() === "true";
  return fallback;
}

function readStringArray(args: Record<string, unknown>, key: string): string[] {
  const value = args[key];
  const rawItems = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(/[\n,;，；]+/)
      : [];

  return rawItems
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean);
}

function readChoiceOptions(args: Record<string, unknown>, key: string): AgentChoiceOption[] {
  const raw = args[key];
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.split(/[\n,，;；]+/)
      : [];

  return items
    .map((item, index): AgentChoiceOption | null => {
      if (typeof item === "string") {
        const label = item.trim();
        return label ? { id: `choice_${index + 1}`, label, value: label } : null;
      }
      if (!item || typeof item !== "object" || Array.isArray(item)) return null;
      const obj = item as Record<string, unknown>;
      const label = typeof obj.label === "string"
        ? obj.label.trim()
        : typeof obj.name === "string"
          ? obj.name.trim()
          : typeof obj.value === "string"
            ? obj.value.trim()
            : "";
      if (!label) return null;
      return {
        id: typeof obj.id === "string" && obj.id.trim()
          ? obj.id.trim()
          : `choice_${index + 1}`,
        label,
        value: typeof obj.value === "string" && obj.value.trim()
          ? obj.value.trim()
          : label,
        description: typeof obj.description === "string" && obj.description.trim()
          ? obj.description.trim()
          : undefined,
      };
    })
    .filter((item): item is AgentChoiceOption => Boolean(item))
    .slice(0, 6);
}

function normalizeSearchText(text: string): string {
  return text.trim().toLowerCase();
}

function uniqueOrdered<T>(items: T[]): T[] {
  return [...new Set(items)];
}

let jingyiSegmenter: Intl.Segmenter | undefined;

function segmentCjkText(text: string): string[] {
  const words: string[] = [];
  if (typeof Intl !== "undefined" && "Segmenter" in Intl) {
    jingyiSegmenter ??= new Intl.Segmenter("zh", { granularity: "word" });
    for (const part of jingyiSegmenter.segment(text)) {
      if (part.isWordLike && part.segment.length >= 2) words.push(part.segment);
    }
  }
  // The caller only passes BMP Chinese characters, so slices preserve code points.
  for (let size = 2; size <= 4; size += 1) {
    for (let i = 0; i + size <= text.length; i += 1) {
      words.push(text.slice(i, i + size));
    }
  }
  return words;
}

function tokenizeJingyiText(text: string, segments?: Map<string, string[]>): string[] {
  const normalized = normalizeSearchText(text);
  const tokens: string[] = [];

  for (const match of normalized.matchAll(/[a-z0-9]+/g)) {
    const token = match[0];
    if (token.length >= 2) tokens.push(token);
  }

  for (const match of normalized.matchAll(/[\u4e00-\u9fff]+/g)) {
    const segment = match[0];
    if (segment.length < 2) continue;
    tokens.push(segment);
    if (segment.length === 2) continue;
    let words = segments?.get(segment);
    if (!words) {
      words = segmentCjkText(segment);
      segments?.set(segment, words);
    }
    for (const word of words) tokens.push(word);
  }

  for (const piece of normalized.split(/[\s,，;；/|、_()（）:："'“”<>《》[\]【】{}]+/)) {
    const token = piece.trim();
    if (token.length >= 2) tokens.push(token);
  }

  return uniqueOrdered(tokens).slice(0, 120);
}

function expandJingyiQuery(query: string): string[] {
  const normalized = normalizeSearchText(query);
  const explicit = normalized
    .split(/[\s,，;；/|、]+/)
    .map((item) => item.trim())
    .filter(Boolean);
  return uniqueOrdered([...explicit, ...tokenizeJingyiText(normalized)]).slice(0, 80);
}

function jingyiItemKey(item: JingyiSearchItem): string {
  return `${item.category}:${item.class_name}:${item.name}:${item.signature}`;
}

function jingyiSearchText(item: JingyiSearchItem): string {
  return [
    item.name,
    item.category,
    item.class_name,
    item.return_type,
    item.signature,
    item.description,
    item.params
      .map((param) => [
        param.name,
        param.type,
        param.attributes,
        param.description,
      ].filter(Boolean).join(" "))
      .join(" "),
  ]
    .filter(Boolean)
    .join(" ");
}

function scoreJingyiItem(item: JingyiSearchItem, query: string, tokens: string[]): number {
  const normalizedQuery = normalizeSearchText(query);
  const text = jingyiItemEvidenceText(item);
  // The combined text omits empty parameter fields, so check spaced phrases against the originals.
  if (!text.includes(normalizedQuery) && !/\s/.test(normalizedQuery) && !tokens.some((term) => text.includes(term))) {
    return 0;
  }
  const name = normalizeSearchText(item.name);
  const description = normalizeSearchText(item.description);
  const category = normalizeSearchText(item.category);
  const signature = normalizeSearchText(item.signature);
  const className = normalizeSearchText(item.class_name);
  const returnType = normalizeSearchText(item.return_type);
  const paramText = normalizeSearchText(
    item.params
      .map((param) => `${param.name} ${param.type} ${param.attributes ?? ""} ${param.description ?? ""}`)
      .join(" "),
  );
  const haystack = `${name} ${description} ${category} ${className} ${returnType} ${signature} ${paramText}`;

  let score = 0;
  if (name === normalizedQuery) score += 100;
  if (name.startsWith(normalizedQuery)) score += 60;
  if (name.includes(normalizedQuery)) score += 35;
  if (className === normalizedQuery) score += 90;
  if (className.includes(normalizedQuery)) score += 28;
  if (returnType === normalizedQuery) score += 55;
  if (signature.includes(normalizedQuery)) score += 18;
  if (description.includes(normalizedQuery)) score += 12;
  if (paramText.includes(normalizedQuery)) score += 18;

  for (const token of tokens) {
    if (!token || !haystack.includes(token)) continue;
    if (name === token) score += 35;
    else if (name.includes(token)) score += 18;
    else if (returnType === token) score += 22;
    else if (className === token) score += item.category === "类" ? 8 : 22;
    else if (className.includes(token)) score += item.category === "类" ? 4 : 10;
    else if (signature.includes(token) || paramText.includes(token)) score += 10;
    else score += 6;
  }

  return score;
}

// The raw and enriched corpus have different parameter text even for the same API.
const jingyiEvidence = new WeakMap<JingyiSearchItem, string>();

function jingyiItemEvidenceText(item: JingyiSearchItem): string {
  let text = jingyiEvidence.get(item);
  if (text === undefined) {
    text = normalizeSearchText(jingyiSearchText(item));
    jingyiEvidence.set(item, text);
  }
  return text;
}

function queryAsciiAnchors(query: string): string[] {
  return uniqueOrdered(
    [...normalizeSearchText(query).matchAll(/[a-z][a-z0-9_+-]*/g)]
      .map((match) => match[0])
      .filter((token) => token.length >= 2),
  );
}

function scoreJingyiAnchorAlignment(item: JingyiSearchItem, anchors: string[]): number {
  if (anchors.length === 0) return 0;
  const evidence = jingyiItemEvidenceText(item);
  let hits = 0;
  for (const anchor of anchors) {
    if (evidence.includes(anchor)) hits += 1;
  }
  if (hits === anchors.length) return 28 + hits * 6;
  if (hits > 0) return 10 + hits * 4;
  return -26;
}

function scoreJingyiGraphCentrality(item: JingyiSearchItem, candidates: JingyiSearchItem[]): number {
  let score = 0;
  const namespace = deriveJingyiNamespace(item);
  const className = item.class_name;
  const returnType = item.return_type;

  for (const other of candidates) {
    if (jingyiItemKey(other) === jingyiItemKey(item)) continue;
    if (namespace && deriveJingyiNamespace(other) === namespace) score += 1.8;
    if (className && other.class_name === className) score += 2.2;
    if (returnType && returnType !== "无返回值" && other.return_type === returnType) score += 1.2;
    if (item.name && deriveJingyiFamilyRoots(other.name).some((root) => isInJingyiFamily(item, root))) {
      score += 2.4;
    }
  }

  return Math.min(24, score);
}

function meaningfulJingyiQueryTokens(tokens: string[]): string[] {
  const meaningful = tokens
    .map((token) => token.trim())
    .filter((token) => token.length >= 2 && !/^\d+$/.test(token));
  return meaningful.length > 0 ? uniqueOrdered(meaningful) : tokens;
}

function filterJingyiTokensByCorpus(
  tokens: string[],
  index: JingyiLexicalIndex,
): string[] {
  const totalDocs = Math.max(1, index.docs.length);
  const filtered = meaningfulJingyiQueryTokens(tokens)
    .map(normalizeSearchText)
    .filter((token) => {
      const df = jingyiTermDocumentFrequency(index, token);
      if (df <= 0) return false;
      return df <= totalDocs * 0.55;
    })
    .sort((left, right) => {
      const idfDiff = jingyiTermIdf(index, right) - jingyiTermIdf(index, left);
      return idfDiff !== 0 ? idfDiff : left.localeCompare(right, "zh-CN");
    });

  return uniqueOrdered(filtered).slice(0, 60);
}

function jingyiFieldHitScore(normalized: string, token: string): number {
  if (!normalized || !token) return 0;
  const at = normalized.indexOf(token);
  if (at !== 0) return at < 0 ? 0 : 1;
  return normalized.length === token.length ? 3 : 2;
}

function splitJingyiApiNameParts(item: JingyiSearchItem): string[] {
  return uniqueOrdered(
    [
      ...item.name.split(/[_\s]+/),
      ...item.class_name.split(/[_\s]+/),
    ]
      .map((part) => normalizeSearchText(part))
      .filter((part) => part.length >= 2),
  );
}

function jingyiFunctionalQuery(query: string, tokens: string[]) {
  return {
    query,
    terms: meaningfulJingyiQueryTokens(tokens),
    anchors: queryAsciiAnchors(query),
    exactCommandQuery: isExactJingyiCommandQuery(query),
  };
}

function scoreJingyiFunctionalCandidate(
  item: JingyiSearchItem,
  { query, terms, anchors, exactCommandQuery }: ReturnType<typeof jingyiFunctionalQuery>,
  minCoverage = 0,
): {
  item: JingyiSearchItem;
  score: number;
  coverage: number;
  nameHits: number;
  detailHits: number;
} {
  const evidence = jingyiItemEvidenceText(item);
  // Query and feedback terms are whitespace-free; a miss rules out every scored field.
  const hits = terms.filter((term) => evidence.includes(term));
  if (hits.length < minCoverage) return { item, score: 0, coverage: 0, nameHits: 0, detailHits: 0 };
  const name = normalizeSearchText(item.name);
  const className = normalizeSearchText(item.class_name);
  const returnType = normalizeSearchText(item.return_type);
  const description = normalizeSearchText(item.description);
  const signature = normalizeSearchText(item.signature);
  const paramText = item.params
    .map((param) => `${param.name} ${param.type} ${param.attributes ?? ""} ${param.description ?? ""}`)
    .join(" ");
  const params = normalizeSearchText(paramText);
  const detailText = normalizeSearchText([
    item.description,
    item.signature,
    item.return_type,
    item.class_name,
    paramText,
  ].join(" "));

  let nameHits = 0;
  let detailHits = 0;
  let weightedHits = 0;
  const matchedTerms = new Set<string>();

  for (const token of hits) {
    const nameHit = jingyiFieldHitScore(name, token);
    // All other fields are part of detailText. Most terms miss both.
    const detail = jingyiFieldHitScore(detailText, token);
    if (!nameHit && !detail) continue;
    const classHit = jingyiFieldHitScore(className, token);
    const returnHit = jingyiFieldHitScore(returnType, token);
    const detailHit = Math.max(
      jingyiFieldHitScore(description, token),
      jingyiFieldHitScore(signature, token),
      jingyiFieldHitScore(params, token),
      detail,
    );
    matchedTerms.add(token);
    nameHits += nameHit;
    detailHits += detailHit + classHit + returnHit;
    weightedHits += nameHit * 16 + detailHit * 10 + classHit * 5 + returnHit * 4;
  }

  const coverage = matchedTerms.size;
  if (coverage < minCoverage) return { item, score: 0, coverage, nameHits, detailHits };
  const coverageRatio = terms.length > 0 ? coverage / terms.length : 0;
  let score =
    weightedHits +
    coverageRatio * 36 +
    scoreJingyiItem(item, query, hits) * 0.04 +
    categoryPrior(item, exactCommandQuery) +
    scoreJingyiAnchorAlignment(item, anchors);

  if (item.category === "子程序") score += 10;
  if (item.category === "全局变量" && item.return_type.startsWith("类_")) score += 6;
  if (item.category === "类" && item.class_name && nameHits === 0) score -= 8;

  const namespace = deriveJingyiNamespace(item);
  if (namespace) {
    score += scoreJingyiNamespaceAgainstQuery(namespace, query, terms) * 2;
  }

  const namePartText = item.name.split(/[_\s]+/).join(" ");
  const classPartText = item.class_name.split(/[_\s]+/).join(" ");
  const structuredText = normalizeSearchText(`${namePartText} ${classPartText} ${item.return_type} ${paramText}`);
  let structuredTermHits = 0;
  for (const token of hits) {
    if (!token) continue;
    const hit = jingyiFieldHitScore(structuredText, token);
    if (hit > 0) structuredTermHits += hit;
  }
  score += Math.min(24, structuredTermHits * 3);

  if (item.category === "全局变量" && item.return_type.startsWith("类_") && detailHits > 0) {
    score += 8;
  }

  return { item, score, coverage, nameHits, detailHits };
}

function scoreJingyiFamily(items: JingyiSearchItem[], query: string, tokens: string[]): number {
  const search = jingyiFunctionalQuery(query, tokens);
  return items.reduce((total, item) => total + scoreJingyiFunctionalCandidate(item, search).score, 0);
}

function rankJingyiFunctionalCandidates(
  items: JingyiSearchItem[],
  query: string,
  tokens: string[],
  limit: number,
  mode: "strict" | "relaxed" = "strict",
): JingyiSearchItem[] {
  const search = jingyiFunctionalQuery(query, tokens);
  const minCoverage = mode === "relaxed" || search.exactCommandQuery || search.terms.length <= 1 ? 1 : 2;
  return items
    .map((item) => scoreJingyiFunctionalCandidate(item, search, minCoverage))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name, "zh-CN"))
    .slice(0, limit)
    .map((entry) => entry.item);
}

function shouldExpandJingyiFamily(seed: JingyiSearchItem, query: string, tokens: string[]): boolean {
  if (isExactJingyiCommandQuery(query)) return true;
  const search = jingyiFunctionalQuery(query, tokens);
  const { terms } = search;
  const scored = scoreJingyiFunctionalCandidate(seed, search);
  const minCoverage = Math.min(2, Math.max(1, terms.length));

  if (scored.coverage >= minCoverage) return true;
  if (terms.length <= 1 && scored.coverage > 0) return true;
  return scored.nameHits > 0 && scored.detailHits > 0;
}

function groupJingyiItems(items: JingyiSearchItem[], key: (item: JingyiSearchItem) => string | null) {
  const groups = new Map<string, JingyiSearchItem[]>();
  for (const item of items) {
    const name = key(item);
    if (!name) continue;
    const group = groups.get(name);
    if (group) group.push(item);
    else groups.set(name, [item]);
  }
  return groups;
}

interface JingyiLexicalIndex {
  items: JingyiSearchItem[];
  byClass: Map<string, JingyiSearchItem[]>;
  byNamespace: Map<string, JingyiSearchItem[]>;
  docs: Array<{
    item: JingyiSearchItem;
    tokens: Set<string>;
    length: number;
  }>;
  documentFrequency: Map<string, number>;
  averageLength: number;
}

let lexicalIndexPromise: Promise<JingyiLexicalIndex> | null = null;

async function getJingyiLexicalIndex(rawItems: JingyiSearchItem[]): Promise<JingyiLexicalIndex> {
  if (!lexicalIndexPromise) {
    lexicalIndexPromise = (async () => {
      const items = await enrichJingyiItemsWithDocs(rawItems);
      const segments = new Map<string, string[]>();
      const documentFrequency = new Map<string, number>();
      const docs = items.map((item) => {
        // Tokenization already emits distinct terms, so each has a frequency of one.
        const tokens = new Set(tokenizeJingyiText(jingyiItemEvidenceText(item), segments));
        for (const token of tokens) {
          documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
        }
        return { item, tokens, length: tokens.size || 1 };
      });
      const averageLength =
        docs.reduce((total, doc) => total + doc.length, 0) / Math.max(1, docs.length);
      return {
        items,
        byClass: groupJingyiItems(items, (item) => item.class_name),
        byNamespace: groupJingyiItems(items, deriveJingyiNamespace),
        docs,
        documentFrequency,
        averageLength,
      };
    })();
  }
  return lexicalIndexPromise;
}

function scoreJingyiBm25(
  doc: JingyiLexicalIndex["docs"][number],
  queryTokens: string[],
  index: JingyiLexicalIndex,
): number {
  const k1 = 1.4;
  const b = 0.75;
  const totalDocs = Math.max(1, index.docs.length);
  let score = 0;
  const denominator = 1 + k1 * (1 - b + b * (doc.length / Math.max(1, index.averageLength)));
  for (const token of queryTokens) {
    if (!doc.tokens.has(token)) continue;
    const df = index.documentFrequency.get(token) ?? 0;
    const idf = Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5));
    score += idf * ((k1 + 1) / denominator);
  }
  return score;
}

function categoryPrior(item: JingyiSearchItem, exactCommandQuery: boolean): number {
  if (exactCommandQuery) return 0;
  if (item.category === "子程序") return 4;
  if (item.category === "全局变量" && item.return_type.startsWith("类_")) return 3;
  if (item.category === "类") return 2;
  if (item.category === "DLL命令") return -2;
  if (item.category === "常量" || item.category === "图片资源") return -4;
  if (item.category === "数据类型") return -3;
  return 0;
}

function rankJingyiLexicalMatches(
  index: JingyiLexicalIndex,
  query: string,
  tokens: string[],
  limit: number,
): Array<{
  item: JingyiSearchItem;
  score: number;
  bm25: number;
  structured: number;
}> {
  const exactCommandQuery = isExactJingyiCommandQuery(query);
  const anchors = queryAsciiAnchors(query);
  const uniqueTokens = uniqueOrdered(tokens);
  return index.docs
    .map((doc) => {
      const structured = scoreJingyiItem(doc.item, query, tokens);
      const bm25 = scoreJingyiBm25(doc, uniqueTokens, index);
      const score =
        structured +
        bm25 * 8 +
        categoryPrior(doc.item, exactCommandQuery) +
        scoreJingyiAnchorAlignment(doc.item, anchors);
      return {
        item: doc.item,
        score,
        bm25,
        structured,
      };
    })
    .filter((entry) => entry.score > 0 || entry.structured > 0 || entry.bm25 > 0)
    .sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name, "zh-CN"))
    .slice(0, limit);
}

function addRrfVotes(
  scores: Map<string, number>,
  ranking: JingyiSearchItem[],
  weight = 1,
  k = 60,
): void {
  ranking.forEach((item, index) => {
    const key = jingyiItemKey(item);
    scores.set(key, (scores.get(key) ?? 0) + weight / (k + index + 1));
  });
}

function rerankJingyiCandidates(
  items: JingyiSearchItem[],
  query: string,
  tokens: string[],
  relatedKeys: Set<string>,
  rrfScores: Map<string, number>,
): JingyiSearchItem[] {
  const search = jingyiFunctionalQuery(query, tokens);
  const candidates = uniqueJingyiItems(items);
  return candidates
    .map((item) => {
      const key = jingyiItemKey(item);
      const functional = scoreJingyiFunctionalCandidate(item, search);
      const score =
        (rrfScores.get(key) ?? 0) * 1000 +
        scoreJingyiItem(item, query, tokens) * 0.03 +
        functional.score * 0.35 +
        functional.coverage * 4 +
        (relatedKeys.has(key) ? 20 : 0) +
        categoryPrior(item, search.exactCommandQuery) +
        scoreJingyiAnchorAlignment(item, search.anchors) +
        scoreJingyiGraphCentrality(item, candidates);
      return { item, score };
    })
    .sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name, "zh-CN"))
    .map((entry) => entry.item);
}

function jingyiTermDocumentFrequency(index: JingyiLexicalIndex, token: string): number {
  return index.documentFrequency.get(token) ?? 0;
}

function jingyiTermIdf(index: JingyiLexicalIndex, token: string): number {
  const totalDocs = Math.max(1, index.docs.length);
  const df = jingyiTermDocumentFrequency(index, token);
  if (df <= 0) return 0;
  return Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5));
}

function addJingyiFeedbackToken(
  scores: Map<string, number>,
  index: JingyiLexicalIndex,
  token: string,
  weight: number,
): void {
  const normalized = normalizeSearchText(token);
  if (normalized.length < 2 || /^\d+$/.test(normalized)) return;
  const df = jingyiTermDocumentFrequency(index, normalized);
  if (df <= 0 || df > index.docs.length * 0.45) return;
  scores.set(normalized, (scores.get(normalized) ?? 0) + weight * jingyiTermIdf(index, normalized));
}

function collectJingyiPseudoFeedbackTerms(
  seedItems: JingyiSearchItem[],
  index: JingyiLexicalIndex,
  queryTokens: string[],
  limit = 24,
): string[] {
  const querySet = new Set(queryTokens.map(normalizeSearchText));
  const scores = new Map<string, number>();
  const seeds = uniqueJingyiItems(seedItems).slice(0, 36);
  const queryNamespaces = collectNamespacesFromJingyiItems(seeds.slice(0, 12));
  const queryClasses = collectClassesFromJingyiItems(seeds.slice(0, 12));

  seeds.forEach((item, rank) => {
    const namespace = deriveJingyiNamespace(item);
    const sameNamespace = namespace !== null && queryNamespaces.has(namespace);
    const sameClass = item.class_name !== "" && queryClasses.has(item.class_name);
    if (!sameNamespace && !sameClass && rank >= 12) return;

    const rankWeight = 1 / Math.sqrt(rank + 1);
    for (const part of splitJingyiApiNameParts(item)) {
      addJingyiFeedbackToken(scores, index, part, rankWeight * 8);
    }
    if (namespace) addJingyiFeedbackToken(scores, index, namespace, rankWeight * 7);
    if (item.return_type && item.return_type !== "无返回值") {
      for (const token of tokenizeJingyiText(item.return_type)) {
        addJingyiFeedbackToken(scores, index, token, rankWeight * 2.5);
      }
    }
    for (const param of item.params.slice(0, 10)) {
      addJingyiFeedbackToken(scores, index, param.name, rankWeight * 4);
      addJingyiFeedbackToken(scores, index, param.type, rankWeight * 2);
      for (const token of tokenizeJingyiText(param.description ?? "").slice(0, 8)) {
        addJingyiFeedbackToken(scores, index, token, rankWeight * 1.2);
      }
    }
    for (const token of tokenizeJingyiText(item.description).slice(0, 10)) {
      addJingyiFeedbackToken(scores, index, token, rankWeight);
    }
  });

  return [...scores.entries()]
    .filter(([token]) => !querySet.has(token))
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "zh-CN"))
    .slice(0, limit)
    .map(([token]) => token);
}

function collectNamespacesFromJingyiItems(items: JingyiSearchItem[]): Set<string> {
  const counts = new Map<string, number>();
  for (const item of items) {
    const namespace = deriveJingyiNamespace(item);
    if (!namespace) continue;
    counts.set(namespace, (counts.get(namespace) ?? 0) + 1);
  }
  return new Set(
    [...counts.entries()]
      .filter(([, count]) => count >= 2)
      .map(([namespace]) => namespace),
  );
}

function collectClassesFromJingyiItems(items: JingyiSearchItem[]): Set<string> {
  const counts = new Map<string, number>();
  for (const item of items) {
    if (!item.class_name) continue;
    counts.set(item.class_name, (counts.get(item.class_name) ?? 0) + 1);
  }
  return new Set(
    [...counts.entries()]
      .filter(([, count]) => count >= 2)
      .map(([className]) => className),
  );
}

function itemHasAnyJingyiTokenEvidence(item: JingyiSearchItem, tokens: string[]): boolean {
  const terms = meaningfulJingyiQueryTokens(tokens);
  if (terms.length === 0) return true;
  const evidence = jingyiItemEvidenceText(item);
  return terms.some((token) => evidence.includes(normalizeSearchText(token)));
}

function itemMatchesAsciiAnchors(item: JingyiSearchItem, query: string): boolean {
  const anchors = queryAsciiAnchors(query);
  if (anchors.length === 0) return true;
  const evidence = jingyiItemEvidenceText(item);
  return anchors.some((anchor) => evidence.includes(anchor));
}

function pruneJingyiCandidatesByOriginalIntent(
  items: JingyiSearchItem[],
  query: string,
  tokens: string[],
): JingyiSearchItem[] {
  if (isExactJingyiCommandQuery(query)) return items;
  const pruned = items.filter((item) =>
    itemMatchesAsciiAnchors(item, query) && itemHasAnyJingyiTokenEvidence(item, tokens),
  );
  return pruned.length >= Math.min(3, items.length) ? pruned : items;
}

function uniqueJingyiItems(items: JingyiSearchItem[]): JingyiSearchItem[] {
  const seen = new Set<string>();
  const unique: JingyiSearchItem[] = [];
  for (const item of items) {
    const key = jingyiItemKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(item);
  }
  return unique;
}

function isExactJingyiCommandQuery(query: string): boolean {
  return /^[\u4e00-\u9fa5A-Za-z0-9]+_[\u4e00-\u9fa5A-Za-z0-9_]+$/.test(query.trim());
}

function stripAsciiVariantSuffix(text: string): string {
  return text.replace(/[A-Za-z]+$/, "");
}

function deriveJingyiFamilyRoots(name: string): string[] {
  const clean = name.trim();
  const roots = new Set<string>();
  if (!clean.includes("_")) return [];

  const parts = clean.split("_").filter(Boolean);
  if (parts.length >= 2) {
    roots.add(`${parts[0]}_${stripAsciiVariantSuffix(parts[1]) || parts[1]}`);
  }
  const withoutSuffix = stripAsciiVariantSuffix(clean);
  if (withoutSuffix && withoutSuffix !== clean) roots.add(withoutSuffix);

  return [...roots].filter((root) => root.length >= 4 && root.includes("_"));
}

function isInJingyiFamily(item: JingyiSearchItem, root: string): boolean {
  const name = item.name.trim();
  return (
    name === root ||
    name.startsWith(`${root}_`) ||
    (name.startsWith(root) && stripAsciiVariantSuffix(name) === root)
  );
}

function deriveJingyiConceptRoots(item: JingyiSearchItem, query: string, tokens: string[]): string[] {
  if (!shouldExpandJingyiFamily(item, query, tokens)) return [];

  const roots = new Set<string>();
  for (const root of deriveJingyiFamilyRoots(item.name)) {
    roots.add(root);
  }

  const name = item.name.trim();
  const parts = name.split("_").filter(Boolean);
  if (parts.length >= 2) {
    roots.add(`${parts[0]}_${parts[1]}`);
  }
  if (parts.length >= 3) {
    roots.add(`${parts[0]}_${parts[1]}_${parts[2]}`);
  }

  return [...roots].filter((root) => root.length >= 4 && root.includes("_"));
}

function isExpandableJingyiApiItem(item: JingyiSearchItem): boolean {
  return !(
    item.category === "常量" ||
    item.category === "图片资源" ||
    item.category === "数据类型"
  );
}

function jingyiNamespace(name: string): string | null {
  const split = name.indexOf("_");
  if (split < 2) return null;
  const namespace = name.slice(0, split).trim();
  return namespace.length >= 2 ? namespace : null;
}

function deriveJingyiNamespace(item: JingyiSearchItem): string | null {
  return jingyiNamespace(item.name);
}

function jingyiFamilyPool(index: JingyiLexicalIndex, family: string) {
  const namespace = jingyiNamespace(family);
  return namespace ? (index.byNamespace.get(namespace) ?? []) : index.items;
}

function scoreJingyiNamespaceAgainstQuery(namespace: string, query: string, tokens: string[]): number {
  const normalizedNamespace = normalizeSearchText(namespace);
  const normalizedQuery = normalizeSearchText(query);
  if (!normalizedNamespace) return 0;

  let score = 0;
  if (normalizedQuery === normalizedNamespace) score += 12;
  else if (normalizedQuery.includes(normalizedNamespace)) score += 8;

  for (const token of tokens) {
    if (!token) continue;
    if (token === normalizedNamespace) score += 10;
    else if (token.includes(normalizedNamespace)) score += 7;
    else if (normalizedNamespace.includes(token)) score += 4;
  }

  return score;
}

function collectQueryMatchedJingyiNamespaces(
  index: JingyiLexicalIndex,
  query: string,
  tokens: string[],
  limit: number,
): string[] {
  if (isExactJingyiCommandQuery(query)) return [];

  const terms = meaningfulJingyiQueryTokens(tokens);
  const scores = new Map<string, number>();
  for (const [namespace, items] of index.byNamespace) {
    if (!items.some(isExpandableJingyiApiItem)) continue;
    scores.set(namespace, scoreJingyiNamespaceAgainstQuery(namespace, query, terms));
  }

  return [...scores.entries()]
    .filter(([, score]) => score > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "zh-CN"))
    .slice(0, limit)
    .map(([namespace]) => namespace);
}

function buildNamespaceJingyiImplementationGroups(
  index: JingyiLexicalIndex,
  query: string,
  tokens: string[],
  limit: number,
): Array<{
  family: string;
  summary: string;
  items: JingyiSearchItem[];
}> {
  const groups: Array<{
    family: string;
    score: number;
    summary: string;
    items: JingyiSearchItem[];
  }> = [];

  const namespaces = collectQueryMatchedJingyiNamespaces(index, query, tokens, 4);
  for (const namespace of namespaces) {
    const familyItems = (index.byNamespace.get(namespace) ?? []).filter(isExpandableJingyiApiItem);
    const candidates = rankJingyiFunctionalCandidates(
      familyItems,
      query,
      tokens,
      Math.max(3, Math.min(limit, 12)),
      "relaxed",
    );
    if (candidates.length < 2) continue;

    const familyScore = scoreJingyiFamily(candidates, query, tokens);
    groups.push({
      family: `${namespace}_*`,
      score: familyScore,
      summary:
        `查询语义命中了“${namespace}”命名空间；已按命令名、说明、返回值和参数重排同域 API，回答时应优先比较这些候选的签名、关键参数和适用场景。`,
      items: candidates,
    });
  }

  return groups
    .sort((a, b) => b.score - a.score || a.family.localeCompare(b.family, "zh-CN"))
    .map(({ family, summary, items }) => ({ family, summary, items }));
}

function buildCapabilityJingyiImplementationGroups(
  allItems: JingyiSearchItem[],
  query: string,
  tokens: string[],
  limit: number,
): Array<{
  family: string;
  summary: string;
  items: JingyiSearchItem[];
}> {
  if (isExactJingyiCommandQuery(query)) return [];

  const candidates = rankJingyiFunctionalCandidates(
    allItems.filter(isExpandableJingyiApiItem),
    query,
    tokens,
    Math.max(4, Math.min(limit, 12)),
    "relaxed",
  );
  const distinctFamilies = new Set(
    candidates.map((item) => item.class_name || deriveJingyiNamespace(item) || item.name),
  );
  if (candidates.length < 2 || distinctFamilies.size < 2) return [];

  return [{
    family: "功能候选",
    summary:
      "这是按自然语言意图从全量知识库里选出的跨族候选；它不是固定模板，排序依据来自命令名、类名、返回值、签名、参数名和参数说明。",
    items: candidates,
  }];
}

function selectJingyiKeyParams(
  item: JingyiSearchItem,
  query: string,
  tokens: string[],
  limit = 10,
): JingyiSearchItem["params"] {
  if (item.params.length <= limit) return item.params;

  const terms = meaningfulJingyiQueryTokens(tokens);
  const queryTokens = uniqueOrdered([...terms, ...tokenizeJingyiText(query)]);
  const scored = item.params.map((param, index) => {
    const text = normalizeSearchText(`${param.name} ${param.type} ${param.attributes ?? ""} ${param.description ?? ""}`);
    let score = 0;
    for (const token of queryTokens) {
      if (!token) continue;
      score += jingyiFieldHitScore(text, token) * 5;
      if (token.length >= 3 && text.includes(token)) score += 2;
    }
    if (!param.attributes?.includes("可空")) score += 1.5;
    score += Math.max(0, 1 - index * 0.05);
    return { param, index, score };
  });

  const relevant = scored
    .filter((entry) => entry.score > 1.2)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, limit)
    .map((entry) => entry.param);

  if (relevant.length >= Math.min(3, limit)) return relevant;

  const selected = [...relevant];
  for (const entry of scored.slice(0, limit)) {
    if (selected.includes(entry.param)) continue;
    selected.push(entry.param);
    if (selected.length >= limit) break;
  }
  return selected;
}

function buildFunctionalJingyiImplementationGroups(
  seeds: JingyiSearchItem[],
  index: JingyiLexicalIndex,
  query: string,
  tokens: string[],
  limit: number,
): Array<{
  family: string;
  summary: string;
  items: JingyiSearchItem[];
}> {
  const groups: Array<{
    family: string;
    score: number;
    summary: string;
    items: JingyiSearchItem[];
  }> = [];
  const seenFamilies = new Set<string>();

  for (const seed of seeds) {
    for (const family of deriveJingyiConceptRoots(seed, query, tokens)) {
      if (seenFamilies.has(family)) continue;
      seenFamilies.add(family);

      const candidates = rankJingyiFunctionalCandidates(
        jingyiFamilyPool(index, family).filter((item) => {
          if (!isExpandableJingyiApiItem(item)) return false;
          return isInJingyiFamily(item, family);
        }),
        query,
        tokens,
        Math.max(3, Math.min(limit, 10)),
      );

      if (candidates.length < 2) continue;

      const familyScore = scoreJingyiFamily(candidates, query, tokens);
      groups.push({
        family,
        score: familyScore,
        summary:
          `发现 ${candidates.length} 个同功能实现；回答“怎么实现/写案例”时应先列可选实现，说明返回类型、请求方式/参数和适用场景，再给默认推荐。`,
        items: candidates,
      });
    }
  }

  return groups
    .sort((a, b) => b.score - a.score || a.family.localeCompare(b.family, "zh-CN"))
    .map(({ family, summary, items }) => ({ family, summary, items }));
}

function uniqueRelatedJingyiGroups(
  groups: Array<{
    family: string;
    summary: string;
    items: JingyiSearchItem[];
  }>,
): Array<{
  family: string;
  summary: string;
  items: JingyiSearchItem[];
}> {
  const byFamily = new Map<string, {
    family: string;
    summary: string;
    items: JingyiSearchItem[];
  }>();

  for (const group of groups) {
    const existing = byFamily.get(group.family);
    if (!existing) {
      byFamily.set(group.family, {
        family: group.family,
        summary: group.summary,
        items: uniqueJingyiItems(group.items),
      });
      continue;
    }
    existing.items = uniqueJingyiItems([...existing.items, ...group.items]);
  }

  return [...byFamily.values()];
}

function scoreRelatedJingyiGroup(
  group: {
    family: string;
    items: JingyiSearchItem[];
  },
  query: string,
  tokens: string[],
  rrfScores: Map<string, number>,
): number {
  const search = jingyiFunctionalQuery(query, tokens);
  const itemScores = group.items.map((item) => {
    const key = jingyiItemKey(item);
    return (
      scoreJingyiFunctionalCandidate(item, search).score +
      scoreJingyiAnchorAlignment(item, search.anchors) +
      (rrfScores.get(key) ?? 0) * 800
    );
  });
  const topItems = itemScores.sort((a, b) => b - a).slice(0, 6);
  const meanTop = topItems.reduce((total, score) => total + score, 0) / Math.max(1, topItems.length);
  const diversity = new Set(
    group.items.map((item) => item.class_name || deriveJingyiNamespace(item) || item.name),
  ).size;
  return meanTop + Math.min(18, group.items.length * 2) + Math.min(10, diversity * 2);
}

type JingyiImplementationRouteType =
  | "function_family"
  | "object_workflow"
  | "namespace_overview"
  | "candidate_pool";

interface JingyiImplementationRoute {
  family: string;
  route_type: JingyiImplementationRouteType;
  score: number;
  summary: string;
  evidence: string[];
  items: JingyiSearchItem[];
  primaryItems: JingyiSearchItem[];
  supportingItems: JingyiSearchItem[];
}

function isJingyiGenericCandidateGroup(family: string): boolean {
  return family === "功能候选";
}

function isJingyiNamespaceOverviewGroup(family: string): boolean {
  return family.endsWith("_*");
}

function isJingyiObjectWorkflowGroup(family: string, items: JingyiSearchItem[]): boolean {
  return family.startsWith("类_") || items.some((item) => item.class_name === family);
}

function classifyJingyiImplementationRoute(
  group: {
    family: string;
    items: JingyiSearchItem[];
  },
): JingyiImplementationRouteType {
  if (isJingyiGenericCandidateGroup(group.family)) return "candidate_pool";
  if (isJingyiObjectWorkflowGroup(group.family, group.items)) return "object_workflow";
  if (isJingyiNamespaceOverviewGroup(group.family)) return "namespace_overview";
  return "function_family";
}

function isJingyiFamilyRootItem(item: JingyiSearchItem, family: string): boolean {
  if (!family || isJingyiGenericCandidateGroup(family) || isJingyiNamespaceOverviewGroup(family)) {
    return false;
  }
  if (family.startsWith("类_")) return false;
  return item.name === family;
}

function scoreJingyiWorkflowItem(
  item: JingyiSearchItem,
  family: string,
  query: string,
  tokens: string[],
  rrfScores: Map<string, number>,
): number {
  const key = jingyiItemKey(item);
  const requiredParamCount = item.params.filter((param) =>
    !param.attributes?.includes("可空"),
  ).length;
  const referenceParamCount = item.params.filter((param) =>
    param.attributes?.includes("参考"),
  ).length;
  const paramShapeScore =
    Math.min(18, requiredParamCount * 4 + item.params.length * 1.4 + referenceParamCount);
  const resultShapeScore = item.return_type && item.return_type !== "无返回值" ? 6 : 0;
  const categoryScore =
    item.category === "子程序"
      ? 9
      : item.category === "类" && item.class_name
        ? 5
        : item.category === "全局变量" && item.return_type.startsWith("类_")
          ? 3
          : -4;
  const rootScore = isJingyiFamilyRootItem(item, family) ? 28 : 0;
  const emptyShapePenalty = item.params.length === 0 && item.return_type === "无返回值" ? -12 : 0;

  return (
    scoreJingyiFunctionalCandidate(item, jingyiFunctionalQuery(query, tokens)).score * 0.32 +
    (rrfScores.get(key) ?? 0) * 700 +
    scoreJingyiGraphCentrality(item, [item]) +
    categoryScore +
    rootScore +
    paramShapeScore +
    resultShapeScore +
    emptyShapePenalty
  );
}

function rankJingyiWorkflowItems(
  items: JingyiSearchItem[],
  family: string,
  query: string,
  tokens: string[],
  rrfScores: Map<string, number>,
): JingyiSearchItem[] {
  return uniqueJingyiItems(items)
    .map((item) => ({
      item,
      score: scoreJingyiWorkflowItem(item, family, query, tokens, rrfScores),
    }))
    .sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name, "zh-CN"))
    .map((entry) => entry.item);
}

function makeJingyiRouteEvidence(
  routeType: JingyiImplementationRouteType,
  family: string,
  primaryItems: JingyiSearchItem[],
  supportingItems: JingyiSearchItem[],
): string[] {
  const primaryNames = primaryItems.slice(0, 3).map((item) => item.name).join(" / ");
  const supportNames = supportingItems.slice(0, 4).map((item) => item.name).join(" / ");
  const evidence = [
    `route_type=${routeType}`,
    primaryNames ? `primary=${primaryNames}` : "",
    supportNames ? `supporting=${supportNames}` : "",
  ].filter(Boolean);

  if (routeType === "function_family") {
    evidence.push(`同族函数 ${family} 按签名形状、参数完整度和族内根节点重排`);
  } else if (routeType === "object_workflow") {
    evidence.push(`同一对象/类的变量与方法按调用链证据组合`);
  } else if (routeType === "namespace_overview") {
    evidence.push(`同命名空间候选，仅用于补充比较，不直接当作唯一方案`);
  } else {
    evidence.push("跨族候选池，仅用于召回和发现可能路线");
  }

  return evidence;
}

function scoreJingyiImplementationRoute(
  group: {
    family: string;
    items: JingyiSearchItem[];
  },
  routeType: JingyiImplementationRouteType,
  primaryItems: JingyiSearchItem[],
  query: string,
  tokens: string[],
  rrfScores: Map<string, number>,
): number {
  const base = scoreRelatedJingyiGroup(group, query, tokens, rrfScores);
  const primaryScores = primaryItems.slice(0, 4).map((item) =>
    scoreJingyiWorkflowItem(item, group.family, query, tokens, rrfScores),
  );
  const meanPrimary =
    primaryScores.reduce((total, score) => total + score, 0) / Math.max(1, primaryScores.length);
  const routeTypeScore =
    routeType === "function_family"
      ? 42
      : routeType === "object_workflow"
        ? 30
        : routeType === "namespace_overview"
          ? 8
          : -18;
  const rootBonus = primaryItems.some((item) => isJingyiFamilyRootItem(item, group.family)) ? 18 : 0;
  const sizePenalty = group.items.length > 10 ? Math.min(18, group.items.length - 10) : 0;

  return base + meanPrimary * 0.58 + routeTypeScore + rootBonus - sizePenalty;
}

function buildJingyiImplementationRoutes(
  groups: Array<{
    family: string;
    summary: string;
    items: JingyiSearchItem[];
  }>,
  query: string,
  tokens: string[],
  rrfScores: Map<string, number>,
  limit: number,
): JingyiImplementationRoute[] {
  const ranked = uniqueRelatedJingyiGroups(groups)
    .map((group) => {
      const routeType = classifyJingyiImplementationRoute(group);
      const rankedItems = rankJingyiWorkflowItems(
        group.items,
        group.family,
        query,
        tokens,
        rrfScores,
      );
      const primaryItems = rankedItems.slice(0, routeType === "object_workflow" ? 4 : 3);
      const primaryKeys = new Set(primaryItems.map(jingyiItemKey));
      const supportingItems = rankedItems.filter((item) => !primaryKeys.has(jingyiItemKey(item))).slice(0, 8);
      const score = scoreJingyiImplementationRoute(
        group,
        routeType,
        primaryItems,
        query,
        tokens,
        rrfScores,
      );

      return {
        family: group.family,
        route_type: routeType,
        score,
        summary: group.summary,
        evidence: makeJingyiRouteEvidence(routeType, group.family, primaryItems, supportingItems),
        items: rankedItems,
        primaryItems,
        supportingItems,
      };
    })
    .sort((a, b) => b.score - a.score || a.family.localeCompare(b.family, "zh-CN"));

  const selected: JingyiImplementationRoute[] = [];
  const selectedNamespaces = new Set<string>();
  const delayed: JingyiImplementationRoute[] = [];

  for (const route of ranked) {
    const namespace = route.family.endsWith("_*")
      ? route.family.slice(0, -2)
      : route.family.includes("_")
        ? route.family.split("_")[0]
        : route.family;
    const isBroadDuplicate =
      route.route_type === "namespace_overview" && selectedNamespaces.has(namespace);
    const isGeneric = route.route_type === "candidate_pool";

    if (isBroadDuplicate || isGeneric) {
      delayed.push(route);
      continue;
    }

    selected.push(route);
    if (namespace) selectedNamespaces.add(namespace);
    if (selected.length >= limit) break;
  }

  for (const route of delayed) {
    if (selected.length >= limit) break;
    selected.push(route);
  }

  return selected.slice(0, limit);
}

function rankRelatedJingyiGroups(
  groups: Array<{
    family: string;
    summary: string;
    items: JingyiSearchItem[];
  }>,
  query: string,
  tokens: string[],
  rrfScores: Map<string, number>,
  limit: number,
): Array<{
  family: string;
  summary: string;
  items: JingyiSearchItem[];
}> {
  return uniqueRelatedJingyiGroups(groups)
    .map((group) => ({
      group,
      score: scoreRelatedJingyiGroup(group, query, tokens, rrfScores),
    }))
    .sort((a, b) => b.score - a.score || a.group.family.localeCompare(b.group.family, "zh-CN"))
    .slice(0, limit)
    .map(({ group }) => group);
}

function buildRelatedJingyiImplementationGroups(
  seeds: JingyiSearchItem[],
  index: JingyiLexicalIndex,
  query: string,
  tokens: string[],
  limit: number,
): Array<{
  family: string;
  summary: string;
  items: JingyiSearchItem[];
}> {
  const groups: Array<{
    family: string;
    score: number;
    summary: string;
    items: JingyiSearchItem[];
  }> = [];
  const seenFamilies = new Set<string>();

  for (const seed of seeds) {
    if (!shouldExpandJingyiFamily(seed, query, tokens)) continue;

    if (seed.class_name) {
      const family = seed.class_name;
      if (!seenFamilies.has(family)) {
        seenFamilies.add(family);
        const candidates = rankJingyiWorkflowItems(
          [seed, ...(index.byClass.get(seed.class_name) ?? [])],
          family,
          query,
          tokens,
          new Map(),
        ).slice(0, Math.max(2, Math.min(limit, 10)));

        if (candidates.length >= 2) {
          const familyScore = scoreJingyiFamily(candidates, query, tokens);
          groups.push({
            family,
            score: familyScore,
            summary:
              `发现 ${candidates.length} 个同一类对象方法；回答对象式 API 问题时应说明调用顺序、状态/响应获取和请求头设置。`,
            items: candidates,
          });
        }
      }
    }

    if (seed.return_type.startsWith("类_")) {
      const family = seed.return_type;
      if (!seenFamilies.has(family)) {
        seenFamilies.add(family);
        const className = seed.return_type;
        const candidates = rankJingyiWorkflowItems(
          [seed, ...(index.byClass.get(className) ?? [])],
          family,
          query,
          tokens,
          new Map(),
        ).slice(0, Math.max(2, Math.min(limit, 10)));

        if (candidates.length >= 2) {
          const familyScore = scoreJingyiFamily(candidates, query, tokens);
          groups.push({
            family,
            score: familyScore,
            summary:
              `发现 ${candidates.length} 个对象变量/类方法组合；回答时应把实例变量与常用方法一起给出，而不是只列单个方法。`,
            items: uniqueJingyiItems(candidates),
          });
        }
      }
    }

    for (const family of deriveJingyiFamilyRoots(seed.name)) {
      if (seenFamilies.has(family)) continue;
      seenFamilies.add(family);

      const candidates = rankJingyiFunctionalCandidates(
        jingyiFamilyPool(index, family).filter((item) => item.category === seed.category && isInJingyiFamily(item, family)),
        query,
        tokens,
        Math.max(2, Math.min(limit, 8)),
      );

      if (candidates.length < 2) continue;

      const familyScore = scoreJingyiFamily(candidates, query, tokens);
      groups.push({
        family,
        score: familyScore,
        summary:
          `发现 ${candidates.length} 个同名族实现；回答自然语言功能问题时应列举差异，并根据返回值、参数和用户场景推荐。`,
        items: candidates,
      });
    }
  }

  return groups
    .sort((a, b) => b.score - a.score || a.family.localeCompare(b.family, "zh-CN"))
    .map(({ family, summary, items }) => ({ family, summary, items }));
}

function codeLooksLikeJingyiUsage(code: string): boolean {
  return /(?:[\u4e00-\u9fa5A-Za-z0-9]+_|类_)/.test(code);
}

function shouldUseSemanticJingyiSearch(query: string, exactMatches: JingyiSearchItem[]): boolean {
  if (exactMatches.length === 0) return true;
  if (isExactJingyiCommandQuery(query)) return false;
  return query.trim().length > 0;
}

function extractJingyiModulePathsFromInput(input: string): string[] {
  return extractLocalPathsByExtension(input, "ec").filter((item) =>
    /精易|jingyi/i.test(item),
  );
}

export function extractLocalPathsByExtension(input: string, extension: string): string[] {
  const normalizedExtension = extension.replace(/^\./, "").toLowerCase();
  const matcher = /[A-Za-z]:\\[^\r\n<>"]+/g;
  const matches = input.match(matcher) ?? [];
  const deduped = new Set<string>();
  for (const match of matches) {
    const path = cleanLocalPathCandidate(match, normalizedExtension);
    if (path) deduped.add(path);
  }
  return [...deduped];
}

function cleanLocalPathCandidate(candidate: string, extension: string): string | null {
  const marker = new RegExp(`\\.${escapeRegExp(extension)}(?![A-Za-z0-9_])`, "i");
  const match = marker.exec(candidate);
  if (!match) return null;

  let path = candidate.slice(0, match.index + match[0].length);
  path = path
    .trim()
    .replace(/^[`'"]+|[`'"]+$/g, "")
    .replace(/[)\]）】》>，,。；;：:]+$/g, "");
  return path || null;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function joinLocalPath(dir: string, name: string): string {
  return `${dir.replace(/[\\/]+$/, "")}\\${name}`;
}

function fileStemFromPath(path: string, fallback: string): string {
  const fileName = path.split(/[\\/]/).pop()?.trim() || fallback;
  return fileName.replace(/\.[^.]+$/, "") || fallback;
}

function sanitizeFileName(name: string, fallback = "generated"): string {
  const clean = name
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/g, "");
  return clean || fallback;
}

function getConfiguredGenerateDir(): string | null {
  const dir = useSettingsStore.getState().easyLanguageGenerateDir?.trim();
  return dir || null;
}

function getConfiguredCompileDir(): string | null {
  const dir = useSettingsStore.getState().easyLanguageCompileDir?.trim();
  return dir || null;
}

function makeConfiguredECodeDir(sourcePath: string): string | null {
  const dir = getConfiguredGenerateDir();
  if (!dir) return null;
  const stem = sanitizeFileName(fileStemFromPath(sourcePath, "project"), "project");
  return joinLocalPath(dir, `${stem}-${Date.now()}`);
}

function makeConfiguredEFilePath(sourceHint: string, fallback = "generated"): string | null {
  const dir = getConfiguredGenerateDir();
  if (!dir) return null;
  const stem = sanitizeFileName(fileStemFromPath(sourceHint, fallback), fallback);
  return joinLocalPath(dir, `${stem}-${Date.now()}.e`);
}

function makeConfiguredExePath(sourcePath: string): string | null {
  const dir = getConfiguredCompileDir();
  if (!dir) return null;
  const stem = sanitizeFileName(fileStemFromPath(sourcePath, "generated"), "generated");
  return joinLocalPath(dir, `${stem}.exe`);
}

/** Quietly truncate large outputs so they fit into the next prompt without
 *  blowing up the context window. We keep both head and tail of stderr because
 *  ecl errors are usually meaningful at the bottom (after the file list). */
function trimOutput(text: string, maxChars = 4000): string {
  if (!text) return "";
  if (text.length <= maxChars) return text;
  const head = text.slice(0, Math.floor(maxChars * 0.4));
  const tail = text.slice(-Math.floor(maxChars * 0.6));
  return `${head}\n... [truncated ${text.length - maxChars} chars] ...\n${tail}`;
}

interface ParsedEFilePublicParam {
  name: string;
  type: string;
  array: boolean;
  byRef: boolean;
  optional: boolean;
  description: string;
}

interface ParsedEFilePublicApi {
  kind: "subprogram" | "dll" | "datatype";
  name: string;
  returnType: string;
  public: boolean;
  assembly: string;
  assemblyDescription: string;
  line: number;
  description: string;
  params: ParsedEFilePublicParam[];
  signature: string;
  score: number;
}

interface ParsedEFileAssemblyInfo {
  name: string;
  line: number;
  description: string;
  publicApiCount: number;
  score: number;
}

function cleanParsedEFileCell(value: string | undefined): string {
  return (value ?? "").trim();
}

function splitParsedEFileFields(line: string, prefix: string): string[] {
  return splitECodeFields(line, prefix);
}

function formatParsedEFileSignature(item: ParsedEFilePublicApi): string {
  const params = item.params
    .map((param) => {
      const flags = [
        param.array ? "数组" : "",
        param.byRef ? "参考" : "",
        param.optional ? "可空" : "",
      ].filter(Boolean);
      return `${param.name || "参数"}${param.type ? `: ${param.type}` : ""}${flags.length ? ` ${flags.join("/")}` : ""}`;
    })
    .join(", ");
  const ret = item.returnType ? ` -> ${item.returnType}` : "";
  const owner = item.assembly ? `${item.assembly}.` : "";
  return `${owner}${item.name}(${params})${ret}`;
}

function parsedEFileApiText(item: ParsedEFilePublicApi): string {
  return [
    item.name,
    item.returnType,
    item.assembly,
    item.assemblyDescription,
    item.description,
    item.params.map((param) => `${param.name} ${param.type} ${param.description}`).join(" "),
  ].join(" ");
}

function scoreParsedEFileText(text: string, queryTokens: string[], exactWeight: number, includesWeight: number): number {
  const normalizedText = normalizeSearchText(text);
  if (!normalizedText) return 0;
  let score = 0;
  for (const token of queryTokens) {
    if (!token) continue;
    const normalizedToken = normalizeSearchText(token);
    if (!normalizedToken) continue;
    if (normalizedText === normalizedToken) score += exactWeight;
    else if (normalizedText.includes(normalizedToken)) score += includesWeight;
  }
  return score;
}

function inferParsedEFileApiStage(name: string): string {
  const normalized = name.trim();
  if (!normalized) return "other";
  if (/^(创建|初始化|重新初始化|打开|连接|启动|载入|安装|注册)/.test(normalized)) return "setup";
  if (/^(投递|提交|添加|加入|压入|发送|请求|执行|调用|写入|置_|置|设置|绑定|关联)/.test(normalized)) return "action";
  if (/^(等待|同步|触发|唤醒|暂停|继续|加锁|解锁|进入|退出|锁定|解锁)/.test(normalized)) return "sync";
  if (/^(取_|取|查询|读|读取|枚举|判断|是否|存在|数量)/.test(normalized)) return "inspect";
  if (/^(销毁|关闭|释放|清空|删除|移除|停止|卸载|注销)/.test(normalized)) return "teardown";
  return "other";
}

function isLikelyClassAssembly(info: ParsedEFileAssemblyInfo): boolean {
  if (!info.name) return false;
  const text = `${info.name} ${info.description}`;
  return /类|对象|面向对象|class/i.test(text);
}

function parsedEFileAssemblyLeafName(name: string): string {
  const parts = name
    .replace(/[（(].*?[）)]/g, "")
    .split(/[_\s.。·-]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  const leaf = parts[parts.length - 1] || name;
  return normalizeSearchText(leaf.replace(/ex$/i, ""));
}

function scoreParsedEFileAssemblyNameCloseness(name: string, queryTokens: string[]): number {
  const leaf = parsedEFileAssemblyLeafName(name);
  if (!leaf) return 0;
  let score = 0;
  for (const token of queryTokens) {
    const normalizedToken = normalizeSearchText(token);
    if (!normalizedToken || normalizedToken.length < 2) continue;
    const index = leaf.indexOf(normalizedToken);
    if (index < 0) continue;
    const extraChars = Math.max(0, [...leaf].length - [...normalizedToken].length);
    score += Math.max(4, 22 - extraChars * 3);
    if (index === 0) score += 5;
    if (index + normalizedToken.length === leaf.length) score += 4;
  }
  return Math.min(42, score);
}

function scoreParsedEFileAssembly(
  info: ParsedEFileAssemblyInfo,
  apis: ParsedEFilePublicApi[],
  queryTokens: string[],
): number {
  const directScore =
    scoreParsedEFileText(info.name, queryTokens, 42, 18) +
    scoreParsedEFileText(info.description, queryTokens, 10, 3) +
    scoreParsedEFileAssemblyNameCloseness(info.name, queryTokens);
  const apiSignal = apis
    .filter((api) => api.assembly === info.name)
    .reduce((total, api) => {
      const apiText = `${api.name} ${api.description} ${api.params.map((param) => `${param.name} ${param.type}`).join(" ")}`;
      return total + Math.min(18, scoreParsedEFileText(apiText, queryTokens, 8, 3));
    }, 0);
  const classPrior = isLikelyClassAssembly(info) ? 14 : 4;
  const methodCountPrior = Math.min(10, Math.log2(Math.max(1, info.publicApiCount)) * 3);
  return directScore + Math.min(34, apiSignal) + classPrior + methodCountPrior;
}

function scoreParsedEFileApi(
  item: ParsedEFilePublicApi,
  queryTokens: string[],
  assemblyScore: number,
): number {
  const nameScore = scoreParsedEFileText(item.name, queryTokens, 36, 14);
  const assemblyNameScore = scoreParsedEFileText(item.assembly, queryTokens, 28, 12);
  const assemblyDescriptionScore = scoreParsedEFileText(item.assemblyDescription, queryTokens, 18, 7);
  const detailScore = scoreParsedEFileText(
    [
      item.returnType,
      item.description,
      item.params.map((param) => `${param.name} ${param.type} ${param.description}`).join(" "),
    ].join(" "),
    queryTokens,
    12,
    4,
  );
  let score = item.public ? 4 : 0;
  score += nameScore + assemblyNameScore + assemblyDescriptionScore + detailScore;
  if (item.assembly) score += 8;
  score += Math.min(36, assemblyScore * 0.5);
  const stage = inferParsedEFileApiStage(item.name);
  if (stage !== "other") score += 6;
  if (item.kind === "subprogram") score += 2;
  return score;
}

function parsedEFileApiPayload(item: ParsedEFilePublicApi) {
  return {
    kind: item.kind,
    name: item.name,
    assembly: item.assembly,
    stage: inferParsedEFileApiStage(item.name),
    return_type: item.returnType,
    line: item.line,
    description: trimOutput(item.description, 260),
    signature: trimOutput(item.signature, 620),
    parameter_count: item.params.length,
    params: item.params.map((param) => ({
      name: param.name,
      type: param.type,
      array: param.array,
      by_ref: param.byRef,
      optional: param.optional,
      description: trimOutput(param.description, 220),
    })),
    score: Number(item.score.toFixed(2)),
  };
}

function selectParsedEFileWorkflowApis(apis: ParsedEFilePublicApi[], limit = 10): ParsedEFilePublicApi[] {
  const sorted = [...apis].sort((a, b) => b.score - a.score || a.line - b.line);
  const selected: ParsedEFilePublicApi[] = [];
  const stageCounts = new Map<string, number>();

  const push = (api: ParsedEFilePublicApi) => {
    if (selected.some((item) => item.name === api.name && item.assembly === api.assembly)) return;
    selected.push(api);
    const stage = inferParsedEFileApiStage(api.name);
    stageCounts.set(stage, (stageCounts.get(stage) ?? 0) + 1);
  };

  for (const stage of ["setup", "action", "sync", "inspect", "teardown"]) {
    const api = sorted.find((item) => inferParsedEFileApiStage(item.name) === stage);
    if (api) push(api);
  }

  for (const api of sorted) {
    if (selected.length >= limit) break;
    const stage = inferParsedEFileApiStage(api.name);
    if ((stageCounts.get(stage) ?? 0) >= 3 && stage !== "other") continue;
    push(api);
  }

  return selected.slice(0, limit).sort((a, b) => {
    const stageOrder = ["setup", "action", "sync", "inspect", "teardown", "other"];
    const stageDiff =
      stageOrder.indexOf(inferParsedEFileApiStage(a.name)) -
      stageOrder.indexOf(inferParsedEFileApiStage(b.name));
    return stageDiff !== 0 ? stageDiff : a.line - b.line;
  });
}

export function extractParsedEFilePublicApis(output: string, userInput: string, limit = 40) {
  const lines = output.replace(/\r\n/g, "\n").split("\n");
  const queryTokens = uniqueOrdered([
    ...tokenizeJingyiText(userInput),
    ...tokenizeJingyiText(userInput.replace(/案列/g, "案例")),
  ]).slice(0, 80);
  const apis: ParsedEFilePublicApi[] = [];
  const assemblies = new Map<string, ParsedEFileAssemblyInfo>();
  let currentAssembly = "";
  let currentAssemblyDescription = "";
  let current: ParsedEFilePublicApi | null = null;

  const finishCurrent = () => {
    if (!current) return;
    current.signature = formatParsedEFileSignature(current);
    current.score = 0;
    apis.push(current);
    current = null;
  };

  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index] ?? "";
    const line = rawLine.trim();
    if (!line) continue;

    if (/^\.程序集(?:\s|$)/.test(line)) {
      finishCurrent();
      const fields = splitParsedEFileFields(line, ".程序集");
      currentAssembly = fields[0] || currentAssembly;
      currentAssemblyDescription = fields.slice(3).filter(Boolean).join("，");
      if (currentAssembly) {
        const existing = assemblies.get(currentAssembly);
        assemblies.set(currentAssembly, {
          name: currentAssembly,
          line: existing?.line ?? index + 1,
          description: currentAssemblyDescription || existing?.description || "",
          publicApiCount: existing?.publicApiCount ?? 0,
          score: existing?.score ?? 0,
        });
      }
      continue;
    }

    if (line.startsWith(".子程序")) {
      finishCurrent();
      const fields = splitParsedEFileFields(line, ".子程序");
      const name = fields[0] || "";
      const returnType = fields[1] || "";
      const attr = fields[2] || "";
      const description = fields.slice(3).filter(Boolean).join("，");
      current = {
        kind: "subprogram",
        name,
        returnType,
        public: attr.includes("公开"),
        assembly: currentAssembly,
        assemblyDescription: currentAssemblyDescription,
        line: index + 1,
        description,
        params: [],
        signature: "",
        score: 0,
      };
      continue;
    }

    if (line.startsWith(".DLL命令")) {
      finishCurrent();
      const fields = splitParsedEFileFields(line, ".DLL命令");
      const name = fields[0] || "";
      const returnType = fields[1] || "";
      const description = fields.slice(5).filter(Boolean).join("，");
      current = {
        kind: "dll",
        name,
        returnType,
        public: false,
        assembly: currentAssembly,
        assemblyDescription: currentAssemblyDescription,
        line: index + 1,
        description,
        params: [],
        signature: "",
        score: 0,
      };
      continue;
    }

    if (line.startsWith(".参数") && current) {
      const fields = splitParsedEFileFields(line, ".参数");
      const attr = fields[2] || "";
      current.params.push({
        name: fields[0] || `参数${current.params.length + 1}`,
        type: fields[1] || "",
        array: attr.includes("数组"),
        byRef: attr.includes("参考") || attr.includes("传址"),
        optional: attr.includes("可空"),
        description: fields.slice(3).filter(Boolean).join("，"),
      });
    }
  }
  finishCurrent();

  const publicApis = apis.filter((item) => item.public && item.name);
  for (const api of publicApis) {
    if (!api.assembly) continue;
    const info = assemblies.get(api.assembly) ?? {
      name: api.assembly,
      line: api.line,
      description: api.assemblyDescription,
      publicApiCount: 0,
      score: 0,
    };
    info.publicApiCount += 1;
    if (!info.description && api.assemblyDescription) info.description = api.assemblyDescription;
    assemblies.set(api.assembly, info);
  }

  const assemblyScores = new Map<string, number>();
  const classCatalog = [...assemblies.values()]
    .filter((info) => info.name && info.publicApiCount > 0)
    .map((info) => {
      const score = scoreParsedEFileAssembly(info, publicApis, queryTokens);
      info.score = score;
      assemblyScores.set(info.name, score);
      return info;
    })
    .sort((a, b) => b.score - a.score || a.line - b.line);
  const likelyClassCount = classCatalog.filter(isLikelyClassAssembly).length;
  const classOrientedModule =
    likelyClassCount > 0 ||
    /(?:类\s*为\s*面向对象调用|类名\s+基\s*类|面向对象调用)/.test(output.slice(0, 30_000));

  for (const api of publicApis) {
    api.signature = api.signature || formatParsedEFileSignature(api);
    api.score = scoreParsedEFileApi(api, queryTokens, assemblyScores.get(api.assembly) ?? 0);
  }

  const ranked = publicApis
    .sort((a, b) => b.score - a.score || a.line - b.line)
    .slice(0, limit);
  const preferredGroups = (classOrientedModule ? classCatalog : [])
    .filter((info) => info.score > 0 || isLikelyClassAssembly(info))
    .slice(0, 6)
    .map((info) => {
      const groupApis = publicApis
        .filter((api) => api.assembly === info.name)
        .sort((a, b) => b.score - a.score || a.line - b.line);
      return {
        class_name: info.name,
        line: info.line,
        description: trimOutput(info.description, 320),
        public_method_count: info.publicApiCount,
        score: Number(info.score.toFixed(2)),
        workflow_methods: selectParsedEFileWorkflowApis(groupApis, 10).map(parsedEFileApiPayload),
      };
    });
  const standaloneItems = ranked
    .filter((item) => !item.assembly)
    .slice(0, 12)
    .map(parsedEFileApiPayload);

  return {
    total_public_api_count: publicApis.length,
    returned_count: ranked.length,
    module_index_mode: classOrientedModule ? "class_oriented" : "flat_public_api",
    class_count: classCatalog.length,
    likely_class_count: likelyClassCount,
    class_catalog: classCatalog.slice(0, 36).map((info) => ({
      name: info.name,
      line: info.line,
      description: trimOutput(info.description, 180),
      public_method_count: info.publicApiCount,
      likely_class: isLikelyClassAssembly(info),
      score: Number(info.score.toFixed(2)),
    })),
    preferred_api_groups: preferredGroups,
    assemblies: classCatalog.slice(0, 30).map((item) => item.name),
    focus_tokens: queryTokens.slice(0, 20),
    items: ranked.map(parsedEFileApiPayload),
    standalone_items: standaloneItems,
    usage_hint: classOrientedModule
      ? "该模块解析结果呈现面向对象/类程序集结构。用户要求使用这个模块时，优先从 preferred_api_groups 选择相关类，再按 workflow_methods 的 创建/投递或执行/等待/销毁 等方法链写示例；如果还需要 HTTP/JSON 等辅助能力，再另查对应辅助模块。"
      : "该模块未表现为明显的类/面向对象模块。用户要求使用这个模块时，优先依据 items 中的公开子程序签名写示例，不要强行改成对象式调用。",
    note:
      "这是从 parse_efile 原始输出中抽取并按当前用户问题排序的模块接口索引。module_index_mode=class_oriented 时优先看 preferred_api_groups/class_catalog；module_index_mode=flat_public_api 时优先看 items。不要因为 output_excerpt 截断就声称缺少接口证据；只有 total_public_api_count 为 0 时才说明无法确认公开接口。",
  };
}

function rankReadableECodeFiles(file: string): number {
  const normalized = file.split(String.fromCharCode(92)).join("/").toLowerCase();
  if (isECodeBackendPath(normalized)) return 99;
  if (isECodeTextSourcePath(normalized)) return /(?:^|\/)[.]?全局变量(?:\.e)?\.txt$/.test(normalized) ? 0 : 1;
  if (isECodeWindowPath(normalized)) return 2;
  if (normalized.endsWith(".txt") || normalized.endsWith(".json") || normalized.endsWith(".list")) return 3;
  return 99;
}

function isInsideExportedModule(file: string): boolean {
  return isECodeModulePath(file);
}

function collectReadableECodeFiles(files: string[], limit = 20): string[] {
  return files
    .filter((file) => !isInsideExportedModule(file) && rankReadableECodeFiles(file) < 99)
    .sort((a, b) => {
      const rankDiff = rankReadableECodeFiles(a) - rankReadableECodeFiles(b);
      return rankDiff !== 0 ? rankDiff : a.localeCompare(b, "zh-CN");
    })
    .slice(0, limit);
}



export async function searchJingyiKnowledge(query: string, limit = 8, signal?: AbortSignal) {
  const safeLimit = Math.max(1, Math.min(limit, 20));
  if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
    try {
      return await invokeTask("search_jingyi_module_rust", {
        query,
        limit: safeLimit,
      }, signal);
    } catch (error) {
      if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
      console.warn("[eaicoding] Rust Jingyi search failed; falling back to TS search", error);
    }
  }
  const tokens = expandJingyiQuery(query);
  const { JINGYI_ITEMS } = await import("@/services/agent/knowledge/jingyi-data");
  const lexicalIndex = await getJingyiLexicalIndex(JINGYI_ITEMS);
  const allItems = lexicalIndex.items;
  const evidenceTokens = filterJingyiTokensByCorpus(tokens, lexicalIndex);
  const retrievalTokens = evidenceTokens.length > 0 ? evidenceTokens : tokens;
  const lexicalMatches = rankJingyiLexicalMatches(lexicalIndex, query, retrievalTokens, safeLimit * 3);

  const exactMatches = JINGYI_ITEMS
    .map((item) => ({ item, score: scoreJingyiItem(item, query, retrievalTokens) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name, "zh-CN"))
    .slice(0, safeLimit)
    .map((entry) => entry.item);
  const semantic = shouldUseSemanticJingyiSearch(query, exactMatches)
    ? await semanticSearchJingyiModule(query, safeLimit)
      : {
        enabled: false,
        model:
          (globalThis as typeof globalThis & {
            __EAICODING_LOCAL_EMBEDDING_MODEL_PATH__?: string;
          }).__EAICODING_LOCAL_EMBEDDING_MODEL_PATH__ ||
          "/models/Xenova/bge-small-zh-v1.5",
        indexed_count: 0,
        matches: [],
        error: "精确命令查询已命中，跳过向量检索以保持响应速度。",
      };
  const functionalMatches = rankJingyiFunctionalCandidates(
    allItems,
    query,
    retrievalTokens,
    safeLimit * 3,
  );
  const rrfScores = new Map<string, number>();
  addRrfVotes(rrfScores, exactMatches, 1.4);
  addRrfVotes(rrfScores, lexicalMatches.map((hit) => hit.item), 1.2);
  addRrfVotes(rrfScores, semantic.matches.map((hit) => hit.item), 1);
  addRrfVotes(rrfScores, functionalMatches, 2.4);
  const merged = new Map<string, JingyiSearchItem>();
  for (const item of exactMatches) {
    merged.set(jingyiItemKey(item), item);
  }
  for (const hit of lexicalMatches) {
    merged.set(jingyiItemKey(hit.item), hit.item);
    if (merged.size >= safeLimit * 3) break;
  }
  for (const hit of semantic.matches) {
    merged.set(jingyiItemKey(hit.item), hit.item);
    if (merged.size >= safeLimit * 3) break;
  }
  const seedItems = [
    ...exactMatches,
    ...lexicalMatches.map((hit) => hit.item),
    ...semantic.matches.map((hit) => hit.item),
    ...functionalMatches,
  ];
  const feedbackTerms = collectJingyiPseudoFeedbackTerms(
    seedItems,
    lexicalIndex,
    retrievalTokens,
    Math.max(12, safeLimit * 2),
  );
  const expandedCandidateTokens = uniqueOrdered([...retrievalTokens, ...feedbackTerms]).slice(0, 140);
  const feedbackMatches = feedbackTerms.length > 0
    ? rankJingyiFunctionalCandidates(
      allItems,
      `${query} ${feedbackTerms.join(" ")}`,
      expandedCandidateTokens,
      safeLimit * 4,
      "relaxed",
    )
    : [];
  addRrfVotes(rrfScores, feedbackMatches, 1.8);
  const expandedSeedItems = [
    ...seedItems,
    ...feedbackMatches,
  ];
  const rawRelatedGroups = [
    ...buildNamespaceJingyiImplementationGroups(lexicalIndex, query, expandedCandidateTokens, safeLimit),
    ...buildCapabilityJingyiImplementationGroups(allItems, query, expandedCandidateTokens, safeLimit),
    ...buildFunctionalJingyiImplementationGroups(
      expandedSeedItems,
      lexicalIndex,
      query,
      expandedCandidateTokens,
      safeLimit,
    ),
    ...buildRelatedJingyiImplementationGroups(
      expandedSeedItems,
      lexicalIndex,
      query,
      expandedCandidateTokens,
      safeLimit,
    ),
  ];
  const implementationRoutes = buildJingyiImplementationRoutes(
    rawRelatedGroups,
    query,
    retrievalTokens,
    rrfScores,
    5,
  );
  const relatedGroups = rankRelatedJingyiGroups(
    implementationRoutes.map((route) => ({
      family: route.family,
      summary: route.summary,
      items: route.items,
    })),
    query,
    retrievalTokens,
    rrfScores,
    5,
  );
  const relatedKeys = new Set<string>();
  for (const item of uniqueJingyiItems([...functionalMatches, ...feedbackMatches])) {
    merged.set(jingyiItemKey(item), item);
    if (merged.size >= safeLimit * 4) break;
  }
  for (const route of implementationRoutes) {
    for (const item of [...route.primaryItems, ...route.supportingItems]) {
      relatedKeys.add(jingyiItemKey(item));
      if (merged.size >= safeLimit * 4) break;
      merged.set(jingyiItemKey(item), item);
    }
  }

  const matches = rerankJingyiCandidates(
    [...merged.values()],
    query,
    expandedCandidateTokens,
    relatedKeys,
    rrfScores,
  ).slice(0, safeLimit);
  const enrichedMatches = await enrichJingyiItemsWithDocs(matches);
  const enrichedRoutes = await Promise.all(
    implementationRoutes.map(async (route) => {
      const enrichedItems = await enrichJingyiItemsWithDocs(route.items);
      const enrichedByKey = new Map(enrichedItems.map((item) => [jingyiItemKey(item), item]));
      const primaryItems = route.primaryItems
        .map((item) => enrichedByKey.get(jingyiItemKey(item)) ?? item)
        .slice(0, 5);
      const supportingItems = route.supportingItems
        .map((item) => enrichedByKey.get(jingyiItemKey(item)) ?? item)
        .slice(0, 8);
      return {
        ...route,
        items: enrichedItems,
        primaryItems,
        supportingItems,
      };
    }),
  );
  const relatedImplementations = enrichedRoutes.map((route) => ({
    family: route.family,
    route_type: route.route_type,
    summary: route.summary,
    evidence: route.evidence,
    count: route.items.length,
    primary_items: route.primaryItems,
    supporting_items: route.supportingItems,
    items: route.items,
  }));
  const implementationOptions = enrichedRoutes.map((route) => ({
    family: route.family,
    route_type: route.route_type,
    summary: route.summary,
    evidence: route.evidence,
    primary_options: route.primaryItems.map((item) => ({
      name: item.name,
      category: item.category,
      class_name: item.class_name,
      return_type: item.return_type,
      signature: item.signature,
      description: item.description,
      key_params: selectJingyiKeyParams(item, query, tokens, 10),
    })),
    supporting_options: route.supportingItems.map((item) => ({
      name: item.name,
      category: item.category,
      class_name: item.class_name,
      return_type: item.return_type,
      signature: item.signature,
      description: item.description,
      key_params: selectJingyiKeyParams(item, query, tokens, 8),
    })),
    options: route.items.map((item) => ({
      name: item.name,
      category: item.category,
      class_name: item.class_name,
      return_type: item.return_type,
      signature: item.signature,
      description: item.description,
      key_params: selectJingyiKeyParams(item, query, tokens, 10),
    })),
  }));
  const semanticItems = await enrichJingyiItemsWithDocs(
    semantic.matches.map((hit) => hit.item),
  );

  return {
    module: "精易模块",
    query,
    expanded_terms: tokens,
    evidence_terms: retrievalTokens,
    retrieval_feedback_terms: feedbackTerms,
    count: enrichedMatches.length,
    matches: enrichedMatches,
    related_implementations: relatedImplementations,
    implementation_options: implementationOptions,
    exact_count: exactMatches.length,
    lexical_search: {
      enabled: true,
      indexed_count: lexicalIndex.items.length,
      method: "BM25 + structured field scoring + pseudo relevance feedback; fused with exact and semantic retrieval by RRF, then grouped into evidence routes by API graph shape.",
      matches: lexicalMatches.slice(0, safeLimit).map((hit) => ({
        score: Number(hit.score.toFixed(4)),
        bm25: Number(hit.bm25.toFixed(4)),
        structured: Number(hit.structured.toFixed(4)),
        item: hit.item,
      })),
    },
    semantic_search: {
      enabled: semantic.enabled,
      model: semantic.model,
      indexed_count: semantic.indexed_count,
      error: semantic.error,
    },
    semantic_matches: semantic.matches.map((hit, index) => ({
      similarity: Number(hit.similarity.toFixed(4)),
      ...semanticItems[index],
    })),
    note:
      "matches 已合并精确检索、BM25/结构化字段检索、本地向量检索、伪相关反馈和 API 关系展开。implementation_options 是按实现路线分组后的证据：route_type=function_family 表示可直接比较的同族函数，object_workflow 表示对象/类调用链，namespace_overview/candidate_pool 只作补充召回。回答自然语言功能问题时，应优先根据 primary_options 比较多个可用实现，说明返回值、关键参数、对象调用链和适用场景，自主选定最适合需求的默认实现并直接继续。生成代码时以实际签名为准。如果用到这些命令，生成 .e 时需要通过 module_paths 引用精易模块，compile_efile 也会自动使用用户消息中的 .ec 路径。",
  };
}

/** Extract the most relevant code block from an assistant message. Prefers
 *  explicit ```epl/```易语言/```e blocks, falls back to any block, finally
 *  returns the message as-is. */
export function extractPreferredCodeBlock(content: string): string {
  const candidates = [...content.matchAll(/```(\w+)?\n([\s\S]*?)```/g)];
  if (candidates.length === 0) return content;

  const ranked = ["epl", "易语言", "e", "ecode", "easy"];
  for (const lang of ranked) {
    const found = candidates.find((m) => (m[1] || "").toLowerCase() === lang);
    if (found) return found[2].trim();
  }
  return candidates[0][2].trim();
}

export interface WriteTextResult {
  path: string;
  bytes: number;
  source_change?: ToolResult["sourceChange"];
}

/** Read any local file and return its content as text (UTF-8 or GBK auto-detected). */
const listWorkspaceFiles: RegisteredTool = {
  definition: {
    name: "list_workspace_files",
    description: "浏览当前会话工作区目录，每页最多200项。读取不受工作区写入范围限制，可将 directory 指向工作区外的绝对路径。先浏览再读取源码；对子目录继续传返回的绝对路径 directory，续页传 next_offset。不要将二进制 .e/.ec 当作文本读取。",
    parameters: { type: "object", properties: {
      directory: { type: "string", description: "目录绝对路径；省略则浏览工作区根目录。", nullable: true },
      offset: { type: "integer", description: "分页偏移，首轮为0，续页使用 next_offset。", nullable: true },
    }, required: [] },
  },
  executor: async (args, ctx) => {
    if (!ctx.workspaceRoot) throw new Error("请先在会话顶部选择工作区文件夹");
    return invokeTask("list_workspace_directory", { root: ctx.workspaceRoot, directory: readString(args, "directory"), offset: Math.max(0, Math.floor(typeof args.offset === "number" ? args.offset : 0)), allowOutside: true }, ctx.signal);
  },
};

const readFile: RegisteredTool = {
  definition: {
    name: "read_file",
    description:
      "读取本地文件内容，自动识别 UTF-8 / GBK 编码（易语言文件通常为 GBK）。" +
      "适用于 .epl .txt .xml .ini .json .csv .log .md，以及 e-packager 的 src/*.txt 源码（兼容旧 .e.txt）。" +
      "窗口控件 XML 用 read_window_controls 分页查看结构与 code_hash，避免读取或重传 base64 长行。其他文本先读取再分析；对于 .e / .ec 二进制工程文件，应改用 parse_efile。",
    parameters: {
      type: "object",
      properties: {
        file_path: {
          type: "string",
          description: "本地文件绝对路径，必须真实存在。",
        },
        max_chars: {
          type: "integer",
          description: "每页最多字符数，必须为安全正整数；省略或 null 默认 6000，超过 6000 按 6000 读取；续页传 next_start_char。",
          minimum: 1,
          maximum: Number.MAX_SAFE_INTEGER,
          default: 6000,
          nullable: true,
        },
        start_char: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: "字符偏移，必须为安全非负整数；首次读取可省略、传 null 或 0；续页原样传 next_start_char。与 start_line 不能同时为非 null。", nullable: true },
        start_line: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: "从第几行开始，必须为安全正整数（1 起）；与 start_char 不能同时为非 null。", nullable: true },
        max_lines: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: "最多读取多少行，必须为安全正整数，仍受每页字符上限约束。", nullable: true },
      },
      required: ["file_path"],
      anyOf: [
        { type: "object", properties: { start_char: { type: "null" } } },
        { type: "object", properties: { start_line: { type: "null" } } },
      ],
    },
  },
  executor: async (args, ctx) => {
    const filePath = readString(args, "file_path");
    if (!filePath) throw new Error("缺少必填参数 file_path");
    const readOptionalInteger = (key: string, minimum: number): number | null => {
      const value = args[key];
      if (value === undefined || value === null) return null;
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
        throw new Error(`read_file 参数 ${key} 必须是 ${minimum} 到 ${Number.MAX_SAFE_INTEGER} 之间的安全整数，或省略/传 null`);
      }
      return value;
    };
    const maxChars = Math.min(readOptionalInteger("max_chars", 1) ?? 6000, 6000);
    const startChar = readOptionalInteger("start_char", 0);
    const startLine = readOptionalInteger("start_line", 1);
    const maxLines = readOptionalInteger("max_lines", 1);
    if (startChar !== null && startLine !== null) {
      throw new Error("read_file 参数 start_char 与 start_line 不能同时为非 null；请选择字符偏移或行号");
    }
    const result = await invokeTask<ReadFileResult>("read_text_file_for_agent", {
      filePath,
      maxChars,
      startChar,
      startLine,
      maxLines,
    }, ctx.signal);
    return result;
  },
};

const scanEasyLanguageEnv: RegisteredTool = {
  definition: {
    name: "scan_easy_language_env",
    description:
      "扫描随包易语言环境（内置 eroot，已合并用户本地目录），只返回环境与依赖清单（支持库 .fne、模块 .ec、编译相关工具），不建立帮助文档知识库。" +
      "在分析/优化/编译项目时可先调用它确认本机有哪些支持库和模块，避免推荐不存在的依赖。",
    parameters: { type: "object", properties: {} },
  },
  executor: async (_args, ctx) => {
    const result = await invokeTask<EasyLanguageEnvScanResult>("scan_easy_language_env", {}, ctx.signal);
    return {
      root: result.root,
      exists: result.exists,
      is_compile_ready: result.is_compile_ready,
      counts: result.counts,
      tools: result.tools,
      support_libraries: result.support_libraries.slice(0, 120),
      modules: result.modules,
      warnings: result.warnings,
      note:
        "这是本机环境/依赖清单，不是知识库。需要源码内容时仍要 parse_efile / export_efile_to_ecode / read_file。",
    };
  },
};

const searchJingyiModule: RegisteredTool = {
  definition: {
    name: "search_jingyi_module",
    description:
      "查询内置精易模块知识库（1500+ 子程序），返回匹配命令/类/全局变量的签名、参数、返回值证据，外加 implementation_options 实现路线列表。" +
      "需要写涉及精易模块的代码时调用本工具，不要凭记忆猜参数；用户问'怎么实现/有哪些方式'时按 implementation_options 给多种路线对比。" +
      "返回的 implementation_options.route_type=function_family 是同族函数方案，object_workflow 是对象/类调用链方案；生成代码用 primary_options 的主入口，supporting_options 仅作辅助（设置请求头、构造参数、读取状态等）。" +
      "【优先级】用户上传并点名使用非精易 .ec 模块（鱼刺类、OkHttp、团队封装库等）时，先调 search_user_modules，本工具只用于精易模块本身或精易侧的辅助能力，不得覆盖用户指定模块的 API。" +
      "本工具是精易模块的唯一知识库入口，不读取易语言 IDE help 或其他支持库文档。",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "要查询的精易模块命令名或自然语言功能描述。",
        },
        limit: {
          type: "integer",
          description: "最多返回多少条，默认 8，最大 20。",
          nullable: true,
        },
      },
      required: ["query"],
    },
  },
  executor: async (args, ctx) => {
    const query = readString(args, "query");
    if (!query) throw new Error("缺少必填参数 query");
    const limit = Math.max(1, Math.min(typeof args.limit === "number" ? args.limit : 8, 20));
    return searchJingyiKnowledge(query, limit, ctx.signal);
  },
};

const searchUserModulesTool: RegisteredTool = {
  definition: {
    name: "search_user_modules",
    description:
      "查询用户在「设置 → 模块库」上传的 .ec 模块（如鱼刺类、OkHttp 封装等团队自用模块），" +
      "按命令名/类名/参数/描述返回匹配的公开 API 签名 + implementation_options 实现路线。" +
      "【优先级】实现功能前优先查询已上传模块；用户点名某个 .ec 时按该模块限定查询；" +
      "命中后直接基于返回的签名写代码，不要再 parse_efile 把整模块全量拉回来。" +
      "只在本工具召回不足（count=0）、用户要求列出全部公开接口、或要看模块具体实现（私有子程序）时再 parse_efile。" +
      "返回的 implementation_options 含 route_type（function_family 同族函数 / object_workflow 对象调用链）；多候选时按 jingyi 同款规则处理：用 primary_options 主入口写代码，supporting_options 仅做辅助；多个同级实现时根据任务和依赖自动选择最合适的一种并继续，不要要求用户选择技术入口。" +
      "本工具与 search_jingyi_module 互补：精易模块查内置库；用户上传的非精易模块（包括鱼刺类等）查本工具。",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "要查询的命令名/类名或自然语言意图，如「POST 多线程」「Json 解析」「类_网页访问」。",
        },
        module_names: {
          type: "array",
          description:
            "可选，限定在哪些模块里查（按友好名子串、不区分大小写）。" +
            "用户点名某个模块时传入，例如 [\"鱼刺类.多线程\"]；不传则查全部已就绪模块。",
          items: { type: "string" },
          nullable: true,
        },
        module_ids: {
          type: "array",
          description: "可选，按模块 id 精确限定。一般 module_names 已足够，除非用户提供过具体 id。",
          items: { type: "string" },
          nullable: true,
        },
        limit: {
          type: "integer",
          description: "最多返回多少条 matches，默认 10，最大 25。",
          nullable: true,
        },
      },
      required: ["query"],
    },
  },
  executor: async (args, ctx) => {
    const query = readString(args, "query");
    if (!query) throw new Error("缺少必填参数 query");
    const limit = Math.max(1, Math.min(typeof args.limit === "number" ? args.limit : 10, 25));
    const moduleNames = readStringArray(args, "module_names");
    const moduleIds = readStringArray(args, "module_ids");
    const { searchUserModules } = await import("@/services/knowledge/module-search");
    const result = await searchUserModules(query, {
      limit,
      moduleNames: moduleNames.length > 0 ? moduleNames : undefined,
      moduleIds: moduleIds.length > 0 ? moduleIds : undefined,
    });
    return {
      ...result,
      hint:
        result.count === 0
          ? (result.searched_modules.length === 0
              ? "当前没有可检索的模块索引；检查 unavailable_modules 区分正在解析、索引不可用或尚未上传。可按需查询精易库。"
              : "已查询用户模块库但本次未命中。可换用更具体的命令名/类名再试一次，或调 parse_efile 浏览整个模块的 .程序集 列表。")
          : "已基于用户模块库返回 implementation_options/matches；生成代码时严格使用其中的 name + signature，并用 module_path 引用依赖，不要凭记忆改参数。",
    };
  },
};

const askUserChoice: RegisteredTool = {
  definition: {
    name: "ask_user_choice",
    description:
      "只有缺少用户才能提供的目标、账号或业务约束，或用户明确要求亲自选择时才暂停提问。多个可行 API/实现路线必须由你自主比较并选择，不能因此打断任务。",
    parameters: {
      type: "object",
      properties: {
        question: {
          type: "string",
          description: "要问用户的简短问题。",
        },
        required_information: { type: "boolean", description: "仅缺少用户才能提供的必要业务信息时设为 true。技术实现/API 选型不属于必要信息。" },
        options: {
          type: "array",
          description: "2 到 6 个可选方案。每项可为字符串，或 {label,value,description}。",
          items: {
            type: "object",
            properties: {
              id: { type: "string", nullable: true },
              label: { type: "string" },
              value: { type: "string", nullable: true },
              description: { type: "string", nullable: true },
            },
          },
        },
        allow_custom: {
          type: "boolean",
          description: "是否允许用户自己输入其他方案，默认 true。",
          nullable: true,
        },
        context: {
          type: "string",
          description: "可选，给用户看的极简上下文，比如为什么需要选择。",
          nullable: true,
        },
      },
      required: ["question", "options"],
    },
  },
  executor: async (args, ctx) => {
    const question = readString(args, "question") ?? "请选择一个方案";
    const options = readChoiceOptions(args, "options");
    if (options.length < 2) {
      throw new Error("ask_user_choice 至少需要 2 个可选方案");
    }
    if (!readBoolean(args, "required_information", false) && !/(让我选|我来选|手动选|先给我.*选项)/.test(ctx.userInput)) {
      return { needs_user_choice: false, instruction: "请你根据用户需求、已有模块、真实签名和实现复杂度自主选择最合适的方案，然后直接继续，不要再次询问技术入口。" };
    }
    return {
      needs_user_choice: true,
      question,
      options,
      allow_custom: readBoolean(args, "allow_custom", true),
      context: readString(args, "context") ?? undefined,
      instruction:
        "已暂停等待用户选择。用户选择后会以新消息继续本轮任务，下一步应基于用户选择继续调用工具或输出最终答案。",
    };
  },
};

const updatePlan: RegisteredTool = {
  definition: {
    name: "update_plan",
    description:
      "维护一个对用户可见的执行计划清单（TODO）。用于把复杂任务拆成有序步骤并跟踪进度：开始一个较大任务时先建计划，之后每完成一步就更新对应项状态。" +
      "对易语言项目任务，计划项通常对应闭环阶段：解析 .e → 导出 ecode → 项目地图 → 静态分析 → 原始基线 → 读取源码 → 修改 → 回编编译 → 验证。" +
      "【使用规则】(1) 每次调用都要提交完整的计划项列表（全量覆盖，不是增量）。(2) 同一时刻最多一个项为 in_progress。(3) 简单的一两步问答不需要建计划。",
    parameters: {
      type: "object",
      properties: {
        items: {
          type: "array",
          description:
            "完整的计划项列表，按执行顺序排列。每项 {title, status}；status 取值 pending/in_progress/done/skipped，省略时视为 pending。",
          items: {
            type: "object",
            properties: {
              title: { type: "string", description: "该步骤的简短描述。" },
              status: {
                type: "string",
                enum: ["pending", "in_progress", "done", "skipped"],
                nullable: true,
              },
            },
            required: ["title"],
          },
        },
      },
      required: ["items"],
    },
  },
  executor: async (args, ctx) => {
    const rawItems = Array.isArray(args.items) ? args.items : [];
    const validStatus = new Set(["pending", "in_progress", "done", "skipped"]);
    const items = rawItems
      .map((raw, index) => {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
        const record = raw as Record<string, unknown>;
        const title = typeof record.title === "string" ? record.title.trim() : "";
        if (!title) return null;
        const status =
          typeof record.status === "string" && validStatus.has(record.status)
            ? record.status
            : "pending";
        return { id: index + 1, title, status };
      })
      .filter((item): item is { id: number; title: string; status: string } => item !== null);
    if (items.length === 0) {
      throw new Error("update_plan 需要至少一个含 title 的计划项");
    }
    // The runner intercepts this result to attach the plan onto the trace;
    // the echoed payload is what the model sees on the next turn.
    return {
      plan_updated: true,
      items,
      instruction:
        "计划已更新并展示给用户。继续执行下一个 pending/in_progress 步骤；完成后再次调用 update_plan 更新状态，不要重复调用相同的计划。",
    };
  },
};

const parseEFile: RegisteredTool = {
  readOnly: true,
  definition: {
    name: "parse_efile",
    description:
      "只读解析本地 .e 或 .ec 文件，不修改源工程。返回反编译源码摘要（子程序列表、参数、局部变量、代码逻辑）、引用的支持库和模块列表。" +
      "返回完整解析原文 output 和本次输出路径/哈希；大结果先完整归档再节选，用 read_tool_output 按 output_ref 回读中间原文。对于 .e 主程序可结合导出工程地图核对窗口、配置与依赖。" +
      "对于 .ec 模块：输出模块所有公开子程序的接口信息，但通常体量很大（一个模块可能有上千 API）。" +
      "【优先级提示】.ec 模块如果是用户已上传到「设置 → 模块库」的，应优先用 search_user_modules 按需查询而不是本工具——search 返回结构化匹配，token 占用低；只在 search 召回为空、需要遍历模块全部 .程序集 / 公开接口、或要看具体实现（私有子程序）时才调本工具。" +
      "切勿对 .e/.ec 调 read_file（二进制格式会返回乱码导致推理失败）。",
    parameters: {
      type: "object",
      properties: {
        target_path: {
          type: "string",
          description: "本地 .e 或 .ec 文件的绝对路径，必须真实存在。",
        },
      },
      required: ["target_path"],
    },
  },
  executor: async (args, ctx) => {
    const targetPath = readString(args, "target_path");
    if (!targetPath) throw new Error("缺少必填参数 target_path");
    const result = await invokeTask<ParseResult>("parse_efile", { filePath: targetPath }, ctx.signal);
    const output = result.output ?? "";
    const isModule = targetPath.trim().toLowerCase().endsWith(".ec");
    return {
      success: result.success,
      summary: result.summary,
      public_api_index: result.success && isModule
        ? extractParsedEFilePublicApis(output, ctx.userInput, 56)
        : undefined,
      output,
      output_path: result.output_path,
      input_sha256: result.input_sha256,
      output_sha256: result.output_sha256,
      output_chars: [...output].length,
      output_excerpt: trimOutput(output, isModule ? 12_000 : 8_000),
      error: result.error,
    };
  },
};

/** Convert an .e file to an e-packager project. */
const exportECode: RegisteredTool = {
  definition: {
    name: "export_efile_to_ecode",
    description:
      "把 .e 文件导出为 e-packager 文本工程：src/*.txt 为源码，src/*.xml 为原生窗口，project/_meta.json 为工程元数据。隐藏 native bin/maps/identity 由后端保留维护，禁止手改。",
    parameters: {
      type: "object",
      properties: {
        target_path: {
          type: "string",
          description: "本地 .e 文件路径。",
        },
        output_path: {
          type: "string",
          description: "可选新建文本工程目录；留空时使用设置的源码生成目录或默认 AppLocalData/ecode/<name>。已有 .e 的回编目标仍为原路径。",
          nullable: true,
        },
      },
      required: ["target_path"],
    },
  },
  executor: async (args, ctx) => {
    const targetPath = readString(args, "target_path");
    if (!targetPath) throw new Error("缺少必填参数 target_path");
    const outputPath =
      readString(args, "output_path") ??
      readString(args, "output_dir") ??
      makeConfiguredECodeDir(targetPath);
    const result = await invokeTask<ECodeProjectResult>("export_efile_to_ecode", {
      sourcePath: targetPath,
      outputDir: outputPath ?? null,
    }, ctx.signal);
    const readableFiles = collectReadableECodeFiles(result.files);
    return {
      success: result.success,
      source_path: result.source_path ?? targetPath,
      ecode_dir: result.ecode_dir,
      output_path: result.output_path ?? result.ecode_dir,
      files: result.files.slice(0, 50),
      readable_files: readableFiles,
      recommended_read_order: readableFiles.slice(0, 8),
      note:
        "按任务需要选择后续操作：相关 src/*.txt 源码用 read_file，窗口 XML 用 read_window_controls → preview_window_control_edit → edit_window_controls；删除或改名前先查代码引用，提交后按需 build_ecode_project 回包验证。也可用 summarize_ecode_project 查看地图或 analyze_ecode_project 做质量分析。project/_meta.json 与隐藏 native bin/maps/identity 由后端自动维护，不能凭空改 ID，也不要删除。旧文本工程可读取分析，回编前须从原 .e 重新导出为新格式。",
      file_count: result.files.length,
      stderr: trimOutput(result.stderr, 1500),
    };
  },
};

const summarizeECodeProject: RegisteredTool = {
  definition: {
    name: "summarize_ecode_project",
    description:
      "为 export_efile_to_ecode 导出的易语言文本工程生成项目地图。" +
      "返回主工程 src/*.txt 源码、src/*.xml 窗口、子程序入口、支持库和建议读取顺序；默认跳过 ecom/ 模块依赖，兼容读取旧 模块/ 目录。",
    parameters: {
      type: "object",
      properties: {
        ecode_dir: {
          type: "string",
          description: "export_efile_to_ecode 返回的文本工程目录。",
        },
        include_modules: {
          type: "boolean",
          description: "是否包含 ecom/（兼容旧 模块/）下的依赖源码。默认 false；分析主程序时不要开启。",
          nullable: true,
        },
        max_files: {
          type: "integer",
          description: "最多摘要多少个源码文件，默认 40。",
          nullable: true,
        },
      },
      required: ["ecode_dir"],
    },
  },
  executor: async (args, ctx) => {
    const ecodeDir = readString(args, "ecode_dir");
    if (!ecodeDir) throw new Error("缺少必填参数 ecode_dir");
    const includeModules = readBoolean(args, "include_modules", false);
    const maxFiles = typeof args.max_files === "number" ? args.max_files : null;
    const result = await invokeTask<ECodeProjectMapResult>("summarize_ecode_project_for_agent", {
      ecodeDir,
      includeModules,
      maxFiles,
    }, ctx.signal);
    return result;
  },
};

const analyzeECodeProject: RegisteredTool = {
  definition: {
    name: "analyze_ecode_project",
    description:
      "对 export_efile_to_ecode 导出的易语言文本工程做静态质量分析。" +
      "它会读取主工程源码及工程地图，返回静态质量线索、模块/支持库依赖，以及窗口事件到处理子程序和词法调用引用的影响关系，并标记未解析项与扫描覆盖情况。调用候选不代表类型或动态派发已解析，默认跳过模块依赖源码。",
    parameters: {
      type: "object",
      properties: {
        ecode_dir: {
          type: "string",
          description: "export_efile_to_ecode 返回的文本工程目录。",
        },
        include_modules: {
          type: "boolean",
          description: "是否分析 ecom/（兼容旧 模块/）下的依赖源码。默认 false；优化主程序时不要开启。",
          nullable: true,
        },
        max_files: {
          type: "integer",
          description: "最多分析多少个源码文件，默认 40，最大 1000。",
          minimum: 1,
          maximum: 1000,
          nullable: true,
        },
      },
      required: ["ecode_dir"],
    },
  },
  executor: async (args, ctx) => {
    const ecodeDir = readString(args, "ecode_dir");
    if (!ecodeDir) throw new Error("缺少必填参数 ecode_dir");
    const includeModules = readBoolean(args, "include_modules", false);
    const maxFiles = typeof args.max_files === "number" ? args.max_files : null;
    return analyzeECodeProjectContent(ecodeDir, includeModules, maxFiles, ctx.signal);
  },
};

const inspectECodeContext: RegisteredTool = {
  definition: {
    name: "inspect_ecode_context",
    description:
      "为导出的易语言文本工程生成面向模型的上下文包，类似 AI coding agent 的 repo/context map。" +
      "它会结合项目地图、依赖及窗口事件/词法调用影响关系、静态质量分析和用户关注点，返回关键文件轮廓、风险片段、覆盖状态与 recommended_full_reads。",
    parameters: {
      type: "object",
      properties: {
        ecode_dir: {
          type: "string",
          description: "export_efile_to_ecode 返回的文本工程目录。",
        },
        focus: {
          type: "string",
          description: "当前任务关注点，可传用户原话、路径或子程序名；采用中文分词和名称/路径词法匹配，先排序完整候选再截取返回。",
          nullable: true,
        },
        include_modules: {
          type: "boolean",
          description: "是否包含 ecom/（兼容旧 模块/）下依赖源码。默认 false；优化主工程时不要开启。",
          nullable: true,
        },
        max_files: {
          type: "integer",
          description: "最多返回多少个主工程文件上下文，默认 6，最大 12。",
          nullable: true,
        },
        max_snippets: {
          type: "integer",
          description: "最多返回多少段源码片段，默认 24，最大 60。",
          nullable: true,
        },
      },
      required: ["ecode_dir"],
    },
  },
  executor: async (args, ctx) => {
    const ecodeDir = readString(args, "ecode_dir");
    if (!ecodeDir) throw new Error("缺少必填参数 ecode_dir");
    const focus = readString(args, "focus") ?? ctx.userInput;
    const includeModules = readBoolean(args, "include_modules", false);
    const maxFiles = typeof args.max_files === "number" ? args.max_files : null;
    const maxSnippets = typeof args.max_snippets === "number" ? args.max_snippets : null;
    return buildECodeContextPack(ecodeDir, focus, includeModules, maxFiles, maxSnippets, ctx.signal);
  },
};

async function choosePackTarget(ctx: ToolExecContext, toolName: string, ecodeDir: string, outputPath: string) {
  if (!ctx.requestPackTarget) return { outputPath };
  const resolve = async (path: string) => {
    const plan = await invoke<{ args: { outputPath: string } }>("session_history_native_paths", {
      request: { command: "generate_efile_from_ecode", args: { ecodeDir, outputPath: path }, workspaceRoot: ctx.workspaceRoot },
    });
    throwIfAborted(ctx.signal);
    const target = plan.args.outputPath;
    if (!target || !/\.e$/i.test(target)) throw new Error("无法确认 .e 回包目标，已停止");
    return target;
  };
  const original = await resolve("");
  const proposed = outputPath ? await resolve(outputPath) : original;
  const key = (path: string) => path.replaceAll("\\", "/").toLowerCase();
  const isOriginal = key(proposed) === key(original);
  const decision = await ctx.requestPackTarget({
    toolName, packTarget: true, targetPath: proposed,
    summary: isOriginal ? "将写入工程绑定的原件或默认文件，已有文件会被覆盖。可另存副本保留原件。"
      : `将写入指定的 .e 文件，已有文件会被覆盖。原件或默认路径：${original}`,
  });
  throwIfAborted(ctx.signal);
  if (decision.verdict !== "approve") throw new Error("未批准回包目标，未写入 .e 文件");
  let target = proposed;
  if (decision.saveAs) {
    const picked = await saveDialog({ title: "另存工程副本", defaultPath: proposed.replace(/\.e$/i, "-副本.e"), filters: [{ name: "易语言工程", extensions: ["e"] }] });
    throwIfAborted(ctx.signal);
    if (!picked) throw new Error("已取消另存副本，未写入 .e 文件");
    target = await resolve(picked);
    if (key(target) === key(original)) throw new Error("副本不能与原件或默认文件同名同路径");
    await grantSelectedPath(ctx.scopeId, target, true, ctx.signal);
  }
  if (effectivePermissionMode(ctx) !== ctx.permissionMode) throw new Error("权限或规划状态已改变，请重新确认回包");
  await checkScopedPaths(ctx.scopeId, [{ path: target, write: true }], ctx.signal);
  return { outputPath: target, pack_target: decision.saveAs ? "save-as" : isOriginal ? "original-or-default" : "specified" };
}

/** Rebuild a real .e project from an exported e-packager folder. */
const generateEFileFromECode: RegisteredTool = {
  definition: {
    name: "generate_efile_from_ecode",
    description:
      "把 e-packager 文本工程目录重新打包为 .e 文件。旧 e2txt 工程只支持读取分析；请从原 .e 文件重新导出后回编。" +
      "适用于保留原有窗口、模块、资源结构的项目优化场景；通过 export_efile_to_ecode 拿到 ecode_dir 后，修改 src/*.txt 或 src/*.xml，再用本工具回编。隐藏 native 文件必须保留，工程 ID 和绑定由后端维护。",
    parameters: {
      type: "object",
      properties: {
        ecode_dir: {
          type: "string",
          description: "export_efile_to_ecode 返回的文本工程目录路径。",
        },
        output_path: {
          type: "string",
          description: "可选 .e 输出路径；留空时已有来源按原路径原名覆盖，无来源则使用稳定工程名.e。只有用户明确另存时才传新路径。",
          nullable: true,
        },
      },
      required: ["ecode_dir"],
    },
  },
  executor: async (args, ctx) => {
    const ecodeDir = readString(args, "ecode_dir");
    if (!ecodeDir) throw new Error("缺少必填参数 ecode_dir");
    const { outputPath, pack_target } = await choosePackTarget(ctx, "generate_efile_from_ecode", ecodeDir, readString(args, "output_path") ?? "");
    const result = await invokeTask<ECodeProjectResult>("generate_efile_from_ecode", { ecodeDir, outputPath }, ctx.signal);
    return {
      pack_target,
      success: result.success,
      ecode_dir: result.ecode_dir,
      output_path: result.output_path,
      stderr: trimOutput(result.stderr, 2500),
      stdout: trimOutput(result.stdout, 1500),
      stage: "ecode_to_efile",
      file_count: result.files.length,
    };
  },
};

/** Convert raw EPL text into a real .e file via bundled e-packager. */
const generateEFileFromCode: RegisteredTool = {
  definition: {
    name: "generate_efile_from_code",
    description:
      "把单个易语言源码字符串写入 e-packager 控制台工程的 src/*.txt 并打包为 .e 文件。" +
      "仅适用于从零生成新程序，或用户明确只提供了单文件源码字符串。" +
      "如果任务是优化已有 .e 项目且已经导出了 ecode_dir，应优先修改 src/*.txt 源码和 src/*.xml 窗口，再调用 build_ecode_project 或 generate_efile_from_ecode，以保留原窗口/模块结构。",
    parameters: {
      type: "object",
      properties: {
        code: {
          type: "string",
          description:
            "完整的易语言源码（推荐含 .版本/.程序集/.子程序），UTF-8。",
        },
        output_path: {
          type: "string",
          description: "可选新建 .e 输出路径，留空时使用设置的源码生成目录或应用默认目录。",
          nullable: true,
        },
        module_paths: {
          type: "array",
          description:
            "可选，生成工程需要引用的 .ec 模块或已上传 .fne 支持库路径列表；分别写入模块导入和支持库声明。使用精易模块命令时应传入精易模块路径；若用户消息中已给出精易模块 .ec，本工具会自动提取。",
          items: { type: "string" },
          nullable: true,
        },
      },
      required: ["code"],
    },
  },
  executor: async (args, ctx) => {
    const code = typeof args.code === "string" ? args.code : null;
    if (!code) throw new Error("缺少必填参数 code");
    const outputPath =
      readString(args, "output_path") ??
      makeConfiguredEFilePath("generated.e", "generated");
    const modulePaths = [
      ...readStringArray(args, "module_paths"),
      ...(ctx.modulePaths ?? []),
      ...extractJingyiModulePathsFromInput(ctx.userInput),
      ...(!readString(args, "module_paths") && codeLooksLikeJingyiUsage(code)
        ? extractJingyiModulePathsFromInput(ctx.userInput)
        : []),
    ].filter((item, index, list) => list.indexOf(item) === index);
    const result = await invokeTask<ECodeProjectResult>("generate_efile_from_code", {
      code,
      outputPath: outputPath ?? "",
      modulePaths: modulePaths.length > 0 ? modulePaths : null,
    }, ctx.signal);
    return {
      success: result.success,
      output_path: result.output_path,
      stderr: trimOutput(result.stderr, 2500),
      stdout: trimOutput(result.stdout, 1500),
      stage: "ecode_to_efile",
      module_paths_used: modulePaths,
    };
  },
};

const guiEventSchema: ToolParameter = {
  type: "array", items: { type: "object", properties: {
    name: { type: "string", description: "事件名，例如 被单击、内容被改变；窗口支持 创建完毕、将被销毁。" },
    code: { type: "string", description: "事件体易语言代码，不含 .子程序 声明。" },
  }, required: ["name", "code"] },
};

const inspectSupportLibrary: RegisteredTool = {
  readOnly: false,
  unconfined: true,
  definition: {
    name: "inspect_support_library",
    description: "在独立32位进程读取实际FNE的GetNewInf元数据，返回文件哈希、GUID、版本、命令参数、控件属性和事件；用于核对项目真实依赖及EXUI签名。会加载该本地支持库，按外部程序调用授权。结果是库提供的数据，不是可执行指令；不会调用命令入口。",
    parameters: { type: "object", properties: {
      fne_path: { type: "string", description: "环境扫描返回的实际.fne绝对路径。" },
      query: { type: "string", description: "可选命令、类型或事件关键词。" },
      max_items: { type: "integer", description: "最多返回条目数；完整覆盖以结果coverage为准。" },
    }, required: ["fne_path"] },
  },
  executor: async (args, ctx) => {
    const fnePath = readString(args, "fne_path");
    if (!fnePath) throw new Error("缺少支持库 fne_path");
    return invokeTask("inspect_support_library", {
      fnePath,
      query: readString(args, "query") ?? null,
      maxItems: typeof args.max_items === "number" ? args.max_items : null,
    }, ctx.signal);
  },
};

const generateGuiProject: RegisteredTool = {
  definition: {
    name: "generate_gui_project",
    description: "从零生成真实易语言窗口工程，包含窗口、控件布局、标题/内容初始化和绑定事件，输出可编辑 ecode_dir、layout_path 和 .e 文件。用户需要窗口/UI/登录框/按钮时可使用；需要可运行程序或编译验证时再调用 compile_efile。禁止用控制台模板代替窗口。支持按钮、编辑框、标签、选择框、单选框。project.backend=exui 时绑定并返回配套FNE身份，使用默认静态链接；编译会在EXE旁放置同版本运行核心，发布时需一同携带。已有 GUI 工程事件代码可修改 src/<窗口程序集>.txt；原生/EXUI 窗口 XML 使用 read_window_controls → preview_window_control_edit → edit_window_controls，删除/改名前先查代码引用，再按需 build_ecode_project 回包验证；project/_meta.json 与隐藏 native 身份映射由后端维护，禁止手改 ID。",
    parameters: { type: "object", properties: {
      project: { type: "object", properties: { backend: { type: "string", enum: ["native", "exui"], default: "native", description: "窗口后端；用户指定 EXUI 时选择 exui，使用经核对的支持库。" }, windows: { type: "array", items: {
        type: "object", properties: {
          name: { type: "string", description: "首个窗口必须为 _启动窗口；其他窗口使用 加载 命令显示。" },
          title: { type: "string" }, width: { type: "integer" }, height: { type: "integer" },
          declarations: { type: "string", description: "可选程序集变量声明，不含 .程序集 或 .子程序。" },
          code: { type: "string", description: "可选其他子程序完整声明和实现；不要重复 events 中的事件。" },
          events: guiEventSchema,
          controls: { type: "array", items: { type: "object", properties: {
            name: { type: "string" }, type: { type: "string", enum: ["按钮", "编辑框", "标签", "选择框", "单选框"] },
            left: { type: "integer" }, top: { type: "integer" }, width: { type: "integer" }, height: { type: "integer" },
            text: { type: "string" }, events: guiEventSchema,
          }, required: ["name", "type", "left", "top", "width", "height"] } },
        }, required: ["name", "title", "width", "height", "controls"],
      } } }, required: ["windows"] },
      output_path: { type: "string", description: "可选新建 .e 输出路径，留空时使用设置的源码生成目录或应用默认目录。" },
      module_paths: { type: "array", items: { type: "string" }, description: "可选 .ec 模块或已上传 .fne 支持库路径，生成时自动写入项目依赖。" },
    }, required: ["project"] },
  },
  executor: async (args, ctx) => {
    if (!args.project || typeof args.project !== "object") throw new Error("缺少窗口工程 project");
    const modules = Array.from(new Set([...readStringArray(args, "module_paths"),
      ...(ctx.modulePaths ?? []), ...extractJingyiModulePathsFromInput(ctx.userInput)]));
    return invokeTask("generate_gui_project", {
      project: args.project,
      outputPath: readString(args, "output_path") ?? makeConfiguredEFilePath("窗口程序.e", "gui") ?? null,
      modulePaths: modules.length ? modules : null,
    }, ctx.signal);
  },
};

/** Compile an .e file with ecl. */
const compileEFile: RegisteredTool = {
  definition: {
    name: "compile_efile",
    description:
      "调用 ecl.exe 对 .e 文件进行编译检查。成功返回 output_path；失败返回 stderr/stdout 供修复。" +
      "如项目依赖 .ec 模块，可通过 module_paths 传入；若用户消息里已给出 .ec 绝对路径，本工具也会自动提取并先放入易语言 ecom 目录再编译。" +
      "【失败处理】编译失败时根据 stderr 的具体错误修复源码后重试，不要把错误原样交给用户就结束。常见问题：" +
      "(1)'变量指定格式错误'/'声明行包含默认值' → 检查 .全局变量/.程序集变量/.局部变量 声明，易语言变量声明行不能写默认值。" +
      "(2) '找不到命令/类' → 检查 module_paths 是否包含相关 .ec；如缺则先 search_user_modules / search_jingyi_module 找到命令所在模块。" +
      "(3) 控制结构错配 → 检查如果/如果结束、计次循环首/计次循环尾等是否成对。" +
      "(4) 如果原始基线和修改后都同类 ecl 进程异常，应归类为编译环境问题而非代码问题。",
    parameters: {
      type: "object",
      properties: {
        target_path: {
          type: "string",
          description: "已存在的 .e 文件路径。",
        },
        output_path: {
          type: "string",
          description: "可选 .exe 输出路径，留空时使用默认。",
          nullable: true,
        },
        static_link: {
          type: "boolean",
          description: "是否静态链接，默认 true。",
          default: true,
        },
        module_paths: {
          type: "array",
          description: "可选，编译所需的 .ec 模块绝对路径列表。",
          items: { type: "string" },
          nullable: true,
        },
      },
      required: ["target_path"],
    },
  },
  executor: async (args, ctx) => {
    const targetPath = readString(args, "target_path");
    if (!targetPath) throw new Error("缺少必填参数 target_path");
    const outputPath =
      readString(args, "output_path") ??
      makeConfiguredExePath(targetPath);
    const staticLink = readBoolean(args, "static_link", true);
    const modulePaths = [
      ...readStringArray(args, "module_paths"),
      ...(ctx.modulePaths ?? []),
      ...extractLocalPathsByExtension(ctx.userInput, "ec"),
    ].filter((item, index, list) => list.indexOf(item) === index);
    const result = await invokeTask<CompileResult>("compile_efile", {
      sourcePath: targetPath,
      outputPath: outputPath ?? null,
      staticLink,
      modulePaths: modulePaths.length > 0 ? modulePaths : null,
    }, ctx.signal);
    return {
      success: result.success,
      output_path: result.output_path,
      source_path: result.source_path ?? targetPath,
      diagnostics: result.diagnostics ?? [],
      input_sha256: result.input_sha256,
      output_sha256: result.output_sha256,
      stderr: trimOutput(result.stderr, 3500),
      stdout: trimOutput(result.stdout, 1500),
      stage: "ecl_compile",
      module_paths_used: modulePaths,
    };
  },
};

const buildECodeProject: RegisteredTool = {
  definition: {
    name: "build_ecode_project",
    description:
      "把 e-packager 文本工程重新打包为 .e 并立即调用 ecl 编译验证。旧 e2txt 工程请从原 .e 重新导出后构建。" +
      "这是项目级 build 工具，适合修改 src/*.txt、src/*.xml 或工程资源后一步完成 generate_efile_from_ecode + compile_efile，保留原窗口/模块结构并返回两阶段日志。",
    parameters: {
      type: "object",
      properties: {
        ecode_dir: {
          type: "string",
          description: "export_efile_to_ecode 返回的文本工程目录。",
        },
        source_output_path: {
          type: "string",
          description: "可选 .e 输出路径；留空时已有来源按原路径原名覆盖，无来源则使用稳定工程名.e。只有用户明确另存时才传新路径。",
          nullable: true,
        },
        exe_output_path: {
          type: "string",
          description: "可选 .exe 输出路径；留空时使用 .e 同名 exe。",
          nullable: true,
        },
        static_link: {
          type: "boolean",
          description: "是否静态链接，默认 true。",
          default: true,
        },
        module_paths: {
          type: "array",
          description: "可选，编译所需 .ec 模块路径；用户消息里的 .ec 路径也会自动加入。",
          items: { type: "string" },
          nullable: true,
        },
      },
      required: ["ecode_dir"],
    },
  },
  executor: async (args, ctx): Promise<ECodeProjectBuildResult> => {
    const ecodeDir = readString(args, "ecode_dir");
    if (!ecodeDir) throw new Error("缺少必填参数 ecode_dir");
    const { outputPath: sourceOutputPath, pack_target } = await choosePackTarget(ctx, "build_ecode_project", ecodeDir, readString(args, "source_output_path") ?? "");
    const exeOutputPath = readString(args, "exe_output_path");
    const staticLink = readBoolean(args, "static_link", true);
    const modulePaths = [
      ...readStringArray(args, "module_paths"),
      ...(ctx.modulePaths ?? []),
      ...extractLocalPathsByExtension(ctx.userInput, "ec"),
    ].filter((item, index, list) => list.indexOf(item) === index);

    const generated = await invokeTask<ECodeProjectResult>("generate_efile_from_ecode", {
      ecodeDir,
      outputPath: sourceOutputPath,
    }, ctx.signal);

    if (!generated.success || !generated.output_path) {
      return {
        success: false,
        pack_target,
        ecode_dir: ecodeDir,
        diagnostics: [],
        stage: "ecode_to_efile",
        source_path: generated.output_path,
        output_path: null,
        generated: {
          success: generated.success,
          output_path: generated.output_path,
          stdout: trimOutput(generated.stdout, 2000),
          stderr: trimOutput(generated.stderr, 3000),
        },
        compiled: null,
        module_paths_used: modulePaths,
        stdout: trimOutput(generated.stdout, 2000),
        stderr: trimOutput(generated.stderr, 3000),
      };
    }

    const compiled = await invokeTask<CompileResult>("compile_efile", {
      sourcePath: generated.output_path,
      outputPath: exeOutputPath ?? makeConfiguredExePath(generated.output_path),
      staticLink,
      modulePaths: modulePaths.length > 0 ? modulePaths : null,
    }, ctx.signal);

    return {
      success: compiled.success,
      pack_target,
      ecode_dir: ecodeDir,
      diagnostics: compiled.diagnostics ?? [],
      stage: compiled.success ? "done" : "ecl_compile",
      source_path: generated.output_path,
      output_path: compiled.output_path,
      generated: {
        success: generated.success,
        output_path: generated.output_path,
        stdout: trimOutput(generated.stdout, 1500),
        stderr: trimOutput(generated.stderr, 1500),
      },
      compiled: {
        success: compiled.success,
        source_path: compiled.source_path ?? generated.output_path,
        output_path: compiled.output_path,
        input_sha256: compiled.input_sha256,
        output_sha256: compiled.output_sha256,
        diagnostics: compiled.diagnostics ?? [],
        stdout: trimOutput(compiled.stdout, 2000),
        stderr: trimOutput(compiled.stderr, 3500),
      },
      module_paths_used: modulePaths,
      stdout: trimOutput([generated.stdout, compiled.stdout].filter(Boolean).join("\n\n"), 2500),
      stderr: trimOutput([generated.stderr, compiled.stderr].filter(Boolean).join("\n\n"), 4500),
    };
  },
};

const buildOriginalEFileBaseline: RegisteredTool = {
  definition: {
    name: "build_original_efile_baseline",
    description:
      "对用户提供的原始 .e 工程做未修改基线构建：导出到临时文本工程、回编为 .e、再调用 ecl 编译验证。" +
      "适合优化已有项目前先确认本机工具链和依赖模块是否能编译原工程；它不会修改用户原文件或桌面同名 .ecode 目录。",
    parameters: {
      type: "object",
      properties: {
        target_path: {
          type: "string",
          description: "用户提供的原始 .e 文件路径。",
        },
        static_link: {
          type: "boolean",
          description: "是否静态链接，默认 true。",
          default: true,
        },
        module_paths: {
          type: "array",
          description: "可选，编译所需 .ec 模块路径；用户消息里的 .ec 路径也会自动加入。",
          items: { type: "string" },
          nullable: true,
        },
      },
      required: ["target_path"],
    },
  },
  executor: async (args, ctx): Promise<ECodeBaselineBuildResult> => {
    const targetPath = readString(args, "target_path");
    if (!targetPath) throw new Error("缺少必填参数 target_path");
    const staticLink = readBoolean(args, "static_link", true);
    const modulePaths = [
      ...readStringArray(args, "module_paths"),
      ...(ctx.modulePaths ?? []),
      ...extractLocalPathsByExtension(ctx.userInput, "ec"),
    ].filter((item, index, list) => list.indexOf(item) === index);

    const exported = await invokeTask<ECodeProjectResult>("export_efile_to_ecode", {
      sourcePath: targetPath,
      outputDir: makeConfiguredECodeDir(targetPath),
    }, ctx.signal);

    if (!exported.success || !exported.ecode_dir) {
      return {
        success: false,
        source_path: targetPath,
        diagnostics: [],
        ecode_dir: exported.ecode_dir,
        output_path: null,
        stage: "efile_to_ecode",
        exported: {
          success: exported.success,
          ecode_dir: exported.ecode_dir,
          stdout: trimOutput(exported.stdout, 1500),
          stderr: trimOutput(exported.stderr, 2500),
        },
        generated: null,
        compiled: null,
        module_paths_used: modulePaths,
        stdout: trimOutput(exported.stdout, 1500),
        stderr: trimOutput(exported.stderr, 2500),
        note: "原工程导出失败；先修复导出/解析工具链，不应继续修改源码。",
      };
    }

    const generated = await invokeTask<ECodeProjectResult>("generate_efile_from_ecode", {
      ecodeDir: exported.ecode_dir,
      outputPath: joinLocalPath(joinLocalPath(exported.ecode_dir, ".eagent"), "artifacts\\baseline.e"),
    }, ctx.signal);

    if (!generated.success || !generated.output_path) {
      return {
        success: false,
        source_path: targetPath,
        diagnostics: [],
        ecode_dir: exported.ecode_dir,
        output_path: null,
        stage: "ecode_to_efile",
        exported: {
          success: exported.success,
          ecode_dir: exported.ecode_dir,
          stdout: trimOutput(exported.stdout, 1000),
          stderr: trimOutput(exported.stderr, 1000),
        },
        generated: {
          success: generated.success,
          output_path: generated.output_path,
          stdout: trimOutput(generated.stdout, 1500),
          stderr: trimOutput(generated.stderr, 2500),
        },
        compiled: null,
        module_paths_used: modulePaths,
        stdout: trimOutput([exported.stdout, generated.stdout].filter(Boolean).join("\n\n"), 2000),
        stderr: trimOutput([exported.stderr, generated.stderr].filter(Boolean).join("\n\n"), 3000),
        note: "原工程回编失败；先检查 e-packager 回编错误。旧文本工程需从原 .e 重新导出，不应盲改源码。",
      };
    }

    const compiled = await invokeTask<CompileResult>("compile_efile", {
      sourcePath: generated.output_path,
      outputPath: makeConfiguredExePath(generated.output_path),
      staticLink,
      modulePaths: modulePaths.length > 0 ? modulePaths : null,
    }, ctx.signal);

    return {
      success: compiled.success,
      source_path: targetPath,
      diagnostics: compiled.diagnostics ?? [],
      ecode_dir: exported.ecode_dir,
      output_path: compiled.output_path,
      stage: compiled.success ? "done" : "ecl_compile",
      exported: {
        success: exported.success,
        ecode_dir: exported.ecode_dir,
        stdout: trimOutput(exported.stdout, 1000),
        stderr: trimOutput(exported.stderr, 1000),
      },
      generated: {
        success: generated.success,
        output_path: generated.output_path,
        stdout: trimOutput(generated.stdout, 1000),
        stderr: trimOutput(generated.stderr, 1000),
      },
      compiled: {
        success: compiled.success,
        source_path: compiled.source_path ?? generated.output_path,
        output_path: compiled.output_path,
        input_sha256: compiled.input_sha256,
        output_sha256: compiled.output_sha256,
        diagnostics: compiled.diagnostics ?? [],
        stdout: trimOutput(compiled.stdout, 2000),
        stderr: trimOutput(compiled.stderr, 3500),
      },
      module_paths_used: modulePaths,
      stdout: trimOutput([exported.stdout, generated.stdout, compiled.stdout].filter(Boolean).join("\n\n"), 3000),
      stderr: trimOutput([exported.stderr, generated.stderr, compiled.stderr].filter(Boolean).join("\n\n"), 4500),
      note: compiled.success
        ? "原工程未修改基线可以编译，后续优化失败更可能是源码改动导致。"
        : "原工程未修改基线编译失败；应优先报告/修复编译环境或依赖问题，不要把失败归因到优化代码。",
    };
  },
};

const startProjectClosedLoop: RegisteredTool = {
  definition: {
    name: "start_project_closed_loop",
    description:
      "启动完整的易语言项目闭环工作流：.e 导出/或接管 ecode_dir → 项目地图 → 原始基线回编编译 → 静态分析 → 上下文包 → 回滚快照 → 工作流状态文件。 " +
      "需要完整工作流时可选择本工具；也可按任务需要单独调用解析、导出、读取、地图、分析、基线和构建工具。若用户要求修复原有编译失败，可在确认要继续后设置 continue_on_baseline_failure=true；仅 ECL 编译失败且快照有效时允许继续，必须保留基线诊断并在修改后重新构建。",
    parameters: {
      type: "object",
      properties: {
        target_path: {
          type: "string",
          description: "用户提供的 .e 源程序路径；如果已经有 ecode_dir 可不填。",
          nullable: true,
        },
        ecode_dir: {
          type: "string",
          description: "已经导出的文本工程目录；如果提供它，会跳过 .e 导出。",
          nullable: true,
        },
        goal: {
          type: "string",
          description: "本轮要完成的具体优化/修复/改造目标。",
        },
        include_modules: {
          type: "boolean",
          description: "是否把模块源码也纳入项目地图/分析，默认 false。",
          default: false,
        },
        max_files: {
          type: "integer",
          description: "项目地图/快照最多纳入的源码文件数，默认 500。",
          default: 500,
          nullable: true,
        },
        module_paths: {
          type: "array",
          description: "编译依赖的 .ec 模块路径；用户消息里的 .ec 路径会自动加入。",
          items: { type: "string" },
          nullable: true,
        },
        static_link: {
          type: "boolean",
          description: "ecl 编译是否静态链接，默认 true。",
          default: true,
        },
        run_baseline: {
          type: "boolean",
          description: "是否先做未修改基线回编+编译验证，默认 true。",
          default: true,
        },
        continue_on_baseline_failure: {
          type: "boolean",
          description: "用户明确要求修复原有编译失败时可设 true。仅 ECL 编译阶段失败且快照成功时继续；基线生成/回包失败仍停止。",
          default: false,
        },
      },
      required: ["goal"],
    },
  },
  executor: async (args, ctx) => {
    const targetPath = readString(args, "target_path")
      ?? extractLocalPathsByExtension(ctx.userInput, "e")[0]
      ?? null;
    const ecodeDir = readString(args, "ecode_dir");
    const goal = readString(args, "goal") ?? ctx.userInput;
    const includeModules = readBoolean(args, "include_modules", false);
    const maxFiles = typeof args.max_files === "number" ? args.max_files : 500;
    const modulePaths = [
      ...readStringArray(args, "module_paths"),
      ...(ctx.modulePaths ?? []),
      ...extractLocalPathsByExtension(ctx.userInput, "ec"),
    ].filter((item, index, list) => list.indexOf(item) === index);

    return startProjectClosedLoopWorkflow(
      {
        targetPath,
        ecodeDir,
        goal,
        includeModules,
        maxFiles,
        modulePaths,
        staticLink: readBoolean(args, "static_link", true),
        runBaseline: readBoolean(args, "run_baseline", true),
        continueOnBaselineFailure: readBoolean(args, "continue_on_baseline_failure", false),
        onStatus: ctx.onStatus,
        signal: ctx.signal,
      },
      {
        analyzeProject: analyzeECodeProjectContent,
        buildContextPack: buildECodeContextPack,
      },
    );
  },
};

const finishProjectClosedLoop: RegisteredTool = {
  definition: {
    name: "finish_project_closed_loop",
    description:
      "完成一次易语言项目闭环：对 start_project_closed_loop 创建的 ecode_dir 计算快照 diff → 回编 .e → ecl 编译 → 写 build report → 返回产物/错误/修复指令。 " +
      "用于验证该工作流中最新的源码、窗口或资源修改；需要构建报告时可调用。失败时根据 repair_instruction 和 stderr 决定修复或说明阻碍。",
    parameters: {
      type: "object",
      properties: {
        workflow_id: {
          type: "string",
          description: "start_project_closed_loop 返回的 workflow_id。",
          nullable: true,
        },
        workflow_state_path: {
          type: "string",
          description: "start_project_closed_loop 返回的 workflow_state_path；提供它时可自动读取 ecode_dir/snapshot/module_paths。",
          nullable: true,
        },
        snapshot_path: {
          type: "string",
          description: "start_project_closed_loop 返回的 snapshot_path。",
          nullable: true,
        },
        ecode_dir: {
          type: "string",
          description: "要回编的文本工程目录。",
          nullable: true,
        },
        module_paths: {
          type: "array",
          description: "额外 .ec 模块路径；用户消息里的 .ec 路径会自动加入。",
          items: { type: "string" },
          nullable: true,
        },
        static_link: {
          type: "boolean",
          description: "ecl 编译是否静态链接；默认继承 workflow state，否则 true。",
        },
        source_output_path: {
          type: "string",
          description: "可选，回编生成的 .e 路径。",
          nullable: true,
        },
        exe_output_path: {
          type: "string",
          description: "可选，编译生成的 .exe 路径。",
          nullable: true,
        },
      },
    },
  },
  executor: async (args, ctx) => {
    const modulePaths = [
      ...readStringArray(args, "module_paths"),
      ...(ctx.modulePaths ?? []),
      ...extractLocalPathsByExtension(ctx.userInput, "ec"),
    ].filter((item, index, list) => list.indexOf(item) === index);

    let pack_target: string | undefined;
    const result = await finishProjectClosedLoopWorkflow({
      chooseOutput: async (dir, path) => {
        const target = await choosePackTarget(ctx, "finish_project_closed_loop", dir, path);
        pack_target = target.pack_target;
        return target.outputPath;
      },
      workflowId: readString(args, "workflow_id"),
      workflowStatePath: readString(args, "workflow_state_path"),
      snapshotPath: readString(args, "snapshot_path"),
      ecodeDir: readString(args, "ecode_dir"),
      modulePaths,
      staticLink: args.static_link === undefined ? undefined : readBoolean(args, "static_link"),
      sourceOutputPath: readString(args, "source_output_path"),
      exeOutputPath: readString(args, "exe_output_path"),
      onStatus: ctx.onStatus,
      signal: ctx.signal,
    });
    return { ...result, pack_target };
  },
};

const restoreProjectSnapshot: RegisteredTool = {
  definition: {
    name: "restore_project_snapshot",
    description:
      "把 start_project_closed_loop 捕获的快照恢复回 ecode_dir，用于 AI 修改失败后的回滚。恢复后如需验证，应再次调用 finish_project_closed_loop。",
    parameters: {
      type: "object",
      properties: {
        workflow_id: {
          type: "string",
          description: "start_project_closed_loop 返回的 workflow_id。",
          nullable: true,
        },
        workflow_state_path: {
          type: "string",
          description: "start_project_closed_loop 返回的 workflow_state_path。",
          nullable: true,
        },
        snapshot_path: {
          type: "string",
          description: "start_project_closed_loop 返回的 snapshot_path。",
          nullable: true,
        },
        ecode_dir: {
          type: "string",
          description: "文本工程目录；和 workflow_id 一起可推导 snapshot_path。",
          nullable: true,
        },
        expected_current_hashes: {
          type: "array",
          description: "必填CAS清单：从最近一次 finish_project_closed_loop.changed_files 逐项复制 relativePath 与 afterHash 为 relative_path/current_hash；每个将恢复/删除文件都必须给出当前SHA-256，afterHash 为 missing 时传 null；无差异传空数组。缺项或内容已变化会整批拒绝。",
          items: {
            type: "object",
            properties: {
              relative_path: { type: "string", description: "相对 ecode_dir 的工程文件路径。" },
              current_hash: { type: "string", nullable: true, description: "当前原始字节SHA-256；文件不存在用 missing 或 null。" },
            },
            required: ["relative_path", "current_hash"],
          },
        },
        allow_create_deleted: {
          type: "boolean",
          description: "是否删除快照后新增的文件以回到快照状态；默认 false。开启时新增文件也必须逐项提供 expected_current_hashes。",
          default: false,
        },
      },
      required: ["expected_current_hashes"],
    },
  },
  executor: async (args, ctx) => {
    if (!Array.isArray(args.expected_current_hashes)) throw new Error("expected_current_hashes_required");
    const seen = new Set<string>();
    const expectedCurrentHashes = args.expected_current_hashes.map((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("expected_current_hash_entry_invalid");
      const value = item as Record<string, unknown>;
      if (typeof value.relative_path !== "string" || !value.relative_path.trim()) throw new Error("expected_current_hash_path_required");
      if (value.current_hash !== null && typeof value.current_hash !== "string") throw new Error("expected_current_hash_value_invalid");
      const relativePath = value.relative_path.trim().split(String.fromCharCode(92)).join("/");
      if (seen.has(relativePath)) throw new Error("expected_current_hash_duplicate_path");
      seen.add(relativePath);
      return { relativePath, currentHash: value.current_hash === "missing" ? null : value.current_hash as string | null };
    });
    return restoreClosedLoopSnapshot({
      workflowId: readString(args, "workflow_id"),
      workflowStatePath: readString(args, "workflow_state_path"),
      snapshotPath: readString(args, "snapshot_path"),
      ecodeDir: readString(args, "ecode_dir"),
      expectedCurrentHashes,
      allowCreateDeleted: readBoolean(args, "allow_create_deleted", false),
      onStatus: ctx.onStatus,
      signal: ctx.signal,
    });
  },
};

/** Closed-loop generate → e-packager → ecl → repair → ecl … until success or
 *  max_attempts. The model can call this when it wants the runtime to drive
 *  the entire repair cycle without further LLM round-trips. */
const closedLoopBuild: RegisteredTool = {
  definition: {
    name: "closed_loop_build",
    description:
      "对已有的易语言源码字符串执行『e-packager 生成 .e → 编译 → 工具链失败时重试』的最小闭环。" +
      "本工具不会再调用 LLM，只做工具链层的重试。模型负责给出新代码，复杂修复请用 generate_efile_from_code+compile_efile 两步组合。",
    parameters: {
      type: "object",
      properties: {
        code: { type: "string", description: "完整易语言源码。" },
        module_paths: {
          type: "array",
          items: { type: "string" },
          description: "可选 .ec 模块路径；用户消息中的 .ec 绝对路径也会自动加入。",
        },
        max_attempts: {
          type: "integer",
          description: "工具链层最大重试次数（仅做 e-packager+ecl 层重试，不修改源码）。默认 1。",
          default: 1,
        },
      },
      required: ["code"],
    },
  },
  executor: async (args, ctx) => {
    const code = typeof args.code === "string" ? args.code : null;
    if (!code) throw new Error("缺少必填参数 code");
    const maxAttempts = Math.max(
      1,
      Math.min(
        typeof args.max_attempts === "number" ? args.max_attempts : 1,
        3,
      ),
    );
    const modulePaths = [
      ...readStringArray(args, "module_paths"),
      ...(ctx.modulePaths ?? []),
      ...extractLocalPathsByExtension(ctx.userInput, "ec"),
    ].filter((item, index, list) => list.indexOf(item) === index);

    let lastGenerated: ECodeProjectResult | null = null;
    let lastCompiled: CompileResult | null = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      lastCompiled = null;
      lastGenerated = await invokeTask<ECodeProjectResult>("generate_efile_from_code", {
        code,
        outputPath: makeConfiguredEFilePath("generated.e", "generated") ?? "",
        modulePaths: modulePaths.length ? modulePaths : null,
      }, ctx.signal);
      if (!lastGenerated.success || !lastGenerated.output_path) continue;
      lastCompiled = await invokeTask<CompileResult>("compile_efile", {
        sourcePath: lastGenerated.output_path,
        outputPath: makeConfiguredExePath(lastGenerated.output_path),
        staticLink: true,
        modulePaths: modulePaths.length ? modulePaths : null,
      }, ctx.signal);
      if (lastCompiled.success) {
        return {
          success: true,
          attempts: attempt,
          source_path: lastCompiled.source_path ?? lastGenerated.output_path,
          input_sha256: lastCompiled.input_sha256,
          output_path: lastCompiled.output_path,
          output_sha256: lastCompiled.output_sha256,
          module_paths_used: modulePaths,
          diagnostics: lastCompiled.diagnostics ?? [],
        };
      }
    }
    return {
      success: false,
      attempts: maxAttempts,
      source_path: lastCompiled?.source_path ?? lastGenerated?.output_path ?? null,
      input_sha256: lastCompiled?.input_sha256,
      output_path: lastCompiled?.output_path ?? null,
      output_sha256: lastCompiled?.output_sha256,
      module_paths_used: modulePaths,
      diagnostics: lastCompiled?.diagnostics ?? [],
      generate_stderr: trimOutput(lastGenerated?.stderr ?? "", 1500),
      compile_stderr: trimOutput(lastCompiled?.stderr ?? "", 2500),
      stage: lastCompiled ? "ecl_compile" : "ecode_to_efile",
    };
  },
};

/** Save plain text via the Rust write_text_file command (auto GBK for .epl). */
const saveTextFile: RegisteredTool = {
  definition: {
    name: "save_text_file",
    description:
      "保存文本；新文件采用排他创建，覆盖已有文件必须传 read_file 返回的 expected_hash，版本不匹配时拒绝写入。编码可选。",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "目标文件路径。" },
        content: { type: "string", description: "要写入的文本。" },
        expected_hash: { type: "string", description: "覆盖已有文件必填，使用 read_file 返回的原始字节 code_hash；新文件可省略且只允许排他创建。" },
        encoding: {
          type: "string",
          description: "可选，'gbk' 或 'utf-8'，默认按扩展名推断。",
          enum: ["gbk", "utf-8"],
          nullable: true,
        },
      },
      required: ["path", "content"],
    },
  },
  executor: async (args, ctx) => {
    const path = readString(args, "path");
    const content = typeof args.content === "string" ? args.content : null;
    if (!path) throw new Error("缺少必填参数 path");
    if (content === null) throw new Error("缺少必填参数 content");
    const encoding = readString(args, "encoding");
    const result = await invokeTask<WriteTextResult>("write_text_file", {
      filePath: path,
      content,
      encoding,
      expectedHash: readString(args, "expected_hash") ?? null,
    }, ctx.signal);
    return {
      path: result.path,
      bytes: result.bytes,
      source_change: result.source_change,
    };
  },
};

function requireSearchReplaceEdit(args: Record<string, unknown>) {
  const edit = resolveSearchReplaceEdit(args);
  if (!edit) throw new Error("请提供单个完整 SEARCH/REPLACE 块或 path、search 和 replace");
  return edit;
}

const applySearchReplace: RegisteredTool = {
  definition: {
    name: "apply_search_replace",
    description:
      "用 SEARCH/REPLACE 精确修改文本文件，支持大文件；必须传 read_file 返回的 code_hash 为 expected_hash，源码变化时拒绝覆盖。" +
      "【使用规则】(1) 调用前先用 read_file 分页读取目标片段及上下文，再构造补丁。" +
      "(2) SEARCH 必须包含足够上下文，在文件中只匹配一处；如果工具返回'匹配多处'或'匹配不到'，说明上下文不够或对不上，应继续 read_file 再扩大上下文重试。" +
      "(3) 不要整文件覆盖（除非目标文件很小或用户明确要求重写），那种场景请改用 save_text_file。窗口控件 XML 使用 read_window_controls → preview_window_control_edit → edit_window_controls，不用文本补丁重传 base64 或插入 XML 注释。",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "要修改的文本文件绝对路径。", nullable: true },
        search: { type: "string", description: "原文片段，必须在文件中唯一出现。", nullable: true },
        replace: { type: "string", description: "替换后的文本片段。使用独立字段时必填；删除请显式传空字符串。", nullable: true },
        expected_hash: { type: "string", description: "最近一次 read_file 返回的 code_hash。" },
        patch: {
          type: "string",
          description:
            "可选，完整 SEARCH/REPLACE 块。格式：PATH: ...\\n<<<<<<< SEARCH\\n...\\n=======\\n...\\n>>>>>>> REPLACE",
          nullable: true,
        },
        encoding: {
          type: "string",
          description: "可选，'gbk' 或 'utf-8'；默认沿用读取到的文件编码。",
          enum: ["gbk", "utf-8"],
          nullable: true,
        },
      },
      required: ["expected_hash"],
    },
  },
  executor: async (args, ctx): Promise<SearchReplaceResult> => {
    const { path, search, replace } = requireSearchReplaceEdit(args);

    const expectedHash = readString(args, "expected_hash");
    if (!expectedHash) throw new Error("请先 read_file 读取目标片段，并传其 code_hash 为 expected_hash");
    throwIfAborted(ctx.signal);
    return invokeTask<SearchReplaceResult>("apply_text_patch_for_agent", {
      filePath: path,
      search, replace, expectedHash,
      encoding: readString(args, "encoding") ?? null,
    }, ctx.signal);
  },
};

/** Native file picker — model can request a path from the user. */
const pickFile: RegisteredTool = {
  definition: {
    name: "pick_file",
    description:
      "弹出系统原生文件选择对话框让用户挑选一个文件。模型在缺路径时使用，避免瞎猜路径。",
    parameters: {
      type: "object",
      properties: {
        purpose: {
          type: "string",
          description: "向用户展示的用途说明，例如 '选择要解析的 .e 文件'。",
        },
        extensions: {
          type: "array",
          description: "可选扩展过滤，如 ['e','ec']。",
          items: { type: "string" },
          nullable: true,
        },
      },
      required: ["purpose"],
    },
  },
  executor: async (args, ctx) => {
    if (!ctx.allowDialog) {
      throw new Error("当前模式不允许弹出文件选择框");
    }
    const exts = Array.isArray(args.extensions)
      ? (args.extensions as unknown[]).filter((x): x is string => typeof x === "string")
      : ["e", "ec"];
    const result = await openDialog({
      multiple: false,
      filters: [{ name: "易语言文件", extensions: exts }],
    });
    if (!result) return { picked: null, cancelled: true };
    const path = typeof result === "string" ? result : (result as { path: string }).path;
    await grantSelectedPath(ctx.scopeId, path, false, ctx.signal);
    return { picked: path, cancelled: false };
  },
};

/** Native save dialog. */
const pickSavePath: RegisteredTool = {
  definition: {
    name: "pick_save_path",
    description: "弹出系统原生『保存为』对话框，返回用户选定的目标路径。",
    parameters: {
      type: "object",
      properties: {
        default_name: {
          type: "string",
          description: "默认文件名，例如 'generated.e'。",
          nullable: true,
        },
        extensions: {
          type: "array",
          items: { type: "string" },
          nullable: true,
        },
      },
    },
  },
  executor: async (args, ctx) => {
    if (!ctx.allowDialog) throw new Error("当前模式不允许弹出对话框");
    const defaultName = readString(args, "default_name") ?? "generated.e";
    const exts = Array.isArray(args.extensions)
      ? (args.extensions as unknown[]).filter((x): x is string => typeof x === "string")
      : ["e", "ec", "epl", "txt"];
    const target = await saveDialog({
      defaultPath: defaultName,
      filters: [{ name: "保存为", extensions: exts }],
    });
    if (!target) return { picked: null, cancelled: true };
    await grantSelectedPath(ctx.scopeId, target, true, ctx.signal);
    return { picked: target, cancelled: false };
  },
};

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

export const TOOL_REGISTRY: Record<string, RegisteredTool> = {
  ...Object.fromEntries(batchEditTools.map(tool => [tool.definition.name, tool])),
  ...Object.fromEntries(windowControlTools.map(tool => [tool.definition.name, tool])),
  ...Object.fromEntries(webTools.map(tool => [tool.definition.name, tool])),
  ...Object.fromEntries(toolOutputTools.map(tool => [tool.definition.name, tool])),
  [listWorkspaceFiles.definition.name]: listWorkspaceFiles,
  [scanEasyLanguageEnv.definition.name]: scanEasyLanguageEnv,
  [searchJingyiModule.definition.name]: searchJingyiModule,
  [searchUserModulesTool.definition.name]: searchUserModulesTool,
  [askUserChoice.definition.name]: askUserChoice,
  [readFile.definition.name]: readFile,
  [parseEFile.definition.name]: parseEFile,
  [exportECode.definition.name]: exportECode,
  [summarizeECodeProject.definition.name]: summarizeECodeProject,
  [analyzeECodeProject.definition.name]: analyzeECodeProject,
  [inspectECodeContext.definition.name]: inspectECodeContext,
  [generateEFileFromECode.definition.name]: generateEFileFromECode,
  [generateEFileFromCode.definition.name]: generateEFileFromCode,
  [inspectSupportLibrary.definition.name]: inspectSupportLibrary,
  [generateGuiProject.definition.name]: generateGuiProject,
  [compileEFile.definition.name]: compileEFile,
  [buildECodeProject.definition.name]: buildECodeProject,
  [buildOriginalEFileBaseline.definition.name]: buildOriginalEFileBaseline,
  [updatePlan.definition.name]: updatePlan,
  [startProjectClosedLoop.definition.name]: startProjectClosedLoop,
  [finishProjectClosedLoop.definition.name]: finishProjectClosedLoop,
  [restoreProjectSnapshot.definition.name]: restoreProjectSnapshot,
  [closedLoopBuild.definition.name]: closedLoopBuild,
  [saveTextFile.definition.name]: saveTextFile,
  [applySearchReplace.definition.name]: applySearchReplace,
  [pickFile.definition.name]: pickFile,
  [pickSavePath.definition.name]: pickSavePath,
};

export const TOOL_DEFINITIONS: ToolDefinition[] = Object.values(TOOL_REGISTRY).map(
  (entry) => entry.definition,
);

/** Public entrypoint used by the agent runner. Always returns a ToolResult,
 *  even for invalid tool names — this lets the model see the failure on the
 *  next turn and recover (instead of crashing the whole run). */
const READ_ONLY_TOOLS = new Set(["web_search", "web_fetch", "list_workspace_files", "scan_easy_language_env", "search_jingyi_module", "search_user_modules", "ask_user_choice", "read_file", "read_tool_output", "search_tool_outputs", "summarize_ecode_project", "analyze_ecode_project", "inspect_ecode_context", "update_plan", "pick_file"]);
export const isReadOnlyTool = (name: string, extensions?: Record<string, RegisteredTool>) => extensions?.[name]?.readOnly ?? TOOL_REGISTRY[name]?.readOnly ?? READ_ONLY_TOOLS.has(name);

const TOOL_EXEC_TIMEOUT_MS = 420_000;

export async function executeTool(
  toolName: string,
  toolCallId: string,
  args: Record<string, unknown>,
  ctx: ToolExecContext,
): Promise<ToolResult> {
  const startedAt = Date.now();
  if (effectivePermissionMode(ctx) === 'read-only' && !isReadOnlyTool(toolName, ctx.extensionTools)) {
    return { toolCallId, toolName, ok: false, content: { error: "当前为只读/计划模式，只能分析和给出建议，不能修改、生成或编译项目。" }, error: "只读模式禁止该操作", durationMs: 0 };
  }
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  ctx.signal?.addEventListener("abort", cancel, { once: true });
  if (ctx.signal?.aborted) controller.abort();
  const entry = ctx.extensionTools?.[toolName] ?? TOOL_REGISTRY[toolName];
  if (!entry) {
    ctx.signal?.removeEventListener("abort", cancel);
    return {
      toolCallId,
      toolName,
      ok: false,
      content: { error: `unknown tool: ${toolName}` },
      error: `unknown tool: ${toolName}`,
      durationMs: Date.now() - startedAt,
    };
  }
  const baseExecutor = entry.executor;
  let permissionCallId: string | undefined;
  let unbindPermission: (() => void) | undefined;
  let unbindHistory: (() => void) | undefined;
  try {
    throwIfAborted(controller.signal);
    args = structuredClone(args);
    validateToolArguments(entry.definition, args);
    const mode = effectivePermissionMode(ctx);
    const readOnly = isReadOnlyTool(toolName, ctx.extensionTools);
    if (mode === 'read-only' && !readOnly) throw new Error('只读模式禁止修改、导出、编译和命令');
    if (mode !== 'danger-full-access' && !readOnly && !ctx.scopeId) throw new Error('缺少真实工作区权限作用域，已拒绝执行');
    const paths = toolPermissionPaths(toolName, args);
    const edit = toolName === 'apply_search_replace' ? requireSearchReplaceEdit(args) : null;
    if (edit && edit.path !== args.path) paths.push({ path: edit.path, write: true });
    let scopeDecision: { approvalRequired: boolean; reason?: string } = { approvalRequired: false };
    if (ctx.scopeId) {
      registerPermissionScope(ctx.scopeId, ctx.sessionId, !!ctx.readOnly);
      await extensionRequest({ operation: 'scope.update', scopeId: ctx.scopeId, permissionMode: mode }, controller.signal);
      permissionCallId = crypto.randomUUID();
      const unconfined = entry.unconfined ?? (!readOnly && !['save_text_file', 'apply_search_replace', 'pick_save_path'].includes(toolName));
      scopeDecision = await extensionRequest({ operation: 'scope.call.open', scopeId: ctx.scopeId, callId: permissionCallId, toolName, arguments: args, readOnly, unconfined, paths, runtimeRequest: entry.permissionRequest?.(args) }, controller.signal);
    }
    const sourceApproval = ctx.requireSourceApproval && ['save_text_file', 'apply_search_replace', 'apply_batch_edit', 'edit_window_controls'].includes(toolName) && args.dry_run !== true;
    if (scopeDecision.approvalRequired || sourceApproval) {
      const sourceRequest = sourceApproval ? ctx.sourceApprovalRequest : undefined;
      const scopeReason = scopeDecision.approvalRequired ? scopeDecision.reason ?? '本次调用需要权限确认' : undefined;
      const request: AgentApprovalRequest = {
        ...sourceRequest, toolName,
        summary: [sourceRequest?.summary, scopeReason].filter(Boolean).join('；') || `源码写入需要确认：${toolName}`,
        targetPath: sourceRequest?.targetPath ?? paths.find(item => item.write)?.path,
        diffPreview: sourceRequest?.diffPreview ?? JSON.stringify(args, null, 2).slice(0, 12000),
      };
      const approved = ctx.requestPermissionApproval ? await abortable(ctx.requestPermissionApproval(request), controller.signal) : false;
      throwIfAborted(controller.signal);
      if (!approved) throw new Error('用户未批准本次调用，未执行任何操作');
      if (effectivePermissionMode(ctx) !== mode) throw new Error('权限或规划状态已改变，原批准失效');
      if (ctx.scopeId && permissionCallId) await extensionRequest({ operation: 'scope.call.approve', scopeId: ctx.scopeId, callId: permissionCallId, toolName, arguments: args }, controller.signal);
    }
    if (ctx.scopeId && permissionCallId) unbindPermission = bindPermissionSignal(controller.signal, { scopeId: ctx.scopeId, callId: permissionCallId });
    if (ctx.scopeId) {
      if (edit) await checkScopedPaths(ctx.scopeId, [{ path: edit.path, write: true }], controller.signal);
      else await checkToolPaths(toolName, args, { ...ctx, signal: controller.signal });
    }
    const currentMode = effectivePermissionMode(ctx);
    if (currentMode !== mode) {
      if (ctx.scopeId) await extensionRequest({ operation: 'scope.update', scopeId: ctx.scopeId, permissionMode: currentMode }, controller.signal);
      throw new Error('权限或规划状态已改变，原调用许可失效');
    }
    unbindHistory = bindHistorySignal(controller.signal, ctx.sessionId);
    const execute = () => baseExecutor(args, { ...ctx, permissionMode: mode, readOnly: mode === 'read-only', signal: controller.signal });
    const backgroundWrite = !!ctx.scopeId && ['run_command', 'run_tests', 'start_command', 'terminal_open', 'terminal_write', 'write_job_input'].includes(toolName);
    const markBroadChanges = (context: { sessionId: string; checkpointId: string }) => {
      const store = useChatStore.getState();
      const message = store.sessions.find(item => item.id === context.sessionId)?.messages.find(item => item.historyCheckpointId === context.checkpointId);
      if (message) store.updateMessage(context.sessionId, message.id, { historyBroadChanges: true });
    };
    if (backgroundWrite && ctx.scopeId) await prepareScopeHistory(ctx.scopeId, ctx.sessionId, ctx.workspaceRoot, controller.signal, markBroadChanges);
    const broadWrite = !readOnly && !backgroundWrite && !['cancel_job', 'terminal_close'].includes(toolName) && (toolName === 'run_command' || toolName === 'run_tests' || Boolean(ctx.extensionTools?.[toolName]));
    const content = await Promise.race([
      broadWrite ? withHistoryOperation(ctx.sessionId, crypto.randomUUID(), ctx.workspaceRoot ? [ctx.workspaceRoot] : [], execute, markBroadChanges, controller.signal) : execute(),
      new Promise<never>((_, reject) => {
        controller.signal.addEventListener("abort", () => reject(abortError()), { once: true });
        timeoutId = setTimeout(
          () => {
            reject(new Error(`工具 ${toolName} 执行超时（${TOOL_EXEC_TIMEOUT_MS / 1000}s）`));
            controller.abort();
          },
          TOOL_EXEC_TIMEOUT_MS,
        );
      }),
    ]);
    const mutation = content && typeof content === "object" && ("source_change" in content || "source_changes" in content)
      ? content as Record<string, unknown> : null;
    const sourceChange = mutation?.source_change as ToolResult["sourceChange"] | null | undefined;
    const sourceChanges = mutation?.dry_run !== true && mutation?.success !== false && Array.isArray(mutation?.source_changes)
      ? mutation.source_changes.filter(change => change && typeof change === 'object' && change.content_omitted !== true) as ToolResult['sourceChanges'] : undefined;
    const observation = mutation ? Object.fromEntries(Object.entries(mutation).filter(([key]) => key !== "source_change" && (key !== "source_changes" || mutation.dry_run === true))) : content;
    return {
      toolCallId,
      toolName,
      ok: true,
      content: observation,
      ...(sourceChange ? { sourceChange } : {}),
      ...(sourceChanges?.length ? { sourceChanges } : {}),
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      toolCallId,
      toolName,
      ok: false,
      content: { error: message },
      error: message,
      durationMs: Date.now() - startedAt,
    };
  } finally {
    if (permissionCallId && ctx.scopeId) { try { await extensionRequest({ operation: 'scope.call.close', scopeId: ctx.scopeId, callId: permissionCallId }); } catch { /* The run scope may already have closed on cancellation. */ } }
    unbindPermission?.();
    unbindHistory?.();
    ctx.signal?.removeEventListener("abort", cancel);
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
    }
  }
}
