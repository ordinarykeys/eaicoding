import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { compile } from '@tailwindcss/node';
import { Scanner } from '@tailwindcss/oxide';

// Run: node scripts/test-session-sidebar-ui.mjs
// Production Sidebar, chat store, session-actions, history service and current CSS.
// Native IPC/history/files stay in memory; Chromium uses real, isolated IndexedDB.
// This serves only a private fixture, never the running application or user data.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const projectTmp = path.join(root, '.tmp');
await mkdir(projectTmp, { recursive: true });
const temp = await mkdtemp(path.join(projectTmp, 'session-sidebar-ui-'));
const environment = Object.fromEntries(['TMP', 'TEMP', 'TMPDIR', 'XDG_CACHE_HOME'].map(key => [key, process.env[key]]));
for (const key of Object.keys(environment)) process.env[key] = temp;
let server, context, page, origin;
const pageErrors = [], externalRequests = [], evidence = [];
let passed = 0;
const copy = value => value === undefined ? undefined : structuredClone(value);
const native = { commands: [], histories: {}, files: {}, deleteFailures: 0, holdDelete: false, pending: [], selectedWorkspace: null };
function releaseDelete() { native.holdDelete = false; for (const resolve of native.pending.splice(0)) resolve(); }
function resetNative(sessions) {
  releaseDelete(); native.commands = []; native.histories = {}; native.files = {}; native.deleteFailures = 0; native.selectedWorkspace = null;
  for (const session of sessions) {
    for (const workspace of [session.workspacePath ?? 'D:/sidebar-ui/default', 'D:/sidebar-ui/previous-workspace']) {
      (native.histories[workspace] ??= {})[session.id] = { checkpointId: 'checkpoint-' + session.id, session: copy(session) };
      native.files[workspace] = { 'src/main.ec': '项目代码保持原样', 'notes.txt': '工作区文件不属于会话历史' };
    }
  }
}
async function invokeNative(command, args = {}, before) {
  native.commands.push({ command, args: copy(args), ...(before ? { before: copy(before) } : {}) });
  if (command === 'session_history_delete') {
    assert.deepEqual(Object.keys(args), ['request']);
    assert.deepEqual(Object.keys(args.request), ['sessionId']);
    assert.equal(typeof args.request.sessionId, 'string'); assert(args.request.sessionId);
    if (native.holdDelete) await new Promise(resolve => native.pending.push(resolve));
    if (native.deleteFailures > 0) { native.deleteFailures--; throw new Error('原生历史删除失败：请重试。'); }
    for (const sessions of Object.values(native.histories)) delete sessions[args.request.sessionId];
    return null;
  }
  if (command.startsWith('session_history_')) throw new Error('Unexpected history IPC: ' + command);
  if (command === 'plugin:dialog|open') return native.selectedWorkspace;
  if (command === 'default_workspace') return '';
  if (command === 'deepseek_account_status') return { signedIn: false };
  if (command === 'agent_runtime_settings') return { skillDirectories: [], disabledSkills: [], additionalRoots: [], commandsEnabled: false, allowedExecutables: [], mcpServers: [] };
  if (command.startsWith('llm_') || command === 'model_runtime_run') throw new Error('Unexpected model transport: ' + command);
  return null;
}
const entry = [
  "import React from 'react';",
  "import { createRoot } from 'react-dom/client';",
  "import { mockIPC, mockWindows } from '@tauri-apps/api/mocks';",
  "import { Toaster } from 'sonner';",
  "window.isTauri = true;",
  "const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));",
  "mockIPC(async (command, args) => {",
  "  const sid = args?.request?.sessionId;",
  "  const before = command === 'session_history_delete' ? { session: clone(chat.getState().sessions.find(item => item.id === sid)), storedSession: JSON.parse(await idbStorage.getItem('eaicoding-chat-session:' + sid) ?? 'null') } : undefined;",
  "  return window.__sidebarNative(command, args ?? {}, before);",
  "}, { shouldMockEvents: true });",
  "const originalInvoke = window.__TAURI_INTERNALS__.invoke;",
  "window.__TAURI_INTERNALS__.invoke = (command, args, options) => originalInvoke(command, command === 'plugin:event|unlisten' ? { ...args, id: args.eventId } : args, options);",
  "mockWindows('main');",
  "await import('./src/i18n');",
  "const { useSettingsStore: settings } = await import('./src/stores/settings');",
  "const { useChatStore: chat } = await import('./src/stores/chat');",
  "const { flushChatStorage, splitChatStorage } = await import('./src/stores/chat-storage');",
  "const { idbStorage } = await import('./src/lib/idb-storage');",
  "const originalRemoveItem = idbStorage.removeItem;",
  "const storageFault = { key: null, remaining: 0, attempts: 0, failures: 0 };",
  "idbStorage.removeItem = async key => { if (key === storageFault.key) { storageFault.attempts++; if (storageFault.remaining > 0) { storageFault.remaining--; storageFault.failures++; throw new Error('IndexedDB 会话删除失败：请重试。'); } } return originalRemoveItem(key); };",
  "function failSessionRemovalOnce(sid) { Object.assign(storageFault, { key: 'eaicoding-chat-session:' + sid, remaining: 1, attempts: 0, failures: 0 }); }",
  "const actions = await import('./src/services/session-actions');",
  "const { claimSessionActivity, sessionActivityKind } = await import('./src/services/agent/session-activity');",
  "const { Sidebar } = await import('./src/components/sidebar');",
  "await settings.persist.rehydrate(); await chat.persist.rehydrate();",
  "const activity = new Map(); const root = createRoot(document.getElementById('root')); let generation = 0;",
  "function mount(width = 280) { root.render(<React.Fragment key={++generation}><Sidebar onOpenSettings={() => {}} settingsOpen={false} onAccountOverlayChange={() => {}} onClose={() => {}} width={width} onResize={mount} minWidth={200} maxWidth={480} /><Toaster /></React.Fragment>); }",
  "async function reset({ sessions, workspaces = [], activeSessionId = null, raw, width }) {",
  "  Object.assign(storageFault, { key: null, remaining: 0, attempts: 0, failures: 0 });",
  "  for (const release of activity.values()) release(); activity.clear(); await flushChatStorage(); await splitChatStorage.removeItem('eaicoding-chat');",
  "  chat.setState({ sessions: [], workspaces: [], activeSessionId: null }); await flushChatStorage();",
  "  if (raw) {",
  "    await splitChatStorage.removeItem('eaicoding-chat');",
  "    if (raw === 'combined') localStorage.setItem('eaicoding-chat', JSON.stringify({ version: 2, state: { sessions, activeSessionId } }));",
  "    else { for (const session of sessions) await idbStorage.setItem('eaicoding-chat-session:' + session.id, JSON.stringify(session)); await idbStorage.setItem('eaicoding-chat-index', JSON.stringify({ sessionIds: sessions.map(session => session.id), activeSessionId, ...(raw === 'normal' ? { workspaces } : {}) })); }",
  "  } else { chat.setState({ sessions, workspaces, activeSessionId }); await flushChatStorage(); }",
  "  mount(width);",
  "}",
  "function claim(sid, kind) { const release = claimSessionActivity(sid, kind); if (release) activity.set(sid, release); return Boolean(release); }",
  "function probe(sid, kind) { const release = claimSessionActivity(sid, kind); if (!release) return false; release(); return true; }",
  "window.fixture = { chat, settings, idbStorage, actions, flushChatStorage, storageFault, failSessionRemovalOnce, reset, mount, claim, probe, sessionActivityKind, release: sid => { activity.get(sid)?.(); activity.delete(sid); }, getSession: sid => chat.getState().sessions.find(session => session.id === sid) };",
  "mount();",
].join('\n');

