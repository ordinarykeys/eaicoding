import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

// Real Chromium + production AgentSettings. All native IPC and page requests stay in memory.
// Run: node scripts/test-extensions-ui.mjs (no HTTP server, external service or model required).
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tauriConfig = JSON.parse(await readFile(path.join(root, 'src-tauri/tauri.conf.json'), 'utf8'));
const csp = Object.entries(tauriConfig.app.security.csp).map(([directive, value]) => `${directive} ${value}`).join('; ');
const projectTmp = path.join(root, '.tmp');
await mkdir(projectTmp, { recursive: true });
const temp = await mkdtemp(path.join(projectTmp, 'extensions-ui-'));
const artifacts = path.join(projectTmp, 'extensions-ui-evidence', path.basename(temp));
await mkdir(artifacts, { recursive: true });
const environment = Object.fromEntries(['TMP', 'TEMP', 'TMPDIR', 'XDG_CACHE_HOME'].map(key => [key, process.env[key]]));
for (const key of Object.keys(environment)) process.env[key] = temp;
const origin = 'http://127.0.0.1:19759';
const storageDirectory = 'C:/Users/fixture/AppData/Roaming/eaicoding/extensions';
const workspaceName = 'workspace-architecture-review-with-a-very-long-skill-name';
const source = (name, description) => ['---', 'name: ' + name, 'description: ' + description, '---', '# ' + name, 'Read the relevant project files before making changes.'].join('\n');
const seed = {
  config: { skillDirectories: [storageDirectory + '/skills'], disabledSkills: ['disabled-skill'], removedSkills: [], additionalRoots: ['D:/legacy/read-root'], commandsEnabled: false, allowedExecutables: ['git', 'node'], idleTimeoutSeconds: 600, mcpServers: [{ id: 'existing', name: '已有服务', enabled: true, transport: 'http', command: '', args: [], env: {}, url: 'https://offline.invalid/mcp', headers: {}, allowedTools: [], readOnlyTools: [] }] },
  skills: [
    { name: 'code-review', description: '审阅代码变更并检查正确性、可维护性与测试覆盖。', path: storageDirectory + '/skills/code-review/SKILL.md', directory: storageDirectory + '/skills/code-review', enabled: true, managed: true },
    { name: 'disabled-skill', description: '保留在列表中的停用技能，可随时重新启用。', path: storageDirectory + '/skills/disabled-skill/SKILL.md', directory: storageDirectory + '/skills/disabled-skill', enabled: false, managed: true },
    { name: workspaceName, description: '从工作区发现的架构技能；长名称和详细路径也应完整可读。', path: 'D:/工作区/' + '包含很多参考资料的项目目录/'.repeat(8) + '.agents/skills/' + workspaceName + '/SKILL.md', directory: 'D:/工作区/.agents/skills/' + workspaceName, enabled: true, managed: false },
  ],
  contents: { 'code-review': source('code-review', '审阅代码'), 'disabled-skill': source('disabled-skill', '停用技能'), [workspaceName]: source(workspaceName, '工作区架构') },
};
const mcpJson = JSON.stringify({ mcpServers: { '离线导入': { command: 'node', args: ['./server.mjs'], env: { FIXTURE_KEY: 'fixture-only' } } } }, null, 2);
const entry = [
  "import React, { useState } from 'react';",
  "import { createRoot } from 'react-dom/client';",
  "import { mockIPC } from '@tauri-apps/api/mocks';",
  "import './src/styles/harness.css';",
  "import './src/styles/settings.css';",
  "import './src/styles/account.css';",
  'const seed = ' + JSON.stringify(seed) + ';',
  'const storageDirectory = ' + JSON.stringify(storageDirectory) + ';',
  'const mcpJson = ' + JSON.stringify(mcpJson) + ';',
  "let data = JSON.parse(localStorage.getItem('extensions-ui-state') || 'null') || seed;",
  'const control = { calls: [], dialogPaths: [], failAction: null, scanErrors: [], holdAction: null, release: null, nextWorkspaceSkills: null };',
  "const persist = () => localStorage.setItem('extensions-ui-state', JSON.stringify(data));",
  "const inventory = workspaceRoot => ({ skills: workspaceRoot === '/fixture/next-workspace' && control.nextWorkspaceSkills ? control.nextWorkspaceSkills : data.skills, errors: control.scanErrors, storageDirectory });",
  'const reply = result => structuredClone({ result, config: data.config });',
  'mockIPC(async (command, args) => {',
  '  control.calls.push({ command, args: structuredClone(args) });',
  "  if (command === 'default_workspace') return '/fixture/default-workspace';",
  "  if (command === 'plugin:dialog|open') return control.dialogPaths.shift() ?? null;",
  "  if (command === 'agent_runtime_settings') return structuredClone(data.config);",
  "  if (command === 'agent_runtime_save_settings') { data.config = structuredClone(args.config); persist(); return structuredClone(data.config); }",
  "  if (command === 'agent_extensions_manage') {",
  '    const input = args.input;',
  "    if (input.action === control.failAction) throw new Error('离线操作失败：' + input.action);",
  "    if (input.action === 'skills.list') { const result = reply(inventory(input.workspaceRoot)); if (input.action === control.holdAction) { control.holdAction = null; await new Promise(resolve => { control.release = resolve; }); } return result; }",
  '    if (input.action === control.holdAction) { control.holdAction = null; await new Promise(resolve => { control.release = resolve; }); }',
  "    if (input.action === 'skills.toggle') { data.skills = data.skills.map(skill => skill.name === input.name ? { ...skill, enabled: input.enabled } : skill); data.config.disabledSkills = data.skills.filter(skill => !skill.enabled).map(skill => skill.name); }",
  "    else if (input.action === 'skills.read') return reply({ skill: data.skills.find(skill => skill.name === input.name), content: data.contents[input.name] });",
  "    else if (input.action === 'skills.save') { data.contents[input.name] = input.content; const description = input.content.match(/description: (.*)/)?.[1] || ''; data.skills = data.skills.map(skill => skill.name === input.name ? { ...skill, description, managed: true, directory: storageDirectory + '/skills/' + skill.name, path: storageDirectory + '/skills/' + skill.name + '/SKILL.md' } : skill); }",
  "    else if (input.action === 'skills.remove') { data.skills = data.skills.filter(skill => skill.name !== input.name); data.config.removedSkills = [...new Set([...data.config.removedSkills, input.name])]; }",
  "    else if (input.action === 'skills.import') { const name = input.path.endsWith('SKILL.md') ? 'imported-file' : 'imported-directory'; const directory = storageDirectory + '/skills/' + name; data.skills = [...data.skills.filter(skill => skill.name !== name), { name, description: '从原始文件导入的技能副本。', path: directory + '/SKILL.md', directory, enabled: true, managed: true }]; data.contents[name] = '# Imported skill'; data.config.removedSkills = data.config.removedSkills.filter(item => item !== name); }",
  "    else if (input.action === 'mcp.readSource') return reply({ content: mcpJson, path: input.path });",
  "    else if (input.action === 'mcp.import') { data.config.mcpServers = structuredClone(input.servers); persist(); return reply({ storageDirectory, warnings: [{ id: 'imported', name: '离线导入', message: '请确认本机 node 运行环境可用。' }] }); }",
  "    else throw new Error('Unexpected management action: ' + input.action);",
  '    persist(); return reply(inventory());',
  '  }',
  "  if (command === 'agent_runtime_request' || command === 'model_runtime_run' || command === 'llm_proxy_request' || command === 'llm_proxy_stream') throw new Error('Unexpected runtime/model request');",
  '  return null;',
  '}, { shouldMockEvents: true });',
  "const { useChatStore: chat } = await import('./src/stores/chat');",
  "const { default: AgentSettings } = await import('./src/components/agent-settings');",
  "chat.setState({ sessions: [{ id: 'fixture-session', workspacePath: '/fixture/workspace', messages: [], createdAt: 1, updatedAt: 1 }], activeSessionId: 'fixture-session' });",
  "const app = createRoot(document.getElementById('root'));",
  "function Fixture() { const [section, setSection] = useState('extensions'); return <main className='fixture-shell'><nav className='fixture-nav' aria-label='测试设置导航'><button onClick={() => setSection('extensions')}>扩展页</button><button onClick={() => setSection('agent')}>Agent页</button></nav><div hidden={section !== 'extensions'}><AgentSettings section='extensions' /></div><div hidden={section !== 'agent'}><AgentSettings section='agent' /></div></main>; }",
  "window.fixture = { control, snapshot: () => structuredClone(data), setWorkspace: path => chat.getState().setWorkspace('fixture-session', path), unmount: () => app.render(null), mount: () => app.render(<Fixture />) };",
  'window.fixture.mount();',
].join('\n');
let context, page;
const evidence = [], pageErrors = [], externalRequests = [], screenshots = [];
async function test(name, run) { const started = Date.now(); await run(); evidence.push({ name, status: 'pass', elapsedMs: Date.now() - started }); console.log('PASS ' + name); }
const region = () => page.getByRole('region', { name: '扩展设置', exact: true });
const skill = name => region().getByRole('article', { name: '技能 ' + name, exact: true });
const toggle = name => skill(name).getByRole('switch', { name: '启用技能 ' + name, exact: true });
const actions = action => page.evaluate(action => window.fixture.control.calls.filter(item => item.command === 'agent_extensions_manage' && item.args.input.action === action).length, action);
const saved = predicate => page.waitForFunction(predicate);
const fail = action => page.evaluate(action => { window.fixture.control.failAction = action; }, action);
async function refresh() { await region().getByRole('button', { name: '刷新技能', exact: true }).click(); await region().getByRole('button', { name: '刷新技能', exact: true }).waitFor({ state: 'visible' }); await page.waitForFunction(() => !document.querySelector('.skills-toolbar button')?.disabled); }
async function noOverflow(label) {
  const result = await page.evaluate(() => ({ viewport: innerWidth, width: document.documentElement.scrollWidth, bad: [...document.querySelectorAll('.skill-row,.skills-toolbar,.skills-search,.skill-details,.skills-error,.skill-editor-dialog,.agent-import-dialog,textarea')].filter(node => { const box = node.getBoundingClientRect(); return box.width > 1 && box.height > 1 && getComputedStyle(node).visibility !== 'hidden' && (box.left < -1 || box.right > innerWidth + 1); }).map(node => node.className || node.tagName) }));
  assert.ok(result.width <= result.viewport + 1, label + ' document overflow: ' + JSON.stringify(result)); assert.deepEqual(result.bad, [], label + ' control overflow');
}
async function screenshot(name) { const file = path.join(artifacts, name + '.png'); await page.screenshot({ path: file, fullPage: true, animations: 'disabled' }); screenshots.push(file); }

