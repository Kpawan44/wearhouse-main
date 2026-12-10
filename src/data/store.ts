/**
 * Data access façade.
 *
 * Exposes the same function names and shapes the app already uses from
 * 'firebase/firestore', backed either by Firebase (unchanged behaviour) or by
 * the local warehouse server. Which one is active is decided by
 * VITE_BACKEND at build time, or by a value saved on the device.
 *
 * The point of the façade is that the app's ~8,800 lines of view and handler
 * code did not have to be rewritten to change where the data lives.
 */

import {
  collection as fsCollection,
  doc as fsDoc,
  onSnapshot as fsOnSnapshot,
  getDocs as fsGetDocs,
  getDoc as fsGetDoc,
  setDoc as fsSetDoc,
  updateDoc as fsUpdateDoc,
  deleteDoc as fsDeleteDoc,
  addDoc as fsAddDoc,
  runTransaction as fsRunTransaction,
  writeBatch as fsWriteBatch,
  query as fsQuery,
  where as fsWhere,
  serverTimestamp as fsServerTimestamp
} from 'firebase/firestore';

import * as local from './localClient';

export type Backend = 'firebase' | 'local';

/**
 * Resolves the active backend.
 *
 * An explicit device override wins, so a single build can be pointed at the
 * local server on a warehouse terminal and at Firebase elsewhere.
 */
export function getBackend(): Backend {
  try {
    const override = localStorage.getItem('stockflow_backend');
    if (override === 'local' || override === 'firebase') return override;
  } catch {
    /* storage unavailable */
  }
  const configured = (import.meta as any).env?.VITE_BACKEND;
  return configured === 'local' ? 'local' : 'firebase';
}

export function setBackend(backend: Backend) {
  localStorage.setItem('stockflow_backend', backend);
}

export const isLocalBackend = () => getBackend() === 'local';

/* ----------------------------------------------------------- reference types */

export interface LocalCollectionRef {
  __kind: 'collection';
  path: string;
}

export interface LocalDocRef {
  __kind: 'doc';
  collection: string;
  id: string;
}

export interface LocalQuery {
  __kind: 'query';
  path: string;
  filters: Array<{ field: string; op: string; value: any }>;
}

type AnyRef = any;

