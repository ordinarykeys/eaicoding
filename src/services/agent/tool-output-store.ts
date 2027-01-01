import { createStore } from 'idb-keyval';
import type { ToolOutputReference, ToolResult } from '@/types/llm';

const useStore = createStore('keyval-store', 'keyval');
const REF_PATTERN = /^tool-output:v1:[a-f0-9]{64}$/;
const HASH_PATTERN = /^[a-f0-9]{64}$/;
const encoder = new TextEncoder();
const pending = new Map<string, Promise<void>>();

interface StoredOutput {
  version: 1; scope: string; runId: string; toolCallId: string; toolName: string;
  reference: ToolOutputReference; body: string;
}
export interface ToolOutputCursor { line: number; offset: number }
export interface ToolOutputReadOptions { line?: number; offset?: number; maxLines?: number; maxChars?: number }
export interface ToolOutputReadResult {
  status: 'ok' | 'partial' | 'missing' | 'corruption'; ref: string; error?: string;
  reference?: ToolOutputReference; runId?: string; toolCallId?: string; toolName?: string;
  lines: Array<{ line: number; offset: number; text: string; complete: boolean }>;
  nextCursor: ToolOutputCursor | null;
  coverage: { returnedChars: number; returnedLines: number; totalLines: number; complete: boolean };
}
export interface ToolOutputSearchCursor extends ToolOutputCursor { ref: string }
export interface ToolOutputSearchOptions {
  cursor?: ToolOutputSearchCursor; maxResults?: number; maxChars?: number; maxScanChars?: number; maxRecords?: number;
}
export interface ToolOutputSearchResult {
  status: 'ok' | 'partial';
  matches: Array<{ reference: ToolOutputReference; runId: string; toolCallId: string; toolName: string; line: number; offset: number; textOffset: number; text: string; matchLength: number; truncated: boolean }>;
  issues: Array<{ ref: string; status: 'missing' | 'corruption'; error?: string }>;
  nextCursor: ToolOutputSearchCursor | null;
  coverage: { totalRecords: number; scannedRecords: number; verifiedRecords: number; missingRecords: number; corruptRecords: number; scannedChars: number; verifiedBytes: number; complete: boolean };
}
export class ToolOutputStoreError extends Error {
  constructor(public readonly code: 'conflict' | 'corruption', message: string) { super(message); this.name = 'ToolOutputStoreError'; }
}

function identity(value: string, name: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096) throw new TypeError(name + ' must be a nonempty string of at most 4096 characters');
  return value;
}
const prefix = (scope: string) => 'eaicoding-tool-output:v1:' + encodeURIComponent(identity(scope, 'scope')) + ':';
const key = (scope: string, ref: string) => prefix(scope) + ref;
function integer(value: number | undefined, fallback: number, min: number, max: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new RangeError(name + ' must be an integer between ' + min + ' and ' + max);
  return value;
}
function isReference(value: unknown): value is ToolOutputReference {
  const ref = value as ToolOutputReference | undefined;
  return !!ref && typeof ref.ref === 'string' && REF_PATTERN.test(ref.ref) && typeof ref.sha256 === 'string' && HASH_PATTERN.test(ref.sha256) && Number.isSafeInteger(ref.bytes) && ref.bytes >= 0 && Number.isSafeInteger(ref.lineCount) && ref.lineCount >= 1;
}
function sameReference(left: ToolOutputReference, right: ToolOutputReference): boolean {
  return left.ref === right.ref && left.bytes === right.bytes && left.sha256 === right.sha256 && left.lineCount === right.lineCount;
}
async function digest(text: string): Promise<string> {
  const hash = await globalThis.crypto.subtle.digest('SHA-256', encoder.encode(text));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}
const referenceId = async (scope: string, runId: string, toolCallId: string) => 'tool-output:v1:' + await digest(JSON.stringify([scope, runId, toolCallId]));
const lineCount = (text: string) => { let count = 1; for (let index = 0; index < text.length; index++) if (text.charCodeAt(index) === 10) count++; return count; };
function offsetAtLine(body: string, targetLine: number): number | null {
  if (targetLine === 1) return 0;
  let offset = 0;
  for (let line = 1; line < targetLine; line++) {
    const newline = body.indexOf('\n', offset);
    if (newline < 0) return null;
    offset = newline + 1;
  }
  return offset;
}

