import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

// Run with: node scripts/test-image-input-ui.mjs. No model network is used.
// This mounts the complete production ChatView, stores, runner and provider.
// Only native IPC is mocked; images decode in Chromium and persist in real IndexedDB.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const projectTmp = path.join(root, '.tmp');
await mkdir(projectTmp, { recursive: true });
const temp = await mkdtemp(path.join(projectTmp, 'image-input-ui-'));
const artifacts = path.join(projectTmp, 'image-input-validation', path.basename(temp));
await mkdir(artifacts, { recursive: true });
const environment = Object.fromEntries(['TMP', 'TEMP', 'TMPDIR', 'XDG_CACHE_HOME'].map(key => [key, process.env[key]]));
for (const key of Object.keys(environment)) process.env[key] = temp;
let server, context, page, origin;
const evidence = [], pageErrors = [], externalRequests = [];
let passed = 0;
const entry = [
  "import React from 'react';",
  "import { createRoot } from 'react-dom/client';",
  "import { mockIPC, mockWindows } from '@tauri-apps/api/mocks';",
  "import { Toaster } from 'sonner';",
  "import * as idb from 'idb-keyval';",
  "import { createSessionHistoryFixture } from './scripts/helpers/session-history-fixture.mjs';",
  "const history = createSessionHistoryFixture({ storage: idb });",
  "window.isTauri = true;",
  "const control = { requests: [], pending: [], hold: false, nativeFiles: {}, dialogPaths: [], commands: [] };",
  "const sse = value => 'data: ' + JSON.stringify(value) + '\\n\\n';",
  "const response = () => ({ status: 200, statusText: 'OK', text: sse({ id: 'image-ui-reply', object: 'chat.completion.chunk', model: 'vision-fixture', choices: [{ index: 0, delta: { role: 'assistant', content: '已查看图片。' }, finish_reason: null }] }) + sse({ id: 'image-ui-reply', object: 'chat.completion.chunk', model: 'vision-fixture', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 8, total_tokens: 108 } }) + 'data: [DONE]\\n\\n' });",
  "mockIPC((command, args) => {",
  "  control.commands.push(command);",
  "  if (history.handles(command)) return history.invoke(command, args);",
  "  if (command === 'default_workspace') return '';",
  "  if (command === 'model_provider_status') return { 'image-ui': true };",
  "  if (command === 'deepseek_account_status') return { signedIn: false };",
  "  if (command === 'agent_runtime_settings') return { skillDirectories: [], disabledSkills: [], additionalRoots: [], commandsEnabled: false, allowedExecutables: [], mcpServers: [], idleTimeoutSeconds: 60 };",
  "  if (command === 'agent_runtime_request') return args.input.operation === 'skills.list' ? { skills: [], errors: [] } : {};",
  "  if (command === 'llm_proxy_stream') {",
  "    control.requests.push(structuredClone(args.request));",
  "    if (control.hold) return new Promise(resolve => control.pending.push({ requestId: args.requestId ?? args.request.requestId, resolve }));",
  "    return response();",
  "  }",
  "  if (command === 'cancel_agent_task') { const pending = control.pending.find(item => item.requestId === args.requestId); pending?.resolve(response()); return null; }",
  "  if (command === 'plugin:dialog|open') return control.dialogPaths;",
  "  if (command === 'plugin:fs|stat') { const bytes = control.nativeFiles[args.path]; if (!bytes) throw new Error('Unexpected native file'); return { isFile: true, isDirectory: false, isSymlink: false, size: bytes.length }; }",
  "  if (command === 'plugin:fs|read_file') { const bytes = control.nativeFiles[args.path]; if (!bytes) throw new Error('Unexpected native file'); return bytes; }",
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
  "const images = await import('./src/services/image-attachments');",
  "await settings.persist.rehydrate(); await chat.persist.rehydrate();",
  "const models = ['vision-fixture', 'text-fixture'].map(id => ({ id, name: id, inputModalities: id === 'vision-fixture' ? ['text', 'image'] : ['text'], protocol: 'openai-chat-completions', contextWindow: 128000, maxTokens: 4096 }));",
  "const profile = { id: 'image-ui', authMode: 'api-key', provider: 'fixture', name: 'Offline image fixture', protocol: 'openai-chat-completions', baseUrl: 'https://model.invalid/v1', model: 'vision-fixture', models, apiKeyEncrypted: '', credentialConfigured: true, maxTokens: 4096, temperature: 0.2 };",
  "settings.setState({ profiles: [profile], activeProfileId: profile.id, modelCatalogs: { [profile.id]: models }, petEnabled: false, codeWorkView: false, defaultPermissionMode: 'read-only', busyEnterBehavior: 'queue', userModules: [] });",
  "if (!chat.getState().activeSessionId) chat.getState().createSession('Image browser fixture');",
  "const fileFromPayload = payload => new File([Uint8Array.from(atob(payload.base64), value => value.charCodeAt(0))], payload.name, { type: payload.mimeType });",
  "window.fixture = { control, chat, settings, images, idb, history, flushChatStorage, idbStorage, fileFromPayload,",
  "  setModel: model => settings.setState(state => ({ profiles: state.profiles.map(item => ({ ...item, model })) })),",
  "  release: () => { control.hold = false; for (const item of control.pending.splice(0)) item.resolve(response()); },",
  "  holdBitmap: () => { const original = window.createImageBitmap; let release; const gate = new Promise(resolve => { release = resolve; }); window.createImageBitmap = async (...args) => { await gate; return original(...args); }; window.fixture.releaseBitmap = () => { window.createImageBitmap = original; release(); }; },",
  "};",
  "const { ChatView } = await import('./src/components/chat-view');",
  "createRoot(document.getElementById('root')).render(<><ChatView sidebarOpen={false} onToggleSidebar={() => {}} /><Toaster /></>);",
].join('\n');

