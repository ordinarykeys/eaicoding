import assert from 'node:assert/strict';
import { build } from 'esbuild';

const bundled = await build({ entryPoints: ['src/services/agent/turn-folding.ts'], bundle: true, write: false, format: 'esm', platform: 'node', target: 'node22', logLevel: 'silent' });
const { foldHistoryForTurnLimit: fold, isTurnLimitFailure } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'));
const options = { maxAssistantTurns: 90, keepRecentAssistantTurns: 12 };
const message = (id, role, content = id, extra = {}) => ({ id, role, content, timestamp: 1, ...extra });
const history = count => Array.from({ length: count }, (_, i) => [message('u' + i, 'user', 'request ' + i, { contextOrigin: 'user' }), message('a' + i, 'assistant')]).flat();
const chain = count => [message('goal', 'user', 'Inspect the project', { contextOrigin: 'user' }), ...Array.from({ length: count }, (_, i) => [
  message('a' + i, 'assistant', 'observed ' + i, { toolCalls: [{ id: 'call-' + i, name: 'read_file', arguments: { path: 'file-' + i } }] }),
  message('r' + i, 'tool', 'result ' + i, { toolCallId: 'call-' + i, toolName: 'read_file' }),
]).flat()];
const rows = archive => archive.content.split('\n').slice(1).map(JSON.parse);
const freeze = value => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
let passed = 0;
const test = (name, run) => { run(); passed++; console.log('PASS ' + name); };
test('below threshold passes through as a copy', () => {
  const input = history(89), result = fold(input, options);
  assert.equal(result.folded, false); assert.notEqual(result.messages, input); assert.deepEqual(result.messages, input);
});
test('90 assistant threshold retains 12 complete recent turns', () => {
  const input = history(90), result = fold(input, options);
  assert.equal(result.folded, true); assert.equal(result.totalAssistantTurns, 90);
  assert.equal(result.foldedAssistantTurns, 78); assert.equal(result.retainedAssistantTurns, 12);
  assert.deepEqual(result.messages.slice(1), input.slice(156)); assert.equal(result.messages[0].contextOrigin, 'runtime');
});
test('ordinary SDK messages fold without mutating the deeply frozen transcript', () => {
  const input = chain(100);
  for (const item of input.filter(item => item.role === 'assistant')) item.providerMessage = { role: 'assistant', api: 'openai-completions', provider: 'fixture', model: 'fixture', stopReason: 'toolUse', content: [{ type: 'text', text: item.content }, ...item.toolCalls.map(call => ({ type: 'toolCall', ...call }))] };
  const before = JSON.stringify(input), result = fold(freeze(input), options);
  assert.equal(result.folded, true); assert.equal(result.retainedAssistantTurns, 12); assert.equal(result.foldedAssistantTurns, 88);
  assert.equal(JSON.stringify(input), before); assert.deepEqual(result.messages.slice(1), input.slice(177));
  assert.equal(result.messages.at(-2).providerMessage, input.at(-2).providerMessage);
  assert(!result.messages[0].content.includes('providerMessage'));
});
test('runtime and legacy user messages do not block completed tool-group boundaries', () => {
  for (const contextOrigin of ['runtime', undefined]) {
    const input = history(95).map(item => item.role === 'user' ? { ...item, contextOrigin } : item);
    const result = fold(input, options); assert.equal(result.folded, true); assert.equal(result.retainedAssistantTurns, 12);
  }
});
test('sparse real-user boundary preserves a complete tail below the limit', () => {
  const input = history(100).map((item, i) => item.role === 'user' && i !== 120 ? { ...item, contextOrigin: 'runtime' } : item);
  const result = fold(input, options); assert.equal(result.retainedAssistantTurns, 40); assert.deepEqual(result.messages.slice(1), input.slice(120));
});
test('an earlier user boundary cannot leave 100 native assistant turns', () => {
  const input = [...history(1), ...chain(100)]; const result = fold(input, options);
  assert.equal(result.folded, true); assert.equal(result.retainedAssistantTurns, 12);
  assert(result.retainedAssistantTurns < options.maxAssistantTurns);
});
test('parallel tool calls and all results stay together at the cut', () => {
  const input = chain(100), original = input[175];
  original.toolCalls.push({ id: 'parallel', name: 'read_file', arguments: { path: 'other' } });
  input.splice(177, 0, message('parallel-result', 'tool', 'other result', { toolCallId: 'parallel', toolName: 'read_file' }));
  const result = fold(input, options); assert.equal(result.retainedAssistantTurns, 12);
  const archived = rows(result.messages[0]); assert.equal(archived.find(item => item.role === 'assistant' && item.toolCalls?.some(call => call.id === 'parallel')).toolCalls.length, 2);
  assert(archived.some(item => item.toolCallId === 'parallel'));
  assert.equal(result.messages[1].id, 'a88');
});
test('archive preserves public reasoning, calls, results and output references', () => {
  const input = history(90), ref = { ref: 'tool-output:v1:abc', sha256: 'a'.repeat(64), bytes: 22, lineCount: 2 };
  input[1] = { ...input[1], reasoningContent: 'visible reasoning', toolCalls: [{ id: 'call-a', name: 'read_file', arguments: { path: 'data.txt' } }] };
  input.splice(2, 0, message('result-a', 'tool', '{"ok":true}', { toolCallId: 'call-a', toolName: 'read_file', toolOutputRef: ref }));
  const archived = rows(fold(input, options).messages[0]);
  assert.deepEqual(archived[1].toolCalls, input[1].toolCalls); assert.equal(archived[1].reasoningContent, 'visible reasoning');
  assert.deepEqual(archived[2].toolOutputRef, ref); assert.equal(archived[2].toolCallId, 'call-a'); assert.equal(archived[2].content, input[2].content);
});
test('signed and encrypted prefix metadata never enters the public archive', () => {
  const input = history(90); input[1].reasoningContent = 'PRIVATE_SIGNED_REASONING';
  input[1].providerMessage = { role: 'assistant', content: [{ type: 'thinking', thinkingSignature: 'SECRET_SIGNATURE', thinking: 'NATIVE_TEXT' }], encrypted: 'OPAQUE_CIPHERTEXT' };
  const before = JSON.stringify(input); const result = fold(freeze(input), options);
  assert.equal(result.folded, true); assert.equal(JSON.stringify(input), before);
  assert(result.messages[0].content.includes(input[1].content));
  for (const secret of ['SECRET_SIGNATURE', 'NATIVE_TEXT', 'OPAQUE_CIPHERTEXT', 'PRIVATE_SIGNED_REASONING']) assert(!result.messages[0].content.includes(secret));
});
test('native replay in a retained complete user turn stays exact', () => {
  const input = history(90), native = { role: 'assistant', api: 'openai-responses', content: [{ type: 'thinking', thinkingSignature: 'SECRET_SIGNATURE' }], encrypted: 'OPAQUE_CIPHERTEXT' };
  input.at(-1).providerMessage = native; const result = fold(input, options);
  assert.equal(result.retainedAssistantTurns, 12); assert.equal(result.messages.at(-1), input.at(-1)); assert.equal(result.messages.at(-1).providerMessage, native);
  assert(!result.messages[0].content.includes('SECRET_SIGNATURE'));
});
test('signed long chains reset replay and preserve all trailing user inputs', () => {
  for (const native of [
    { api: 'openai-responses', content: [{ type: 'thinking', thinkingSignature: 'ENCRYPTED_REPLAY' }] },
    { api: 'google-generative-ai', content: [{ type: 'text', textSignature: 'GOOGLE_SIGNATURE' }] },
    { geminiContent: { parts: [{ functionCall: { name: 'read_file', args: {} }, thoughtSignature: 'GOOGLE_SIGNATURE' }] } },
    { deepseekBlocks: [{ type: 'thinking', thinking: 'private', signature: 'DEEPSEEK_SIGNATURE' }] },
  ]) {
    const input = chain(100); input.at(-2).providerMessage = native;
    const tail = [message('steer', 'user', 'Keep the verified work', { contextOrigin: 'user' }), message('runtime', 'user', 'Continue', { contextOrigin: 'runtime' })]; input.push(...tail);
    const result = fold(freeze(input), options); assert.equal(result.folded, true); assert.equal(result.retainedAssistantTurns, 0);
    assert.deepEqual(result.messages.slice(1), tail); assert(!result.messages[0].content.includes('SIGNATURE')); assert(!result.messages[0].content.includes('ENCRYPTED_REPLAY'));
  }
});
test('public Completions reasoning markers and Responses text ids do not force a reset', () => {
  for (const native of [
    ...['reasoning', 'reasoning_content', 'reasoning_text'].map(thinkingSignature => ({ api: 'openai-completions', content: [{ type: 'thinking', thinking: 'public thought', thinkingSignature }] })),
    { api: 'openai-responses', content: [{ type: 'text', text: 'answer', textSignature: JSON.stringify({ v: 1, id: 'msg-1', phase: 'commentary' }) }] },
  ]) {
    const input = chain(100); for (const item of input.filter(item => item.role === 'assistant')) { item.providerMessage = native; item.reasoningContent = 'public thought'; }
    const result = fold(input, options); assert.equal(result.retainedAssistantTurns, 12); assert.equal(result.messages.at(-2).providerMessage, native);
    assert(rows(result.messages[0]).some(item => item.reasoningContent === 'public thought'));
  }
});
test('opaque reasoning strings are excluded even without native metadata', () => {
  const input = history(90); input[1].reasoningContent = 'gAAAAA' + 'Z'.repeat(100);
  const result = fold(input, options); assert.equal(rows(result.messages[0])[1].reasoningContent, undefined);
});
test('native-only complete public tool calls can be archived', () => {
  const input = chain(100); const call = input[1].toolCalls[0]; delete input[1].toolCalls;
  input[1].providerMessage = { role: 'assistant', content: [{ type: 'toolCall', ...call, namespace: 'fixture' }] };
  const result = fold(input, options); assert.equal(result.folded, true);
  assert.deepEqual(rows(result.messages[0])[1].toolCalls, [{ ...call, namespace: 'fixture' }]);
});
test('incomplete, duplicate, mismatched and unreadable native tool groups fail with a specific reason', () => {
  for (const variant of ['missing', 'duplicate', 'mismatch', 'native']) {
    const input = history(90); input[1].toolCalls = [{ id: 'call-a', name: 'read_file', arguments: {} }];
    if (variant !== 'missing') input.splice(2, 0, message('r', 'tool', 'result', { toolCallId: variant === 'mismatch' ? 'other' : 'call-a' }));
    if (variant === 'duplicate') input.splice(3, 0, message('r2', 'tool', 'result', { toolCallId: 'call-a' }));
    if (variant === 'native') { input[1].providerMessage = { content: [{ type: 'toolCall', id: 'call-a', arguments: {} }] }; delete input[1].toolCalls; }
    const before = JSON.stringify(input), result = fold(input, options); assert.equal(result.folded, false); assert(result.skipReason.includes('工具'));
    assert.deepEqual(result.messages, input); assert.equal(JSON.stringify(input), before);
  }
});
test('system order, archived image references and an open tail remain intact', () => {
  const input = history(90), system = message('sys', 'system', 'system instruction'); input.splice(40, 0, system);
  const firstImage = { id: 'image-first', name: 'first.png' }, secondImage = { id: 'image-second', name: 'second.png' }; input[0].images = [firstImage]; input[41].images = [secondImage];
  input.at(-1).toolCalls = [{ id: 'pending', name: 'read_file', arguments: {} }];
  const result = fold(freeze(input), options); assert.equal(result.folded, true); assert.equal(result.messages[1], system);
  assert.equal(result.messages[0].images[0], firstImage); assert.equal(result.messages[2].images[0], secondImage);
  assert(result.messages[0].content.includes('image-first')); assert(result.messages[2].content.includes('image-second')); assert.equal(result.messages.at(-1), input.at(-1));
});
test('forced recovery folds below threshold and preserves the latest user request', () => {
  const input = [...chain(5), message('latest', 'user', 'Continue from the checkpoint', { contextOrigin: 'user' })];
  const result = fold(freeze(input), { ...options, force: true, keepRecentAssistantTurns: 0 });
  assert.equal(result.folded, true); assert.equal(result.retainedAssistantTurns, 0); assert.equal(result.messages.at(-1), input.at(-1));
  const pending = chain(5); pending.pop(); const unchanged = fold(pending, { ...options, force: true, keepRecentAssistantTurns: 0 });
  assert.equal(unchanged.folded, false); assert(unchanged.skipReason.includes('工具'));
});
test('streaming and failed native replies are never hidden by a reset', () => {
  const streaming = history(90); streaming[1].isStreaming = true; const result = fold(streaming, options);
  assert.equal(result.folded, false); assert(result.skipReason.includes('生成'));
  for (const stopReason of ['error', 'aborted', 'length']) {
    const input = history(90); input[1].providerMessage = { stopReason }; const skipped = fold(input, options);
    assert.equal(skipped.folded, false); assert(skipped.skipReason.includes('原生回复'));
  }
});
test('repeated folding keeps archive text stable without nested headers or duplicate images', () => {
  const input = history(90), image = { id: 'image', name: 'source.png' }; input[0].images = [image];
  const first = fold(input, options); const second = fold([...first.messages, ...history(78).map(item => ({ ...item, id: 'new-' + item.id }))], options);
  assert.equal(second.folded, true); assert(second.messages[0].content.startsWith(first.messages[0].content));
  assert.equal(second.messages[0].content.split('[Archived conversation:').length - 1, 1); assert.deepEqual(second.messages[0].images, [image]);
  assert.equal(second.retainedAssistantTurns, 12); assert.deepEqual(fold(second.messages, options).messages, second.messages);
});
test('turn-limit recognition is specific to conversation turns', () => {
  for (const failure of [{ code: 'session_turn_limit_exceeded' }, { message: 'xingchi API error (400): This conversation has reached 100 model turns.' }, { message: '当前会话模型已回复 100 轮，达到上限。' }, 'turn limit exceeded']) assert.equal(isTurnLimitFailure(failure), true);
  for (const failure of [null, {}, { code: 'INVALID_REQUEST', message: 'invalid tool schema' }, { message: 'quota exceeded' }, { message: '429 rate limit exceeded' }]) assert.equal(isTurnLimitFailure(failure), false);
});
test('invalid turn limits and retention reject explicitly', () => {
  for (const value of [0, -1, NaN, Infinity, 1.5]) assert.throws(() => fold([], { ...options, maxAssistantTurns: value }), RangeError);
  for (const value of [-1, NaN, Infinity, 1.5]) assert.throws(() => fold([], { ...options, keepRecentAssistantTurns: value }), RangeError);
  assert.equal(fold(history(1), { maxAssistantTurns: 1, keepRecentAssistantTurns: 12 }).retainedAssistantTurns, 0);
});
console.log(`Turn folding: ${passed}/${passed} passed; memory-only bundle, no network or temporary files.`);
