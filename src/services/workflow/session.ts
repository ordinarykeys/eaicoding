/** Session adapter for DSH goal/plan mechanisms. MIT; see UPSTREAM.md. */
import { nanoid } from "nanoid";
import { useChatStore } from "@/stores/chat";
import type { CreateGoalRequest, EditGoalRequest, GoalActivation, GoalBlockReason, GoalRef, GoalRoundClaim, GoalRoundConditions, GoalRoundReservation, GoalRunOutcome, GoalState, SessionWorkflow } from "./types";
import { changePlanState, createGoalState, editGoalState, EMPTY_WORKFLOW, expectGoal, isPlanMode, reviewPlanState, submitPlanState, transitionGoalState, validateWorkflow, WorkflowError } from "./state";
import { claimGoalRound, goalRoundEligibility, sameGoalRound } from "./driver";
export { DEFAULT_MAX_GOAL_ROUNDS, isPlanMode, WorkflowError } from "./state";
export { renderApprovedPlanPrompt, renderGoalRoundPrompt, renderWorkflowPrompt } from "./driver";

interface RuntimeGoal { snapshot: GoalState; activation: GoalActivation; pendingRound: GoalRoundClaim | null; lastOutcome?: GoalRunOutcome }
const runtimeGoals = new Map<string, RuntimeGoal>();
const activationListeners = new Set<(sessionId: string) => void>();
export function subscribeGoalActivation(listener: (sessionId: string) => void): () => void {
  activationListeners.add(listener); return () => { activationListeners.delete(listener); };
}
function publish(sessionId: string): void { for (const listener of activationListeners) listener(sessionId); }
export function getSessionWorkflow(sessionId: string): SessionWorkflow {
  const session = useChatStore.getState().sessions.find(item => item.id === sessionId);
  if (!session) throw new WorkflowError("Session no longer exists", "WORKFLOW_SESSION_NOT_FOUND");
  const workflow = session.workflow ?? EMPTY_WORKFLOW;
  validateWorkflow(workflow); return workflow;
}
function runtimeFor(sessionId: string, goal: GoalState | null): RuntimeGoal | undefined {
  const runtime = runtimeGoals.get(sessionId);
  // Hydration/replacement never inherits process-local authority, even for the same id/revision.
  return runtime && runtime.snapshot === goal ? runtime : undefined;
}
export function getGoalActivation(sessionId: string): GoalActivation {
  const session = useChatStore.getState().sessions.find(item => item.id === sessionId);
  const goal = session?.workflow?.goal ?? null;
  return goal?.phase === "active" ? runtimeFor(sessionId, goal)?.activation ?? "disarmed" : "disarmed";
}
function commit(sessionId: string, workflow: SessionWorkflow, activation?: GoalActivation, pendingRound?: GoalRoundClaim | null, lastOutcome?: GoalRunOutcome): SessionWorkflow {
  validateWorkflow(workflow);
  const before = runtimeGoals.get(sessionId);
  const previous = getSessionWorkflow(sessionId);
  const active = activation ?? getGoalActivation(sessionId);
  const runtime = runtimeFor(sessionId, previous.goal);
  if (workflow.goal) runtimeGoals.set(sessionId, { snapshot: workflow.goal, activation: active, pendingRound: pendingRound === undefined ? (workflow.goal === previous.goal ? runtime?.pendingRound ?? null : null) : pendingRound, lastOutcome: lastOutcome ?? runtime?.lastOutcome });
  else runtimeGoals.delete(sessionId);
  try { useChatStore.getState().updateSession(sessionId, { workflow }); }
  catch (error) { if (before) runtimeGoals.set(sessionId, before); else runtimeGoals.delete(sessionId); throw error; }
  publish(sessionId); return workflow;
}
function commitGoal(sessionId: string, goal: GoalState, activation: GoalActivation): GoalState {
  commit(sessionId, { ...getSessionWorkflow(sessionId), goal }, activation); return goal;
}

export function createGoal(sessionId: string, request: CreateGoalRequest): GoalState {
  const workflow = getSessionWorkflow(sessionId);
  const goal = createGoalState(workflow.goal, request, "goal_" + nanoid(), Date.now());
  return commitGoal(sessionId, goal, "armed");
}
export function editGoal(sessionId: string, request: EditGoalRequest, ref?: GoalRef): GoalState {
  return commitGoal(sessionId, editGoalState(getSessionWorkflow(sessionId).goal, request, ref), getGoalActivation(sessionId));
}
export function pauseGoal(sessionId: string, ref?: GoalRef): GoalState {
  return commitGoal(sessionId, transitionGoalState(getSessionWorkflow(sessionId).goal, "paused", ref), "disarmed");
}
export function resumeGoal(sessionId: string, ref?: GoalRef): GoalState {
  const current = expectGoal(getSessionWorkflow(sessionId).goal, ref);
  if (current.phase === "active" && getGoalActivation(sessionId) === "armed") throw new WorkflowError("Goal is already active and armed", "GOAL_INVALID_TRANSITION");
  return commitGoal(sessionId, transitionGoalState(current, "active", ref), "armed");
}
export function completeGoal(sessionId: string, ref?: GoalRef): GoalState {
  return commitGoal(sessionId, transitionGoalState(getSessionWorkflow(sessionId).goal, "complete", ref), "disarmed");
}
export function blockGoal(sessionId: string, reason: GoalBlockReason, ref?: GoalRef): GoalState {
  return commitGoal(sessionId, transitionGoalState(getSessionWorkflow(sessionId).goal, "blocked", ref, reason), "disarmed");
}
export function clearGoal(sessionId: string, ref?: GoalRef): void {
  const workflow = getSessionWorkflow(sessionId); expectGoal(workflow.goal, ref);
  commit(sessionId, { ...workflow, goal: null }, "disarmed");
}

