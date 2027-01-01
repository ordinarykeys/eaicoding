import { memo } from 'react';
import { ArrowCounterClockwise, CaretRight, CheckCircle, CircleNotch, PauseCircle, StopCircle, WarningCircle } from '@phosphor-icons/react';
import type { SubagentSnapshot } from '@/types/llm';
import { Button } from '@/components/ui/button';

const STATUS = {
  running: { label: '执行中', Icon: CircleNotch, tone: 'bg-primary/10 text-primary' },
  completed: { label: '已完成', Icon: CheckCircle, tone: 'bg-muted text-foreground' },
  error: { label: '失败', Icon: WarningCircle, tone: 'bg-destructive/10 text-destructive' },
  aborted: { label: '已停止', Icon: StopCircle, tone: 'bg-muted text-muted-foreground' },
  needs_input: { label: '等待输入', Icon: PauseCircle, tone: 'bg-muted text-foreground' },
};

const SubagentTask = memo(function SubagentTask({ agent, onRecover }: { agent: SubagentSnapshot; onRecover?: (agent: SubagentSnapshot) => void }) {
  const { label, Icon, tone } = STATUS[agent.status];
  return <li className="min-w-0 rounded-lg border border-border/70 bg-background/60 p-3" data-subagent-name={agent.name} data-subagent-status={agent.status}>
    <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
      <span className="min-w-0 flex-1 break-words text-sm font-medium text-foreground [overflow-wrap:anywhere]">{agent.name}</span>
      <span role="status" className={`inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 text-xs ${tone}`}>
        <Icon size={13} aria-hidden="true" className={agent.status === 'running' ? 'motion-safe:animate-spin' : undefined} />{label}
      </span>
    </div>
    {agent.description && <p className="mt-1 whitespace-pre-wrap break-words text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]">{agent.description}</p>}
    <div className="mt-2 flex min-w-0 flex-wrap items-start gap-x-3 gap-y-1 text-xs leading-5 text-muted-foreground">
      <span className="shrink-0 tabular-nums">工具调用 {agent.toolCallCount} 次</span>
      {agent.currentStatus && <span className="min-w-0 break-words [overflow-wrap:anywhere]">{agent.currentStatus}</span>}
    </div>
    {agent.result && <details className="group mt-2 min-w-0">
      <summary className="flex w-fit max-w-full cursor-pointer list-none items-center gap-1 rounded text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden" aria-label={`${agent.name} 的完整结果`}>
        <CaretRight size={12} aria-hidden="true" className="shrink-0 transition-transform group-open:rotate-90" />完整结果
      </summary>
      <pre className="mt-2 max-h-80 max-w-full overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-border/60 bg-background p-3 font-sans text-xs leading-5 text-foreground [overflow-wrap:anywhere]">{agent.result}</pre>
    </details>}
    {!!agent.completedSteps?.length && <details className="group mt-2 min-w-0">
      <summary className="flex w-fit max-w-full cursor-pointer list-none items-center gap-1 rounded text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
        <CaretRight size={12} aria-hidden="true" className="shrink-0 transition-transform group-open:rotate-90" />已完成步骤 · {agent.completedSteps.length}
      </summary>
      <ol className="mt-2 list-decimal space-y-1 pl-5 text-xs leading-5 text-muted-foreground">
        {agent.completedSteps.map(step => <li key={step.index}>{step.toolNames.length ? step.toolNames.join('、') : '模型处理'}{step.failedTools.length > 0 && <span className="text-destructive"> · 失败：{step.failedTools.join('、')}</span>}</li>)}
      </ol>
    </details>}
    {!!agent.changedFiles?.length && <details className="group mt-2 min-w-0">
      <summary className="flex w-fit max-w-full cursor-pointer list-none items-center gap-1 rounded text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
        <CaretRight size={12} aria-hidden="true" className="shrink-0 transition-transform group-open:rotate-90" />记录的改动路径 · {agent.changedFiles.length}
      </summary>
      <ul className="mt-2 list-disc space-y-1 pl-5 text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]">
        {agent.changedFiles.map(path => <li key={path} className="break-all">{path}</li>)}
      </ul>
    </details>}
    {!!agent.pendingCalls?.length && <details className="group mt-2 min-w-0">
      <summary className="flex w-fit max-w-full cursor-pointer list-none items-center gap-1 rounded text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
        <CaretRight size={12} aria-hidden="true" className="shrink-0 transition-transform group-open:rotate-90" />中断时未完成的调用 · {agent.pendingCalls.length}
      </summary>
      <ul className="mt-2 list-disc space-y-1 pl-5 text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]">
        {agent.pendingCalls.map(call => <li key={call.callId}>{call.toolName}{call.paths.map(path => <span key={path} className="ml-1 break-all">{path}</span>)}</li>)}
      </ul>
    </details>}
    {onRecover && agent.prompt && ['aborted', 'error'].includes(agent.status) && <Button type="button" variant="outline" size="sm" className="mt-3 h-7 gap-1.5 text-xs" onClick={() => onRecover(agent)}>
      <ArrowCounterClockwise size={13} aria-hidden="true" />按当前状态恢复此子任务
    </Button>}
  </li>;
});

export const SubagentPanel = memo(function SubagentPanel({ subagents, onRecover }: { subagents?: readonly SubagentSnapshot[]; onRecover?: (agent: SubagentSnapshot) => void }) {
  if (!subagents?.length) return null;
  const running = subagents.filter(agent => agent.status === 'running').length;
  return <section className="mt-2 min-w-0 space-y-2" aria-label="子智能体任务" data-subagent-panel>
    <h3 className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs font-medium text-muted-foreground">
      <span>子智能体 · {subagents.length}</span>
      {running > 0 && <span className="tabular-nums">{running} 个执行中</span>}
    </h3>
    <ul className="m-0 min-w-0 list-none space-y-2 p-0">
      {subagents.map(agent => <SubagentTask key={`${agent.parent}:${agent.name}`} agent={agent} onRecover={onRecover} />)}
    </ul>
  </section>;
});
