import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { z } from 'zod';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bundle = await build({
  entryPoints: [path.join(root, 'src/services/agent/tool-schema.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  write: false,
});
const api = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'));
z.config({ jitless: true });
const nativeFunction = globalThis.Function;
globalThis.Function = function blockedDynamicCompilation() {
  throw new Error("Content Security Policy blocked 'unsafe-eval'");
};

try {
  const builtIn = {
    name: 'list_workspace_files',
    description: 'fixture',
    parameters: {
      type: 'object',
      properties: {
        directory: { type: 'string', nullable: true },
        offset: { type: 'integer', minimum: 0, maximum: 200 },
      },
      additionalProperties: false,
    },
  };
  assert.doesNotThrow(() => api.validateToolArguments(builtIn, { directory: null, offset: 0 }));
  assert.throws(() => api.validateToolArguments(builtIn, { offset: 1.5 }), /工具参数不符合 Schema/);
  assert.throws(() => api.validateToolArguments(builtIn, { offset: 0, unexpected: true }), /工具参数不符合 Schema/);
  assert.throws(() => api.validateToolArguments(builtIn, undefined), /工具参数不符合 Schema/);

  const dynamicMcp = {
    name: 'mcp_fixture',
    description: 'fixture',
    parameters: {
      type: 'object',
      properties: {
        mode: { enum: ['limited', 'unlimited'] },
        value: { $ref: '#/definitions/nonNegative' },
      },
      required: ['mode', 'value'],
      additionalProperties: false,
      definitions: { nonNegative: { type: 'number', minimum: 0 } },
      if: { properties: { mode: { const: 'limited' } }, required: ['mode'] },
      then: { properties: { value: { maximum: 10 } } },
    },
  };
  assert.doesNotThrow(() => api.validateToolArguments(dynamicMcp, { mode: 'limited', value: 10 }));
  assert.throws(() => api.validateToolArguments(dynamicMcp, { mode: 'limited', value: 11 }), /工具参数不符合 Schema/);
  assert.doesNotThrow(() => api.validateToolArguments(dynamicMcp, { mode: 'unlimited', value: 11 }));
  assert.throws(() => api.validateToolArguments(dynamicMcp, { mode: 'limited', value: -1 }), /工具参数不符合 Schema/);

  const unsupported = {
    name: 'unsupported_fixture',
    description: 'fixture',
    parameters: { type: 'object', properties: { value: { $ref: 'https://example.invalid/schema' } } },
  };
  // External references must fail closed without trying to fetch a remote schema.
  assert.throws(() => api.validateToolArguments(unsupported, { value: 1 }), /参数 Schema 无法校验/);
  assert.equal(z.object({ value: z.string() }).safeParse({ value: 'ok' }).success, true);

  console.log('PASS tool schema validation runs with dynamic JavaScript compilation blocked, including built-in and MCP schemas');
} finally {
  globalThis.Function = nativeFunction;
}
