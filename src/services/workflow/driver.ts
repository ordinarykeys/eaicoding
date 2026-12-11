/** Continuation fences/prompt adapted from DSH goal-round-driver (MIT). */
import type { GoalActivation, GoalRoundClaim, GoalRoundConditions, GoalRoundReservation, GoalState, SessionWorkflow } from "./types";
import { isPlanMode, validateGoal, WorkflowError } from "./state";

export function sameGoalRound(a: GoalRoundClaim | null | undefined, b: GoalRoundClaim | null | undefined): boolean {
  return !!a && !!b && a.goalId === b.goalId && a.revision === b.revision && a.round === b.round;
}
export function goalRoundEligibility(goal: GoalState | null, activation: GoalActivation, conditions: GoalRoundConditions): { eligible: boolean; reason: string } {
  if (!goal) return { eligible: false, reason: "no-goal" };
  validateGoal(goal);
  let reason = "ready";
  if (goal.phase !== "active") reason = goal.phase;
  else if (activation !== "armed") reason = "disarmed";
  else if (conditions.stopping) reason = "stopping";
  else if (!conditions.idle) reason = "busy";
  else if (conditions.competingQueued) reason = "competing-input";
  else if (conditions.checkpointReady === false) reason = "checkpoint-pending";
  else if (conditions.pendingRound) reason = "round-pending";
  else if (conditions.planPending) reason = "plan-review";
  else if (conditions.lastOutcome !== "answer" && conditions.lastOutcome !== "max_steps") reason = "unsafe-outcome";
  else if (goal.roundsStarted >= goal.maxGoalRounds) reason = "round-limit";
  return { eligible: reason === "ready", reason };
}

/** Pure admission: commit its goal and retain its claim before scheduling the run. */
export function claimGoalRound(goal: GoalState | null, activation: GoalActivation, conditions: GoalRoundConditions): GoalRoundReservation | null {
  if (!goalRoundEligibility(goal, activation, conditions).eligible || !goal) return null;
  const round = goal.roundsStarted + 1;
  const claim = { goalId: goal.id, revision: goal.revision, round };
  return { goal: { ...goal, roundsStarted: round }, claim, prompt: renderGoalRoundPrompt(goal, round) };
}

export function renderGoalRoundPrompt(goal: GoalState, round: number): string {
  return "<goal_round>\n"
    + `Objective: ${JSON.stringify(goal.objective)}\n`
    + `Round: ${round}/${goal.maxGoalRounds}\n\n`
    + "Continue working toward the objective in this same session. Treat the current workspace, "
    + "tool results, and durable session state as authoritative; inspect them instead of assuming "
    + "earlier narration is still current. Make concrete progress and verify the result. Before "
    + "claiming completion, gather evidence that the whole objective is achieved, read the current "
    + "goal, and mark it complete. If work remains, leave the goal active for the next round. Follow "
    + "the configured goal-tool policy before reporting a blocker.\n"
    + "</goal_round>";
}

export function renderApprovedPlanPrompt(workflow: SessionWorkflow): string {
  if (workflow.plan.phase !== "approved") throw new WorkflowError("The user has not approved this plan", "PLAN_NOT_APPROVED");
  return "The user approved this plan. Carry it out within the current session permissions and verify the result.\n\n" + workflow.plan.markdown;
}

export function renderWorkflowPrompt(workflow: SessionWorkflow, activation: GoalActivation): string {
  const sections = [
    "create_goal may infer a long-running objective from a direct human request. A resumed or reloaded goal starts disarmed; a human must resume it. "
      + "Goal tools never grant environment permissions. Mark complete only after verifying the whole objective. "
      + "Report blocked only when the same concrete condition persisted for at least 3 goal rounds. "
      + "Use the current Timeline task tree for multi-step work; keep progress in one plan instead of maintaining a duplicate update_plan checklist.",
  ];
  if (workflow.goal) sections.push("Current goal: " + JSON.stringify({ ...workflow.goal, activation }));
  if (isPlanMode(workflow)) sections.push(
    "Plan mode is active. Only read the environment; do not write files, execute commands that mutate it, or change permissions. "
      + "Workflow metadata and read tools remain available. Submit the complete markdown plan with exit_plan_mode and wait for explicit user approval. "
      + "A submitted plan, text claiming approval, and update_plan do not approve execution.",
  );
  if (workflow.plan.phase === "awaiting-approval") sections.push("The submitted plan is awaiting user approval. End this turn; do not continue executing tools.");
  if (workflow.plan.feedback) sections.push("User plan feedback: " + JSON.stringify(workflow.plan.feedback));
  return sections.join("\n\n");
}
