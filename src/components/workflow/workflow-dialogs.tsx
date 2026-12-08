/** Adapted from DSH GoalBar and plan-review controls (MIT). Host dialog adaptation: see UPSTREAM.md. */
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { Check, NotePencil, Pause, Play, Target, X } from "@phosphor-icons/react";
import { MarkdownView } from "@/components/markdown-view";
import {
  approvePlan, completeGoal, createGoal, DEFAULT_MAX_GOAL_ROUNDS, editGoal, enterPlanMode, leavePlanMode,
  pauseGoal, renderApprovedPlanPrompt, requestPlanChanges, resumeGoal,
} from "@/services/workflow/session";
import type { GoalActivation, GoalState, SessionWorkflow } from "@/services/workflow/types";
import { goalPhaseLabel, useWorkflow, useWorkflowAction } from "./use-workflow";
import "@/styles/workflow.css";

export type WorkflowAction = "goal" | "plan" | null;
export interface WorkflowDialogsProps {
  sessionId: string | null;
  action: WorkflowAction;
  busy?: boolean;
  onClose: () => void;
  onStart: (prompt: string) => void | Promise<void>;
}

export function WorkflowDialogs({ sessionId, action, busy = false, onClose, onStart }: WorkflowDialogsProps) {
  const previousSession = useRef(sessionId);
  const [dismissedSession, setDismissedSession] = useState<string | null>(null);
  const switched = previousSession.current !== null && previousSession.current !== sessionId;
  useEffect(() => {
    if (previousSession.current !== sessionId) {
      const hadSession = previousSession.current !== null;
      previousSession.current = sessionId;
      if (hadSession && action !== null) { setDismissedSession(sessionId); onClose(); }
    }
    if (action === null) setDismissedSession(null);
  }, [sessionId, action, onClose]);
  if (!sessionId || !action || switched || dismissedSession === sessionId) return null;
  return <SessionWorkflowDialog key={`${sessionId}:${action}`} sessionId={sessionId} action={action} busy={busy} onClose={onClose} onStart={onStart} />;
}

function SessionWorkflowDialog({ sessionId, action, busy = false, onClose, onStart }: WorkflowDialogsProps & { sessionId: string; action: Exclude<WorkflowAction, null> }) {
  const { workflow, activation } = useWorkflow(sessionId);
  const content = useRef<HTMLDivElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const opener = useRef(typeof document !== "undefined" ? document.activeElement : null);
  if (!workflow) return null;
  return <Dialog.Root open onOpenChange={open => { if (!open) onClose(); }}>
    <Dialog.Portal>
      <Dialog.Overlay className="workflow-dialog-overlay" />
      <Dialog.Content ref={content} className={`workflow-dialog workflow-dialog-${action}`} aria-label={action === "goal" ? "目标" : "规划模式"}
        onOpenAutoFocus={event => {
          event.preventDefault();
          const field = content.current?.querySelector<HTMLTextAreaElement>("[data-goal-objective]");
          (field ?? title.current)?.focus();
        }}
        onCloseAutoFocus={event => {
          event.preventDefault();
          const target = opener.current;
          if (target instanceof HTMLElement && target !== document.body && target.isConnected) target.focus();
          else document.querySelector<HTMLTextAreaElement>(".harness-composer-dock textarea")?.focus();
        }}>
        <header className="workflow-dialog-header">
          <span className="workflow-dialog-glyph" aria-hidden>{action === "goal" ? <Target size={20} /> : <NotePencil size={20} />}</span>
          <div>
            <Dialog.Title ref={title} tabIndex={-1} className="workflow-dialog-title">{action === "goal" ? "目标" : "规划模式"}</Dialog.Title>
            <Dialog.Description className="workflow-dialog-description">{action === "goal" ? "设定完成目标与自动继续的轮次上限。" : "先在只读模式下规划，审阅并批准后执行。"}</Dialog.Description>
          </div>
          <Dialog.Close className="workflow-icon-button workflow-dialog-close" aria-label="关闭"><X size={18} aria-hidden /></Dialog.Close>
        </header>
        {action === "goal" ? <GoalEditor sessionId={sessionId} goal={workflow.goal} activation={activation} onClose={onClose} onStart={onStart} />
          : <PlanEditor sessionId={sessionId} workflow={workflow} busy={busy} onClose={onClose} onStart={onStart} />}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}

