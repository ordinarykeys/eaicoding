import { constants } from 'node:fs';
import { lstat, readdir, readFile, writeFile, mkdir, mkdtemp, rename, rm, copyFile, chmod } from 'node:fs/promises';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { validateRuntimeSettings } from './extension-settings.mjs';

const MAX_TEXT = 120_000;
const LIMITS = { files: 20_000, bytes: 512 * 1024 * 1024, depth: 40 };
const SKILL_LIMITS = { files: 4096, bytes: 128 * 1024 * 1024, depth: 32 };
const workspaceDirectories = ['.agents/skills', '.skills', '.claude/skills'];
const key = value => process.platform === 'win32' ? value.toLowerCase() : value;
const within = (file, root) => { const relative = path.relative(key(root), key(file)); return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep); };
const same = (a, b) => key(path.resolve(a)) === key(path.resolve(b));
const absent = error => error?.code === 'ENOENT';
function absolute(value, label) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0') || value.split(/[\\/]/).includes('..')) throw new Error(label + '必须是无路径穿越的绝对路径');
  return path.resolve(value);
}
function skillName(value) {
  if (typeof value !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value) || value.length > 64) throw new Error('技能名称无效');
  return value;
}
export function parseSkill(content) {
  if (typeof content !== 'string' || Buffer.byteLength(content) > MAX_TEXT || content.includes('\0')) throw new Error('SKILL.md 必须是小于 120 KB 的文本');
  const match = content.replace(/^\uFEFF/, '').match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) throw new Error('缺少 YAML frontmatter');
  const metadata = parseYaml(match[1], { maxAliasCount: 20, uniqueKeys: true });
  skillName(metadata?.name);
  if (typeof metadata?.description !== 'string' || !metadata.description.trim() || metadata.description.length > 1024) throw new Error('技能需要有效的 name 和 description');
  return { name: metadata.name, description: metadata.description };
}
// Reject links at every existing component, including Windows directory junctions.
async function safePath(file, allowMissing = false) {
  const target = path.resolve(file), parent = path.dirname(target);
  if (parent !== target) await safePath(parent, allowMissing);
  try {
    const info = await lstat(target);
    // lstat marks both symlinks and Windows directory junctions. realpath string
    // equality is not a safe link test on Windows because valid 8.3 aliases such
    // as RUNNER~1 resolve to a different, long spelling without being reparse points.
    if (info.isSymbolicLink()) throw new Error('不允许符号链接或 junction：' + target);
    return info;
  } catch (error) { if (allowMissing && absent(error)) return null; throw error; }
}
async function exists(file) { try { return await lstat(file); } catch (error) { if (absent(error)) return null; throw error; } }
async function prepareRoot(value) {
  const root = absolute(value, '扩展存储目录');
  await safePath(root, true);
  await mkdir(root, { recursive: true });
  await safePath(root);
  return root;
}
async function readSkill(directory) {
  const file = path.join(directory, 'SKILL.md');
  const info = await safePath(file);
  if (!info.isFile() || info.size > MAX_TEXT) throw new Error('SKILL.md 必须是小于 120 KB 的普通文件');
  return { ...parseSkill(await readFile(file, 'utf8')), path: file, directory };
}
async function candidates(value) {
  const source = absolute(value, '技能来源');
  const info = await safePath(source);
  if (info.isFile()) { if (path.basename(source) !== 'SKILL.md') throw new Error('请选择 SKILL.md 文件或技能目录'); return [path.dirname(source)]; }
  if (!info.isDirectory()) throw new Error('技能来源不是目录');
  if (await exists(path.join(source, 'SKILL.md'))) return [source];
  const entries = await readdir(source, { withFileTypes: true });
  if (entries.length > 1024) throw new Error('技能根目录项过多（最多 1024 项）');
  const result = [];
  for (const entry of entries) {
    const candidate = path.join(source, entry.name);
    if (entry.isSymbolicLink()) throw new Error('不允许符号链接或 junction：' + candidate);
    if (entry.isDirectory() && await exists(path.join(candidate, 'SKILL.md'))) result.push(candidate);
  }
  if (result.length > 256) throw new Error('一次最多处理 256 个技能');
  return result.sort();
}
export async function discoverSkills(config, workspaceRoot, managedRoot) {
  const directories = [...(config.skillDirectories ?? []), ...(workspaceRoot ? workspaceDirectories.map(relative => path.join(absolute(workspaceRoot, '工作区'), relative)) : [])];
  const skills = [], errors = [], seen = new Set(), seenDirectories = new Set();
  for (const value of directories) {
    let directory;
    try {
      directory = absolute(value, '技能目录');
      if (seenDirectories.has(key(directory))) continue;
      seenDirectories.add(key(directory));
      for (const candidate of await candidates(directory)) {
        try {
          const skill = await readSkill(candidate);
          if (seen.has(skill.name)) continue;
          seen.add(skill.name);
          if (config.removedSkills?.includes(skill.name)) continue;
          skills.push({ ...skill, enabled: !config.disabledSkills?.includes(skill.name), managed: !!managedRoot && within(skill.directory, managedRoot) });
        } catch (error) { if (!absent(error)) errors.push({ path: candidate, error: error.message }); }
      }
    } catch (error) { if (!absent(error)) errors.push({ path: directory ?? String(value), error: error.message }); }
  }
  return { skills, errors };
}
async function manifest(source, targetRoot, limits = SKILL_LIMITS, exclude = () => false) {
  const sourceInfo = await safePath(source);
  if (!sourceInfo.isDirectory()) throw new Error('扩展内容来源不是目录');
  if (within(targetRoot, source) || within(source, targetRoot)) throw new Error('不能从扩展存储目录导入或递归复制存储目录');
  const files = [], directories = ['']; let bytes = 0;
  async function walk(directory, depth) {
    if (depth > limits.depth) throw new Error('扩展目录层级超过限制');
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name), relative = path.relative(source, file);
      if (exclude(file, entry)) continue;
      const info = await safePath(file);
      if (info.isDirectory()) { directories.push(relative); if (directories.length + files.length > limits.files) throw new Error('扩展文件数量超过限制'); await walk(file, depth + 1); }
      else if (info.isFile()) {
        bytes += info.size; files.push({ relative, size: info.size, mtimeMs: info.mtimeMs, mode: info.mode });
        if (files.length + directories.length > limits.files || bytes > limits.bytes) throw new Error('扩展文件数量或体积超过限制');
      } else throw new Error('不支持的扩展文件类型：' + file);
    }
  }
  await walk(source, 0);
  return { source, files, directories };
}
async function copyManifest(plan, destination) {
  await safePath(plan.source);
  for (const directory of plan.directories) await mkdir(path.join(destination, directory), { recursive: true });
  for (const file of plan.files) {
    const source = path.join(plan.source, file.relative), target = path.join(destination, file.relative);
    const current = await safePath(source);
    if (!current.isFile() || current.size !== file.size || current.mtimeMs !== file.mtimeMs) throw new Error('复制时来源文件发生变化：' + source);
    await copyFile(source, target, constants.COPYFILE_EXCL);
    if (process.platform !== 'win32') await chmod(target, file.mode & 0o777);
  }
}
// Only this invocation's private staging directory is ever cleaned up.
async function transaction(root, entries) {
  if (!entries.length) return;
  const targets = new Set(); let files = 0, bytes = 0;
  for (const entry of entries) {
    if (targets.has(key(entry.target))) throw new Error('扩展目标冲突：' + entry.target);
    targets.add(key(entry.target));
    files += entry.manifest.files.length + entry.manifest.directories.length;
    bytes += entry.manifest.files.reduce((sum, file) => sum + file.size, 0);
    if (files > LIMITS.files || bytes > LIMITS.bytes) throw new Error('整批扩展文件数量或体积超过限制');
  }
  await safePath(root);
  const stage = await mkdtemp(path.join(root, '.stage-'));
  const installed = [], backups = [];
  try {
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      entry.stage = path.join(stage, 'item-' + i);
      await copyManifest(entry.manifest, entry.stage);
      if (entry.content !== undefined) await writeFile(path.join(entry.stage, 'SKILL.md'), entry.content, 'utf8');
    }
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      await safePath(entry.target, true);
      if (await exists(entry.target) && !entry.replace?.some(old => same(old, entry.target))) throw new Error('扩展目标已存在：' + entry.target);
      for (const old of entry.replace ?? []) {
        await safePath(old);
        const backup = path.join(stage, 'backup-' + i + '-' + backups.length);
        await rename(old, backup); backups.push({ old, backup });
      }
      await mkdir(path.dirname(entry.target), { recursive: true });
      await rename(entry.stage, entry.target); installed.push(entry.target);
    }
  } catch (error) {
    for (const target of installed.reverse()) await rm(target, { recursive: true, force: true });
    for (const { old, backup } of backups.reverse()) await rename(backup, old);
    throw error;
  } finally { await rm(stage, { recursive: true, force: true }); }
}
function managedConfig(config, skillsRoot) {
  const next = structuredClone(config);
  next.skillDirectories = [skillsRoot, ...(config.skillDirectories ?? []).filter(value => !same(value, skillsRoot))];
  next.disabledSkills = [...(config.disabledSkills ?? [])];
  next.removedSkills = [...(config.removedSkills ?? [])];
  return next;
}
async function importSkills(root, source, config, extra = {}) {
  const directories = await candidates(source);
  if (!directories.length) throw new Error('来源中未找到有效的 SKILL.md');
  const current = await discoverSkills(config, undefined, path.join(root, 'skills'));
  const names = new Set(), entries = [], imported = [];
  for (const directory of directories) {
    const skill = await readSkill(directory);
    if (names.has(skill.name) || current.skills.some(item => item.managed && item.name === skill.name)) throw new Error('技能名称冲突：' + skill.name);
    names.add(skill.name);
    const target = path.join(root, 'skills', skill.name);
    if (await exists(target)) throw new Error('技能目标目录已存在：' + skill.name);
    entries.push({ target, manifest: await manifest(directory, root) }); imported.push(skill.name);
  }
  await transaction(root, entries);
  if (!extra.preserveRemoved) config.removedSkills = config.removedSkills.filter(name => !names.has(name));
  return imported;
}
async function migrateSkills(root, config) {
  const errors = [], remaining = [], managedRoot = path.join(root, 'skills');
  for (const directory of config.skillDirectories) {
    if (same(directory, managedRoot)) continue;
    try {
      if (!await exists(directory)) throw new Error('旧技能目录不存在，保留引用以便恢复');
      await importSkills(root, directory, { ...config, skillDirectories: [managedRoot], removedSkills: [] }, { preserveRemoved: true });
    } catch (error) { remaining.push(directory); errors.push({ path: directory, error: '迁移未完成，仍保留原目录：' + error.message }); }
  }
  config.skillDirectories = [managedRoot, ...remaining];
  return errors;
}
function updateNameList(values, oldName, newName) { return [...new Set(values.map(value => value === oldName ? newName : value))]; }
async function inventory(root, config, workspaceRoot, errors = []) {
  const discovered = await discoverSkills(config, workspaceRoot, path.join(root, 'skills'));
  return { ...discovered, errors: [...errors, ...discovered.errors], storageDirectory: root };
}

