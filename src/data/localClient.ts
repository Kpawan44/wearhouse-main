/**
 * Transport for the local warehouse server.
 *
 * Holds an in-memory mirror of every synced collection, hydrated once from
 * /api/sync/snapshot and kept current by change events pushed over WebSocket.
 * Reads are served from the mirror, which is why the app stays usable the
 * moment the Wi-Fi drops: the data is already on the terminal.
 *
 * The mirror is also written to localStorage, so a terminal that starts up with
 * no network at all still opens with the last known stock position instead of
 * an empty screen.
 */

export type ChangeOp = 'set' | 'update' | 'delete';

export interface ServerChange {
  seq: number;
  collection: string;
  docId: string;
  op: ChangeOp;
  data: any;
  at: number;
}

type Listener = (collection: string) => void;

const CACHE_KEY = 'stockflow_local_mirror';
const SEQ_KEY = 'stockflow_local_seq';
const TOKEN_KEY = 'stockflow_local_token';
const SESSION_KEY = 'stockflow_local_user';

/**
 * Where the server lives.
 *
 * When the app is served by the server itself (the normal case on the LAN, and
 * through a Cloudflare Tunnel from outside) this is same-origin, so nothing
 * needs configuring. The Electron and Capacitor builds load from a local file
 * and must be told, via VITE_SERVER_URL at build time or a value the operator
 * saves on the sign-in screen.
 */
export function getServerUrl(): string {
  const stored = typeof localStorage !== 'undefined' ? localStorage.getItem('stockflow_server_url') : null;
  if (stored) return stored.replace(/\/+$/, '');

  const injected = (import.meta as any).env?.VITE_SERVER_URL;
  if (injected) return String(injected).replace(/\/+$/, '');

  if (typeof window !== 'undefined' && window.location.protocol.startsWith('http')) {
    return window.location.origin;
  }
  // Packaged app with nothing configured yet; the sign-in screen asks for it.
  return '';
}

export function setServerUrl(url: string) {
  localStorage.setItem('stockflow_server_url', url.replace(/\/+$/, ''));
}

/* ------------------------------------------------------------------- session */

export function getToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setToken(token: string | null) {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* private browsing */
  }
}

export interface LocalUser {
  uid: string;
  name: string;
  role: 'Super Admin' | 'Store Operator' | 'Viewer';
  warehouseId: string;
  mustChangePin?: boolean;
}

export function getStoredUser(): LocalUser | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    return raw ? (JSON.parse(raw) as LocalUser) : null;
  } catch {
    return null;
  }
}

export function setStoredUser(user: LocalUser | null) {
  try {
    if (user) localStorage.setItem(SESSION_KEY, JSON.stringify(user));
    else localStorage.removeItem(SESSION_KEY);
  } catch {
    /* ignore */
  }
}

/* --------------------------------------------------------------------- mirror */

type Mirror = Record<string, Record<string, any>>;

const mirror: Mirror = {};
let seq = 0;
const listeners = new Set<Listener>();
let connectionListeners = new Set<(online: boolean) => void>();
let socket: WebSocket | null = null;
let reconnectTimer: any = null;
let reconnectDelay = 1000;
let serverReachable = false;
let hydrated = false;

export const SYNCED_COLLECTIONS = [
  'warehouses',
  'products',
  'suppliers',
  'customers',
  'stocks',
  'movements',
  'inwards',
  'outwards',
  'transfers',
  'adjustments',
  'auditLogs',
  'notifications',
  'exceptions',
  'inventoryExceptions',
  'users'
];

function loadCachedMirror() {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (raw) Object.assign(mirror, JSON.parse(raw));
    seq = Number(localStorage.getItem(SEQ_KEY) || 0);
  } catch {
    /* corrupt cache is not worth crashing over */
  }
}

