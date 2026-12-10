import assert from 'node:assert/strict';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtemp, mkdir, rm, writeFile, readFile, readdir, symlink, open } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { manageExtensions } from '../runtime/extension-store.mjs';
import { AgentRuntime } from '../runtime/agent-runtime.mjs';

const temp = await mkdtemp(path.join(os.tmpdir(), 'eaicoding-extension-store-'));
const defaults = () => ({ skillDirectories: [], disabledSkills: [], removedSkills: [], additionalRoots: [], commandsEnabled: false, allowedExecutables: [], idleTimeoutSeconds: 120, mcpServers: [] });
const text = (name, body = 'Skill body') => ['---', 'name: ' + name, 'description: Fixture description.', '---', body, ''].join('\n');
async function skill(directory, name, body) {
  await mkdir(path.join(directory, 'resources'), { recursive: true });
  await mkdir(path.join(directory, 'scripts')); await mkdir(path.join(directory, 'assets'));
  await writeFile(path.join(directory, 'SKILL.md'), text(name, body));
  await writeFile(path.join(directory, 'resources', 'note.md'), 'resource-' + name);
  await writeFile(path.join(directory, 'scripts', 'run.mjs'), 'process.stdout.write(\"fixture\")');
  await writeFile(path.join(directory, 'assets', 'fixture.bin'), Buffer.from([0, 1, 2]));
}
let count = 0;
async function test(name, action) { await action(); count++; console.log('PASS ' + name); }
const serverScript = [
  "import { createInterface } from 'node:readline';",
  "import { readFile } from 'node:fs/promises';",
  "const lines = createInterface({ input: process.stdin });",
  "lines.on('line', async line => {",
  "  const request = JSON.parse(line); if (request.id === undefined) return;",
  "  let result;",
  "  if (request.method === 'initialize') result = { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'relocatable-fixture', version: '1.0.0' } };",
  "  else if (request.method === 'tools/list') result = { tools: [{ name: 'local_note', description: 'Read copied resource', inputSchema: { type: 'object', properties: {} } }] };",
  "  else if (request.method === 'tools/call') result = { content: [{ type: 'text', text: await readFile(new URL('./resource.txt', import.meta.url), 'utf8') }] };",
  "  else result = {};",
  "  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + String.fromCharCode(10));",
  "});",
].join('\n');
function server(id, args, cwd = '') { return { id, name: id, enabled: true, transport: 'stdio', command: process.execPath, args, cwd, env: { FIXTURE_TOKEN: 'fixture-secret-token' }, url: '', headers: {}, allowedTools: ['local_note'], readOnlyTools: ['local_note'] }; }

