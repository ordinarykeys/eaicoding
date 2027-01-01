import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const output = path.join(root, ".tmp", "agent-verification-test.mjs");
await build({
  entryPoints: [path.join(root, "src/lib/agent-verification.ts")],
  outfile: output,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
});
const { buildAgentVerificationReceipt } = await import(`${pathToFileURL(output).href}?v=${Date.now()}`);
const call = (id, name) => ({ id, name, arguments: {} });
const result = (id, name, content, extra = {}) => ({
  toolCallId: id,
  toolName: name,
  ok: true,
  content,
  durationMs: 1,
  ...extra,
});
const step = (index, toolCalls, toolResults) => ({ index, toolCalls, toolResults });
const trace = steps => ({ steps });

const changed = { path: "D:/fixture/src/main.txt", before: "before", after: "after" };
let receipt = buildAgentVerificationReceipt(trace([
  step(0, [call("edit", "save_text_file")], [result("edit", "save_text_file", { success: true }, { sourceChange: changed })]),
  step(1, [call("build", "build_ecode_project")], [result("build", "build_ecode_project", { success: true, ecode_dir: "D:/fixture" })]),
]));
assert.deepEqual(receipt, { changedFiles: 1, build: "passed", analysisCoverage: null });

receipt = buildAgentVerificationReceipt(trace([
  step(0, [call("build", "build_ecode_project")], [result("build", "build_ecode_project", { success: true, ecode_dir: "D:/fixture" })]),
  step(1, [call("edit", "save_text_file")], [result("edit", "save_text_file", { success: true }, { sourceChange: changed })]),
]));
assert.equal(receipt.build, "after-change");

receipt = buildAgentVerificationReceipt(trace([
  step(0, [call("build", "build_ecode_project")], [result("build", "build_ecode_project", { success: true, compiled: { success: false } })]),
]));
assert.equal(receipt.build, "failed");

const sourceSha256 = "1".repeat(64);
const outputSha256 = "2".repeat(64);
receipt = buildAgentVerificationReceipt(trace([
  step(0, [call("compile", "compile_efile")], [result("compile", "compile_efile", {
    success: true,
    source_path: "D:/fixture/app.e",
    input_sha256: sourceSha256,
    output_path: "D:/fixture/app.exe",
    output_sha256: outputSha256,
    module_paths_used: ["D:/modules/utility.ec"],
  })]),
]));
assert.deepEqual(receipt.buildEvidence, {
  sourcePath: "D:/fixture/app.e",
  sourceSha256,
  outputPath: "D:/fixture/app.exe",
  outputSha256,
  modulePaths: ["D:/modules/utility.ec"],
});

for (const [toolName, content] of [
  ["build_ecode_project", {
    success: true,
    source_path: "D:/fixture/project.e",
    output_path: "D:/fixture/project.exe",
    module_paths_used: ["D:/modules/project.ec"],
    compiled: {
      success: true,
      source_path: "D:/fixture/project.e",
      output_path: "D:/fixture/project.exe",
      input_sha256: sourceSha256,
      output_sha256: outputSha256,
    },
  }],
  ["finish_project_closed_loop", {
    success: true,
    source_path: "D:/fixture/closed-loop.e",
    output_path: "D:/fixture/closed-loop.exe",
    build: {
      module_paths_used: ["D:/modules/closed-loop.ec"],
      compiled: {
        success: true,
        source_path: "D:/fixture/closed-loop.e",
        output_path: "D:/fixture/closed-loop.exe",
        input_sha256: sourceSha256,
        output_sha256: outputSha256,
      },
    },
  }],
  ["closed_loop_build", {
    success: true,
    source_path: "D:/fixture/generated.e",
    input_sha256: sourceSha256,
    output_path: "D:/fixture/generated.exe",
    output_sha256: outputSha256,
    module_paths_used: ["D:/modules/generated.ec"],
  }],
]) {
  const evidenceReceipt = buildAgentVerificationReceipt(trace([
    step(0, [call("build", toolName)], [result("build", toolName, content)]),
  ]));
  assert.equal(evidenceReceipt.build, "passed", `${toolName} reports a successful build`);
  assert.deepEqual(evidenceReceipt.buildEvidence, {
    sourcePath: content.source_path,
    sourceSha256,
    outputPath: content.output_path,
    outputSha256,
    modulePaths: toolName === "finish_project_closed_loop"
      ? content.build.module_paths_used
      : content.module_paths_used,
  }, `${toolName} preserves compiler provenance`);
}

receipt = buildAgentVerificationReceipt(trace([
  step(0, [call("analysis", "analyze_ecode_project")], [result("analysis", "analyze_ecode_project", { coverage: { complete: false } })]),
]));
assert.deepEqual(receipt, { changedFiles: 0, build: "not-run", analysisCoverage: false });
assert.equal(buildAgentVerificationReceipt(trace([])), null);

