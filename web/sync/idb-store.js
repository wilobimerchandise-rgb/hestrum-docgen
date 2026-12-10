// @ts-check
// Keeps the device key in IndexedDB. IndexedDB can store a CryptoKey object itself, and a non-extractable key stays non-extractable when stored, so
// the private key is never turned into text and never goes into localStorage (Playbook 10.6: no secret in localStorage).

const STORE = 'keys';
const RECORD_ID = 'device';

/** @template T @param {IDBRequest<T>} request @returns {Promise<T>} */
const done = (request) => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error ?? new Error('IDB_REQUEST_FAILED'));
});

/** @param {IDBFactory} factory @param {string} name @returns {Promise<IDBDatabase>} */
function open(factory, name) {
  return new Promise((resolve, reject) => {
    const req = factory.open(name, 1);
    req.onupgradeneeded = () => { req.result.createObjectStore(STORE); };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IDB_OPEN_FAILED'));
    req.onblocked = () => reject(new Error('IDB_BLOCKED'));
  });
}

/**
 * @param {{ factory?: IDBFactory, name?: string }} [opts]
 * @returns {import('./device-key.js').KeyStore}
 */
export function createIndexedDbKeyStore(opts = {}) {
  const factory = opts.factory ?? indexedDB;
  const name = opts.name ?? 'hestrum-device';
  /** @template T @param {IDBTransactionMode} mode @param {(s: IDBObjectStore) => IDBRequest<T>} run @returns {Promise<T>} */
  async function use(mode, run) {
    const db = await open(factory, name);
    try {
      const tx = db.transaction(STORE, mode);
      const finished = new Promise((resolve, reject) => { tx.oncomplete = () => resolve(undefined); tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error ?? new Error('IDB_ABORTED')); });
      const value = await done(run(tx.objectStore(STORE)));
      await finished;
      return value;
    } finally { db.close(); }
  }
  return {
    async load() {
      const v = await use('readonly', (s) => s.get(RECORD_ID));
      return v === undefined ? null : /** @type {import('./device-key.js').DeviceKey} */ (v);
    },
    async save(key) { await use('readwrite', (s) => s.put({ privateKey: key.privateKey, publicKeySpki: key.publicKeySpki }, RECORD_ID)); },
    async clear() { await use('readwrite', (s) => s.delete(RECORD_ID)); },
  };
}