// The library update helper does not settle every failed get. Attach transaction
// handlers before requests, and resolve only after the transaction commits.
function transact<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore, done: (value: T) => void, fail: (error: unknown) => void) => void): Promise<T> {
  return useStore(mode, store => new Promise<T>((resolve, reject) => {
    const transaction = store.transaction; let value: T; let ready = false; let failure: unknown;
    const fail = (error: unknown) => { failure = error; try { transaction.abort(); } catch { /* It may already have aborted. */ } reject(error); };
    transaction.onerror = transaction.onabort = () => reject(failure ?? transaction.error ?? new Error('IndexedDB transaction failed'));
    transaction.oncomplete = () => ready ? resolve(value) : reject(new Error('IndexedDB transaction completed without a result'));
    try { action(store, result => { value = result; ready = true; }, fail); } catch (error) { fail(error); }
  }));
}
function serialized<T>(scope: string, action: () => Promise<T>): Promise<T> {
  const operation = (pending.get(scope) ?? Promise.resolve()).then(action);
  const settled = operation.then(() => {}, () => {}); pending.set(scope, settled);
  void settled.then(() => { if (pending.get(scope) === settled) pending.delete(scope); });
  return operation;
}
async function load(scope: string, expected: string | ToolOutputReference): Promise<{ status: 'ok'; record: StoredOutput } | { status: 'missing' | 'corruption'; error?: string }> {
  const ref = typeof expected === 'string' ? expected : expected.ref;
  const stored = await transact<unknown>('readonly', (store, done) => { const request = store.get(key(scope, ref)); request.onsuccess = () => done(request.result); });
  if (stored === undefined) return { status: 'missing' };
  const bad = (error: string) => ({ status: 'corruption' as const, error });
  const record = stored as StoredOutput;
  if (!record || record.version !== 1 || record.scope !== scope || typeof record.runId !== 'string' || !record.runId.trim() || typeof record.toolCallId !== 'string' || !record.toolCallId.trim() || typeof record.toolName !== 'string' || !record.toolName.trim() || typeof record.body !== 'string' || !isReference(record.reference)) return bad('Archive identity or format is invalid');
  if (record.reference.ref !== ref || await referenceId(scope, record.runId, record.toolCallId) !== ref) return bad('Archive identity does not match its reference');
  if (typeof expected !== 'string' && (!isReference(expected) || !sameReference(expected, record.reference))) return bad('Archive metadata differs from the expected reference');
  if (encoder.encode(record.body).byteLength !== record.reference.bytes || lineCount(record.body) !== record.reference.lineCount || await digest(record.body) !== record.reference.sha256) return bad('Archive bytes, line count or SHA256 do not match');
  let result: ToolResult; try { result = JSON.parse(record.body) as ToolResult; } catch { return bad('Archive body is not valid JSON'); }
  if (!result || result.toolCallId !== record.toolCallId || result.toolName !== record.toolName || typeof result.ok !== 'boolean' || !Number.isFinite(result.durationMs) || !Object.prototype.hasOwnProperty.call(result, 'content') || Object.prototype.hasOwnProperty.call(result, 'outputRef') || Object.prototype.hasOwnProperty.call(result, 'outputArchiveFailed')) return bad('Archive ToolResult envelope does not match its identity');
  return { status: 'ok', record };
}

export function archiveToolOutput(scope: string, runId: string, result: ToolResult): Promise<ToolOutputReference> {
  identity(scope, 'scope'); identity(runId, 'runId'); identity(result.toolCallId, 'toolCallId'); identity(result.toolName, 'toolName');
  // Snapshot before awaiting; later runner metadata or payload mutations cannot alter this write.
  const { outputRef: _reference, outputArchiveFailed: _failed, ...original } = result;
  const body = JSON.stringify(original, null, 2);
  if (typeof result.ok !== 'boolean' || !Number.isFinite(result.durationMs) || !Object.prototype.hasOwnProperty.call(original, 'content') || original.content === undefined) throw new TypeError('ToolResult must have a JSON serializable content and a valid status');
  return serialized(scope, async () => {
    const reference: ToolOutputReference = { ref: await referenceId(scope, runId, original.toolCallId), bytes: encoder.encode(body).byteLength, sha256: await digest(body), lineCount: lineCount(body) };
    const candidate: StoredOutput = { version: 1, scope, runId, toolCallId: original.toolCallId, toolName: original.toolName, body, reference };
    await transact<void>('readwrite', (store, done, fail) => {
      const request = store.get(key(scope, reference.ref));
      request.onsuccess = () => {
        try {
          const old = request.result as StoredOutput | undefined;
          if (old !== undefined && (!old || old.version !== 1 || old.scope !== scope || old.runId !== runId || old.toolCallId !== candidate.toolCallId || old.toolName !== candidate.toolName || old.body !== body || !isReference(old.reference) || !sameReference(old.reference, reference))) throw new ToolOutputStoreError('conflict', 'Refusing to replace an existing tool output with different content or identity');
          store.put(old ?? candidate, key(scope, reference.ref)); done();
        } catch (error) { fail(error); }
      };
    });
    const verified = await load(scope, reference);
    if (verified.status !== 'ok') throw new ToolOutputStoreError('corruption', 'Archive write could not be verified: ' + verified.status);
    return { ...reference };
  });
}

