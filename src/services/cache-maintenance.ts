import { keys } from 'idb-keyval';
import type { AgentTrace, ChatMessage, ChatSession } from '@/types/llm';
import type { ExecutionSnapshot } from '@/services/agent/execution-store';
import {
  IMAGE_ATTACHMENT_PREFIX, assertImageAttachmentRoot, imageAttachmentActivity,
  imageAttachmentStore, trackImageGarbageTransaction, withImageAttachmentStoreLock,
  type ImageAttachmentRoot, type StoredImageAttachment,
} from '@/services/image-attachments';

export const IMAGE_UNREFERENCED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
type SessionRoots = Pick<ChatSession, 'messages'> & {
  /** A checkpoint can precede admission of the user's draft as a message. */
  historyDraft?: { images?: readonly ImageAttachmentRoot[] };
};
type ExecutionRoots = Pick<ExecutionSnapshot, 'conversation' | 'trace' | 'journal'>;

/** Every array must cover all retained sessions, including archived history. */
export interface AttachmentRoots {
  sessions: readonly SessionRoots[];
  /** Native history pre/post-session snapshots; not merely its metadata. */
  extraRoots?: readonly SessionRoots[];
  executions: readonly ExecutionRoots[];
  draftImages: readonly ImageAttachmentRoot[];
  queuedImages?: readonly ImageAttachmentRoot[];
  complete: boolean;
  migrationReady: boolean;
  /** Omitted/false keeps all attachments while retained history is unknown. */
  historyReady?: boolean;
  busy?: boolean;
}
export interface CacheMaintenanceOptions {
  /** Re-read on the second scan. Notify root changes before publishing them. */
  readRoots: () => AttachmentRoots | Promise<AttachmentRoots>;
  now?: number;
}
export interface CacheMaintenanceResult {
  status: 'completed' | 'skipped';
  scanned: number; marked: number; cleared: number; deleted: number;
  reason?: 'busy' | 'incomplete_roots' | 'history_not_ready' | 'roots_changed' | 'scan_failed';
  error?: string;
}

function collectRoots(roots: AttachmentRoots): Set<string> {
  const ids = new Set<string>();
  const seen = new WeakSet<object>();
  const images = (references: readonly ImageAttachmentRoot[]) => {
    if (!Array.isArray(references)) throw new Error('Invalid attachment image roots');
    for (const image of references) { assertImageAttachmentRoot(image); ids.add(image.id); }
  };
  // Tool payloads are typed root containers. Only actual reference objects are
  // recognized; strings (including JSON/code/tool text) are never searched for IDs.
  const payload = (value: unknown): void => {
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) { for (const child of value) payload(child); return; }
    const record = value as Record<string, unknown>;
    if (typeof record.id === 'string' && record.id.startsWith(IMAGE_ATTACHMENT_PREFIX)) {
      assertImageAttachmentRoot(record as unknown as ImageAttachmentRoot);
      ids.add(record.id);
    }
    for (const child of Object.values(record)) payload(child);
  };
  const trace = (value: AgentTrace): void => {
    if (!value || !Array.isArray(value.steps)) throw new Error('Invalid attachment trace roots');
    if (value.replacementHistory) messages(value.replacementHistory);
    for (const step of value.steps) {
      if (!Array.isArray(step.toolCalls) || !Array.isArray(step.toolResults)) throw new Error('Invalid attachment step roots');
      for (const call of step.toolCalls) payload(call.arguments);
      for (const result of step.toolResults) payload(result.content);
    }
  };
  const messages = (values: readonly ChatMessage[]): void => {
    if (!Array.isArray(values)) throw new Error('Invalid attachment message roots');
    for (const message of values) {
      if (!message || typeof message !== 'object') throw new Error('Invalid attachment message root');
      if (seen.has(message)) continue;
      seen.add(message);
      if (message.images) images(message.images);
      if (message.agentTrace) trace(message.agentTrace);
      payload(message.providerMessage);
      for (const call of message.toolCalls ?? []) payload(call.arguments);
    }
  };
  if (!Array.isArray(roots.sessions) || !Array.isArray(roots.executions)) throw new Error('Missing attachment session/execution roots');
  for (const session of [...roots.sessions, ...(roots.extraRoots ?? [])] as readonly SessionRoots[]) {
    messages(session.messages);
    if (session.historyDraft?.images) images(session.historyDraft.images);
  }
  for (const execution of roots.executions) {
    messages(execution.conversation);
    trace(execution.trace);
    if (!execution.journal || typeof execution.journal !== 'object' || Array.isArray(execution.journal)) throw new Error('Invalid attachment journal roots');
    const journal: ExecutionSnapshot['journal'] = execution.journal;
    for (const entry of Object.values(journal)) {
      if (!entry || typeof entry !== 'object') throw new Error('Invalid attachment journal entry');
      payload(entry.call?.arguments);
      payload(entry.result?.content);
    }
  }
  images(roots.draftImages);
  images(roots.queuedImages ?? []);
  return ids;
}

function unavailable(roots: AttachmentRoots): CacheMaintenanceResult['reason'] | undefined {
  if (roots.busy || imageAttachmentActivity().activeImports > 0) return 'busy';
  if (roots.complete !== true || roots.migrationReady !== true) return 'incomplete_roots';
  if (roots.historyReady !== true) return 'history_not_ready';
}
type Change = 'marked' | 'cleared' | 'deleted' | 'unchanged';

