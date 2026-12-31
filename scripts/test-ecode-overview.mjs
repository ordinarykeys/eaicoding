import assert from "node:assert/strict";
import { build } from "esbuild";

const bundle = await build({
  stdin: { contents: [
    'export { buildECodeProjectImpact } from "./src/services/agent/ecode-impact";',
    'export { overviewDocument } from "./src/components/ecode-overview-model";',
  ].join("\n"), resolveDir: process.cwd() },
  bundle: true, format: "esm", write: false, define: { "process.env.NODE_ENV": '"production"' },
});
const { buildECodeProjectImpact, overviewDocument } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString("base64")}`);

const file = (path, assembly, line) => ({ path, relative_path: path, assembly,
  subprograms: [{ name: "提交订单", line, calls: [] }] });
const map = {
  ecode_dir: "fixture", support_libraries: [], skipped_module_file_count: 0,
  source_files: [file("a.txt", "Other", 4), file("b.txt", "Main", 20)],
  windows: [{ path: "W.xml", relative_path: "W.xml", content: { format: "epackager-xml", name: "W",
    controls: [{ name: "提交", type: "按钮", events: [{ name: "单击", handler: "Main::提交订单" }] }],
  } }],
};
map.source_files[1].subprograms.push({ name: "入口", line: 1, calls: ["提交订单", "缺失"] });
const result = buildECodeProjectImpact(map);
const target = result.event_bindings[0].candidates[0];
assert.deepEqual(result.call_references[0].candidates, [target], "prefer the caller assembly");
assert.deepEqual(result.call_references[1].candidates, []);
const doc = overviewDocument(target.path, target.subprogram, target.line);
assert.deepEqual([doc.path, doc.title, doc.startLine, doc.loadFromDisk], ["b.txt", "提交订单", 20, true]);
map.source_files[1].subprograms[0].line = 25;
const moved = buildECodeProjectImpact(map).event_bindings[0].candidates[0];
assert.equal(moved.line, 25);
assert.notEqual(overviewDocument(moved.path, moved.subprogram, moved.line).id, doc.id);
assert.equal(overviewDocument("module.json", "引用来源").startLine, 1);
console.log("PASS overview resolves calls, events, moved lines and dependency previews");
