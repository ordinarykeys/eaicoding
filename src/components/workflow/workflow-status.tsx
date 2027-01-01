/** Adapted from DSH GoalBar.tsx, PlanModeControl.tsx and PlanReviewOpen (MIT). See UPSTREAM.md. */
import { useEffect, useRef } from "react";
import { Check, NotePencil, Pause, PencilSimple, Play, Target } from "@phosphor-icons/react";
import { completeGoal, pauseGoal, resumeGoal } from "@/services/workflow/session";
import { goalPhaseLabel, useWorkflow, useWorkflowAction } from "./use-workflow";
import type { WorkflowAction } from "./workflow-dialogs";
import "@/styles/workflow.css";

export interface WorkflowStatusProps {
  sessionId: string | null;
  onContinue?: () => void | Promise<void>;
  onOpen: (action: Exclude<WorkflowAction, null>) => void;
}

export function WorkflowStatus(props: WorkflowStatusProps) {
  if (!props.sessionId) return null;
  return <SessionWorkflowStatus key={props.sessionId} {...props} sessionId={props.sessionId} />;
}

function SessionWorkflowStatus({ sessionId, onContinue, onOpen }: WorkflowStatusProps & { sessionId: string }) {
  const { workflow, activation } = useWorkflow(sessionId);
  const { pending, error, run } = useWorkflowAction();
  const openedReview = useRef<number | null>(null);
  const plan = workflow?.plan;
  useEffect(() => {
    if (plan?.phase !== "awaiting-approval" || openedReview.current === plan.revision) return;
    // Let a previous Session's dialog cleanup finish before opening this review.
    const frame = requestAnimationFrame(() => {
      openedReview.current = plan.revision;
      onOpen("plan");
    });
    return () => cancelAnimationFrame(frame);
  }, [plan?.phase, plan?.revision, onOpen]);
  if (!workflow) return null;
  const goal = workflow.goal?.phase === "complete" ? null : workflow.goal;
  const visiblePlan = plan && (plan.phase !== "off" || Boolean(plan.markdown));
  if (!goal && !visiblePlan) return null;
  const armed = activation === "armed";
  const exhausted = Boolean(goal && goal.roundsStarted >= goal.maxGoalRounds);
  const pause = goal?.phase === "active" && armed;
  const continueGoal = () => run(async () => {
    if (!goal) return;
    resumeGoal(sessionId, { id: goal.id, revision: goal.revision });
    await onContinue?.();
  });
  return <section className="workflow-status" aria-label="会话工作流" data-workflow-status>
    {goal && <div className="workflow-goal-bar" data-goal-bar data-goal-phase={goal.phase} data-goal-activation={activation}>
      <Target size={16} className="workflow-goal-glyph" aria-hidden />
      <span className="workflow-phase-label">{goalPhaseLabel(goal.phase, armed, exhausted)}</span>
      <button type="button" className="workflow-objective" aria-label="查看目标" onClick={() => onOpen("goal")}>{goal.objective}</button>
      <span className="workflow-rounds" aria-label={`自动继续已用 ${goal.roundsStarted} 轮，上限 ${goal.maxGoalRounds} 轮`}>{goal.roundsStarted} / {goal.maxGoalRounds}</span>
      <div className="workflow-icon-actions">
        <button type="button" className="workflow-icon-button" aria-label="编辑目标" disabled={pending} onClick={() => onOpen("goal")}><PencilSimple size={15} aria-hidden /></button>
        {pause ? <button type="button" className="workflow-icon-button" aria-label="暂停目标" disabled={pending} onClick={() => void run(() => pauseGoal(sessionId, goal))}><Pause size={15} aria-hidden /></button>
          : <button type="button" className="workflow-icon-button" aria-label="继续目标" disabled={pending || exhausted} onClick={() => void continueGoal()}><Play size={15} aria-hidden /></button>}
        <button type="button" className="workflow-icon-button" aria-label="完成目标" disabled={pending} onClick={() => void run(() => completeGoal(sessionId, goal))}><Check size={15} aria-hidden /></button>
      </div>
    </div>}
    {visiblePlan && <div className="workflow-plan-bar" data-plan-phase={plan.phase}>
      <button type="button" className="workflow-plan-chip" aria-label={plan.phase === "awaiting-approval" ? "查看并批准计划" : "查看规划模式"} onClick={() => onOpen("plan")}>
        <NotePencil size={15} aria-hidden />{plan.phase === "awaiting-approval" ? "计划待批准" : plan.phase === "planning" ? "规划中 · 只读" : plan.phase === "approved" ? "计划已批准" : "已提交计划"}
      </button>
      <span className="workflow-plan-summary">{plan.title || "先规划，再执行"}</span>
      {plan.phase === "awaiting-approval" && <button type="button" className="workflow-text-button" onClick={() => onOpen("plan")}>审阅计划</button>}
    </div>}
    {error && <p className="workflow-inline-error" role="alert">{error}</p>}
  </section>;
}
