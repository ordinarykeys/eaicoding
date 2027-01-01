import assert from "node:assert/strict";
import Ajv from 'ajv';
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { mockIPC, clearMocks } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";
globalThis.window = globalThis;
globalThis.localStorage = { getItem: () => null };
globalThis.fixtureIdb = new Map();
const root = process.cwd();
await mkdir(path.join(root, ".tmp"), { recursive: true });
const temp = await mkdtemp(path.join(root, ".tmp/eaicoding-providers-"));
try {
  await build({
    stdin: {
      contents: `export {createLLMProvider} from './src/services/llm/index'; export {useSettingsStore} from './src/stores/settings'; export {webTools} from './src/services/agent/web-tools'; export {createBonusNoticeController} from './src/lib/account-notices'; export {parseRequestHeaders} from './src/lib/model-headers'; export {withReasoningLevels,resolveReasoningEffort} from './src/lib/model-reasoning'; export {saveNormalizedImage,loadImageData,isImagePath} from './src/services/image-attachments'; export {OpenAIChatCompletionsProvider} from './src/services/llm/openai'; export {OpenAIResponsesProvider} from './src/services/llm/openai-responses'; export {MessagesProvider} from './src/services/llm/provider';`,
      // Exercise the real attachment store alongside every production protocol adapter.
      resolveDir: root,
      loader: "ts",
    },
    outfile: path.join(temp, "test.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    plugins: [
      {
        name: "idb",
        setup(b) {
          b.onResolve({ filter: /^idb-keyval$/ }, () => ({
            path: "idb",
            namespace: "fixture",
          }));
          b.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
            contents: "import { createToolOutputIdbFixture } from " + JSON.stringify(path.join(root, "scripts/helpers/tool-output-idb-fixture.mjs")) + "; const fixture = createToolOutputIdbFixture(globalThis.fixtureIdb); export const { createStore, get, set, del, keys, delMany, update } = fixture;",
            loader: "js", resolveDir: root,
          }));
        },
      },
    ],
  });
  const api = await import(pathToFileURL(path.join(temp, "test.mjs")).href);
  const { operate: operateModelRuntime } = await import(pathToFileURL(path.join(root, "runtime/model-runtime.mjs")).href);
  const originalFetch = globalThis.fetch;
  const radiusRequests = [];
  globalThis.fetch = async (input, init) => {
    radiusRequests.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
    return new Response(JSON.stringify({
      baseUrl: "https://radius-api.fixture/v1",
      models: [{ id: "fixture-model", name: "Fixture model", reasoning: false, input: ["text"], cost: { input: 0, output: 0 }, contextWindow: 32000, maxTokens: 4000 }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const discovered = await operateModelRuntime({
      operation: "discover",
      provider: "radius",
      baseUrl: "https://custom-radius.fixture",
      credential: { type: "api_key", key: "fixture-radius-key" },
    }, { signal: new AbortController().signal, persist: async () => {}, emit: () => {}, prompt: async () => null });
    assert.equal(radiusRequests.length, 1);
    assert.equal(radiusRequests[0].url, "https://custom-radius.fixture/v1/config");
    assert.equal(radiusRequests[0].authorization, "Bearer fixture-radius-key");
    assert.equal(discovered[0].id, "fixture-model");
  } finally {
    globalThis.fetch = originalFetch;
  }
  console.log("PASS Radius model discovery uses the configured gateway and credential");
  const config = {
    provider: "fixture",
    profileId: "fixture-route",
    protocol: "openai-chat-completions",
    baseUrl: "https://gateway.invalid/prefix/v1",
    apiKey: "",
    model: "fixture-coder",
    maxTokens: 1024,
    temperature: 0.2,
  };
  const tools = [{
    name: 'read_file', description: 'Read',
    parameters: {
      type: 'object',
      properties: {
        file_path: { type: 'string' },
        parent: { type: 'string', nullable: true, minLength: 1, maxLength: 80 },
        limit: { type: 'integer', nullable: true, minimum: 1, maximum: 50 },
        done: { type: 'array', minItems: 2, maxItems: 2, items: [{ type: 'number', minimum: 0 }, { type: 'number', exclusiveMinimum: 0 }], additionalItems: false },
      },
      required: ['file_path'],
    },
  }];
  const schemaValidator = new Ajv({ strict: false, validateFormats: false });
  const assertToolSchema = schema => {
    const validate = schemaValidator.compile(schema);
    assert(validate({ file_path: 'fixture.txt', parent: null, limit: null, done: [0, 1] }));
    assert(validate({ file_path: 'fixture.txt', parent: 'root', limit: 50 }));
    assert(!validate({ file_path: 'fixture.txt', parent: '' }), 'empty parent IDs stay invalid on the wire');
    assert(!validate({ file_path: 'fixture.txt', limit: 0 }), 'numeric bounds reach the model');
    assert(!validate({ file_path: 'fixture.txt', done: [0] }), 'tuple lengths reach the model');
    assert(!Array.isArray(schema.properties.done.items), 'model schemas use homogeneous array items');
    assert(!JSON.stringify(schema).includes('nullable'), 'legacy nullable is converted to a standard union');
  };
  let latest,
    mode = "text",
    status = 200,
    errorBody = "invalid key",
    official = false,
    corruptStream = false;
  const sse = (value) =>
    (value.type ? "event: " + value.type + "\n" : "") +
    "data: " +
    JSON.stringify(value) +
    "\n\n";
  mockIPC(
    async (cmd, args) => {
      if (cmd === "cancel_agent_task") return null;
      if (cmd !== "llm_proxy_stream") return null;
      latest = args.request;
      assert.equal(latest.profileId, official ? undefined : "fixture-route");
      if (!official) assert.equal(latest.modelId, config.model, 'transport identifies the model for native header injection');
      if (official) {
        assert.equal(latest.body.output_config.effort, "high");
        assert.equal(latest.body.thinking.type, "enabled");
      }
      for (const h of [
        "Authorization",
        "authorization",
        "x-api-key",
        "x-goog-api-key",
        "x-dsh-auth-token",
      ])
        assert.equal(latest.headers[h], undefined);
      const id = latest.requestId;
      await emit("llm-proxy-stream-start", {
        requestId: id,
        status,
        statusText: "OK",
        headers: {
          ...(status >= 400 ? { 'retry-after-ms': '1', 'x-request-id': 'gateway-fixture' } : {}),
          "content-type": latest.url.includes("/converse")
            ? "application/json"
            : "text/event-stream",
        },
      });
      if (status !== 200)
        return { status, statusText: "Rejected", text: errorBody };
      const tool = {
        id: "call-fixture",
        name: "read_file",
        input: { file_path: "D:/fixture/main.epl" },
      };
      let data;
      if (latest.url.includes("/messages")) {
        // Real official thinking responses carry reasoning before text/tools.
        const offset = official ? 1 : 0;
        data =
          sse({
            type: "message_start",
            message: {
              id: "msg-fixture",
              type: "message",
              role: "assistant",
              model: config.model,
              content: [],
              stop_reason: null,
              usage: { input_tokens: 8, output_tokens: 0 },
            },
          }) +
          (official ?
            sse({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "先检查" } }) +
            sse({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "真实工具证据。" } }) +
            sse({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "fixture-" } }) +
            sse({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "signed" } }) +
            sse({ type: "content_block_stop", index: 0 }) : "") +
          sse({
            type: "content_block_start",
            index: offset,
            content_block:
              mode === "tool"
                ? { type: "tool_use", ...tool }
                : { type: "text", text: "" },
          }) +
          sse({
            type: "content_block_delta",
            index: offset,
            delta:
              mode === "tool"
                ? {
                    type: "input_json_delta",
                    partial_json: '{"file_path":"D:/fixture/main.epl"}',
                  }
                : { type: "text_delta", text: "已完成。" },
          }) +
          sse({ type: "content_block_stop", index: offset }) +
          sse({
            type: "message_delta",
            delta: {
              stop_reason:
                mode === "length"
                  ? "max_tokens"
                  : mode === "tool"
                    ? "tool_use"
                    : "end_turn",
            },
            usage: { output_tokens: 4 },
          }) +
          sse({ type: "message_stop" });
      } else if (latest.url.includes("/responses")) {
        const item =
          mode === "tool"
            ? {
                id: "fc-fixture",
                type: "function_call",
                call_id: tool.id,
                name: tool.name,
                arguments: JSON.stringify(tool.input),
                status: "completed",
              }
            : {
                id: "msg-fixture",
                type: "message",
                role: "assistant",
                content: [
                  { type: "output_text", text: "已完成。", annotations: [] },
                ],
              };
        data =
          sse({
            type: "response.created",
            response: {
              id: "resp-fixture",
              model: config.model,
              status: "in_progress",
              output: [],
            },
          }) +
          sse({
            type: "response.output_item.added",
            output_index: 0,
            item:
              mode === "tool"
                ? { ...item, arguments: "" }
                : { ...item, content: [] },
          }) +
          (mode === "tool"
            ? sse({
                type: "response.function_call_arguments.delta",
                output_index: 0,
                item_id: item.id,
                delta: item.arguments,
              })
            : sse({
                type: "response.content_part.added",
                item_id: item.id,
                output_index: 0,
                content_index: 0,
                part: { type: "output_text", text: "", annotations: [] },
              }) +
              sse({
                type: "response.output_text.delta",
                item_id: item.id,
                output_index: 0,
                content_index: 0,
                delta: "已完成。",
              })) +
          sse({ type: "response.output_item.done", output_index: 0, item }) +
          sse({
            type:
              mode === "length" ? "response.incomplete" : "response.completed",
            response: {
              id: "resp-fixture",
              model: config.model,
              status: mode === "length" ? "incomplete" : "completed",
              incomplete_details:
                mode === "length" ? { reason: "max_output_tokens" } : undefined,
              output: [item],
              usage: { input_tokens: 8, output_tokens: 4, total_tokens: 12 },
            },
          });
      } else if (latest.url.includes(":streamGenerateContent")) {
        data = sse({
          candidates: [
            {
              content: {
                parts:
                  mode === "tool"
                    ? [{ functionCall: { name: tool.name, args: tool.input } }]
                    : [{ text: "已完成。" }],
              },
              finishReason: mode === "length" ? "MAX_TOKENS" : "STOP",
            },
          ],
        });
      } else if (latest.url.includes("/converse")) {
        data = JSON.stringify({
          output: {
            message: {
              content:
                mode === "tool"
                  ? [
                      {
                        toolUse: {
                          toolUseId: tool.id,
                          name: tool.name,
                          input: tool.input,
                        },
                      },
                    ]
                  : [{ text: "已完成。" }],
            },
          },
          stopReason:
            mode === "length"
              ? "max_tokens"
              : mode === "tool"
                ? "tool_use"
                : "end_turn",
        });
      } else {
        data =
          sse({
            id: "completion-fixture",
            choices: [
              {
                index: 0,
                delta:
                  mode === "tool"
                    ? {
                        tool_calls: [
                          {
                            index: 0,
                            id: tool.id,
                            type: "function",
                            function: {
                              name: tool.name,
                              arguments: JSON.stringify(tool.input),
                            },
                          },
                        ],
                      }
                    : { role: "assistant", content: "已完成。" },
                finish_reason: null,
              },
            ],
          }) +
          sse({
            choices: [
              {
                index: 0,
                delta: {},
                finish_reason:
                  mode === "length"
                    ? "length"
                    : mode === "tool"
                      ? "tool_calls"
                      : "stop",
              },
            ],
            usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
          }) +
          "data: [DONE]\n\n";
      }
      if (corruptStream) data = 'data: {broken\n\n' + data;
      // Fragment the byte stream, including JSON and multi-byte Chinese boundaries.
      for (let i = 0; i < data.length; i += 13)
        await emit("llm-proxy-stream-chunk", {
          requestId: id,
          text: data.slice(i, i + 13),
        });
      return { status: 200, statusText: "OK", text: data };
    },
    { shouldMockEvents: true },
  );
  // Work around the mock's stale args.id field; production event API sends eventId.
  const mockInvoke = window.__TAURI_INTERNALS__.invoke;
  window.__TAURI_INTERNALS__.invoke = (cmd, args, options) =>
    mockInvoke(
      cmd,
      cmd === "plugin:event|unlisten" ? { ...args, id: args.eventId } : args,
      options,
    );

  async function run(protocol, history = []) {
    let text = "",
      calls = [],
      metadata,
      error,
      complete = false;
    official = protocol === "deepseek-messages";
    const provider = api.createLLMProvider(
      official
        ? {
            ...config,
            provider: "deepseek",
            profileId: undefined,
            protocol: "anthropic-messages",
            baseUrl: "https://api.deepseek.com/anthropic",
            reasoningEffort: "high",
          }
        : { ...config, protocol },
    );
    await provider.stream(
      [...history, { id: "u", role: "user", content: "你好", timestamp: 1 }],
      {
        onToken: (t) => (text += t),
        onToolCall: (c) => calls.push(c),
        onComplete: (_, m) => {
          metadata = m;
          complete = true;
        },
        onError: (e) => (error = e),
      },
      { tools },
    );
    return { text, calls, metadata, error, complete };
  }
  for (const protocol of [
    "openai-chat-completions",
    "openai-responses",
    "anthropic-messages",
    "google-generative-ai",
    "bedrock-converse",
    "deepseek-messages",
  ]) {
    mode = "text";
    const result = await run(protocol);
    assert.ifError(result.error);
    assert.equal(result.text, "已完成。");
    assert(result.complete);
    assert.equal(result.calls.length, 0);
    assertToolSchema(protocol === 'google-generative-ai' ? latest.body.tools[0].functionDeclarations[0].parametersJsonSchema
      : protocol === 'bedrock-converse' ? latest.body.toolConfig.tools[0].toolSpec.inputSchema.json
      : latest.body.tools[0].function?.parameters ?? latest.body.tools[0].parameters ?? latest.body.tools[0].input_schema);
    mode = "tool";
    const tool = await run(protocol);
    assert.ifError(tool.error);
    assert.equal(tool.calls[0].name, "read_file");
    assert.deepEqual(tool.calls[0].arguments, {
      file_path: "D:/fixture/main.epl",
    });
    const history = [
      {
        id: "a",
        role: "assistant",
        content: "",
        toolCalls: tool.calls,
        providerMessage: tool.metadata?.providerMessage,
        timestamp: 2,
      },
      {
        id: "t",
        role: "tool",
        content: "真实源码",
        toolCallId: tool.calls[0].id,
        toolName: "read_file",
        timestamp: 3,
      },
    ];
    mode = "text";
    assert.ifError((await run(protocol, history)).error);
    assert(JSON.stringify(latest.body).includes("真实源码"));
    mode = "length";
    const truncated = await run(protocol);
    assert.equal(truncated.error?.name, "LLMOutputLimitError");
    assert.equal(truncated.calls.length, 0);
    assert(!truncated.complete);
  }
  console.log('PASS nullable IDs, numeric bounds and bounded tuple schemas survive all six provider wire formats');
  mode = 'tool'; corruptStream = true;
  for (const protocol of ['deepseek-messages', 'google-generative-ai']) {
    const result = await run(protocol);
    assert.equal(result.calls.length, 0, protocol); assert(!result.complete); assert.equal(result.error?.code, 'TRANSPORT');
  }
  corruptStream = false;
  mode = "text";
  config.modelMetadata = { reasoning: true, thinkingLevelMap: { off: 'none', minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: null, ultra: 'ultra' } };
  for (const effort of ['low', 'ultra', 'off']) {
    config.reasoningEffort = effort;
    for (const protocol of ['openai-chat-completions', 'openai-responses']) {
      assert.ifError((await run(protocol)).error);
      assert.equal(protocol === 'openai-responses' ? latest.body.reasoning.effort : latest.body.reasoning_effort, effort === 'off' ? 'none' : effort);
    }
  }
  delete config.reasoningEffort; delete config.modelMetadata;
  console.log('PASS selected reasoning values including none and ultra reach the OpenAI wire unchanged');
  const foreign = {
    id: "foreign",
    role: "assistant",
    content: "此前的答复",
    timestamp: 1,
    providerMessage: {
      role: "assistant",
      geminiContent: { role: "model", parts: [{ text: "此前的答复" }] },
      geminiModel: "other-model",
    },
  };
  assert.ifError((await run("openai-chat-completions", [foreign])).error);
  console.log("PASS provider switches ignore incompatible replay envelopes");
  status = 401;
  mode = "text";
  const rejected = await run("anthropic-messages");
  assert(rejected.error);
  assert(!rejected.complete);
  status = 200;
  const empty = { id: "empty", role: "assistant", content: "", timestamp: 0 };
  assert.ifError((await run("deepseek-messages", [empty])).error);
  assert(latest.body.messages.every(message => message.content.length > 0), "skip empty history messages, as Harness does");
  const replayHistory = [
    { id: "a", role: "assistant", content: "执行当前工具", timestamp: 1,
      toolCalls: [{ id: "current-call", name: "read_file", arguments: { file_path: "current.epl" } }],
      providerMessage: { deepseekModel: config.model, deepseekBlocks: [
        { type: "thinking", thinking: "原生推理", signature: "fixture-signature" },
        { type: "text", text: "已被修改的旧文本" },
        { type: "tool_use", id: "stale-call", name: "read_file", input: { file_path: "old.epl" } },
      ] } },
    { id: "t", role: "tool", toolCallId: "current-call", content: "工具结果", timestamp: 2 },
  ];
  assert.ifError((await run("deepseek-messages", replayHistory)).error);
  const replay = latest.body.messages[0].content;
  assert.deepEqual(replay.map(block => block.type), ["thinking", "text", "tool_use"]);
  assert.equal(replay[0].signature, "fixture-signature");
  assert.equal(replay[1].text, "执行当前工具");
  assert.equal(replay[2].id, "current-call", "stale replay cannot replace live tool calls");
  mode = "tool";
  const thinkingTool = await run("deepseek-messages");
  assert.ifError(thinkingTool.error);
  assert.equal(thinkingTool.metadata.reasoningContent, "先检查真实工具证据。");
  const thinkingHistory = JSON.parse(JSON.stringify([
    { id: "thinking", role: "assistant", content: "", timestamp: 1, toolCalls: thinkingTool.calls, ...thinkingTool.metadata },
    { id: "result", role: "tool", toolCallId: thinkingTool.calls[0].id, content: "保留真实结果", timestamp: 2 },
  ]));
  mode = "text";
  assert.ifError((await run("deepseek-messages", thinkingHistory)).error);
  assert.deepEqual(latest.body.messages[0].content[0], { type: "thinking", thinking: "先检查真实工具证据。", signature: "fixture-signed" });
  for (const metadata of [undefined, { deepseekModel: "different-model", deepseekBlocks: thinkingTool.metadata.providerMessage.deepseekBlocks }, { deepseekModel: config.model, deepseekBlocks: "broken" }]) {
    const degraded = JSON.parse(JSON.stringify(thinkingHistory));
    degraded[0].providerMessage = metadata;
    assert.ifError((await run("deepseek-messages", degraded)).error);
    assert.deepEqual(latest.body.messages[0].content[0], { type: "thinking", thinking: "先检查真实工具证据。" }, "durable reasoning survives absent/foreign/malformed replay without reusing its signature");
    assert.equal(latest.body.messages[0].content.at(-1).id, thinkingTool.calls[0].id);
  }
  console.log("PASS real signed thinking/tool SSE, JSON persistence and durable reasoning after native replay degrades");
  const beforeInvalid = latest;
  assert.match((await run("deepseek-messages", [replayHistory[1]])).error.message, /缺少对应调用/);
  assert.equal(latest, beforeInvalid, "reject unmatched tool history before network I/O");
  status = 400;
  errorBody = JSON.stringify({ error: { type: "invalid_request_error", message: "messages.1.content: invalid tool_use_id (Bearer fixture-secret sk-fixturesecret)" } });
  const invalidRequest = await run("deepseek-messages");
  assert.equal(invalidRequest.error.status, 400);
  assert.match(invalidRequest.error.message, /messages.1.content: invalid tool_use_id/);
  assert(!/fixture-secret|sk-fixturesecret/.test(invalidRequest.error.message));
  assert.equal(invalidRequest.error.retryable, false);
  assert(!invalidRequest.complete && invalidRequest.calls.length === 0);
  for (const protocol of ['openai-chat-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai', 'bedrock-converse', 'deepseek-messages']) {
    for (const rejectedStatus of [403, 429, 502, 503, 504]) {
      status = rejectedStatus;
      errorBody = '<!DOCTYPE html><html><head><title>Just a moment...</title></head><body><script>fixture-secret</script>network challenge' + 'x'.repeat(20000) + '</body></html>';
      const rejected = await run(protocol);
      assert.equal(rejected.error?.name, 'LLMError', protocol);
      assert.equal(rejected.error.status, status, protocol);
      assert.equal(rejected.error.code, status === 403 ? 'AUTH' : status === 429 ? 'RATE_LIMIT' : 'SERVER', protocol);
      assert.equal(rejected.error.retryable, status !== 403, protocol);
      assert.equal(rejected.error.providerRetryAfterMs, 1, protocol);
      assert.equal(rejected.error.requestId, 'gateway-fixture', protocol);
      assert(!/DOCTYPE|<html|script|fixture-secret/i.test(rejected.error.message), protocol);
      assert(rejected.error.message.length < 200, protocol);
      assert(!rejected.complete && rejected.calls.length === 0, protocol);
    }
  }
  console.log('PASS six provider paths preserve HTTP classification, Retry-After and request identity without exposing HTML across 30 gateway cases');
  status = 200;
  console.log("PASS DeepSeek empty history, current tool replay with signed thinking, preflight validation and redacted HTTP 400 details");
  console.log(
    "PASS five provider protocols plus official DeepSeek Messages, real SDK stream/tool parsing, replay, truncation and credential-free transport",
  );
  const imageBytes = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
  const image = await api.saveNormalizedImage({ bytes: imageBytes, width: 1, height: 1, name: 'diagram.png' });
  const expectedImage = Buffer.from(imageBytes).toString('base64');
  assert(!JSON.stringify(image).includes(expectedImage), 'chat image reference must not contain bytes');
  const persistedImage = JSON.parse(JSON.stringify(image));
  assert.equal((await api.loadImageData(persistedImage)).data, expectedImage);
  const imageHistory = [{ id: 'image-user', role: 'user', content: 'Inspect this diagram', images: [persistedImage], timestamp: 0 }];
  config.inputModalities = ['text', 'image']; mode = 'text';
  for (const protocol of ['openai-chat-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai', 'bedrock-converse', 'deepseek-messages']) {
    const result = await run(protocol, imageHistory); assert.ifError(result.error); assert(result.complete);
    const body = latest.body;
    const blocks = protocol === 'google-generative-ai' ? body.contents.flatMap(message => message.parts)
      : protocol === 'openai-responses' ? body.input.filter(message => Array.isArray(message.content)).flatMap(message => message.content)
      : body.messages.filter(message => Array.isArray(message.content)).flatMap(message => message.content);
    const part = blocks.find(part => part.image_url || part.type === 'image' || part.image || part.inlineData);
    assert(part, protocol + ' must send an image block');
    const actual = part.image_url ? (typeof part.image_url === 'string' ? part.image_url : part.image_url.url).split(',')[1] : part.source?.data ?? part.inlineData?.data ?? part.image?.source.bytes;
    assert.equal(actual, expectedImage, protocol);
    config.inputModalities = ['text']; const before = latest;
    const unsupported = await run(protocol, imageHistory);
    assert.equal(unsupported.error?.code, 'UNSUPPORTED_CONTENT'); assert(!unsupported.complete); assert.equal(latest, before, 'unsupported images must not reach the network');
    config.inputModalities = ['text', 'image'];
  }
  const savedImage = globalThis.fixtureIdb.get(image.id);
  globalThis.fixtureIdb.set(image.id, { ...savedImage, data: savedImage.data.replace('AAAA', 'AAAB') });
  await assert.rejects(api.loadImageData(image), /校验|无效|类型/);
  globalThis.fixtureIdb.set(image.id, savedImage);
  assert.equal(api.isImagePath('notespng'), false); assert.equal(api.isImagePath('C:/fixture/DIAGRAM.PNG'), true);
  console.log('PASS six protocol image inputs carry verified pixels, preserve JSON history references, reject text-only models and detect corrupted attachment bytes');
  delete config.inputModalities;

  // Same Harness notice controller: expiry, head promotion and stale-account isolation.
  clearMocks();
  for (const finish of ["stop", "length", "missing"]) {
    mockIPC(async (cmd, args) => {
      if (cmd !== "model_runtime_run") return null;
      assert.equal(args.profileId, "fixture-route");
      assert.equal(args.input.credential, undefined);
      assert.equal(args.input.provider, undefined);
      await emit("model-runtime-event", { requestId: "other-request", event: { type: "text_delta", delta: "wrong" } });
      await emit("model-runtime-event", { requestId: args.requestId, event: { type: "text_delta", delta: "fixture native" } });
      if (finish !== "missing") await emit("model-runtime-event", { requestId: args.requestId, event: { type: "done", message: { role: "assistant", stopReason: finish, content: [{ type: "toolCall", id: "native-call", name: "read_file", arguments: { path: "fixture" } }] } } });
      return { completed: true };
    }, { shouldMockEvents: true });
    const native = api.createLLMProvider({ ...config, protocol: "pi-ai", modelMetadata: { api: "openai-responses" } });
    const calls = []; let answer, error, text = "";
    await native.stream([{ id: "native-input", role: "user", content: "hello", timestamp: 1 }], { onToken: token => { text += token; }, onToolCall: call => calls.push(call), onComplete: value => { answer = value; }, onError: value => { error = value; } });
    assert.equal(text, "fixture native");
    if (finish === "stop") { assert.equal(answer, text); assert.equal(calls.length, 1); assert.equal(error, undefined); }
    else { assert(error); assert.equal(answer, undefined); assert.equal(calls.length, 0); }
    clearMocks();
  }
  console.log("PASS native SDK provider transport isolates requests and gates tools on complete, untruncated responses");
  mockIPC(async (cmd, args) => {
    if (cmd !== 'model_runtime_run') return null;
    return { failure: { message: 'upstream unavailable', code: 'SERVER', status: 503, providerRetryAfterMs: 250, requestId: 'native-gateway' } };
  }, { shouldMockEvents: true });
  let nativeFailure;
  await api.createLLMProvider({ ...config, protocol: 'pi-ai' }).stream([], { onToken() {}, onComplete() { assert.fail('native gateway failure accepted'); }, onError: error => { nativeFailure = error; } });
  assert.equal(nativeFailure.status, 503); assert.equal(nativeFailure.code, 'SERVER'); assert(nativeFailure.retryable);
  assert.equal(nativeFailure.providerRetryAfterMs, 250); assert.equal(nativeFailure.requestId, 'native-gateway');
  clearMocks();
  console.log('PASS native process failure facts survive the Tauri bridge');
  for (const [reason, code] of [['content_filter', 'UNSUPPORTED_CONTENT'], ['insufficient_system_resource', 'SERVER'], ['tool_calls', 'TRANSPORT']]) {
    const call = { id: 'call-1', index: 0, function: { name: 'read_file', arguments: '{"file_path":"a.txt"}' } };
    const text = sse({ choices: [{ delta: { tool_calls: [call] } }] }) +
      (reason === 'tool_calls' ? 'data: {broken\n\n' : '') + sse({ choices: [{ delta: {}, finish_reason: reason }] });
    mockIPC(async (cmd, args) => {
      if (cmd !== 'llm_proxy_stream') return null;
      if (reason !== 'insufficient_system_resource') await emit('llm-proxy-stream-chunk', { requestId: args.request.requestId, text });
      return { status: 200, statusText: 'OK', text };
    }, { shouldMockEvents: true });
    const provider = api.createLLMProvider({ ...config, provider: 'deepseek', profileId: undefined, protocol: 'openai-chat-completions' });
    let error, completed = false, called = false;
    await provider.stream([], { onToken() {}, onComplete() { completed = true; }, onToolCall() { called = true; }, onError(e) { error = e; } }, { tools });
    assert.equal(called, false, reason); assert.equal(completed, false, reason); assert.equal(error?.code, code, reason);
    clearMocks();
  }
  console.log('PASS rejected or malformed DeepSeek streams never dispatch tools');
  for (const broken of [true, false]) {
    const text = broken ? 'data: {broken\n\n' + sse({ output_text: 'partial' }) : JSON.stringify({ output_text: 'literal data: text' });
    mockIPC(async cmd => cmd === 'llm_proxy_stream' ? { status: 200, statusText: 'OK', text } : null, { shouldMockEvents: true });
    let error, answer;
    await new api.OpenAIResponsesProvider(config).stream([], { onToken() {}, onComplete(value) { answer = value; }, onError(value) { error = value; } });
    if (broken) { assert.equal(answer, undefined); assert.equal(error?.code, 'TRANSPORT'); }
    else { assert.ifError(error); assert.equal(answer, 'literal data: text'); }
    clearMocks();
  }
  console.log('PASS buffered Responses reject malformed frames and preserve literal data: text');
  for (const Provider of [api.OpenAIChatCompletionsProvider, api.OpenAIResponsesProvider, api.MessagesProvider]) {
    let wire;
    mockIPC(async (cmd, args) => {
      if (cmd !== 'llm_proxy_stream') return null; wire = args.request.body;
      const text = args.request.url.endsWith('/messages') ? 'data: ' + JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'ok' } }) + '\n\n' : JSON.stringify({ output_text: 'ok', choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] });
      return { status: 200, statusText: 'OK', text };
    }, { shouldMockEvents: true });
    let error, done;
    await new Provider({ ...config, provider: 'deepseek', profileId: undefined, inputModalities: ['text', 'image'] }).stream(imageHistory, { onToken() {}, onComplete: () => { done = true; }, onError: value => { error = value; } }, { tools });
    if (Provider === api.OpenAIChatCompletionsProvider) assertToolSchema(wire.tools[0].function.parameters);
    assert.ifError(error); assert(done); assert(JSON.stringify(wire).includes(expectedImage), Provider.name); clearMocks();
  }
  console.log('PASS legacy Chat Completions, Responses and Messages adapters send actual image bytes');
  mockIPC(async (cmd, args) => {
    if (cmd !== 'model_runtime_run') return null;
    const imagePart = args.input.context.messages.find(message => message.role === 'user').content.find(part => part.type === 'image');
    assert.equal(imagePart.data, expectedImage); assert.equal(imagePart.mimeType, 'image/png');
    assertToolSchema(args.input.context.messages.find(message => message.toolsAdded)?.toolsAdded[0].parameters);
    await emit('model-runtime-event', { requestId: args.requestId, event: { type: 'done', message: { role: 'assistant', stopReason: 'stop', content: [] } } });
    return { completed: true };
  }, { shouldMockEvents: true });
  let nativeImageError;
  await api.createLLMProvider({ ...config, protocol: 'pi-ai', inputModalities: ['text', 'image'] }).stream(imageHistory, { onToken() {}, onComplete() {}, onError: error => { nativeImageError = error; } }, { tools });
  assert.ifError(nativeImageError); clearMocks();
  console.log('PASS durable image references become pi-ai image content at the native process boundary');

  const encrypted = new Map();
  let savedProvider;
  mockIPC(async (cmd, args) => {
    if (cmd === 'encrypt_secret') { const token = 'fixture-encrypted-' + encrypted.size; encrypted.set(token, args.plaintext); return token; }
    if (cmd === 'model_provider_save') { savedProvider = args.input; return null; }
    return null;
  });
  const configuredModel = { id: 'header-coder', name: 'Header Coder', ownedBy: null, reasoning: true, defaultEffort: 'high',
    thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: null, ultra: null },
    headers: { 'X-Tenant': 'fixture-private-header' } };
  const profileId = await api.useSettingsStore.getState().addProfile({ ...config, name: 'Header Fixture', custom: true, authMode: 'api-key', model: configuredModel.id, models: [configuredModel] });
  const savedModel = savedProvider.models[0];
  assert.equal(savedModel.headers, undefined);
  assert.equal(JSON.parse(encrypted.get(savedModel.headersEncrypted))['X-Tenant'], 'fixture-private-header');
  assert(!JSON.stringify(globalThis.fixtureIdb).includes('fixture-private-header'));
  assert(!JSON.stringify([...globalThis.fixtureIdb.values()]).includes('fixture-private-header'), 'plaintext request headers stay out of IndexedDB');
  await api.useSettingsStore.getState().selectModel(profileId, configuredModel.id);
  assert.equal((await api.useSettingsStore.getState().resolveLLMConfig()).reasoningEffort, 'high');
  await api.useSettingsStore.getState().updateProfile(profileId, { models: [{ ...savedModel, ...api.withReasoningLevels(savedModel, ['low']) }], reasoningEffort: 'high' });
  assert.equal(api.useSettingsStore.getState().profiles.find(p => p.id === profileId).reasoningEffort, undefined, 'removing a supported/default level clears stale selections');
  assert.equal((await api.useSettingsStore.getState().resolveLLMConfig()).reasoningEffort, undefined);
  assert.equal(savedProvider.models[0].headersEncrypted, savedModel.headersEncrypted, 'unrelated model edits retain encrypted headers');
  await api.useSettingsStore.getState().updateProfile(profileId, { models: [{ ...savedModel, headers: {} }] });
  assert.equal(savedProvider.models[0].headersEncrypted, undefined, 'deleting all header rows clears saved headers');
  for (const rows of [[{ name: 'X-Tenant', value: 'a' }, { name: 'x-tenant', value: 'b' }], [{ name: 'Host', value: 'example.invalid' }], [{ name: 'X-Tenant', value: String.fromCharCode(10) }]]) assert.throws(() => api.parseRequestHeaders(rows));
  assert.deepEqual(api.parseRequestHeaders([{ name: '', value: '' }, { name: ' X-Tenant ', value: 'a' }]), { 'X-Tenant': 'a' });
  clearMocks();
  console.log('PASS encrypted per-model headers, clearing/preserving saved values, header validation and stale reasoning defaults');
  let published = [],
    batch = {
      accountId: "A",
      bonuses: [
        { orderId: "expired", message: "old", expiresAt: "2000-01-01" },
        { orderId: "one", title: "", message: "first", expiresAt: "" },
        { orderId: "two", message: "second", expiresAt: "" },
      ],
    };
  const acks = [];
  const controller = api.createBonusNoticeController({
    ackRetryDelayMs: 1,
    ackRetryMaxDelayMs: 5,
    read: async () => batch,
    acknowledge: async (a, o) => {
      acks.push([a, o]);
      return true;
    },
    publish: (n) => (published = n),
  });
  controller.begin();
  await controller.refresh();
  assert.deepEqual(
    published.map((n) => n.orderId),
    ["one", "two"],
  );
  controller.shown("one");
  controller.dismiss("one");
  assert.equal(published[0].orderId, "two");
  controller.shown("two");
  for (let i = 0; i < 100 && acks.length < 2; i++)
    await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(acks, [
    ["A", "one"],
    ["A", "two"],
  ]);
  controller.end();
  assert.equal(published.length, 0);
  console.log(
    "PASS account notice expiry, empty titles, stacked dismissal, acknowledgements and logout cleanup",
  );
} finally {
  clearMocks();
  await rm(temp, { recursive: true, force: true });
}
