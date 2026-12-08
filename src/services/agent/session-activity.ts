/** Mutually exclusive model-turn and manual-compaction lifetimes per session. */
const activity = new Map<string, { kind: 'run' | 'compaction'; token: symbol }>();
export function isSessionBusy(sessionId: string): boolean { return activity.has(sessionId); }
export function sessionActivityKind(sessionId: string) { return activity.get(sessionId)?.kind; }
export function claimSessionActivity(sessionId: string, kind: 'run' | 'compaction'): (() => void) | null {
  if (activity.has(sessionId)) return null;
  const token = Symbol(kind);
  activity.set(sessionId, { kind, token });
  return () => { if (activity.get(sessionId)?.token === token) activity.delete(sessionId); };
}
