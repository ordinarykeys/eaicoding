import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { transform } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempModule = path.join(root, '.tmp', 'mcp-apps-test.mjs');
const source = await readFile(path.join(root, 'src/services/agent/mcp-apps.ts'), 'utf8');
const compiled = await transform(source, { loader: 'ts', format: 'esm', target: 'es2022' });
await writeFile(tempModule, compiled.code);
const helpers = await import(pathToFileURL(tempModule).href + '?run=' + Date.now());

const descriptor = helpers.mcpAppDescriptor('diagnostics', {
  name: 'analyze_project',
  _meta: { ui: { resourceUri: 'ui://diagnostics/project.html' } },
});
assert.deepEqual(descriptor, {
  serverId: 'diagnostics',
  toolName: 'analyze_project',
  resourceUri: 'ui://diagnostics/project.html',
});
assert.equal(helpers.mcpAppDescriptor('diagnostics', {
  name: 'app_only',
  _meta: { ui: { resourceUri: 'ui://diagnostics/app.html', visibility: ['app'] } },
}), undefined);
assert.equal(helpers.isMcpAppOnlyTool({ _meta: { ui: { visibility: ['app'] } } }), true);
assert.equal(helpers.isMcpModelOnlyTool({ _meta: { ui: { visibility: ['model'] } } }), true);
assert.deepEqual(helpers.mcpToolsVisibleToModel([
  { name: 'model-and-app' },
  { name: 'app-only', _meta: { ui: { visibility: ['app'] } } },
  { name: 'explicit-both', _meta: { ui: { visibility: ['model', 'app'] } } },
]).map(tool => tool.name), ['model-and-app', 'explicit-both']);

const resource = helpers.parseMcpAppResource({ contents: [{
  uri: 'ui://diagnostics/project.html',
  mimeType: 'text/html;profile=mcp-app',
  text: '<!doctype html><html><body>diagnostics</body></html>',
  _meta: { ui: { csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] }, permissions: {} } },
}] }, 'ui://diagnostics/project.html');
assert.match(resource.html, /diagnostics/);
assert.deepEqual(resource.meta.csp.connectDomains, []);
helpers.assertMcpAppPilotMetadata(resource.meta);

assert.throws(() => helpers.parseMcpAppResource({ contents: [{
  uri: 'ui://diagnostics/project.html', mimeType: 'text/html', text: '<html></html>',
}] }, 'ui://diagnostics/project.html'), /text\/html;profile=mcp-app/);
assert.throws(() => helpers.assertMcpAppPilotMetadata({ csp: { connectDomains: ['https://api.example'] } }), /不允许外部网络/);
assert.throws(() => helpers.assertMcpAppPilotMetadata({ csp: { resourceDomains: ['https://cdn.example'] } }), /不允许外部网络/);
assert.throws(() => helpers.assertMcpAppPilotMetadata({ permissions: { clipboardWrite: {} } }), /不授予/);
console.log('PASS MCP Apps metadata, resource MIME, visibility and pilot CSP checks');
