/**
 * Local-backend reads, in Firestore's snapshot shapes.
 *
 * Kept in its own module because two callers need it: the data façade
 * (src/data/store.ts) and the legacy timeout wrappers in src/firebase.ts that
 * much of the app still imports `getDoc`/`getDocs` from. Sharing the
 * implementation means there is one definition of what a snapshot looks like,
 * and no import cycle between those two modules.
 */

import * as local from './localClient';

export interface Filter {
  field: string;
  op: string;
  value: any;
}

/** A Firestore-shaped DocumentSnapshot over a plain object. */
export function docSnapshot(id: string, data: any | null) {
  return {
    id,
    exists: () => data !== null && data !== undefined,
    data: () => (data === null || data === undefined ? undefined : data),
    get: (field: string) => (data ? data[field] : undefined),
    ref: { id }
  };
}

/** A Firestore-shaped QuerySnapshot over a list of plain objects. */
export function querySnapshot(docs: any[]) {
  const snapshots = docs.map(d => docSnapshot(d.id, d));
  return {
    docs: snapshots,
    size: snapshots.length,
    empty: snapshots.length === 0,
    forEach: (cb: (snap: any) => void) => snapshots.forEach(cb)
  };
}

export function matches(doc: any, filters: Filter[]): boolean {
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

export function resolveQuery(ref: any): { path: string; filters: Filter[] } {
  if (ref?.__kind === 'query') return { path: ref.path, filters: ref.filters || [] };
  if (ref?.__kind === 'collection') return { path: ref.path, filters: [] };
  throw new Error('Expected a collection or query reference.');
}

/**
 * Reads one document.
 *
 * Served from the terminal's mirror, which the WebSocket keeps current, so this
 * is both fast and usable with the server unreachable. Collections the client
 * does not mirror fall through to the server.
 */
export async function getDocLocal(ref: any) {
  const cached = local.readDoc(ref.collection, ref.id);
  if (cached) return docSnapshot(ref.id, cached);

  try {
    const result = await local.request<{ doc: any }>(
      `/api/collections/${encodeURIComponent(ref.collection)}/${encodeURIComponent(ref.id)}`
    );
    return docSnapshot(ref.id, result.doc);
  } catch {
    // Absent rather than an error: callers check exists(), and a terminal
    // offline from a collection it does not mirror should not crash the view.
    return docSnapshot(ref.id, null);
  }
}

export async function getDocsLocal(ref: any) {
  const { path, filters } = resolveQuery(ref);
  const docs = local.listCollection(path).filter(d => matches(d, filters));
  return querySnapshot(docs);
}
