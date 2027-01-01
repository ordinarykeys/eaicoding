/** Model tools adapted from DSH tool-goal and plan-mode (MIT). See UPSTREAM.md. */
import type { ToolDefinition, ToolResult } from "@/types/llm";
import type { GoalRef, GoalState, WorkflowToolContext } from "./types";
import { MIN_BLOCKED_GOAL_ROUNDS, nonEmptyText, positiveInteger, WorkflowError } from "./state";
import { blockGoal, completeGoal, createGoal, editGoal, enterPlanMode, getGoalActivation, getSessionWorkflow, isGoalRoundClaimCurrent, pauseGoal, resumeGoal, submitPlan } from "./session";

export const WORKFLOW_TOOL_DEFINITIONS: ToolDefinition[] = [
  { name: "get_goal", description: "Read the current session goal, id, revision and process-local activation.", parameters: { type: "object", properties: {} } },
  { name: "create_goal", description: "Create a persisted goal from a direct human long-running request; automatic rounds retain current permissions.", parameters: { type: "object", properties: {
    objective: { type: "string", description: "Concrete completion objective inferred from the direct human request." },
    max_goal_rounds: { type: "number", description: "Positive safe-integer automatic round cap; default 256." },
  }, required: ["objective"] } },
  { name: "update_goal", description: "Update the current goal using its exact id/revision. Edit/pause/resume require direct human authority; the model cannot resume a paused goal. Complete/blocked also accept the exact automatic goal round.", parameters: { type: "object", properties: {
    goal_id: { type: "string", description: "Exact id from get_goal." }, revision: { type: "number", description: "Exact revision from get_goal." },
    action: { type: "string", enum: ["edit", "pause", "resume", "complete", "blocked"], description: "Lifecycle action." },
    objective: { type: "string", description: "Replacement objective, only for edit." },
    max_goal_rounds: { type: "number", description: "Replacement cap, only for edit." },
    blocked_reason: { type: "string", description: "Concrete repeated blocking condition, only for blocked; requires at least 3 automatic rounds." },
  }, required: ["goal_id", "revision", "action"] } },
  { name: "enter_plan_mode", description: "Enter read-only planning when the direct human requested planning. Workflow metadata remains available; environment writes are forbidden.", parameters: { type: "object", properties: {} } },
  { name: "exit_plan_mode", description: "Submit the complete markdown plan for explicit human review. This does not approve execution. End the turn and wait for the user to approve or request changes.", parameters: { type: "object", properties: {
    plan: { type: "string", description: "Complete markdown plan beginning with a # heading naming it." },
  }, required: ["plan"] } },
];
const names = new Set(WORKFLOW_TOOL_DEFINITIONS.map(tool => tool.name));
export function isWorkflowTool(name: string): boolean { return names.has(name); }
function fail(message: string, code = "WORKFLOW_INVALID_ARGUMENT"): never { throw new WorkflowError(message, code); }
function directHuman(ctx: WorkflowToolContext): boolean { return ctx.source === "human" && ctx.isSubagent !== true && typeof ctx.userInput === "string" && ctx.userInput.trim() !== ""; }
function requireHuman(ctx: WorkflowToolContext): void {
  if (!directHuman(ctx)) fail("This goal operation requires a direct human turn on the top-level session", "GOAL_AUTHORITY_REQUIRED");
}
function exactCompletionAuthority(ctx: WorkflowToolContext): "human" | "goal" {
  if (directHuman(ctx)) return "human";
  if (ctx.source === "goal" && !ctx.isSubagent && ctx.goalRound && isGoalRoundClaimCurrent(ctx.sessionId, ctx.goalRound)) return "goal";
  return fail("Complete/blocked require direct human input or the exact admitted goal round", "GOAL_AUTHORITY_REQUIRED");
}
function checkArguments(args: Record<string, unknown>, allowed: string[]): void {
  if (!args || typeof args !== "object" || Array.isArray(args)) fail("Tool arguments must be an object");
  const unknown = Object.keys(args).filter(key => !allowed.includes(key));
  if (unknown.length) fail("Unknown workflow argument(s): " + unknown.join(", "));
}
function goalValue(sessionId: string): unknown {
  const goal = getSessionWorkflow(sessionId).goal;
  return goal ? { goal, activation: getGoalActivation(sessionId) } : { goal: null };
}
function currentRef(args: Record<string, unknown>): GoalRef {
  const id = nonEmptyText(args.goal_id, "goal_id");
  if (id !== args.goal_id) fail("goal_id must be normalized");
  return { id, revision: positiveInteger(args.revision, "revision") };
}
function ensureOnly(args: Record<string, unknown>, action: string): void {
  for (const key of ["objective", "max_goal_rounds"]) if (args[key] !== undefined && action !== "edit") fail(`${key} is only valid with edit`);
  if (args.blocked_reason !== undefined && action !== "blocked") fail("blocked_reason is only valid with blocked");
}

