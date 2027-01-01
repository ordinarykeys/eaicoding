/**
 * DeepSeek Harness ui-chat renderer port, MIT, Copyright (c) 2026 DeepSeek.
 * Source: https://github.com/deepseek-ai/deepseek-harness/tree/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/client/ui-chat
 * Adapted from chat/ChatGroupSeat.tsx, chat/ReasoningRow.tsx, chat/AssistantMarkdown.tsx,
 * conversation-nodes/process-activity.ts and chat/step-process.ts.
 * Cordis stores, slots and icons are replaced by EAiCoding data and render callbacks.
 * Ordered grouping, independent disclosure, paragraph previews and stable member parents are retained.
 */
import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Brain, CaretDown, CaretUp, Code, FileText, Globe, ListChecks, MagnifyingGlass, PencilSimple, Question, Terminal } from '@phosphor-icons/react';
import type { ChatMessage, SubagentSnapshot, ToolCall, ToolResult } from '@/types/llm';
import { SubagentPanel } from '@/components/subagent-panel';
import { assistantFlowNodes, groupAssistantFlow, type AssistantFlowEntry, type ProcessMember } from './assistant-flow-model';
import { reasoningText } from './reasoning-text';
import { useDisclosure } from './use-disclosure';
import './dsh-assistant-flow.css';

export interface DshAssistantFlowProps {
  message: ChatMessage;
  renderTool: (call: ToolCall, result: ToolResult | null, running: boolean, active: boolean) => ReactNode;
  renderMarkdown: (text: string, streaming?: boolean) => ReactNode;
  onRecoverSubagent?: (agent: SubagentSnapshot) => void;
}
type ProcessEntry = Extract<AssistantFlowEntry, { kind: 'process' }>;
type Activity = 'thinking' | 'read' | 'search' | 'edit' | 'commands' | 'web' | 'plan' | 'questions' | 'tools';
const PROCESS_TITLE_MINIMUM_MS = 150;
const ICONS = { thinking: Brain, read: FileText, search: MagnifyingGlass, edit: PencilSimple, commands: Terminal, web: Globe, plan: ListChecks, questions: Question, tools: Code };
const DONE_LABELS: Record<Activity, string> = { thinking: '思考过程', read: '已读取文件', search: '已检索', edit: '已修改文件', commands: '已执行命令', web: '已查阅网页', plan: '已更新计划', questions: '已请求确认', tools: '已调用工具' };
const LIVE_LABELS: Record<Activity, string> = { thinking: '正在思考', read: '正在读取文件', search: '正在检索', edit: '正在修改文件', commands: '正在执行命令', web: '正在查阅网页', plan: '正在更新计划', questions: '等待确认', tools: '正在调用工具' };

/** Upstream tool-category classifier, with EAiCoding tool names at the same boundary. */
function activity(name: string): Activity {
  if (['read', 'read_file', 'read_image', 'list_workspace_files', 'parse_efile', 'export_efile_to_ecode'].includes(name)) return 'read';
  if (['write', 'edit', 'apply_patch', 'save_text_file', 'apply_search_replace', 'apply_batch_edit', 'generate_efile_from_code', 'generate_efile_from_ecode', 'generate_gui_project'].includes(name)) return 'edit';
  if (['find_workspace_files', 'preview_batch_edit'].includes(name)) return 'search';
  if (name === 'grep' || name === 'glob' || name.includes('search') || name.endsWith('_inspect') || name.startsWith('inspect_')) return name === 'web_search' ? 'web' : 'search';
  if (['bash', 'pwsh', 'exec_command', 'write_stdin', 'run_command', 'run_tests', 'start_command', 'read_job_output', 'write_job_input', 'list_jobs', 'cancel_job', 'compile_efile'].includes(name) || name.startsWith('terminal_')) return 'commands';
  if (name === 'web_fetch') return 'web';
  if (['todo_write', 'create_goal', 'update_goal', 'get_goal', 'update_plan'].includes(name)) return 'plan';
  if (['ask_user_question', 'request_user_input', 'ask_user_choice'].includes(name)) return 'questions';
  return 'tools';
}

