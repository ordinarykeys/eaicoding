/** Goal lifecycle/CAS and plan review adapted from DSH (MIT). See UPSTREAM.md. */
import type { CreateGoalRequest, EditGoalRequest, GoalBlockReason, GoalPhase, GoalRef, GoalState, PlanState, SessionWorkflow } from "./types";

export const DEFAULT_MAX_GOAL_ROUNDS = 256;
export const MIN_BLOCKED_GOAL_ROUNDS = 3;
export class WorkflowError extends Error {
  constructor(message: string, readonly code: string) { super(message); this.name = "WorkflowError"; }
}
export const EMPTY_WORKFLOW: SessionWorkflow = Object.freeze({
  version: 1, goal: null,
  plan: Object.freeze({ phase: "off", revision: 0, markdown: "", title: "", updatedAt: 0 }),
});

function invalid(message: string, code = "WORKFLOW_INVALID_STATE"): never { throw new WorkflowError(message, code); }
export function positiveInteger(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) invalid(`${name} must be a positive safe integer`, "WORKFLOW_INVALID_ARGUMENT");
  return value;
}
function nonNegative(value: unknown): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value >= 0; }
function record(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }
export function nonEmptyText(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "") invalid(`${name} must be non-empty text`, "WORKFLOW_INVALID_ARGUMENT");
  return value.trim();
}
function nextRevision(value: number): number { return positiveInteger(value + 1, "revision"); }
export function validateGoal(goal: unknown): asserts goal is GoalState {
  if (!record(goal) || typeof goal.id !== "string" || goal.id.trim() === "" || goal.id !== goal.id.trim()
    || typeof goal.objective !== "string" || goal.objective.trim() === "" || goal.objective !== goal.objective.trim()
    || !["active", "paused", "blocked", "complete"].includes(String(goal.phase))
    || !nonNegative(goal.roundsStarted) || !nonNegative(goal.createdAt) || !nonNegative(goal.updatedAt)
    || goal.updatedAt < goal.createdAt) invalid("Persisted goal state is invalid");
  positiveInteger(goal.revision, "revision"); positiveInteger(goal.maxGoalRounds, "maxGoalRounds");
  if (goal.phase === "blocked") {
    const reason = goal.blockedReason;
    if (!record(reason) || typeof reason.code !== "string" || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(reason.code)
      || typeof reason.message !== "string" || reason.message.trim() === "" || reason.message !== reason.message.trim()) invalid("Blocked goal requires a normalized reason");
  } else if (goal.blockedReason !== undefined) invalid("Only blocked goals may have a blocked reason");
}
export function validateWorkflow(value: unknown): asserts value is SessionWorkflow {
  if (!record(value) || value.version !== 1 || !("goal" in value) || !record(value.plan)) invalid("Persisted workflow state is invalid");
  if (value.goal !== null) validateGoal(value.goal);
  const plan = value.plan;
  if (!["off", "planning", "awaiting-approval", "approved"].includes(String(plan.phase))
    || !nonNegative(plan.revision) || !nonNegative(plan.updatedAt) || typeof plan.markdown !== "string"
    || typeof plan.title !== "string" || (plan.feedback !== undefined && typeof plan.feedback !== "string")) invalid("Persisted plan state is invalid");
  if ((plan.phase === "awaiting-approval" || plan.phase === "approved") && !/^#\s+\S/.test(plan.markdown.trim())) invalid("Submitted plan requires a markdown heading");
}
export function expectGoal(current: GoalState | null, ref?: GoalRef): GoalState {
  if (current === null) invalid("This session has no goal", "GOAL_NOT_FOUND");
  validateGoal(current);
  if (ref && (current.id !== ref.id || current.revision !== ref.revision)) invalid("Goal has changed; read its current revision before updating", "GOAL_STALE_REVISION");
  return current;
}

export function createGoalState(current: GoalState | null, request: CreateGoalRequest, id: string, now: number): GoalState {
  if (current) { validateGoal(current); if (current.phase !== "complete") invalid("Complete or clear the current goal before replacing it", "GOAL_ALREADY_EXISTS"); }
  const objective = nonEmptyText(request.objective, "objective");
  const maxGoalRounds = positiveInteger(request.maxGoalRounds ?? DEFAULT_MAX_GOAL_ROUNDS, "maxGoalRounds");
  return { id, revision: 1, objective, phase: "active", maxGoalRounds, roundsStarted: 0, createdAt: now, updatedAt: now };
}
export function editGoalState(current: GoalState | null, request: EditGoalRequest, ref?: GoalRef, now = Date.now()): GoalState {
  const goal = expectGoal(current, ref);
  if (request.objective === undefined && request.maxGoalRounds === undefined) invalid("Goal edit needs objective or maxGoalRounds", "WORKFLOW_INVALID_ARGUMENT");
  return { ...goal, revision: nextRevision(goal.revision), updatedAt: Math.max(now, goal.updatedAt),
    ...(request.objective === undefined ? {} : { objective: nonEmptyText(request.objective, "objective") }),
    ...(request.maxGoalRounds === undefined ? {} : { maxGoalRounds: positiveInteger(request.maxGoalRounds, "maxGoalRounds") }),
  };
}
export function transitionGoalState(current: GoalState | null, phase: GoalPhase, ref?: GoalRef, reason?: GoalBlockReason, now = Date.now()): GoalState {
  const goal = expectGoal(current, ref);
  const allowed: Record<GoalPhase, GoalPhase[]> = { active: ["active", "paused", "blocked"], paused: ["active"], blocked: ["active"], complete: ["active", "paused", "blocked"] };
  if (!allowed[phase].includes(goal.phase)) invalid(`Cannot change goal from ${goal.phase} to ${phase}`, "GOAL_INVALID_TRANSITION");
  if (phase === "active" && goal.roundsStarted >= goal.maxGoalRounds) invalid("Goal round cap is exhausted; increase it before resuming", "GOAL_ROUND_LIMIT");
  const { blockedReason: _oldReason, ...retained } = goal;
  const next: GoalState = { ...retained, phase, revision: nextRevision(goal.revision), updatedAt: Math.max(now, goal.updatedAt) };
  if (phase === "blocked") next.blockedReason = { code: nonEmptyText(reason?.code, "blockedReason.code"), message: nonEmptyText(reason?.message, "blockedReason.message") };
  validateGoal(next); return next;
}

export function isPlanMode(workflow: SessionWorkflow | undefined): boolean {
  return workflow?.plan.phase === "planning" || workflow?.plan.phase === "awaiting-approval";
}
export function changePlanState(current: PlanState, phase: "off" | "planning", now = Date.now()): PlanState {
  return { ...current, phase, revision: nextRevision(current.revision), updatedAt: Math.max(now, current.updatedAt), feedback: undefined };
}
export function submitPlanState(current: PlanState, markdown: unknown, now = Date.now()): PlanState {
  if (current.phase !== "planning" && current.phase !== "awaiting-approval") invalid("Submit a plan only while plan mode is active", "PLAN_NOT_ACTIVE");
  const plan = nonEmptyText(markdown, "plan");
  const heading = /^#\s+(\S[^\r\n]*)/.exec(plan);
  if (!heading) invalid("Plan must start with a # heading naming it", "PLAN_INVALID_DOCUMENT");
  return { phase: "awaiting-approval", revision: nextRevision(current.revision), markdown: plan, title: heading[1].trim(), updatedAt: Math.max(now, current.updatedAt) };
}
export function reviewPlanState(current: PlanState, expectedRevision: number, approved: boolean, feedback = "", now = Date.now()): PlanState {
  positiveInteger(expectedRevision, "plan revision");
  if (current.revision !== expectedRevision) invalid("Plan changed; review its current revision", "PLAN_STALE_REVISION");
  if (current.phase !== "awaiting-approval") invalid("There is no plan awaiting approval", "PLAN_NOT_AWAITING_APPROVAL");
  return { ...current, phase: approved ? "approved" : "planning", revision: nextRevision(current.revision),
    feedback: approved ? undefined : nonEmptyText(feedback, "feedback"), updatedAt: Math.max(now, current.updatedAt) };
}
