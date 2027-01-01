import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { mkdir } from "node:fs/promises";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputDirectory = path.join(root, ".tmp", "iteration-0.3.0");
await mkdir(outputDirectory, { recursive: true });
const output = path.join(outputDirectory, "ecode-impact-test-api.mjs");
await build({
  entryPoints: [path.join(root, "src/services/agent/ecode-impact.ts")],
  outfile: output,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
});
const { buildECodeProjectImpact } = await import(`${pathToFileURL(output).href}?v=${Date.now()}`);

const sourceFile = (name, assembly, subprograms) => ({
  path: `D:/fixture/src/${name}.txt`,
  relative_path: `src/${name}.txt`,
  kind: "普通程序集",
  chars: 100,
  lines: 20,
  support_libraries: ["spec"],
  assembly,
  assembly_variables: [],
  declarations: [],
  subprograms,
});
const subprogram = (name, calls = []) => ({
  name,
  signature: `${name}()`,
  line: 1,
  line_count: 3,
  locals: [],
  calls,
});
const baseMap = () => ({
  success: true,
  ecode_dir: "D:/fixture",
  source_file_count: 4,
  skipped_module_file_count: 0,
  support_libraries: ["krnln", "spec"],
  assemblies: ["窗口程序集W", "Module"],
  entrypoints: [],
  recommended_read_order: [],
  source_files: [
    { ...sourceFile("window", "窗口程序集W", [subprogram("_Save_Click", ["Save", "Missing", "module_call"])]), support_libraries: ["spec"] },
    sourceFile("duplicate-a", "窗口程序集W", [subprogram("Save")]),
    sourceFile("duplicate-b", "窗口程序集W", [subprogram("Save")]),
    sourceFile("module", "Module", [subprogram("module_call")]),
  ],
  source_index: Array.from({ length: 4 }, (_, index) => ({
    path: `D:/fixture/src/${index}.txt`,
    relative_path: `src/${index}.txt`,
    kind: "普通程序集",
    bytes: 100,
    assembly: null,
    subprogram_names: [],
    declaration_names: [],
  })),
  windows: [{
    path: "D:/fixture/src/W.xml",
    relative_path: "src/W.xml",
    kind: "form",
    content: {
      format: "epackager-xml",
      name: "W",
      omitted_property_count: 2,
      controls: [
        { name: "保存", type: "按钮", events: [{ name: "被单击", handler: "窗口程序集W::_Save_Click", index: 0 }] },
        { name: "模糊", type: "按钮", events: [{ name: "被单击", handler: "窗口程序集W::Save", index: 0 }] },
        { name: "缺失", type: "按钮", events: [{ name: "被单击", handler: "窗口程序集W::Deleted", index: 0 }] },
        { name: "未绑定", type: "按钮", events: [{ name: "被单击", handler: "", index: 0 }] },
      ],
    },
  }],
  configurations: [{
    path: "D:/fixture/project/_meta.json",
    relative_path: "project/_meta.json",
    kind: "project_metadata",
    content: { windowBindings: [{ className: "窗口程序集W", formName: "W" }] },
  }],
  module_references: [{
    path: "D:/fixture/project/.module.json",
    relative_path: "project/.module.json",
    kind: "module",
    content: {
      dependencies: [
        { kind: "elib", name: "核心", fileName: "krnln", guid: "guid-1", versionText: "5.7", resolvedPath: "D:/lib/krnln.ec" },
        { kind: "ecom", fileName: "feature.ec", localWorkspace: "ecom/lib/feature" },
        { kind: "ecom", fileName: "third_party.ec" },
      ],
    },
  }],
  coverage: {
    complete: true,
    enumeration_complete: true,
    scan_limit: 0,
    scanned_file_count: 4,
    indexed_source_file_count: 4,
    returned_source_file_count: 4,
    omitted_source_file_count: 0,
    skipped_module_file_count: 0,
    failed_paths: [],
    truncation_reasons: [],
  },
  calls_note: "词法引用，不解析类型和动态派发",
  summary: "fixture",
});

