import { useEffect, useState } from 'react';
import { open } from '@tauri-apps/plugin-dialog';
import { invoke } from '@tauri-apps/api/core';
import { toast } from 'sonner';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { Textarea } from './ui/textarea';
import { Tabs, TabsContent, TabsList, TabsTrigger } from './ui/tabs';
import { McpJsonImport } from './mcp-json-import';
import { extensionRequest, getRuntimeSettings, saveRuntimeSettings, type AgentRuntimeSettings, type McpServerConfig, type SkillInfo } from '@/services/agent/extensions';
import { useChatStore } from '@/stores/chat';

const lines = (text: string) => text.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
type Editor = (patch: Partial<AgentRuntimeSettings>) => void;
type Action = (work: () => Promise<void>) => Promise<void>;

function JsonField({ label, value, onValue, placeholder }: { label: string; value: unknown; onValue: (value: any) => void; placeholder?: string }) {
  const [text, setText] = useState(() => JSON.stringify(value, null, 2));
  const [error, setError] = useState('');
  useEffect(() => { setText(JSON.stringify(value, null, 2)); setError(''); }, [value]);
  return <label className="agent-setting-field">{label}<Textarea aria-label={label} value={text} rows={3} placeholder={placeholder} onChange={event => { const next = event.target.value; setText(next); try { onValue(JSON.parse(next)); setError(''); } catch { setError('请输入有效 JSON'); } }} />{error && <span role="alert">{error}</span>}</label>;
}

function SecretMap({ label, value, onValue }: { label: string; value: Record<string, string>; onValue: (value: Record<string, string>) => void }) {
  const [newKey, setNewKey] = useState('');
  return <fieldset className="agent-secret-map"><legend>{label}</legend>{Object.entries(value).map(([key, member]) => <div className="agent-secret-row" key={key}><code>{key}</code><Input type="password" aria-label={label + ' ' + key} value={member} onChange={event => onValue({ ...value, [key]: event.target.value })} autoComplete="off" /><Button size="sm" variant="ghost" onClick={() => onValue(Object.fromEntries(Object.entries(value).filter(([name]) => name !== key)))}>删除</Button></div>)}<div className="agent-secret-row"><Input aria-label={'新增' + label + '名称'} value={newKey} onChange={event => setNewKey(event.target.value)} placeholder="名称" /><Button size="sm" variant="outline" disabled={!newKey.trim() || Object.hasOwn(value, newKey.trim())} onClick={() => { onValue({ ...value, [newKey.trim()]: '' }); setNewKey(''); }}>添加</Button></div></fieldset>;
}

function ServerEditor({ server, onChange, onRemove, onTest, busy }: { server: McpServerConfig; onChange: (patch: Partial<McpServerConfig>) => void; onRemove: () => void; onTest: () => void; busy: boolean }) {
  return <article className="agent-server-card"><div className="agent-settings-actions"><label><input type="checkbox" checked={server.enabled} onChange={event => onChange({ enabled: event.target.checked })} /> 启用</label><strong>{server.name}</strong><Button size="sm" variant="ghost" onClick={onRemove}>移除服务器</Button></div>
    <label className="agent-setting-field">名称<Input aria-label="MCP 服务器名称" value={server.name} onChange={event => onChange({ name: event.target.value })} /></label>
    <label className="agent-setting-field">服务器 ID<Input aria-label="MCP 服务器 ID" value={server.id} onChange={event => onChange({ id: event.target.value })} /></label>
    <label className="agent-setting-field">传输<select aria-label="MCP 传输" value={server.transport} onChange={event => onChange({ transport: event.target.value as 'stdio' | 'http' })}><option value="stdio">stdio（本地进程）</option><option value="http">Streamable HTTP</option></select></label>
    {server.transport === 'stdio' ? <><label className="agent-setting-field">可执行命令<Input aria-label="MCP 可执行命令" value={server.command} onChange={event => onChange({ command: event.target.value })} placeholder="node 或绝对路径" /></label><JsonField label="MCP 参数数组" value={server.args} onValue={value => { if (Array.isArray(value) && value.every(v => typeof v === 'string')) onChange({ args: value }); }} /><label className="agent-setting-field">工作目录<Input aria-label="MCP 工作目录" value={server.cwd ?? ''} onChange={event => onChange({ cwd: event.target.value })} /></label><SecretMap label="环境变量" value={server.env} onValue={env => onChange({ env })} /></> : <><label className="agent-setting-field">服务地址<Input aria-label="MCP 服务地址" value={server.url} onChange={event => onChange({ url: event.target.value })} placeholder="https://example.com/mcp" /></label><SecretMap label="请求头" value={server.headers} onValue={headers => onChange({ headers })} /></>}
    <label className="agent-setting-field">允许的工具（每行一个，留空允许全部）<Textarea aria-label="MCP 允许的工具" value={server.allowedTools.join('\n')} onChange={event => onChange({ allowedTools: lines(event.target.value) })} /></label>
    <label className="agent-setting-field">允许在只读模式调用的工具（每行一个）<Textarea aria-label="MCP 只读工具" value={server.readOnlyTools.join('\n')} onChange={event => onChange({ readOnlyTools: lines(event.target.value) })} /></label>
    <Button variant="outline" disabled={busy || !server.enabled} onClick={onTest}>保存并测试连接</Button>
  </article>;
}

