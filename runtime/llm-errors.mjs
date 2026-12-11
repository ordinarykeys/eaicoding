/*!
 * Adapted from DeepSeek Harness 0.2.3-alpha.4 (MIT):
 * packages/llm/llm-pi-ai/src/stream.ts, llm-deepseek/src/transport.ts,
 * llm/src/error.ts, llm/src/retry-policy.ts and llm-retry/src/index.ts.
 * Copyright (c) 2026 DeepSeek
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

export const DEFAULT_RETRY_POLICY = Object.freeze({
  mode: 'normal',
  maxRetries: 5, initialDelayMs: 500, maxDelayMs: 10_000, jitterRatio: 0.1,
  retryableCodes: Object.freeze(['EMPTY_RESPONSE', 'INVALID_TOOL_ARGUMENTS', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT']),
});

/** Match DSH's provider-owned normal/always policy; omission preserves existing behavior. */
export function resolveRetryPolicy(config) {
  if (config === undefined) return DEFAULT_RETRY_POLICY;
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('retryPolicy 必须是对象');
  const { mode, backoff } = config;
  if (mode !== 'normal' && mode !== 'always') throw new Error('retryPolicy.mode 必须为 normal 或 always');
  for (const key of Object.keys(config)) {
    if (!['mode', 'maxRetries', 'retryableCodes', 'backoff'].includes(key)) throw new Error('retryPolicy 包含未知字段：' + key);
  }
  if (backoff !== undefined && (!backoff || typeof backoff !== 'object' || Array.isArray(backoff))) throw new Error('retryPolicy.backoff 必须是对象');
  for (const key of Object.keys(backoff ?? {})) {
    if (!['initialDelayMs', 'maxDelayMs', 'jitterRatio'].includes(key)) throw new Error('retryPolicy.backoff 包含未知字段：' + key);
  }
  const initialDelayMs = backoff?.initialDelayMs ?? DEFAULT_RETRY_POLICY.initialDelayMs;
  const maxDelayMs = backoff?.maxDelayMs ?? DEFAULT_RETRY_POLICY.maxDelayMs;
  const jitterRatio = backoff?.jitterRatio ?? DEFAULT_RETRY_POLICY.jitterRatio;
  if (![initialDelayMs, maxDelayMs].every(value => Number.isFinite(value) && value > 0 && value <= 2_147_483_647) || initialDelayMs > maxDelayMs) {
    throw new Error('重试等待必须为不超过 2147483647 毫秒的正数，且初始等待不能超过最大等待');
  }
  if (!Number.isFinite(jitterRatio) || jitterRatio < 0 || jitterRatio > 1) throw new Error('重试抖动比例必须为 0 到 1');
  const resolved = { mode, initialDelayMs, maxDelayMs, jitterRatio };
  if (mode === 'always') return Object.freeze(resolved);
  const maxRetries = config.maxRetries ?? DEFAULT_RETRY_POLICY.maxRetries;
  const retryableCodes = config.retryableCodes ?? DEFAULT_RETRY_POLICY.retryableCodes;
  if (!Number.isSafeInteger(maxRetries) || maxRetries < 0) throw new Error('最大重试次数必须为安全非负整数');
  if (!Array.isArray(retryableCodes) || !retryableCodes.length || retryableCodes.some(code => typeof code !== 'string' || !code.length) || new Set(retryableCodes).size !== retryableCodes.length) {
    throw new Error('临时错误代码必须为非空、无重复的字符串列表');
  }
  return Object.freeze({ ...resolved, maxRetries, retryableCodes: Object.freeze([...retryableCodes]) });
}

const LEADING_HTTP_STATUS = /^(?:HTTP\s+)?([45]\d\d)\b/i;
const HTML_PAGE = /<!doctype\s+html|<\/?(?:html|head|body|script|style|title|div|span)\b/i;
const record = value => typeof value === 'object' && value !== null ? value : {};
const TURN_LIMIT_CODE = /^session_turn_limit_exceeded$/i;
const hasHttpStatus = (message, status) => message.match(/\b[45]\d\d\b/g)?.includes(String(status)) ?? false;
const safeText = text => String(text).replace(/Bearer\s+\S+|\bsk-[A-Za-z0-9_-]+/gi, '[已隐藏]').replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, 1200);

function transportCode(message) {
  if (/\btime(?:d)?\s*out\b|timeout/i.test(message)) return 'TIMEOUT';
  if (/stream ended (?:before|without)\b/i.test(message)) return 'TRANSPORT';
  if (/\b(?:network|connection|socket|fetch)\b|\bECONN[A-Z]+\b|NetworkError|Failed to read LLM proxy stream|响应(?:流)?(?:提前断开|未完整结束|在结束标记之前中断)/i.test(message)
    || /\b(?:other side closed|HTTP2 request did not get a response|WebSocket closed unexpectedly)\b|\bterminated\b|premature close/i.test(message)) return 'TRANSPORT';
  return undefined;
}

