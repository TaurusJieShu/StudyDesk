// P1-4: durable extension-side IndexedDB store for sealed (rolled/stopped)
// recording segments. A sealed blob is written here BEFORE any network I/O
// and only deleted after the receiver acknowledges a real cardId, so an
// offline receiver, service-worker restart or browser restart can never lose
// a 17-minute recording. No auth token is ever persisted.

export const SEALED_AUDIO_DB_NAME = 'studydesk_sealed_audio';
export const SEALED_AUDIO_DB_VERSION = 1;
export const SEALED_AUDIO_STORE = 'sealed_segments';

let cachedFactory = null;
let cachedDbPromise = null;

function resolveFactory(factory) {
  if (factory && typeof factory.open === 'function') return factory;
  const candidate = globalThis.indexedDB;
  if (candidate && typeof candidate.open === 'function') return candidate;
  return null;
}

function requestToPromise(request) {
  return new Promise((resolve, reject) => {
    if (!request) {
      resolve(null);
      return;
    }
    let settled = false;
    const done = (fn) => (event) => {
      if (settled) return;
      settled = true;
      fn(event);
    };
    request.onsuccess = done((event) => {
      resolve((event && event.target && event.target.result) ?? request.result ?? null);
    });
    request.onerror = done((event) => {
      reject(
        (event && event.target && event.target.error) ||
          request.error ||
          new Error('IndexedDB 请求失败')
      );
    });
  });
}

function waitForTransaction(tx, request) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let requestDone = false;
    let txDone = false;
    let requestResult = null;
    const fail = (error, fallbackMessage) => {
      if (settled) return;
      settled = true;
      reject(error || new Error(fallbackMessage));
    };
    const maybeResolve = () => {
      if (settled || !requestDone || !txDone) return;
      settled = true;
      resolve(requestResult);
    };
    if (!tx) {
      fail(new Error('IndexedDB 事务不可用'), 'IndexedDB 事务不可用');
      return;
    }
    if (!request) {
      fail(new Error('IndexedDB 请求不可用'), 'IndexedDB 请求不可用');
      return;
    }
    tx.oncomplete = () => {
      txDone = true;
      maybeResolve();
    };
    tx.onabort = (event) => {
      fail((event && event.target && event.target.error) || tx.error, 'IndexedDB 事务已中止');
    };
    tx.onerror = (event) => {
      fail((event && event.target && event.target.error) || tx.error, 'IndexedDB 事务失败');
    };
    request.onsuccess = (event) => {
      requestResult = (event && event.target && event.target.result) ?? request.result ?? null;
      requestDone = true;
      maybeResolve();
    };
    request.onerror = (event) => {
      fail((event && event.target && event.target.error) || request.error, 'IndexedDB 请求失败');
    };
  });
}

export function openSealedAudioDb(factory = null) {
  const source = resolveFactory(factory);
  if (!source) return Promise.resolve(null);
  if (cachedFactory === source && cachedDbPromise) return cachedDbPromise;
  cachedFactory = source;
  const pending = new Promise((resolve) => {
    let request;
    try {
      request = source.open(SEALED_AUDIO_DB_NAME, SEALED_AUDIO_DB_VERSION);
    } catch {
      resolve(null);
      return;
    }
    if (!request) {
      resolve(null);
      return;
    }
    request.onupgradeneeded = () => {
      try {
        const db = request.result;
        if (db && typeof db.createObjectStore === 'function' && !db.objectStoreNames?.contains?.(SEALED_AUDIO_STORE)) {
          db.createObjectStore(SEALED_AUDIO_STORE, { keyPath: 'operationId' });
        }
      } catch {
        /* an existing store with the same name is fine */
      }
    };
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => resolve(null);
    request.onblocked = () => resolve(null);
  }).then((db) => {
    if (!db && cachedDbPromise === pending) {
      cachedFactory = null;
      cachedDbPromise = null;
    }
    return db;
  });
  cachedDbPromise = pending;
  return pending;
}

/** Test hook: forget the cached connection (e.g. after swapping a fake factory). */
export function resetSealedAudioDbCache() {
  cachedFactory = null;
  cachedDbPromise = null;
}

export async function persistSealedSegment(record, factory = null) {
  if (!record || typeof record !== 'object') return false;
  const operationId = typeof record.operationId === 'string' ? record.operationId.trim() : '';
  if (!operationId) return false;
  const db = await openSealedAudioDb(factory);
  if (!db || typeof db.transaction !== 'function') return false;
  const payload = {
    operationId,
    sessionId: typeof record.sessionId === 'string' ? record.sessionId : '',
    segmentIndex: Number.isFinite(Number(record.segmentIndex)) ? Number(record.segmentIndex) : 0,
    segmentTotal:
      record.segmentTotal === null || record.segmentTotal === undefined
        ? null
        : Number(record.segmentTotal),
    receiverOrigin: typeof record.receiverOrigin === 'string' ? record.receiverOrigin : '',
    mimeType: typeof record.mimeType === 'string' ? record.mimeType : 'audio/webm;codecs=opus',
    meta: record.meta && typeof record.meta === 'object' ? record.meta : null,
    blob: record.blob || null,
    bytes: Number(record.bytes) || (record.blob && record.blob.size) || 0,
    createdAt: typeof record.createdAt === 'string' ? record.createdAt : new Date().toISOString(),
    attempts: Number(record.attempts) || 0
  };
  try {
    const tx = db.transaction(SEALED_AUDIO_STORE, 'readwrite');
    const store = tx.objectStore(SEALED_AUDIO_STORE);
    await waitForTransaction(tx, store.put(payload));
    return true;
  } catch {
    return false;
  }
}

export async function listSealedSegments(factory = null) {
  const db = await openSealedAudioDb(factory);
  if (!db || typeof db.transaction !== 'function') return [];
  try {
    const tx = db.transaction(SEALED_AUDIO_STORE, 'readonly');
    const store = tx.objectStore(SEALED_AUDIO_STORE);
    const result =
      typeof store.getAll === 'function'
        ? await requestToPromise(store.getAll())
        : typeof store.values === 'function'
          ? await requestToPromise(store.values())
          : [];
    return (Array.isArray(result) ? result : []).filter(
      (entry) => entry && typeof entry.operationId === 'string'
    );
  } catch {
    return [];
  }
}

export async function deleteSealedSegment(operationId, factory = null) {
  const key = typeof operationId === 'string' ? operationId.trim() : '';
  if (!key) return false;
  const db = await openSealedAudioDb(factory);
  if (!db || typeof db.transaction !== 'function') return false;
  try {
    const tx = db.transaction(SEALED_AUDIO_STORE, 'readwrite');
    const store = tx.objectStore(SEALED_AUDIO_STORE);
    await waitForTransaction(tx, store.delete(key));
    return true;
  } catch {
    return false;
  }
}

export async function countSealedSegments(factory = null) {
  const records = await listSealedSegments(factory);
  return records.length;
}