export async function verifyToolOutput(scope: string, reference: ToolOutputReference): Promise<boolean> {
  identity(scope, 'scope'); if (!isReference(reference)) return false;
  return (await load(scope, reference)).status === 'ok';
}

export async function readToolOutput(scope: string, reference: string | ToolOutputReference, options: ToolOutputReadOptions = {}): Promise<ToolOutputReadResult> {
  identity(scope, 'scope'); const ref = typeof reference === 'string' ? reference : reference.ref;
  if (!REF_PATTERN.test(ref)) throw new TypeError('Invalid tool output reference');
  let line = integer(options.line, 1, 1, Number.MAX_SAFE_INTEGER, 'line');
  let offset = integer(options.offset, 0, 0, Number.MAX_SAFE_INTEGER, 'offset');
  const maxLines = integer(options.maxLines, 80, 1, 200, 'maxLines');
  const maxChars = integer(options.maxChars, 12000, 1, 30000, 'maxChars');
  const loaded = await load(scope, reference);
  const empty = { ref, lines: [], nextCursor: null, coverage: { returnedChars: 0, returnedLines: 0, totalLines: 0, complete: false } };
  if (loaded.status !== 'ok') return { ...empty, ...loaded };
  const { record } = loaded, totalLines = record.reference.lineCount;
  if (line > totalLines + 1 || (line === totalLines + 1 && offset !== 0)) throw new RangeError('Read cursor is outside the archived JSON');
  let position = line <= totalLines ? offsetAtLine(record.body, line) : record.body.length + 1;
  if (position === null) throw new RangeError('Read cursor is outside the archived JSON');
  if (line <= totalLines) {
    const newline = record.body.indexOf('\n', position), end = newline < 0 ? record.body.length : newline;
    if (offset > end - position) throw new RangeError('Read cursor is outside the archived JSON');
  }
  const lines: ToolOutputReadResult['lines'] = []; let returnedChars = 0; let spent = 0;
  while (line <= totalLines && lines.length < maxLines && spent < maxChars) {
    const newline = record.body.indexOf('\n', position), end = newline < 0 ? record.body.length : newline;
    const lineLength = end - position;
    const text = record.body.slice(position + offset, Math.min(end, position + offset + maxChars - spent));
    const complete = offset + text.length === lineLength;
    lines.push({ line, offset, text, complete }); returnedChars += text.length; spent += Math.max(1, text.length);
    if (complete) { line++; offset = 0; position = newline < 0 ? record.body.length + 1 : newline + 1; } else offset += text.length;
  }
  const nextCursor = line <= totalLines ? { line, offset } : null;
  return { status: nextCursor ? 'partial' : 'ok', ref, reference: { ...record.reference }, runId: record.runId, toolCallId: record.toolCallId, toolName: record.toolName, lines, nextCursor, coverage: { returnedChars, returnedLines: lines.length, totalLines, complete: nextCursor === null } };
}

