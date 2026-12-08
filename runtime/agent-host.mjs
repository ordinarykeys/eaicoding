import { createInterface } from 'node:readline';
import { AgentRuntime } from './agent-runtime.mjs';
const runtime = new AgentRuntime(), active = new Map();
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
console.log = console.info = console.warn = console.error = () => {};
process.stdout.on('error', () => process.exit(0));
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', line => {
  let message; try { message = JSON.parse(line); } catch { return; }
  if (message.cancel) { active.get(message.id)?.abort(); return; }
  const controller = new AbortController(); active.set(message.id, controller);
  void runtime.operate({ ...message.input, signal: controller.signal }, message.config).then(result => send({ id: message.id, result })).catch(error => {
    let text = error.message || String(error);
    for (const server of message.config?.mcpServers ?? []) for (const secret of Object.values({ ...server.headers, ...server.env })) if (typeof secret === 'string' && secret.length > 3) text = text.replaceAll(secret, '[已隐藏]');
    send({ id: message.id, error: text });
  }).finally(() => active.delete(message.id));
});
lines.on('close', () => { for (const controller of active.values()) controller.abort(); void runtime.close().finally(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); });
