export type LlmFailureCode = 'AUTH' | 'QUOTA' | 'RATE_LIMIT' | 'SERVER' | 'TIMEOUT' | 'TRANSPORT' | 'INVALID_REQUEST' | 'UNSUPPORTED_CONTENT' | 'PI_AI_ERROR' | 'EMPTY_RESPONSE' | 'INVALID_TOOL_ARGUMENTS' | `HTTP_${number}`;
export interface LlmFailure { message: string; code: LlmFailureCode; status?: number; providerRetryAfterMs?: number; requestId?: string; }
export interface ProviderResponse { status: number; headers?: HeadersInit; }
export const DEFAULT_RETRY_POLICY: Readonly<{ maxRetries: number; initialDelayMs: number; maxDelayMs: number; jitterRatio: number; retryableCodes: readonly LlmFailureCode[] }>;
export class LLMError extends Error {
  code: LlmFailureCode; status?: number; retryable: boolean; providerRetryAfterMs?: number; requestId?: string;
  constructor(message: string, status?: number, facts?: Partial<Omit<LlmFailure, 'message' | 'status'>>);
  toJSON(): LlmFailure;
}
export function classifyLlmFailure(message: string, status?: number, rawStopReason?: string): LlmFailureCode;
export function toLlmError(value: unknown, response?: ProviderResponse, rawStopReason?: string): LLMError;
export function httpLlmError(status: number | undefined, text: string, headers?: HeadersInit): LLMError;
export function llmRetryDelay(error: unknown, retry: number, random?: () => number): number | undefined;