let persistTimer: any = null;
function persistMirror() {
  // Debounced: a bulk sync can touch thousands of documents and serialising on
  // every one would stall the UI thread.
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify(mirror));
      localStorage.setItem(SEQ_KEY, String(seq));
    } catch (err) {
      // Quota exceeded on a terminal with a long ledger: drop the heaviest
      // collection from the cache rather than lose the rest.
      try {
        const trimmed = { ...mirror, movements: {}, auditLogs: {} };
        localStorage.setItem(CACHE_KEY, JSON.stringify(trimmed));
        localStorage.setItem(SEQ_KEY, String(seq));
      } catch {
        console.warn('Local mirror could not be cached:', err);
      }
    }
  }, 400);
}

export function getCollection(name: string): Record<string, any> {
  if (!mirror[name]) mirror[name] = {};
  return mirror[name];
}

export function listCollection(name: string): any[] {
  return Object.values(getCollection(name));
}

export function readDoc(name: string, id: string): any | null {
  return getCollection(name)[id] ?? null;
}

/** Applies a document locally and notifies listeners for that collection. */
export function applyLocal(collection: string, id: string, data: any | null, op: ChangeOp = 'set') {
  const bucket = getCollection(collection);
  if (op === 'delete' || data === null) {
    delete bucket[id];
  } else if (op === 'update') {
    bucket[id] = { ...(bucket[id] || {}), ...data, id };
  } else {
    bucket[id] = { ...data, id };
  }
  persistMirror();
  notify(collection);
}

function notify(collection: string) {
  for (const listener of listeners) {
    try {
      listener(collection);
    } catch (err) {
      console.error('Local store listener failed:', err);
    }
  }
}

export function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function onConnectionChange(listener: (online: boolean) => void): () => void {
  connectionListeners.add(listener);
  listener(serverReachable);
  return () => connectionListeners.delete(listener);
}

function setReachable(value: boolean) {
  if (serverReachable === value) return;
  serverReachable = value;
  for (const l of connectionListeners) {
    try {
      l(value);
    } catch {
      /* ignore */
    }
  }
}

export function isServerReachable() {
  return serverReachable;
}

export function isHydrated() {
  return hydrated;
}

/* ----------------------------------------------------------------- requests */

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

export async function request<T = any>(
  path: string,
  { method = 'GET', body, timeoutMs = 15000 }: { method?: string; body?: any; timeoutMs?: number } = {}
): Promise<T> {
  const base = getServerUrl();
  if (!base) {
    throw new ApiError('No warehouse server address is configured on this device.', 0);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const token = getToken();

  try {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal
    });

    setReachable(true);

    let payload: any = null;
    try {
      payload = await res.json();
    } catch {
      /* empty body */
    }

    if (!res.ok) {
      // An expired or revoked session: clear it so the app returns to sign-in
      // rather than looping on failed requests.
      if (res.status === 401) {
        setToken(null);
        setStoredUser(null);
      }
      throw new ApiError(payload?.error || `Request failed with status ${res.status}.`, res.status);
    }
    return payload as T;
  } catch (err: any) {
    if (err instanceof ApiError) throw err;
    setReachable(false);
    if (err?.name === 'AbortError') {
      throw new ApiError('The warehouse server did not respond in time.', 0);
    }
    throw new ApiError(
      `Could not reach the warehouse server at ${base}. Check that the server PC is on and this device is on the same network.`,
      0
    );
  }
}

/* ---------------------------------------------------------------------- auth */

export async function login(username: string, pin: string) {
  const result = await request<{
    token: string;
    user: LocalUser;
    expiresAt: number;
  }>('/api/auth/login', { method: 'POST', body: { username, pin, device: deviceLabel() } });

  setToken(result.token);
  setStoredUser(result.user);
  await hydrate();
  connectRealtime();
  return result;
}

export async function logout() {
  try {
    await request('/api/auth/logout', { method: 'POST' });
  } catch {
    // Signing out locally matters more than telling the server about it.
  }
  setToken(null);
  setStoredUser(null);
  disconnectRealtime();
}

export async function changePin(currentPin: string, newPin: string) {
  return request('/api/auth/change-pin', { method: 'POST', body: { currentPin, newPin } });
}

function deviceLabel() {
  if (typeof navigator === 'undefined') return 'unknown';
  return `${navigator.platform || 'device'} / ${(navigator.userAgent || '').slice(0, 80)}`;
}

