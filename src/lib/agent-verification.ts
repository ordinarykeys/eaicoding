import { turnChanges } from "@/lib/turn-changes";
import type { AgentTrace, ToolResult } from "@/types/llm";

export type BuildVerification = "not-run" | "passed" | "failed" | "after-change" | "preflight-failed" | "pack-failed" | "unknown";

interface Verification {
  build: BuildVerification;
  analysisCoverage: boolean | null;
  buildEvidence?: {
    sourcePath: string | null;
    sourceSha256: string | null;
    outputPath: string | null;
    outputSha256: string | null;
    modulePaths: string[];
  };
}

type ProjectReceipt = Verification & { path: string | null };

export interface AgentVerificationReceipt extends Verification {
  changedFiles: number;
  projects?: ProjectReceipt[];
}

const BUILD_TOOLS = new Set([
  "compile_efile",
  "build_ecode_project",
  "closed_loop_build",
  "finish_project_closed_loop",
]);
const SOURCE_EDIT_TOOLS = new Set([
  "save_text_file",
  "apply_search_replace",
  "apply_batch_edit",
  "edit_window_controls",
]);

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function buildStatus(result: ToolResult | undefined): BuildVerification {
  if (!result) return "unknown";
  const content = record(result.content);
  if (content?.stage === "preflight") return "preflight-failed";
  if (content?.stage === "ecode_to_efile") return "pack-failed";
  if (!result.ok || content?.success === false) return "failed";
  const compiled = record(content?.compiled) ?? record(record(content?.build)?.compiled);
  const success = compiled?.success ?? content?.success;
  return success === true ? "passed" : success === false ? "failed" : "unknown";
}

function firstString(...values: unknown[]) {
  return values.find((item): item is string => typeof item === "string" && item.trim().length > 0) ?? null;
}

// Only the e-packager src/ convention identifies a project from an edit. Two .e files
// in the same directory are independent compiler inputs, not one project.
function editedProject(path: string): string {
  const file = path.replaceAll("\\", "/");
  const src = file.toLowerCase().lastIndexOf("/src/");
  return src > 0 ? file.slice(0, src) : file;
}

function buildEvidence(value: unknown): AgentVerificationReceipt["buildEvidence"] {
  const content = record(value);
  if (!content) return undefined;
  const build = record(content.build);
  const compiled = record(content.compiled) ?? record(build?.compiled);
  const rawModules = content.module_paths_used ?? build?.module_paths_used;
  const modulePaths = Array.isArray(rawModules) ? [...new Set(rawModules.filter((item): item is string => typeof item === "string"))] : [];
  const evidence = {
    sourcePath: firstString(compiled?.source_path, build?.source_path, content.source_path),
    sourceSha256: firstString(content.input_sha256, compiled?.input_sha256),
    outputPath: firstString(content.output_path, compiled?.output_path, build?.output_path),
    outputSha256: firstString(content.output_sha256, compiled?.output_sha256),
    modulePaths,
  };
  return evidence.sourcePath || evidence.sourceSha256 || evidence.outputPath || evidence.outputSha256 || modulePaths.length
    ? evidence
    : undefined;
}

