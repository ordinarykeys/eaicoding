import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

// Run with node scripts/test-model-providers-ui.mjs. Native IPC and all HTTP responses are mocked.
// Mount the production ModelSettings entry, including the official account editor, with real IndexedDB.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tauriConfig = JSON.parse(await readFile(path.join(root, 'src-tauri/tauri.conf.json'), 'utf8'));
const csp = Object.entries(tauriConfig.app.security.csp).map(([directive, value]) => `${directive} ${value}`).join('; ');
const projectTmp = path.join(root, '.tmp');
await mkdir(projectTmp, { recursive: true });
const temp = await mkdtemp(path.join(projectTmp, 'model-providers-ui-'));
const artifacts = path.join(projectTmp, 'model-providers-ui-evidence', path.basename(temp));
await mkdir(artifacts, { recursive: true });
const environment = Object.fromEntries(['TMP', 'TEMP', 'TMPDIR', 'XDG_CACHE_HOME'].map(key => [key, process.env[key]]));
for (const key of Object.keys(environment)) process.env[key] = temp;
const origin = 'http://127.0.0.1:19749'; // Fulfilled in memory; no server is started.
let context, page;
const evidence = [], pageErrors = [], externalRequests = [];
const backoff = { initialDelayMs: 25, maxDelayMs: 250, jitterRatio: 0.2 };
const entry = [
  "import React from 'react';",
  "import { createRoot } from 'react-dom/client';",
  "import { mockIPC } from '@tauri-apps/api/mocks';",
  "import './src/styles/harness.css';",
  "import './src/styles/settings.css';",
  "const control = { calls: [], failSave: false, holdDiscovery: false, releaseDiscovery: null };",
  "mockIPC(async (command, args) => {",
  "  control.calls.push({ command, args: structuredClone(args) });",
  "  if (command === 'model_provider_status') return {};",
  "  if (command === 'deepseek_account_status') return { signedIn: true };",
  "  if (command === 'model_provider_save' && control.failSave) throw new Error('Offline save failure');",
  "  if (command === 'encrypt_secret') return 'encrypted-fixture';",
  "  if (command === 'model_runtime_run') { if (args.input.operation !== 'discover') throw new Error('Unexpected model request'); if (control.holdDiscovery) { control.holdDiscovery = false; await new Promise(resolve => { control.releaseDiscovery = resolve; }); } return [{ id: 'discovered-native-model', name: 'Discovered native model', contextWindow: 32000, maxTokens: 4000 }]; }",
  "  if (command === 'llm_proxy_request' || command === 'llm_proxy_stream') throw new Error('Unexpected model request');",
  "  return null;",
  "}, { shouldMockEvents: true });",
  "const { useSettingsStore: settings, DEFAULT_PROVIDER_PROFILE } = await import('./src/stores/settings');",
  "const { useDeepSeekAccount: account } = await import('./src/stores/deepseek-account');",
  "const { ModelSettings } = await import('./src/components/model-settings');",
  "await settings.persist.rehydrate();",
  "if (!localStorage.getItem('retry-ui-seeded')) {",
  "  const models = [{ id: 'offline-model', name: 'Offline model', ownedBy: null, contextWindow: 128000, maxTokens: 4096 }];",
  "  const official = { ...DEFAULT_PROVIDER_PROFILE, id: 'official', apiKeyEncrypted: '' };",
  "  const custom = { id: 'custom', authMode: 'api-key', custom: true, provider: 'offline', name: '自定义离线', protocol: 'openai-chat-completions', baseUrl: 'https://model.invalid/v1', apiKeyEncrypted: '', model: models[0].id, models, maxTokens: 4096, temperature: 0.2 };",
  "  const native = { ...custom, id: 'native', custom: false, provider: 'anthropic', name: 'Anthropic', protocol: 'pi-ai', baseUrl: 'https://api.anthropic.com', retryPolicy: { mode: 'normal', maxRetries: 2, backoff: { initialDelayMs: 25, maxDelayMs: 250, jitterRatio: 0.2 } } };",
  "  await settings.setState({ profiles: [official, custom, native], activeProfileId: official.id, modelCatalogs: {}, easyLanguageRoot: '' });",
  "  localStorage.setItem('retry-ui-seeded', '1');",
  "}",
  "account.setState(state => ({ ready: true, view: { ...state.view, signedIn: false } }));",
  "window.fixture = { settings, control };",
  "createRoot(document.getElementById('root')).render(<div className='settings-dialog' style={{ position: 'static', transform: 'none', overflow: 'visible', width: '100%', maxWidth: 800, height: 'auto', margin: '0 auto', padding: 24 }}><ModelSettings /></div>);",
].join('\n');