/** Rank distinct calls by category, keeping their original order on equal counts. */
function processSummary(members: readonly ProcessMember[], closed: boolean) {
  const counts = new Map<Activity, number>();
  let running: Activity | undefined;
  const seen = new Set<string>();
  for (const member of members) {
    if (member.kind !== 'tool' || seen.has(member.call.id)) continue;
    seen.add(member.call.id);
    const kind = activity(member.call.name);
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
    if (member.active && !member.result) running = kind;
  }
  const ranked = [...counts].map(([kind, count]) => ({ kind, count })).sort((left, right) => right.count - left.count);
  const labels = ranked.slice(0, 3).map(({ kind }) => DONE_LABELS[kind]);
  const done = labels.length ? labels.join('、') + (ranked.length > 3 ? '等' : '') : DONE_LABELS.thinking;
  return { activity: closed ? ranked[0]?.kind ?? 'thinking' : running ?? 'thinking', title: closed ? done : running ? LIVE_LABELS[running] : labels.length ? `${done}，继续思考` : LIVE_LABELS.thinking };
}

/** Retain the upstream minimum title lifetime so fast tool completions do not flash headers. */
function useStableLiveTitle(desired: ReturnType<typeof processSummary>, active: boolean) {
  const [displayed, setDisplayed] = useState(desired);
  const displayedRef = useRef(displayed);
  const desiredRef = useRef(desired);
  const displayedAtRef = useRef(Date.now());
  useEffect(() => {
    desiredRef.current = desired;
    if (!active || (displayedRef.current.title === desired.title && displayedRef.current.activity === desired.activity)) return;
    const remaining = PROCESS_TITLE_MINIMUM_MS - (Date.now() - displayedAtRef.current);
    const commit = () => { const next = desiredRef.current; displayedRef.current = next; displayedAtRef.current = Date.now(); setDisplayed(next); };
    if (remaining <= 0) { commit(); return; }
    const timer = setTimeout(commit, remaining);
    return () => clearTimeout(timer);
  }, [active, desired.activity, desired.title]);
  return active ? displayed : desired;
}

function firstLine(text: string): string {
  const newline = text.indexOf('\n');
  return newline === -1 ? text : text.slice(0, newline);
}

/** Copied from ReasoningRow: update the preview only when a paragraph's first line is complete. */
function latestCompletedParagraphFirstLine(text: string): string {
  let summary = '';
  let paragraphStart = 0;
  const separator = /\r?\n(?:[\t ]*\r?\n)+/g;
  while (true) {
    const nextParagraph = separator.exec(text);
    const paragraphEnd = nextParagraph === null ? text.length : nextParagraph.index + nextParagraph[0].indexOf('\n');
    const newline = text.indexOf('\n', paragraphStart);
    if (newline !== -1 && newline <= paragraphEnd) {
      const candidate = text.slice(paragraphStart, newline).trim();
      if (candidate !== '') summary = candidate;
    }
    if (nextParagraph === null) return summary;
    paragraphStart = nextParagraph.index + nextParagraph[0].length;
  }
}

const ReasoningRow = memo(function ReasoningRow({ text: rawText, running, generation, renderMarkdown }: {
  text: string; running: boolean; generation: string; renderMarkdown: DshAssistantFlowProps['renderMarkdown'];
}) {
  // DSH's reasoning row starts collapsed independently of the enclosing process group.
  const { expanded, toggle } = useDisclosure(generation);
  const [mounted, setMounted] = useState(false);
  const bodyId = useId();
  const text = useMemo(() => reasoningText(rawText), [rawText]);
  const summaryText = running ? latestCompletedParagraphFirstLine(text) : firstLine(text);
  const summary = useMemo(() => summaryText.replaceAll('**', ''), [summaryText]);
  if (!text.trim()) return null;
  return <div className="dsh-reasoning" data-reasoning data-variant="think" data-state={running ? 'running' : 'ok'} data-expanded={expanded || undefined} data-preview={!expanded && summary !== '' || undefined}>
    <button type="button" className="dsh-reasoning-toggle" aria-expanded={expanded} aria-controls={bodyId} onClick={() => { setMounted(true); toggle(); }}>
      <span className="dsh-process-leading" aria-hidden="true"><Brain size={14} /></span>
      <span className="dsh-reasoning-title">思考</span>
      <span className="dsh-reasoning-separator" aria-hidden="true" />
      <span className="dsh-reasoning-summary" data-streaming={running || undefined}><span>{summary}</span></span>
      {expanded ? <CaretUp size={12} aria-hidden="true" /> : <CaretDown size={12} aria-hidden="true" />}
      {running && <span className="dsh-visually-hidden">正在思考</span>}
    </button>
    <div id={bodyId} className="dsh-reasoning-body" hidden={!expanded}>{(mounted || expanded) && renderMarkdown(text, running)}</div>
  </div>;
});

