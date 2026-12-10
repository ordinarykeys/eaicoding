import path from 'node:path';

function stringMap(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.entries(value).some(([k,v]) => !k || typeof v !== 'string' || k.includes(String.fromCharCode(0)) || v.includes(String.fromCharCode(0)))) throw new Error(label + '必须是字符串键值对象');
  return value;
}
export function validateRuntimeSettings(config) {
  if (!config || !Array.isArray(config.skillDirectories) || !Array.isArray(config.additionalRoots) || !Array.isArray(config.mcpServers)) throw new Error('Agent 设置格式错误');
  for (const dirs of [config.skillDirectories, config.additionalRoots]) if (dirs.length > 40 || dirs.some(p => typeof p !== 'string' || !path.isAbsolute(p))) throw new Error('目录必须是绝对路径，最多 40 个');
  for (const list of [config.disabledSkills ?? [], config.removedSkills ?? []]) if (!Array.isArray(list) || list.some(name => typeof name !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > 64)) throw new Error('技能禁用或移除列表格式错误');
  if (!Array.isArray(config.allowedExecutables) || config.allowedExecutables.some(p => typeof p !== 'string' || !p.trim())) throw new Error('命令白名单格式错误');
  if (config.mcpServers.length > 32) throw new Error('最多配置 32 个 MCP 服务器');
  const ids = new Set();
  for (const server of config.mcpServers) {
    if (!/^[a-zA-Z0-9_-]{1,48}$/.test(server.id) || ids.has(server.id)) throw new Error('MCP 服务器 ID 必须唯一且只含字母、数字、下划线和短横线');
    ids.add(server.id);
    if (!server.name?.trim()) throw new Error('请填写 MCP 服务器名称');
    if (server.transport === 'stdio') {
      if (!server.command?.trim() || !Array.isArray(server.args) || server.args.some(arg => typeof arg !== 'string')) throw new Error('stdio 需要命令和字符串参数数组');
      stringMap(server.env ?? {}, '环境变量');
      if (server.cwd && !path.isAbsolute(server.cwd)) throw new Error('MCP 工作目录必须为绝对路径');
    } else if (server.transport === 'http') {
      const url = new URL(server.url);
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) throw new Error('MCP 地址必须是无凭据、查询参数的 HTTP(S) 地址；认证请使用请求头');
      const headers = stringMap(server.headers ?? {}, '请求头');
      if (Object.entries(headers).some(([k,v]) => !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(k) || /[\r\n]/.test(v) || ['host','content-length','connection','transfer-encoding'].includes(k.toLowerCase()))) throw new Error('MCP 请求头无效');
    } else throw new Error('不支持的 MCP 传输协议');
    for (const list of [server.allowedTools ?? [], server.readOnlyTools ?? []]) if (!Array.isArray(list) || list.some(t => typeof t !== 'string')) throw new Error('MCP 工具列表必须为字符串数组');
  }
  return config;
}
