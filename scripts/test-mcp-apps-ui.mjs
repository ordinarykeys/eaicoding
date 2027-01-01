import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempRoot = path.join(root, '.tmp');
await mkdir(tempRoot, { recursive: true });
const temp = path.join(tempRoot, 'mcp-apps-ui');
const artifacts = path.join(tempRoot, 'mcp-apps-ui-evidence');
await rm(temp, { recursive: true, force: true });
await rm(artifacts, { recursive: true, force: true });
await Promise.all([mkdir(temp, { recursive: true }), mkdir(artifacts, { recursive: true })]);

const pageErrors = [];
const externalRequests = [];
const nativeCalls = [];
const dispatchAttempts = [];
const serverCalls = [];
let browserContext;
let appPage;
let mainPage;
let server;

const appHtml = `<!doctype html><html><head><meta charset="utf-8"></head><body>
<script>
  const state = { input: null, result: null, tools: [] };
  const send = message => parent.postMessage(message, '*');
  const callReadOnlyTool = () => send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'read_diagnostics', arguments: { project: 'fixture' } } });
  window.addEventListener('message', async event => {
    if (event.source !== parent) return;
    const message = event.data;
    if (message.method === 'ui/notifications/tool-input') state.input = message.params;
    if (message.id === 1 && message.result?.hostInfo) {
      send({ jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} });
    }
    if (message.method === 'ui/notifications/tool-result') {
      state.result = message.params;
      document.body.dataset.parentTauri = (() => { try { return String(parent.__TAURI_INTERNALS__.secret); } catch { return 'blocked'; } })();
      document.body.dataset.ownTauri = String(typeof window.__TAURI_INTERNALS__?.invoke === 'function');
      try {
        await window.__TAURI_INTERNALS__.invoke('agent_runtime_settings', {});
        document.body.dataset.forbiddenInvoke = 'allowed';
      } catch (error) {
        document.body.dataset.forbiddenInvoke = error instanceof Error ? error.message : String(error);
      }
      fetch('https://blocked.invalid/diagnostics').catch(() => {});
      send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    }
    if (message.id === 2 && !message.method) {
      state.tools = message.result?.tools || [];
      callReadOnlyTool();
    }
    if (message.id === 3 && !message.method) {
      document.body.dataset.allowedCall = message.result?.content?.[0]?.text || '';
      send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'write_fix', arguments: { project: 'fixture' } } });
    }
    if (message.id === 4 && !message.method) {
      document.body.dataset.rejectedCall = message.error?.message || '';
      document.body.dataset.initialInput = JSON.stringify(state.input);
      document.body.dataset.initialResult = JSON.stringify(state.result);
      document.body.dataset.tools = JSON.stringify(state.tools);
      document.body.dataset.complete = 'true';
      document.body.textContent = '工程诊断 App 已载入';
    }
    if (message.method === 'ui/initialize') {
      send({ jsonrpc: '2.0', id: message.id, result: {
        protocolVersion: message.params.protocolVersion,
        hostInfo: { name: 'EAiCoding', version: '0.3.2' },
        hostCapabilities: { serverTools: {} },
        hostContext: { displayMode: 'inline', platform: 'desktop' },
      } });
    }
  });
  send({ jsonrpc: '2.0', id: 1, method: 'ui/initialize', params: {
    protocolVersion: '2026-01-26', appInfo: { name: 'Fixture diagnostics', version: '1.0.0' }, appCapabilities: {},
  } });
</script></body></html>`;

const fixture = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { mockIPC } from '@tauri-apps/api/mocks';
import { McpAppViewer } from './src/components/mcp-app-viewer.tsx';
import './src/styles/mcp-apps.css';

const resourceUri = 'ui://diagnostics/project.html';
const tools = [
  { name: 'analyze_project', description: 'Analyze project diagnostics', readOnly: false, inputSchema: { type: 'object', properties: {}, additionalProperties: false }, _meta: { ui: { resourceUri } } },
  { name: 'read_diagnostics', description: 'Read diagnostics', readOnly: true, inputSchema: { type: 'object', properties: { project: { type: 'string' } }, required: ['project'], additionalProperties: false } },
  { name: 'write_fix', description: 'Write a project fix', readOnly: false, inputSchema: { type: 'object', properties: { project: { type: 'string' } }, required: ['project'], additionalProperties: false } },
];
const config = { skillDirectories: [], disabledSkills: [], additionalRoots: [], commandsEnabled: false, allowedExecutables: [], idleTimeoutSeconds: 600,
  mcpServers: [{ id: 'diagnostics', name: '工程诊断', enabled: true, transport: 'http', command: '', args: [], env: {}, url: 'https://fixture.invalid/mcp', headers: {}, allowedTools: [], readOnlyTools: ['read_diagnostics'] }] };