function quotaExceeded(message) {
  return /\binsufficient[\s_-]+(?:quota|balance|credits?)\b/i.test(message)
    || /\b(?:quota|usage[\s_-]+limit)[\s_-]+(?:exceeded|exhausted|reached)\b/i.test(message)
    || /\bexceed(?:ed|s)?[\s_-]+(?:(?:your|the)[\s_-]+)?(?:current[\s_-]+)?quota\b/i.test(message)
    || /\b(?:balance|credits?)[\s_-]+(?:exhausted|depleted)\b/i.test(message)
    || /\bout[\s_-]+of[\s_-]+(?:credits?|budget)\b/i.test(message);
}

/** DSH classification: response status takes precedence over statuses quoted in its body. */
export function classifyLlmFailure(message, status, rawStopReason) {
  const source = status === undefined ? LEADING_HTTP_STATUS.exec(message)?.[1] ?? message : String(status);
  if (/\b(?:401|403)\b/.test(source)) return 'AUTH';
  if (status === 402 || quotaExceeded(message)) return 'QUOTA';
  if (/\b429\b/.test(source) || /rate.?limit/i.test(message)) return 'RATE_LIMIT';
  if (/\b413\b/.test(source) || /failed to buffer the request body:\s*length limit exceeded|payload too large|request body too large/i.test(message)) return 'INVALID_REQUEST';
  if (/\b400\b/.test(source) || /invalid.?request/i.test(message)) return 'INVALID_REQUEST';
  if (/\b5\d\d\b/.test(source)) return 'SERVER';
  if (status === undefined && /upstream.?sse.?stream.?failed/i.test(message)) return 'TRANSPORT';
  if (status === undefined && rawStopReason === 'MALFORMED_RESPONSE') return 'SERVER';
  if (status === undefined && /returned an empty response/i.test(message)) return 'EMPTY_RESPONSE';
  if (status === undefined && /^Throttling error:/i.test(message)) return 'RATE_LIMIT';
  return transportCode(message) ?? (status === undefined ? 'PI_AI_ERROR' : `HTTP_${status}`);
}

function summary(message, code, status) {
  const fallback = {
    AUTH: '模型服务拒绝访问，请检查登录状态、API 密钥或网关访问规则。',
    QUOTA: '模型服务额度或余额不足，请检查账户用量和账单。',
    RATE_LIMIT: '模型服务请求过于频繁，请稍后重试。',
    SERVER: '模型服务或上游网关暂时不可用，请稍后重试。',
    TIMEOUT: '模型请求超时，请检查网络后重试。',
    TRANSPORT: '模型连接中断，请检查网络或网关后重试。',
    INVALID_REQUEST: '模型服务拒绝了请求，请检查模型配置和请求参数。',
  }[code] ?? '模型请求失败，请检查模型服务与网关配置。';
  const detail = code === 'AUTH' || code === 'QUOTA' || HTML_PAGE.test(message) ? fallback : safeText(message).trim() || fallback;
  return status === undefined || hasHttpStatus(detail, status) ? detail : `${detail}（HTTP ${status}）`;
}

/** The same structured facts are shared by browser adapters, the Node host and retry policy. */
export class LLMError extends Error {
  constructor(message, status, facts = {}) {
    const code = facts.code ?? classifyLlmFailure(message, status);
    super(summary(message, code, status));
    this.name = 'LLMError';
    this.code = code;
    this.status = status;
    this.retryable = DEFAULT_RETRY_POLICY.retryableCodes.includes(code);
    this.providerRetryAfterMs = facts.providerRetryAfterMs;
    this.requestId = facts.requestId;
  }
  toJSON() {
    return { message: this.message, code: this.code, status: this.status, providerRetryAfterMs: this.providerRetryAfterMs, requestId: this.requestId };
  }
}

function responseFacts(response) {
  if (!response) return {};
  const headers = new Headers(response.headers);
  const milliseconds = Number.parseFloat(headers.get('retry-after-ms') ?? '');
  const retryAfter = headers.get('retry-after');
  const seconds = Number.parseFloat(retryAfter ?? '');
  const delay = Number.isFinite(milliseconds) ? milliseconds : Number.isNaN(seconds) ? Date.parse(retryAfter ?? '') - Date.now() : seconds * 1000;
  return {
    status: response.status >= 400 ? response.status : undefined,
    providerRetryAfterMs: response.status >= 400 && Number.isFinite(delay) && delay > 0 ? delay : undefined,
    requestId: headers.get('request-id') ?? headers.get('x-request-id') ?? headers.get('x-amzn-requestid') ?? headers.get('x-deepseek-request-id') ?? undefined,
  };
}