export function buildAgentVerificationReceipt(trace: Pick<AgentTrace, "steps">, changedFiles = turnChanges(trace as AgentTrace).length): AgentVerificationReceipt | null {
  const projects = new Map<string, ProjectReceipt & { editStep: number }>();
  const pathKey = (path: string | null) => path?.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase() ?? "";
  function project(path: string | null) {
    const key = pathKey(path);
    let state = projects.get(key);
    if (!state) {
      state = { path, build: "not-run", analysisCoverage: null, editStep: -1 };
      projects.set(key, state);
    }
    return state;
  }

  function noteEdit(path: string | null, index: number) {
    // Missing roots invalidate all prior results. A legacy binary under a changed root
    // may be stale, but its location alone never proves it verified that project.
    const rootKey = pathKey(path);
    if (rootKey || !projects.size) project(path);
    for (const [key, state] of projects) {
      if (rootKey && key !== rootKey && !(key.endsWith(".e") && key.startsWith(`${rootKey}/`))) continue;
      state.editStep = index;
      if (state.build === "passed") state.build = "after-change";
    }
  }

  for (const step of trace.steps) {
    for (const call of step.toolCalls) {
      const result = step.toolResults.find(item => item.toolCallId === call.id);
      const content = record(result?.content);
      const root = firstString(content?.ecode_dir, record(content?.build)?.ecode_dir, call.arguments?.ecode_dir);
      if (result?.ok && SOURCE_EDIT_TOOLS.has(call.name)) {
        const changes = result.sourceChanges ?? (result.sourceChange ? [result.sourceChange] : []);
        for (const change of changes) {
          if (change.before !== change.after) noteEdit(editedProject(change.path), step.index);
        }
        const file = record(content?.file_change);
        if (file?.change_kind === "modified" && typeof file.before_hash === "string"
          && typeof file.after_hash === "string" && file.before_hash !== file.after_hash) {
          noteEdit(typeof file.path === "string" ? editedProject(file.path) : root, step.index);
        }
      }
      if (call.name === "restore_project_snapshot" && result?.ok && content?.success !== false
        && [content?.restored_count, content?.deleted_count].some(n => typeof n === "number" && n > 0)) {
        noteEdit(root, step.index);
      }
      if (call.name === "generate_efile_from_ecode") project(root);
      if (BUILD_TOOLS.has(call.name)) {
        const status = buildStatus(result);
        const skipped = status === "preflight-failed" || status === "pack-failed";
        const evidence = skipped ? undefined : buildEvidence(content);
        const state = project(root ?? firstString(evidence?.sourcePath, call.arguments?.target_path));
        state.build = status;
        if (status === "passed" && !state.path) state.build = "unknown";
        if (status === "passed" && state.editStep >= step.index) state.build = "after-change";
        state.buildEvidence = evidence;
      }
      if (result && ["analyze_ecode_project", "inspect_ecode_context"].includes(call.name)) {
        const coverage = record(content?.coverage);
        if (typeof coverage?.complete === "boolean") project(root).analysisCoverage = coverage.complete;
      }
    }
  }

  const receipts = [...projects.values()].map(({ editStep, ...entry }) => entry);
  if (receipts.length > 1) {
    return { changedFiles, build: "unknown", analysisCoverage: null, projects: receipts };
  }
  const single = receipts[0];
  if (!single && !changedFiles) return null;
  return {
    changedFiles,
    build: single?.build ?? "not-run",
    analysisCoverage: single?.analysisCoverage ?? null,
    ...(single?.buildEvidence ? { buildEvidence: single.buildEvidence } : {}),
  };
}

export interface AgentDeliveryStep {
  tool: string;
  path: string | null;
  stage: string;
  target?: string;
  output?: string;
  skipped: string[];
}

export function buildAgentDeliveryReceipt(trace: AgentTrace) {
  const steps: AgentDeliveryStep[] = [];
  const scope = new Set<string>();
  for (const step of trace.steps) for (const call of step.toolCalls) {
    const packing = call.name === "generate_efile_from_ecode";
    if (!packing && !BUILD_TOOLS.has(call.name) && !SOURCE_EDIT_TOOLS.has(call.name)) continue;
    const result = step.toolResults.find(item => item.toolCallId === call.id);
    const content = record(result?.content);
    const build = record(content?.build) ?? content;
    const root = firstString(content?.ecode_dir, build?.ecode_dir, call.arguments?.ecode_dir);
    if (root) scope.add(root);
    if (SOURCE_EDIT_TOOLS.has(call.name)) continue;
    const legacy = call.name === "closed_loop_build" && result?.ok && (content?.success === true || content?.stage === "ecl_compile");
    const generated = legacy ? { success: true, output_path: content?.source_path }
      : packing ? content : record(build?.generated);
    const target = content?.pack_target === "save-as" ? "另存副本" : content?.pack_target === "original-or-default"
      ? "原件或默认文件" : content?.pack_target === "specified" ? "指定文件" : undefined;
    const skipped: string[] = [];
    let stage: string;
    if (!result) stage = "未收到工具回包";
    else if (content?.stage === "preflight") {
      stage = "预检失败";
      skipped.push("工程回包", "编译");
    } else if (generated?.success === false || !packing && build?.stage === "ecode_to_efile") {
      stage = "回包失败";
      if (!packing) skipped.push("编译");
    } else if (generated?.success === true) {
      stage = (call.name === "finish_project_closed_loop" ? "预检通过 · " : "") + "回包成功";
      const compiled = legacy ? content : record(build?.compiled);
      if (compiled) stage += compiled.success === true ? " · 编译成功" : " · 编译未通过";
    } else if (!result.ok) stage = "调用失败或未获批准";
    else if (call.name === "compile_efile") stage = content?.success === true ? "编译成功" : "编译未确认成功";
    else stage = "缺少分阶段回执";
    const output = generated?.success === true ? firstString(generated.output_path) : null;
    const path = root ?? (legacy || call.name === "compile_efile" ? firstString(content?.source_path, call.arguments?.target_path) : null);
    steps.push({ tool: call.name, path, stage, target, output: output ?? undefined, skipped });
  }
  const changed = turnChanges(trace);
  return { verification: buildAgentVerificationReceipt(trace, changed.length), changed, scope: [...scope], steps };
}