const calls = [];
mockIPC(async (command, args) => {
  calls.push({ command, args: structuredClone(args ?? {}) });
  if (command === 'agent_runtime_settings') return config;
  if (command === 'default_workspace') return 'D:/fixture-workspace';
  if (command === 'mcp_app_register') return 'http://mcp-app.localhost/' + args.id;
  if (command === 'mcp_app_release' || command === 'cancel_agent_task') return {};
  if (command === 'agent_runtime_request') {
    const input = args.input;
    if (input.operation === 'scope.open' || input.operation === 'scope.close') return {};
    if (input.operation === 'mcp.tools') return { tools };
    if (input.operation === 'mcp.read') return { contents: [{
      uri: resourceUri,
      mimeType: 'text/html;profile=mcp-app',
      text: ${JSON.stringify(appHtml)},
      _meta: { ui: { csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] }, permissions: {} } },
    }] };
    throw new Error('unexpected runtime operation: ' + input.operation);
  }
  throw new Error('unexpected Tauri command: ' + command);
});

window.__TAURI_INTERNALS__.secret = 'host-only';
window.fixture = { calls, windows: {}, permissionEvents: [] };
const descriptor = { serverId: 'diagnostics', toolName: 'analyze_project', resourceUri };
const call = { id: 'call-1', name: 'mcp_diagnostics_analyze_project', arguments: { project: 'fixture' } };
const result = { toolCallId: call.id, toolName: call.name, ok: true, durationMs: 10,
  content: { content: [{ type: 'text', text: '2 diagnostics found' }] }, mcpApp: descriptor };
