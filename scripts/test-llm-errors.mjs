import assert from 'node:assert/strict';
import test from 'node:test';
import { LLMError, toLlmError, httpLlmError, classifyLlmFailure, llmRetryDelay, DEFAULT_RETRY_POLICY, resolveRetryPolicy } from '../runtime/llm-errors.mjs';

test('Cloudflare pages become bounded authentication errors without HTML or embedded credentials', () => {
  const html = '<!DOCTYPE html><html><head><title>Just a moment...</title></head><body>Bearer fixture-secret sk-fixture-secret<script>challenge</script>' + 'x'.repeat(20000) + '</body></html>';
  for (const error of [httpLlmError(403, html), toLlmError('403 ' + html), toLlmError('provider API error (403): ' + html)]) {
    assert.equal(error.code, 'AUTH'); assert.equal(error.status, 403); assert.equal(error.retryable, false);
    assert.match(error.message, /网关访问规则/); assert(error.message.length < 200);
    assert(!/DOCTYPE|<html|script|fixture-secret|Just a moment/i.test(JSON.stringify(error.toJSON())));
  }
});

test('the actual or leading response status wins over statuses quoted by an upstream hop', () => {
  for (const message of ['500 upstream returned 401', 'HTTP 500: upstream returned 401', 'gateway API error (500): upstream 401']) {
    assert.equal(toLlmError(message, { status: 500 }).code, 'SERVER');
  }
  assert.equal(toLlmError('502 upstream 403').code, 'SERVER');
  assert.equal(toLlmError('403 upstream returned 502').code, 'AUTH');
  assert.equal(classifyLlmFailure('upstream returned 401', 503), 'SERVER');
});

test('SDK fallbacks do not reuse an earlier HTTP error for a later transport failure', () => {
  const failure = toLlmError(new Error('fetch failed', { cause: Object.assign(new Error('socket closed'), { code: 'ECONNRESET' }) }), { status: 400, headers: { 'request-id': 'stale', 'retry-after': '8' } });
  assert.equal(failure.code, 'TRANSPORT'); assert.equal(failure.status, undefined);
  assert.equal(failure.requestId, undefined); assert.equal(failure.providerRetryAfterMs, undefined);
  assert.equal(toLlmError('503 upstream connection reset', { status: 503 }).code, 'SERVER');
});

test('DSH transient transport wording is retryable while validation failures are terminal', () => {
  for (const message of ['request timed out', 'ECONNRESET', 'socket hang up', 'fetch failed', 'NetworkError', 'stream ended without finish_reason', 'Premature close', 'terminated', 'upstream_sse_stream_failed', '模型响应在结束标记之前中断，本轮工具未执行。']) {
    assert.equal(toLlmError(message).retryable, true, message);
  }
  assert.equal(toLlmError('provider failure', undefined, 'MALFORMED_RESPONSE').code, 'SERVER');
  assert.equal(toLlmError('provider failure', undefined, 'MALFORMED_FUNCTION_CALL').retryable, false);
  assert.equal(httpLlmError(413, 'Payload Too Large').retryable, false);
  assert.equal(toLlmError('invalid request').retryable, false);
});

test('provider JSON validation details survive with redaction and bounded length', () => {
  const error = httpLlmError(400, JSON.stringify({ error: { type: 'invalid_request_error', message: 'messages.1 invalid tool_use_id Bearer fixture-secret sk-fixture-secret ' + 'x'.repeat(5000) } }));
  assert.equal(error.code, 'INVALID_REQUEST'); assert.equal(error.status, 400); assert.equal(error.retryable, false);
  assert.match(error.message, /messages.1 invalid tool_use_id/); assert(!error.message.includes('fixture-secret')); assert(error.message.length < 1250);
  assert.equal(httpLlmError(429, JSON.stringify({ error: { code: 'insufficient_quota', message: 'quota exceeded' } })).code, 'QUOTA');
  assert.equal(httpLlmError(429, JSON.stringify({ error: { type: 'rate_limit_error', message: 'slow down' } })).retryable, true);
  assert.equal(httpLlmError(undefined, JSON.stringify({ error: { type: 'overloaded_error', message: 'busy' } })).code, 'SERVER');
});

test('turn limit provider codes survive HTTP parsing and native serialization for request recovery', () => {
  const providerCode = 'session_turn_limit_exceeded';
  const failures = [
    toLlmError({ code: providerCode, message: 'Limit reached', status: 400 }),
    toLlmError({ code: providerCode, message: 'x'.repeat(5000), status: 400 }),
    httpLlmError(400, JSON.stringify({ code: providerCode, message: 'Limit reached' })),
    httpLlmError(400, JSON.stringify({ error: { type: 'invalid_request_error', code: providerCode, message: 'Limit reached' } })),
  ];
  for (const failure of failures) {
    assert.equal(failure.code, 'INVALID_REQUEST'); assert.equal(failure.retryable, false);
    assert(failure.message.includes(providerCode));
    assert(toLlmError(JSON.parse(JSON.stringify(failure))).message.includes(providerCode));
  }
});

