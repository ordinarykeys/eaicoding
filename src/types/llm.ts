import type { TimelineState } from "@/services/timeline/types";
import type { SessionWorkflow } from "@/services/workflow/types";
import type { PermissionMode } from "@/services/permissions";
import type { RetryPolicyConfig } from "../../runtime/llm-errors.mjs";

export type LLMProvider = string;

export type LLMProtocol = "openai-chat-completions" | "openai-responses" | "anthropic-messages" | "google-generative-ai" | "bedrock-converse" | "pi-ai";

export interface LLMConfig {
  profileId?: string;
  reasoningEffort?: string;
  retryPolicy?: RetryPolicyConfig;
  modelMetadata?: Record<string, unknown>;
  provider: LLMProvider;
  protocol: LLMProtocol;
  /** Kept for legacy provider fixtures; desktop account requests leave this empty. */
  apiKey: string;
  baseUrl: string;
  model: string;
  maxTokens?: number;
  contextWindow?: number;
  foldHistoryForTurnLimit?: boolean;
  temperature?: number;
  systemPrompt?: string;
  /** Whether the selected model accepts image input content. */
  inputModalities?: string[];
}

export type ChatRole = "user" | "assistant" | "system" | "tool";

/** Immutable reference to a complete, session-scoped tool result. */
export interface ToolOutputReference {
  ref: string;
  bytes: number;
  sha256: string;
  lineCount: number;
}

export interface ChatMessage {
  id: string;
  role: ChatRole;
  /** Distinguishes user input from runtime reminders carried in user-role messages. */
  contextOrigin?: 'user' | 'runtime';
  content: string;
  /** Durable user image references; bytes are loaded only when building a model request. */
  images?: ChatImage[];
  /** Native Git checkpoint captured before this user message was admitted. */
  historyCheckpointId?: string;
  historyWorkspaceRoot?: string;
  historyBroadChanges?: boolean;
  timestamp: number;
  isStreaming?: boolean;
  /** Linked tool-call id when role === "tool" */
  toolCallId?: string;
  /** Tool name when role === "tool" */
  toolName?: string;
  toolOutputRef?: ToolOutputReference;
  toolOutputCompacted?: boolean;
  toolOutputStatus?: "success" | "failed" | "unknown";
  /** Pending tool calls emitted by assistant during this turn */
  toolCalls?: ToolCall[];
  /** Provider replay state for the current tool sequence; never shown as answer text. */
  providerMessage?: unknown;
  reasoningContent?: string;
  /** Optional structured trace produced by the agent runner */
  agentTrace?: AgentTrace;
  /** Transient tool currently executing in this assistant turn. */
  activeToolCallId?: string;
}

export interface ChatImage {
  id: string;
  name: string;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  bytes: number;
  sha256: string;
  width: number;
  height: number;
}

export interface ChatSession {
  id: string;
  title: string;
  messages: ChatMessage[];
  createdAt: number;
  updatedAt: number;
  /** Archived sessions retain their transcript and native Git history. */
  archivedAt?: number;
  config?: Partial<LLMConfig>;
  workspacePath?: string;
  permissionMode?: PermissionMode;
  workflow?: SessionWorkflow;
  timeline?: TimelineState;
}

export interface StreamCallbacks {
  onUsage?: (usage: TokenUsage) => void;
  onActivity?: () => void;
  onToken: (token: string) => void;
  /** Provider-supplied reasoning deltas, rendered separately from the answer. */
  onReasoningToken?: (token: string) => void;
  onComplete: (fullText: string, metadata?: { reasoningContent?: string; providerMessage?: unknown }) => void;
  onError: (error: Error) => void;
  /** Native provider tool call, when the upstream API supports function tools. */
  onToolCall?: (call: ToolCall) => void;
}

export interface StreamOptions {
  tools?: ToolDefinition[];
  /** Disable only for structured reviewers that do not use tools. */
  nativeTools?: boolean;
}

// ---------------------------------------------------------------------------
// Agent / MCP-style tool primitives
// ---------------------------------------------------------------------------

type ToolParameterType = 'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array' | 'null';

/** JSON Schema shared by tool validation and model adapters. */
export interface ToolParameter {
  type?: ToolParameterType | ToolParameterType[];
  description?: string;
  enum?: unknown[];
  const?: unknown;
  default?: unknown;
  items?: ToolParameter | ToolParameter[];
  additionalItems?: boolean | ToolParameter;
  properties?: Record<string, ToolParameter>;
  required?: string[];
  additionalProperties?: boolean | ToolParameter;
  anyOf?: ToolParameter[];
  oneOf?: ToolParameter[];
  allOf?: ToolParameter[];
  not?: ToolParameter;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  format?: string;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  minItems?: number;
  maxItems?: number;
  nullable?: boolean;
}

export interface ToolDefinition {
  /** Stable identifier — `domain.action` style is encouraged. */
  name: string;
  /** Short single-line description, shown to the LLM. */
  description: string;
  /** JSON Schema for the arguments object. */
  parameters: ToolParameter & {
    type: "object";
    properties: Record<string, ToolParameter>;
  };
}

/** A tool invocation emitted by the assistant model. */
export interface ToolCall {
  id: string;
  name: string;
  /** Already JSON-parsed arguments. */
  arguments: Record<string, unknown>;
  /** Raw arguments string as produced by the model (debug / display). */
  rawArguments?: string;
}

