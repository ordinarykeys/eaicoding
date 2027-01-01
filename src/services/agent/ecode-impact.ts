import type {
  ECodeProjectMapResult,
  ECodeProjectObject,
  ECodeSourceFileSummary,
} from "./ecode-analysis";

const OUTPUT_LIMIT = 1_000;
const CANDIDATE_LIMIT = 20;

type Resolution = "resolved" | "ambiguous" | "unresolved" | "unbound";

export interface ECodeLocation {
  path: string;
  relative_path: string;
  assembly: string | null;
  subprogram: string;
  line: number;
}

export interface ECodeDependency {
  path: string;
  relative_path: string;
  kind: string;
  name: string | null;
  file_name: string | null;
  guid: string | null;
  version: string | null;
  resolved_path: string | null;
  local_workspace: string | null;
}

export interface ECodeEventBinding {
  window_path: string;
  window_relative_path: string;
  window_name: string;
  assembly: string | null;
  control: string;
  control_type: string;
  event: string;
  handler: string;
  resolution: Resolution;
  candidate_count: number;
  candidates_truncated: boolean;
  candidates: ECodeLocation[];
}

export interface ECodeCallReference {
  path: string;
  relative_path: string;
  assembly: string | null;
  caller: string;
  call: string;
  resolution: Exclude<Resolution, "unbound">;
  candidate_count: number;
  candidates_truncated: boolean;
  candidates: ECodeLocation[];
}

export interface ECodeReverseImpact {
  target: ECodeLocation;
  relation: "call" | "event_binding";
  source_path: string;
  source_relative_path: string;
  source_assembly: string | null;
  source_subprogram: string;
  reference: string;
  resolution: Exclude<Resolution, "unbound">;
}

export interface ECodeProjectImpact {
  index_stats: { source_file_count: number; reused_file_count: number; updated_file_count: number; removed_file_count: number; build_ms: number };
  output_limit: number;
  candidate_limit: number;
  dependency_count: number;
  event_binding_count: number;
  call_reference_count: number;
  reverse_impact_count: number;
  dependencies: ECodeDependency[];
  support_libraries: string[];
  event_bindings: ECodeEventBinding[];
  call_references: ECodeCallReference[];
  reverse_impact: ECodeReverseImpact[];
  omitted: {
    dependencies: number;
    event_bindings: number;
    call_references: number;
    reverse_impact: number;
    candidate_locations: number;
  };
  truncated: boolean;
  coverage: {
    complete: boolean;
    source_summaries_complete: boolean;
    source_summary_count: number;
    indexed_source_file_count: number;
    skipped_module_file_count: number;
    unparsed_window_paths: string[];
    unparsed_window_count: number;
    window_omitted_property_count: number;
    notes: string[];
  };
  calls_note: string;
  note: string;
}

