import { createInterface } from 'node:readline';
import { AgentRuntime } from './agent-runtime.mjs';
import { manageExtensions } from './extension-store.mjs';
const runtime = new AgentRuntime(), active = new Map();
let management = Promise.resolve();
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
console.log = console.info = console.warn = console.error = () => {};
process.stdout.on('error', () => process.exit(0));
function operate(input, config, signal) {
  const run = async () => {
    signal.throwIfAborted();
    if (input?.operation === 'extensions.manage') return manageExtensions(input.root, input.input, config);
    return runtime.operate({ ...input, signal }, config);
  };
  if (input?.operation === 'extensions.manage' || input?.operation === 'configure') {
    const result = management.then(run);
    management = result.then(() => {}, () => {});
    return result;
  }
  return run();
}
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', line => {
  let message; try { message = JSON.parse(line); } catch { return; }
  if (message.cancel) { active.get(message.id)?.abort(); return; }
  const controller = new AbortController(); active.set(message.id, controller);
  void operate(message.input, message.config, controller.signal).then(result => send({ id: message.id, result })).catch(error => {
    let text = error.message || String(error);
    for (const server of message.config?.mcpServers ?? []) for (const secret of Object.values({ ...server.headers, ...server.env })) if (typeof secret === 'string' && secret.length > 3) text = text.replaceAll(secret, '[已隐藏]');
    send({ id: message.id, error: text });
  }).finally(() => active.delete(message.id));
});
lines.on('close', () => { for (const controller of active.values()) controller.abort(); void runtime.close().finally(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); });