/** Preserve a thrown SDK value's cause details before applying DSH's text fallback. */
function errorText(value, seen = new Set()) {
  if (seen.has(value)) return '';
  seen.add(value);
  const member = record(value);
  const message = typeof member.message === 'string' ? member.message : String(value);
  const cause = member.cause === undefined ? '' : errorText(member.cause, seen);
  const code = typeof member.code === 'string' && (/^E[A-Z]+$/.test(member.code) || TURN_LIMIT_CODE.test(member.code)) ? member.code : '';
  return (TURN_LIMIT_CODE.test(code) ? [code, message, cause] : [message, code, cause]).filter(Boolean).join(': ');
}

/** Normalize SDK errors, including the last response callback and native serialized failures. */
export function toLlmError(value, response, rawStopReason) {
  if (value instanceof LLMError) return value;
  const member = record(value);
  const message = errorText(value);
  let failed = response;
  // DSH discards a stale failed response after the SDK retries internally and then loses its connection.
  if (failed?.status >= 400 && transportCode(message) !== undefined && !hasHttpStatus(message, failed.status)) failed = undefined;
  const facts = responseFacts(failed);
  const textStatus = Number(LEADING_HTTP_STATUS.exec(message)?.[1] ?? /API error \(([45]\d\d)\)/i.exec(message)?.[1]) || undefined;
  const status = facts.status ?? (Number.isInteger(member.status) && member.status >= 400 ? member.status : undefined) ?? textStatus;
  const code = typeof member.code === 'string' && (member.code === 'PI_AI_ERROR' || member.code === 'AUTH' || member.code === 'QUOTA' || member.code === 'INVALID_REQUEST' || member.code === 'UNSUPPORTED_CONTENT' || DEFAULT_RETRY_POLICY.retryableCodes.includes(member.code))
    ? member.code : classifyLlmFailure(message, status, rawStopReason);
  return new LLMError(message, status, {
    code, providerRetryAfterMs: facts.providerRetryAfterMs ?? member.providerRetryAfterMs,
    requestId: facts.requestId ?? member.requestId,
  });
}

/** Like DSH Messages, parse provider error fields and discard non-JSON gateway bodies. */
export function httpLlmError(status, text, headers) {
  let raw;
  try { raw = JSON.parse(text); } catch (_nonJsonGatewayError) { /* Status remains authoritative. */ }
  const envelope = record(raw), error = record(envelope.error);
  const providerCode = error.code ?? envelope.code;
  const detail = [error.type, providerCode, error.message ?? envelope.message].filter(value => typeof value === 'string').join(' ');
  let message = typeof error.message === 'string' ? error.message : typeof envelope.message === 'string' ? envelope.message : '';
  if (typeof providerCode === 'string' && TURN_LIMIT_CODE.test(providerCode) && !message.includes(providerCode)) message = `${providerCode}: ${message}`;
  const inferred = classifyLlmFailure(detail, status);
  const code = inferred === 'AUTH' || inferred === 'QUOTA' ? inferred
    : ['authentication_error', 'permission_error'].includes(error.type) ? 'AUTH'
    : error.type === 'rate_limit_error' ? 'RATE_LIMIT'
    : error.type === 'invalid_request_error' ? 'INVALID_REQUEST'
    : ['api_error', 'overloaded_error'].includes(error.type) ? 'SERVER' : inferred;
  return new LLMError(message, status, { ...responseFacts({ status, headers }), code });
}

/** DSH's provider policy, exponential backoff, jitter and provider-delay ceiling. */
export function llmRetryDelay(error, retry, random = Math.random, policy = DEFAULT_RETRY_POLICY) {
  const failure = toLlmError(error);
  if (!Number.isSafeInteger(retry) || retry < 1) return undefined;
  if (policy.mode === 'normal' && (!policy.retryableCodes.includes(failure.code) || retry > policy.maxRetries)) return undefined;
  const delay = failure.providerRetryAfterMs;
  if (Number.isFinite(delay) && delay > 0) {
    if (delay <= policy.maxDelayMs) return delay;
    if (policy.mode === 'normal') return undefined;
  }
  const exponential = Math.min(policy.initialDelayMs * 2 ** Math.min(retry - 1, 1024), policy.maxDelayMs);
  const jitter = 1 - policy.jitterRatio + 2 * policy.jitterRatio * random();
  return Math.min(exponential * jitter, policy.maxDelayMs);
}