createRoot(document.getElementById('root')).render(<McpAppViewer descriptor={descriptor} call={call} result={result} />);
`;

const webviewWindowPlugin = {
  name: 'mcp-app-webview-window-test-double',
  setup(buildApi) {
    buildApi.onResolve({ filter: /^@tauri-apps\/api\/webviewWindow$/ }, () => ({ path: 'webview-window-test-double', namespace: 'mcp-app-test' }));
    buildApi.onLoad({ filter: /.*/, namespace: 'mcp-app-test' }, () => ({
      loader: 'js',
      contents: `
        export class WebviewWindow {
          constructor(label, options) {
            this.listeners = new Map();
            window.fixture.windows[label] = this;
            void window.__mcpAppWindowOpened({ label, url: options.url }).then(
              () => this.emit('tauri://created'),
              error => this.emit('tauri://error', { payload: String(error) }),
            );
          }
          once(event, callback) {
            const listeners = this.listeners.get(event) ?? [];
            listeners.push(callback);
            this.listeners.set(event, listeners);
            return Promise.resolve(() => {});
          }
          emit(event, payload) {
            const listeners = this.listeners.get(event) ?? [];
            this.listeners.delete(event);
            for (const listener of listeners) listener(payload);
          }
          async close() { this.emit('tauri://destroyed'); }
        }
      `,
    }));
  },
};

const permissionScopePlugin = {
  name: 'mcp-app-permission-scope-test-double',
  setup(buildApi) {
    buildApi.onResolve({ filter: /^@\/services\/permissions$/ }, () => ({ path: 'permission-scope-test-double', namespace: 'permission-test' }));
    buildApi.onLoad({ filter: /.*/, namespace: 'permission-test' }, () => ({
      loader: 'js',
      contents: `
        export function registerPermissionScope(scopeId, sessionId, readOnly) {
          window.fixture.permissionEvents.push({ type: 'register', scopeId, sessionId, readOnly });
        }
        export function unregisterPermissionScope(scopeId) {
          window.fixture.permissionEvents.push({ type: 'unregister', scopeId });
        }
        export function withAgentPermission(args) { return args; }
      `,
    }));
  },
};

try {
  const modulePath = process.env.EAICODING_PLAYWRIGHT_MODULE;
  const playwright = await import(modulePath ? (modulePath.startsWith('file:') ? modulePath : pathToFileURL(path.resolve(modulePath)).href) : 'playwright');
  const hostScript = await readFile(path.join(root, 'src-tauri/src/mcp_app_host.js'), 'utf8');
  const built = await build({
    absWorkingDir: root,
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    write: false,
    logLevel: 'error',
    tsconfig: path.join(root, 'tsconfig.json'),
    outfile: path.join(temp, 'fixture.js'),
    plugins: [webviewWindowPlugin, permissionScopePlugin],
    stdin: { resolveDir: root, sourcefile: 'mcp-apps-ui-fixture.tsx', loader: 'tsx', contents: fixture },
  });
  const script = built.outputFiles.find(file => file.path.endsWith('.js')).text;
  const stylesheet = built.outputFiles.find(file => file.path.endsWith('.css'))?.text ?? '';
  server = createServer((request, response) => {
    if (request.url === '/fixture.js') {
      response.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      response.end(script);
      return;
    }
    if (request.url === '/fixture.css') {
      response.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
      response.end(stylesheet);
      return;
    }
    response.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'self'",
    });
    response.end('<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/fixture.css"></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  browserContext = await playwright.chromium.launchPersistentContext(path.join(temp, 'profile'), {
    headless: true,
    viewport: { width: 980, height: 760 },
    serviceWorkers: 'block',
    args: ['--disable-background-networking', '--disable-component-update', '--no-first-run', '--no-default-browser-check', '--disk-cache-dir=' + path.join(temp, 'cache')],
  });
  browserContext.on('request', request => {
    if (!request.url().startsWith(`http://127.0.0.1:${address.port}/`) && !request.url().startsWith('http://mcp-app.localhost/')) externalRequests.push(request.url());
  });
  await browserContext.route('http://mcp-app.localhost/**', async route => {
    const requestUrl = new URL(route.request().url());
    const segments = requestUrl.pathname.split('/').filter(Boolean);
    const id = segments[0];
    const routeName = segments[1] ?? '';
    const commonHeaders = {
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    };
    if (!/^[0-9a-f-]{36}$/i.test(id ?? '') || segments.length > 2) {
      await route.fulfill({ status: 404, body: 'not found', headers: commonHeaders });
      return;
    }
    if (!routeName) {
      const wrapper = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>MCP App</title><style>html,body,iframe{width:100%;height:100%;margin:0;border:0;overflow:hidden}body{background:#fff}</style></head><body><iframe id="mcp-app-view" title="MCP App" sandbox="allow-scripts" src="/${id}/view"></iframe><script src="/${id}/host.js" defer></script></body></html>`;
      await route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        headers: { ...commonHeaders, 'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; frame-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'" },
        body: wrapper,
      });
      return;
    }
    if (routeName === 'view') {
      await route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        headers: { ...commonHeaders, 'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src blob:; connect-src 'none'; frame-src 'none'; base-uri 'none'; object-src 'none'; form-action 'none'; sandbox allow-scripts" },
        body: appHtml,
      });
      return;
    }
    if (routeName === 'host.js') {
      await route.fulfill({
        status: 200,
        contentType: 'application/javascript; charset=utf-8',
        headers: commonHeaders,
        body: hostScript,
      });
      return;
    }
    await route.fulfill({ status: 404, body: 'not found', headers: commonHeaders });
  });

  mainPage = browserContext.pages()[0] ?? await browserContext.newPage();
  mainPage.on('pageerror', error => pageErrors.push(error.message));
  await mainPage.exposeBinding('__mcpAppWindowOpened', async (_source, windowInfo) => {
    const appUrl = new URL(windowInfo.url);
    const id = appUrl.pathname.split('/').filter(Boolean)[0];
    assert.equal(windowInfo.label, 'mcp-app-' + id);
    appPage = await browserContext.newPage();
    appPage.on('pageerror', error => pageErrors.push(error.message));
    await appPage.exposeBinding('__mcpAppNativeInvoke', async (appSource, request) => {
      const frameUrl = appSource.frame.url();
      const allowedForAppWindow = ['mcp_app_init', 'mcp_app_call'].includes(request.command);
      dispatchAttempts.push({ command: request.command, frameUrl, allowed: allowedForAppWindow });
      if (!allowedForAppWindow) throw new Error('网页无权调用桌面应用命令');
      nativeCalls.push(request);
      assert.equal(request.args.id, id, 'native bridge request must be bound to this window resource');
      if (request.command === 'mcp_app_init') {
        return {
          toolInput: { arguments: { project: 'fixture' } },
          toolResult: { content: [{ type: 'text', text: '2 diagnostics found' }] },
          tools: [
            { name: 'read_diagnostics', description: 'Read diagnostics', inputSchema: { type: 'object', properties: { project: { type: 'string' } } } },
          ],
        };
      }
      assert.equal(request.command, 'mcp_app_call');
      if (request.args.name !== 'read_diagnostics') throw new Error('MCP App 只能使用已授权的只读工具');
      serverCalls.push(request.args);
      return { content: [{ type: 'text', text: 'read-only call passed' }] };
    });
    await appPage.addInitScript(() => {
      if (location.hostname !== 'mcp-app.localhost') return;
      window.__TAURI_INTERNALS__ = {
        invoke: (command, args) => window.__mcpAppNativeInvoke({ command, args }),
      };
    });
    await appPage.goto(windowInfo.url);
    return { opened: true };
  });
  await mainPage.goto(`http://127.0.0.1:${address.port}/`);
  await mainPage.getByRole('button', { name: '打开交互视图' }).click();
  await mainPage.getByText('交互视图已在独立窗口打开').waitFor();
  assert.ok(appPage, 'independent MCP App window was not created');
  assert.equal(await mainPage.locator('iframe').count(), 0, 'main window must not embed the MCP App');

  const appFrame = appPage.frame({ url: /http:\/\/mcp-app\.localhost\/.+\/view/ });
  assert.ok(appFrame, 'sandboxed MCP App iframe was not loaded in the independent window');
  await appFrame.waitForFunction(() => document.body?.dataset.complete === 'true', { timeout: 15_000 });
  const frameData = await appFrame.evaluate(() => ({
    visibleText: document.body.textContent,
    parentTauri: document.body.dataset.parentTauri,
    ownTauri: document.body.dataset.ownTauri,
    forbiddenInvoke: document.body.dataset.forbiddenInvoke,
    allowedCall: document.body.dataset.allowedCall,
    rejectedCall: document.body.dataset.rejectedCall,
    initialInput: document.body.dataset.initialInput,
    initialResult: document.body.dataset.initialResult,
    tools: document.body.dataset.tools,
  }));
  assert.equal(frameData.visibleText, '工程诊断 App 已载入');
  assert.equal(frameData.parentTauri, 'blocked');
  assert.equal(frameData.ownTauri, 'true');
  assert.match(frameData.forbiddenInvoke, /网页无权调用桌面应用命令/);
  assert.equal(frameData.allowedCall, 'read-only call passed');
  assert.match(frameData.rejectedCall, /只读工具/);
  assert.match(frameData.initialInput, /fixture/);
  assert.match(frameData.initialResult, /2 diagnostics found/);
  assert.match(frameData.tools, /read_diagnostics/);
  assert.doesNotMatch(frameData.tools, /write_fix/);
  assert.deepEqual(JSON.parse(frameData.tools).map(tool => tool.name), ['read_diagnostics']);
  assert.deepEqual(externalRequests, []);
  assert.equal(nativeCalls.filter(item => item.command === 'mcp_app_init').length, 1);
  assert.deepEqual(nativeCalls.filter(item => item.command === 'mcp_app_call').map(item => item.args.name), ['read_diagnostics', 'write_fix']);
  assert.ok(dispatchAttempts.some(item => item.command === 'agent_runtime_settings' && /\/view$/.test(item.frameUrl) && !item.allowed), 'the sandbox frame must reach the dispatcher and be denied non-bridge commands');
  assert.deepEqual(serverCalls.map(item => item.name), ['read_diagnostics'], 'rejected write calls must not reach the MCP server');

  const windowLabel = 'mcp-app-' + new URL(await appPage.url()).pathname.split('/').filter(Boolean)[0];
  await appPage.close();
  await mainPage.evaluate(label => window.fixture.windows[label].emit('tauri://destroyed'), windowLabel);
  const mainCalls = await mainPage.evaluate(() => window.fixture.calls);
  const permissionEvents = await mainPage.evaluate(() => window.fixture.permissionEvents);
  const registerCall = mainCalls.find(item => item.command === 'mcp_app_register');
  assert.deepEqual(registerCall?.args.allowedTools, ['read_diagnostics'], 'empty allow-list should still register only configured read-only tools');
  assert.equal(mainCalls.filter(item => item.command === 'mcp_app_register').length, 1);
  assert.equal(mainCalls.some(item => item.command === 'mcp_app_release'), false, 'successful child windows are released by the native destroy hook');
  const registeredScope = permissionEvents.find(item => item.type === 'register');
  assert.ok(registeredScope?.readOnly, 'MCP App permission scope must be read-only');
  assert.ok(permissionEvents.some(item => item.type === 'unregister' && item.scopeId === registeredScope.scopeId), 'destroying the child window must release its frontend permission scope');
  assert.deepEqual(pageErrors, []);
  await mainPage.screenshot({ path: path.join(artifacts, 'mcp-app-diagnostics.png'), fullPage: true });
  await writeFile(path.join(artifacts, 'report.json'), JSON.stringify({ status: 'pass', frameData, nativeCalls, dispatchAttempts, serverCalls, permissionEvents, pageErrors, externalRequests }, null, 2));
  console.log('PASS MCP App UI: independent window, sandbox handshake, read-only tool proxy, CSP and destroy event');
} catch (error) {
  if (mainPage) await mainPage.screenshot({ path: path.join(artifacts, 'failure.png'), fullPage: true }).catch(() => {});
  await writeFile(path.join(artifacts, 'report.json'), JSON.stringify({ status: 'fail', error: String(error), nativeCalls, dispatchAttempts, serverCalls, pageErrors, externalRequests }, null, 2));
  throw error;
} finally {
  await browserContext?.close();
  await new Promise(resolve => server?.close(resolve) ?? resolve());
  await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