let map = baseMap();
let result = buildECodeProjectImpact(map);
assert.equal(result.dependencies.length, 3);
assert.deepEqual(result.dependencies[0], {
  path: "D:/fixture/project/.module.json",
  relative_path: "project/.module.json",
  kind: "elib",
  name: "核心",
  file_name: "krnln",
  guid: "guid-1",
  version: "5.7",
  resolved_path: "D:/lib/krnln.ec",
  local_workspace: null,
});
assert.equal(result.dependencies[1].local_workspace, "ecom/lib/feature");
assert.deepEqual(result.support_libraries, ["krnln", "spec"]);
assert.equal(result.event_bindings.length, 4);
assert.equal(result.event_bindings[0].resolution, "resolved");
assert.equal(result.event_bindings[0].assembly, "窗口程序集W");
assert.equal(result.event_bindings[1].resolution, "ambiguous");
assert.equal(result.event_bindings[1].candidates.length, 2);
assert.equal(result.event_bindings[2].resolution, "unresolved");
assert.equal(result.event_bindings[3].resolution, "unbound");
assert.equal(result.call_references.find(item => item.call === "Save").resolution, "ambiguous");
assert.equal(result.call_references.find(item => item.call === "Missing").resolution, "unresolved");
assert.equal(result.call_references.find(item => item.call === "module_call").resolution, "resolved");
assert(result.reverse_impact.some(item => item.target.subprogram === "_Save_Click" && item.relation === "event_binding"));
assert(result.reverse_impact.some(item => item.target.subprogram === "Save" && item.relation === "call"));
assert.equal(result.coverage.window_omitted_property_count, 2);
assert(result.coverage.notes.includes("窗口属性裁剪计数不表示事件绑定被裁剪"));
assert.equal(result.coverage.complete, true);
console.log("PASS project dependencies, event handlers, ambiguous/missing targets and lexical call impact");

map = baseMap();
map.coverage.complete = false;
map.coverage.omitted_source_file_count = 1;
map.coverage.truncation_reasons = ["returned_source_file_limit"];
map.windows.push({ path: "D:/fixture/src/bad.xml", relative_path: "src/bad.xml", kind: "form", content: "invalid" });
result = buildECodeProjectImpact(map);
assert.equal(result.coverage.source_summaries_complete, false);
assert.equal(result.coverage.unparsed_window_count, 1);
assert.equal(result.coverage.complete, false);
assert(result.coverage.notes.some(note => note.includes("未解析/歧义项")));
assert(result.coverage.notes.some(note => note.includes("事件绑定未完整枚举")));
console.log("PASS incomplete source and unparsed window coverage");

map = baseMap();
map.source_files = map.source_files.filter(file => file.assembly !== "Module");
map.source_index = map.source_index.slice(0, 3);
map.source_file_count = 3;
map.coverage.indexed_source_file_count = 3;
map.coverage.returned_source_file_count = 3;
map.skipped_module_file_count = 2;
map.coverage.skipped_module_file_count = 2;
map.source_files[0].subprograms[0].calls = ["module_call"];
result = buildECodeProjectImpact(map);
assert.equal(result.coverage.source_summaries_complete, true);
assert.equal(result.coverage.skipped_module_file_count, 2);
assert.equal(result.coverage.complete, false);
assert.equal(result.call_references.find(item => item.call === "module_call").resolution, "unresolved");
assert(result.coverage.notes.some(note => note.includes("模块源码已跳过")));
console.log("PASS skipped module sources keep requested-map completeness separate from overall impact coverage");

map = baseMap();
const manyCalls = Array.from({ length: 1_005 }, (_, index) => `External${index}`);
map.source_files[0].subprograms[0].calls = manyCalls;
result = buildECodeProjectImpact(map);
assert.equal(result.call_reference_count, 1_005);
assert.equal(result.call_references.length, 1_000);
assert.equal(result.omitted.call_references, 5);
assert.equal(result.truncated, true);
assert.equal(result.coverage.complete, false);
console.log("PASS explicit relation output limits and omission counts");