function GoalEditor({ sessionId, goal, activation, onClose, onStart }: { sessionId: string; goal: GoalState | null; activation: GoalActivation; onClose: () => void; onStart: WorkflowDialogsProps["onStart"] }) {
  const current = goal?.phase === "complete" ? null : goal;
  const [baseGoal, setBaseGoal] = useState(current);
  const [objective, setObjective] = useState(current?.objective ?? "");
  const [roundCap, setRoundCap] = useState(String(current?.maxGoalRounds ?? DEFAULT_MAX_GOAL_ROUNDS));
  const { pending, error, run } = useWorkflowAction();
  const id = useId();
  const completed = goal?.phase === "complete";
  useEffect(() => {
    const editable = goal?.phase === "complete" ? null : goal;
    setBaseGoal(editable);
    setObjective(editable?.objective ?? "");
    setRoundCap(String(editable?.maxGoalRounds ?? DEFAULT_MAX_GOAL_ROUNDS));
  }, [goal?.id, completed]);
  useEffect(() => {
    if (!current || !baseGoal || current.id !== baseGoal.id || current.revision === baseGoal.revision) return;
    if (objective.trim() !== baseGoal.objective || Number(roundCap) !== baseGoal.maxGoalRounds) return;
    setBaseGoal(current); setObjective(current.objective); setRoundCap(String(current.maxGoalRounds));
  }, [current, baseGoal, objective, roundCap]);
  const cap = Number(roundCap);
  const validCap = roundCap.trim() !== "" && Number.isSafeInteger(cap) && cap > 0;
  const exhausted = Boolean(current && current.roundsStarted >= current.maxGoalRounds);
  const armed = activation === "armed";
  const stale = Boolean(current && baseGoal && current.revision !== baseGoal.revision);
  const unchanged = baseGoal && objective.trim() === baseGoal.objective && cap === baseGoal.maxGoalRounds;
  const loadLatest = () => {
    setBaseGoal(current); setObjective(current?.objective ?? "");
    setRoundCap(String(current?.maxGoalRounds ?? DEFAULT_MAX_GOAL_ROUNDS));
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!objective.trim() || !validCap || stale) return;
    void run(async () => {
      if (current && baseGoal) editGoal(sessionId, { objective: objective.trim(), maxGoalRounds: cap }, { id: baseGoal.id, revision: baseGoal.revision });
      else {
        const created = createGoal(sessionId, { objective: objective.trim(), maxGoalRounds: cap });
        await onStart(created.objective);
      }
      onClose();
    });
  };
  return <form className="workflow-dialog-form" onSubmit={submit} aria-busy={pending}>
    <div className="workflow-dialog-body">
      {current && <div className="workflow-goal-state" data-goal-phase={current.phase}>
        <span>{goalPhaseLabel(current.phase, armed, exhausted)}</span>
        <span className="workflow-rounds">自动继续 {current.roundsStarted} / {current.maxGoalRounds} 轮</span>
      </div>}
      {completed && <p className="workflow-help">上一个目标已完成，可以创建新目标。</p>}
      <fieldset className="workflow-fields" disabled={pending}>
        <label className="workflow-field" htmlFor={`${id}-objective`}>
          <span>目标内容</span>
          <textarea id={`${id}-objective`} data-goal-objective value={objective} required rows={5}
            placeholder="描述要完成的工作，以及完成时应达到的结果" onChange={event => setObjective(event.target.value)}
            onKeyDown={event => { if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); } }} />
        </label>
        <label className="workflow-field" htmlFor={`${id}-round-cap`}>
          <span>自动继续轮次上限</span>
          <input id={`${id}-round-cap`} type="number" min={1} max={Number.MAX_SAFE_INTEGER} step={1} value={roundCap}
            required aria-invalid={!validCap} aria-describedby={`${id}-cap-help`} onChange={event => setRoundCap(event.target.value)} />
        </label>
        <p id={`${id}-cap-help`} className={validCap ? "workflow-help" : "workflow-inline-error"}>{validCap ? "达到上限后会停下。需要继续时，可调整上限并恢复目标。" : "轮次上限必须为正整数。"}</p>
      </fieldset>
      {stale && <div className="workflow-notice" role="status"><p>目标已更新，请载入最新内容后再保存。</p><button type="button" className="workflow-button" disabled={pending} onClick={loadLatest}>载入最新目标</button></div>}
      {current?.blockedReason && <div className="workflow-notice" role="status"><strong>目标受阻：{current.blockedReason.code}</strong><p>{current.blockedReason.message}</p></div>}
      {current && <div className="workflow-goal-controls">
        {current.phase === "active" && armed ? <button type="button" className="workflow-button" disabled={pending} onClick={() => void run(() => pauseGoal(sessionId, current))}><Pause size={15} aria-hidden />暂停目标</button>
          : <button type="button" className="workflow-button" disabled={pending || exhausted} onClick={() => void run(async () => { resumeGoal(sessionId, current); await onStart(`继续完成当前目标：${current.objective}`); onClose(); })}><Play size={15} aria-hidden />继续目标</button>}
        <button type="button" className="workflow-button" disabled={pending} onClick={() => void run(() => { completeGoal(sessionId, current); onClose(); })}><Check size={15} aria-hidden />完成目标</button>
      </div>}
      {error && <p className="workflow-inline-error" role="alert">{error}</p>}
    </div>
    <footer className="workflow-dialog-footer">
      <button type="button" className="workflow-button" onClick={onClose}>取消</button>
      <button type="submit" className="workflow-button workflow-button-primary" disabled={pending || !objective.trim() || !validCap || stale || Boolean(unchanged)}>{current ? "保存目标" : "创建并开始"}</button>
    </footer>
  </form>;
}

