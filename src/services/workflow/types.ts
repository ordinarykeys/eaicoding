/** Adapted from DeepSeek Harness goal/types.ts (MIT). See UPSTREAM.md. */
export type GoalPhase = "active" | "paused" | "blocked" | "complete";
export type GoalActivation = "armed" | "disarmed";
export interface GoalRef { id: string; revision: number }
export interface GoalBlockReason { code: string; message: string }
export interface CreateGoalRequest { objective: string; maxGoalRounds?: number }
export interface EditGoalRequest { objective?: string; maxGoalRounds?: number }

/** Durable state only. Automatic authority is deliberately process-local. */
export interface GoalState extends GoalRef {
  objective: string;
  phase: GoalPhase;
  maxGoalRounds: number;
  roundsStarted: number;
  createdAt: number;
  updatedAt: number;
  blockedReason?: GoalBlockReason;
}

export type PlanPhase = "off" | "planning" | "awaiting-approval" | "approved";
export interface PlanState {
  phase: PlanPhase;
  revision: number;
  markdown: string;
  title: string;
  feedback?: string;
  updatedAt: number;
}
export interface SessionWorkflow {
  version: 1;
  goal: GoalState | null;
  plan: PlanState;
}

export interface GoalRoundClaim { goalId: string; revision: number; round: number }
export type GoalRunOutcome = "answer" | "max_steps" | "error" | "aborted" | "needs_input";
export interface GoalRoundConditions {
  idle: boolean;
  lastOutcome?: GoalRunOutcome;
  stopping?: boolean;
  competingQueued?: boolean;
  checkpointReady?: boolean;
  planPending?: boolean;
  pendingRound?: GoalRoundClaim | null;
}
export interface GoalRoundReservation {
  goal: GoalState;
  claim: GoalRoundClaim;
  prompt: string;
}

/** Host-supplied authority, never read from model arguments or user-role text. */
export interface WorkflowToolContext {
  sessionId: string;
  userInput: string;
  source?: "human" | "goal" | "runtime";
  goalRound?: GoalRoundClaim;
  isSubagent?: boolean;
  toolCallId?: string;
  signal?: AbortSignal;
}
