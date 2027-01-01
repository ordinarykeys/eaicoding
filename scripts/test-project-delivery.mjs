import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const output = path.join(root, ".tmp", "project-delivery-test.mjs");
await build({ entryPoints: [path.join(root, "src/lib/agent-verification.ts")], outfile: output, bundle: true, platform: "node", format: "esm", target: "node22" });
const { buildAgentDeliveryReceipt } = await import(`${pathToFileURL(output).href}?v=${Date.now()}`);
const makeTrace = (name, content, ok = true, sourceChange) => {
  const call = { id: "call-1", name, arguments: { ecode_dir: "D:/copy" } };
  const result = { toolCallId: call.id, toolName: name, ok, content, durationMs: 1, ...(sourceChange ? { sourceChange } : {}) };
  return { steps: [{ index: 0, toolCalls: [call], toolResults: [result] }] };
};
const change = { path: "D:/copy/src/main.txt", before: "old", after: "new" };
let receipt = buildAgentDeliveryReceipt(makeTrace("save_text_file", { success: true }, true, change));
assert.equal(receipt.changed.length, 1);
assert.deepEqual(receipt.scope, ["D:/copy"]);
assert.equal(receipt.verification.build, "not-run");
receipt = buildAgentDeliveryReceipt(makeTrace("finish_project_closed_loop", { stage: "preflight", success: false }, false));
assert.deepEqual(receipt.steps[0].skipped, ["工程回包", "编译"]);
assert.equal(receipt.verification.build, "preflight-failed");
receipt = buildAgentDeliveryReceipt({ steps: [{ index: 0, toolCalls: [{ id: "pending", name: "build_ecode_project", arguments: {} }], toolResults: [] }] });
assert.equal(receipt.steps[0].stage, "未收到工具回包");
const retry = makeTrace("finish_project_closed_loop", { stage: "preflight", success: false }, false);
retry.steps.push({ ...makeTrace("finish_project_closed_loop", {
  stage: "done", success: true, pack_target: "save-as",
  build: { generated: { success: true, output_path: "D:/copy.e" }, compiled: { success: true } },
}).steps[0], index: 1 });
receipt = buildAgentDeliveryReceipt(retry);
assert.deepEqual(receipt.steps[0].skipped, ["工程回包", "编译"]);
assert.deepEqual(receipt.steps[1].skipped, []);
assert.equal(receipt.steps[1].output, "D:/copy.e");
assert.equal(receipt.steps[1].target, "另存副本");
assert.equal(receipt.verification.build, "passed");
receipt = buildAgentDeliveryReceipt(makeTrace("generate_efile_from_ecode", { stage: "ecode_to_efile", success: true, output_path: "D:/copy.e" }));
assert.equal(receipt.steps[0].stage, "回包成功");
assert.equal(receipt.verification.build, "not-run");

const mixed = makeTrace("build_ecode_project", { ecode_dir: "D:/A", generated: { success: true }, compiled: { success: true } });
const packB = makeTrace("generate_efile_from_ecode", { stage: "ecode_to_efile", success: false, ecode_dir: "D:/B" });
mixed.steps.push({ ...packB.steps[0], index: 1 });
receipt = buildAgentDeliveryReceipt(mixed);
assert.deepEqual(receipt.verification.projects.map(({ path, build }) => [path, build]), [["D:/A", "passed"], ["D:/B", "not-run"]]);
assert.deepEqual(receipt.steps.map(({ path, stage }) => [path, stage]), [["D:/A", "回包成功 · 编译成功"], ["D:/B", "回包失败"]]);

for (const success of [true, false]) {
  const legacy = makeTrace("closed_loop_build", { success, source_path: "D:/generated.e",
    ...(success ? { output_path: "D:/generated.exe" } : { stage: "ecl_compile" }) });
  legacy.steps[0].toolCalls[0].arguments = { code: "..." };
  receipt = buildAgentDeliveryReceipt(legacy);
  assert.equal(receipt.steps[0].stage, success ? "回包成功 · 编译成功" : "回包成功 · 编译未通过");
  assert.equal(receipt.steps[0].output, "D:/generated.e");
  assert.equal(receipt.verification.build, success ? "passed" : "failed");
}
receipt = buildAgentDeliveryReceipt({ steps: [] });
assert.deepEqual(receipt.changed, []);
assert.deepEqual(receipt.scope, []);
assert.deepEqual(receipt.steps, []);
console.log("PASS delivery stages, scope, changed-file evidence and honest unexecuted steps");