/** Check pins/generation inside the readwrite transaction immediately before
 * mutating; import/root notifications abort it even after delete was queued. */
function changeImage(id: string, generation: number, work: (saved: StoredImageAttachment, store: IDBObjectStore) => Change): Promise<Change> {
  return withImageAttachmentStoreLock(() => imageAttachmentStore('readwrite', store => new Promise<Change>((resolve, reject) => {
    const transaction = store.transaction;
    const untrack = trackImageGarbageTransaction(transaction);
    let change: Change = 'unchanged';
    transaction.oncomplete = () => { untrack(); resolve(change); };
    transaction.onabort = transaction.onerror = () => {
      untrack();
      if (imageAttachmentActivity().generation !== generation) resolve('unchanged');
      else reject(transaction.error ?? new Error('Attachment maintenance transaction failed'));
    };
    const request = store.get(id);
    request.onsuccess = () => {
      try {
        const activity = imageAttachmentActivity();
        if (activity.generation !== generation || activity.activeImports > 0 || activity.pinnedIds.has(id)) return;
        const saved = request.result as StoredImageAttachment | undefined;
        // Unknown/malformed records stay untouched for manual recovery.
        if (!saved || saved.version !== 1 || saved.id !== id || saved.id !== IMAGE_ATTACHMENT_PREFIX + saved.sha256 || typeof saved.data !== 'string') return;
        change = work(saved, store);
      } catch (error) {
        transaction.abort();
        reject(error);
      }
    };
  })));
}

async function runMaintenance(options: CacheMaintenanceOptions): Promise<CacheMaintenanceResult> {
  const result: CacheMaintenanceResult = { status: 'completed', scanned: 0, marked: 0, cleared: 0, deleted: 0 };
  const skip = (reason: CacheMaintenanceResult['reason']) => Object.assign(result, { status: 'skipped' as const, reason });
  const now = options.now ?? Date.now();
  const generation = imageAttachmentActivity().generation;
  try {
    if (!Number.isSafeInteger(now) || now < 0) throw new Error('Invalid attachment maintenance time');
    const first = await options.readRoots();
    const reason = unavailable(first);
    if (reason) return skip(reason);
    const references = collectRoots(first);
    if (imageAttachmentActivity().generation !== generation) return skip('roots_changed');
    for (const id of imageAttachmentActivity().pinnedIds) references.add(id);
    const storedKeys = await keys<IDBValidKey>(imageAttachmentStore);
    const candidates = new Map<string, number>();
    for (const key of storedKeys) {
      if (typeof key !== 'string' || !key.startsWith(IMAGE_ATTACHMENT_PREFIX) || !/^[a-f0-9]{64}$/.test(key.slice(IMAGE_ATTACHMENT_PREFIX.length))) continue;
      if (imageAttachmentActivity().generation !== generation) return skip('roots_changed');
      result.scanned++;
      const change = await changeImage(key, generation, (saved, store) => {
        if (references.has(key)) {
          if (saved.unreferencedSince === undefined) return 'unchanged';
          const { unreferencedSince: _mark, ...kept } = saved;
          store.put(kept, key);
          return 'cleared';
        }
        if (!Number.isSafeInteger(saved.unreferencedSince) || saved.unreferencedSince! < 0 || saved.unreferencedSince! > now) {
          store.put({ ...saved, unreferencedSince: now }, key);
          return 'marked';
        }
        if (now - saved.unreferencedSince! >= IMAGE_UNREFERENCED_RETENTION_MS) candidates.set(key, saved.unreferencedSince!);
        return 'unchanged';
      });
      if (change === 'marked') result.marked++;
      if (change === 'cleared') result.cleared++;
    }
    // A second complete scan is required even for candidates marked by an old
    // browser session. Any read/migration/history failure leaves bytes intact.
    const second = await options.readRoots();
    const secondReason = unavailable(second);
    if (secondReason) return skip(secondReason);
    const confirmed = collectRoots(second);
    if (imageAttachmentActivity().generation !== generation) return skip('roots_changed');
    for (const id of imageAttachmentActivity().pinnedIds) confirmed.add(id);
    for (const [id, markedAt] of candidates) {
      if (confirmed.has(id)) continue;
      const change = await changeImage(id, generation, (saved, store) => {
        if (saved.unreferencedSince !== markedAt || now - markedAt < IMAGE_UNREFERENCED_RETENTION_MS) return 'unchanged';
        store.delete(id);
        return 'deleted';
      });
      if (change === 'deleted') result.deleted++;
      if (imageAttachmentActivity().generation !== generation) return skip('roots_changed');
    }
    return result;
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
    return skip('scan_failed');
  }
}

let maintenance: Promise<CacheMaintenanceResult> | null = null;
/** No filesystem/module-copy deletion; only acknowledged, aged image orphans. */
export function maintainCaches(options: CacheMaintenanceOptions): Promise<CacheMaintenanceResult> {
  if (maintenance) return maintenance;
  const attempt = runMaintenance(options);
  maintenance = attempt;
  void attempt.then(() => { if (maintenance === attempt) maintenance = null; });
  return attempt;
}
export { maintainCaches as collectUnusedImageAttachments };