const workspace = 'D:/sidebar-ui/project-one';
const otherWorkspace = 'D:/sidebar-ui/project-two';
function session(id, title = id, workspacePath = workspace, extra = {}) {
  return { id, title, workspacePath, createdAt: 100, updatedAt: 200, messages: [{ id: id + '-user', role: 'user', content: '保留的问题 ' + title, timestamp: 101, historyCheckpointId: 'checkpoint-' + id, historyWorkspaceRoot: workspacePath }, { id: id + '-answer', role: 'assistant', content: '保留的回答和工具输出', timestamp: 102 }], ...extra };
}
const dialog = () => page.getByRole('dialog', { name: '删除会话？', exact: true });
const confirm = () => dialog().getByRole('button', { name: '确认删除', exact: true });
const cancel = () => dialog().getByRole('button', { name: '取消', exact: true });
const row = sid => page.locator('[data-session-id=' + JSON.stringify(sid) + ']');
// Display titles may be intentionally shortened; the production row id identifies the target.
const action = (value, verb) => row(value.id).getByRole('button', { name: new RegExp('^' + verb + '会话 ') });
const currentFilter = () => page.getByRole('button', { name: '当前会话', exact: true });
const archivedFilter = () => page.getByRole('button', { name: /^已归档/ });
const group = name => page.locator('.sidebar-workspace-group').filter({ has: page.getByRole('button', { name: '在 ' + name + ' 中新建任务', exact: true }) });
const deleteCalls = () => native.commands.filter(item => item.command === 'session_history_delete');
async function ready() { await page.waitForFunction(() => Boolean(window.fixture)); await currentFilter().waitFor(); }
async function reloadFixture() { await page.evaluate(() => window.fixture.flushChatStorage()); await page.reload(); await ready(); }
async function prepare(sessions = [], options = {}) {
  resetNative(sessions); await page.setViewportSize({ width: 1100, height: 800 });
  await page.evaluate(input => window.fixture.reset(input), { sessions, workspaces: [...new Set(sessions.map(item => item.workspacePath).filter(Boolean))], activeSessionId: sessions[0]?.id ?? null, ...options });
  if (options.raw) { await page.reload(); await ready(); }
  await page.waitForFunction(() => document.querySelector('.sidebar-session-filters button[aria-pressed=true]')?.textContent === '当前会话');
}
// Hydration may materialize optional undefined fields; compare their persisted JSON representation.
async function state(sid) { return page.evaluate(async sid => { const f = window.fixture; await f.flushChatStorage(); return JSON.parse(JSON.stringify({ session: f.getSession(sid) ?? null, sessions: f.chat.getState().sessions, workspaces: f.chat.getState().workspaces, activeSessionId: f.chat.getState().activeSessionId, storedSession: JSON.parse(await f.idbStorage.getItem('eaicoding-chat-session:' + sid) ?? 'null'), index: JSON.parse(await f.idbStorage.getItem('eaicoding-chat-index') ?? 'null'), activity: f.sessionActivityKind(sid) ?? null })); }, sid); }
async function openDelete(value) { await action(value, '删除').click(); await dialog().waitFor(); }
async function waitDeleted(value) { await page.waitForFunction(sid => !window.fixture.getSession(sid), value.id); await dialog().waitFor({ state: 'detached' }); }
async function waitArchived(value, archived = true) { await page.waitForFunction(({ sid, archived }) => (window.fixture.getSession(sid)?.archivedAt !== undefined) === archived, { sid: value.id, archived }); await row(value.id).waitFor({ state: 'detached' }); }
async function test(name, run) { const started = Date.now(); await run(); passed++; evidence.push({ name, elapsedMs: Date.now() - started }); console.log('PASS ' + name); }
function assertNoNativeDelete() { assert.equal(deleteCalls().length, 0, 'Archive/cancel/blocked actions must never delete native history'); }
async function assertActionFits(button) {
  await button.scrollIntoViewIfNeeded(); assert(await button.isVisible()); assert(await button.isEnabled());
  const geometry = await button.evaluate(node => { const box = node.getBoundingClientRect(), aside = node.closest('aside').getBoundingClientRect(); return { left: box.left, right: box.right, width: box.width, height: box.height, asideLeft: aside.left, asideRight: aside.right, hit: node.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)) }; });
  assert(geometry.width >= 20 && geometry.height >= 20, JSON.stringify(geometry)); assert(geometry.left >= geometry.asideLeft && geometry.right <= geometry.asideRight + 0.5, JSON.stringify(geometry)); assert(geometry.hit, 'Action center must receive pointer input: ' + JSON.stringify(geometry));
}