/** Stable process container: disclosure changes visibility without reparenting any member. */
const ProcessGroup = memo(function ProcessGroup({ entry, generation, streaming, renderTool, renderMarkdown }: {
  entry: ProcessEntry; generation: string; streaming: boolean; renderTool: DshAssistantFlowProps['renderTool']; renderMarkdown: DshAssistantFlowProps['renderMarkdown'];
}) {
  const { expanded: open, toggle } = useDisclosure(generation, streaming);
  const bodyRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const bodyId = useId();
  const [edges, setEdges] = useState({ canScrollUp: false, canScrollDown: false });
  const closed = entry.closed;
  const live = useStableLiveTitle(processSummary(entry.members, closed), !closed);
  const Icon = ICONS[live.activity];
  const syncEdges = () => {
    const body = bodyRef.current;
    const next = body && !body.hidden && !streaming ? { canScrollUp: body.scrollTop > 1, canScrollDown: body.scrollTop < body.scrollHeight - body.clientHeight - 1 } : { canScrollUp: false, canScrollDown: false };
    setEdges(previous => previous.canScrollUp === next.canScrollUp && previous.canScrollDown === next.canScrollDown ? previous : next);
  };
  useLayoutEffect(() => {
    syncEdges();
    if (!open || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(syncEdges);
    if (bodyRef.current) observer.observe(bodyRef.current);
    if (contentRef.current) observer.observe(contentRef.current);
    return () => observer.disconnect();
  }, [open, streaming]);
  const classes = ['dsh-process-body', streaming ? 'dsh-process-expanded-body' : '', edges.canScrollUp ? 'dsh-process-fade-top' : '', edges.canScrollDown ? 'dsh-process-fade-bottom' : ''].join(' ');
  return <div className="dsh-process-group" data-step-process data-chat-group-key={entry.key} data-chat-flow-key={entry.key} data-group-expanded-mode={streaming || undefined}>
    <button type="button" className="dsh-process-title" aria-expanded={open} aria-controls={bodyId} data-process-activity={live.activity} data-running={!closed || undefined} onClick={event => { event.currentTarget.focus(); toggle(); }}>
      <span className="dsh-process-leading" aria-hidden="true">
        <span className="dsh-process-activity-icon"><Icon size={14} /></span>
        <span className="dsh-process-chevron">{open ? <CaretUp size={14} /> : <CaretDown size={14} />}</span>
      </span>
      <span className="dsh-process-label">{live.title}</span>
    </button>
    <div ref={bodyRef} id={bodyId} className={classes} data-step-process-body hidden={!open} data-scroll-up={edges.canScrollUp || undefined} data-scroll-down={edges.canScrollDown || undefined} onScroll={syncEdges}>
      <div ref={contentRef} className="dsh-process-content" data-step-process-content>
        {entry.members.map(member => <div key={member.key} data-chat-flow-key={member.key} data-chat-step={member.step} data-chat-group-part={member.kind === 'assistant' ? 'reasoning' : undefined}>
          {member.kind === 'assistant' ? <ReasoningRow text={member.reasoning} running={member.streaming} generation={generation} renderMarkdown={renderMarkdown} /> : renderTool(member.call, member.result, member.running, member.active)}
        </div>)}
      </div>
    </div>
  </div>;
});

/** DSH's ordered process/reply seats over the host's persisted and streaming ChatMessage. */
export const DshAssistantFlow = memo(function DshAssistantFlow({ message, renderTool, renderMarkdown, onRecoverSubagent }: DshAssistantFlowProps) {
  const streaming = Boolean(message.isStreaming);
  const generation = `${message.id}:${streaming ? 'live' : 'settled'}`;
  const entries = useMemo(() => groupAssistantFlow(assistantFlowNodes(message), streaming), [message, streaming]);
  return <div className="dsh-assistant-flow" data-streaming={streaming || undefined}>
    {entries.map(entry => entry.kind === 'process' ? <ProcessGroup key={entry.key} entry={entry} generation={generation} streaming={streaming} renderTool={renderTool} renderMarkdown={renderMarkdown} /> :
      <div key={entry.key} className="assistant-response dsh-assistant-response" data-chat-flow-key={entry.key} data-chat-step={entry.node.step}>
        {entry.node.text && renderMarkdown(entry.node.text, entry.node.streaming)}
        {entry.node.streaming && <div className="assistant-activity" role="status" aria-label={entry.node.text ? '正在生成回复' : '正在思考'}><span className="assistant-activity-dot" />{!entry.node.text && '正在思考'}</div>}
      </div>)}
    <SubagentPanel subagents={message.agentTrace?.subagents} onRecover={onRecoverSubagent} />
  </div>;
});