function AgentPanel({ config, edit }: { config: AgentRuntimeSettings; edit: Editor }) {
  return <>
    <p>自动压缩历史并保留目标、计划和工具证据；执行检查点保存在本机，可从中断位置恢复。</p>
    <label className="agent-setting-field">模型空闲超时（秒）<Input type="number" min={60} max={3600} aria-label="模型空闲超时" value={config.idleTimeoutSeconds} onChange={event => edit({ idleTimeoutSeconds: Number(event.target.value) })} /></label>
    <p>默认 600 秒；收到正文、思考或协议活动时重新计时。单轮最长一小时。</p>
    <label className="agent-setting-field">额外授权目录（每行一个绝对路径）<Textarea aria-label="额外授权目录" value={config.additionalRoots.join('\n')} onChange={event => edit({ additionalRoots: lines(event.target.value) })} /></label>
    <div className="agent-settings-actions"><Button variant="outline" onClick={() => void addDirectory('additionalRoots', config, edit)}>添加授权目录</Button></div>
    <label className="agent-setting-toggle"><input type="checkbox" checked={config.commandsEnabled} onChange={event => edit({ commandsEnabled: event.target.checked })} />启用命令与测试工具</label>
    <p>仅运行下面列出的程序，工作目录限制在授权范围内。程序本身可访问当前账户的文件和网络；仅添加可信程序。</p>
    <label className="agent-setting-field">允许执行的程序（每行一个名称或绝对路径）<Textarea aria-label="允许执行的程序" value={config.allowedExecutables.join('\n')} onChange={event => edit({ allowedExecutables: lines(event.target.value) })} /></label>
  </>;
}

function SkillsPanel({ config, edit, busy, scan, skills, scanErrors }: { config: AgentRuntimeSettings; edit: Editor; busy: boolean; scan: () => void; skills: SkillInfo[]; scanErrors: string[] }) {
  return <>
    <p>自动发现当前工作区的 .agents/skills、.skills、.claude/skills。也可添加技能根目录或单个技能目录，使用标准 SKILL.md。</p>
    <label className="agent-setting-field">技能目录（每行一个绝对路径）<Textarea aria-label="技能目录" value={config.skillDirectories.join('\n')} onChange={event => edit({ skillDirectories: lines(event.target.value) })} /></label>
    <div className="agent-settings-actions"><Button variant="outline" onClick={() => void addDirectory('skillDirectories', config, edit)}>添加技能目录</Button><Button variant="outline" disabled={busy} onClick={scan}>保存并扫描技能</Button></div>
    <label className="agent-setting-field">禁用的技能名称（每行一个）<Textarea aria-label="禁用的技能名称" value={config.disabledSkills.join('\n')} onChange={event => edit({ disabledSkills: lines(event.target.value) })} /></label>
    {skills.map(skill => <article className="agent-server-card" key={skill.path}><strong>{skill.name}</strong><p>{skill.description}</p><code>{skill.path}</code></article>)}
    {scanErrors.length > 0 && <pre role="alert">{scanErrors.join('\n')}</pre>}
  </>;
}

