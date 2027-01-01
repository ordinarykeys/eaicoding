import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

// Run: node scripts/test-session-rollback-ui.mjs
// Production ChatView/stores/runner, native IPC and files in memory, real Chromium IndexedDB.
// Bundles and browser data live in one isolated .tmp directory and are always removed.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tauriConfig = JSON.parse(await readFile(path.join(root, 'src-tauri/tauri.conf.json'), 'utf8'));
const csp = Object.entries(tauriConfig.app.security.csp).map(([directive, value]) => `${directive} ${value}`).join('; ');
const projectTmp = path.join(root, '.tmp');
await mkdir(projectTmp, { recursive: true });
const temp = await mkdtemp(path.join(projectTmp, 'session-rollback-ui-'));
const environment = Object.fromEntries(['TMP', 'TEMP', 'TMPDIR', 'XDG_CACHE_HOME'].map(key => [key, process.env[key]]));
for (const key of Object.keys(environment)) process.env[key] = temp;
let server, context, page, origin;
let nativeSnapshot = null;
const pageErrors = [], externalRequests = [], evidence = [];
let passed = 0;
const entry = [
  "import React from 'react';",
  "import { createRoot } from 'react-dom/client';",
  "import { mockIPC, mockWindows } from '@tauri-apps/api/mocks';",
  "import { Toaster } from 'sonner';",
  "window.isTauri = true;",
  "const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));",
  "const control = { commands: [], requests: [], files: {}, checkpoints: {}, receipts: {}, ackCalls: [], ackAttempts: [], ackFailuresRemaining: 0, restoreCalls: [], pendingRestores: [], holdRestore: false, nextCheckpoint: 0, recoveryComplete: true, interruptedCheckpoints: [], scanStarted: 0, scanFinished: 0, pendingScans: [], holdScan: false, scanComplete: true, ...await window.__rollbackNativeSnapshot() };",
  "const hashes = async files => Object.fromEntries(await Promise.all(Object.entries(files).map(async ([name, text]) => [name, Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))), value => value.toString(16).padStart(2, '0')).join('')])));",
  "const sse = value => 'data: ' + JSON.stringify(value) + '\\n\\n';",
  "const modelResponse = () => ({ status: 200, statusText: 'OK', text: sse({ id: 'rollback-reply', object: 'chat.completion.chunk', model: 'rollback-fixture', choices: [{ index: 0, delta: { role: 'assistant', content: '已完成浏览器回退测试。' }, finish_reason: null }] }) + sse({ id: 'rollback-reply', object: 'chat.completion.chunk', model: 'rollback-fixture', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 80, completion_tokens: 10, total_tokens: 90 } }) + 'data: [DONE]\\n\\n' });",
  "mockIPC(async (command, args) => {",
  "  control.commands.push({ command, args: clone(args ?? {}) });",
  "  if (command.startsWith('session_history_')) {",
  "    if (command === 'session_history_roots') return { sessions: [], complete: true };",
  "    if (command === 'session_history_recover_pending') return { recoveredOperations: 0, interruptedCheckpoints: clone(control.interruptedCheckpoints), complete: control.recoveryComplete };",
  "    if (command === 'session_history_pending_restores') {",
  "      control.scanStarted++; if (control.holdScan) await new Promise(resolve => control.pendingScans.push(resolve)); control.scanFinished++;",
  "      return { restores: clone(Object.values(control.receipts)), complete: control.scanComplete };",
  "    }",
  "    const request = args?.request;",
  "    if (!request || typeof request !== 'object') throw new Error('History IPC requires a request object: ' + command);",
  "    if (command === 'session_history_ack_restore') {",
  "      const receipt = control.receipts[request.checkpointId];",
  "      if (!receipt || receipt.workspaceRoot !== request.workspaceRoot || receipt.sessionId !== request.sessionId) throw new Error('Invalid restore acknowledgement');",
  "      const raw = await idbStorage.getItem('eaicoding-chat-session:' + request.sessionId);",
  "      const attempt = { request: clone(request), storedSession: raw ? JSON.parse(raw) : null }; control.ackAttempts.push(attempt);",
  "      if (control.ackFailuresRemaining > 0) { control.ackFailuresRemaining--; throw new Error('恢复确认暂时失败，请重试恢复。'); }",
  "      control.ackCalls.push(attempt);",
  "      delete control.receipts[request.checkpointId]; control.checkpoints[request.checkpointId].acknowledged = true; return null;",
  "    }",
  "    if (command === 'session_history_checkpoint') {",
  "      if (!request.workspaceRoot || !request.sessionId || request.session?.id !== request.sessionId) throw new Error('Invalid checkpoint request');",
  "      const checkpointId = 'browser-checkpoint-' + (++control.nextCheckpoint);",
  "      const before = clone(control.files[request.workspaceRoot] ?? {});",
  "      control.checkpoints[checkpointId] = { checkpointId, workspaceRoot: request.workspaceRoot, sessionId: request.sessionId, session: clone(request.session), before, after: before, afterHashes: await hashes(before) };",
  "      return { checkpointId };",
  "    }",
  "    if (command === 'session_history_seal') {",
  "      const checkpoint = control.checkpoints[request.checkpointId];",
  "      if (!checkpoint || checkpoint.sessionId !== request.sessionId || checkpoint.workspaceRoot !== request.workspaceRoot) throw new Error('Invalid seal request');",
  "      checkpoint.after = clone(control.files[request.workspaceRoot] ?? {}); checkpoint.afterHashes = await hashes(checkpoint.after);",
  "      return { checkpointId: checkpoint.checkpointId };",
  "    }",
  "    if (command === 'session_history_prepare') return { operationId: 'browser-write-' + control.commands.length };",
  "    if (command === 'session_history_complete') return { changedFiles: 0 };",
  "    if (command === 'session_history_restore') {",
  "      control.restoreCalls.push(clone(request));",
  "      if (control.holdRestore) await new Promise(resolve => control.pendingRestores.push(resolve));",
  "      const checkpoint = control.checkpoints[request.checkpointId];",
  "      if (!checkpoint || checkpoint.sessionId !== request.sessionId || checkpoint.workspaceRoot !== request.workspaceRoot) throw new Error('Invalid restore request');",
  "      if (control.interruptedCheckpoints.some(item => item.sessionId === request.sessionId && item.checkpointId === request.checkpointId) && request.allowInterrupted !== true) throw new Error('Interrupted restore requires explicit confirmation');",
  "      if (checkpoint.acknowledged) throw new Error('Restore already acknowledged');",
  "      if (control.receipts[request.checkpointId]) { const { workspaceRoot, sessionId, ...result } = control.receipts[request.checkpointId]; return clone(result); }",
  "      const current = clone(control.files[request.workspaceRoot] ?? {}); const currentHashes = await hashes(current);",
  "      const changed = [...new Set([...Object.keys(checkpoint.before), ...Object.keys(checkpoint.after)])].filter(name => checkpoint.before[name] !== checkpoint.after[name]);",
  "      // Preflight every touched file before applying any simulated filesystem change.",
  "      for (const name of changed) if (currentHashes[name] !== checkpoint.afterHashes[name]) throw new Error('代码已在其他地方修改，请检查后重试。');",
  "      const restoredFiles = [], deletedFiles = [];",
  "      for (const name of changed) { if (Object.hasOwn(checkpoint.before, name)) { current[name] = checkpoint.before[name]; restoredFiles.push(name); } else { delete current[name]; deletedFiles.push(name); } }",
  "      control.files[request.workspaceRoot] = current;",
  "      const result = { session: clone(checkpoint.session), restoredFiles: restoredFiles.length, deletedFiles: deletedFiles.length, checkpointId: checkpoint.checkpointId };",
  "      control.receipts[request.checkpointId] = { workspaceRoot: request.workspaceRoot, sessionId: request.sessionId, ...clone(result) }; return result;",
  "    }",
  "    throw new Error('Unexpected history command: ' + command);",
  "  }",
  "  if (command === 'default_workspace') return '';",
  "  if (command === 'model_provider_status') return { 'rollback-ui': true };",
  "  if (command === 'deepseek_account_status') return { signedIn: false };",
  "  if (command === 'agent_runtime_settings') return { skillDirectories: [], disabledSkills: [], additionalRoots: [], commandsEnabled: false, allowedExecutables: [], mcpServers: [], idleTimeoutSeconds: 60 };",
  "  if (command === 'agent_runtime_request') return args.input.operation === 'skills.list' ? { skills: [], errors: [] } : {};",
  "  if (command === 'llm_proxy_stream') { control.requests.push(clone(args.request)); return modelResponse(); }",
  "  if (command === 'model_runtime_run' || command === 'llm_proxy_request') throw new Error('Unexpected model transport: ' + command);",
  "  return null;",
  "}, { shouldMockEvents: true });",
  "const originalInvoke = window.__TAURI_INTERNALS__.invoke;",
  "window.__TAURI_INTERNALS__.invoke = (command, args, options) => originalInvoke(command, command === 'plugin:event|unlisten' ? { ...args, id: args.eventId } : args, options);",
  "mockWindows('main');",
  "await import('./src/i18n');",
  "const { useSettingsStore: settings } = await import('./src/stores/settings');",
  "const { useChatStore: chat } = await import('./src/stores/chat');",
  "const { flushChatStorage } = await import('./src/stores/chat-storage');",
  "const { idbStorage } = await import('./src/lib/idb-storage');",
  "await settings.persist.rehydrate(); await chat.persist.rehydrate();",
  "if (location.hash === '#failed-chat-read') {",
  "  history.replaceState(null, '', '/');",
  "  const read = idbStorage.getItem;",
  "  idbStorage.getItem = async () => { throw new Error('startup read failed'); };",
  "  try { await chat.persist.rehydrate(); } finally { idbStorage.getItem = read; }",
  "}",
  "const models = [{ id: 'rollback-fixture', name: 'Rollback fixture', inputModalities: ['text'], protocol: 'openai-chat-completions', contextWindow: 128000, maxTokens: 4096 }];",
  "const profile = { id: 'rollback-ui', authMode: 'api-key', provider: 'fixture', name: 'Offline rollback fixture', protocol: 'openai-chat-completions', baseUrl: 'https://model.invalid/v1', model: 'rollback-fixture', models, apiKeyEncrypted: '', credentialConfigured: true, maxTokens: 4096, temperature: 0.2 };",
  "settings.setState({ profiles: [profile], activeProfileId: profile.id, modelCatalogs: { [profile.id]: models }, petEnabled: false, codeWorkView: false, defaultPermissionMode: 'workspace-write', busyEnterBehavior: 'queue', userModules: [] });",
  "const getSession = sid => chat.getState().sessions.find(session => session.id === sid);",
  "const beforeFiles = () => ({ 'src/main.ec': '原来的代码', 'src/untouched.ec': '保持原样', 'src/removed.ec': '需要恢复的文件' });",
  "const afterFiles = () => ({ 'src/main.ec': '修改后的代码', 'src/untouched.ec': '保持原样', 'src/created.ec': '后来创建的文件' });",
  "async function fresh(label) {",
  "  const sid = chat.getState().createSession('回退测试 ' + label); const workspaceRoot = 'D:/rollback-ui/' + sid;",
  "  chat.getState().setWorkspace(sid, workspaceRoot); control.files[workspaceRoot] = beforeFiles();",
  "  chat.getState().appendMessage(sid, { role: 'user', content: '保留的提问 ' + label });",
  "  chat.getState().appendMessage(sid, { role: 'assistant', content: '保留的回答 ' + label });",
  "  await flushChatStorage(); return { sid, workspaceRoot, pre: clone(getSession(sid)), before: beforeFiles() };",
  "}",
  "async function seed(label, legacy = false) {",
  "  const value = await fresh(label); let checkpointId;",
  "  if (!legacy) ({ checkpointId } = await originalInvoke('session_history_checkpoint', { request: { workspaceRoot: value.workspaceRoot, sessionId: value.sid, session: clone(value.pre) } }));",
  "  const targetId = chat.getState().appendMessage(value.sid, { role: 'user', content: '待回退的提问 ' + label, ...(legacy ? {} : { historyCheckpointId: checkpointId, historyWorkspaceRoot: value.workspaceRoot }) });",
  "  chat.getState().appendMessage(value.sid, { role: 'assistant', content: '待移除的回答 ' + label });",
  "  chat.getState().appendMessage(value.sid, { role: 'assistant', content: '后续生成的内容 ' + label });",
  "  control.files[value.workspaceRoot] = afterFiles();",
  "  if (!legacy) await originalInvoke('session_history_seal', { request: { workspaceRoot: value.workspaceRoot, sessionId: value.sid, checkpointId } });",
  "  await flushChatStorage(); return { ...value, checkpointId, targetId, after: afterFiles(), allIds: getSession(value.sid).messages.map(message => message.id) };",
  "}",
  "window.fixture = { control, chat, settings, flushChatStorage, idbStorage, fresh, seed, getSession, releaseRestore: () => { control.holdRestore = false; for (const resolve of control.pendingRestores.splice(0)) resolve(); }, releaseScan: () => { control.holdScan = false; for (const resolve of control.pendingScans.splice(0)) resolve(); } };",
  "const { ChatView } = await import('./src/components/chat-view');",
  "const { SessionRollbackDialog } = await import('./src/components/session-rollback-dialog');",
  "const warningHost = document.createElement('div'); document.body.append(warningHost); const warningRoot = createRoot(warningHost);",
  "window.fixture.showWarning = warning => warningRoot.render(<SessionRollbackDialog open={true} busy={false} error='' warning={warning} onCancel={() => warningRoot.render(null)} onConfirm={() => { control.warningConfirmations = (control.warningConfirmations ?? 0) + 1; warningRoot.render(null); }} />);",
  "createRoot(document.getElementById('root')).render(<><ChatView sidebarOpen={false} onToggleSidebar={() => {}} /><Toaster /></>);",
].join('\n');