async function test(name, run) {
  const started = Date.now();
  await run();
  passed++; evidence.push({ name, status: 'pass', elapsedMs: Date.now() - started });
  console.log('PASS ' + name);
}
async function ready() {
  await page.goto(origin);
  await page.waitForFunction(() => Boolean(window.fixture));
  await page.getByRole('textbox', { name: '消息输入框', exact: true }).waitFor();
}
const editor = () => page.getByRole('textbox', { name: '消息输入框', exact: true });
const composer = () => page.locator('[data-composer-card]');
const draftImages = () => composer().locator('.chat-image-thumbnail img');
async function freshSession(title) {
  await page.waitForFunction(() => !window.fixture.chat.getState().sessions.some(session => session.messages.some(message => message.isStreaming)));
  const id = await page.evaluate(title => { window.fixture.setModel('vision-fixture'); return window.fixture.chat.getState().createSession(title); }, title);
  await page.waitForFunction(() => document.querySelector('[aria-label="消息输入框"]')?.value === '' && document.querySelectorAll('[data-composer-card] .chat-image-thumbnail').length === 0);
  return id;
}
async function payload(name, mimeType = 'image/png', width = 320, height = 180, color = '#176cbd') {
  return page.evaluate(({ name, mimeType, width, height, color }) => {
    const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height;
    const context = canvas.getContext('2d'); context.fillStyle = color; context.fillRect(0, 0, width, height); context.fillStyle = '#ffe555'; context.fillRect(0, 0, Math.ceil(width / 3), Math.ceil(height / 3));
    return { name, mimeType, width, height, base64: canvas.toDataURL(mimeType, 0.9).split(',')[1] };
  }, { name, mimeType, width, height, color });
}
async function choose(files) {
  await page.getByRole('button', { name: '添加与快捷操作', exact: true }).click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('menuitem').filter({ hasText: '添加图片' }).click();
  await (await chooser).setFiles(files.map(file => ({ name: file.name, mimeType: file.mimeType, buffer: Buffer.from(file.base64, 'base64') })));
}
async function pasteImage(file) {
  await page.evaluate(async file => { const value = window.fixture.fileFromPayload(file); await navigator.clipboard.write([new ClipboardItem({ [file.mimeType]: value })]); }, file);
  await editor().focus(); await page.keyboard.press('Control+V');
}
async function dropImage(file) {
  await composer().evaluate((target, file) => {
    const transfer = new DataTransfer(); transfer.items.add(window.fixture.fileFromPayload(file));
    target.dispatchEvent(new DragEvent('dragover', { dataTransfer: transfer, bubbles: true, cancelable: true }));
    target.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
  }, file);
}
async function waitDraftImages(count) {
  await page.waitForFunction(count => { const card = document.querySelector('[data-composer-card]'); const images = [...card.querySelectorAll('.chat-image-thumbnail img')]; return card.getAttribute('aria-busy') === 'false' && images.length === count && images.every(image => image.complete && image.naturalWidth > 0); }, count);
}
async function requestCount() { return page.evaluate(() => window.fixture.control.requests.length); }
async function waitRequests(count) { await page.waitForFunction(count => window.fixture.control.requests.length >= count, count); }
async function waitIdle() { await page.waitForFunction(() => !window.fixture.chat.getState().sessions.some(session => session.messages.some(message => message.isStreaming)) && document.querySelector('[aria-label="发送消息"]')); }
function imageUrls(body) { return (body.messages ?? []).flatMap(message => Array.isArray(message.content) ? message.content.filter(part => part.type === 'image_url').map(part => part.image_url.url) : []); }
function assertReference(ref) { assert.deepEqual(Object.keys(ref).sort(), ['id', 'name', 'mimeType', 'bytes', 'sha256', 'width', 'height'].sort()); assert.match(ref.sha256, /^[a-f0-9]{64}$/); assert.equal(ref.id, 'eaicoding-image:v1:' + ref.sha256); }