test('response callbacks preserve case-insensitive request identity and retry delay across native serialization', () => {
  const error = toLlmError('provider API error (503): busy', { status: 503, headers: { 'X-Request-Id': 'req-fixture', 'Retry-After-Ms': '250', 'Retry-After': '9' } });
  assert.equal(error.providerRetryAfterMs, 250); assert.equal(error.requestId, 'req-fixture');
  const restored = toLlmError(JSON.parse(JSON.stringify(error)));
  assert.equal(restored.status, 503); assert.equal(restored.code, 'SERVER'); assert.equal(restored.providerRetryAfterMs, 250); assert.equal(restored.requestId, 'req-fixture');
  assert.equal(restored.message, error.message); assert(restored instanceof LLMError);
  const seconds = httpLlmError(429, '', { 'retry-after': '0.25' }); assert.equal(seconds.providerRetryAfterMs, 250);
  const future = new Date(Date.now() + 5000).toUTCString(); const date = httpLlmError(503, '', { 'retry-after': future });
  assert(date.providerRetryAfterMs > 3500 && date.providerRetryAfterMs <= 5000);
});

test('DSH bounded retry policy honors provider waits, refuses excessive waits and stops at its retry budget', () => {
  assert.equal(DEFAULT_RETRY_POLICY.maxRetries, 5);
  const failure = httpLlmError(503, '<html>busy</html>');
  assert.equal(llmRetryDelay(failure, 1, () => 0.5), 500);
  assert.equal(llmRetryDelay(failure, 5, () => 0.5), 8000);
  assert.equal(llmRetryDelay(failure, 6), undefined);
  assert.equal(llmRetryDelay(httpLlmError(403, ''), 1), undefined);
  assert.equal(llmRetryDelay(httpLlmError(429, '', { 'retry-after': '2' }), 1), 2000);
  assert.equal(llmRetryDelay(httpLlmError(503, '', { 'retry-after': '11' }), 1), undefined);
  assert.equal(llmRetryDelay(failure, 1, () => 0), 450); assert.equal(llmRetryDelay(failure, 1, () => 1), 550);
});

test('provider policies inherit normal defaults and detach validated configuration', () => {
  assert.equal(resolveRetryPolicy(), DEFAULT_RETRY_POLICY);
  assert.deepEqual(resolveRetryPolicy({ mode: 'normal' }), DEFAULT_RETRY_POLICY);
  const input = { mode: 'normal', maxRetries: 2, retryableCodes: ['AUTH', 'TIMEOUT'], backoff: { initialDelayMs: 100, maxDelayMs: 800, jitterRatio: 0 } };
  const policy = resolveRetryPolicy(input);
  input.retryableCodes.push('SERVER'); input.backoff.initialDelayMs = 200;
  assert(Object.isFrozen(policy)); assert(Object.isFrozen(policy.retryableCodes));
  assert.deepEqual(policy.retryableCodes, ['AUTH', 'TIMEOUT']); assert.equal(policy.initialDelayMs, 100);
  assert.equal(llmRetryDelay(httpLlmError(403, ''), 2, () => 0.5, policy), 200);
  assert.equal(llmRetryDelay(httpLlmError(403, ''), 3, () => 0.5, policy), undefined);
  assert.equal(llmRetryDelay(httpLlmError(503, ''), 1, () => 0.5, policy), undefined);
  assert.equal(llmRetryDelay(httpLlmError(503, ''), 1, () => 0.5, resolveRetryPolicy({ mode: 'normal', maxRetries: 0 })), undefined);
});

test('always mode retries every request failure beyond the normal budget with bounded waits', () => {
  const policy = resolveRetryPolicy({ mode: 'always', maxRetries: 0, retryableCodes: [] });
  assert(!('maxRetries' in policy)); assert(!('retryableCodes' in policy));
  const failures = [400, 401, 402, 403, 413, 418, 429, 500, 502, 503, 504].map(status => httpLlmError(status, ''));
  failures.push(new Error('unclassified provider error'), new LLMError('unsupported', undefined, { code: 'UNSUPPORTED_CONTENT' }));
  for (const failure of failures) {
    assert.equal(llmRetryDelay(failure, 1, () => 0.5, policy), 500);
    assert.equal(llmRetryDelay(failure, 100, () => 0.5, policy), 10_000);
  }
  assert.equal(llmRetryDelay(httpLlmError(503, '', { 'retry-after-ms': '2000' }), 1, () => 0, policy), 2000);
  const excessiveWait = httpLlmError(503, '', { 'retry-after': '11' });
  assert.equal(llmRetryDelay(excessiveWait, 1, () => 0.5, policy), 500, 'oversized provider waits fall back to local backoff');
  assert.equal(llmRetryDelay(excessiveWait, 8, () => 0.5, policy), 10_000);
  assert.equal(llmRetryDelay(excessiveWait, 1), undefined, 'normal mode still refuses oversized waits');
  assert.equal(llmRetryDelay(failures[0], 0, () => 0.5, policy), undefined);
});

test('invalid retry settings fail before a request or wait can start', () => {
  const invalid = [null, [], {}, { mode: 'unknown' }, { mode: 'normal', maxRetries: -1 }, { mode: 'normal', maxRetries: 1.5 },
    { mode: 'normal', retryableCodes: [] }, { mode: 'normal', retryableCodes: ['SERVER', 'SERVER'] }, { mode: 'normal', retryableCodes: [''] },
    { mode: 'always', unknown: true }, { mode: 'normal', backoff: [] }, { mode: 'always', backoff: { initialDelayMs: 0 } },
    { mode: 'always', backoff: { initialDelayMs: 200, maxDelayMs: 100 } }, { mode: 'always', backoff: { maxDelayMs: Infinity } },
    { mode: 'always', backoff: { maxDelayMs: 2_147_483_648 } }, { mode: 'normal', backoff: { jitterRatio: -0.1 } },
    { mode: 'normal', backoff: { jitterRatio: 1.1 } }, { mode: 'normal', backoff: { unknown: 1 } }];
  for (const input of invalid) assert.throws(() => resolveRetryPolicy(input));
});
