import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = process.cwd();
const temp = await mkdtemp(path.join(root, ".tmp/llm-sse-"));
try {
  await build({
    stdin: { contents: "export { createSseJsonEventParser } from './src/services/llm/openai-shared';", resolveDir: root, loader: "ts" },
    outfile: path.join(temp, "parser.mjs"), bundle: true, platform: "node", format: "esm", target: "node22",
  });
  const { createSseJsonEventParser } = await import(pathToFileURL(path.join(temp, "parser.mjs")).href);
  const payload = { type: "message", text: "x".repeat(32_000) };
  const source = `data: ${JSON.stringify(payload)}\n\n` + "data: [DONE]\n\n";
  const events = [];
  const parser = createSseJsonEventParser((event) => events.push(event));
  for (let i = 0; i < source.length; i++) parser.feed(source[i]);
  parser.flush();
  assert.deepEqual(events, [payload]);
  console.log(`PASS fragmented SSE frame (${source.length} one-character chunks)`);
} finally {
  await rm(temp, { recursive: true, force: true });
}