map = baseMap();
map.source_files = [
  sourceFile("callers", "Caller", Array.from({ length: 1_005 }, (_, index) => subprogram(`Caller${index}`, ["Save"]))),
  map.source_files[1],
  map.source_files[2],
];
map.windows = [];
map.source_index = map.source_index.slice(0, 3);
map.source_file_count = 3;
map.coverage.indexed_source_file_count = 3;
map.coverage.returned_source_file_count = 3;
result = buildECodeProjectImpact(map);
assert.equal(result.call_reference_count, 1_005);
assert.equal(result.reverse_impact_count, 2_010);
assert.equal(result.reverse_impact.length, 1_000);
assert.equal(result.omitted.reverse_impact, 1_010);
assert(result.reverse_impact.every(item => item.target.subprogram === "Save"));
console.log("PASS indexed resolution and bounded reverse impact for ambiguous callers");

map = baseMap();
map.source_files = [
  sourceFile("main-window", "窗口程序集Main", [subprogram("_Main_Click")]),
  sourceFile("module-window", "窗口程序集Module", [subprogram("_Module_Click")]),
];
map.source_index = map.source_index.slice(0, 2);
map.source_file_count = 2;
map.coverage.indexed_source_file_count = 2;
map.coverage.returned_source_file_count = 2;
map.windows = [
  { path: "D:/fixture/src/W.xml", relative_path: "src/w.xml", kind: "form", content: { name: "W", controls: [{ name: "Main", type: "按钮", events: [{ name: "被单击", handler: "_Main_Click" }] }] } },
  { path: "D:/fixture/ecom/mod/src/W.xml", relative_path: "src/w.xml", kind: "form", content: { name: "W", controls: [{ name: "Module", type: "按钮", events: [{ name: "被单击", handler: "_Module_Click" }] }] } },
];
map.configurations = [
  { path: "D:/fixture/project/_meta.json", relative_path: "project/_meta.json", kind: "config", content: { formFiles: [{ logicalName: "W", relativePath: "src/W.xml" }], windowBindings: [{ className: "窗口程序集Main", formName: "W" }] } },
  { path: "D:/fixture/ecom/mod/project/_meta.json", relative_path: "project/_meta.json", kind: "config", content: { formFiles: [{ logicalName: "W", relativePath: "src/W.xml" }], windowBindings: [{ className: "窗口程序集Module", formName: "W" }] } },
];
result = buildECodeProjectImpact(map);
assert.equal(result.event_bindings[0].assembly, "窗口程序集Main");
assert.equal(result.event_bindings[0].resolution, "resolved");
assert.equal(result.event_bindings[0].candidates[0].subprogram, "_Main_Click");
assert.equal(result.event_bindings[1].assembly, "窗口程序集Module");
assert.equal(result.event_bindings[1].resolution, "resolved");
assert.equal(result.event_bindings[1].candidates[0].subprogram, "_Module_Click");
console.log("PASS same logical window path in main and ecom projects keeps workspace-local bindings");

map = baseMap();
map.source_files = [
  sourceFile("main-window", "窗口程序集Main", [subprogram("_Main_Click")]),
  sourceFile("module-window", "窗口程序集Module", [subprogram("_Module_Click")]),
];
map.source_index = map.source_index.slice(0, 2);
map.source_file_count = 2;
map.coverage.indexed_source_file_count = 2;
map.coverage.returned_source_file_count = 2;
map.windows = [
  { path: "D:/fixture/src/W.xml", relative_path: "src/w.xml", kind: "form", content: { name: "W", controls: [{ name: "Main", type: "按钮", events: [{ name: "被单击", handler: "_Main_Click" }] }] } },
  { path: "D:/fixture/ecom/mod/src/W.xml", relative_path: "src/w.xml", kind: "form", content: { name: "W", controls: [{ name: "Module", type: "按钮", events: [{ name: "被单击", handler: "_Module_Click" }] }] } },
];
map.configurations = [
  { path: "D:/fixture/project/_meta.json", relative_path: "project/_meta.json", kind: "config", content: { windowBindings: [{ className: "窗口程序集Main", formName: "W" }] } },
  { path: "D:/fixture/ecom/mod/project/_meta.json", relative_path: "project/_meta.json", kind: "config", content: { windowBindings: [{ className: "窗口程序集Module", formName: "W" }] } },
];
result = buildECodeProjectImpact(map);
assert.equal(result.event_bindings[0].assembly, "窗口程序集Main");
assert.equal(result.event_bindings[0].resolution, "resolved");
assert.equal(result.event_bindings[0].candidates[0].subprogram, "_Main_Click");
assert.equal(result.event_bindings[1].assembly, "窗口程序集Module");
assert.equal(result.event_bindings[1].resolution, "resolved");
assert.equal(result.event_bindings[1].candidates[0].subprogram, "_Module_Click");
console.log("PASS legacy window bindings stay inside the nearest project metadata root");