try {
  const modulePath = process.env.EAICODING_PLAYWRIGHT_MODULE;
  const { chromium } = modulePath ? await import(modulePath.startsWith('file:') ? modulePath : pathToFileURL(path.resolve(modulePath)).href) : await import('playwright').catch(() => import(pathToFileURL('D:/Programs/nodejs/node_cache/_npx/411d535eabdf86de/node_modules/playwright/index.mjs').href));
  await build({ absWorkingDir: root, bundle: true, platform: 'browser', format: 'esm', target: 'es2022', outdir: path.join(temp, 'bundle'), write: true, logLevel: 'error', tsconfig: path.join(root, 'tsconfig.json'), external: ['@huggingface/transformers'], loader: { '.css': 'empty' }, stdin: { resolveDir: root, sourcefile: 'session-sidebar-ui-fixture.tsx', loader: 'tsx', contents: entry } });
  const script = await readFile(path.join(temp, 'bundle/stdin.js'));
  // Compile current source CSS, including utility classes, rather than trusting dist.
  const compiler = await compile(await readFile(path.join(root, 'src/index.css'), 'utf8'), { base: path.join(root, 'src'), onDependency: () => {} });
  const scanner = new Scanner({ sources: [{ base: root, pattern: 'src/**/*.{ts,tsx,html}', negated: false }] });
  let style = compiler.build(scanner.scan());
  for (const file of ['harness.css', 'account.css']) style += await readFile(path.join(root, 'src/styles', file), 'utf8');
  // Only the fixture document shell is supplied here; Sidebar/dialog geometry is production CSS.
  style += 'html,body,#root{height:100%;margin:0}';
  const icon = await readFile(path.join(root, 'public/icon.ico')).catch(() => Buffer.alloc(0));
  server = createServer((request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    if (request.url === '/fixture.js') { response.setHeader('Content-Type', 'text/javascript'); response.end(script); }
    else if (request.url === '/fixture.css') { response.setHeader('Content-Type', 'text/css'); response.end(style); }
    else if (request.url === '/icon.ico') { response.setHeader('Content-Type', 'image/x-icon'); response.end(icon); }
    else if (request.url === '/') { response.setHeader('Content-Type', 'text/html'); response.end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>Session sidebar browser test</title><link rel="stylesheet" href="/fixture.css"><div id="root"></div><script type="module" src="/fixture.js"></script></html>'); }
    else { response.statusCode = request.url === '/favicon.ico' ? 204 : 404; response.end(); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  origin = 'http://127.0.0.1:' + server.address().port;
  context = await chromium.launchPersistentContext(path.join(temp, 'profile'), { headless: true, ...(process.env.EAICODING_BROWSER_CHANNEL ? { channel: process.env.EAICODING_BROWSER_CHANNEL } : {}), viewport: { width: 1100, height: 800 }, serviceWorkers: 'block', acceptDownloads: false, downloadsPath: path.join(temp, 'downloads'), tracesDir: path.join(temp, 'traces'), env: { ...process.env }, args: ['--disable-background-networking', '--disable-component-update', '--no-first-run', '--no-default-browser-check', '--disk-cache-dir=' + path.join(temp, 'cache')] });
  context.setDefaultTimeout(10000);
  await context.route('**/*', route => { const url = route.request().url(); if (url.startsWith(origin + '/')) return route.continue(); externalRequests.push(url); return route.abort(); });
  page = await context.newPage(); page.on('pageerror', error => pageErrors.push(error.message));
  await page.exposeFunction('__sidebarNative', invokeNative);
  await page.goto(origin); await ready();
  console.log('Chromium ' + context.browser().version() + '; production Sidebar/store/session-actions/CSS + real IndexedDB; isolated fixture ' + origin);

  for (const raw of ['split', 'combined']) await test('legacy ' + raw + ' infers workspace; last deletion keeps empty group and allows durable new task', async () => {
    const value = session('legacy-' + raw, '旧索引任务 ' + raw); await prepare([value], { raw });
    assert.deepEqual((await state(value.id)).workspaces, [workspace]); await group('project-one').waitFor();
    await openDelete(value); await confirm().click(); await waitDeleted(value);
    const removed = await state(value.id); assert.equal(removed.storedSession, null); assert.deepEqual(removed.workspaces, [workspace]); assert.deepEqual(removed.index.workspaces, [workspace]);
    assert.equal(deleteCalls().length, 1); assert.deepEqual(deleteCalls()[0].args, { request: { sessionId: value.id } });
    for (const histories of Object.values(native.histories)) assert.equal(histories[value.id], undefined);
    await reloadFixture(); await group('project-one').getByText('暂无任务，点击 + 新建', { exact: true }).waitFor();
    await page.getByRole('button', { name: '在 project-one 中新建任务', exact: true }).click();
    const created = await page.evaluate(() => window.fixture.chat.getState().sessions[0]); assert(created); assert.equal(created.workspacePath, workspace); assert.equal(created.title, '新编程任务');
    await reloadFixture(); await row(created.id).waitFor(); assert.equal((await state(created.id)).session.workspacePath, workspace);
  });

  await test('normal index renders persisted empty workspaces; registerWorkspace deduplicates and survives refresh', async () => {
    await prepare([], { raw: 'normal', workspaces: [workspace, otherWorkspace] });
    await group('project-one').waitFor(); await group('project-two').waitFor(); assert.equal(await page.locator('.sidebar-workspace-empty').count(), 2);
    await page.evaluate(async path => { const chat = window.fixture.chat.getState(); chat.registerWorkspace(path); chat.registerWorkspace(path); chat.registerWorkspace('   '); await window.fixture.flushChatStorage(); }, 'D:/sidebar-ui/registered-empty');
    await reloadFixture(); await group('registered-empty').waitFor(); assert.deepEqual((await state('missing')).workspaces, [workspace, otherWorkspace, 'D:/sidebar-ui/registered-empty']); assertNoNativeDelete();
  });

  await test('workspace chooser registers its path and creates a task without deleting native history', async () => {
    await prepare(); native.selectedWorkspace = workspace; await page.getByRole('button', { name: '选择工作区新建任务', exact: true }).click();
    await group('project-one').waitFor(); const selected = await page.evaluate(() => window.fixture.chat.getState().sessions[0]); assert.equal(selected.workspacePath, workspace);
    await reloadFixture(); assert.deepEqual((await state(selected.id)).workspaces, [workspace]); await row(selected.id).waitFor(); assertNoNativeDelete();
  });

  await test('delete dialog focuses Cancel; Cancel and Escape keep conversation, IndexedDB, all histories and files', async () => {
    const value = session('cancel', '取消删除的会话'); await prepare([value]); const before = await state(value.id), histories = copy(native.histories), files = copy(native.files);
    await openDelete(value); await page.waitForFunction(() => document.activeElement?.textContent === '取消'); assert.match(await dialog().textContent(), /回退历史/); assert.match(await dialog().textContent(), /工作区和项目文件会保留/);
    await cancel().click(); await dialog().waitFor({ state: 'detached' }); await openDelete(value); await page.keyboard.press('Escape'); await dialog().waitFor({ state: 'detached' });
    assert.deepEqual(await state(value.id), before); assert.deepEqual(native.histories, histories); assert.deepEqual(native.files, files); assertNoNativeDelete();
  });

  await test('archive persists messages/history/order; restore retains original workspace and selection without opening', async () => {
    const values = [session('first', '先前会话'), session('middle', '待归档会话'), session('last', '稍后会话'), session('elsewhere', '另一个项目', otherWorkspace)];
    await prepare(values, { activeSessionId: 'middle' }); const target = values[1], histories = copy(native.histories), files = copy(native.files); const originalOrder = values.map(value => value.id);
    await action(target, '归档').click(); await waitArchived(target); const archived = await state(target.id); assert.equal(typeof archived.session.archivedAt, 'number'); assert.deepEqual(archived.session.messages, target.messages); assert.notEqual(archived.activeSessionId, target.id); assert(archived.activeSessionId === null || archived.sessions.some(item => item.id === archived.activeSessionId && item.archivedAt === undefined));
    assert.deepEqual(archived.sessions.map(item => item.id), originalOrder); assertNoNativeDelete(); assert.deepEqual(native.histories, histories);
    await reloadFixture(); assert.equal((await state(target.id)).session.archivedAt, archived.session.archivedAt); assert.equal(await row(target.id).count(), 0);
    await archivedFilter().click(); await row(target.id).waitFor(); assert(await row(target.id).locator('.sidebar-session-open').isDisabled());
    const activeBeforeRestore = (await state(target.id)).activeSessionId; await action(target, '恢复').click(); await waitArchived(target, false); assert.equal((await state(target.id)).activeSessionId, activeBeforeRestore);
    await currentFilter().click(); await row(target.id).waitFor(); assert.deepEqual(await group('project-one').locator('[data-session-id]').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-session-id'))), ['first', 'middle', 'last']);
    assert.deepEqual((await state(target.id)).session.messages, target.messages); assert.equal((await state(target.id)).session.workspacePath, workspace);
    await row(target.id).locator('.sidebar-session-open').click(); assert.equal((await state(target.id)).activeSessionId, target.id); await reloadFixture(); assert.equal((await state(target.id)).session.archivedAt, undefined); assertNoNativeDelete(); assert.deepEqual(native.histories, histories); assert.deepEqual(native.files, files);
  });

  await test('archiving every session clears selection; restoration stays closed until current-list open', async () => {
    const value = session('only-archived', '唯一会话'); await prepare([value]); await action(value, '归档').click(); await waitArchived(value); assert.equal((await state(value.id)).activeSessionId, null);
    await reloadFixture(); assert.equal((await state(value.id)).activeSessionId, null); await group('project-one').getByText('暂无任务，点击 + 新建', { exact: true }).waitFor();
    await archivedFilter().click(); await action(value, '恢复').click(); await waitArchived(value, false); assert.equal((await state(value.id)).activeSessionId, null);
    await currentFilter().click(); await row(value.id).locator('.sidebar-session-open').click(); assert.equal((await state(value.id)).activeSessionId, value.id); assertNoNativeDelete();
  });

  await test('archived list requires confirmation and permanently deletes only the selected history', async () => {
    const value = session('archived-delete', '归档列表删除', workspace, { archivedAt: 300 }); const survivor = session('survivor', '保留会话', otherWorkspace); await prepare([value, survivor], { activeSessionId: survivor.id }); const files = copy(native.files);
    await archivedFilter().click(); await openDelete(value); await cancel().click(); await dialog().waitFor({ state: 'detached' }); assertNoNativeDelete();
    await openDelete(value); await confirm().click(); await waitDeleted(value); const deleted = await state(value.id); assert.equal(deleted.storedSession, null); assert.equal(deleted.activeSessionId, survivor.id); assert.deepEqual(deleted.workspaces, [workspace, otherWorkspace]);
    for (const histories of Object.values(native.histories)) { assert.equal(histories[value.id], undefined); if (histories[survivor.id]) assert.deepEqual(histories[survivor.id].session, survivor); }
    const retained = await state(survivor.id); assert.deepEqual(retained.session, survivor); assert.deepEqual(retained.storedSession, survivor);
    assert.equal(deleteCalls().length, 1); assert.deepEqual(deleteCalls()[0].before.session, value); assert.deepEqual(deleteCalls()[0].before.storedSession, value); assert.deepEqual(native.files, files);
    await reloadFixture(); assert.equal((await state(value.id)).session, null); await group('project-one').waitFor();
  });

  await test('native delete failure preserves durable conversation/history and shows a retryable alert', async () => {
    const value = session('native-failure', '失败后重试'); await prepare([value]); const before = await state(value.id), histories = copy(native.histories), files = copy(native.files); native.deleteFailures = 1;
    await openDelete(value); await confirm().click(); await dialog().getByRole('alert').filter({ hasText: '原生历史删除失败' }).waitFor(); assert(await confirm().isEnabled()); assert(await cancel().isEnabled());
    assert.deepEqual(await state(value.id), before); assert.deepEqual(native.histories, histories); assert.equal(deleteCalls().length, 1);
    await confirm().click(); await waitDeleted(value); assert.equal(deleteCalls().length, 2); assert.equal((await state(value.id)).storedSession, null); assert.deepEqual(native.files, files); assert.equal((await state(value.id)).activity, null);
  });

  await test('IndexedDB removal failure after native success retries a missing live session and never resurrects on reload', async () => {
    const value = session('idb-removal-failure', '本地删除失败后重试'); await prepare([value]); const files = copy(native.files);
    await page.evaluate(sid => window.fixture.failSessionRemovalOnce(sid), value.id); await openDelete(value); await confirm().click();
    await dialog().getByRole('alert').filter({ hasText: 'IndexedDB 会话删除失败' }).waitFor(); assert(await confirm().isEnabled()); assert(await cancel().isEnabled());
    // Read without flushing: the rejected write chain is exactly what this retry must recover.
    const failed = await page.evaluate(async sid => { const f = window.fixture; return { present: Boolean(f.getSession(sid)), storedSession: JSON.parse(await f.idbStorage.getItem('eaicoding-chat-session:' + sid) ?? 'null'), index: JSON.parse(await f.idbStorage.getItem('eaicoding-chat-index') ?? 'null'), workspaces: f.chat.getState().workspaces, activity: f.sessionActivityKind(sid) ?? null, fault: { ...f.storageFault } }; }, value.id);
    assert.equal(failed.present, false); assert.equal(await row(value.id).count(), 0); assert.deepEqual(failed.storedSession, value); assert.deepEqual(failed.index.sessionIds, [value.id]); assert.deepEqual(failed.workspaces, [workspace]); assert.equal(failed.activity, null);
    assert.equal(failed.fault.failures, 1); assert.equal(failed.fault.attempts, 1); assert.equal(deleteCalls().length, 1); assert.deepEqual(deleteCalls()[0].before.session, value); assert.deepEqual(deleteCalls()[0].before.storedSession, value);
    for (const histories of Object.values(native.histories)) assert.equal(histories[value.id], undefined, 'Native history already disappeared before the IndexedDB failure'); assert.deepEqual(native.files, files);
    await confirm().click(); await waitDeleted(value); const recovered = await state(value.id); assert.equal(recovered.session, null); assert.equal(recovered.storedSession, null); assert.deepEqual(recovered.index.sessionIds, []); assert.deepEqual(recovered.index.workspaces, [workspace]); assert.equal(recovered.activity, null);
    const fault = await page.evaluate(() => ({ ...window.fixture.storageFault })); assert.equal(fault.failures, 1); assert.equal(fault.attempts, 2); assert.equal(deleteCalls().length, 2); assert.equal(deleteCalls()[1].before.storedSession, null); assert.equal(deleteCalls()[1].before.session, undefined);
    await reloadFixture(); const reloaded = await state(value.id); assert.equal(reloaded.session, null); assert.equal(reloaded.storedSession, null); assert.equal(await row(value.id).count(), 0); assert.deepEqual(reloaded.workspaces, [workspace]); await group('project-one').getByText('暂无任务，点击 + 新建', { exact: true }).waitFor(); assert.deepEqual(native.files, files);
  });

  for (const kind of ['run', 'compaction', 'maintenance']) await test(kind + ' activity rejects archive and delete without losing messages or native history', async () => {
    const value = session('busy-' + kind, '活动互斥 ' + kind); await prepare([value]); const before = await state(value.id), histories = copy(native.histories);
    assert(await page.evaluate(({ sid, kind }) => window.fixture.claim(sid, kind), { sid: value.id, kind }));
    await action(value, '归档').click(); await page.getByText('会话正在执行任务或压缩，请先停止并等待完成后再操作。', { exact: true }).waitFor(); assert.equal((await state(value.id)).session.archivedAt, undefined);
    await openDelete(value); await confirm().click(); await dialog().getByRole('alert').filter({ hasText: '会话正在执行任务或压缩' }).waitFor(); const after = await state(value.id); assert.deepEqual(after.session, before.session); assert.deepEqual(after.storedSession, before.storedSession); assert.deepEqual(native.histories, histories); assertNoNativeDelete();
    await page.evaluate(sid => window.fixture.release(sid), value.id); await confirm().click(); await waitDeleted(value); assert.equal(deleteCalls().length, 1);
  });

  for (const [name, patch] of [['streaming', { isStreaming: true }], ['pending-tool', { activeToolCallId: 'tool-active' }], ['subagent', { agentTrace: { subagents: [{ id: 'child', status: 'running' }] } }]]) await test(name + ' message state rejects archive/delete even without a process activity claim', async () => {
    const value = session('flag-' + name, '消息仍在执行 ' + name); Object.assign(value.messages[1], patch); await prepare([value]); const histories = copy(native.histories);
    await action(value, '归档').click(); await page.getByText('会话仍有任务运行，请先停止并等待完成后再操作。', { exact: true }).waitFor();
    await openDelete(value); await confirm().click(); await dialog().getByRole('alert').filter({ hasText: '会话仍有任务运行' }).waitFor(); assert.equal((await state(value.id)).session.archivedAt, undefined); assert.deepEqual((await state(value.id)).session.messages, value.messages); assert.deepEqual(native.histories, histories); assertNoNativeDelete(); await cancel().click();
  });

  await test('async delete admits one same-tick confirmation, blocks closing and new runs, then releases maintenance', async () => {
    const value = session('async-delete', '正在异步删除'); await prepare([value]); const files = copy(native.files); native.holdDelete = true; await openDelete(value);
    await confirm().evaluate(button => { button.click(); button.click(); button.click(); }); await page.waitForFunction(() => document.querySelector('[role=dialog]')?.getAttribute('aria-busy') === 'true');
    await page.waitForFunction(() => window.fixture.sessionActivityKind('async-delete') === 'maintenance');
    const busyConfirm = dialog().getByRole('button', { name: '正在删除…', exact: true }); assert(await busyConfirm.isDisabled()); assert(await cancel().isDisabled());
    await page.keyboard.press('Escape'); assert.equal(await dialog().count(), 1); await dialog().getByRole('button', { name: 'Close', exact: true }).click(); assert.equal(await dialog().count(), 1);
    await page.locator('.app-dialog-overlay').click({ position: { x: 10, y: 10 } }); assert.equal(await dialog().count(), 1);
    const admitted = await page.evaluate(async sid => { const f = window.fixture; let duplicate; try { await f.actions.deleteSessionPermanently(sid); duplicate = 'unexpected success'; } catch (error) { duplicate = String(error); } return { run: f.probe(sid, 'run'), compaction: f.probe(sid, 'compaction'), duplicate }; }, value.id); assert.equal(admitted.run, false); assert.equal(admitted.compaction, false); assert.match(admitted.duplicate, /会话正在执行任务或压缩/);
    assert.equal(deleteCalls().length, 1); assert.deepEqual((await state(value.id)).session, value); assert.deepEqual((await state(value.id)).storedSession, value);
    releaseDelete(); await waitDeleted(value); assert.equal(deleteCalls().length, 1); assert.equal((await state(value.id)).activity, null); assert.equal((await state(value.id)).storedSession, null); assert.deepEqual(native.files, files);
    assert(await page.evaluate(sid => window.fixture.probe(sid, 'run'), value.id));
  });

  await test('long title at 200px keeps archive/restore/delete hit targets and keyboard actions usable', async () => {
    const value = session('long-title', '超长会话标题含中文 Emoji 🧪 和路径 src/deep/example/component.tsx '.repeat(8)); await prepare([value], { width: 200 }); await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.locator('aside').evaluate(node => node.getBoundingClientRect().width), 200); await assertActionFits(action(value, '归档')); await assertActionFits(action(value, '删除'));
    assert(await row(value.id).locator('.sidebar-session-open').evaluate(node => node.scrollWidth > node.clientWidth));
    await row(value.id).locator('.sidebar-session-open').focus(); await page.keyboard.press('Tab'); assert.equal(await action(value, '归档').evaluate(node => node === document.activeElement), true); await page.keyboard.press('Tab'); assert.equal(await action(value, '删除').evaluate(node => node === document.activeElement), true);
    await action(value, '归档').click(); await waitArchived(value); await archivedFilter().click(); await assertActionFits(action(value, '恢复')); await assertActionFits(action(value, '删除'));
    await action(value, '恢复').focus(); await page.keyboard.press('Enter'); await waitArchived(value, false); assert.equal((await state(value.id)).activeSessionId, null); await currentFilter().click(); await row(value.id).waitFor();
    await action(value, '归档').click(); await waitArchived(value); await archivedFilter().click(); await openDelete(value); await confirm().click(); await waitDeleted(value); assert.equal(deleteCalls().length, 1);
  });

  assert.deepEqual(pageErrors, [], 'No unhandled browser errors'); assert.deepEqual(externalRequests, [], 'No model or external network requests');
  console.log('PASS ' + passed + ' sidebar lifecycle browser cases; zero external requests and zero page errors');
  console.log(JSON.stringify({ passed, evidence, pageErrors, externalRequests }, null, 2));
} catch (error) {
  process.exitCode = 1; console.error(error.stack ?? error); console.error(JSON.stringify({ passed, evidence, pageErrors, externalRequests }));
  if (page && !page.isClosed()) console.error('Browser state: ' + await page.evaluate(() => ({ activeSessionId: window.fixture?.chat.getState().activeSessionId, sessions: window.fixture?.chat.getState().sessions.map(({ id, title, archivedAt }) => ({ id, title, archivedAt })), dialog: document.querySelector('[role=dialog]')?.textContent, sidebar: document.querySelector('aside')?.textContent })).then(value => JSON.stringify(value)).catch(() => 'unavailable'));
  console.error('Native delete evidence: ' + JSON.stringify(deleteCalls()));
} finally {
  releaseDelete();
  try { if (context) await context.close(); } finally {
    try { if (server?.listening) await new Promise((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); }); } finally {
      for (const [key, value] of Object.entries(environment)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
      assert.equal(path.dirname(temp), projectTmp); assert(path.basename(temp).startsWith('session-sidebar-ui-')); await rm(temp, { recursive: true, force: true });
      console.log('Removed isolated fixture: ' + temp);
    }
  }
}
