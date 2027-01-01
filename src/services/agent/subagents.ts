/** Tree-scoped delegation, adapted from DSH's subagent activation/message lifecycle. */
import { nanoid } from 'nanoid';
import type { AgentTrace, ChatMessage, SubagentSnapshot, ToolDefinition, TokenUsage } from '@/types/llm';
import { abortable, throwIfAborted } from '@/services/tauri-task';
import { validateToolArguments } from './tool-schema';

export const SUBAGENT_LIMIT = 8;
const MAX_DEPTH = 3;
const MAX_AGENTS = 32;
const MAX_NOTICE_CHARS = 32_000;
export const ROOT_AGENT = 'lead';

export interface SubagentStart {
  name: string; parent: string; prompt: string; history: ChatMessage[];
  onStatus: (status: string) => void;
  onTrace: (trace: AgentTrace) => void;
  onConversation: (messages: ChatMessage[]) => void;
}
export interface SubagentRun {
  promise: Promise<AgentTrace>; abort: () => void; pause: () => void; resume: () => void;
}
interface Entry {
  view: SubagentSnapshot; history: ChatMessage[]; handle?: SubagentRun; promise?: Promise<void>; stopping?: boolean;
}

function updateEvidence(view: SubagentSnapshot, trace: AgentTrace, previous: SubagentSnapshot): void {
  // Each activation reports its whole trace, starting again at step one.
  const priorSteps = previous.completedSteps ?? [];
  const offset = priorSteps.at(-1)?.index ?? 0;
  const completed = trace.steps
    .filter(step => step.toolCalls.length === step.toolResults.length)
    .map(step => ({ index: offset + step.index, finishReason: step.finishReason,
      toolNames: step.toolCalls.map(call => call.name),
      failedTools: step.toolResults.filter(result => !result.ok).map(result => result.toolName) }));
  view.completedSteps = [...priorSteps, ...completed];
  const changed = trace.steps.flatMap(step => step.toolResults.flatMap(result => [
    ...(result.sourceChange ? [result.sourceChange.path] : []),
    ...(result.sourceChanges ?? []).map(change => change.path),
  ]));
  view.changedFiles = [...new Set([...(view.changedFiles ?? []), ...changed])];
  const pending = trace.steps.flatMap(step => step.toolCalls
    .filter(call => !step.toolResults.some(result => result.toolCallId === call.id))
    .map(call => {
      const path = call.arguments.path ?? call.arguments.file_path ?? call.arguments.filePath;
      const paths = typeof path === 'string' ? [path] : Array.isArray(call.arguments.edits)
        ? call.arguments.edits.flatMap(edit => edit && typeof edit === 'object' && typeof edit.path === 'string' ? [edit.path] : [])
        : [];
      return { callId: call.id, toolName: call.name, paths };
    }));
  const priorPending = previous.pendingCalls ?? [];
  if (!pending.length && trace.outcome !== 'answer' && trace.outcome !== 'needs_input') {
    // Cancellation can omit the in-flight step from the final trace.
    for (const call of (view.pendingCalls ?? []).slice(priorPending.length)) {
      if (!trace.steps.some(step => step.toolResults.some(result => result.toolCallId === call.callId))) pending.push(call);
    }
  }
  view.pendingCalls = [...priorPending, ...pending];
}

function toolSnapshot(view: SubagentSnapshot): Omit<SubagentSnapshot, 'prompt' | 'completedSteps' | 'changedFiles' | 'pendingCalls'> {
  return { name: view.name, parent: view.parent, description: view.description, status: view.status,
    startedAt: view.startedAt, endedAt: view.endedAt, result: view.result, toolCallCount: view.toolCallCount,
    currentStatus: view.currentStatus };
}

export function createSubagentRecoveryPrompt(agent: SubagentSnapshot): string {
  if (!agent.prompt?.trim()) throw new Error('该子任务没有可恢复的原始任务描述');
  const completed = agent.completedSteps?.length
    ? agent.completedSteps.map(step => `- 第 ${step.index} 步：${step.toolNames.length ? step.toolNames.join('、') : '模型处理'}${step.failedTools.length ? `，失败调用：${step.failedTools.join('、')}` : ''}`).join('\n')
    : '尚无已完成步骤记录。';
  const files = agent.changedFiles?.length ? agent.changedFiles.map(path => `- ${path}`).join('\n') : '没有记录到源码改动路径。';
  const pending = agent.pendingCalls?.length
    ? agent.pendingCalls.map(call => `- ${call.toolName}${call.paths.length ? `：${call.paths.join('、')}` : ''}`).join('\n')
    : '没有记录到未完成的工具调用。';
  return `按当前状态重新执行子任务“${agent.name}”。\n\n原始任务：\n${agent.prompt}\n\n上次已完成步骤：\n${completed}\n\n上次记录的改动路径：\n${files}\n\n中断时未完成的调用：\n${pending}\n\n这是用户显式选择的子任务恢复。先读取上述路径及本任务需要的其他文件，核对当前内容和会话文件历史检查点，再决定剩余操作。所有覆盖写入都使用本次 read_file 返回的 expected_hash。不要重放上次工具调用，也不要假定上次结果仍与当前文件一致。`;
}