/** Result of executing a tool call. */
export interface ToolResult {
  outputRef?: ToolOutputReference;
  /** UI resource supplied by the MCP server for an optional isolated viewer. */
  mcpApp?: { serverId: string; toolName: string; resourceUri: string };
  /** Keep the full observation when durable archival fails. */
  outputArchiveFailed?: boolean;
  /** Exact successful native mutation; UI only, excluded from model observations. */
  sourceChange?: { path: string; before: string | null; after: string };
  sourceChanges?: { path: string; before: string | null; after: string | null }[];
  toolCallId: string;
  toolName: string;
  /** True when execution succeeded — this does **not** imply the underlying
   *  ecl/e-packager operation succeeded; that is encoded in the payload. */
  ok: boolean;
  /** Compact JSON-friendly content shown to the model on the next turn. */
  content: unknown;
  /** Optional error message when ok=false. */
  error?: string;
  /** Wallclock duration in milliseconds. */
  durationMs: number;
}

export interface AgentChoiceOption {
  id?: string;
  label: string;
  value?: string;
  description?: string;
}

export interface AgentUserChoiceRequest {
  question: string;
  options: AgentChoiceOption[];
  allowCustom?: boolean;
  context?: string;
}

/** A write/build tool call awaiting user approval before it executes. Only
 *  raised when the run is started with an approval callback (opt-in gate). */
export interface AgentApprovalRequest {
  packTarget?: boolean;
  toolName: string;
  /** Human-readable one-line description of what the call will do. */
  summary: string;
  /** Target file path when the call writes source (save_text_file /
   *  apply_search_replace), else undefined. */
  targetPath?: string;
  /** Unified-diff-ish preview of the pending change, when derivable. */
  diffPreview?: string;
  /** EL syntax pre-flight findings on the pending content (control-structure
   *  pairing, repeated statements). Surfaced so the user can reject a patch
   *  the compiler would later reject, before the expensive .e round-trip. */
  diagnostics?: string[];
}

/** User's answer to an AgentApprovalRequest. "pause" suspends the run until
 *  resume() is called; "reject" feeds a rejection note back to the model. */
export type AgentApprovalDecision =
  | { verdict: "approve"; saveAs?: boolean }
  | { verdict: "reject"; reason?: string }
  | { verdict: "pause" };

/** A single step inside a ReAct trace: an assistant turn that may
 *  contain tool calls plus the tool results that followed. */
export interface AgentStep {
  usage?: TokenUsage;
  index: number;
  /** Visible reasoning / answer tokens streamed from the assistant. */
  assistantText: string;
  providerMessage?: unknown;
  reasoningContent?: string;
  /** Tool calls emitted by the assistant on this step (may be empty). */
  toolCalls: ToolCall[];
  /** Tool execution results — paired with `toolCalls` by `toolCallId`. */
  toolResults: ToolResult[];
  /** Reason this step ended: "tool_call" | "answer" | "stop" | "error" */
  finishReason: "tool_call" | "answer" | "stop" | "error" | "max_steps" | "format_retry" | "needs_input";
  startedAt: number;
  endedAt: number;
}

export type AgentPlanItemStatus = "pending" | "in_progress" | "done" | "skipped";

/** One visible TODO item in the agent's execution plan. For EL tasks these
 *  map to closed-loop stages (parse → export → map → analyze → baseline →
 *  read → edit → build → verify), but the title is free-form. */
export interface AgentPlanItem {
  /** 1-based position, stable within a plan revision. */
  id: number;
  title: string;
  status: AgentPlanItemStatus;
}

/** The agent's self-declared plan, updated via the update_plan tool. */
export interface AgentPlan {
  items: AgentPlanItem[];
  updatedAt: number;
}

export interface SubagentSnapshot {
  name: string;
  parent: string;
  description: string;
  /** Original delegated request, retained so a user can explicitly restart this task. */
  prompt?: string;
  status: 'running' | 'completed' | 'error' | 'aborted' | 'needs_input';
  startedAt: number;
  endedAt?: number;
  result?: string;
  toolCallCount: number;
  currentStatus?: string;
  completedSteps?: { index: number; finishReason: AgentStep['finishReason']; toolNames: string[]; failedTools: string[] }[];
  changedFiles?: string[];
  pendingCalls?: { callId: string; toolName: string; paths: string[] }[];
}

/** Full agent execution trace, persisted on the assistant message. */
export interface AgentTrace {
  readOnlyCheck?: boolean;
  subagents?: SubagentSnapshot[];
  usage?: TokenUsage;
  contextBudget?: { inputTokens: number; contextWindow: number; outputReserve: number; compactions: number; removedMessages: number; summaryTokens?: number; retainedTokens?: number; truncatedToolMessages?: number; summaryCalls?: number; localCompactions?: number; compactedToolMessages?: number; locallySavedTokens?: number; breakdown?: { systemTokens: number; toolsTokens: number; messageTokens: number } };
  /** Model-facing replacement transcript; execution evidence remains in steps. */
  replacementHistory?: ChatMessage[];
  /** UI steering messages already included in the persisted model transcript. */
  steeringMessageIds?: string[];
  goal: string;
  steps: AgentStep[];
  finalAnswer: string;
  /** "answer" → 模型给出最终回答；"max_steps" → 达到上限；"error" → 异常 */
  outcome: "answer" | "max_steps" | "error" | "aborted" | "needs_input";
  pendingUserChoice?: AgentUserChoiceRequest;
  /** Latest execution plan declared by the model (visible TODO checklist). */
  plan?: AgentPlan;
  startedAt: number;
  endedAt: number;
  /** Total tool-call count across all steps. */
  toolCallCount: number;
}

export interface TokenUsage { input: number; output: number; reasoning?: number; cacheRead: number; cacheWrite: number; total: number }