try {
  const modulePath = process.env.EAICODING_PLAYWRIGHT_MODULE;
  let playwright;
  try {
    playwright = await import(modulePath ? (modulePath.startsWith('file:') ? modulePath : pathToFileURL(path.resolve(modulePath)).href) : 'playwright');
  } catch (cause) {
    throw new Error('Playwright is required for this browser test. Install it in the project or set EAICODING_PLAYWRIGHT_MODULE to its absolute entry path.', { cause });
  }
  const { chromium } = playwright;
  const built = await build({ absWorkingDir: root, bundle: true, platform: 'browser', format: 'esm', target: 'es2022', write: false, logLevel: 'error', tsconfig: path.join(root, 'tsconfig.json'), outfile: path.join(temp, 'fixture.js'), stdin: { resolveDir: root, sourcefile: 'extensions-ui-fixture.tsx', loader: 'tsx', contents: entry } });
  const script = built.outputFiles.find(file => file.path.endsWith('.js')).text;
  const base = ':root{--background:#fff;--foreground:#24262a;--card:#fff;--secondary:#f5f6f8;--border:#e1e3e8;--muted-foreground:#656b76;--primary:#2468d7;--primary-foreground:#fff;--input:#d2d6de;--accent:#eff2f8;--destructive:#bc303a;--destructive-foreground:#fff;--font-sans:Arial,sans-serif;--dsw-alias-bg-mask-1:#0006;--dsw-alias-border-inverted:#e1e3e8;--harness-elevation-prominent:0 18px 70px #0003}*{box-sizing:border-box}body{margin:0;font:14px Arial,sans-serif;color:var(--foreground);background:var(--background)}button,input,select,textarea{font:inherit}button{cursor:pointer}button:disabled{cursor:default;opacity:.5}button{border:1px solid var(--border);padding:6px 10px;border-radius:6px;background:var(--background);color:inherit}input,textarea{min-width:0;width:100%;padding:8px;border:1px solid var(--border);border-radius:6px;background:var(--background);color:inherit}h2,h3,h4,p{margin:0}.fixture-shell{max-width:850px;margin:0 auto;padding:24px}.fixture-nav{display:flex;gap:8px;margin-bottom:20px}.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border-width:0}[hidden]{display:none!important}@media(max-width:660px){.fixture-shell{padding:18px 16px}}';
  const style = base + built.outputFiles.find(file => file.path.endsWith('.css')).text;
  const html = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"><link rel="stylesheet" href="/fixture.css"></head><body><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>';
  context = await chromium.launchPersistentContext(path.join(temp, 'profile'), { headless: true, ...(process.env.EAICODING_BROWSER_CHANNEL ? { channel: process.env.EAICODING_BROWSER_CHANNEL } : {}), viewport: { width: 1000, height: 1100 }, serviceWorkers: 'block', env: { ...process.env }, args: ['--disable-background-networking', '--disable-component-update', '--no-first-run', '--no-default-browser-check', '--disk-cache-dir=' + path.join(temp, 'cache')] });
  context.setDefaultTimeout(10000);
  await context.route('**/*', route => { const url = new URL(route.request().url()); if (url.origin !== origin) { externalRequests.push(url.href); return route.abort(); } return route.fulfill({ status: 200, headers: url.pathname === '/' ? { 'content-security-policy': csp } : {}, contentType: url.pathname.endsWith('.js') ? 'text/javascript' : url.pathname.endsWith('.css') ? 'text/css' : 'text/html', body: url.pathname.endsWith('.js') ? script : url.pathname.endsWith('.css') ? style : html }); });
  page = await context.newPage(); page.on('pageerror', error => pageErrors.push(error.message)); await page.goto(origin);

  await test('自动读取、停用技能可见、来源与独立开关、Skills 无页底保存', async () => {
    await skill('disabled-skill').waitFor(); assert.equal(await toggle('disabled-skill').getAttribute('aria-checked'), 'false'); assert.equal(await region().getByRole('button', { name: '保存设置', exact: true }).count(), 0); assert.equal(await region().locator('textarea:visible').count(), 0); assert.ok(await actions('skills.list') >= 1); assert.equal(await skill(workspaceName).getByText('工作区 / 外部目录', { exact: true }).count(), 1); assert.equal(await page.evaluate(() => window.fixture.control.calls.find(item => item.command === 'agent_extensions_manage').args.input.workspaceRoot), '/fixture/workspace'); await noOverflow('1000px initial'); await screenshot('skills-1000');
  });
  await test('开关立即持久化、失败回滚、恢复后可重试', async () => {
    await toggle('disabled-skill').click(); await saved(() => !window.fixture.snapshot().config.disabledSkills.includes('disabled-skill')); await page.waitForFunction(() => !document.querySelector('[role=switch]')?.disabled); await fail('skills.toggle'); await toggle('disabled-skill').click(); await region().getByRole('alert').filter({ hasText: '离线操作失败：skills.toggle' }).waitFor(); assert.equal(await toggle('disabled-skill').getAttribute('aria-checked'), 'true'); assert.equal(await page.evaluate(() => window.fixture.snapshot().config.disabledSkills.includes('disabled-skill')), false); await fail(null); await toggle('disabled-skill').click(); await saved(() => window.fixture.snapshot().config.disabledSkills.includes('disabled-skill')); assert.equal(await toggle('disabled-skill').getAttribute('aria-checked'), 'false');
  });
  await test('名称说明搜索、无结果与清除搜索', async () => {
    const search = region().getByRole('searchbox', { name: '搜索技能' }); await search.fill('审阅'); assert.equal(await region().getByRole('article').count(), 1); await search.fill('no-matching-skill'); await region().getByText('没有匹配的技能', { exact: true }).waitFor(); await region().getByRole('button', { name: '清除搜索', exact: true }).click(); assert.equal(await region().getByRole('article').count(), 3);
  });
  await test('原生目录与 SKILL.md 导入、取消不保存、失败后恢复', async () => {
    const before = await actions('skills.import'); await region().getByRole('button', { name: '导入技能', exact: true }).click(); await page.waitForFunction(() => !document.querySelector('.skills-toolbar button')?.disabled); assert.equal(await actions('skills.import'), before); await page.evaluate(() => window.fixture.control.dialogPaths.push('D:/source/my-skills')); await fail('skills.import'); await region().getByRole('button', { name: '导入技能', exact: true }).click(); await region().getByRole('alert').filter({ hasText: '离线操作失败：skills.import' }).waitFor(); assert.equal(await region().getByRole('article').count(), 3); await fail(null); await page.evaluate(() => window.fixture.control.dialogPaths.push('D:/source/my-skills')); await region().getByRole('button', { name: '导入技能', exact: true }).click(); await skill('imported-directory').waitFor(); await page.evaluate(() => window.fixture.control.dialogPaths.push('D:/source/single/SKILL.md')); await region().getByRole('button', { name: '从 SKILL.md 导入', exact: true }).click(); await skill('imported-file').waitFor(); const dialogs = await page.evaluate(() => window.fixture.control.calls.filter(item => item.command === 'plugin:dialog|open').map(item => item.args.options)); assert.equal(dialogs[0].directory, true); assert.deepEqual(dialogs.at(-1).filters[0].extensions, ['md']);
  });
  await test('源码读取失败恢复、取消与 ESC 未保存保护、保存失败保留修改', async () => {
    await fail('skills.read'); await skill('code-review').getByRole('button', { name: '编辑 code-review', exact: true }).click(); await region().getByRole('alert').filter({ hasText: '离线操作失败：skills.read' }).waitFor(); await fail(null); await skill('code-review').getByRole('button', { name: '编辑 code-review', exact: true }).click(); let dialog = page.getByRole('dialog', { name: '编辑 code-review', exact: true }); await dialog.waitFor(); const input = dialog.getByRole('textbox', { name: 'code-review SKILL.md 源码', exact: true }); const original = await input.inputValue(); await input.fill(original + '\nDraft to discard'); await dialog.getByRole('button', { name: '取消', exact: true }).click(); await dialog.getByText('有未保存的修改，确定放弃？', { exact: true }).waitFor(); await dialog.getByRole('button', { name: '继续编辑', exact: true }).click(); assert.equal(await input.inputValue(), original + '\nDraft to discard'); await page.keyboard.press('Escape'); await dialog.getByRole('button', { name: '放弃修改', exact: true }).click(); await dialog.waitFor({ state: 'hidden' }); assert.equal(await page.evaluate(() => window.fixture.snapshot().contents['code-review']), original); await skill('code-review').getByRole('button', { name: '编辑 code-review', exact: true }).click(); dialog = page.getByRole('dialog', { name: '编辑 code-review', exact: true }); const updated = source('code-review', '更新后的审阅说明'); await dialog.getByRole('textbox', { name: 'code-review SKILL.md 源码', exact: true }).fill(updated); await fail('skills.save'); await dialog.getByRole('button', { name: '保存修改', exact: true }).click(); await dialog.getByRole('alert').filter({ hasText: '离线操作失败：skills.save' }).waitFor(); assert.equal(await dialog.getByRole('textbox').inputValue(), updated); await fail(null); await dialog.getByRole('button', { name: '保存修改', exact: true }).click(); await dialog.waitFor({ state: 'hidden' }); await skill('code-review').getByText('更新后的审阅说明', { exact: true }).waitFor();
  });
  await test('删除二次确认、取消、失败恢复、刷新与重开不返回', async () => {
    const target = skill('imported-directory'); const before = await actions('skills.remove'); await target.getByRole('button', { name: '删除 imported-directory', exact: true }).click(); await target.getByRole('button', { name: '取消', exact: true }).click(); assert.equal(await actions('skills.remove'), before); await target.getByRole('button', { name: '删除 imported-directory', exact: true }).click(); await fail('skills.remove'); await target.getByRole('button', { name: '确认移除', exact: true }).click(); await region().getByRole('alert').filter({ hasText: '离线操作失败：skills.remove' }).waitFor(); await target.getByRole('group', { name: '删除 imported-directory 的确认' }).waitFor(); await fail(null); await target.getByRole('button', { name: '确认移除', exact: true }).click(); await target.waitFor({ state: 'hidden' }); await refresh(); assert.equal(await target.count(), 0); await page.reload(); await skill('code-review').waitFor(); assert.equal(await target.count(), 0); assert.ok(await page.evaluate(() => window.fixture.snapshot().config.removedSkills.includes('imported-directory')));
  });
  await test('忙状态阻止重复修改、刷新失败保留列表、扫描错误可恢复', async () => {
    await page.evaluate(() => { window.fixture.control.holdAction = 'skills.list'; }); await region().getByRole('button', { name: '刷新技能', exact: true }).click(); await region().getByRole('status').filter({ hasText: '正在刷新技能…' }).waitFor(); assert.equal(await toggle('code-review').isDisabled(), true); assert.equal(await region().getByRole('button', { name: '导入技能', exact: true }).isDisabled(), true); await page.evaluate(() => { window.fixture.control.release(); window.fixture.control.release = null; }); await page.waitForFunction(() => !document.querySelector('.skills-toolbar button')?.disabled); await fail('skills.list'); await refresh(); await region().getByRole('alert').filter({ hasText: '离线操作失败：skills.list' }).waitFor(); assert.equal(await region().getByRole('article').count(), 4); await fail(null); await region().getByRole('button', { name: '重新读取', exact: true }).click(); await page.waitForFunction(() => !document.querySelector('.skills-toolbar button')?.disabled); await page.evaluate(() => { window.fixture.control.scanErrors = [{ path: 'D:/missing/skills', error: '目录暂时无法读取' }]; }); await refresh(); await region().getByRole('alert').filter({ hasText: '1 个目录读取失败' }).waitFor(); assert.equal(await region().getByRole('article').count(), 4); await page.evaluate(() => { window.fixture.control.scanErrors = []; }); await refresh(); assert.equal(await region().getByRole('alert').count(), 0);
  });
  await test('Skills 响应保留 MCP 草稿、Agent 保存保留最新技能与 MCP', async () => {
    await page.getByRole('button', { name: 'Agent页', exact: true }).click(); const agent = page.getByRole('region', { name: 'Agent 设置', exact: true }); assert.equal(await agent.getByRole('textbox', { name: '额外授权目录', exact: true }).count(), 0); await agent.getByRole('spinbutton', { name: '模型空闲超时', exact: true }).fill('900'); await page.getByRole('button', { name: '扩展页', exact: true }).click(); await region().getByRole('tab', { name: 'MCP', exact: true }).click(); await region().getByRole('textbox', { name: 'MCP 服务器名称', exact: true }).fill('未保存 MCP 草稿'); await region().getByRole('tab', { name: 'Skills', exact: true }).click(); await page.waitForFunction(() => !document.querySelector('.skills-toolbar button')?.disabled); await toggle('code-review').click(); await saved(() => window.fixture.snapshot().config.disabledSkills.includes('code-review')); await region().getByRole('tab', { name: 'MCP', exact: true }).click(); assert.equal(await region().getByRole('textbox', { name: 'MCP 服务器名称', exact: true }).inputValue(), '未保存 MCP 草稿'); await region().getByRole('button', { name: '保存设置', exact: true }).click(); await saved(() => window.fixture.snapshot().config.mcpServers[0].name === '未保存 MCP 草稿'); assert.ok(await page.evaluate(() => window.fixture.snapshot().config.disabledSkills.includes('code-review'))); await page.getByRole('button', { name: 'Agent页', exact: true }).click(); assert.equal(await agent.getByRole('spinbutton', { name: '模型空闲超时', exact: true }).inputValue(), '900'); await agent.getByRole('button', { name: '保存设置', exact: true }).click(); await saved(() => window.fixture.snapshot().config.idleTimeoutSeconds === 900); assert.equal(await page.evaluate(() => window.fixture.snapshot().config.mcpServers[0].name), '未保存 MCP 草稿'); assert.ok(await page.evaluate(() => window.fixture.snapshot().config.disabledSkills.includes('code-review'))); assert.equal(await page.evaluate(() => 'additionalRoots' in window.fixture.snapshot().config), false); await page.getByRole('button', { name: '扩展页', exact: true }).click();
  });
  await test('MCP 选择 JSON、读取失败恢复、导入失败保留、成功立即持久化和警告', async () => {
    await region().getByRole('button', { name: '导入 MCP 配置', exact: true }).click(); const dialog = page.getByRole('dialog', { name: '导入 MCP 配置', exact: true }); await page.evaluate(() => window.fixture.control.dialogPaths.push('D:/source/mcp.json')); await fail('mcp.readSource'); await dialog.getByRole('button', { name: '选择 JSON 文件', exact: true }).click(); await dialog.getByRole('alert').filter({ hasText: '离线操作失败：mcp.readSource' }).waitFor(); await fail(null); await page.evaluate(() => window.fixture.control.dialogPaths.push('D:/source/mcp.json')); await dialog.getByRole('button', { name: '选择 JSON 文件', exact: true }).click(); await page.waitForFunction(() => document.querySelector('[aria-label="MCP 配置 JSON"]')?.value.includes('离线导入')); assert.equal(await dialog.getByRole('textbox', { name: 'MCP 配置 JSON' }).inputValue(), mcpJson); await fail('mcp.import'); await dialog.getByRole('button', { name: '导入并保存', exact: true }).click(); await dialog.getByRole('alert').filter({ hasText: '离线操作失败：mcp.import' }).waitFor(); assert.equal(await dialog.getByRole('textbox').inputValue(), mcpJson); assert.equal(await page.evaluate(() => window.fixture.snapshot().config.mcpServers.length), 1); await fail(null); await dialog.getByRole('button', { name: '导入并保存', exact: true }).click(); await dialog.waitFor({ state: 'hidden' }); await region().getByRole('status').filter({ hasText: '离线导入：请确认本机 node 运行环境可用。' }).waitFor(); assert.equal(await page.evaluate(() => window.fixture.snapshot().config.mcpServers.length), 2); assert.equal(await page.evaluate(() => window.fixture.control.calls.filter(item => item.command === 'agent_extensions_manage' && item.args.input.action === 'mcp.import').at(-1).args.input.sourcePath), 'D:/source/mcp.json'); await region().getByRole('tab', { name: 'Skills', exact: true }).click(); await region().getByRole('tab', { name: 'MCP', exact: true }).click(); assert.equal(await region().getByRole('textbox', { name: 'MCP 服务器名称', exact: true }).nth(1).inputValue(), '离线导入'); await page.reload(); await skill('code-review').waitFor(); await region().getByRole('tab', { name: 'MCP', exact: true }).click(); assert.equal(await region().getByRole('textbox', { name: 'MCP 服务器名称', exact: true }).count(), 2);
  });
  await test('390px 与 1000px 列表、长路径、编辑和 MCP 对话框无溢出', async () => {
    await region().getByRole('tab', { name: 'Skills', exact: true }).click(); await page.waitForFunction(() => !document.querySelector('.skills-toolbar button')?.disabled); await page.setViewportSize({ width: 390, height: 844 }); await skill(workspaceName).getByText('详情', { exact: true }).click(); await noOverflow('390px long path'); await screenshot('skills-390'); await skill('code-review').getByRole('button', { name: '编辑 code-review', exact: true }).click(); let dialog = page.getByRole('dialog', { name: '编辑 code-review', exact: true }); await dialog.waitFor(); await noOverflow('390px editor'); await screenshot('skill-editor-390'); await dialog.getByRole('button', { name: '取消', exact: true }).click(); await region().getByRole('tab', { name: 'MCP', exact: true }).click(); await region().getByRole('button', { name: '导入 MCP 配置', exact: true }).click(); dialog = page.getByRole('dialog', { name: '导入 MCP 配置', exact: true }); await dialog.waitFor(); await noOverflow('390px MCP dialog'); await screenshot('mcp-import-390'); await dialog.getByRole('button', { name: '取消', exact: true }).click(); await region().getByRole('tab', { name: 'Skills', exact: true }).click(); await page.setViewportSize({ width: 1000, height: 1100 }); await noOverflow('1000px final');
  });
  await test('切换工作区时丢弃旧技能响应并刷新新工作区', async () => {
    await page.evaluate(() => { window.fixture.control.holdAction = 'skills.list'; });
    await region().getByRole('button', { name: '刷新技能', exact: true }).click();
    await region().getByRole('status').filter({ hasText: '正在刷新技能…' }).waitFor();
    await page.evaluate(() => {
      window.fixture.control.nextWorkspaceSkills = [{ name: 'next-workspace-only', description: '新工作区技能', path: 'D:/next/.agents/skills/next-workspace-only/SKILL.md', directory: 'D:/next/.agents/skills/next-workspace-only', enabled: true, managed: false }];
      window.fixture.setWorkspace('/fixture/next-workspace');
    });
    await page.waitForFunction(() => document.querySelector('.skills-count')?.textContent === '正在读取…');
    await page.evaluate(() => { window.fixture.control.release(); window.fixture.control.release = null; });
    await skill('next-workspace-only').waitFor();
    assert.equal(await skill('code-review').count(), 0);
    const workspaceRoots = await page.evaluate(() => window.fixture.control.calls
      .filter(item => item.command === 'agent_extensions_manage' && item.args.input.action === 'skills.list')
      .map(item => item.args.input.workspaceRoot));
    assert.equal(workspaceRoots.at(-1), '/fixture/next-workspace');
    await page.evaluate(() => { window.fixture.control.nextWorkspaceSkills = null; window.fixture.setWorkspace('/fixture/workspace'); });
    await skill('code-review').waitFor();
  });
  await test('卸载后忽略未完成响应，重新进入可恢复', async () => {
    await page.evaluate(() => { window.fixture.control.holdAction = 'skills.list'; }); await region().getByRole('button', { name: '刷新技能', exact: true }).click(); await region().getByRole('status').filter({ hasText: '正在刷新技能…' }).waitFor(); await page.evaluate(() => window.fixture.unmount()); await region().waitFor({ state: 'hidden' }); await page.evaluate(() => { window.fixture.control.release(); window.fixture.control.release = null; }); await page.evaluate(() => window.fixture.mount()); await skill('code-review').waitFor(); assert.equal(await skill('imported-directory').count(), 0);
  });
  assert.deepEqual(pageErrors, []); assert.deepEqual(externalRequests, []);
  const commands = await page.evaluate(() => [...new Set(window.fixture.control.calls.map(item => item.command))]); assert.equal(commands.includes('agent_runtime_request'), false); assert.equal(commands.some(command => command.startsWith('llm_') || command.startsWith('model_runtime')), false);
  await writeFile(path.join(artifacts, 'report.json'), JSON.stringify({ status: 'pass', tests: evidence, pageErrors, externalRequests, screenshots, commands }, null, 2));
  console.log('Evidence: ' + artifacts); console.log('PASS ' + evidence.length + ' browser cases; zero external/model requests and zero page errors');
} catch (error) {
  if (page) await page.screenshot({ path: path.join(artifacts, 'failure.png'), fullPage: true }).catch(() => {});
  await writeFile(path.join(artifacts, 'report.json'), JSON.stringify({ status: 'fail', error: String(error), tests: evidence, pageErrors, externalRequests, screenshots }, null, 2));
  console.error('Evidence: ' + artifacts); throw error;
} finally {
  await context?.close();
  for (const [key, value] of Object.entries(environment)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