export class SubagentCoordinator {
  private entries = new Map<string, Entry>();
  private inboxes = new Map<string, string[]>([[ROOT_AGENT, []]]);
  private listeners = new Set<() => void>();
  private closed = false;
  private paused = false;
  private approvals: Promise<unknown> = Promise.resolve();

  constructor(private readonly start: (input: SubagentStart) => SubagentRun,
    private readonly onUsage?: (usage: TokenUsage | undefined) => void) {}

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  private changed(): void {
    for (const listener of this.listeners) {
      try { listener(); } catch { /* Observers must not strand a child or its capacity. */ }
    }
  }
  snapshots(): SubagentSnapshot[] { return [...this.entries.values()].map(entry => ({ ...entry.view })); }
  private descendants(name: string): Entry[] {
    return [...this.entries.values()].filter(entry => name === ROOT_AGENT || entry.view.name.startsWith(name + '/'));
  }
  private requireCaller(name: string): void {
    if (this.closed) throw new Error('本轮子智能体已关闭');
    if (name !== ROOT_AGENT && !this.entries.has(name)) throw new Error('子智能体不属于当前任务树');
  }
  private capacity(): void {
    if ([...this.entries.values()].filter(entry => entry.view.status === 'running').length >= SUBAGENT_LIMIT)
      throw new Error(`子智能体并发已达 ${SUBAGENT_LIMIT}，请先等待已有任务`);
  }
  list(caller: string) {
    this.requireCaller(caller);
    const agents = [...this.entries.values()].map(entry => toolSnapshot(entry.view));
    return { running: agents.filter(entry => entry.status === 'running').length, limit: SUBAGENT_LIMIT,
      agents: [{ name: ROOT_AGENT, description: '主智能体', status: 'running' }, ...agents] };
  }
  private enqueue(name: string, message: string): void { this.inboxes.get(name)?.push(message); }
  drain(name: string): string[] { return this.inboxes.get(name)?.splice(0) ?? []; }