function randomId() {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

/* ------------------------------------------------------------ snapshot shapes */

function docSnapshot(id: string, data: any | null) {
  return {
    id,
    exists: () => data !== null && data !== undefined,
    data: () => (data === null || data === undefined ? undefined : data),
    get: (field: string) => (data ? data[field] : undefined),
    ref: { id }
  };
}

function querySnapshot(docs: any[]) {
  const snapshots = docs.map(d => docSnapshot(d.id, d));
  return {
    docs: snapshots,
    size: snapshots.length,
    empty: snapshots.length === 0,
    forEach: (cb: (snap: any) => void) => snapshots.forEach(cb)
  };
}

/* --------------------------------------------------------------- local layer */

function localCollection(_db: any, path: string, ...rest: string[]): AnyRef {
  if (rest.length > 0) {
    throw new Error(
      `Subcollections are not supported by the local warehouse server (got "${path}/${rest.join('/')}").`
    );
  }
  return { __kind: 'collection', path } as LocalCollectionRef;
}

function localDoc(dbOrRef: any, pathOrId?: string, id?: string): AnyRef {
  // doc(collectionRef) -> a new document with a generated id
  if (dbOrRef && dbOrRef.__kind === 'collection') {
    return { __kind: 'doc', collection: dbOrRef.path, id: pathOrId || randomId() } as LocalDocRef;
  }
  // doc(db, 'collection') -> generated id; doc(db, 'collection', 'id')
  if (!pathOrId) throw new Error('doc() requires a collection path.');
  return { __kind: 'doc', collection: pathOrId, id: id || randomId() } as LocalDocRef;
}

function localQuery(ref: AnyRef, ...constraints: any[]): AnyRef {
  const path = ref.__kind === 'query' ? ref.path : ref.path;
  const filters = [...(ref.filters || [])];
  for (const c of constraints) {
    if (c && c.__constraint === 'where') {
      filters.push({ field: c.field, op: c.op, value: c.value });
    }
    // orderBy/limit are not used by this app; if one appears, say so loudly
    // rather than silently returning unordered or unbounded results.
    else if (c && c.__constraint) {
      throw new Error(`Query constraint "${c.__constraint}" is not supported by the local backend.`);
    }
  }
  return { __kind: 'query', path, filters } as LocalQuery;
}

function localWhere(field: string, op: string, value: any) {
  return { __constraint: 'where', field, op, value };
}

function matches(doc: any, filters: Array<{ field: string; op: string; value: any }>) {
  return filters.every(f => {
    const actual = doc?.[f.field];
    switch (f.op) {
      case '==':
        return actual === f.value;
      case '!=':
        return actual !== f.value;
      case '>':
        return actual > f.value;
      case '>=':
        return actual >= f.value;
      case '<':
        return actual < f.value;
      case '<=':
        return actual <= f.value;
      case 'in':
        return Array.isArray(f.value) && f.value.includes(actual);
      case 'array-contains':
        return Array.isArray(actual) && actual.includes(f.value);
      default:
        throw new Error(`Unsupported filter operator "${f.op}".`);
    }
  });
}

function resolveQuery(ref: AnyRef): { path: string; filters: any[] } {
  if (ref.__kind === 'query') return { path: ref.path, filters: ref.filters };
  if (ref.__kind === 'collection') return { path: ref.path, filters: [] };
  throw new Error('Expected a collection or query reference.');
}

function localOnSnapshot(ref: AnyRef, onNext: any, onError?: any): () => void {
  // Firestore delivers the current value immediately; so do we, which is what
  // lets a terminal with no network render from its cached mirror at startup.
  const emit = () => {
    try {
      if (ref.__kind === 'doc') {
        onNext(docSnapshot(ref.id, local.readDoc(ref.collection, ref.id)));
      } else {
        const { path, filters } = resolveQuery(ref);
        const docs = local.listCollection(path).filter(d => matches(d, filters));
        onNext(querySnapshot(docs));
      }
    } catch (err) {
      if (onError) onError(err);
      else console.error('Snapshot listener failed:', err);
    }
  };

  const watched = ref.__kind === 'doc' ? ref.collection : resolveQuery(ref).path;
  const unsubscribe = local.subscribe(changed => {
    if (changed === watched) emit();
  });

  emit();
  return unsubscribe;
}

async function localGetDocs(ref: AnyRef) {
  const { path, filters } = resolveQuery(ref);
  // Served from the mirror: correct while online because the WebSocket keeps it
  // current, and still useful offline.
  const docs = local.listCollection(path).filter(d => matches(d, filters));
  return querySnapshot(docs);
}

async function localGetDoc(ref: AnyRef) {
  const cached = local.readDoc(ref.collection, ref.id);
  if (cached) return docSnapshot(ref.id, cached);

  // Not mirrored (a collection the client does not sync): ask the server.
  try {
    const result = await local.request<{ doc: any }>(
      `/api/collections/${encodeURIComponent(ref.collection)}/${encodeURIComponent(ref.id)}`
    );
    return docSnapshot(ref.id, result.doc);
  } catch {
    return docSnapshot(ref.id, null);
  }
}

async function localSetDoc(ref: AnyRef, data: any, options?: { merge?: boolean }) {
  const result = await local.request<{ doc: any }>(
    `/api/collections/${encodeURIComponent(ref.collection)}/${encodeURIComponent(ref.id)}`,
    { method: 'PUT', body: { data: stripUndefined(data), merge: !!options?.merge } }
  );
  local.applyLocal(ref.collection, ref.id, result.doc, 'set');
  return undefined;
}

async function localUpdateDoc(ref: AnyRef, data: any) {
  const result = await local.request<{ doc: any }>(
    `/api/collections/${encodeURIComponent(ref.collection)}/${encodeURIComponent(ref.id)}`,
    { method: 'PATCH', body: { data: stripUndefined(data) } }
  );
  local.applyLocal(ref.collection, ref.id, result.doc, 'set');
  return undefined;
}

async function localDeleteDoc(ref: AnyRef) {
  await local.request(
    `/api/collections/${encodeURIComponent(ref.collection)}/${encodeURIComponent(ref.id)}`,
    { method: 'DELETE' }
  );
  local.applyLocal(ref.collection, ref.id, null, 'delete');
  return undefined;
}

async function localAddDoc(ref: AnyRef, data: any) {
  const result = await local.request<{ doc: any }>(
    `/api/collections/${encodeURIComponent(ref.path)}`,
    { method: 'POST', body: { data: stripUndefined(data) } }
  );
  local.applyLocal(ref.path, result.doc.id, result.doc, 'set');
  return { id: result.doc.id };
}

function localWriteBatch() {
  const writes: any[] = [];
  return {
    set(ref: AnyRef, data: any, options?: { merge?: boolean }) {
      writes.push({
        op: 'set',
        collection: ref.collection,
        id: ref.id,
        data: stripUndefined(data),
        merge: !!options?.merge
      });
      return this;
    },
    update(ref: AnyRef, data: any) {
      writes.push({ op: 'update', collection: ref.collection, id: ref.id, data: stripUndefined(data) });
      return this;
    },
    delete(ref: AnyRef) {
      writes.push({ op: 'delete', collection: ref.collection, id: ref.id });
      return this;
    },
    async commit() {
      if (writes.length === 0) return;
      const result = await local.request<{ results: any[] }>('/api/batch', {
        method: 'POST',
        body: { writes }
      });
      // Reflect the committed state locally without waiting for the push.
      writes.forEach((w, i) => {
        if (w.op === 'delete') local.applyLocal(w.collection, w.id, null, 'delete');
        else local.applyLocal(w.collection, w.id, result.results?.[i] ?? w.data, 'set');
      });
    }
  };
}

/**
 * Client-side transactions are not offered by the local backend, by design.
 *
 * A transaction that spans a network round trip cannot hold a lock, which is
 * exactly how overselling creeps in. Every stock-changing operation instead has
 * a server endpoint that performs the whole thing inside one SQLite
 * transaction — see src/utils/atomicStockTransactions.ts, which routes there.
 */
function localRunTransaction(): never {
  throw new Error(
    'Client-side transactions are not available on the local server backend. ' +
      'Use the stock operation endpoints (postInwardAtomic, postOutwardAtomic, ' +
      'updateTransferStatusAtomic and friends), which run atomically on the server.'
  );
}

/** Firestore rejects undefined values; the JSON API would store nulls. */
function stripUndefined<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(stripUndefined) as any;
  const out: any = {};
  for (const [k, v] of Object.entries(value as any)) {
    if (v !== undefined) out[k] = stripUndefined(v);
  }
  return out;
}

