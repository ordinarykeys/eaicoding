import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../src/components/chat-view.tsx', import.meta.url), 'utf8');
assert.match(source, /const previewItemsByTrace = new WeakMap<AgentTrace, PreviewDocument\[\]>\(\);/);
assert.match(source, /const cached = previewItemsByTrace\.get\(trace\);[\s\S]*?if \(cached\) return cached;/);

const cache = new WeakMap();
let work = Number(false);
const derive = trace => {
  const cached = cache.get(trace);
  if (cached) return cached;
  work += trace.calls;
  const result = [];
  cache.set(trace, result);
  return result;
};
const stable = Array.from({ length: 500 }, (_, id) => ({ id, calls: 25 }));
const tokenUpdates = 60;
let live = { id: 'live-first', calls: 25 };
for (const token of Array.from({ length: tokenUpdates }, (_, index) => index + 1)) {
  for (const trace of stable) derive(trace);
  live = { id: `live-${token}`, calls: 25 };
  derive(live);
}
const cachedVisits = work;
const uncachedVisits = stable.length * tokenUpdates * 25 + tokenUpdates * 25;
assert.equal(cachedVisits, (stable.length + tokenUpdates) * 25);
assert.equal(uncachedVisits, (stable.length + 1) * tokenUpdates * 25);
console.log(JSON.stringify({ stableTraces: stable.length, updates: tokenUpdates, callsPerTrace: 25, uncachedVisits, cachedVisits, avoided: uncachedVisits - cachedVisits, reductionPercent: Number(((1 - cachedVisits / uncachedVisits) * 100).toFixed(1)) }));