async function test(name, run) {
  const started = Date.now(); await run(); passed++;
  evidence.push({ name, elapsedMs: Date.now() - started }); console.log('PASS ' + name);
}
async function ready(scan = true) {
  await page.waitForFunction(() => Boolean(window.fixture));
  await page.getByRole('textbox', { name: '消息输入框', exact: true }).waitFor();
  if (scan) {
    await page.waitForFunction(() => window.fixture.control.scanFinished > 0);
    const order = await page.evaluate(() => ({ recover: window.fixture.control.commands.findIndex(item => item.command === 'session_history_recover_pending'), pending: window.fixture.control.commands.findIndex(item => item.command === 'session_history_pending_restores') }));
    assert(order.recover >= 0 && order.pending > order.recover, 'Interrupted operations must recover before pending restore receipts are read');
  }
}
async function reloadFixture(scan = true) {
  // Native history stays in the Node test process; only production chat state uses IndexedDB.
  nativeSnapshot = await page.evaluate(() => { const { files, checkpoints, receipts, nextCheckpoint, recoveryComplete, interruptedCheckpoints, holdScan, scanComplete } = window.fixture.control; return { files, checkpoints, receipts, nextCheckpoint, recoveryComplete, interruptedCheckpoints, holdScan, scanComplete }; });
  await page.reload(); await ready(scan);
}
const dialog = () => page.getByRole('dialog', { name: '回退到这条消息之前？', exact: true });
const rollback = id => page.locator('[data-message-id=' + JSON.stringify(id) + ']').getByRole('button', { name: '回退到这条消息之前', exact: true, includeHidden: true });
const confirm = () => dialog().getByRole('button', { name: '确认回退', exact: true });
const cancel = () => dialog().getByRole('button', { name: '取消', exact: true });
const ids = session => session.messages.map(message => message.id);
async function seed(label, legacy = false) {
  const value = await page.evaluate(({ label, legacy }) => window.fixture.seed(label, legacy), { label, legacy });
  await rollback(value.targetId).waitFor(); return value;
}
async function state(sid) {
  return page.evaluate(sid => { const fixture = window.fixture; const session = fixture.getSession(sid); return { session, activeSessionId: fixture.chat.getState().activeSessionId, files: fixture.control.files[session.workspacePath], restoreCalls: fixture.control.restoreCalls }; }, sid);
}
async function openRollback(value) { await rollback(value.targetId).click(); await dialog().waitFor(); }
async function waitRestored(value) {
  await page.waitForFunction(({ sid, expected }) => JSON.stringify(window.fixture.getSession(sid).messages.map(message => message.id)) === JSON.stringify(expected), { sid: value.sid, expected: ids(value.pre) });
  await dialog().waitFor({ state: 'detached' });
}
async function switchSession(sid) {
  await page.evaluate(sid => window.fixture.chat.getState().setActiveSession(sid), sid);
  await page.waitForFunction(sid => window.fixture.chat.getState().activeSessionId === sid, sid);
}

