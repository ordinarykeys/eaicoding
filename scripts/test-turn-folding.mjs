import assert from 'node:assert/strict';
import { build } from 'esbuild';

const bundled = await build({ entryPoints: ['src/services/agent/turn-folding.ts'], bundle: true, write: false, format: 'esm', platform: 'node', target: 'node22', logLevel: 'silent' });
const { foldHistoryForTurnLimit: fold } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'));
const options = { maxAssistantTurns: 90, keepRecentAssistantTurns: 12 };
const message = (id, role, content = id, extra = {}) => ({ id, role, content, timestamp: 1, ...extra });
const history = count => Array.from({ length: count }, (_, i) => [message('u' + i, 'user', 'request ' + i, { contextOrigin: 'user' }), message('a' + i, 'assistant')]).flat();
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
test('runtime and unmarked users are never safe boundaries', () => {
  for (const contextOrigin of ['runtime', undefined]) {
    const input = history(95).map(m => m.role === 'user' ? { ...m, contextOrigin } : m);
    assert.deepEqual(fold(input, options).messages, input); assert.equal(fold(input, options).folded, false);
  }
});
test('sparse real-user boundary preserves the whole tail', () => {
  const input = history(100).map((m, i) => m.role === 'user' && i !== 120 ? { ...m, contextOrigin: 'runtime' } : m);
  const result = fold(input, options); assert.equal(result.retainedAssistantTurns, 40); assert.deepEqual(result.messages.slice(1), input.slice(120));
});
test('archive preserves role, reasoning, calls, results and references', () => {
  const input = history(90), ref = { ref: 'tool-output:v1:abc', sha256: 'a'.repeat(64), bytes: 22, lineCount: 2 };
  input[1] = { ...input[1], reasoningContent: 'visible reasoning', toolCalls: [{ id: 'call-a', name: 'read_file', arguments: { path: 'data.txt' } }] };
  input.splice(2, 0, message('result-a', 'tool', '{"ok":true}', { toolCallId: 'call-a', toolName: 'read_file', toolOutputRef: ref }));
  const result = fold(input, options); const rows = result.messages[0].content.split('\n').slice(1).map(JSON.parse);
  assert.deepEqual(rows[1].toolCalls, input[1].toolCalls); assert.equal(rows[1].reasoningContent, 'visible reasoning');
  assert.deepEqual(rows[2].toolOutputRef, ref); assert.equal(rows[2].toolCallId, 'call-a'); assert.equal(rows[2].content, input[2].content);
});
test('opaque replay metadata in the foldable prefix disables folding', () => {
  const input = history(90), native = { role: 'assistant', content: [{ type: 'thinking', thinkingSignature: 'SECRET_SIGNATURE', thinking: 'NATIVE_TEXT' }], encrypted: 'OPAQUE_CIPHERTEXT' };
  input[1].providerMessage = native; const before = JSON.stringify(input);
  for (const m of input) Object.freeze(m); Object.freeze(input);
  const result = fold(input, options); assert.equal(result.folded, false); assert.deepEqual(result.messages, input); assert.equal(JSON.stringify(input), before);
});
test('native replay data in a retained tail stays opaque', () => {
  const input = history(90), native = { role: 'assistant', content: [{ type: 'thinking', thinkingSignature: 'SECRET_SIGNATURE' }], encrypted: 'OPAQUE_CIPHERTEXT' };
  input.at(-1).providerMessage = native; const result = fold(input, options);
  assert.equal(result.folded, true); assert.equal(result.messages.at(-1), input.at(-1)); assert.equal(result.messages.at(-1).providerMessage, native);
  assert(!result.messages[0].content.includes('SECRET_SIGNATURE')); assert(!result.messages[0].content.includes('OPAQUE_CIPHERTEXT'));
});
test('incomplete, duplicate, mismatched and native-only groups fail closed', () => {
  for (const variant of ['missing', 'duplicate', 'mismatch', 'native']) {
    const input = history(90); input[1].toolCalls = [{ id: 'call-a', name: 'read_file', arguments: {} }];
    if (variant !== 'missing') input.splice(2, 0, message('r', 'tool', 'result', { toolCallId: variant === 'mismatch' ? 'other' : 'call-a' }));
    if (variant === 'duplicate') input.splice(3, 0, message('r2', 'tool', 'result', { toolCallId: 'call-a' }));
    if (variant === 'native') { input[1].providerMessage = { content: [{ type: 'toolCall', id: 'call-a', arguments: {} }] }; delete input[1].toolCalls; }
    const before = JSON.stringify(input), result = fold(input, options); assert.equal(result.folded, false); assert.deepEqual(result.messages, input); assert.equal(JSON.stringify(input), before);
  }
});
test('systems and open tail remain exact replay objects', () => {
  const input = history(90), system = message('sys', 'system', 'system instruction'); input.splice(40, 0, system);
  input.at(-1).toolCalls = [{ id: 'pending', name: 'read_file', arguments: {} }];
  const result = fold(input, options); assert.equal(result.folded, true); assert.equal(result.messages.find(m => m.id === 'sys'), system); assert.equal(result.messages.at(-1), input.at(-1));
});
test('repeated folding keeps prior archive text stable without nesting', () => {
  const first = fold(history(90), options); const second = fold([...first.messages, ...history(78).map(m => ({ ...m, id: 'new-' + m.id }))], options);
  assert.equal(second.folded, true); assert(second.messages[0].content.startsWith(first.messages[0].content));
  assert.equal(second.messages[0].content.split('[Archived conversation:').length - 1, 1);
  assert.equal(second.retainedAssistantTurns, 12);
  assert.deepEqual(fold(second.messages, options).messages, second.messages);
});
test('invalid option values reject explicitly', () => {
  for (const value of [0, -1, NaN, Infinity, 1.5]) assert.throws(() => fold([], { ...options, maxAssistantTurns: value }), RangeError);
});
console.log(`Turn folding: ${passed}/${passed} passed; memory-only bundle, no network or temporary files.`);