async function test(name, run) {
  const started = Date.now();
  await run();
  evidence.push({ name, status: 'pass', elapsedMs: Date.now() - started });
  console.log('PASS ' + name);
}
const region = () => page.getByRole('region', { name: '模型设置', exact: true });
const row = name => region().locator('li').filter({ hasText: name });
const policy = scope => scope.getByRole('combobox', { name: '错误重试策略', exact: true });
const retries = scope => scope.getByRole('spinbutton', { name: '最大重试次数', exact: true });
const official = () => page.locator('#deepseek-editor');
const profile = id => page.evaluate(id => window.fixture.settings.getState().profiles.find(item => item.id === id), id);
const saveCount = () => page.evaluate(() => window.fixture.control.calls.filter(item => item.command === 'model_provider_save').length);
async function edit(name) { await region().getByRole('button', { name: '编辑 ' + name, exact: true }).click(); }
async function saved(id, mode) {
  await page.waitForFunction(({ id, mode }) => window.fixture.settings.getState().profiles.find(item => item.id === id)?.retryPolicy?.mode === mode, { id, mode });
}
async function submit(scope) {
  await scope.getByRole('button', { name: '保存', exact: true }).click();
  await scope.getByRole('button', { name: '保存', exact: true }).waitFor({ state: 'hidden' });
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
  const built = await build({ absWorkingDir: root, bundle: true, platform: 'browser', format: 'esm', target: 'es2022', write: false, logLevel: 'error', tsconfig: path.join(root, 'tsconfig.json'), outfile: path.join(temp, 'fixture.js'), stdin: { resolveDir: root, sourcefile: 'model-providers-ui-fixture.tsx', loader: 'tsx', contents: entry } });
  const script = built.outputFiles.find(file => file.path.endsWith('.js')).text;
  const style = ':root{--background:#fff;--foreground:#222;--card:#fff;--secondary:#f4f4f4;--border:#ddd;--muted-foreground:#666;--primary:#176cbd;--primary-foreground:#fff;--input:#ccc;--accent:#eee;--destructive:#c03030;--font-sans:Arial,sans-serif}*{box-sizing:border-box}body{margin:0;font:14px Arial,sans-serif}button,input,select{font:inherit}.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border-width:0}[hidden]{display:none!important}' + built.outputFiles.find(file => file.path.endsWith('.css')).text;
  context = await chromium.launchPersistentContext(path.join(temp, 'profile'), { headless: true, ...(process.env.EAICODING_BROWSER_CHANNEL ? { channel: process.env.EAICODING_BROWSER_CHANNEL } : {}), viewport: { width: 1000, height: 1100 }, serviceWorkers: 'block', env: { ...process.env }, args: ['--disable-background-networking', '--disable-component-update', '--no-first-run', '--no-default-browser-check', '--disk-cache-dir=' + path.join(temp, 'cache')] });
  context.setDefaultTimeout(10000);
  await context.route('**/*', route => {
    const url = route.request().url();
    if (url === origin + '/') return route.fulfill({ contentType: 'text/html', headers: { 'content-security-policy': csp }, body: '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>Provider retry settings browser test</title><link rel="stylesheet" href="/fixture.css"><div id="root"></div><script type="module" src="/fixture.js"></script></html>' });
    if (url === origin + '/fixture.js') return route.fulfill({ contentType: 'text/javascript', body: script });
    if (url === origin + '/fixture.css') return route.fulfill({ contentType: 'text/css', body: style });
    if (url === origin + '/favicon.ico') return route.fulfill({ status: 204 });
    externalRequests.push(url); return route.abort();
  });
  page = await context.newPage(); page.on('pageerror', error => pageErrors.push(error.message));
  await page.goto(origin); await region().waitFor();
  console.log('Chromium ' + context.browser().version() + '; production ModelSettings; all responses fulfilled in memory');

  await test('official account entry exposes default, reset, validation, apply and clearing overrides', async () => {
    await region().getByRole('button', { name: '登录', exact: true }).waitFor();
    await edit('DeepSeek 账号');
    assert.equal(await policy(official()).inputValue(), 'default');
    assert.equal(await retries(official()).count(), 0);
    assert.equal(await official().getByRole('radio', { checked: true }).count(), 1, 'default model selection stays available');
    assert.equal(await official().getByRole('button', { name: '应用', exact: true }).isEnabled(), false);
    await policy(official()).selectOption('always');
    await official().getByText('所有模型请求错误都会持续重试，直到成功或点击停止。', { exact: false }).waitFor();
    assert.equal((await profile('official')).retryPolicy, undefined, 'editing is local until apply');
    await official().getByRole('button', { name: '重置', exact: true }).click();
    assert.equal(await policy(official()).inputValue(), 'default');
    assert.equal(await official().getByRole('button', { name: '应用', exact: true }).isEnabled(), false);
    await policy(official()).selectOption('normal'); assert.equal(await retries(official()).inputValue(), '5');
    await retries(official()).fill('-1'); await official().getByRole('button', { name: '应用', exact: true }).click();
    await official().getByRole('alert').filter({ hasText: '最大重试次数' }).waitFor();
    assert.equal((await profile('official')).retryPolicy, undefined);
    await retries(official()).fill(''); await official().getByRole('button', { name: '应用', exact: true }).click();
    await official().getByRole('alert').filter({ hasText: '最大重试次数' }).waitFor();
    await retries(official()).fill('0'); await official().getByRole('button', { name: '应用', exact: true }).click();
    await saved('official', 'normal'); assert.deepEqual((await profile('official')).retryPolicy, { mode: 'normal', maxRetries: 0 });
    await official().getByRole('button', { name: '应用', exact: true }).waitFor({ state: 'visible' });
    await policy(official()).selectOption('always'); await official().getByRole('button', { name: '应用', exact: true }).click();
    await saved('official', 'always'); assert.deepEqual((await profile('official')).retryPolicy, { mode: 'always' });
    await policy(official()).selectOption('default'); await official().getByRole('button', { name: '应用', exact: true }).click();
    await saved('official', undefined);
    assert.equal((await profile('official')).retryPolicy, undefined);
    await edit('DeepSeek 账号'); await edit('DeepSeek 账号'); assert.equal(await policy(official()).inputValue(), 'default');
    await policy(official()).selectOption('always'); await official().getByRole('button', { name: '应用', exact: true }).click(); await saved('official', 'always');
    const wideGeometry = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, viewport: innerWidth }));
    assert(wideGeometry.scrollWidth <= wideGeometry.viewport, JSON.stringify(wideGeometry));
    await page.screenshot({ path: path.join(artifacts, 'official-retry-settings.png'), fullPage: true });
    await edit('DeepSeek 账号');
  });

  await test('custom provider drafts cancel, reject invalid counts and survive save failures', async () => {
    await edit('自定义离线'); const custom = row('自定义离线');
    assert.equal(await policy(custom).inputValue(), 'default');
    await policy(custom).selectOption('normal'); await retries(custom).fill('7');
    await custom.getByRole('button', { name: '取消', exact: true }).click();
    assert.equal((await profile('custom')).retryPolicy, undefined);
    await edit('自定义离线'); assert.equal(await policy(custom).inputValue(), 'default');
    await policy(custom).selectOption('normal'); await retries(custom).fill('1.5'); const before = await saveCount();
    await custom.getByRole('button', { name: '保存', exact: true }).click(); await custom.getByRole('alert').filter({ hasText: '最大重试次数' }).waitFor();
    assert.equal(await saveCount(), before, 'invalid drafts never reach native save');
    await policy(custom).selectOption('always'); assert.equal(await retries(custom).count(), 0); await submit(custom);
    assert.deepEqual((await profile('custom')).retryPolicy, { mode: 'always' });
    await edit('自定义离线'); await policy(custom).selectOption('default'); await submit(custom); assert.equal((await profile('custom')).retryPolicy, undefined);
    await edit('自定义离线'); await policy(custom).selectOption('normal'); await retries(custom).fill('3');
    await page.evaluate(() => { window.fixture.control.failSave = true; });
    await custom.getByRole('button', { name: '保存', exact: true }).click(); await custom.getByRole('alert').filter({ hasText: 'Offline save failure' }).waitFor();
    assert.equal((await profile('custom')).retryPolicy, undefined); assert.equal(await retries(custom).inputValue(), '3');
    await page.evaluate(() => { window.fixture.control.failSave = false; }); await submit(custom);
    assert.deepEqual((await profile('custom')).retryPolicy, { mode: 'normal', maxRetries: 3 });
  });

  await test('native SDK editor preserves backoff and hides normal limits in always mode', async () => {
    await edit('Anthropic'); const native = row('Anthropic');
    assert.equal(await policy(native).inputValue(), 'normal'); assert.equal(await retries(native).inputValue(), '2');
    await retries(native).fill('8'); await submit(native);
    assert.deepEqual((await profile('native')).retryPolicy, { mode: 'normal', maxRetries: 8, backoff });
    await edit('Anthropic'); await policy(native).selectOption('always'); assert.equal(await retries(native).count(), 0);
    await submit(native); assert.deepEqual((await profile('native')).retryPolicy, { mode: 'always', backoff });
  });

  await test('native discovery keeps the editor busy until the delayed request settles', async () => {
    await edit('Anthropic'); const native = row('Anthropic');
    await native.getByText('自定义设置', { exact: true }).click();
    await page.evaluate(() => { window.fixture.control.holdDiscovery = true; });
    const discovery = native.getByRole('button', { name: '获取模型列表', exact: true });
    await discovery.click();
    await page.waitForFunction(() => window.fixture.control.releaseDiscovery !== null);
    assert.equal(await discovery.isDisabled(), true);
    assert.equal(await native.getByRole('textbox', { name: '模型 ID 1', exact: true }).isDisabled(), true);
    assert.equal(await native.getByRole('button', { name: '取消', exact: true }).isDisabled(), true);
    await page.evaluate(() => { window.fixture.control.releaseDiscovery(); window.fixture.control.releaseDiscovery = null; });
    const candidates = page.getByRole('dialog', { name: '选择要添加的模型', exact: true });
    await candidates.waitFor();
    await candidates.getByText('Discovered native model', { exact: false }).waitFor();
    const operations = await page.evaluate(() => window.fixture.control.calls
      .filter(item => item.command === 'model_runtime_run')
      .map(item => item.args.input.operation));
    assert.deepEqual(operations, ['discover']);
    await candidates.getByRole('button', { name: '关闭模型列表', exact: true }).click();
    await native.getByRole('button', { name: '取消', exact: true }).click();
  });

  await test('new provider tabs preserve independent drafts and save the selected custom policy', async () => {
    await region().getByRole('button', { name: '添加模型提供商', exact: true }).click();
    await region().getByRole('combobox', { name: '提供商', exact: true }).selectOption('openai');
    await policy(region()).selectOption('normal'); await retries(region()).fill('6');
    await region().getByRole('tab', { name: '自定义模型 API', exact: true }).click();
    assert.equal(await policy(region()).inputValue(), 'default'); await policy(region()).selectOption('normal'); await retries(region()).fill('4');
    await region().getByRole('textbox', { name: '提供商标识', exact: true }).fill('offline-added');
    await region().getByRole('textbox', { name: '显示名称', exact: true }).fill('新增离线');
    await region().getByRole('textbox', { name: 'API 地址', exact: true }).fill('https://added.invalid/v1');
    await region().getByRole('button', { name: '添加模型', exact: true }).click();
    await region().getByRole('textbox', { name: '模型 ID 1', exact: true }).fill('offline-added-model');
    await region().getByRole('tab', { name: '第三方模型提供商', exact: true }).click();
    assert.equal(await retries(region()).inputValue(), '6');
    await region().getByRole('tab', { name: '自定义模型 API', exact: true }).click(); assert.equal(await retries(region()).inputValue(), '4');
    await region().getByRole('button', { name: '保存', exact: true }).click();
    await region().getByRole('button', { name: '编辑 新增离线', exact: true }).waitFor();
    const added = await page.evaluate(() => window.fixture.settings.getState().profiles.find(item => item.provider === 'offline-added'));
    assert.deepEqual(added.retryPolicy, { mode: 'normal', maxRetries: 4 });
  });

  await test('real IndexedDB reload retains all provider policies and narrow controls fit', async () => {
    const persisted = await page.evaluate(async () => (await window.fixture.settings.persist.getOptions().storage.getItem('eaicoding-settings')).state.profiles);
    assert.deepEqual(persisted.find(item => item.id === 'official').retryPolicy, { mode: 'always' });
    assert.deepEqual(persisted.find(item => item.id === 'custom').retryPolicy, { mode: 'normal', maxRetries: 3 });
    assert.deepEqual(persisted.find(item => item.id === 'native').retryPolicy, { mode: 'always', backoff });
    await page.reload(); await region().waitFor();
    await edit('DeepSeek 账号'); assert.equal(await policy(official()).inputValue(), 'always');
    await page.setViewportSize({ width: 390, height: 844 });
    const officialGeometry = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, viewport: innerWidth }));
    assert(officialGeometry.scrollWidth <= officialGeometry.viewport, JSON.stringify(officialGeometry));
    await page.screenshot({ path: path.join(artifacts, 'official-retry-settings-narrow.png'), fullPage: true });
    await edit('DeepSeek 账号');
    await edit('Anthropic'); const native = row('Anthropic'); assert.equal(await policy(native).inputValue(), 'always');
    const overflow = await native.getByRole('group', { name: '错误重试设置', exact: true }).evaluate(element => ({ clientWidth: element.clientWidth, scrollWidth: element.scrollWidth }));
    assert(overflow.scrollWidth <= overflow.clientWidth + 1, JSON.stringify(overflow));
    await page.screenshot({ path: path.join(artifacts, 'native-retry-settings-narrow.png'), fullPage: true });
    assert.deepEqual(pageErrors, []); assert.deepEqual(externalRequests, []);
    assert.equal(await page.evaluate(() => window.fixture.control.calls.some(item => ['llm_proxy_request', 'llm_proxy_stream'].includes(item.command))), false);
  });
  await writeFile(path.join(artifacts, 'evidence.json'), JSON.stringify({ passed: evidence.length, browser: context.browser().version(), pageErrors, externalRequests, evidence }, null, 2));
  console.log('Model provider UI: ' + evidence.length + ' passed; evidence: ' + artifacts);
} catch (error) {
  if (page) await page.screenshot({ path: path.join(artifacts, 'failure.png'), fullPage: true }).catch(() => {});
  await writeFile(path.join(artifacts, 'failure.json'), JSON.stringify({ error: String(error.stack ?? error), pageErrors, externalRequests, evidence }, null, 2));
  throw error;
} finally {
  await context?.close();
  for (const [key, value] of Object.entries(environment)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  if (path.dirname(temp) !== path.resolve(projectTmp) || !path.basename(temp).startsWith('model-providers-ui-')) throw new Error('Unexpected browser fixture cleanup path');
  await rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