function McpPanel({ config, edit, busy, action, save, testResult, setTestResult }: { config: AgentRuntimeSettings; edit: Editor; busy: boolean; action: Action; save: () => Promise<AgentRuntimeSettings | undefined>; testResult: string; setTestResult: (value: string) => void }) {
  const [notice, setNotice] = useState('');
  return <>
    <p>支持本地 stdio 和远程 Streamable HTTP，可调用工具、资源与提示模板。环境变量和请求头在本机加密保存；掩码值会保留原密钥。</p>
    {config.mcpServers.map((server, index) => <ServerEditor key={index} server={server} onChange={patch => edit({ mcpServers: config.mcpServers.map((item, at) => at === index ? { ...item, ...patch } : item) })} onRemove={() => edit({ mcpServers: config.mcpServers.filter((_, at) => at !== index) })} busy={busy} onTest={() => void action(async () => { await save(); const result = await extensionRequest<{ tools: { name: string }[] }>({ operation: 'mcp.tools', serverId: server.id }); setTestResult(server.name + '：连接成功，' + result.tools.length + ' 个工具\n' + result.tools.map(tool => tool.name).join('\n')); })} />)}
    <div className="agent-settings-actions">
      <Button variant="outline" onClick={() => edit({ mcpServers: [...config.mcpServers, { id: 'server-' + crypto.randomUUID().slice(0, 8), name: '新 MCP 服务器', enabled: true, transport: 'stdio', command: '', args: [], cwd: '', env: {}, url: '', headers: {}, allowedTools: [], readOnlyTools: [] }] })}>添加 MCP 服务器</Button>
      <McpJsonImport servers={config.mcpServers} onImport={(next, summary) => { edit({ mcpServers: next }); setNotice(summary); }} />
    </div>
    {notice && <p role="status">{notice}</p>}
    {testResult && <pre role="status">{testResult}</pre>}
  </>;
}

export default function AgentSettings({ section, initialTab = 'skills' }: { section: 'agent' | 'extensions'; initialTab?: 'skills' | 'mcp' }) {
  const [config, setConfig] = useState<AgentRuntimeSettings | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [scanErrors, setScanErrors] = useState<string[]>([]);
  const [testResult, setTestResult] = useState('');
  const [tab, setTab] = useState<'skills' | 'mcp'>(initialTab);
  useEffect(() => { let active = true; void getRuntimeSettings().then(value => { if (active) setConfig(value); }).catch(error => { if (active) setError(String(error)); }); return () => { active = false; }; }, []);
  const edit: Editor = patch => setConfig(config => config ? { ...config, ...patch } : null);
  const save = async () => { if (!config) return; const result = await saveRuntimeSettings(config); setConfig(result); return result; };
  const action: Action = async work => { setBusy(true); setError(''); try { await work(); } catch (error) { setError(error instanceof Error ? error.message : String(error)); } finally { setBusy(false); } };
  const scan = () => void action(async () => {
    await save();
    const store = useChatStore.getState();
    const root = store.sessions.find(session => session.id === store.activeSessionId)?.workspacePath ?? await invoke<string>('default_workspace');
    const scopeId = 'settings-' + crypto.randomUUID();
    try {
      await extensionRequest({ operation: 'scope.open', scopeId, workspaceRoot: root, readRoots: [], outputRoots: [], readOnly: true });
      const result = await extensionRequest<{ skills: SkillInfo[]; errors: { path: string; error: string }[] }>({ operation: 'skills.list', scopeId });
      setSkills(result.skills); setScanErrors(result.errors.map(error => error.path + ': ' + error.error));
    } finally { await extensionRequest({ operation: 'scope.close', scopeId }).catch(() => {}); }
  });
  if (!config) return <p role={error ? 'alert' : 'status'}>{error || '正在读取 Agent 设置…'}</p>;
  return <section className="agent-settings" aria-label={section === 'extensions' ? '扩展设置' : 'Agent 设置'}>
    <h2>{section === 'extensions' ? '扩展' : 'Agent 执行'}</h2>
    {section === 'agent' && <AgentPanel config={config} edit={edit} />}
    {section === 'extensions' && <Tabs value={tab} onValueChange={value => setTab(value as 'skills' | 'mcp')}>
      <TabsList className="agent-subtabs" aria-label="扩展设置分类">
        <TabsTrigger value="skills">Skills</TabsTrigger>
        <TabsTrigger value="mcp">MCP</TabsTrigger>
      </TabsList>
      <TabsContent value="skills" forceMount hidden={tab !== 'skills'}><SkillsPanel config={config} edit={edit} busy={busy} scan={scan} skills={skills} scanErrors={scanErrors} /></TabsContent>
      <TabsContent value="mcp" forceMount hidden={tab !== 'mcp'}><McpPanel config={config} edit={edit} busy={busy} action={action} save={save} testResult={testResult} setTestResult={setTestResult} /></TabsContent>
    </Tabs>}
    {error && <p role="alert" className="agent-settings-error">{error}</p>}
    <div className="agent-settings-actions"><Button disabled={busy} onClick={() => void action(async () => { await save(); toast.success('Agent 设置已保存，下次任务生效'); })}>{busy ? '处理中…' : '保存设置'}</Button></div>
  </section>;
}

async function addDirectory(field: 'skillDirectories' | 'additionalRoots', config: AgentRuntimeSettings, edit: Editor) {
  const directory = await open({ directory: true, multiple: false });
  if (typeof directory === 'string') edit({ [field]: [...new Set([...config[field], directory])] });
}