const projectStep = (index, name, content, extra = {}, args = {}) => {
  const id = `${index}-${name}`;
  return step(index, [{ ...call(id, name), arguments: args }], [result(id, name, content, extra)]);
};
const a = "D:/work/A.ecode";
const b = "D:/work/B.ecode";
const buildProject = (index, dir, success = true) => projectStep(index, "build_ecode_project", {
  success, ecode_dir: dir, compiled: { success, source_path: `${dir}/app.e` },
});
const rollback = (patch = {}, extra = {}) => projectStep(1, "restore_project_snapshot", {
  success: true, ecode_dir: a, restored_count: 0, deleted_count: 0, ...patch,
}, extra);
const receiptOf = (...steps) => buildAgentVerificationReceipt(trace(steps));
const built = buildProject(0, a);
const unnamed = projectStep(2, "compile_efile", { success: true });
assert.equal(receiptOf(unnamed).build, "unknown", "a missing compiler input cannot confirm a specific project");
assert.equal(receiptOf(built, unnamed).build, "unknown");
const restored = rollback({ restored_count: 2 });
assert.equal(receiptOf(built, restored).build, "after-change");
const legacyBuild = projectStep(0, "build_ecode_project", {
  success: true, compiled: { success: true, source_path: "d:/WORK/a.ecode/bin/app.e" },
});
assert.deepEqual(receiptOf(legacyBuild, restored).projects.map(p => p.build), ["after-change", "not-run"],
  "a legacy binary inside the restored root must not stay green");
assert.deepEqual(receiptOf(legacyBuild, rollback({ deleted_count: 1, ecode_dir: "D:/work/A" })).projects.map(p => p.build),
  ["passed", "not-run"], "a similar prefix does not identify the same directory");
assert.equal(receiptOf(built, rollback({ deleted_count: 1 })).build, "after-change");
assert.equal(receiptOf(built, rollback()).build, "passed");
assert.equal(receiptOf(built, rollback({ restored_count: 1 }, { ok: false })).build, "passed");
assert.equal(receiptOf(built, rollback({ restored_count: 1, success: false })).build, "passed");
assert.equal(receiptOf(built, restored, buildProject(2, a)).build, "passed");
assert.equal(receiptOf(built, rollback({ restored_count: 1, ecode_dir: undefined })).build, "after-change");

const edit = projectStep(1, "save_text_file", {}, {
  sourceChange: { ...changed, path: "d:/WORK/A.ecode/src/main.txt".replaceAll("/", String.fromCharCode(92)) },
});
assert.equal(receiptOf(built, edit).build, "after-change");
assert.equal(receiptOf(edit, buildProject(2, `${a}/`)).build, "passed");
receipt = receiptOf(edit, buildProject(2, b));
assert.equal(receipt.build, "unknown");
assert.equal(receipt.buildEvidence, undefined);
assert.deepEqual(receipt.projects.map(p => p.build), ["not-run", "passed"]);
assert.equal(receipt.projects[1].path, b);
assert.equal(receipt.projects[1].buildEvidence.sourcePath, `${b}/app.e`);
receipt = receiptOf(built, restored, buildProject(2, b));
assert.deepEqual(receipt.projects.map(p => p.build), ["after-change", "passed"]);
receipt = receiptOf(buildProject(0, a, false), buildProject(1, b));
assert.deepEqual(receipt.projects.map(p => p.build), ["failed", "passed"]);
receipt = receiptOf(projectStep(0, "apply_batch_edit", {}, { sourceChanges: [
  { ...changed, path: `${a}/src/sub/main.txt` }, { ...changed, path: `${b}/src/main.txt` },
] }), buildProject(1, a));
assert.deepEqual(receipt.projects.map(p => p.build), ["passed", "not-run"]);
assert.equal(receipt.changedFiles, 2);
receipt = receiptOf(edit, projectStep(2, "compile_efile", { success: true, source_path: "D:/work/B/app.e" }));
assert.notEqual(receipt.build, "passed", "a separate binary cannot certify edited project A");
receipt = receiptOf(projectStep(0, "compile_efile", { success: true, source_path: "D:/x/a.e" }),
  projectStep(1, "compile_efile", { success: false, source_path: "D:/x/b.e" }));
assert.deepEqual(receipt.projects.map(p => p.build), ["passed", "failed"], "sibling binaries are distinct");
for (const [stage, expected] of [["preflight", "preflight-failed"], ["ecode_to_efile", "pack-failed"]]) {
  receipt = receiptOf(built, projectStep(1, "finish_project_closed_loop", {
    ecode_dir: a, stage, success: false, source_path: "D:/original.e", build: null,
  }, { ok: false }));
  assert.equal(receipt.build, expected);
  assert.equal(receipt.buildEvidence, undefined, "no file was sent to ECL");
}
assert.equal(receiptOf(projectStep(0, "finish_project_closed_loop", {
  success: true, build: { compiled: { success: false } },
})).build, "failed");
console.log("PASS per-project verification, rollback freshness, build stages, compiler provenance and scan coverage");
