import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { open } from '@tauri-apps/plugin-dialog';
import { invoke } from '@tauri-apps/api/core';
import { ArrowClockwise, FileText, FolderPlus, MagnifyingGlass, PencilSimple, Trash, X } from '@phosphor-icons/react';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { Textarea } from './ui/textarea';
import { manageExtensions, type AgentRuntimeSettings, type ExtensionInventory, type ManagedSkillInfo } from '@/services/agent/extensions';
import { useChatStore } from '@/stores/chat';

interface SkillsManagerProps {
  active: boolean;
  disabled?: boolean;
  onConfig: (config: AgentRuntimeSettings) => void;
  onBusyChange: (busy: boolean) => void;
}
interface SkillEditor { skill: ManagedSkillInfo; original: string; content: string }
type ManagementInput = Record<string, unknown> | (() => Promise<Record<string, unknown> | null>);
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export function SkillsManager({ active, disabled = false, onConfig, onBusyChange }: SkillsManagerProps) {
  const [inventory, setInventory] = useState<ExtensionInventory | null>(null);
  const [query, setQuery] = useState('');
  const [pending, setPending] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [removing, setRemoving] = useState<string | null>(null);
  const [editor, setEditor] = useState<SkillEditor | null>(null);
  const [discard, setDiscard] = useState(false);
  const workspacePath = useChatStore(state => state.sessions.find(session => session.id === state.activeSessionId)?.workspacePath);
  const locked = useRef(false);
  const lifetime = useRef(0);
  const operationSequence = useRef(0);
  const activeOperation = useRef<number | null>(null);
  const refreshQueued = useRef(false);
  const workspaceRef = useRef(workspacePath);
  const workspaceRevision = useRef(0);
  const activeRef = useRef(active);
  const disabledRef = useRef(disabled);
  activeRef.current = active;
  disabledRef.current = disabled;
  const editorId = useId();
  const dirty = !!editor && editor.content !== editor.original;
  const busy = !!pending || disabled;

  useEffect(() => {
    lifetime.current++;
    return () => {
      lifetime.current++;
      activeOperation.current = null;
      locked.current = false;
      refreshQueued.current = false;
      onBusyChange(false);
    };
  }, [onBusyChange]);
  useLayoutEffect(() => {
    if (workspaceRef.current === workspacePath) return;
    workspaceRef.current = workspacePath;
    workspaceRevision.current++;
    setInventory(null);
  }, [workspacePath]);
  useEffect(() => {
    if (!dirty) return;
    const protect = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', protect);
    return () => window.removeEventListener('beforeunload', protect);
  }, [dirty]);

  async function perform<T = ExtensionInventory>(action: string, input: ManagementInput, success: (value: T) => void, failure?: () => void) {
    if (locked.current || disabled) return false;
    const generation = lifetime.current;
    const requestWorkspace = workspaceRef.current;
    const requestWorkspaceRevision = workspaceRevision.current;
    const operationId = ++operationSequence.current;
    activeOperation.current = operationId;
    const current = () => generation === lifetime.current
      && requestWorkspace === workspaceRef.current
      && requestWorkspaceRevision === workspaceRevision.current;
    locked.current = true; setPending(action); onBusyChange(true); setError(''); setNotice('');
    try {
      const values = typeof input === 'function' ? await input() : input;
      if (!values || !current()) return false;
      const workspaceRoot = workspacePath || await invoke<string>('default_workspace');
      if (!current()) return false;
      const response = await manageExtensions<T>({ ...values, action, workspaceRoot });
      if (!current()) return false;
      onConfig(response.config); success(response.result);
      return true;
    } catch (cause) {
      if (current()) { failure?.(); setError(message(cause)); }
      return false;
    } finally {
      if (activeOperation.current === operationId) {
        activeOperation.current = null;
        locked.current = false;
        setPending('');
        onBusyChange(false);
        if (refreshQueued.current) {
          if (!activeRef.current) refreshQueued.current = false;
          else if (!disabledRef.current) {
            refreshQueued.current = false;
            queueMicrotask(() => {
              if (activeRef.current && !disabledRef.current) refreshRef.current();
            });
          }
        }
      }
    }
  }

  const refresh = () => {
    if (!activeRef.current) { refreshQueued.current = false; return; }
    if (locked.current || disabledRef.current) { refreshQueued.current = true; return; }
    refreshQueued.current = false;
    void perform('skills.list', {}, value => setInventory(value));
  };
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  useEffect(() => {
    if (active) refreshRef.current();
    else refreshQueued.current = false;
  }, [active, disabled, workspacePath]);

  const importSkill = (file: boolean) => perform('skills.import', async () => {
    const selected = await open(file
      ? { title: '导入 SKILL.md', directory: false, multiple: false, filters: [{ name: 'SKILL.md', extensions: ['md'] }] }
      : { title: '导入技能或技能根目录', directory: true, multiple: false });
    return typeof selected === 'string' ? { path: selected } : null;
  }, value => { setInventory(value); setQuery(''); setNotice('技能已导入并保存到本机'); });

  const toggle = (skill: ManagedSkillInfo) => {
    if (locked.current || disabled || !inventory) return;
    const previous = inventory;
    setInventory({ ...inventory, skills: inventory.skills.map(item => item.name === skill.name ? { ...item, enabled: !skill.enabled } : item) });
    void perform('skills.toggle', { name: skill.name, enabled: !skill.enabled }, value => {
      setInventory(value); setNotice(skill.name + (skill.enabled ? ' 已停用' : ' 已启用'));
    }, () => setInventory(previous));
  };
  const editSkill = (skill: ManagedSkillInfo) => perform<{ skill: ManagedSkillInfo; content: string }>('skills.read', { name: skill.name }, value => {
    setEditor({ skill: value.skill, original: value.content, content: value.content }); setDiscard(false);
  });
  const closeEditor = () => {
    if (locked.current) return;
    if (dirty) setDiscard(true);
    else { setEditor(null); setDiscard(false); }
  };
  const saveEditor = () => {
    if (!editor) return;
    void perform('skills.save', { name: editor.skill.name, content: editor.content }, value => {
      setInventory(value); setNotice(editor.skill.name + ' 的修改已保存'); setEditor(null); setDiscard(false);
    });
  };
  const removeSkill = (skill: ManagedSkillInfo) => perform('skills.remove', { name: skill.name }, value => {
    setInventory(value); setRemoving(null); setNotice('已移除 ' + skill.name + '，原文件已保留');
  });

  const skills = inventory?.skills ?? [];
  const normalized = query.trim().toLocaleLowerCase();
  const visible = skills.filter(skill => !normalized || [skill.name, skill.description, skill.path].some(value => value.toLocaleLowerCase().includes(normalized)));
  const pendingText = pending === 'skills.list' ? '正在刷新技能…' : pending === 'skills.read' ? '正在读取技能源码…' : pending === 'skills.import' ? '正在导入技能…' : '正在保存修改…';

  return <div className="skills-manager" aria-label="技能管理">
    <header className="skills-header">
      <div className="skills-heading"><h3>已安装技能</h3><span className="skills-count">{inventory ? skills.length + ' 个技能 · ' + skills.filter(skill => skill.enabled).length + ' 个已启用' : '正在读取…'}</span></div>
      <p>导入后保存在本机，操作会立即保存。删除只从软件移除，原文件会保留。</p>
    </header>
    <div className="skills-toolbar">
      <div className="skills-search"><MagnifyingGlass size={17} aria-hidden="true" /><Input type="search" aria-label="搜索技能" placeholder="搜索名称或描述" value={query} onChange={event => setQuery(event.target.value)} /></div>
      <div className="skills-toolbar-actions">
        <Button className="skills-import-button" disabled={busy} onClick={() => void importSkill(false)}><FolderPlus size={16} aria-hidden="true" />导入技能</Button>
        <Button variant="outline" disabled={busy} onClick={() => void refresh()} aria-label="刷新技能"><ArrowClockwise size={16} aria-hidden="true" />刷新</Button>
      </div>
    </div>
    <div className="skills-import-hint"><span>选择单个技能目录或包含多个技能的根目录。</span><button type="button" disabled={busy} onClick={() => void importSkill(true)}>从 SKILL.md 导入</button></div>
    <div className="skills-feedback" aria-live="polite">{pending ? <p role="status">{pendingText}</p> : notice ? <p role="status" className="skills-success">{notice}</p> : null}</div>
    {error && <div role="alert" className="skills-error"><span>{error}</span>{!editor && <Button size="sm" variant="outline" disabled={busy} onClick={() => void refresh()}>重新读取</Button>}</div>}
    {inventory && inventory.errors.length > 0 && <div className="skills-scan-errors" role="alert"><strong>{inventory.errors.length} 个目录读取失败</strong><p>其余技能仍可使用，可检查目录后刷新。</p><ul>{inventory.errors.map((item, index) => <li key={item.path + index}><code>{item.path}</code><span>{item.error}</span></li>)}</ul></div>}
    {inventory && visible.length > 0 && <ul className="skills-list" aria-label="已安装技能">{visible.map(skill => <li key={skill.name}>
      <article className="skill-row" aria-label={'技能 ' + skill.name} data-enabled={skill.enabled}>
        <div className="skill-row-main">
          <div className="skill-identity"><FileText className="skill-icon" size={21} aria-hidden="true" /><div className="skill-summary"><div className="skill-title"><h4>{skill.name}</h4><span className="skill-source">{skill.managed ? '已保存本机' : '工作区 / 外部目录'}</span></div><p>{skill.description || '暂无技能说明'}</p></div></div>
          <div className="skill-row-actions">
            <div className="skill-toggle-group"><span>{skill.enabled ? '已启用' : '已停用'}</span><button type="button" className="skill-switch" role="switch" aria-label={'启用技能 ' + skill.name} aria-checked={skill.enabled} disabled={busy} onClick={() => toggle(skill)}><span /></button></div>
            <Button size="sm" variant="ghost" aria-label={'编辑 ' + skill.name} disabled={busy} onClick={() => void editSkill(skill)}><PencilSimple size={15} aria-hidden="true" />编辑</Button>
            <Button size="sm" variant="ghost" className="skill-remove-button" aria-label={'删除 ' + skill.name} aria-expanded={removing === skill.name} disabled={busy} onClick={() => { setRemoving(removing === skill.name ? null : skill.name); setError(''); }}><Trash size={15} aria-hidden="true" />删除</Button>
          </div>
        </div>
        <details className="skill-details"><summary>详情</summary><dl><dt>来源</dt><dd>{skill.managed ? '软件管理的本机副本' : '从当前工作区或已配置目录发现'}</dd><dt>文件位置</dt><dd><code>{skill.path}</code></dd></dl></details>
        {removing === skill.name && <div className="skill-remove-confirm" role="group" aria-label={'删除 ' + skill.name + ' 的确认'}><div><strong>从软件移除 {skill.name}？</strong><p>原始文件会保留，刷新列表也不会重新添加。</p></div><div className="agent-settings-actions"><Button size="sm" variant="outline" disabled={busy} onClick={() => setRemoving(null)}>取消</Button><Button size="sm" variant="destructive" disabled={busy} onClick={() => void removeSkill(skill)}>确认移除</Button></div></div>}
      </article>
    </li>)}</ul>}
    {inventory && visible.length === 0 && <div className="skills-empty"><FileText size={30} aria-hidden="true" /><strong>{normalized ? '没有匹配的技能' : '还没有技能'}</strong><p>{normalized ? '试试其他名称或说明关键词。' : '导入一个技能目录，或自动发现工作区中的技能。'}</p>{normalized && <Button size="sm" variant="outline" onClick={() => setQuery('')}>清除搜索</Button>}</div>}
    {inventory?.storageDirectory && <details className="skills-storage"><summary>本机存储位置</summary><code>{inventory.storageDirectory}</code><p>工作区中的 .agents/skills、.skills 和 .claude/skills 会自动发现。</p></details>}
    <Dialog.Root open={!!editor} onOpenChange={open => { if (!open) closeEditor(); }}>
      <Dialog.Portal><Dialog.Overlay className="skill-editor-overlay" /><Dialog.Content className="skill-editor-dialog" onEscapeKeyDown={event => { event.preventDefault(); event.stopPropagation(); closeEditor(); }}>
        <header><Dialog.Title>编辑 {editor?.skill.name}</Dialog.Title><Button size="icon" variant="ghost" aria-label="关闭技能编辑" disabled={busy} onClick={closeEditor}><X size={18} aria-hidden="true" /></Button></header>
        <Dialog.Description>修改保存到软件管理的副本，原文件不受影响。</Dialog.Description>
        {editor && <form onSubmit={event => { event.preventDefault(); saveEditor(); }}><label htmlFor={editorId}>SKILL.md 源码{dirty && <span className="skill-unsaved">有未保存修改</span>}</label><Textarea id={editorId} aria-label={editor.skill.name + ' SKILL.md 源码'} value={editor.content} spellCheck={false} onChange={event => { setEditor({ ...editor, content: event.target.value }); setDiscard(false); }} disabled={busy} />
          {error && <p className="skills-error" role="alert">{error}</p>}
          {discard && <div className="skill-discard-confirm" role="alert"><p>有未保存的修改，确定放弃？</p><div className="agent-settings-actions"><Button type="button" size="sm" variant="outline" onClick={() => setDiscard(false)}>继续编辑</Button><Button type="button" size="sm" variant="destructive" onClick={() => { setEditor(null); setDiscard(false); setError(''); }}>放弃修改</Button></div></div>}
          <footer><span>{pending ? pendingText : dirty ? '修改尚未保存' : '已读取本机源码'}</span><div className="agent-settings-actions"><Button type="button" variant="outline" disabled={busy} onClick={closeEditor}>取消</Button><Button type="submit" disabled={busy || !dirty}>{pending === 'skills.save' ? '保存中…' : '保存修改'}</Button></div></footer>
        </form>}
      </Dialog.Content></Dialog.Portal>
    </Dialog.Root>
  </div>;
}