const codeExtensions = /\.(?:mjs|cjs|js|py|exe|com|cmd|bat|sh)$/i;
const systemCommands = /^(?:node(?:js)?|python(?:[23](?:\.\d+)?)?|py|npx|npm|pnpm|yarn|uv|uvx)(?:\.exe|\.cmd)?$/i;
const interpreterCommands = /^(?:node(?:js)?|python(?:[23](?:\.\d+)?)?|py)(?:\.exe)?$/i;
async function importMcp(root, input, config) {
  if (!Array.isArray(input.servers) || input.servers.length > 32) throw new Error('MCP 导入需要最多 32 项的完整服务器列表');
  const sourcePath = input.sourcePath ? absolute(input.sourcePath, 'MCP 配置来源') : undefined;
  if (sourcePath) { const sourceInfo = await safePath(sourcePath); if (!sourceInfo.isFile()) throw new Error('MCP 配置来源不是文件'); }
  const servers = structuredClone(input.servers), warnings = [], entries = [], ids = new Set(); let copied = 0;
  if (input.importedIds !== undefined && (!Array.isArray(input.importedIds) || input.importedIds.some(id => typeof id !== 'string'))) throw new Error('MCP importedIds 必须是字符串数组');
  const importedIds = new Set(input.importedIds ?? servers.map(server => server.id));
  const warn = (server, message) => warnings.push({ id: server.id, name: server.name, message });
  for (const server of servers) {
    if (typeof server.id !== 'string' || !/^[a-zA-Z0-9_-]{1,48}$/.test(server.id) || ids.has(server.id)) throw new Error('MCP 服务器 ID 无效或重复');
    ids.add(server.id);
    if (!importedIds.has(server.id)) continue;
    if (server.transport === 'http') continue;
    if (server.transport !== 'stdio' || typeof server.command !== 'string' || !Array.isArray(server.args) || server.args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) throw new Error('MCP stdio 配置无效');
    let cwd;
    if (server.cwd) {
      if (path.isAbsolute(server.cwd)) cwd = absolute(server.cwd, 'MCP 工作目录');
      else if (sourcePath) cwd = absolute(path.resolve(path.dirname(sourcePath), server.cwd), 'MCP 工作目录');
      else throw new Error('MCP 相对工作目录需要配置来源文件；请重新从文件导入或填写绝对工作目录');
    }
    server.cwd = cwd ?? '';
    const bases = [cwd, sourcePath ? path.dirname(sourcePath) : undefined].filter(Boolean);
    const baseName = path.basename(server.command), system = systemCommands.test(baseName), interpreter = interpreterCommands.test(baseName);
    if (path.isAbsolute(server.command) && within(path.resolve(server.command), path.join(root, 'mcp'))) { await safePath(server.command); continue; }
    const resolveLocal = async value => {
      if (!value || value.startsWith('-') || /^(?:https?:|file:)/i.test(value)) return null;
      const choices = path.isAbsolute(value) ? [path.resolve(value)] : bases.map(base => path.resolve(base, value));
      for (const file of choices) if (await exists(file)) { await safePath(file); return file; }
      return null;
    };
    let commandFile = system ? null : await resolveLocal(server.command);
    let entryIndex = -1, entryFile = commandFile;
    if (interpreter) {
      for (let i = 0; i < server.args.length; i++) {
        const arg = server.args[i];
        if (['-e', '--eval', '-c', '-m', '--'].includes(arg)) break;
        if (['-r', '--require', '--import', '--loader', '--experimental-loader'].includes(arg)) { i++; continue; }
        if (arg.startsWith('-')) continue;
        const candidate = await resolveLocal(arg);
        if (candidate && codeExtensions.test(candidate) && (await lstat(candidate)).isFile()) { entryIndex = i; entryFile = candidate; }
        break;
      }
    }
    if (!entryFile) {
      if (path.isAbsolute(server.command) && within(path.resolve(server.command), path.join(root, 'mcp'))) continue;
      const managedArgument = server.args.find(arg => path.isAbsolute(arg) && within(path.resolve(arg), path.join(root, 'mcp')));
      if (managedArgument) { await safePath(managedArgument); continue; }
      warn(server, system ? '依赖系统运行时、已安装模块或包管理器；未复制系统程序。' : '无法确定本地依赖，已保留原命令，仍可能依赖原文件。');
      continue;
    }
    if (!(await lstat(entryFile)).isFile()) throw new Error('MCP 入口不是普通文件：' + entryFile);
    if (within(entryFile, path.join(root, 'mcp'))) continue;
    const entryArgument = commandFile ? server.command : server.args[entryIndex];
    if (!bases.length && path.isAbsolute(entryArgument)) bases.push(path.dirname(entryFile));
    if (!bases.some(base => within(entryFile, base))) { warn(server, '本地入口不在配置附近或工作目录内，未复制；仍依赖原文件。'); continue; }
    let sourceRoot = path.dirname(entryFile);
    const allowedBase = bases.filter(base => within(entryFile, base)).sort((a, b) => b.length - a.length)[0];
    for (let current = sourceRoot; within(current, allowedBase); current = path.dirname(current)) {
      if (await exists(path.join(current, 'package.json')) || await exists(path.join(current, 'pyproject.toml'))) { sourceRoot = current; break; }
      if (same(current, allowedBase) || same(current, path.dirname(current))) break;
    }
    if (cwd && within(entryFile, cwd)) sourceRoot = cwd;
    const dataPaths = [];
    for (let i = Math.max(0, entryIndex + 1); i < server.args.length; i++) {
      if (['-r', '--require', '--import', '--loader', '--experimental-loader'].includes(server.args[i - 1])) continue;
      const local = await resolveLocal(server.args[i]);
      if (local && !same(local, entryFile)) { dataPaths.push(local); server.args[i] = local; }
    }
    if (dataPaths.some(data => same(data, sourceRoot) || within(entryFile, data))) { warn(server, '数据目录参数与代码目录重叠，无法安全区分，已保留原配置；未保证独立运行。'); continue; }
    const target = path.join(root, 'mcp', server.id);
    const plan = await manifest(sourceRoot, root, LIMITS, (file, entry) => {
      if (sourcePath && same(file, sourcePath)) return true;
      if (dataPaths.some(data => within(file, data))) return true;
      if (entry.name === '.git') return true;
      return false;
    });
    const map = file => path.join(target, path.relative(sourceRoot, file));
    if (commandFile) server.command = map(commandFile);
    if (entryIndex >= 0) server.args[entryIndex] = map(entryFile);
    for (let i = 0; i < server.args.length; i++) {
      if (i === entryIndex) continue;
      const previous = server.args[i - 1];
      if (['-r', '--require', '--import', '--loader', '--experimental-loader'].includes(previous)) {
        const file = await resolveLocal(server.args[i]);
        if (file && within(file, sourceRoot)) server.args[i] = map(file);
        else warn(server, '额外的解释器加载依赖无法迁移：' + previous);
      }
    }
    if (!cwd || within(cwd, sourceRoot)) server.cwd = cwd ? map(cwd) : target;
    else warn(server, '工作目录位于代码包之外，仍保留原工作目录；该目录需继续存在。');
    if (dataPaths.length) warn(server, '数据目录参数保持原位置；删除这些数据目录后相关工具仍会失效。');
    // No source config or plaintext server manifest is written to the extension store.
    entries.push({ target, manifest: plan, replace: await exists(target) ? [target] : [] }); copied++;
    warn(server, '本地代码包已复制；系统运行时和包外动态依赖仍需提供。');
  }
  // Validate every normalized server before replacing any installed files.
  validateRuntimeSettings({ ...config, mcpServers: servers });
  await transaction(root, entries);
  config.mcpServers = servers;
  return { result: { imported: importedIds.size, copiedDependencies: copied, warnings, storageDirectory: root }, config };
}