try {
  const modulePath = process.env.EAICODING_PLAYWRIGHT_MODULE;
  let playwright;
  try {
    playwright = await import(modulePath ? (modulePath.startsWith('file:') ? modulePath : pathToFileURL(path.resolve(modulePath)).href) : 'playwright');
  } catch (cause) {
    throw new Error('Playwright is required for this browser test. Install it in the project or set EAICODING_PLAYWRIGHT_MODULE to its absolute entry path.', { cause });
  }
  const { chromium } = playwright;
  const built = await build({ absWorkingDir: root, bundle: true, platform: 'browser', format: 'esm', target: 'es2022', write: false, logLevel: 'error', tsconfig: path.join(root, 'tsconfig.json'), external: ['@huggingface/transformers'], loader: { '.css': 'empty' }, stdin: { resolveDir: root, sourcefile: 'image-input-ui-fixture.tsx', loader: 'tsx', contents: entry } });
  const script = built.outputFiles[0].contents;
  let style = ':root{--background:#fff;--foreground:#222;--card:#fff;--secondary:#eee;--border:#ddd;--muted-foreground:#777;--primary:#176cbd;--accent:#f3f3f3;--font-sans:Arial,sans-serif;--dsw-alias-button-info-fill:#176cbd}*{box-sizing:border-box}html,body,#root{height:100%;margin:0}button{font:inherit}button:disabled{cursor:default}[hidden]{display:none!important}.harness-chat-column{display:flex;flex-direction:column;height:100vh}.chat-message-scroll{flex:1;min-height:0}.flex{display:flex}.flex-col{flex-direction:column}.h-full{height:100%}.min-w-0{min-width:0}.relative{position:relative}.overflow-hidden{overflow:hidden}.shrink-0{flex-shrink:0}.justify-end{justify-content:flex-end}.items-end{align-items:flex-end}.gap-2{gap:8px}.gap-3{gap:12px}.text-sm{font-size:14px}.chat-message-content{padding:24px;margin:auto}.chat-message-content>div{margin-bottom:16px}';
  try { const css = (await readdir(path.join(root, 'dist/assets'))).find(name => /^index-.*\.css$/.test(name)); if (css) style += await readFile(path.join(root, 'dist/assets', css), 'utf8'); } catch { /* The focused fixture also runs before a production build. */ }
  for (const file of ['composer.css', 'image-attachments.css', 'session-workflow-host.css']) style += await readFile(path.join(root, 'src/styles', file), 'utf8');
  server = createServer((request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    if (request.url === '/fixture.js') { response.setHeader('Content-Type', 'text/javascript'); response.end(script); }
    else if (request.url === '/fixture.css') { response.setHeader('Content-Type', 'text/css'); response.end(style); }
    else if (request.url === '/') { response.setHeader('Content-Type', 'text/html'); response.end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>Image input browser test</title><link rel="stylesheet" href="/fixture.css"><div id="root"></div><script type="module" src="/fixture.js"></script></html>'); }
    else { response.statusCode = request.url === '/favicon.ico' ? 204 : 404; response.end(); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  origin = 'http://127.0.0.1:' + server.address().port;
  context = await chromium.launchPersistentContext(path.join(temp, 'profile'), { headless: true, ...(process.env.EAICODING_BROWSER_CHANNEL ? { channel: process.env.EAICODING_BROWSER_CHANNEL } : {}), viewport: { width: 1280, height: 900 }, permissions: ['clipboard-read', 'clipboard-write'], serviceWorkers: 'block', acceptDownloads: false, downloadsPath: path.join(temp, 'downloads'), tracesDir: path.join(temp, 'traces'), env: { ...process.env }, args: ['--disable-background-networking', '--disable-component-update', '--no-first-run', '--no-default-browser-check', '--disk-cache-dir=' + path.join(temp, 'cache')] });
  context.setDefaultTimeout(15000);
  await context.route('**/*', route => { const url = route.request().url(); if (url.startsWith(origin + '/')) return route.continue(); externalRequests.push(url); return route.abort(); });
  page = await context.newPage(); page.on('pageerror', error => pageErrors.push(error.message));
  await ready();
  console.log('Chromium ' + context.browser().version() + '; full production ChatView; isolated fixture ' + origin);

  await test('real PNG/JPEG/WebP/GIF decode and normalized image references', async () => {
    const inputs = [await payload('format.png'), await payload('format.jpg', 'image/jpeg', 240, 160, '#ac275f'), await payload('format.webp', 'image/webp', 100, 80, '#287632'), { name: 'format.gif', mimeType: 'image/gif', width: 1, height: 1, base64: 'R0lGODlhAQABAPAAAP8AAP///yH5BAAAAAAALAAAAAABAAEAAAICRAEAOw==' }];
    const normalized = await page.evaluate(async inputs => { const result = []; for (const input of inputs) { const ref = await window.fixture.images.importImageFile(window.fixture.fileFromPayload(input)); const loaded = await window.fixture.images.loadImageData(ref); result.push({ ref, loaded }); } return result; }, inputs);
    for (let index = 0; index < normalized.length; index++) { const { ref, loaded } = normalized[index]; assertReference(ref); assert.equal(ref.width, inputs[index].width); assert.equal(ref.height, inputs[index].height); assert.equal(loaded.type, 'image'); assert.equal(Buffer.from(loaded.data, 'base64').length, ref.bytes); assert.equal(createHash('sha256').update(Buffer.from(loaded.data, 'base64')).digest('hex'), ref.sha256); }
    evidence.push({ normalizedFormats: inputs.map(input => input.mimeType), savedMimeTypes: normalized.map(item => item.ref.mimeType) });
  });

  await test('six-million-pixel image shrinks below 2048 squared and corrupt files are refused', async () => {
    const large = await payload('large.png', 'image/png', 3000, 2000, '#c54b0e');
    const result = await page.evaluate(async large => { const ref = await window.fixture.images.importImageFile(window.fixture.fileFromPayload(large)); const loaded = await window.fixture.images.loadImageData(ref); const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(loaded.data), value => value.charCodeAt(0))], { type: loaded.mimeType })); const dimensions = [bitmap.width, bitmap.height]; bitmap.close(); let rejected; try { await window.fixture.images.importImageFile(new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0])], 'broken.png', { type: 'image/png' })); } catch (error) { rejected = error.message; } return { ref, dimensions, rejected }; }, large);
    assert(result.ref.width * result.ref.height <= 2048 * 2048); assert(result.ref.width < 3000); assert(result.ref.height < 2000); assert(result.ref.bytes <= 4 * 1024 * 1024); assert.deepEqual(result.dimensions, [result.ref.width, result.ref.height]); assert(result.rejected); evidence.push({ sourcePixels: 6000000, normalized: result.ref, corruptRejected: result.rejected });
  });

  await test('file chooser to preview to image-only request and reference-only reload', async () => {
    const sid = await freshSession('File selection and persistence');
    await choose([await payload('picked.png')]); await waitDraftImages(1);
    await composer().getByRole('button', { name: '预览图片 picked.png', exact: true }).click();
    await page.getByRole('dialog').waitFor(); assert.equal(await page.getByRole('dialog').locator('img').evaluate(image => image.naturalWidth), 320);
    await page.screenshot({ path: path.join(artifacts, 'image-preview.png') }); await page.keyboard.press('Escape'); assert.equal(await page.getByRole('dialog').count(), 0);
    const before = await requestCount(); await page.getByRole('button', { name: '发送消息', exact: true }).click(); await waitRequests(before + 1); await waitIdle(); await waitDraftImages(0);
    const result = await page.evaluate(async sid => { await window.fixture.flushChatStorage(); const session = window.fixture.chat.getState().sessions.find(item => item.id === sid); const raw = await window.fixture.idbStorage.getItem('eaicoding-chat-session:' + sid); return { session, raw, request: window.fixture.control.requests.at(-1) }; }, sid);
    const user = result.session.messages.find(message => message.role === 'user'); assert.equal(user.content, ''); assertReference(user.images[0]); assert.equal(imageUrls(result.request.body).length, 1); assert.match(imageUrls(result.request.body)[0], /^data:image\/(png|webp);base64,/); assert(!result.raw.includes('data:image')); assert(!result.raw.includes('base64')); assert(!Object.hasOwn(user.images[0], 'data'));
    await page.reload(); await page.waitForFunction(() => Boolean(window.fixture)); await page.locator('.user-message-content .chat-image-thumbnail img').waitFor(); await page.locator('.user-message-content').getByRole('button', { name: '预览图片 picked.png', exact: true }).click(); await page.getByRole('dialog').waitFor(); await page.getByRole('button', { name: '关闭图片预览', exact: true }).click(); evidence.push({ imageOnlyRequestParts: imageUrls(result.request.body).length, persistedSessionBytes: result.raw.length, storedImageBytes: user.images[0].bytes, reloadRestored: true });
  });

  await test('actual Chromium clipboard paste and DOM image drop preserve text', async () => {
    await freshSession('Clipboard and drop'); await editor().fill('粘贴前的文字');
    await pasteImage(await payload('clipboard.png', 'image/png', 240, 160)); await waitDraftImages(1); const pastedName = await draftImages().getAttribute('alt'); assert(pastedName); assert.equal(await editor().inputValue(), '粘贴前的文字');
    await dropImage(await payload('dropped.jpg', 'image/jpeg', 300, 200, '#d47917')); await waitDraftImages(2); assert.equal(await editor().inputValue(), '粘贴前的文字');
    await composer().getByRole('button', { name: '移除图片 ' + pastedName, exact: true }).click(); await waitDraftImages(1); assert.equal(await draftImages().getAttribute('alt'), 'dropped.jpg');
  });

  await test('native file picker separates Windows image paths from ordinary modules', async () => {
    const sid = await freshSession('Native file paths'); const input = await payload('native.png', 'image/png', 180, 120);
    await page.evaluate(input => { const nativePath = 'D:\\fixture\\native.png'; window.fixture.control.nativeFiles[nativePath] = Array.from(Uint8Array.from(atob(input.base64), value => value.charCodeAt(0))); window.fixture.control.dialogPaths = [nativePath, 'D:\\fixture\\module.ec']; }, input);
    await page.getByRole('button', { name: '添加与快捷操作', exact: true }).click(); await page.getByRole('menuitem').filter({ hasText: '添加文件' }).click(); await waitDraftImages(1); assert.equal(await draftImages().getAttribute('alt'), 'native.png'); assert.equal(await composer().locator('.harness-file-chip').count(), 1);
    const before = await requestCount(); await page.getByRole('button', { name: '发送消息', exact: true }).click(); await waitRequests(before + 1); await waitIdle();
    const user = await page.evaluate(sid => window.fixture.chat.getState().sessions.find(item => item.id === sid).messages.find(message => message.role === 'user'), sid); assert(user.content.includes('module.ec')); assert(!user.content.includes('native.png')); assert.equal(user.images[0].name, 'native.png');
  });

  await test('text-only model refuses images before acceptance and preserves the draft', async () => {
    const sid = await freshSession('Text model refusal'); await choose([await payload('retained.png')]); await waitDraftImages(1); await editor().fill('请保留这份图片草稿'); await page.evaluate(() => window.fixture.setModel('text-fixture'));
    const before = await requestCount(); await page.getByRole('button', { name: '发送消息', exact: true }).click(); await page.getByText('当前模型未声明支持图片输入', { exact: false }).last().waitFor(); await waitIdle();
    assert.equal(await requestCount(), before); assert.equal(await editor().inputValue(), '请保留这份图片草稿'); assert.equal(await draftImages().count(), 1); assert.equal(await page.evaluate(sid => window.fixture.chat.getState().sessions.find(item => item.id === sid).messages.length, sid), 0);
    await page.screenshot({ path: path.join(artifacts, 'text-model-retains-draft.png') }); await page.evaluate(() => window.fixture.setModel('vision-fixture')); await page.getByRole('button', { name: '发送消息', exact: true }).click(); await waitRequests(before + 1); await waitIdle(); assert.equal(await editor().inputValue(), ''); await waitDraftImages(0);
  });

  await test('pending import blocks sending and remains attached to its originating session', async () => {
    const sid = await freshSession('Import owner'); await editor().fill('原会话草稿'); await page.evaluate(() => window.fixture.holdBitmap()); const file = await payload('deferred.png', 'image/png', 140, 90); await choose([file]);
    await page.waitForFunction(() => document.querySelector('[data-composer-card]').getAttribute('aria-busy') === 'true'); assert.equal(await page.getByRole('button', { name: '发送消息', exact: true }).isDisabled(), true); const before = await requestCount(); await editor().press('Enter'); assert.equal(await requestCount(), before);
    const sibling = await page.evaluate(() => window.fixture.chat.getState().createSession('Sibling during import')); await page.waitForFunction(() => document.querySelector('[aria-label="消息输入框"]').value === ''); await editor().fill('另一会话草稿'); await page.evaluate(() => window.fixture.releaseBitmap());
    await page.waitForFunction(() => document.querySelector('[data-composer-card]').getAttribute('aria-busy') === 'false'); assert.equal(await draftImages().count(), 0); assert.equal(await editor().inputValue(), '另一会话草稿');
    await page.evaluate(sid => window.fixture.chat.getState().setActiveSession(sid), sid); await waitDraftImages(1); assert.equal(await editor().inputValue(), '原会话草稿'); assert.equal(await draftImages().getAttribute('alt'), 'deferred.png'); await page.evaluate(sibling => window.fixture.chat.getState().setActiveSession(sibling), sibling); assert.equal(await editor().inputValue(), '另一会话草稿');
  });

  await test('failed import keeps existing text and images and stops the remaining batch', async () => {
    await freshSession('Failed import'); await choose([await payload('kept.png')]); await waitDraftImages(1); await editor().fill('导入失败时保留'); const following = await payload('never-imported.png', 'image/png', 70, 50);
    await page.evaluate(() => { const original = window.createImageBitmap; window.fixture.control.decodeCalls = 0; window.createImageBitmap = (...args) => { window.fixture.control.decodeCalls++; return original(...args); }; window.fixture.restoreBitmap = () => { window.createImageBitmap = original; }; });
    await choose([{ name: 'broken.png', mimeType: 'image/png', base64: Buffer.from('invalid-image').toString('base64') }, following]); await page.getByText('添加图片失败', { exact: false }).last().waitFor(); await waitDraftImages(1); assert.equal(await editor().inputValue(), '导入失败时保留'); assert.equal(await draftImages().getAttribute('alt'), 'kept.png');
    const decodeCalls = await page.evaluate(async () => { await new Promise(requestAnimationFrame); window.fixture.restoreBitmap(); return window.fixture.control.decodeCalls; }); assert.equal(decodeCalls, 0, 'A rejected first file must not decode later queued files');
  });

  await test('queued image thumbnails and steering retain references into the next real request', async () => {
    const sid = await freshSession('Queue and steer'); await choose([await payload('first.png', 'image/png', 200, 140)]); await waitDraftImages(1); await editor().fill('第一张图片'); await page.evaluate(() => { window.fixture.control.hold = true; }); const before = await requestCount(); await page.getByRole('button', { name: '发送消息', exact: true }).click(); await waitRequests(before + 1);
    await dropImage(await payload('queued.png', 'image/png', 210, 150, '#7050b3')); await waitDraftImages(1); await editor().fill('排队的图片'); await page.getByRole('button', { name: '排队发送', exact: true }).click(); await page.locator('[data-queue-dock] .chat-image-thumbnail img').waitFor(); await waitDraftImages(0); assert.equal(await requestCount(), before + 1);
    await page.getByRole('button', { name: '插话发送排队消息', exact: true }).click(); await page.waitForFunction(() => !document.querySelector('[data-queue-dock]')); const users = await page.evaluate(sid => window.fixture.chat.getState().sessions.find(item => item.id === sid).messages.filter(message => message.role === 'user'), sid); assert.equal(users.length, 2); for (const user of users) assertReference(user.images[0]);
    await page.evaluate(() => window.fixture.release()); await waitRequests(before + 2); await waitIdle(); const next = await page.evaluate(() => window.fixture.control.requests.at(-1)); assert.equal(imageUrls(next.body).length, 2); await page.evaluate(() => window.fixture.flushChatStorage());
  });

  const historyState = await page.evaluate(async () => ({ roots: await window.fixture.history.invoke('session_history_roots'), commands: window.fixture.control.commands }));
  assert.equal(historyState.roots.complete, true); assert(historyState.roots.sessions.some(session => session.messages.some(message => message.images?.length)), 'History roots retain image-bearing pre/post sessions');
  for (const command of ['session_history_pending_restores', 'session_history_checkpoint', 'session_history_seal']) assert(historyState.commands.includes(command), 'Production ChatView must exercise ' + command);
  assert.deepEqual(pageErrors, [], 'No unhandled browser errors'); assert.deepEqual(externalRequests, [], 'No real model or external network requests');
  console.log('PASS ' + passed + ' browser image cases; zero external requests and zero page errors');
} catch (error) {
  process.exitCode = 1; evidence.push({ status: 'fail', error: error.stack ?? String(error), pageErrors, externalRequests }); console.error(error.stack ?? error);
  if (page && !page.isClosed()) { await page.screenshot({ path: path.join(artifacts, 'failure.png') }).catch(() => {}); await writeFile(path.join(artifacts, 'failure.html'), await page.content().catch(() => ''), 'utf8'); }
} finally {
  if (context) await context.close();
  if (server?.listening) await new Promise((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); });
  for (const [key, value] of Object.entries(environment)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  await writeFile(path.join(artifacts, 'evidence.json'), JSON.stringify({ passed, pageErrors, externalRequests, evidence }, null, 2), 'utf8');
  assert.equal(path.dirname(temp), projectTmp); assert(path.basename(temp).startsWith('image-input-ui-')); await rm(temp, { recursive: true, force: true });
  console.log('Browser evidence: ' + path.join(artifacts, 'evidence.json'));
}