/** Trust ctx from the host runner, never from model args, transcript role, or tool output. */
export async function executeWorkflowTool(name: string, args: Record<string, unknown>, ctx: WorkflowToolContext): Promise<ToolResult> {
  const startedAt = Date.now();
  let content: unknown;
  try {
    if (ctx.signal?.aborted) fail("Workflow action was stopped", "WORKFLOW_ABORTED");
    if (!isWorkflowTool(name)) fail("Unknown workflow tool: " + name, "WORKFLOW_TOOL_NOT_FOUND");
    getSessionWorkflow(ctx.sessionId);
    switch (name) {
      case "get_goal":
        checkArguments(args, []); content = goalValue(ctx.sessionId); break;
      case "create_goal":
        checkArguments(args, ["objective", "max_goal_rounds"]); requireHuman(ctx);
        createGoal(ctx.sessionId, { objective: nonEmptyText(args.objective, "objective"),
          ...(args.max_goal_rounds === undefined ? {} : { maxGoalRounds: positiveInteger(args.max_goal_rounds, "max_goal_rounds") }) });
        content = goalValue(ctx.sessionId); break;
      case "update_goal": {
        checkArguments(args, ["goal_id", "revision", "action", "objective", "max_goal_rounds", "blocked_reason"]);
        const ref = currentRef(args);
        const action = nonEmptyText(args.action, "action");
        if (!["edit", "pause", "resume", "complete", "blocked"].includes(action)) fail("Unknown goal action: " + action);
        ensureOnly(args, action);
        if (action === "edit") {
          requireHuman(ctx);
          editGoal(ctx.sessionId, {
            ...(args.objective === undefined ? {} : { objective: nonEmptyText(args.objective, "objective") }),
            ...(args.max_goal_rounds === undefined ? {} : { maxGoalRounds: positiveInteger(args.max_goal_rounds, "max_goal_rounds") }),
          }, ref);
        } else if (action === "pause" || action === "resume") {
          requireHuman(ctx);
          if (action === "resume" && getSessionWorkflow(ctx.sessionId).goal?.phase === "paused") fail("A paused goal must be resumed by the user in the goal controls", "GOAL_RESUME_PAUSED");
          if (action === "pause") pauseGoal(ctx.sessionId, ref); else resumeGoal(ctx.sessionId, ref);
        } else {
          const authority = exactCompletionAuthority(ctx);
          if (action === "complete") completeGoal(ctx.sessionId, ref);
          else {
            const reason = nonEmptyText(args.blocked_reason, "blocked_reason");
            const goal = getSessionWorkflow(ctx.sessionId).goal as GoalState;
            if (authority === "goal" && goal.roundsStarted < MIN_BLOCKED_GOAL_ROUNDS) fail("Blocked requires at least 3 consecutive goal rounds", "GOAL_BLOCK_THRESHOLD");
            blockGoal(ctx.sessionId, { code: "model-reported", message: reason }, ref);
          }
        }
        content = goalValue(ctx.sessionId); break;
      }
      case "enter_plan_mode":
        checkArguments(args, []); requireHuman(ctx); enterPlanMode(ctx.sessionId);
        content = { planMode: true, requiresUserApproval: false }; break;
      case "exit_plan_mode": {
        checkArguments(args, ["plan"]);
        if (ctx.isSubagent || (ctx.source !== "human" && ctx.source !== "goal")) fail("Plan submission requires a live root workflow turn", "PLAN_AUTHORITY_REQUIRED");
        const workflow = submitPlan(ctx.sessionId, nonEmptyText(args.plan, "plan"));
        content = { approved: false, requiresUserApproval: true, plan: workflow.plan,
          message: "Plan submitted for human review. Plan mode remains read-only. End this turn and wait for explicit approval." };
        break;
      }
    }
    return { toolCallId: ctx.toolCallId ?? "", toolName: name, ok: true, content, durationMs: Date.now() - startedAt };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { toolCallId: ctx.toolCallId ?? "", toolName: name, ok: false, error: message,
      content: { code: error instanceof WorkflowError ? error.code : "WORKFLOW_FAILED", message }, durationMs: Date.now() - startedAt };
  }
}