map = baseMap();
const ambiguousDefinitions = Array.from({ length: 60 }, (_, index) =>
  sourceFile(`candidate-${index}`, "Ambiguous", [subprogram("Many")]),
);
const manyCallers = sourceFile("callers", "Callers", Array.from({ length: 1_005 }, (_, index) =>
  subprogram(`Caller${index}`, ["Many"]),
));
map.source_files = [manyCallers, ...ambiguousDefinitions];
map.source_index = map.source_files.map((file, index) => ({
  path: file.path,
  relative_path: file.relative_path,
  kind: file.kind,
  bytes: 100,
  assembly: file.assembly,
  subprogram_names: [],
  declaration_names: [],
}));
map.source_file_count = map.source_files.length;
map.coverage.indexed_source_file_count = map.source_files.length;
map.coverage.returned_source_file_count = map.source_files.length;
map.coverage.scanned_file_count = map.source_files.length;
map.windows = [];
map.configurations = [];
result = buildECodeProjectImpact(map);
assert.equal(result.call_reference_count, 1_005);
assert.equal(result.call_references[0].candidate_count, 60);
assert.equal(result.call_references[0].candidates.length, 20);
assert.equal(result.call_references[0].candidates_truncated, true);
assert.equal(result.call_references[0].resolution, "ambiguous");
assert.equal(result.reverse_impact_count, 60_300);
assert.equal(result.reverse_impact.length, 1_000);
assert.equal(result.omitted.reverse_impact, 59_300);
assert.equal(result.omitted.candidate_locations, 40_000);
assert.equal(result.truncated, true);
assert.equal(result.coverage.complete, false);
assert(result.coverage.notes.some(note => note.includes("candidate_count保留全量计数")));
console.log("PASS high-ambiguity candidate arrays are bounded while counts remain exact");
map = baseMap();
result = buildECodeProjectImpact(map);
assert.equal(result.index_stats.updated_file_count, map.source_files.length);
assert.equal(result.index_stats.reused_file_count, 0);
result = buildECodeProjectImpact(structuredClone(map));
assert.equal(result.index_stats.reused_file_count, map.source_files.length);
assert.equal(result.index_stats.updated_file_count, 0);
const sameLengthEdit = structuredClone(map);
sameLengthEdit.source_files[1].subprograms[0].name = "Sava";
result = buildECodeProjectImpact(sameLengthEdit);
assert.equal(result.index_stats.updated_file_count, 1);
assert.equal(result.call_references.find(item => item.call === "Save").candidate_count, 1);
const deleted = structuredClone(sameLengthEdit);
deleted.source_files.pop();
result = buildECodeProjectImpact(deleted);
assert.equal(result.index_stats.removed_file_count, 1);
const isolated = structuredClone(map);
isolated.ecode_dir = "D:/other-fixture";
result = buildECodeProjectImpact(isolated);
assert.equal(result.index_stats.reused_file_count, 0);
assert(result.index_stats.build_ms >= 0);
console.log("PASS incremental impact index reuses exact files, updates same-length changes, removes files, and isolates projects");

const large = baseMap();
large.ecode_dir = "D:/fixture-large";
large.source_files = Array.from({ length: 500 }, (_, file) => sourceFile(`file-${file}`, `Module${file}`,
  Array.from({ length: 20 }, (_, index) => subprogram(`F${file}_${index}`))));
large.source_file_count = large.source_files.length;
large.source_index = large.source_files;
const cold = buildECodeProjectImpact(large).index_stats;
const warm = buildECodeProjectImpact(large).index_stats;
large.source_files[42].subprograms[3].name = "Edited";
const partial = buildECodeProjectImpact(large).index_stats;
assert.deepEqual([cold, warm, partial].map(stats => stats.reused_file_count), [0, 500, 499]);
console.log("Index benchmark (500 files, 10000 subprograms; reused files / ms):",
  [cold, warm, partial].map(stats => `${stats.reused_file_count} / ${stats.build_ms.toFixed(2)}`).join(", "));