function PlanEditor({ sessionId, workflow, busy, onClose, onStart }: { sessionId: string; workflow: SessionWorkflow; busy: boolean; onClose: () => void; onStart: WorkflowDialogsProps["onStart"] }) {
  const { plan } = workflow;
  const { pending, error, run } = useWorkflowAction();
  const [changing, setChanging] = useState(false);
  const [feedback, setFeedback] = useState("");
  const feedbackField = useRef<HTMLTextAreaElement>(null);
  const id = useId();
  const planning = plan.phase === "planning" || plan.phase === "awaiting-approval";
  const review = plan.phase === "awaiting-approval";
  useEffect(() => { setChanging(false); setFeedback(""); }, [plan.revision]);
  useEffect(() => { if (changing) feedbackField.current?.focus(); }, [changing]);
  const approve = () => {
    if (busy) return;
    return run(async () => {
      const approved = approvePlan(sessionId, plan.revision);
      await onStart(renderApprovedPlanPrompt(approved));
      onClose();
    });
  };
  const revise = (event: FormEvent) => {
    event.preventDefault();
    if (busy || !feedback.trim()) return;
    void run(async () => {
      const text = feedback.trim();
      requestPlanChanges(sessionId, text, plan.revision);
      await onStart(`请根据我的修改意见继续规划，重新提交计划后等待批准。\n\n修改意见：\n${text}`);
      onClose();
    });
  };
  return <div className="workflow-dialog-form" aria-busy={pending || busy}>
    <div className="workflow-dialog-body">
      <div className={`workflow-plan-state${review ? " workflow-plan-state-review" : ""}`} data-plan-phase={plan.phase}>
        <NotePencil size={16} aria-hidden />
        <span>{review ? "计划待批准" : plan.phase === "planning" ? "规划中 · 只读" : plan.phase === "approved" ? "计划已批准" : "规划模式未启用"}</span>
        {plan.markdown && <span className="workflow-plan-version">版本 {plan.revision}</span>}
      </div>
      <p className="workflow-help">{review ? "请审阅完整计划。批准后退出只读规划，按当前会话权限执行。" : planning ? "助手可阅读和分析，提交计划并获你批准后再执行。可在输入框继续描述需求。" : plan.phase === "approved" ? "计划已获批准。可以继续执行，也可以重新进入规划。" : "启用后，助手会先阅读与分析并提交计划，等待你明确批准。"}</p>
      {review && busy && <p className="workflow-help" role="status">当前会话仍在处理，结束后可批准计划或提交修改意见。</p>}
      {plan.markdown ? <article className="workflow-plan-document" aria-label="已提交计划" data-plan-preview={plan.revision}>
        <h3 className="workflow-plan-document-title">{plan.title || "执行计划"}</h3>
        <MarkdownView content={plan.markdown} />
      </article> : planning && <p className="workflow-plan-empty" role="status">等待助手提交计划。</p>}
      {plan.feedback && <div className="workflow-notice"><strong>修改意见</strong><p>{plan.feedback}</p></div>}
      {review && changing && <form id={`${id}-feedback-form`} className="workflow-feedback-form" onSubmit={revise}>
        <label className="workflow-field" htmlFor={`${id}-feedback`}><span>修改意见</span><textarea ref={feedbackField} id={`${id}-feedback`} rows={3} required disabled={pending} value={feedback} onChange={event => setFeedback(event.target.value)} placeholder="说明希望调整的内容" /></label>
      </form>}
      {error && <p className="workflow-inline-error" role="alert">{error}</p>}
    </div>
    <footer className="workflow-dialog-footer workflow-plan-footer">
      {planning && <button type="button" className="workflow-button workflow-button-quiet" disabled={pending} onClick={() => void run(() => { leavePlanMode(sessionId); onClose(); })}>退出规划模式</button>}
      <div className="workflow-dialog-decisions">
        {review ? changing ? <>
          <button type="button" className="workflow-button" disabled={pending} onClick={() => setChanging(false)}>取消修改</button>
          <button type="submit" form={`${id}-feedback-form`} className="workflow-button workflow-button-primary" disabled={pending || busy || !feedback.trim()}>提交修改意见</button>
        </> : <>
          <button type="button" className="workflow-button" disabled={pending} onClick={() => setChanging(true)}>要求修改计划</button>
          <button type="button" className="workflow-button workflow-button-primary" disabled={pending || busy} onClick={() => void approve()}>批准计划并执行</button>
        </> : planning ? <button type="button" className="workflow-button" onClick={onClose}>返回会话</button>
          : <button type="button" className="workflow-button workflow-button-primary" disabled={pending} onClick={() => void run(() => { enterPlanMode(sessionId); onClose(); })}>{plan.phase === "approved" ? "重新规划" : "启用规划模式"}</button>}
      </div>
    </footer>
  </div>;
}
