// Test-only IndexedDB subset. It serializes transactions and rolls back aborted writes.
// This is an in-memory adapter, not fake-indexeddb or a browser persistence test.
export function createToolOutputIdbFixture(storage = new Map()) {
  const databases = new Map();
  const failures = new Map();
  const stats = { transactions: 0, commits: 0, aborts: 0, operations: [], opened: [] };
  const takeFailure = operation => failures.get(operation)?.shift();
  const event = target => ({ target, preventDefault() {}, stopPropagation() {} });
  const later = callback => setImmediate(callback);
  class Transaction {
    constructor(state, mode) {
      this.state = state; this.mode = mode; this.requests = []; this.error = null; this.finished = false; this.active = false;
      stats.transactions++; state.queue.push(this); if (state.queue.length === 1) later(() => this.start());
    }
    start() { this.active = true; this.draft = structuredClone(this.state.values); this.pump(); }
    objectStore() {
      const transaction = this;
      const request = (operation, action) => {
        if (this.finished) throw new Error('TransactionInactiveError');
        const result = { result: undefined, error: null };
        this.requests.push({ operation, action, result }); return result;
      };
      return {
        transaction,
        get: key => request('get', () => this.draft.get(key)),
        getAllKeys: () => request('keys', () => [...this.draft.keys()].sort()),
        getAll: () => request('values', () => [...this.draft.values()]),
        put: (value, key) => { const copy = structuredClone(value); return request('put', () => { if (this.mode !== 'readwrite') throw new Error('ReadOnlyError'); this.draft.set(key, copy); return key; }); },
        delete: key => request('delete', () => { if (this.mode !== 'readwrite') throw new Error('ReadOnlyError'); this.draft.delete(key); }),
        clear: () => request('clear', () => { if (this.mode !== 'readwrite') throw new Error('ReadOnlyError'); this.draft.clear(); }),
      };
    }
    pump() {
      later(() => {
        if (this.finished) return;
        const next = this.requests.shift();
        if (!next) {
          const failure = takeFailure('commit'); if (failure) { this.fail(failure); return; }
          if (this.mode === 'readwrite') { this.state.values.clear(); for (const [key, value] of this.draft) this.state.values.set(key, value); }
          stats.commits++; this.finished = true; this.oncomplete?.(event(this)); this.release(); return;
        }
        const { operation, action, result } = next; stats.operations.push(operation);
        try { const failure = takeFailure(operation); if (failure) throw failure; result.result = structuredClone(action()); result.onsuccess?.call(result, event(result)); }
        catch (error) { result.error = error; result.onerror?.call(result, event(result)); this.fail(error); return; }
        this.pump();
      });
    }
    fail(error) { if (this.finished) return; this.error = error; this.finished = true; stats.aborts++; this.onerror?.(event(this)); this.onabort?.(event(this)); this.release(); }
    abort() { this.fail(this.error ?? new Error('AbortError')); }
    release() { const queue = this.state.queue; queue.splice(queue.indexOf(this), 1); if (queue[0]) later(() => queue[0].start()); }
  }
  const indexedDB = {
    open(name) {
      const request = { result: undefined, error: null }; stats.opened.push(name);
      later(() => {
        const failure = takeFailure('open'); if (failure) { request.error = failure; request.onerror?.(event(request)); return; }
        const fresh = !databases.has(name);
        const stores = databases.get(name) ?? new Map(); databases.set(name, stores);
        const db = {
          createObjectStore(storeName) { if (!stores.has(storeName)) stores.set(storeName, { values: name === 'keyval-store' && storeName === 'keyval' ? storage : new Map(), queue: [] }); },
          transaction(storeName, mode) { const state = stores.get(storeName); if (!state) throw new Error('NotFoundError'); return new Transaction(state, mode); },
          close() { db.onclose?.(); },
        };
        request.result = db; if (fresh) request.onupgradeneeded?.(event(request)); request.onsuccess?.(event(request));
      }); return request;
    },
  };
  const promisify = request => new Promise((resolve, reject) => { request.onsuccess = request.oncomplete = () => resolve(request.result); request.onerror = request.onabort = () => reject(request.error); });
  const createStore = (database, table) => {
    let opened;
    return (mode, callback) => {
      if (!opened) { const request = indexedDB.open(database); request.onupgradeneeded = () => request.result.createObjectStore(table); opened = promisify(request); }
      return opened.then(db => callback(db.transaction(table, mode).objectStore(table)));
    };
  };
  const defaultStore = createStore('keyval-store', 'keyval');
  const get = (key, store = defaultStore) => store('readonly', objectStore => promisify(objectStore.get(key)));
  const set = (key, value, store = defaultStore) => store('readwrite', objectStore => { objectStore.put(value, key); return promisify(objectStore.transaction); });
  const delMany = (keys, store = defaultStore) => store('readwrite', objectStore => { keys.forEach(key => objectStore.delete(key)); return promisify(objectStore.transaction); });
  const del = (key, store = defaultStore) => delMany([key], store);
  const keys = (store = defaultStore) => store('readonly', objectStore => promisify(objectStore.getAllKeys()));
  const update = (key, updater, store = defaultStore) => store('readwrite', objectStore => new Promise((resolve, reject) => {
    const transaction = objectStore.transaction; transaction.onabort = transaction.onerror = () => reject(transaction.error); transaction.oncomplete = () => resolve();
    const request = objectStore.get(key); request.onsuccess = () => { try { objectStore.put(updater(request.result), key); } catch (error) { reject(error); transaction.abort(); } };
  }));
  return { indexedDB, storage, stats, createStore, get, set, del, keys, delMany, update, failNext(operation, error = new Error('Injected IndexedDB ' + operation + ' failure')) { const queue = failures.get(operation) ?? []; queue.push(error); failures.set(operation, queue); } };
}
