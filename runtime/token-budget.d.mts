import type { TranscriptContext } from '@earendil-works/pi-ai';
export interface OutputBudget { inputTokens: number; contextWindow: number; requestedMaxTokens: number; maxTokens: number }
export function outputBudget(context: TranscriptContext, contextWindow: number, requestedMaxTokens: number): OutputBudget;