  spawn(parent: string, prompt: string, description: string, requestedName?: string, history: ChatMessage[] = []) {
    this.requireCaller(parent); this.capacity();
    if (this.entries.size >= MAX_AGENTS) throw new Error(`本轮最多创建 ${MAX_AGENTS} 个子智能体`);
    const local = requestedName ?? `agent-${this.entries.size + 1}`;
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(local) || local === ROOT_AGENT) throw new Error('子智能体名称须为小写字母开头的字母、数字或短横线，且不能使用 lead');
    const name = parent === ROOT_AGENT ? local : `${parent}/${local}`;
    if (name.split('/').length > MAX_DEPTH) throw new Error(`子智能体嵌套最多 ${MAX_DEPTH} 层`);
    if (this.entries.has(name)) throw new Error('子智能体名称已存在，请用 send_message 继续对话');
    if (!prompt.trim() || !description.trim()) throw new Error('任务和描述不能为空');
    const entry: Entry = { view: { name, parent, description, prompt, status: 'running', startedAt: Date.now(), toolCallCount: 0 }, history: structuredClone(history) };
    this.entries.set(name, entry); this.inboxes.set(name, []);
    this.run(entry, prompt);
    return { kind: 'activation', name };
  }

  private run(entry: Entry, prompt: string): void {
    const previous = entry.view;
    entry.stopping = false;
    entry.view = { ...previous, status: 'running', result: undefined, endedAt: undefined, currentStatus: '准备任务' };
    // Reserve capacity before invoking user code, including nested spawns.
    this.changed();
    if (this.closed || entry.stopping) {
      entry.view.status = 'aborted'; entry.view.result = '父任务已停止。';
      entry.view.endedAt = Date.now(); entry.view.currentStatus = undefined;
      entry.promise = Promise.resolve(); this.changed(); return;
    }
    const finish = (trace?: AgentTrace, error?: unknown) => {
      entry.handle = undefined;
      if (trace) this.onUsage?.(trace.usage);
      if (trace) updateEvidence(entry.view, trace, previous);
      entry.view.toolCallCount = previous.toolCallCount + (trace?.toolCallCount ?? 0);
      entry.view.status = trace?.outcome === 'answer' ? 'completed' : trace?.outcome === 'aborted' ? 'aborted' : trace?.outcome === 'needs_input' ? 'needs_input' : 'error';
      entry.view.result = trace?.finalAnswer || (error instanceof Error ? error.message : error ? String(error) : '子智能体未返回完整答复');
      entry.view.endedAt = Date.now();
      entry.view.currentStatus = undefined;
      const pending = this.drain(entry.view.name);
      if (pending.length && !this.closed && !entry.stopping && entry.view.status !== 'aborted') {
        this.run(entry, pending.join(String.fromCharCode(10, 10)));
        return;
      }
      const result = entry.view.result;
      const suffix = result.length > MAX_NOTICE_CHARS ? String.fromCharCode(10) + '[通知已截断，完整结果可用 wait_agent 查询]' : '';
      this.enqueue(entry.view.parent, `【子智能体 ${entry.view.name} 已结束：${entry.view.status}】
以下是子任务的结果，请核对证据后汇总。
${result.slice(0, MAX_NOTICE_CHARS)}${suffix}`);
      this.changed();
    };
    try {
      const handle = this.start({ name: entry.view.name, parent: entry.view.parent, prompt, history: structuredClone(entry.history),
        onStatus: status => { entry.view.currentStatus = status; this.changed(); },
        onTrace: trace => { entry.view.toolCallCount = previous.toolCallCount + trace.toolCallCount; updateEvidence(entry.view, trace, previous); this.changed(); },
        onConversation: messages => { entry.history = structuredClone(messages); },
      });
      entry.handle = handle;
      if (entry.stopping) handle.abort();
      else if (this.paused) handle.pause();
      entry.promise = handle.promise.then(trace => finish(trace), error => finish(undefined, error));
    } catch (error) { finish(undefined, error); entry.promise = Promise.resolve(); }
  }

  send(from: string, target: string, message: string) {
    this.requireCaller(from);
    if (target === from) throw new Error('不能给自己发送消息');
    if (!message.trim()) throw new Error('消息不能为空');
    const text = `【来自智能体 ${from} 的消息】
${message}`;
    if (target === ROOT_AGENT) this.enqueue(target, text);
    else {
      const entry = this.entries.get(target);
      if (!entry) throw new Error('目标智能体不属于当前任务树');
      if (entry.view.status === 'running' && entry.stopping) throw new Error('目标智能体正在停止，请等待结束后再发送消息');
      if (entry.view.status === 'running') this.enqueue(target, text);
      else { this.capacity(); this.run(entry, text); }
    }
    return { messageId: nanoid(), delivered: true };
  }

  async wait(caller: string, names: string[] | undefined, timeoutMs: number, signal: AbortSignal) {
    this.requireCaller(caller);
    const selected = names?.length ? names.map(name => {
      if (name === ROOT_AGENT || name === caller || caller.startsWith(name + '/')) throw new Error('不能等待自己或祖先智能体');
      const entry = this.entries.get(name);
      if (!entry) throw new Error('目标智能体不属于当前任务树');
      return entry;
    }) : this.descendants(caller);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unsubscribe = () => {};
    try {
      await abortable(new Promise<void>(resolve => {
        const check = () => { if (!selected.some(entry => entry.view.status === 'running')) resolve(); };
        unsubscribe = this.subscribe(check);
        timer = setTimeout(resolve, timeoutMs);
        check();
      }), signal);
      return { agents: selected.map(entry => toolSnapshot(entry.view)), timedOut: selected.some(entry => entry.view.status === 'running') };
    } finally { unsubscribe(); if (timer !== undefined) clearTimeout(timer); }
  }
  hasRunningChildren(name: string): boolean { return this.descendants(name).some(entry => entry.view.status === 'running'); }
  async join(name: string, signal: AbortSignal): Promise<void> {
    while (this.hasRunningChildren(name)) {
      throwIfAborted(signal);
      await abortable(Promise.all(this.descendants(name).filter(entry => entry.view.status === 'running').map(entry => entry.promise)), signal);
    }
  }
  private stop(entry: Entry): void {
    if (entry.view.status !== 'running' || entry.stopping) return;
    entry.stopping = true;
    entry.handle?.abort();
  }
  cancel(caller: string, target: string) {
    this.requireCaller(caller);
    if (target === ROOT_AGENT || target === caller || caller !== ROOT_AGENT && !target.startsWith(caller + '/')) throw new Error('只能停止自己的子智能体');
    const entry = this.entries.get(target);
    if (!entry) throw new Error('子智能体不存在');
    for (const child of [entry, ...this.descendants(target)]) this.stop(child);
    return { cancelled: target };
  }
  stopChildren(name: string): void {
    if (name === ROOT_AGENT) this.closed = true;
    for (const entry of this.descendants(name)) this.stop(entry);
  }
  setPaused(name: string, paused: boolean): void {
    if (name === ROOT_AGENT) this.paused = paused;
    for (const entry of this.descendants(name)) paused ? entry.handle?.pause() : entry.handle?.resume();
  }
  async approve<T>(action: () => Promise<T>, signal: AbortSignal): Promise<T> {
    // Cancellation releases the caller, but the next dialog waits for this one to close.
    const pending = this.approvals.catch(() => {}).then(() => { throwIfAborted(signal); return action(); });
    this.approvals = pending.catch(() => {});
    return abortable(pending, signal);
  }
  async dispose(): Promise<void> {
    this.closed = true; this.stopChildren(ROOT_AGENT);
    while (this.hasRunningChildren(ROOT_AGENT)) {
      await Promise.all([...this.entries.values()].filter(entry => entry.view.status === 'running').map(entry => entry.promise));
    }
    this.listeners.clear(); this.inboxes.clear();
  }
}

