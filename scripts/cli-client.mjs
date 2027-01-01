import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';

const stages = ['project', 'model', 'write', 'pack', 'compile'];
const statuses = { 0: 'succeeded', 2: 'failed', 3: 'failed', 4: 'denied', 5: 'failed', 6: 'timed_out', 7: 'cancelled' };

/** Delegate one read-only task to the EAiCoding JSONL CLI. */
export async function delegate({ cliPath, workspace, project, task, signal, onProgress, timeoutSeconds } = {}) {
  if (typeof cliPath !== 'string' || !cliPath) throw new TypeError('cliPath is required');
  if (typeof workspace !== 'string' || !workspace) throw new TypeError('workspace is required');
  if (typeof project !== 'string' || !project || typeof task !== 'string' || !task) throw new TypeError('project and task are required');
  if (signal != null && !(signal instanceof AbortSignal)) throw new TypeError('signal must be an AbortSignal');
  if (onProgress != null && typeof onProgress !== 'function') throw new TypeError('onProgress must be a function');
  if (timeoutSeconds != null && (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1)) throw new TypeError('timeoutSeconds must be a positive integer');

  const requestId = randomUUID();
  const args = ['exec', '--workspace', workspace, '--jsonl'];
  if (timeoutSeconds != null) args.push('--timeout-seconds', String(timeoutSeconds));
  const child = spawn(cliPath, args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  const output = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const closed = new Promise(resolve => child.once('close', resolve));
  let runId, result, failure;
  let progressStage = -1;
  let progressState;

  function fail(error) {
    if (failure) return;
    failure = error instanceof Error ? error : new Error(String(error));
    child.kill();
  }
  function cancel() {
    if (!runId || result || failure || child.stdin.destroyed || child.stdin.writableEnded) return;
    child.stdin.write(JSON.stringify({ type: 'cancel', requestId, runId }) + String.fromCharCode(10));
  }
  function consume(event) {
    if (event?.protocolVersion !== 1 || event.requestId !== requestId || typeof event.runId !== 'string' || !event.runId) {
      throw new Error('CLI event identity mismatch');
    }
    if (result) throw new Error('CLI emitted an event after result');
    if (!runId) {
      if (event.type !== 'start' || event.stage !== undefined) throw new Error('CLI start event missing or invalid');
      runId = event.runId;
      if (signal?.aborted) cancel();
    } else if (event.runId !== runId) {
      throw new Error('CLI run ID mismatch');
    } else if (event.type === 'result') {
      result = event;
      return;
    } else if (event.type === 'progress') {
      const stage = stages.indexOf(event.stage);
      if (event.state === 'started') {
        if (stage <= progressStage || (progressState && progressState !== 'passed')) throw new Error('Invalid CLI stage order');
        progressStage = stage;
      } else if (stage !== progressStage || progressState !== 'started' || !['passed', 'failed'].includes(event.state)) {
        throw new Error('Invalid CLI progress event');
      }
      progressState = event.state;
    } else {
      throw new Error('Unexpected CLI event');
    }
    onProgress?.(event);
  }

  child.on('error', fail);
  child.stdin.on('error', fail);
  output.on('error', fail);
  output.on('line', line => {
    if (failure || !line.trim()) return;
    try { consume(JSON.parse(line)); } catch (error) { fail(error); }
  });
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    child.stdin.write(JSON.stringify({ protocolVersion: 1, requestId, project, task }) + String.fromCharCode(10));
    const code = await closed;
    if (failure) throw failure;
    if (!result) throw new Error(`CLI exited ${code ?? 'without an exit code'} before result`);
    if (!result.status || result.status !== statuses[code]) throw new Error(`CLI status conflicts with exit code ${code}`);
    return result;
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
}
