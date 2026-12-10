import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const temp = await mkdtemp(path.join(tmpdir(), "eaicoding-fne-parser-"));
try {
  const file = path.join(temp, "parser.mjs");
  await build({ entryPoints: ["src/services/knowledge/fne-module-parser.ts"], outfile: file, bundle: true, platform: "node", format: "esm" });
  const { mapFneInspection, formatFneInspection, fneCoverageWarning } = await import(pathToFileURL(file).href);
  const result = mapFneInspection({
    fne_path: "D:/fixture/lib/demo.fne", file_sha256: "sha",
    metadata: { name: "演示支持库", guid: "guid", description: "测试库" },
    counts: { commands: 1, dataTypes: 1 },
    commands: [{ name: "打开", returnType: "逻辑型", parameters: [{ name: "路径", typeName: "文本型", receiveVariable: true, description: "文件路径" }] }],
    data_types: [{ name: "窗口类型", events: [{ name: "创建", returnType: "无返回值", parameters: [] }] }],
    coverage: { extraction_complete: true, truncated: false }, warnings: [],
  });
  assert.equal(result.apis.length, 2);
  assert.equal(result.apis[0].name, "打开");
  assert.equal(result.apis[0].params[0].byRef, true);
  assert.equal(result.apis[1].className, "窗口类型");
  assert.equal(result.assemblies.some(item => item.name === "演示支持库"), true);
  assert.equal(result.declarations[0].name, "窗口类型");
  assert.equal(fneCoverageWarning({ coverage: { extraction_complete: false, truncated: true }, warnings: ["参数表被截断"] }), "FNE 元数据导出不完整，索引仅包含探测器已导出的条目。；参数表被截断");
  assert.match(formatFneInspection({ metadata: { name: "演示支持库", guid: "guid" }, counts: { commands: 1, dataTypes: 1 }, commands: [{ name: "打开" }], data_types: [], fne_path: "x", file_sha256: "x", coverage: {}, warnings: [] }), /演示支持库/);
  console.log("PASS FNE metadata maps commands, type events and declarations");
} finally {
  await rm(temp, { recursive: true, force: true });
}