interface MetaWindowBinding {
  className?: unknown;
  formName?: unknown;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function string(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function collectDependencies(objects: ECodeProjectObject[] | undefined): {
  dependencies: ECodeDependency[];
  count: number;
  supportLibraries: Set<string>;
} {
  const dependencies: ECodeDependency[] = [];
  const supportLibraries = new Set<string>();
  let count = 0;
  for (const object of objects ?? []) {
    const content = record(object.content);
    const entries = content?.dependencies;
    if (!Array.isArray(entries)) continue;
    for (const item of entries) {
      const entry = record(item);
      if (!entry) continue;
      const kind = string(entry.kind);
      if (!kind) continue;
      count += 1;
      const dependency = {
        path: object.path,
        relative_path: object.relative_path,
        kind,
        name: string(entry.name),
        file_name: string(entry.fileName),
        guid: string(entry.guid),
        version: string(entry.versionText),
        resolved_path: string(entry.resolvedPath) ?? string(entry.path),
        local_workspace: string(entry.localWorkspace),
      };
      if (dependencies.length < OUTPUT_LIMIT) dependencies.push(dependency);
      if (kind === "elib") {
        const library = dependency.file_name ?? dependency.name;
        if (library) supportLibraries.add(library);
      }
    }
  }
  return { dependencies, count, supportLibraries };
}

function windowAssemblies(
  configurations: ECodeProjectObject[] | undefined,
  windows: ECodeProjectMapResult["windows"],
): Map<string, string[]> {
  const normalizePath = (path: string): string => path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const windowsByPath = new Map((windows ?? []).map(window => [normalizePath(window.path), window]));
  const windowsByName = new Map<string, ECodeProjectObject[]>();
  const workspaceRoots = (configurations ?? [])
    .map(object => normalizePath(object.path))
    .filter(path => path.endsWith("/project/_meta.json"))
    .map(path => path.slice(0, -"/project/_meta.json".length))
    .sort((left, right) => right.length - left.length);
  const nearestWorkspaceRoot = (path: string): string | null =>
    workspaceRoots.find(root => path.startsWith(`${root}/`)) ?? null;
  for (const window of windows ?? []) {
    const name = string(record(window.content)?.name);
    if (!name) continue;
    const matching = windowsByName.get(name) ?? [];
    matching.push(window);
    windowsByName.set(name, matching);
  }

  const assembliesByWindow = new Map<string, Set<string>>();
  for (const object of configurations ?? []) {
    const content = record(object.content);
    const bindings = content?.windowBindings;
    if (!Array.isArray(bindings)) continue;
    const metadataPath = normalizePath(object.path);
    const workspaceRoot = metadataPath.endsWith("/project/_meta.json")
      ? metadataPath.slice(0, -"/project/_meta.json".length)
      : null;
    const formPaths = new Map<string, string>();
    for (const value of Array.isArray(content?.formFiles) ? content.formFiles : []) {
      const form = record(value);
      const logicalName = string(form?.logicalName);
      const relativePath = string(form?.relativePath);
      if (logicalName && relativePath && workspaceRoot) {
        formPaths.set(logicalName, normalizePath(`${workspaceRoot}/${relativePath}`));
      }
    }
    for (const value of bindings) {
      const binding = record(value) as MetaWindowBinding | null;
      const formName = string(binding?.formName);
      const className = string(binding?.className);
      if (!formName || !className) continue;
      const formPath = formPaths.get(formName);
      const matchingWindows = formPath
        ? [windowsByPath.get(formPath)].filter((window): window is ECodeProjectObject => Boolean(window))
        : (windowsByName.get(formName) ?? []).filter(window => {
          if (!workspaceRoot) return true;
          const path = normalizePath(window.path);
          return nearestWorkspaceRoot(path) === workspaceRoot;
        });
      for (const window of matchingWindows) {
        const key = normalizePath(window.path);
        const assemblies = assembliesByWindow.get(key) ?? new Set<string>();
        assemblies.add(className);
        assembliesByWindow.set(key, assemblies);
      }
    }
  }
  return new Map([...assembliesByWindow].map(([path, assemblies]) => [path, [...assemblies]]));
}

function sourceIndexCompleteness(projectMap: ECodeProjectMapResult): boolean {
  const coverage = projectMap.coverage;
  const indexedCount = coverage?.indexed_source_file_count ?? projectMap.source_index?.length;
  const returnedCount = coverage?.returned_source_file_count ?? projectMap.source_files.length;
  return coverage?.complete === true
    && indexedCount !== undefined
    && returnedCount === indexedCount
    && projectMap.source_files.length === returnedCount;
}

function windowDetails(object: ECodeProjectObject): {
  controls: Array<Record<string, unknown>>;
  name: string;
  omittedProperties: number;
} | null {
  const content = record(object.content);
  if (!content || !Array.isArray(content.controls)) return null;
  return {
    controls: content.controls.map(record).filter((item): item is Record<string, unknown> => item !== null),
    name: string(content.name) ?? object.relative_path,
    omittedProperties: typeof content.omitted_property_count === "number"
      ? content.omitted_property_count
      : 0,
  };
}

function handlerParts(handler: string): { assembly: string | null; name: string } {
  const separator = handler.lastIndexOf("::");
  return separator < 0
    ? { assembly: null, name: handler.trim() }
    : { assembly: handler.slice(0, separator).trim() || null, name: handler.slice(separator + 2).trim() };
}

interface SubprogramIndex {
  byName: Map<string, ECodeLocation[]>;
  byAssembly: Map<string | null, Map<string, ECodeLocation[]>>;
}
interface CachedFileIndex { signature: string; locations: ECodeLocation[]; }
interface CachedProjectIndex extends SubprogramIndex { files: Map<string, CachedFileIndex>; bytes: number }
const projectIndexes = new Map<string, CachedProjectIndex>();
const MAX_CACHED_PROJECTS = 8;
const MAX_SIGNATURE_BYTES = 8_000_000;

function updateBucket(map: Map<string, ECodeLocation[]>, location: ECodeLocation, add: boolean) {
  const key = location.subprogram;
  const bucket = map.get(key);
  if (add) {
    if (bucket) bucket.push(location);
    else map.set(key, [location]);
  } else if (bucket) {
    const i = bucket.indexOf(location);
    if (i !== -1) bucket.splice(i, 1);
    if (!bucket.length) map.delete(key);
  }
}

function indexSubprograms(projectMap: ECodeProjectMapResult): { index: SubprogramIndex; stats: ECodeProjectImpact["index_stats"] } {
  const started = performance.now();
  const projectKey = projectMap.ecode_dir.replace(/\\/g, "/").replace(/\/+$/, "");
  const index: CachedProjectIndex = projectIndexes.get(projectKey) ?? {
    files: new Map(), byName: new Map(), byAssembly: new Map(), bytes: 0,
  };
  const update = (file: CachedFileIndex, add: boolean) => {
    index.bytes += file.signature.length * (add ? 2 : -2);
    for (const location of file.locations) {
      updateBucket(index.byName, location, add);
      const members = index.byAssembly.get(location.assembly) ?? new Map<string, ECodeLocation[]>();
      updateBucket(members, location, add);
      if (members.size) index.byAssembly.set(location.assembly, members);
      else index.byAssembly.delete(location.assembly);
    }
  };
  let reused = 0, updated = 0, removed = 0;
  const inactive = new Set(index.files.keys());
  for (const file of projectMap.source_files) {
    inactive.delete(file.path);
    const signature = JSON.stringify(file);
    const prior = index.files.get(file.path);
    if (prior?.signature === signature) { reused++; continue; }
    if (prior) update(prior, false);
    const locations = file.subprograms.map(sub => Object.freeze({
      path: file.path, relative_path: file.relative_path, assembly: file.assembly, subprogram: sub.name, line: sub.line,
    }));
    const current = { signature, locations };
    index.files.set(file.path, current);
    update(current, true);
    updated++;
  }
  for (const path of inactive) {
    update(index.files.get(path)!, false);
    index.files.delete(path);
    removed++;
  }
  projectIndexes.delete(projectKey);
  if (index.bytes <= MAX_SIGNATURE_BYTES) projectIndexes.set(projectKey, index);
  let bytes = [...projectIndexes.values()].reduce((sum, item) => sum + item.bytes, 0);
  for (const [key, item] of projectIndexes) {
    if (projectIndexes.size <= MAX_CACHED_PROJECTS && bytes <= MAX_SIGNATURE_BYTES) break;
    projectIndexes.delete(key);
    bytes -= item.bytes;
  }
  return { index, stats: { source_file_count: projectMap.source_files.length, reused_file_count: reused,
    updated_file_count: updated, removed_file_count: removed, build_ms: performance.now() - started } };
}
function locateSubprograms(
  index: SubprogramIndex,
  name: string,
  assembly: string | null,
  preferredAssembly?: string | null,
): ECodeLocation[] {
  if (!name) return [];
  if (assembly !== null) return index.byAssembly.get(assembly)?.get(name) ?? [];
  const preferred = preferredAssembly === null || preferredAssembly === undefined
    ? undefined
    : index.byAssembly.get(preferredAssembly)?.get(name);
  return preferred?.length ? preferred : index.byName.get(name) ?? [];
}

function resolution(candidates: ECodeLocation[]): "resolved" | "ambiguous" | "unresolved" {
  return candidates.length === 1 ? "resolved" : candidates.length > 1 ? "ambiguous" : "unresolved";
}

export function buildECodeProjectImpact(projectMap: ECodeProjectMapResult): ECodeProjectImpact {
  const dependencyResult = collectDependencies(projectMap.module_references);
  const windows = projectMap.windows ?? [];
  const assembliesByWindow = windowAssemblies(projectMap.configurations, windows);
  const windowObjects = windows.map(object => ({ object, details: windowDetails(object) }));
  const unparsedWindowPaths = windowObjects
    .filter(item => !item.details)
    .map(item => item.object.relative_path);
  const omittedWindowProperties = windowObjects.reduce(
    (total, item) => total + (item.details?.omittedProperties ?? 0),
    0,
  );
  const indexed = indexSubprograms(projectMap);
  const subprogramIndex = indexed.index;
  const eventBindings: ECodeEventBinding[] = [];
  let eventBindingCount = 0;
  let omittedCandidateLocations = 0;
  const reverseImpact: ECodeReverseImpact[] = [];
  let reverseImpactCount = 0;

  for (const { object, details } of windowObjects) {
    if (!details) continue;
    const configuredAssemblies = assembliesByWindow.get(object.path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()) ?? [];
    for (const control of details.controls) {
      const controlName = string(control.name) ?? "(unnamed)";
      const controlType = string(control.type) ?? "unknown";
      if (!Array.isArray(control.events)) continue;
      for (const value of control.events) {
        const event = record(value);
        if (!event) continue;
        const eventName = string(event.name) ?? "(unnamed)";
        const handler = string(event.handler) ?? "";
        const parsed = handlerParts(handler);
        const assembly = parsed.assembly ?? (configuredAssemblies.length === 1 ? configuredAssemblies[0] : null);
        const candidates = handler
          ? locateSubprograms(subprogramIndex, parsed.name, assembly)
          : [];
        const returnedCandidates = candidates.slice(0, CANDIDATE_LIMIT);
        const binding: ECodeEventBinding = {
          window_path: object.path,
          window_relative_path: object.relative_path,
          window_name: details.name,
          assembly: parsed.assembly ?? (configuredAssemblies.length === 1 ? configuredAssemblies[0] : null),
          control: controlName,
          control_type: controlType,
          event: eventName,
          handler,
          resolution: handler ? resolution(candidates) : "unbound",
          candidate_count: candidates.length,
          candidates_truncated: candidates.length > returnedCandidates.length,
          candidates: returnedCandidates,
        };
        eventBindingCount += 1;
        if (eventBindings.length < OUTPUT_LIMIT) {
          eventBindings.push(binding);
          omittedCandidateLocations += candidates.length - returnedCandidates.length;
        }
        reverseImpactCount += candidates.length;
        for (const target of candidates.slice(0, Math.max(0, OUTPUT_LIMIT - reverseImpact.length))) {
          reverseImpact.push({
            target,
            relation: "event_binding",
            source_path: binding.window_path,
            source_relative_path: binding.window_relative_path,
            source_assembly: binding.assembly,
            source_subprogram: `${binding.control}.${binding.event}`,
            reference: binding.handler,
            resolution: binding.resolution === "unbound" ? "unresolved" : binding.resolution,
          });
        }
      }
    }
  }

  const callReferences: ECodeCallReference[] = [];
  let callReferenceCount = 0;
  for (const file of projectMap.source_files) {
    for (const subprogram of file.subprograms) {
      for (const call of subprogram.calls) {
        const candidates = locateSubprograms(subprogramIndex, call, null, file.assembly);
        const returnedCandidates = candidates.slice(0, CANDIDATE_LIMIT);
        const reference: ECodeCallReference = {
          path: file.path,
          relative_path: file.relative_path,
          assembly: file.assembly,
          caller: subprogram.name,
          call,
          resolution: resolution(candidates),
          candidate_count: candidates.length,
          candidates_truncated: candidates.length > returnedCandidates.length,
          candidates: returnedCandidates,
        };
        callReferenceCount += 1;
        if (callReferences.length < OUTPUT_LIMIT) {
          callReferences.push(reference);
          omittedCandidateLocations += candidates.length - returnedCandidates.length;
        }
        reverseImpactCount += candidates.length;
        for (const target of candidates.slice(0, Math.max(0, OUTPUT_LIMIT - reverseImpact.length))) {
          reverseImpact.push({
            target,
            relation: "call",
            source_path: reference.path,
            source_relative_path: reference.relative_path,
            source_assembly: reference.assembly,
            source_subprogram: reference.caller,
            reference: reference.call,
            resolution: reference.resolution,
          });
        }
      }
    }
  }

  const sourceSummariesComplete = sourceIndexCompleteness(projectMap);
  const skippedModuleFileCount = projectMap.coverage?.skipped_module_file_count
    ?? projectMap.skipped_module_file_count;
  const notes = [...(projectMap.coverage?.truncation_reasons ?? [])];
  if (!sourceSummariesComplete) notes.push("源码摘要不完整，未解析/歧义项不能据此判定为缺陷");
  if (skippedModuleFileCount > 0) notes.push("模块源码已跳过，模块调用目标可能显示为未解析");
  if (unparsedWindowPaths.length) notes.push("部分窗口 XML 未解析，事件绑定未完整枚举");
  if (omittedWindowProperties) notes.push("窗口属性裁剪计数不表示事件绑定被裁剪");
  if (omittedCandidateLocations) notes.push("事件或调用候选位置超过单条关系的输出上限；candidate_count保留全量计数");
  const allCounts = {
    dependencies: dependencyResult.count,
    event_bindings: eventBindingCount,
    call_references: callReferenceCount,
    reverse_impact: reverseImpactCount,
  };
  const omitted = {
    dependencies: allCounts.dependencies - dependencyResult.dependencies.length,
    event_bindings: allCounts.event_bindings - eventBindings.length,
    call_references: allCounts.call_references - callReferences.length,
    reverse_impact: allCounts.reverse_impact - reverseImpact.length,
    candidate_locations: omittedCandidateLocations,
  };
  const truncated = Object.values(omitted).some(count => count > 0);
  return {
    index_stats: indexed.stats,
    output_limit: OUTPUT_LIMIT,
    candidate_limit: CANDIDATE_LIMIT,
    dependency_count: allCounts.dependencies,
    event_binding_count: allCounts.event_bindings,
    call_reference_count: allCounts.call_references,
    reverse_impact_count: allCounts.reverse_impact,
    dependencies: dependencyResult.dependencies,
    event_bindings: eventBindings,
    call_references: callReferences,
    reverse_impact: reverseImpact,
    support_libraries: [...new Set([...projectMap.support_libraries, ...dependencyResult.supportLibraries])]
      .sort((a, b) => a.localeCompare(b, "zh-CN")),
    omitted,
    truncated,
    coverage: {
      complete: sourceSummariesComplete && skippedModuleFileCount === 0 && unparsedWindowPaths.length === 0 && !truncated,
      source_summaries_complete: sourceSummariesComplete,
      source_summary_count: projectMap.source_files.length,
      indexed_source_file_count: projectMap.coverage?.indexed_source_file_count ?? projectMap.source_index?.length ?? projectMap.source_file_count,
      skipped_module_file_count: skippedModuleFileCount,
      unparsed_window_paths: unparsedWindowPaths,
      unparsed_window_count: unparsedWindowPaths.length,
      window_omitted_property_count: omittedWindowProperties,
      notes,
    },
    calls_note: projectMap.calls_note ?? "调用来自词法扫描，不解析类型、重载、回调或动态派发。",
    note: "未解析或多候选关系可能由源码扫描不完整造成；反向影响列出的是直接词法引用和窗口事件绑定候选，需读取源码核实。",
  };
}
