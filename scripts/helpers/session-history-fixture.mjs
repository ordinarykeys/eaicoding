// Native-history responses for isolated browser tests only. Production keeps its
// real invoke path; unknown history commands and mismatched snapshots reject here.
export function createSessionHistoryFixture({ storage, storageKey = 'eaicoding-test-session-history:v1' } = {}) {
  const fresh = () => ({ version: 1, nextId: 1, checkpoints: [], pending: [] });
  const copy = value => structuredClone(value);
  const handles = command => typeof command === 'string' && command.startsWith('session_history_');
  const calls = [];
  let loaded;
  let queue = Promise.resolve();
  const load = () => loaded ??= Promise.resolve(storage?.get(storageKey)).then(value => {
    if (value === undefined || value === null) return fresh();
    if (value.version !== 1 || !Array.isArray(value.checkpoints) || !Array.isArray(value.pending)) throw new Error('Invalid fixture history state');
    return copy(value);
  });
  const session = (value, sessionId) => {
    if (!value || value.id !== sessionId || !Array.isArray(value.messages)) throw new Error('Fixture history session mismatch');
    return copy(value);
  };
  const text = (value, label) => {
    if (typeof value !== 'string' || !value) throw new Error('Missing fixture history ' + label);
    return value;
  };
  const checkpoint = (state, request) => {
    const found = state.checkpoints.find(item => item.checkpointId === request.checkpointId && item.sessionId === request.sessionId && item.workspaceRoot === request.workspaceRoot);
    if (!found) throw new Error('Unknown fixture history checkpoint');
    return found;
  };
  const invoke = (command, args = {}) => {
    if (!handles(command)) return Promise.reject(new Error('Unexpected fixture command: ' + command));
    // Match the native boundary: callers cannot change a submitted request later.
    const request = copy(args.request ?? {});
    calls.push({ command, sessionId: request.sessionId, checkpointId: request.checkpointId });
    const operation = queue.then(async () => {
      const state = await load();
      let result;
      let changed = false;
      if (command === 'session_history_checkpoint') {
        const sessionId = text(request.sessionId, 'session id');
        const messageId = text(request.messageId, 'message id');
        if (typeof request.workspaceRoot !== 'string') throw new Error('Missing fixture history workspace');
        const pre = session(request.session, sessionId);
        const checkpointId = 'fixture-history-' + state.nextId++;
        state.checkpoints.push({ checkpointId, workspaceRoot: request.workspaceRoot, sessionId, messageId, pre, post: null, operations: [] });
        result = { checkpointId }; changed = true;
      } else if (command === 'session_history_seal') {
        const item = checkpoint(state, request); item.post = session(request.session, item.sessionId);
        result = null; changed = true;
      } else if (command === 'session_history_prepare') {
        const item = checkpoint(state, request); const operationId = text(request.operationId, 'operation id');
        if (!Array.isArray(request.paths) || request.paths.some(path => typeof path !== 'string')) throw new Error('Invalid fixture history paths');
        if (!item.operations.includes(operationId)) item.operations.push(operationId);
        result = { operationId }; changed = true;
      } else if (command === 'session_history_complete' || command === 'session_history_cancel_operation') {
        const item = checkpoint(state, request);
        if (!item.operations.includes(request.operationId)) throw new Error('Unprepared fixture history operation');
        item.operations = item.operations.filter(operationId => operationId !== request.operationId);
        result = { changedFiles: 0 }; changed = true;
      } else if (command === 'session_history_roots') {
        result = { sessions: state.checkpoints.flatMap(item => item.post ? [item.pre, item.post] : [item.pre]), complete: true };
      } else if (command === 'session_history_recover_pending') {
        result = { recoveredOperations: 0, interruptedCheckpoints: [], complete: true };
      } else if (command === 'session_history_pending_restores') {
        result = { restores: state.pending, complete: true };
      } else if (command === 'session_history_restore') {
        const item = checkpoint(state, request);
        state.pending = state.pending.filter(value => value.sessionId !== item.sessionId);
        state.pending.push({ workspaceRoot: item.workspaceRoot, sessionId: item.sessionId, checkpointId: item.checkpointId, session: copy(item.pre) });
        result = { session: item.pre, checkpointId: item.checkpointId, restoredFiles: 0, deletedFiles: 0 }; changed = true;
      } else if (command === 'session_history_ack_restore') {
        checkpoint(state, request); state.pending = state.pending.filter(value => value.sessionId !== request.sessionId || value.checkpointId !== request.checkpointId);
        result = null; changed = true;
      } else throw new Error('Unexpected history fixture command: ' + command);
      if (changed && storage) await storage.set(storageKey, copy(state));
      return copy(result);
    });
    queue = operation.then(() => {}, () => {});
    return operation;
  };
  return { handles, invoke, calls };
}