try {
  const modulePath = process.env.EAICODING_PLAYWRIGHT_MODULE;
  let playwright;
  try {
    playwright = await import(modulePath ? (modulePath.startsWith('file:') ? modulePath : pathToFileURL(path.resolve(modulePath)).href) : 'playwright');
  } catch (cause) {
    throw new Error('Playwright is required for this browser test. Install it in the project or set EAICODING_PLAYWRIGHT_MODULE to its absolute entry path.', { cause });
  }
  const { chromium } = playwright;
  const built = await build({ absWorkingDir: root, bundle: true, platform: 'browser', format: 'esm', target: 'es2022', outdir: path.join(temp, 'bundle'), write: true, logLevel: 'error', tsconfig: path.join(root, 'tsconfig.json'), external: ['@huggingface/transformers'], loader: { '.css': 'empty' }, stdin: { resolveDir: root, sourcefile: 'session-rollback-ui-fixture.tsx', loader: 'tsx', contents: entry } });
  const script = await readFile(path.join(temp, 'bundle/stdin.js'));
  let style = ':root{--background:#fff;--foreground:#222;--card:#fff;--secondary:#eee;--border:#ddd;--muted-foreground:#666;--primary:#176cbd;--accent:#f3f3f3;--font-sans:Arial,sans-serif;--dsw-alias-button-info-fill:#176cbd}*{box-sizing:border-box}html,body,#root{height:100%;margin:0}button{font:inherit}button:disabled{cursor:default}[hidden]{display:none!important}.harness-chat-column{display:flex;flex-direction:column;height:100vh}.chat-message-scroll{flex:1;min-height:0}.flex{display:flex}.flex-col{flex-direction:column}.h-full{height:100%}.min-w-0{min-width:0}.relative{position:relative}.overflow-hidden{overflow:hidden}.shrink-0{flex-shrink:0}.justify-end{justify-content:flex-end}.items-end{align-items:flex-end}.gap-2{gap:8px}.gap-3{gap:12px}.text-sm{font-size:14px}.chat-message-content{padding:24px;margin:auto}.chat-message-content>div{margin-bottom:16px}';
  try { const css = (await readdir(path.join(root, 'dist/assets'))).find(name => /^index-.*\.css$/.test(name)); if (css) style += await readFile(path.join(root, 'dist/assets', css), 'utf8'); } catch { /* A full build is not needed for this fixture. */ }
  for (const file of ['composer.css', 'image-attachments.css', 'session-workflow-host.css']) style += await readFile(path.join(root, 'src/styles', file), 'utf8');
  style += '.app-dialog-overlay{position:fixed;inset:0;z-index:50;background:#0008}[role=dialog]{position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);z-index:60;width:min(90vw,520px);padding:24px;background:white;color:#222;border:1px solid #ddd;border-radius:10px;display:grid;gap:16px}[role=dialog] button{min-height:36px;padding:6px 14px}[role=alert]{color:#ad1528}';
  server = createServer((request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    if (request.url === '/fixture.js') { response.setHeader('Content-Type', 'text/javascript'); response.end(script); }
    else if (request.url === '/fixture.css') { response.setHeader('Content-Type', 'text/css'); response.end(style); }
    else if (request.url === '/') { response.setHeader('Content-Type', 'text/html'); response.setHeader('Content-Security-Policy', csp); response.end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>Session rollback browser test</title><link rel="stylesheet" href="/fixture.css"><div id="root"></div><script type="module" src="/fixture.js"></script></html>'); }
    else { response.statusCode = request.url === '/favicon.ico' ? 204 : 404; response.end(); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  origin = 'http://127.0.0.1:' + server.address().port;
  context = await chromium.launchPersistentContext(path.join(temp, 'profile'), { headless: true, ...(process.env.EAICODING_BROWSER_CHANNEL ? { channel: process.env.EAICODING_BROWSER_CHANNEL } : {}), viewport: { width: 1280, height: 900 }, serviceWorkers: 'block', acceptDownloads: false, downloadsPath: path.join(temp, 'downloads'), tracesDir: path.join(temp, 'traces'), env: { ...process.env }, args: ['--disable-background-networking', '--disable-component-update', '--no-first-run', '--no-default-browser-check', '--disk-cache-dir=' + path.join(temp, 'cache')] });
  context.setDefaultTimeout(15000);
  await context.route('**/*', route => { const url = route.request().url(); if (url.startsWith(origin + '/')) return route.continue(); externalRequests.push(url); return route.abort(); });
  page = await context.newPage(); page.on('pageerror', error => pageErrors.push(error.message));
  await page.exposeFunction('__rollbackNativeSnapshot', () => nativeSnapshot);
  await page.goto(origin + '/#failed-chat-read'); await ready(false);
  await test('failed chat startup blocks sending until an explicit read retry completes', async () => {
    const alert = page.getByRole('alert').filter({ hasText: 'startup read failed' });
    await alert.waitFor();
    const editor = page.getByRole('textbox', { name: '消息输入框', exact: true });
    await editor.fill('未恢复前禁止发送');
    const send = page.getByRole('button', { name: '发送消息', exact: true });
    assert(await send.isDisabled());
    assert.equal(await page.evaluate(() => window.fixture.control.scanStarted), 0);
    await alert.getByRole('button', { name: '重试恢复' }).click();
    await ready(); await alert.waitFor({ state: 'detached' });
    assert(await page.evaluate(() => window.fixture.chat.persist.hasHydrated()));
    assert(await send.isEnabled());
    await editor.fill('');
  });
  console.log('Chromium ' + context.browser().version() + '; production ChatView + real IndexedDB; isolated fixture ' + origin);

  await test('cancel keeps files and messages; initial focus is Cancel', async () => {
    const value = await seed('cancel'); const before = await state(value.sid); await openRollback(value);
    await page.waitForFunction(() => document.activeElement?.textContent === '取消');
    assert.match(await dialog().textContent(), /代码和当前会话将恢复到这条消息之前/);
    assert.match(await dialog().textContent(), /这条消息及后续消息将从会话中移除/);
    assert.equal(await dialog().getByRole('note').count(), 0);
    await cancel().click(); await dialog().waitFor({ state: 'detached' });
    const after = await state(value.sid); assert.equal(after.restoreCalls.length, before.restoreCalls.length); assert.deepEqual(after.files, value.after); assert.deepEqual(ids(after.session), value.allIds);
    await openRollback(value); await page.keyboard.press('Escape'); await dialog().waitFor({ state: 'detached' });
    assert.equal((await state(value.sid)).restoreCalls.length, before.restoreCalls.length);
  });

  await test('an optional warning appears as a note after the description with unchanged confirmation text', async () => {
    const warning = '此前的执行曾中断，部分代码修改可能无法恢复。请检查后再确认回退。';
    await page.evaluate(warning => window.fixture.showWarning(warning), warning); await dialog().waitFor();
    const note = dialog().getByRole('note'); assert.equal(await note.textContent(), warning);
    assert(await note.evaluate(node => { const content = node.closest('[role=dialog]'); const description = document.getElementById(content.getAttribute('aria-describedby')); return Boolean(description && (description.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING)); }));
    await page.waitForFunction(() => document.activeElement?.textContent === '取消'); assert.equal(await confirm().textContent(), '确认回退'); assert.equal(await dialog().getByRole('alert').count(), 0);
    await confirm().click(); await dialog().waitFor({ state: 'detached' }); assert.equal(await page.evaluate(() => window.fixture.control.warningConfirmations), 1);
  });

  await test('ChatView passes the broad-change warning from persisted message metadata', async () => {
    const value = await seed('broad-warning');
    await page.evaluate(async ({ sid, messageId }) => { window.fixture.chat.getState().updateMessage(sid, messageId, { historyBroadChanges: true }); await window.fixture.flushChatStorage(); }, { sid: value.sid, messageId: value.targetId });
    await reloadFixture(); const before = await state(value.sid); await openRollback(value);
    const note = dialog().getByRole('note'); await note.waitFor(); assert.match(await note.textContent(), /执行过外部命令或工具/); assert.match(await note.textContent(), /本地受管范围/); assert.match(await note.textContent(), /远端操作不在恢复范围/); assert(!((await note.textContent()).includes('任务曾中断')));
    assert.equal(await confirm().textContent(), '确认回退'); await cancel().click(); await dialog().waitFor({ state: 'detached' }); assert.equal((await state(value.sid)).restoreCalls.length, before.restoreCalls.length); assert.deepEqual((await state(value.sid)).files, value.after);
  });

  await test('ChatView passes the interrupted-checkpoint warning and sends explicit user confirmation', async () => {
    const value = await seed('interrupted-warning');
    await page.evaluate(context => { window.fixture.control.interruptedCheckpoints = [context]; }, { workspaceRoot: value.workspaceRoot, sessionId: value.sid, checkpointId: value.checkpointId });
    await reloadFixture(); const before = await state(value.sid); await openRollback(value);
    const note = dialog().getByRole('note'); await note.waitFor(); assert.match(await note.textContent(), /任务曾中断/); assert.match(await note.textContent(), /中断期间的本地修改/); assert(!((await note.textContent()).includes('执行过外部命令或工具')));
    await confirm().click(); await waitRestored(value); const after = await state(value.sid); assert.deepEqual(ids(after.session), ids(value.pre)); assert.deepEqual(after.files, value.before); assert.equal(after.restoreCalls.length, before.restoreCalls.length + 1); assert.equal(after.restoreCalls.at(-1).allowInterrupted, true);
    await page.evaluate(() => { window.fixture.control.interruptedCheckpoints = []; });
  });

  await test('confirm restores changed/deleted files and removes this message and later content', async () => {
    const value = await seed('confirm'); const before = await state(value.sid); await openRollback(value); await confirm().click(); await waitRestored(value);
    const after = await state(value.sid); assert.deepEqual(after.files, value.before); assert.deepEqual(ids(after.session), ids(value.pre)); assert.equal(after.activeSessionId, value.sid);
    assert.equal(after.restoreCalls.length, before.restoreCalls.length + 1); assert.deepEqual(after.restoreCalls.at(-1), { workspaceRoot: value.workspaceRoot, sessionId: value.sid, checkpointId: value.checkpointId, allowInterrupted: true });
    const acknowledgement = await page.evaluate(checkpointId => ({ ack: window.fixture.control.ackCalls.find(item => item.request.checkpointId === checkpointId), receipt: window.fixture.control.receipts[checkpointId] }), value.checkpointId);
    assert(acknowledgement.ack, 'Restore must be acknowledged after its session is durable'); assert.deepEqual(ids(acknowledgement.ack.storedSession), ids(value.pre)); assert.equal(acknowledgement.receipt, undefined);
    assert.equal(await rollback(value.targetId).count(), 0); assert.equal(await page.getByText('待移除的回答 confirm', { exact: true }).count(), 0); assert.equal(await page.getByText('后续生成的内容 confirm', { exact: true }).count(), 0);
  });

  await test('busy blocks same-tick duplicate confirmation, Escape, close and outside clicks', async () => {
    const value = await seed('busy'); const before = await state(value.sid); await page.evaluate(() => { window.fixture.control.holdRestore = true; }); await openRollback(value);
    // Three DOM clicks in one browser task also exercise the synchronous admission guard.
    await confirm().evaluate(button => { button.click(); button.click(); button.click(); });
    await page.waitForFunction(count => window.fixture.control.restoreCalls.length === count, before.restoreCalls.length + 1);
    assert(await confirm().isDisabled()); assert(await cancel().isDisabled());
    await page.keyboard.press('Escape'); assert.equal(await dialog().count(), 1);
    await dialog().getByRole('button', { name: 'Close', exact: true }).click(); assert.equal(await dialog().count(), 1);
    await page.locator('.app-dialog-overlay').click({ position: { x: 10, y: 10 } }); assert.equal(await dialog().count(), 1);
    const pending = await state(value.sid); assert.deepEqual(pending.files, value.after); assert.deepEqual(ids(pending.session), value.allIds); assert.equal(pending.restoreCalls.length, before.restoreCalls.length + 1);
    await page.evaluate(() => window.fixture.releaseRestore()); await waitRestored(value); assert.deepEqual((await state(value.sid)).files, value.before);
    assert.equal((await state(value.sid)).restoreCalls.length, before.restoreCalls.length + 1);
  });

  await test('a failed session write retries persistence without restoring files twice', async () => {
    const value = await seed('save-once');
    const before = await page.evaluate(({ sid, checkpointId }) => {
      const { control, idbStorage } = window.fixture;
      const set = idbStorage.setItem;
      idbStorage.setItem = async (key, raw) => {
        if (key === 'eaicoding-chat-session:' + sid && control.receipts[checkpointId]) {
          idbStorage.setItem = set;
          throw new Error('restore write failed');
        }
        return set(key, raw);
      };
      return { restores: control.restoreCalls.length, attempts: control.ackAttempts.length };
    }, value);
    await openRollback(value); await confirm().click(); await waitRestored(value);
    const alert = page.getByRole('alert').filter({ hasText: 'restore write failed' });
    await alert.waitFor();
    assert.equal(await page.evaluate(() => window.fixture.control.ackAttempts.length), before.attempts);
    await alert.getByRole('button', { name: '重试恢复' }).click();
    await page.getByRole('alert').filter({ hasText: /恢复/ }).waitFor({ state: 'detached', timeout: 4000 });
    const saved = await page.evaluate(() => window.fixture.control.ackCalls.at(-1).storedSession);
    assert.deepEqual(ids(saved), ids(value.pre));
    assert.equal((await state(value.sid)).restoreCalls.length, before.restores + 1);
  });

  await test('a failed acknowledgement closes the old dialog and retries recovery without repeating native restore', async () => {
    const value = await seed('ack-once'); const before = await page.evaluate(() => ({ restores: window.fixture.control.restoreCalls.length, acknowledgements: window.fixture.control.ackCalls.length, attempts: window.fixture.control.ackAttempts.length, requests: window.fixture.control.requests.length, scans: window.fixture.control.scanStarted, commands: window.fixture.control.commands.length }));
    await page.evaluate(() => { window.fixture.control.ackFailuresRemaining = 1; }); await openRollback(value); await confirm().click(); await waitRestored(value);
    const recoveryAlert = page.getByRole('alert').filter({ hasText: /恢复/ }); await recoveryAlert.waitFor(); await page.getByRole('button', { name: '重试恢复', exact: true }).waitFor();
    const interrupted = await state(value.sid); assert.deepEqual(ids(interrupted.session), ids(value.pre)); assert.deepEqual(interrupted.files, value.before); assert.equal(await rollback(value.targetId).count(), 0); assert.equal(interrupted.restoreCalls.length, before.restores + 1);
    const failed = await page.evaluate(checkpointId => ({ receipt: window.fixture.control.receipts[checkpointId], acknowledgements: window.fixture.control.ackCalls.length, attempts: window.fixture.control.ackAttempts.length, stored: window.fixture.control.ackAttempts.at(-1).storedSession }), value.checkpointId);
    assert(failed.receipt); assert.equal(failed.acknowledgements, before.acknowledgements); assert.equal(failed.attempts, before.attempts + 1); assert.deepEqual(ids(failed.stored), ids(value.pre));
    const editor = page.getByRole('textbox', { name: '消息输入框', exact: true }); const text = '恢复确认完成之后继续发送'; await editor.fill(text); assert(await page.getByRole('button', { name: '发送消息', exact: true }).isDisabled()); await editor.press('Enter');
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))); assert.equal(await page.evaluate(() => window.fixture.control.requests.length), before.requests);
    await page.getByRole('button', { name: '重试恢复', exact: true }).click(); await recoveryAlert.waitFor({ state: 'detached' });
    const recovered = await page.evaluate(checkpointId => ({ receipt: window.fixture.control.receipts[checkpointId], acknowledgements: window.fixture.control.ackCalls.length, attempts: window.fixture.control.ackAttempts.length, scans: window.fixture.control.scanStarted, restores: window.fixture.control.restoreCalls.length, stored: window.fixture.control.ackCalls.at(-1).storedSession }), value.checkpointId);
    assert.equal(recovered.receipt, undefined); assert.equal(recovered.acknowledgements, before.acknowledgements + 1); assert.equal(recovered.attempts, before.attempts + 2); assert(recovered.scans > before.scans); assert.equal(recovered.restores, before.restores + 1); assert.deepEqual(ids(recovered.stored), ids(value.pre)); assert.equal(await rollback(value.targetId).count(), 0);
    const retriedCommands = await page.evaluate(offset => window.fixture.control.commands.slice(offset).map(item => item.command), before.commands); const replay = retriedCommands.lastIndexOf('session_history_pending_restores'); assert(replay > retriedCommands.lastIndexOf('session_history_recover_pending')); assert(retriedCommands.lastIndexOf('session_history_ack_restore') > replay);
    await editor.fill(text); await page.getByRole('button', { name: '发送消息', exact: true }).click(); await page.waitForFunction(count => window.fixture.control.requests.length === count, before.requests + 1); await page.waitForFunction(sid => !window.fixture.getSession(sid).messages.some(message => message.isStreaming), value.sid); assert.equal((await state(value.sid)).restoreCalls.length, before.restores + 1);
  });

  await test('hash conflict reports an alert and preserves all messages and every file', async () => {
    const value = await seed('conflict');
    await page.evaluate(root => { window.fixture.control.files[root]['src/main.ec'] = '用户在外部编辑器修改的代码'; }, value.workspaceRoot);
    const before = await state(value.sid); await openRollback(value); await confirm().click();
    await dialog().getByRole('alert').filter({ hasText: '代码已在其他地方修改，请检查后重试。' }).waitFor();
    const after = await state(value.sid); assert.deepEqual(after.files, before.files); assert.deepEqual(ids(after.session), value.allIds); assert.equal(after.restoreCalls.length, before.restoreCalls.length + 1);
    assert(await rollback(value.targetId).isVisible()); assert(!(await confirm().isDisabled())); assert(!(await cancel().isDisabled()));
    // Retrying after a failed request must be possible without reopening the dialog.
    await page.evaluate(({ root, after }) => { window.fixture.control.files[root] = after; }, { root: value.workspaceRoot, after: value.after });
    await confirm().click(); await waitRestored(value); assert.deepEqual((await state(value.sid)).files, value.before);
  });

  await test('switching sessions dismisses an unconfirmed target without touching either session', async () => {
    const first = await seed('switch-first'); const second = await seed('switch-second'); await switchSession(first.sid); await openRollback(first);
    const before = await state(first.sid); await switchSession(second.sid); await dialog().waitFor({ state: 'detached' }); await rollback(second.targetId).waitFor();
    assert.equal((await state(first.sid)).restoreCalls.length, before.restoreCalls.length); assert.deepEqual(ids((await state(first.sid)).session), first.allIds); assert.deepEqual(ids((await state(second.sid)).session), second.allIds);
    assert.deepEqual((await state(first.sid)).files, first.after); assert.deepEqual((await state(second.sid)).files, second.after);
    await openRollback(second); await cancel().click(); await dialog().waitFor({ state: 'detached' });
  });

  await test('an in-flight restore changes its captured session while the newly active session survives', async () => {
    const first = await seed('inflight-first'); const second = await seed('inflight-second'); await switchSession(first.sid);
    await page.evaluate(() => { window.fixture.control.holdRestore = true; }); const before = await state(first.sid); await openRollback(first); await confirm().click();
    await page.waitForFunction(count => window.fixture.control.restoreCalls.length === count, before.restoreCalls.length + 1);
    await switchSession(second.sid); await rollback(second.targetId).waitFor(); await page.evaluate(() => window.fixture.releaseRestore()); await waitRestored(first);
    const firstAfter = await state(first.sid), secondAfter = await state(second.sid);
    assert.deepEqual(firstAfter.files, first.before); assert.deepEqual(ids(firstAfter.session), ids(first.pre)); assert.equal(secondAfter.activeSessionId, second.sid); assert.deepEqual(secondAfter.files, second.after); assert.deepEqual(ids(secondAfter.session), second.allIds);
    assert.deepEqual(firstAfter.restoreCalls.at(-1), { workspaceRoot: first.workspaceRoot, sessionId: first.sid, checkpointId: first.checkpointId, allowInterrupted: true }); assert(await rollback(second.targetId).isVisible());
  });

  await test('legacy user messages expose a disabled rollback action', async () => {
    const value = await seed('legacy', true); const before = await state(value.sid); assert(await rollback(value.targetId).isDisabled());
    await rollback(value.targetId).evaluate(button => button.click()); assert.equal(await dialog().count(), 0);
    const after = await state(value.sid); assert.equal(after.restoreCalls.length, before.restoreCalls.length); assert.deepEqual(after.files, value.after); assert.deepEqual(ids(after.session), value.allIds);
  });

  await test('rollback is flushed to real IndexedDB and removed messages stay absent after reload', async () => {
    const value = await seed('reload');
    const initialRaw = await page.evaluate(sid => window.fixture.idbStorage.getItem('eaicoding-chat-session:' + sid), value.sid); assert(initialRaw.includes(value.targetId));
    await openRollback(value); await confirm().click(); await waitRestored(value); assert.deepEqual((await state(value.sid)).files, value.before);
    const stored = await page.evaluate(async sid => ({ raw: await window.fixture.idbStorage.getItem('eaicoding-chat-session:' + sid), databases: await indexedDB.databases() }), value.sid);
    assert(stored.databases.length > 0); assert.deepEqual(ids(JSON.parse(stored.raw)), ids(value.pre)); assert(!stored.raw.includes(value.targetId));
    await reloadFixture();
    const reloaded = await page.evaluate(sid => ({ session: window.fixture.getSession(sid), activeSessionId: window.fixture.chat.getState().activeSessionId }), value.sid);
    assert.deepEqual(ids(reloaded.session), ids(value.pre)); assert.equal(reloaded.activeSessionId, value.sid); assert.equal(await rollback(value.targetId).count(), 0); await page.getByText('保留的提问 reload', { exact: true }).waitFor();
  });

  await test('production Send captures the pre-message session through request IPC before invoking the model', async () => {
    const value = await page.evaluate(() => window.fixture.fresh('production-send'));
    const before = await page.evaluate(() => ({ commands: window.fixture.control.commands.length, requests: window.fixture.control.requests.length }));
    const text = '请检查这次发送是否可以完整回退'; await page.getByRole('textbox', { name: '消息输入框', exact: true }).fill(text); await page.getByRole('button', { name: '发送消息', exact: true }).click();
    await page.waitForFunction(count => window.fixture.control.requests.length > count, before.requests);
    await page.waitForFunction(sid => !window.fixture.getSession(sid).messages.some(message => message.isStreaming) && document.querySelector('[aria-label="发送消息"]'), value.sid);
    const captured = await page.evaluate(({ sid, offset }) => ({ session: window.fixture.getSession(sid), commands: window.fixture.control.commands.slice(offset), requests: window.fixture.control.requests }), { sid: value.sid, offset: before.commands });
    const checkpointIndex = captured.commands.findIndex(item => item.command === 'session_history_checkpoint'); const modelIndex = captured.commands.findIndex(item => item.command === 'llm_proxy_stream');
    assert(checkpointIndex >= 0); assert(modelIndex > checkpointIndex);
    const request = captured.commands[checkpointIndex].args.request; assert.equal(request.workspaceRoot, value.workspaceRoot); assert.equal(request.sessionId, value.sid); assert.deepEqual(ids(request.session), ids(value.pre)); assert(!request.session.messages.some(message => message.content === text)); assert.equal(request.session.historyDraft?.text, text);
    const user = captured.session.messages.find(message => message.role === 'user' && message.content === text); assert(user?.historyCheckpointId); assert.equal(user.historyWorkspaceRoot, value.workspaceRoot);
    assert(captured.commands.some(item => item.command === 'session_history_seal' && item.args.request.checkpointId === user.historyCheckpointId)); assert(JSON.stringify(captured.requests.at(-1).body.messages).includes(text));
    await openRollback({ ...value, targetId: user.id }); await confirm().click(); await waitRestored(value); assert.deepEqual((await state(value.sid)).files, value.before); assert.equal(await page.getByRole('textbox', { name: '消息输入框', exact: true }).inputValue(), text);
  });

  await test('an unacknowledged native restore repairs stale IndexedDB after reopening and acknowledges only after flush', async () => {
    const value = await seed('receipt-replay');
    const draft = '恢复崩溃前尚未发送的输入稿';
    await page.evaluate(({ checkpointId, text }) => { window.fixture.control.checkpoints[checkpointId].session.historyDraft = { text, files: [], images: [] }; }, { checkpointId: value.checkpointId, text: draft });
    // Simulate the crash boundary after native success and before the UI persisted its restored session.
    const restored = await page.evaluate(request => window.__TAURI_INTERNALS__.invoke('session_history_restore', { request }), { workspaceRoot: value.workspaceRoot, sessionId: value.sid, checkpointId: value.checkpointId });
    assert.deepEqual(ids(restored.session), ids(value.pre)); assert.equal(restored.restoredFiles, 2); assert.equal(restored.deletedFiles, 1);
    const stale = await page.evaluate(sid => window.fixture.idbStorage.getItem('eaicoding-chat-session:' + sid), value.sid);
    assert.deepEqual(ids(JSON.parse(stale)), value.allIds); assert.deepEqual(ids((await state(value.sid)).session), value.allIds); assert.deepEqual((await state(value.sid)).files, value.before);
    await reloadFixture();
    await page.waitForFunction(checkpointId => window.fixture.control.ackCalls.some(item => item.request.checkpointId === checkpointId), value.checkpointId);
    const replayed = await page.evaluate(async sid => ({ session: window.fixture.getSession(sid), files: window.fixture.control.files[window.fixture.getSession(sid).workspacePath], raw: await window.fixture.idbStorage.getItem('eaicoding-chat-session:' + sid), acknowledgements: window.fixture.control.ackCalls, receipts: window.fixture.control.receipts }), value.sid);
    assert.deepEqual(ids(replayed.session), ids(value.pre)); assert.deepEqual(ids(JSON.parse(replayed.raw)), ids(value.pre)); assert.deepEqual(replayed.files, value.before); assert.equal(await rollback(value.targetId).count(), 0);
    assert.equal(await page.getByRole('textbox', { name: '消息输入框', exact: true }).inputValue(), draft);
    assert.equal(replayed.acknowledgements.length, 1); assert.deepEqual(replayed.acknowledgements[0].request, { workspaceRoot: value.workspaceRoot, sessionId: value.sid, checkpointId: value.checkpointId }); assert.deepEqual(ids(replayed.acknowledgements[0].storedSession), ids(value.pre)); assert.equal(Object.keys(replayed.receipts).length, 0);
    await reloadFixture(); assert.deepEqual(ids((await state(value.sid)).session), ids(value.pre)); assert.equal(await rollback(value.targetId).count(), 0); assert.equal(await page.evaluate(() => window.fixture.control.ackCalls.length), 0);
  });

  await test('a pending recovery scan blocks button and keyboard sends until scanning settles', async () => {
    const value = await page.evaluate(() => window.fixture.fresh('scan-pending'));
    await page.evaluate(() => { window.fixture.control.holdScan = true; }); await reloadFixture(false);
    await page.waitForFunction(() => window.fixture.control.scanStarted > 0);
    const editor = page.getByRole('textbox', { name: '消息输入框', exact: true }); await editor.fill('恢复检查结束之前禁止发送');
    await page.getByRole('button', { name: '发送消息', exact: true }).evaluate(button => button.click()); await editor.press('Enter');
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const pending = await state(value.sid); assert.deepEqual(ids(pending.session), ids(value.pre)); assert.deepEqual(pending.files, value.before); assert.equal(await page.evaluate(() => window.fixture.control.requests.length), 0); assert.equal(await page.evaluate(() => window.fixture.control.commands.filter(item => item.command === 'session_history_checkpoint').length), 0);
    await page.evaluate(() => window.fixture.releaseScan()); await page.waitForFunction(() => window.fixture.control.scanFinished > 0);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  });

  await test('an incomplete recovery scan shows an alert and blocks new runs until recovery is retried', async () => {
    const value = await page.evaluate(() => window.fixture.fresh('scan-incomplete'));
    await page.evaluate(() => { window.fixture.control.scanComplete = false; }); await reloadFixture();
    const recoveryAlert = page.getByRole('alert').filter({ hasText: /恢复|回退|历史/ }); await recoveryAlert.waitFor(); await page.getByRole('button', { name: '重试恢复', exact: true }).waitFor();
    const editor = page.getByRole('textbox', { name: '消息输入框', exact: true }); const text = '恢复成功后再发送这条消息'; await editor.fill(text);
    await page.getByRole('button', { name: '发送消息', exact: true }).evaluate(button => button.click()); await editor.press('Enter');
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const blocked = await state(value.sid); assert.deepEqual(ids(blocked.session), ids(value.pre)); assert.deepEqual(blocked.files, value.before); assert.equal(await editor.inputValue(), text); assert.equal(await page.evaluate(() => window.fixture.control.requests.length), 0); assert.equal(await page.evaluate(() => window.fixture.control.commands.filter(item => item.command === 'session_history_checkpoint').length), 0);
    await page.evaluate(() => { window.fixture.control.scanComplete = true; }); await page.getByRole('button', { name: '重试恢复', exact: true }).click(); await recoveryAlert.waitFor({ state: 'detached' });
    await page.getByRole('button', { name: '发送消息', exact: true }).click(); await page.waitForFunction(() => window.fixture.control.requests.length === 1);
    await page.waitForFunction(sid => !window.fixture.getSession(sid).messages.some(message => message.isStreaming), value.sid);
    assert.equal(await page.evaluate(() => window.fixture.control.commands.filter(item => item.command === 'session_history_checkpoint').length), 1); assert(await page.evaluate(text => JSON.stringify(window.fixture.control.requests[0].body.messages).includes(text), text));
  });

  assert.deepEqual(pageErrors, [], 'No unhandled browser errors'); assert.deepEqual(externalRequests, [], 'No model or external network requests');
  console.log('PASS ' + passed + ' browser rollback cases; zero external requests and zero page errors');
  console.log(JSON.stringify({ passed, evidence, pageErrors, externalRequests }, null, 2));
} catch (error) {
  process.exitCode = 1; console.error(error.stack ?? error); console.error(JSON.stringify({ passed, evidence, pageErrors, externalRequests }));
  if (page && !page.isClosed()) console.error('Browser state: ' + await page.evaluate(() => ({ activeSessionId: window.fixture?.chat.getState().activeSessionId, dialog: document.querySelector('[role=dialog]')?.textContent, commands: window.fixture?.control.commands.filter(item => item.command.startsWith('session_history_')).slice(-8) })).then(value => JSON.stringify(value)).catch(() => 'unavailable'));
} finally {
  try { if (context) await context.close(); } finally {
    try { if (server?.listening) await new Promise((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); }); } finally {
      for (const [key, value] of Object.entries(environment)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
      assert.equal(path.dirname(temp), projectTmp); assert(path.basename(temp).startsWith('session-rollback-ui-')); await rm(temp, { recursive: true, force: true });
      console.log('Removed isolated fixture: ' + temp);
    }
  }
}
