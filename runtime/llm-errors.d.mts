export type LlmFailureCode = 'AUTH' | 'QUOTA' | 'RATE_LIMIT' | 'SERVER' | 'TIMEOUT' | 'TRANSPORT' | 'INVALID_REQUEST' | 'UNSUPPORTED_CONTENT' | 'PI_AI_ERROR' | 'EMPTY_RESPONSE' | 'INVALID_TOOL_ARGUMENTS' | `HTTP_${number}`;
export interface LlmFailure { message: string; code: LlmFailureCode; status?: number; providerRetryAfterMs?: number; requestId?: string; }
export interface ProviderResponse { status: number; headers?: HeadersInit; }
export interface RetryBackoff { initialDelayMs?: number; maxDelayMs?: number; jitterRatio?: number; }
export type RetryPolicyConfig = { mode: 'normal'; maxRetries?: number; retryableCodes?: string[]; backoff?: RetryBackoff } | { mode: 'always'; backoff?: RetryBackoff };
interface ResolvedRetryBackoff { readonly initialDelayMs: number; readonly maxDelayMs: number; readonly jitterRatio: number; }
export type ResolvedRetryPolicy = (ResolvedRetryBackoff & { readonly mode: 'normal'; readonly maxRetries: number; readonly retryableCodes: readonly string[] }) | (ResolvedRetryBackoff & { readonly mode: 'always' });
export const DEFAULT_RETRY_POLICY: Readonly<ResolvedRetryBackoff & { mode: 'normal'; maxRetries: number; retryableCodes: readonly LlmFailureCode[] }>;
export function resolveRetryPolicy(config?: RetryPolicyConfig): ResolvedRetryPolicy;
export class LLMError extends Error {
  code: LlmFailureCode; status?: number; retryable: boolean; providerRetryAfterMs?: number; requestId?: string;
  constructor(message: string, status?: number, facts?: Partial<Omit<LlmFailure, 'message' | 'status'>>);
  toJSON(): LlmFailure;
}
export function classifyLlmFailure(message: string, status?: number, rawStopReason?: string): LlmFailureCode;
export function toLlmError(value: unknown, response?: ProviderResponse, rawStopReason?: string): LLMError;
export function httpLlmError(status: number | undefined, text: string, headers?: HeadersInit): LLMError;
export function llmRetryDelay(error: unknown, retry: number, random?: () => number, policy?: ResolvedRetryPolicy): number | undefined;
