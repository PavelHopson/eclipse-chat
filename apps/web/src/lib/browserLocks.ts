// Browser integration only. Keep the existing Web Lock names for clients
// already running, and serialize short localStorage mutations in IndexedDB
// across documents with different Web Locks support. No user data goes here.
const GATE = "eclipse-chat:coordination:v1";
const STORE = "gate";
const WAIT_MS = 10_000;

export class CoordinationUnavailable extends Error {
  constructor() { super("Безопасное сохранение недоступно. Проверьте разрешения браузера на хранение данных."); }
}

function database(): IDBFactory | undefined {
  try {
    const factory = globalThis.indexedDB;
    if (globalThis.isSecureContext && typeof factory?.open === "function"
        && typeof factory.deleteDatabase === "function") return factory;
  } catch { /* denied by browser policy */ }
  if (typeof globalThis.navigator?.locks?.request === "function") return undefined;
  throw new CoordinationUnavailable();
}

// IndexedDB serializes the writers, but another renderer can still have an
// older localStorage snapshot. Publish an opaque marker AFTER the write.
// A lagging tab may retry acquiring the gate, never the mutation itself.
const VISIBLE_WRITE = GATE + ":visible";
const WAIT_FOR_STORAGE = Symbol("wait-for-storage");

function tryWrite<T>(db: IDBDatabase, deadline: number, change: () => T): Promise<T | typeof WAIT_FOR_STORAGE> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    const store = tx.objectStore(STORE);
    const previous = store.get(0);
    let value: T | typeof WAIT_FOR_STORAGE;
    tx.onabort = () => reject(new CoordinationUnavailable());
    tx.oncomplete = () => resolve(value);
    previous.onsuccess = () => {
      try {
        if (Date.now() >= deadline) throw new CoordinationUnavailable();
        const seen = localStorage.getItem(VISIBLE_WRITE);
        const last = previous.result;
        if (last && last.id !== seen && (seen !== null || last.time + WAIT_MS > Date.now())) {
          value = WAIT_FOR_STORAGE;
          return;
        }
        // Reserve the fixed-size key before touching account or draft data.
        if (seen === null) localStorage.setItem(VISIBLE_WRITE, crypto.randomUUID());
        const id = crypto.randomUUID();
        value = change();
        localStorage.setItem(VISIBLE_WRITE, id);
        store.put({ id, time: Date.now() }, 0);
      } catch (error) { reject(error); }
    };
  });
}

async function serialized<T>(factory: IDBFactory, change: () => T): Promise<T> {
  const deadline = Date.now() + WAIT_MS;
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    let open: IDBOpenDBRequest;
    try { open = factory.open(GATE, 1); }
    catch { reject(new CoordinationUnavailable()); return; }
    let failed = false;
    const fail = () => {
      failed = true;
      clearTimeout(timer);
      reject(new CoordinationUnavailable());
    };
    const timer = setTimeout(fail, WAIT_MS);
    open.onerror = open.onblocked = fail;
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onsuccess = () => {
      clearTimeout(timer);
      if (failed) open.result.close();
      else resolve(open.result);
    };
  });
  try {
    while (Date.now() < deadline) {
      const result = await tryWrite(db, deadline, change);
      if (result !== WAIT_FOR_STORAGE) return result;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new CoordinationUnavailable();
  } finally { db.close(); }
}

export async function storageWrite<T>(name: string, change: () => T): Promise<T> {
  const factory = database();
  const locks = globalThis.navigator?.locks;
  if (typeof locks?.request !== "function") {
    if (!factory) throw new CoordinationUnavailable();
    return serialized(factory, change);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), WAIT_MS);
  try {
    return await locks.request(name, { mode: "exclusive", signal: controller.signal }, () => {
      clearTimeout(timer);
      return factory ? serialized(factory, change) : change();
    });
  } finally { clearTimeout(timer); }
}

// A draft owner is a fresh UUID per document, never reused after pagehide.
// Keep a connection to an EMPTY, private marker DB while that owner is live.
// Its lifetime follows the tab even when timers are frozen. No heartbeat or
// timeout can declare a live document dead. The journal lives elsewhere.
const marker = (owner: string) => "eclipse-chat:draft-presence:v1:" + owner;

export async function holdDraftPresence(owner: string, lost: () => void): Promise<() => void> {
  const factory = database();
  if (!factory) return () => {};
  return new Promise((resolve, reject) => {
    const name = marker(owner);
    let open: IDBOpenDBRequest;
    try { open = factory.open(name, 1); }
    catch { reject(new CoordinationUnavailable()); return; }
    let created = false;
    let expired = false;
    const fail = () => {
      expired = true;
      clearTimeout(timer);
      reject(new CoordinationUnavailable());
    };
    const timer = setTimeout(fail, WAIT_MS);
    open.onblocked = open.onerror = fail;
    open.onupgradeneeded = () => { created = true; };
    open.onsuccess = () => {
      clearTimeout(timer);
      const db = open.result;
      if (!created || expired) { db.close(); fail(); return; }
      db.onclose = lost;
      resolve(() => {
        db.onclose = null;
        db.close();
        // Cleanup is optional. A crash can also leave an empty marker.
        try { factory.deleteDatabase(name); } catch { /* next discard probes it */ }
      });
    };
  });
}

export async function draftOwnerIdle(owner: string): Promise<boolean> {
  const factory = database();
  if (!factory) return true;
  return new Promise((resolve, reject) => {
    // Deletion of this empty marker succeeds only after all connections close.
    // A blocked request may finish later, but can never perform the discard.
    const probe = factory.deleteDatabase(marker(owner));
    const timer = setTimeout(() => resolve(false), WAIT_MS);
    probe.onblocked = () => { clearTimeout(timer); resolve(false); };
    probe.onerror = () => { clearTimeout(timer); reject(new CoordinationUnavailable()); };
    probe.onsuccess = () => { clearTimeout(timer); resolve(true); };
  });
}