/* ----------------------------------------------------------------- dispatch */

const useLocal = () => getBackend() === 'local';

export const collection: typeof fsCollection = ((...args: any[]) =>
  useLocal() ? localCollection(args[0], args[1], ...args.slice(2)) : (fsCollection as any)(...args)) as any;

export const doc: typeof fsDoc = ((...args: any[]) =>
  useLocal() ? localDoc(args[0], args[1], args[2]) : (fsDoc as any)(...args)) as any;

export const query: typeof fsQuery = ((...args: any[]) =>
  useLocal() ? localQuery(args[0], ...args.slice(1)) : (fsQuery as any)(...args)) as any;

export const where: typeof fsWhere = ((...args: any[]) =>
  useLocal() ? localWhere(args[0], args[1], args[2]) : (fsWhere as any)(...args)) as any;

export const onSnapshot: typeof fsOnSnapshot = ((...args: any[]) =>
  useLocal() ? localOnSnapshot(args[0], args[1], args[2]) : (fsOnSnapshot as any)(...args)) as any;

export const getDocs: typeof fsGetDocs = ((...args: any[]) =>
  useLocal() ? localGetDocs(args[0]) : (fsGetDocs as any)(...args)) as any;

export const getDoc: typeof fsGetDoc = ((...args: any[]) =>
  useLocal() ? localGetDoc(args[0]) : (fsGetDoc as any)(...args)) as any;

export const setDoc: typeof fsSetDoc = ((...args: any[]) =>
  useLocal() ? localSetDoc(args[0], args[1], args[2]) : (fsSetDoc as any)(...args)) as any;

export const updateDoc: typeof fsUpdateDoc = ((...args: any[]) =>
  useLocal() ? localUpdateDoc(args[0], args[1]) : (fsUpdateDoc as any)(...args)) as any;

export const deleteDoc: typeof fsDeleteDoc = ((...args: any[]) =>
  useLocal() ? localDeleteDoc(args[0]) : (fsDeleteDoc as any)(...args)) as any;

export const addDoc: typeof fsAddDoc = ((...args: any[]) =>
  useLocal() ? localAddDoc(args[0], args[1]) : (fsAddDoc as any)(...args)) as any;

export const writeBatch: typeof fsWriteBatch = ((...args: any[]) =>
  useLocal() ? localWriteBatch() : (fsWriteBatch as any)(...args)) as any;

export const runTransaction: typeof fsRunTransaction = ((...args: any[]) =>
  useLocal() ? localRunTransaction() : (fsRunTransaction as any)(...args)) as any;

export const serverTimestamp: typeof fsServerTimestamp = ((...args: any[]) =>
  useLocal() ? (new Date().toISOString() as any) : (fsServerTimestamp as any)(...args)) as any;

export { local };
export type { DocumentData, DocumentSnapshot, QuerySnapshot, DocumentReference, Firestore } from 'firebase/firestore';