export async function searchToolOutputs(scope: string, query: string, options: ToolOutputSearchOptions = {}): Promise<ToolOutputSearchResult> {
  const scopePrefix = prefix(scope);
  if (typeof query !== 'string' || !query.length || query.length > 512 || (query.includes(String.fromCharCode(10)) || query.includes(String.fromCharCode(13)))) throw new TypeError('query must be a nonempty single-line literal of at most 512 characters');
  const maxResults = integer(options.maxResults, 20, 1, 100, 'maxResults');
  const maxChars = integer(options.maxChars, 8000, 1, 30000, 'maxChars');
  if (maxChars < query.length) throw new RangeError('maxChars must accommodate the complete query');
  const maxScanChars = integer(options.maxScanChars, 262144, 1, 1048576, 'maxScanChars');
  const maxRecords = integer(options.maxRecords, 50, 1, 200, 'maxRecords');
  if (options.cursor) { if (!REF_PATTERN.test(options.cursor.ref)) throw new TypeError('Invalid search cursor reference'); integer(options.cursor.line, 1, 1, Number.MAX_SAFE_INTEGER, 'cursor.line'); integer(options.cursor.offset, 0, 0, Number.MAX_SAFE_INTEGER, 'cursor.offset'); }
  const allKeys = await transact<IDBValidKey[]>('readonly', (store, done) => { const request = store.getAllKeys(); request.onsuccess = () => done(request.result); });
  const refs = allKeys.filter((item): item is string => typeof item === 'string' && item.startsWith(scopePrefix)).map(item => item.slice(scopePrefix.length)).sort();
  const output: ToolOutputSearchResult = { status: 'ok', matches: [], issues: [], nextCursor: null, coverage: { totalRecords: refs.length, scannedRecords: 0, verifiedRecords: 0, missingRecords: 0, corruptRecords: 0, scannedChars: 0, verifiedBytes: 0, complete: true } };
  let index = options.cursor ? refs.findIndex(ref => ref >= options.cursor!.ref) : 0; let returnedChars = 0;
  if (options.cursor && !refs.includes(options.cursor.ref)) output.issues.push({ ref: options.cursor.ref, status: 'missing', error: 'The search cursor archive no longer exists' });
  if (index < 0) index = refs.length;
  const stop = (cursor: ToolOutputSearchCursor | null) => { output.nextCursor = cursor; output.coverage.complete = cursor === null && output.issues.length === 0; output.status = output.coverage.complete ? 'ok' : 'partial'; return output; };
  for (; index < refs.length; index++) {
    const ref = refs[index];
    let line = options.cursor?.ref === ref ? options.cursor.line : 1; let offset = options.cursor?.ref === ref ? options.cursor.offset : 0;
    if (output.coverage.scannedRecords >= maxRecords || output.coverage.scannedChars >= maxScanChars) return stop({ ref, line, offset });
    output.coverage.scannedRecords++;
    if (!REF_PATTERN.test(ref)) { output.issues.push({ ref, status: 'corruption', error: 'Invalid stored archive key' }); output.coverage.corruptRecords++; continue; }
    const loaded = await load(scope, ref);
    if (loaded.status !== 'ok') { output.issues.push({ ref, ...loaded }); if (loaded.status === 'missing') output.coverage.missingRecords++; else output.coverage.corruptRecords++; continue; }
    const { record } = loaded; output.coverage.verifiedRecords++; output.coverage.verifiedBytes += record.reference.bytes;
    const totalLines = record.reference.lineCount;
    if (line > totalLines + 1 || (line === totalLines + 1 && offset !== 0)) throw new RangeError('Search cursor is outside the archived JSON');
    let position = line <= totalLines ? offsetAtLine(record.body, line) : record.body.length + 1;
    if (position === null) throw new RangeError('Search cursor is outside the archived JSON');
    if (line <= totalLines) {
      const newline = record.body.indexOf('\n', position), end = newline < 0 ? record.body.length : newline;
      if (offset > end - position) throw new RangeError('Search cursor is outside the archived JSON');
    }
    for (; line <= totalLines;) {
      const newline = record.body.indexOf('\n', position), end = newline < 0 ? record.body.length : newline;
      const lineLength = end - position;
      while (offset < lineLength) {
        const remaining = maxScanChars - output.coverage.scannedChars; if (!remaining) return stop({ ref, line, offset });
        const scanEnd = Math.min(lineLength, offset + remaining);
        // Only match starts inside the budget, but allow a match to finish beyond it.
        const windowEnd = Math.min(lineLength, scanEnd + query.length - 1);
        const distance = record.body.slice(position + offset, position + windowEnd).indexOf(query);
        if (distance < 0) { output.coverage.scannedChars += scanEnd - offset; offset = scanEnd; continue; }
        const found = offset + distance;
        output.coverage.scannedChars += distance; offset = found;
        if (maxChars - returnedChars < query.length) return stop({ ref, line, offset });
        const length = Math.min(Math.max(240, query.length), maxChars - returnedChars, lineLength);
        const start = Math.min(Math.max(0, found - Math.floor((length - query.length) / 2)), lineLength - length);
        const excerpt = record.body.slice(position + start, position + start + length);
        output.matches.push({ reference: { ...record.reference }, runId: record.runId, toolCallId: record.toolCallId, toolName: record.toolName, line, offset: found, textOffset: start, text: excerpt, matchLength: query.length, truncated: start > 0 || start + excerpt.length < lineLength });
        returnedChars += excerpt.length; offset++; output.coverage.scannedChars++;
        if (output.matches.length >= maxResults) return stop({ ref, line, offset });
      }
      // Charge the line boundary as well, so empty lines also consume the scan budget.
      if (output.coverage.scannedChars >= maxScanChars) return stop({ ref, line, offset });
      output.coverage.scannedChars++;
      line++; offset = 0; position = newline < 0 ? record.body.length + 1 : newline + 1;
      if (output.coverage.scannedChars >= maxScanChars && line <= totalLines) return stop({ ref, line, offset });
    }
  }
  return stop(null);
}

export function clearToolOutputs(scope: string): Promise<void> {
  const scopePrefix = prefix(scope);
  return serialized(scope, () => transact<void>('readwrite', (store, done, fail) => {
    const request = store.getAllKeys(); request.onsuccess = () => {
      try { for (const item of request.result) if (typeof item === 'string' && item.startsWith(scopePrefix)) store.delete(item); done(); } catch (error) { fail(error); }
    };
  }));
}