try {
  await test('import SKILL.md, delete source, load body/resources/scripts/assets', async () => {
    const root = path.join(temp, 'main-store'), source = path.join(temp, 'skill-source'), workspace = path.join(temp, 'workspace');
    await mkdir(workspace); await skill(source, 'portable-skill', 'Portable body');
    let { config, result } = await manageExtensions(root, { action: 'skills.import', path: path.join(source, 'SKILL.md') }, defaults());
    assert.equal(result.skills[0].managed, true); assert.equal(result.skills[0].enabled, true);
    assert.equal(config.skillDirectories[0], path.join(root, 'skills'));
    await rm(source, { recursive: true });
    const runtime = new AgentRuntime();
    try {
      await runtime.open({ scopeId: 'old', workspaceRoot: workspace }, config);
      assert.match((await runtime.loadSkill({ scopeId: 'old', name: 'portable-skill' }, config)).content, /Portable body/);
      assert.equal((await runtime.loadSkill({ scopeId: 'old', name: 'portable-skill', resource: 'resources/note.md' }, config)).content, 'resource-portable-skill');
      assert.match(await readFile(path.join(result.skills[0].directory, 'scripts', 'run.mjs'), 'utf8'), /fixture/);
      assert.deepEqual(await readFile(path.join(result.skills[0].directory, 'assets', 'fixture.bin')), Buffer.from([0, 1, 2]));
      ({ config, result } = await manageExtensions(root, { action: 'skills.toggle', name: 'portable-skill', enabled: false }, config));
      assert.equal(result.skills.length, 1); assert.equal(result.skills[0].enabled, false);
      await assert.rejects(runtime.loadSkill({ scopeId: 'old', name: 'portable-skill' }, config), /未启用/);
      assert.equal((await manageExtensions(root, { action: 'skills.read', name: 'portable-skill' }, config)).result.skill.enabled, false);
      ({ config, result } = await manageExtensions(root, { action: 'skills.save', name: 'portable-skill', content: text('renamed-skill', 'Edited body') }, config));
      assert(config.disabledSkills.includes('renamed-skill')); assert(!config.disabledSkills.includes('portable-skill'));
      await assert.rejects(runtime.loadSkill({ scopeId: 'old', name: 'portable-skill' }, config), /未启用/);
      ({ config } = await manageExtensions(root, { action: 'skills.toggle', name: 'renamed-skill', enabled: true }, config));
      assert.match((await runtime.loadSkill({ scopeId: 'old', name: 'renamed-skill' }, config)).content, /Edited body/);
      await assert.rejects(runtime.loadSkill({ scopeId: 'old', name: 'renamed-skill', resource: '../escape' }, config), /超出/);
      ({ config, result } = await manageExtensions(root, { action: 'skills.remove', name: 'renamed-skill' }, config));
      assert.equal(result.skills.length, 0);
      await assert.rejects(runtime.loadSkill({ scopeId: 'old', name: 'renamed-skill' }, config), /未启用/);
    } finally { await runtime.close(); }
  });
  await test('workspace edits copy first; rename/remove preserve original and hide it', async () => {
    const root = path.join(temp, 'workspace-store'), workspace = path.join(temp, 'workspace-edit'), original = path.join(workspace, '.agents', 'skills', 'sample');
    await skill(original, 'workspace-skill', 'Original workspace');
    let config = defaults();
    let response = await manageExtensions(root, { action: 'skills.read', name: 'workspace-skill', workspaceRoot: workspace }, config);
    assert.equal(response.result.skill.managed, false);
    ({ config } = await manageExtensions(root, { action: 'skills.save', name: 'workspace-skill', workspaceRoot: workspace, content: text('workspace-skill', 'Managed edit') }, config));
    assert.match(await readFile(path.join(original, 'SKILL.md'), 'utf8'), /Original workspace/);
    response = await manageExtensions(root, { action: 'skills.list', workspaceRoot: workspace }, config);
    assert.equal(response.result.skills.length, 1); assert.equal(response.result.skills[0].managed, true); config = response.config;
    ({ config } = await manageExtensions(root, { action: 'skills.save', name: 'workspace-skill', workspaceRoot: workspace, content: text('workspace-renamed') }, config));
    assert(config.removedSkills.includes('workspace-skill'));
    ({ config } = await manageExtensions(root, { action: 'skills.remove', name: 'workspace-renamed', workspaceRoot: workspace }, config));
    assert.equal((await manageExtensions(root, { action: 'skills.list', workspaceRoot: workspace }, config)).result.skills.length, 0);
    const external = path.join(temp, 'workspace-reimport'); await skill(external, 'workspace-skill');
    ({ config, result: response } = await manageExtensions(root, { action: 'skills.import', path: external, workspaceRoot: workspace }, config));
    assert.equal(response.skills[0].name, 'workspace-skill'); assert(!config.removedSkills.includes('workspace-skill'));
    assert.match(await readFile(path.join(original, 'SKILL.md'), 'utf8'), /Original workspace/);
  });
  await test('remove unmanaged workspace skill never deletes source', async () => {
    const workspace = path.join(temp, 'workspace-remove'), original = path.join(workspace, '.skills', 'keep');
    await skill(original, 'keep-source');
    const response = await manageExtensions(path.join(temp, 'remove-store'), { action: 'skills.remove', name: 'keep-source', workspaceRoot: workspace }, defaults());
    assert.equal(response.result.skills.length, 0); assert(response.config.removedSkills.includes('keep-source'));
    assert.match(await readFile(path.join(original, 'SKILL.md'), 'utf8'), /keep-source/);
  });
  await test('legacy list migrates all resources and preserves disabled state', async () => {
    const legacy = path.join(temp, 'legacy'), root = path.join(temp, 'legacy-store');
    await skill(path.join(legacy, 'a'), 'legacy-a'); await skill(path.join(legacy, 'b'), 'legacy-b');
    const config = { ...defaults(), skillDirectories: [legacy], disabledSkills: ['legacy-b'] };
    const response = await manageExtensions(root, { action: 'skills.list' }, config);
    assert.deepEqual(response.config.skillDirectories, [path.join(root, 'skills')]); assert.equal(response.result.errors.length, 0);
    assert.equal(response.result.skills.find(item => item.name === 'legacy-b').enabled, false);
    await rm(legacy, { recursive: true });
    assert.equal((await manageExtensions(root, { action: 'skills.list' }, response.config)).result.skills.length, 2);
  });
  await test('invalid legacy batch retains reference and explicitly reports failure', async () => {
    const legacy = path.join(temp, 'bad-legacy'), root = path.join(temp, 'bad-legacy-store');
    await skill(path.join(legacy, 'valid'), 'legacy-valid'); await skill(path.join(legacy, 'invalid'), 'legacy-invalid');
    await writeFile(path.join(legacy, 'invalid', 'SKILL.md'), 'not frontmatter');
    const response = await manageExtensions(root, { action: 'skills.list' }, { ...defaults(), skillDirectories: [legacy] });
    assert(response.config.skillDirectories.includes(legacy)); assert(response.result.errors.some(item => item.error.includes('迁移未完成')));
    assert.equal(response.result.skills.find(item => item.name === 'legacy-valid').managed, false);
    await assert.rejects(readFile(path.join(root, 'skills', 'legacy-valid', 'SKILL.md')), /ENOENT/);
  });
  await test('batch conflict, invalid metadata, rename collision leave installed content/config intact', async () => {
    const root = path.join(temp, 'atomic-store'), original = path.join(temp, 'atomic-original'); await skill(original, 'existing', 'Unchanged');
    const { config } = await manageExtensions(root, { action: 'skills.import', path: original }, defaults());
    const snapshot = structuredClone(config), existing = path.join(root, 'skills', 'existing', 'SKILL.md');
    const batch = path.join(temp, 'conflicting-batch'); await skill(path.join(batch, 'a'), 'new-item'); await skill(path.join(batch, 'b'), 'existing');
    await assert.rejects(manageExtensions(root, { action: 'skills.import', path: batch }, config), /冲突/);
    assert.deepEqual(config, snapshot); assert.match(await readFile(existing, 'utf8'), /Unchanged/);
    await assert.rejects(readFile(path.join(root, 'skills', 'new-item', 'SKILL.md')), /ENOENT/);
    await assert.rejects(manageExtensions(root, { action: 'skills.save', name: 'existing', content: text('Bad/Name') }, config), /名称/);
    const workspace = path.join(temp, 'collision-workspace'); await skill(path.join(workspace, '.skills', 'sibling'), 'sibling');
    await assert.rejects(manageExtensions(root, { action: 'skills.save', name: 'existing', content: text('sibling'), workspaceRoot: workspace }, config), /冲突/);
    assert.match(await readFile(existing, 'utf8'), /Unchanged/);
    assert(!(await readdir(root)).some(name => name.startsWith('.stage-')));
  });
  await test('reject traversal, source junctions, recursive root copy and oversized tree', async () => {
    const root = path.join(temp, 'safe-store'), source = path.join(temp, 'safe-source'); await skill(source, 'safe-item');
    const { config } = await manageExtensions(root, { action: 'skills.import', path: source }, defaults());
    for (const name of ['../safe-item', path.join(root, 'skills', 'safe-item'), 'safe-item/../../']) await assert.rejects(manageExtensions(root, { action: 'skills.read', name }, config), /名称/);
    const external = path.join(temp, 'escape'); await mkdir(external); await writeFile(path.join(external, 'secret'), 'outside');
    const linked = path.join(temp, 'linked-source'); await skill(linked, 'linked-item');
    await symlink(external, path.join(linked, 'junction'), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(manageExtensions(root, { action: 'skills.import', path: linked }, config), /符号链接|junction/);
    const recursive = path.join(temp, 'recursive-source'); await skill(recursive, 'recursive');
    await assert.rejects(manageExtensions(path.join(recursive, 'store'), { action: 'skills.import', path: recursive }, defaults()), /递归/);
    const huge = path.join(temp, 'huge-source'); await skill(huge, 'huge');
    const handle = await open(path.join(huge, 'huge.bin'), 'w'); await handle.truncate(128 * 1024 * 1024 + 1); await handle.close();
    await assert.rejects(manageExtensions(root, { action: 'skills.import', path: huge }, config), /体积/);
    assert.match(await readFile(path.join(root, 'skills', 'safe-item', 'SKILL.md'), 'utf8'), /safe-item/);
  });
  await test('relative and absolute MCP entrypoints survive deletion of JSON and package; actual stdio call', async () => {
    const root = path.join(temp, 'mcp-store'), workspace = path.join(temp, 'mcp-workspace'); await mkdir(workspace);
    for (const variant of ['relative', 'absolute']) {
      const source = path.join(temp, 'mcp-' + variant); await mkdir(source);
      const sourcePath = path.join(source, 'mcp-secret.json'); await writeFile(sourcePath, JSON.stringify({ secret: 'do-not-copy-secret-json' }));
      await writeFile(path.join(source, 'server.mjs'), serverScript); await writeFile(path.join(source, 'resource.txt'), 'copied-' + variant);
      const item = server(variant, [variant === 'relative' ? './server.mjs' : path.join(source, 'server.mjs')], variant === 'relative' ? source : '');
      const untouched = server('untouched', ['./untouched.mjs'], path.join(temp, 'missing-cwd'));
      const response = await manageExtensions(root, { action: 'mcp.import', servers: [untouched, item], importedIds: [variant], sourcePath }, defaults());
      assert.deepEqual(response.config.mcpServers[0], untouched); assert.equal(response.result.copiedDependencies, 1);
      assert(!JSON.stringify(response.result).includes('fixture-secret-token'));
      await assert.rejects(readFile(path.join(root, 'mcp', variant, 'mcp-secret.json')), /ENOENT/);
      await rm(source, { recursive: true });
      const runtime = new AgentRuntime();
      try {
        await runtime.open({ scopeId: variant, workspaceRoot: workspace }, response.config);
        const listed = await runtime.mcp({ scopeId: variant, serverId: variant, operation: 'mcp.tools' }, response.config);
        assert.equal(listed.tools[0].name, 'local_note');
        const called = await runtime.mcp({ scopeId: variant, serverId: variant, operation: 'mcp.call', name: 'local_note', arguments: {} }, response.config);
        assert.equal(called.content[0].text, 'copied-' + variant);
      } finally { await runtime.close(); }
      const again = await manageExtensions(root, { action: 'mcp.import', servers: response.config.mcpServers, importedIds: [variant] }, response.config);
      assert.equal(again.result.copiedDependencies, 0);
    }
  });
  await test('pasted absolute MCP scripts and JSON-relative cwd survive source deletion', async () => {
    for (const variant of ['pasted', 'relative-cwd']) {
      const source = path.join(temp, variant), root = path.join(temp, variant + '-store');
      const packageRoot = variant === 'pasted' ? source : path.join(source, 'server');
      await mkdir(packageRoot, { recursive: true });
      await writeFile(path.join(packageRoot, 'server.mjs'), serverScript); await writeFile(path.join(packageRoot, 'resource.txt'), variant + '-works');
      const sourcePath = path.join(source, 'mcp.json'); await writeFile(sourcePath, '{}');
      const item = server(variant, [variant === 'pasted' ? path.join(packageRoot, 'server.mjs') : './server.mjs'], variant === 'pasted' ? '' : './server');
      const response = await manageExtensions(root, { action: 'mcp.import', servers: [item], ...(variant === 'relative-cwd' ? { sourcePath } : {}) }, defaults());
      assert.equal(response.result.copiedDependencies, 1);
      await rm(source, { recursive: true });
      const runtime = new AgentRuntime();
      try {
        await runtime.open({ scopeId: variant, workspaceRoot: root }, response.config);
        const called = await runtime.mcp({ scopeId: variant, serverId: variant, operation: 'mcp.call', name: 'local_note', arguments: {} }, response.config);
        assert.equal(called.content[0].text, variant + '-works');
      } finally { await runtime.close(); }
    }
    await assert.rejects(manageExtensions(path.join(temp, 'no-relative-base'), { action: 'mcp.import', servers: [server('no-base', ['./server.mjs'], './server')] }, defaults()), /相对工作目录需要/);
  });
  await test('MCP data stays external; package .env is copied without leaking into result', async () => {
    const source = path.join(temp, 'mcp-data'), root = path.join(temp, 'mcp-data-store'); await mkdir(path.join(source, 'data'), { recursive: true });
    await writeFile(path.join(source, 'server.mjs'), serverScript); await writeFile(path.join(source, 'resource.txt'), 'data-case');
    await writeFile(path.join(source, 'data', 'keep.txt'), 'do-not-relocate');
    await writeFile(path.join(source, '.env'), 'SECRET=do-not-copy');
    const sourcePath = path.join(source, 'settings.json'); await writeFile(sourcePath, '{}');
    const item = server('data', ['./server.mjs', './data'], source);
    const response = await manageExtensions(root, { action: 'mcp.import', servers: [item], sourcePath }, defaults());
    assert.equal(response.config.mcpServers[0].args[1], path.join(source, 'data'));
    assert.equal(await readFile(path.join(source, 'data', 'keep.txt'), 'utf8'), 'do-not-relocate');
    await assert.rejects(readFile(path.join(root, 'mcp', 'data', 'data', 'keep.txt')), /ENOENT/);
    assert.equal(await readFile(path.join(root, 'mcp', 'data', '.env'), 'utf8'), 'SECRET=do-not-copy');
    assert(!JSON.stringify(response.result).includes('SECRET=do-not-copy'));
    assert(response.result.warnings.some(item => item.message.includes('数据目录')));
  });
  await test('MCP unresolved/remote/system dependencies give warnings; batch failure preserves existing package', async () => {
    const root = path.join(temp, 'mcp-atomic'), source = path.join(temp, 'mcp-atomic-source'); await mkdir(source);
    await writeFile(path.join(source, 'server.mjs'), serverScript); await writeFile(path.join(source, 'resource.txt'), 'original-package');
    const sourcePath = path.join(source, 'settings.json'); await writeFile(sourcePath, '{}');
    const item = server('existing', ['./server.mjs'], source);
    const first = await manageExtensions(root, { action: 'mcp.import', servers: [item], sourcePath }, defaults());
    const linked = path.join(temp, 'bad-mcp'); await mkdir(linked); await writeFile(path.join(linked, 'server.mjs'), serverScript);
    await symlink(source, path.join(linked, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(manageExtensions(root, { action: 'mcp.import', sourcePath, servers: [item, server('bad', ['./server.mjs'], linked)] }, first.config), /符号链接|junction/);
    assert.equal(await readFile(path.join(root, 'mcp', 'existing', 'resource.txt'), 'utf8'), 'original-package');
    const unresolved = server('unresolved', ['-m', 'not_installed']);
    const remote = { ...server('remote', []), transport: 'http', url: 'https://example.invalid/mcp', headers: { Authorization: 'secret' } };
    const result = await manageExtensions(root, { action: 'mcp.import', servers: [unresolved, remote] }, defaults());
    assert.equal(result.result.copiedDependencies, 0); assert.equal(result.result.warnings.length, 1);
    assert.equal(result.config.mcpServers[0].command, unresolved.command); assert(!JSON.stringify(result.result).includes('Authorization'));
  });
  await test('invalid complete MCP settings cannot replace an installed code package', async () => {
    const root = path.join(temp, 'mcp-validation-store'), source = path.join(temp, 'mcp-validation-source');
    await mkdir(source); await writeFile(path.join(source, 'server.mjs'), serverScript);
    await writeFile(path.join(source, 'resource.txt'), 'installed-v1');
    const item = server('validated', ['./server.mjs'], source);
    const { config } = await manageExtensions(root, { action: 'mcp.import', servers: [item] }, defaults());
    const before = structuredClone(config), installed = path.join(root, 'mcp', 'validated', 'resource.txt');
    await writeFile(path.join(source, 'resource.txt'), 'uncommitted-v2');
    const invalid = [
      { ...server('bad-url', []), transport: 'http', url: 'https://example.invalid/mcp?token=x' },
      { ...server('bad-header', []), transport: 'http', url: 'https://example.invalid/mcp', headers: { 'Content-Length': '1' } },
      { ...server('bad-env', []), env: { TOKEN: 3 } },
      { ...server('bad-tools', []), allowedTools: [3] },
    ];
    for (const bad of invalid) {
      await assert.rejects(manageExtensions(root, { action: 'mcp.import', servers: [item, bad] }, config));
      assert.equal(await readFile(installed, 'utf8'), 'installed-v1');
      assert.deepEqual(config, before);
      assert(!(await readdir(root)).some(name => name.startsWith('.stage-')));
    }
  });
  await test('copy and commit failures restore installed files/config and clean private stages', async () => {
    const root = path.join(temp, 'failure-store'), source = path.join(temp, 'failure-source'); await skill(source, 'keep-existing', 'Before failure');
    const { config } = await manageExtensions(root, { action: 'skills.import', path: source }, defaults());
    const before = structuredClone(config), originalCopy = fsPromises.copyFile; let copies = 0;
    try {
      fsPromises.copyFile = async (...args) => { if (++copies === 2) throw Object.assign(new Error('fixture copy failure'), { code: 'EIO' }); return originalCopy(...args); };
      syncBuiltinESMExports();
      await assert.rejects(manageExtensions(root, { action: 'skills.save', name: 'keep-existing', content: text('new-name', 'Must not commit') }, config), /fixture copy failure/);
    } finally { fsPromises.copyFile = originalCopy; syncBuiltinESMExports(); }
    assert.deepEqual(config, before); assert.match(await readFile(path.join(root, 'skills', 'keep-existing', 'SKILL.md'), 'utf8'), /Before failure/);
    assert(!(await readdir(root)).some(name => name.startsWith('.stage-')));
    const originalRename = fsPromises.rename;
    try {
      fsPromises.rename = async (from, to) => { if (path.basename(from) === 'item-0') throw Object.assign(new Error('fixture commit failure'), { code: 'EIO' }); return originalRename(from, to); };
      syncBuiltinESMExports();
      await assert.rejects(manageExtensions(root, { action: 'skills.save', name: 'keep-existing', content: text('keep-existing', 'Must roll back') }, config), /fixture commit failure/);
    } finally { fsPromises.rename = originalRename; syncBuiltinESMExports(); }
    assert.deepEqual(config, before); assert.match(await readFile(path.join(root, 'skills', 'keep-existing', 'SKILL.md'), 'utf8'), /Before failure/);
    assert(!(await readdir(root)).some(name => name.startsWith('.stage-')));
  });
  console.log('PASS ' + count + ' extension storage scenarios; no account or network required');
} finally { await rm(temp, { recursive: true, force: true }); }