export async function manageExtensions(rootValue, input, currentConfig) {
  const root = await prepareRoot(rootValue);
  if (!input || typeof input.action !== 'string') throw new Error('缺少扩展管理动作');
  const config = managedConfig(currentConfig, path.join(root, 'skills'));
  if (input.action === 'mcp.import') return importMcp(root, input, config);
  validateRuntimeSettings(config);
  if (!['skills.list', 'skills.import', 'skills.read', 'skills.save', 'skills.remove', 'skills.toggle'].includes(input.action)) throw new Error('未知扩展管理动作');
  const workspaceRoot = input.workspaceRoot ? absolute(input.workspaceRoot, '工作区') : undefined;
  let errors = [];
  if (input.action === 'skills.list') errors = await migrateSkills(root, config);
  else if (input.action === 'skills.import') await importSkills(root, input.path, config);
  else {
    const name = skillName(input.name);
    const listed = await inventory(root, config, workspaceRoot);
    const skill = listed.skills.find(item => item.name === name);
    if (!skill) throw new Error('技能不存在或已移除：' + name);
    if (input.action === 'skills.read') return { result: { skill, content: await readFile(skill.path, 'utf8') }, config };
    if (input.action === 'skills.toggle') {
      if (typeof input.enabled !== 'boolean') throw new Error('技能开关必须是布尔值');
      config.disabledSkills = input.enabled ? config.disabledSkills.filter(item => item !== name) : [...new Set([...config.disabledSkills, name])];
    }
    if (input.action === 'skills.save') {
      const metadata = parseSkill(input.content);
      if (metadata.name !== name && listed.skills.some(item => item.name === metadata.name)) throw new Error('技能名称冲突：' + metadata.name);
      const target = path.join(root, 'skills', metadata.name);
      if (await exists(target) && (!skill.managed || !same(skill.directory, target))) throw new Error('技能目标目录已存在：' + metadata.name);
      let plan;
      if (skill.managed) {
        // A managed edit is allowed to copy its own subtree, never the whole store.
        plan = await manifest(skill.directory, path.join(root, '.edit-target'));
      } else plan = await manifest(skill.directory, root);
      await transaction(root, [{ target, manifest: plan, content: input.content, replace: skill.managed ? [skill.directory] : [] }]);
      config.disabledSkills = updateNameList(config.disabledSkills, name, metadata.name);
      config.removedSkills = config.removedSkills.filter(item => item !== metadata.name);
      if (name !== metadata.name) config.removedSkills = [...new Set([...config.removedSkills, name])];
    }
    if (input.action === 'skills.remove') {
      if (skill.managed) { await safePath(skill.directory); await rm(skill.directory, { recursive: true }); }
      config.disabledSkills = config.disabledSkills.filter(item => item !== name);
      config.removedSkills = [...new Set([...config.removedSkills, name])];
    }
  }
  return { result: await inventory(root, config, workspaceRoot, errors), config };
}