const taskProperties = {
  prompt: { type: 'string' as const, minLength: 1, maxLength: 100_000, description: '完整、可独立完成的任务，包含目标、范围和验收标准。' },
  description: { type: 'string' as const, minLength: 1, maxLength: 300, description: '界面展示的简短任务描述。' },
  name: { type: 'string' as const, pattern: '^[a-z][a-z0-9-]{0,31}$', description: '可选名称；不能为 lead，同一父任务下唯一。' },
};
export const SUBAGENT_TOOL_DEFINITIONS: ToolDefinition[] = [
  { name: 'subagent', description: '后台启动独立子智能体，立即返回名称。适合可独立执行的研究、检查或实现；共享工作区和权限，使用独立对话。本轮全树最多并发8个，父轮结束后不可续聊。避免同时修改相同文件。完成会自动通知父任务，汇总前用 wait_agent 收集结果。', parameters: { type: 'object', additionalProperties: false, properties: taskProperties, required: ['prompt', 'description'] } },
  { name: 'subagent_fork', description: '后台启动继承当前稳定对话上下文的子智能体；后续消息和工具执行相互隔离。其余行为同 subagent。', parameters: { type: 'object', additionalProperties: false, properties: taskProperties, required: ['prompt', 'description'] } },
  { name: 'list_agents', description: '列出当前任务树的主智能体、子任务状态和共享并发容量。子智能体名称是相对根的完整路径。', parameters: { type: 'object', additionalProperties: false, properties: {} } },
  { name: 'send_message', description: '给本轮同一任务树内其他智能体发送补充指令。运行中在安全边界接收，已结束的子任务会使用原有对话继续。主智能体名为 lead。返回入队回执，不表示已读。', parameters: { type: 'object', additionalProperties: false, properties: { agent: { type: 'string' }, message: { type: 'string', minLength: 1, maxLength: 100_000 } }, required: ['agent', 'message'] } },
  { name: 'wait_agent', description: '等待指定子任务或自己的全部后代，返回状态和完整结果。超时后任务继续运行，不要重复启动。不能等待自己或祖先。', parameters: { type: 'object', additionalProperties: false, properties: { agents: { type: 'array', items: { type: 'string' }, maxItems: 32 }, timeout_ms: { type: 'integer', minimum: 0, maximum: 60_000 } } } },
  { name: 'cancel_agent', description: '停止自己的某个子任务及其后代；停止请求之后可用 wait_agent 确认结束。', parameters: { type: 'object', additionalProperties: false, properties: { agent: { type: 'string' } }, required: ['agent'] } },
];
export const isSubagentTool = (name: string) => SUBAGENT_TOOL_DEFINITIONS.some(tool => tool.name === name);

export async function executeSubagentTool(tree: SubagentCoordinator, caller: string, name: string, args: Record<string, unknown>, forkHistory: () => ChatMessage[], signal: AbortSignal): Promise<unknown> {
  const definition = SUBAGENT_TOOL_DEFINITIONS.find(tool => tool.name === name);
  if (!definition) throw new Error('未知子智能体工具');
  validateToolArguments(definition, args); throwIfAborted(signal);
  if (name === 'subagent' || name === 'subagent_fork') return tree.spawn(caller, args.prompt as string, args.description as string, args.name as string | undefined, name === 'subagent_fork' ? forkHistory() : []);
  if (name === 'list_agents') return tree.list(caller);
  if (name === 'send_message') return tree.send(caller, args.agent as string, args.message as string);
  if (name === 'cancel_agent') return tree.cancel(caller, args.agent as string);
  return tree.wait(caller, args.agents as string[] | undefined, (args.timeout_ms as number | undefined) ?? 30_000, signal);
}