/** Called on Stop/unmount/queue failure. Preserves the durable phase; never restarts it. */
export function stopGoalContinuation(sessionId: string): void {
  const workflow = getSessionWorkflow(sessionId);
  if (workflow.goal) runtimeGoals.set(sessionId, { snapshot: workflow.goal, activation: "disarmed", pendingRound: null });
  else runtimeGoals.delete(sessionId);
  publish(sessionId);
}
export const disarmGoal = stopGoalContinuation;

export function enterPlanMode(sessionId: string): SessionWorkflow {
  const workflow = getSessionWorkflow(sessionId);
  if (isPlanMode(workflow)) return workflow;
  return commit(sessionId, { ...workflow, plan: changePlanState(workflow.plan, "planning") });
}
export function leavePlanMode(sessionId: string): SessionWorkflow {
  const workflow = getSessionWorkflow(sessionId);
  if (workflow.plan.phase === "off") return workflow;
  // Explicit user exit does not approve a submitted document or rearm a stopped goal.
  return commit(sessionId, { ...workflow, plan: changePlanState(workflow.plan, "off") });
}
export function submitPlan(sessionId: string, markdown: string): SessionWorkflow {
  const workflow = getSessionWorkflow(sessionId);
  return commit(sessionId, { ...workflow, plan: submitPlanState(workflow.plan, markdown) });
}
/** UI only: there is deliberately no model-facing approval tool. */
export function approvePlan(sessionId: string, expectedRevision: number): SessionWorkflow {
  const workflow = getSessionWorkflow(sessionId);
  const plan = reviewPlanState(workflow.plan, expectedRevision, true);
  const activation = workflow.goal?.phase === "active" && workflow.goal.roundsStarted < workflow.goal.maxGoalRounds ? "armed" : "disarmed";
  return commit(sessionId, { ...workflow, plan }, activation);
}
export function requestPlanChanges(sessionId: string, feedback: string, expectedRevision: number): SessionWorkflow {
  const workflow = getSessionWorkflow(sessionId);
  return commit(sessionId, { ...workflow, plan: reviewPlanState(workflow.plan, expectedRevision, false, feedback) });
}

/** Synchronous store commit + process-local reservation make repeated idle callbacks idempotent. */
export function claimNextGoalRound(sessionId: string, conditions: GoalRoundConditions): GoalRoundReservation | null {
  const workflow = getSessionWorkflow(sessionId);
  const runtime = runtimeFor(sessionId, workflow.goal);
  const checked = { ...conditions, lastOutcome: conditions.lastOutcome ?? runtime?.lastOutcome,
    pendingRound: runtime?.pendingRound ?? conditions.pendingRound,
    planPending: workflow.plan.phase === "awaiting-approval" || conditions.planPending };
  const eligibility = goalRoundEligibility(workflow.goal, getGoalActivation(sessionId), checked);
  if (eligibility.reason === "round-limit" && workflow.goal) {
    blockGoal(sessionId, { code: "round-limit", message: `Goal reached its configured limit of ${workflow.goal.maxGoalRounds} rounds.` }, workflow.goal);
    return null;
  }
  const reservation = claimGoalRound(workflow.goal, getGoalActivation(sessionId), checked);
  if (!reservation) return null;
  commit(sessionId, { ...workflow, goal: reservation.goal }, "armed", reservation.claim, checked.lastOutcome);
  return reservation;
}
export function isGoalRoundClaimCurrent(sessionId: string, claim: GoalRoundClaim): boolean {
  const workflow = getSessionWorkflow(sessionId);
  const goal = workflow.goal;
  return !!goal && goal.phase === "active" && getGoalActivation(sessionId) === "armed"
    && goal.id === claim.goalId && goal.revision === claim.revision && goal.roundsStarted === claim.round
    && sameGoalRound(runtimeFor(sessionId, goal)?.pendingRound, claim);
}
/** Every run completion must be recorded before another round is considered. */
export function finishGoalRun(sessionId: string, outcome: GoalRunOutcome, claim?: GoalRoundClaim): boolean {
  const workflow = getSessionWorkflow(sessionId);
  const goal = workflow.goal;
  if (!goal) return false;
  const runtime = runtimeFor(sessionId, goal);
  if (!runtime || (claim ? !isGoalRoundClaimCurrent(sessionId, claim) : !!runtime.pendingRound)) return false;
  const activation = outcome === "answer" || outcome === "max_steps" ? runtime.activation : "disarmed";
  runtimeGoals.set(sessionId, { snapshot: goal, activation, pendingRound: null, lastOutcome: outcome });
  publish(sessionId); return true;
}
