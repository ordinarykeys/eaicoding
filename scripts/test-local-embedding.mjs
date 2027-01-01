import assert from "node:assert/strict";
import path from "node:path";
import { createServer } from "vite";

globalThis.__EAICODING_LOCAL_EMBEDDING_MODEL_PATH__ = path.resolve(
  "public/models/Xenova/bge-small-zh-v1.5",
);

const server = await createServer({
  server: { middlewareMode: true, watch: null },
  appType: "custom",
  logLevel: "silent",
});

try {
  const module = await server.ssrLoadModule(
    "/src/services/agent/knowledge/jingyi-vector-search.ts",
  );
  const extractor = await module.getJingyiExtractor();
  const result = await extractor("本地中文向量检索验证", {
    pooling: "mean",
    normalize: true,
  });
  assert.equal(result.data?.length, 512, "the local embedding model returns 512 dimensions");
  assert.ok(Array.from(result.data).every(Number.isFinite), "the embedding contains only finite values");
  console.log("PASS local Transformers and ONNX embedding: 512 finite dimensions");
} finally {
  await server.close();
}