/* ------------------------------------------------------------------ hydration */

/**
 * Loads the full server state into the mirror.
 *
 * Called at sign-in, and again whenever the server says a delta cannot be
 * trusted — after a database restore, or when a terminal was offline longer
 * than the change log retains.
 */
export async function hydrate(): Promise<void> {
  const result = await request<{ seq: number; collections: Record<string, any[]> }>(
    '/api/sync/snapshot',
    { timeoutMs: 60000 }
  );

  for (const [name, docs] of Object.entries(result.collections)) {
    const bucket: Record<string, any> = {};
    for (const doc of docs) {
      if (doc && doc.id) bucket[doc.id] = doc;
    }
    mirror[name] = bucket;
  }
  seq = result.seq;
  hydrated = true;
  persistMirror();
  for (const name of Object.keys(result.collections)) notify(name);
}

/** Pulls only what changed since the last known sequence. */
export async function catchUp(): Promise<void> {
  const result = await request<{ seq: number; changes: ServerChange[] }>(
    `/api/sync/changes?since=${seq}`
  );
  applyChanges(result.changes);
}

function applyChanges(changes: ServerChange[]) {
  if (!changes || changes.length === 0) return;
  const touched = new Set<string>();
  for (const change of changes) {
    const bucket = getCollection(change.collection);
    if (change.op === 'delete') delete bucket[change.docId];
    else if (change.data) bucket[change.docId] = { ...change.data, id: change.docId };
    touched.add(change.collection);
    if (change.seq > seq) seq = change.seq;
  }
  persistMirror();
  for (const name of touched) notify(name);
}

/* ------------------------------------------------------------------ realtime */

export function connectRealtime() {
  const base = getServerUrl();
  const token = getToken();
  if (!base || !token || typeof WebSocket === 'undefined') return;
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
    return;
  }

  const wsUrl = base.replace(/^http/, 'ws') + '/ws';
  try {
    socket = new WebSocket(wsUrl);
  } catch {
    scheduleReconnect();
    return;
  }

  socket.onopen = () => {
    reconnectDelay = 1000;
    setReachable(true);
    socket?.send(JSON.stringify({ type: 'auth', token: getToken(), since: seq }));
  };

  socket.onmessage = event => {
    let msg: any;
    try {
      msg = JSON.parse(String(event.data));
    } catch {
      return;
    }

    if (msg.type === 'changes') {
      applyChanges(msg.changes);
    } else if (msg.type === 'resync_required') {
      // The delta is not trustworthy, so reload everything rather than carry on
      // with a mirror that is quietly missing transactions.
      hydrate().catch(err => console.error('Resync failed:', err));
    } else if (msg.type === 'auth_ok') {
      if (!hydrated) hydrate().catch(err => console.error('Initial sync failed:', err));
    } else if (msg.type === 'auth_failed') {
      setToken(null);
      setStoredUser(null);
    }
  };

  socket.onclose = () => {
    socket = null;
    scheduleReconnect();
  };

  socket.onerror = () => {
    setReachable(false);
  };
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  if (!getToken()) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    // Exponential backoff, capped: a terminal left on overnight next to a dead
    // server should not hammer the network.
    reconnectDelay = Math.min(reconnectDelay * 2, 30000);
    connectRealtime();
    // Also catch up over HTTP, in case the socket is blocked but HTTP is not.
    catchUp().catch(() => {});
  }, reconnectDelay);
}

export function disconnectRealtime() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (socket) {
    socket.onclose = null;
    try {
      socket.close();
    } catch {
      /* already closed */
    }
    socket = null;
  }
}

/* ------------------------------------------------------------- initialisation */

loadCachedMirror();

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    connectRealtime();
    catchUp().catch(() => {});
  });
  // A terminal waking from sleep has usually missed changes.
  document.addEventListener?.('visibilitychange', () => {
    if (document.visibilityState === 'visible' && getToken()) {
      connectRealtime();
      catchUp().catch(() => {});
    }
  });
  if (getToken()) connectRealtime();
}
