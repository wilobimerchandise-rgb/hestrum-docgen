// @ts-check
// The phone's side of device sync (Playbook 10.6, 12.6): asks for a lease and sends queued signed actions to the sync function. No page, no storage and no
// secrets here; the device key comes in from device-key.js and every answer comes back as a plain object saying what happened, so a screen can decide
// what to show. Every request has a time limit and can be cancelled. Nothing is retried here: the caller's queue decides when.
import { signMessage } from './device-key.js';
import { catalogueMessage, intentMessage, leaseMessage, pullMessage } from './messages.js';
import { verifyLeaseToken } from './lease.js';

const KEY_TEXT = /^[A-Za-z0-9_-]{8,100}$/;
const KIND = /^[a-z]{1,20}\.[a-z_]{1,30}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_PAYLOAD_CHARS = 8192;
const CURSOR = /^[0-9]{1,18}$/;
const STATUSES = ['applied', 'ignored', 'attention', 'rejected'];
export const LEASE_REPLAY_WINDOW_S = 300;

/**
 * @typedef {{ device_id: string, idempotency_key: string, nonce: string, kind: string, client_time: string, payload_json: string, signature: string }} SignedIntent
 * One queued action, already signed. Keep it exactly as it is and send the same record again on a retry: the server tells a retry from a new action by its key and nonce.
 */
/** @typedef {{ intent_id: string | null, status: 'applied' | 'ignored' | 'attention' | 'rejected', code: string | null, document_id: string | null, number: string | null, duplicate: boolean }} IntentResult */
/** @typedef {{ kind: 'retry' } | { kind: 'aborted' } | { kind: 'rejected' } | { kind: 'bad_request' } | { kind: 'invalid_response' }} Failure */
/** @typedef {Failure | { kind: 'invalid_lease' } | { kind: 'lease', token: string, claims: import('./lease.js').Claims } | { kind: 'revoked', reason: string, claims: import('./lease.js').Claims, token: string }} LeaseOutcome */
/** @typedef {Failure | { kind: 'result', result: IntentResult }} IntentOutcome */
/**
 * @typedef {Record<string, unknown> & { id: string, seq: string }} PulledDocument
 * One document as the server describes it (see migration 0025). Money, quantities, the revision and the seq are strings.
 */
/** @typedef {Failure | { kind: 'page', cursor: string, hasMore: boolean, items: PulledDocument[], catalogVersion: string, settings: unknown }} PullOutcome */
/** @typedef {{ id: string, name: string, unit: string | null, default_price_kobo: string }} CatalogueItem One reusable item. The price is only a default: a document line keeps its own price. */
/** @typedef {Failure | { kind: 'catalogue', version: string, items: CatalogueItem[] }} CatalogueOutcome */

/**
 * @param {{
 *   baseUrl: string, deviceId: string, deviceKey: import('./device-key.js').DeviceKey, leasePublicKey: string, leaseKid?: string,
 *   fetch?: typeof fetch, now?: () => number, timeoutMs?: number, randomId?: () => string,
 * }} o
 */
export function createSyncClient(o) {
  if (!UUID.test(o.deviceId)) throw new Error('DEVICE_ID_INVALID');
  const base = o.baseUrl.replace(/\/+$/, '');
  const fetchFn = o.fetch ?? globalThis.fetch.bind(globalThis);
  const now = o.now ?? (() => Date.now());
  const timeoutMs = o.timeoutMs ?? 15000;
  const randomId = o.randomId ?? (() => crypto.randomUUID());
  const deviceId = o.deviceId.toLowerCase();

  /** One POST with a time limit. Reads the whole answer inside the limit.
   *  @param {string} route @param {unknown} body @param {AbortSignal | undefined} signal
   *  @returns {Promise<{ kind: 'http', status: number, body: unknown } | { kind: 'retry' } | { kind: 'aborted' }>} */
  async function post(route, body, signal) {
    if (signal?.aborted) return { kind: 'aborted' };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const res = await fetchFn(`${base}/${route}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', signal: controller.signal,
      });
      /** @type {unknown} */ let parsed = null;
      try { parsed = await res.json(); } catch { parsed = null; }
      return { kind: 'http', status: res.status, body: parsed };
    } catch {
      return signal?.aborted ? { kind: 'aborted' } : { kind: 'retry' };      // no network, or the time limit ran out
    } finally { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); }
  }

  /** What an HTTP status other than 200 means. 409 is the server saying the earlier action this one depends on has not arrived yet: try again later, never drop it. @param {number} status @returns {Failure} */
  const failure = (status) => status === 401 ? { kind: 'rejected' } : status >= 400 && status < 500 && status !== 408 && status !== 409 && status !== 429 ? { kind: 'bad_request' } : { kind: 'retry' };

  /** Asks for a fresh lease. @param {{ signal?: AbortSignal }} [opts] @returns {Promise<LeaseOutcome>} */
  async function requestLease(opts = {}) {
    const signedAt = Math.floor(now() / 1000);
    const signature = await signMessage(o.deviceKey, leaseMessage(deviceId, signedAt));
    const r = await post('lease', { device_id: deviceId, signed_at: signedAt, signature }, opts.signal);
    if (r.kind !== 'http') return r;
    if (r.status !== 200) return failure(r.status);
    const token = isObject(r.body) ? r.body.lease : undefined;
    if (typeof token !== 'string') return { kind: 'invalid_response' };
    const claims = await verifyLeaseToken(token, o.leasePublicKey, o.leaseKid);
    if (claims === null || claims.device_id !== deviceId || claims.v !== 1) return { kind: 'invalid_lease' };
    if (claims.revoked === true) return { kind: 'revoked', reason: typeof claims.reason === 'string' ? claims.reason : 'REVOKED', claims, token };
    const { iat, exp } = claims;
    if (claims.revoked !== false || typeof iat !== 'number' || typeof exp !== 'number' || exp <= iat) return { kind: 'invalid_lease' };
    if (iat < signedAt - LEASE_REPLAY_WINDOW_S) return { kind: 'invalid_lease' };      // an old answer replayed, not one made for this request
    return { kind: 'lease', token, claims };
  }

  /**
   * Signs one action for the queue. Throws an Error whose message names the problem if the action could not be accepted by the server.
   * @param {{ kind: string, payload: Record<string, unknown>, idempotencyKey?: string }} a @returns {Promise<SignedIntent>}
   */
  async function prepareIntent(a) {
    if (typeof a.kind !== 'string' || !KIND.test(a.kind)) throw new Error('INTENT_KIND_INVALID');
    if (!isObject(a.payload)) throw new Error('INTENT_PAYLOAD_INVALID');
    const payloadJson = JSON.stringify(a.payload);
    if (payloadJson.length < 2 || payloadJson.length > MAX_PAYLOAD_CHARS) throw new Error('INTENT_PAYLOAD_TOO_LARGE');
    const idempotencyKey = a.idempotencyKey ?? randomId();
    const nonce = randomId();
    if (!KEY_TEXT.test(idempotencyKey) || !KEY_TEXT.test(nonce)) throw new Error('INTENT_KEY_INVALID');
    const clientTime = new Date(now()).toISOString();
    const signature = await signMessage(o.deviceKey, intentMessage({ deviceId, idempotencyKey, nonce, kind: a.kind, clientTime, payloadJson }));
    return { device_id: deviceId, idempotency_key: idempotencyKey, nonce, kind: a.kind, client_time: clientTime, payload_json: payloadJson, signature };
  }

  /** Sends a signed action. Safe to send again: the same record gives the same result. @param {SignedIntent} intent @param {{ signal?: AbortSignal }} [opts] @returns {Promise<IntentOutcome>} */
  async function sendIntent(intent, opts = {}) {
    if (intent.device_id !== deviceId) throw new Error('INTENT_DEVICE_MISMATCH');
    const r = await post('intent', intent, opts.signal);
    if (r.kind !== 'http') return r;
    if (r.status !== 200) return failure(r.status);
    const result = isObject(r.body) ? r.body.result : undefined;
    if (!isObject(result) || typeof result.status !== 'string' || !STATUSES.includes(result.status) || typeof result.duplicate !== 'boolean'
        || !['intent_id', 'code', 'document_id', 'number'].every((k) => result[k] === null || typeof result[k] === 'string')) return { kind: 'invalid_response' };
    return { kind: 'result', result: /** @type {IntentResult} */ ({ intent_id: result.intent_id, status: result.status, code: result.code, document_id: result.document_id, number: result.number, duplicate: result.duplicate }) };
  }

  /**
   * Asks for one page of changes after `cursor` (null = from the start). Keep the returned cursor only after the items of that page are safely stored,
   * and ask again while `hasMore` is true. Items are the person's own documents as of the server; a document that comes again replaces the older copy.
   * @param {string | null} cursor @param {{ signal?: AbortSignal }} [opts] @returns {Promise<PullOutcome>}
   */
  async function pull(cursor, opts = {}) {
    if (cursor !== null && (typeof cursor !== 'string' || !CURSOR.test(cursor))) throw new Error('CURSOR_INVALID');
    const signedAt = Math.floor(now() / 1000);
    const signature = await signMessage(o.deviceKey, pullMessage(deviceId, signedAt, cursor));
    const r = await post('pull', { device_id: deviceId, signed_at: signedAt, cursor, signature }, opts.signal);
    if (r.kind !== 'http') return r;
    if (r.status !== 200) return failure(r.status);
    const b = r.body;
    if (!isObject(b) || typeof b.cursor !== 'string' || !CURSOR.test(b.cursor) || typeof b.has_more !== 'boolean' || !Array.isArray(b.items) || typeof b.catalog_version !== 'string' || !CURSOR.test(b.catalog_version)) return { kind: 'invalid_response' };
    if (cursor !== null && BigInt(b.cursor) < BigInt(cursor)) return { kind: 'invalid_response' };      // a cursor never goes back
    /** @type {PulledDocument[]} */ const items = [];
    for (const it of b.items) {
      if (!isObject(it) || typeof it.id !== 'string' || !UUID.test(it.id) || typeof it.seq !== 'string' || !CURSOR.test(it.seq)) return { kind: 'invalid_response' };
      items.push(/** @type {PulledDocument} */ (it));
    }
    return { kind: 'page', cursor: b.cursor, hasMore: b.has_more, items, catalogVersion: b.catalog_version, settings: b.settings ?? null };
  }

  /**
   * Fetches the whole catalogue. Ask when a pull's `catalogVersion` differs from the version you hold; replace the stored list with this one.
   * @param {{ signal?: AbortSignal }} [opts] @returns {Promise<CatalogueOutcome>}
   */
  async function catalogue(opts = {}) {
    const signedAt = Math.floor(now() / 1000);
    const signature = await signMessage(o.deviceKey, catalogueMessage(deviceId, signedAt));
    const r = await post('catalogue', { device_id: deviceId, signed_at: signedAt, signature }, opts.signal);
    if (r.kind !== 'http') return r;
    if (r.status !== 200) return failure(r.status);
    const b = r.body;
    if (!isObject(b) || typeof b.version !== 'string' || !CURSOR.test(b.version) || !Array.isArray(b.items) || b.items.length > 2000) return { kind: 'invalid_response' };
    /** @type {CatalogueItem[]} */ const items = [];
    for (const it of b.items) {
      if (!isObject(it) || typeof it.id !== 'string' || !UUID.test(it.id) || typeof it.name !== 'string' || it.name.trim() === '' || it.name.length > 200
          || (it.unit !== null && (typeof it.unit !== 'string' || it.unit.length > 30)) || typeof it.default_price_kobo !== 'string' || !/^[0-9]{1,13}$/.test(it.default_price_kobo)) return { kind: 'invalid_response' };
      items.push({ id: it.id, name: it.name, unit: it.unit, default_price_kobo: it.default_price_kobo });
    }
    return { kind: 'catalogue', version: b.version, items };
  }

  return { requestLease, prepareIntent, sendIntent, pull, catalogue };
}

/** @param {unknown} v @returns {v is Record<string, unknown>} */
function isObject(v) { return typeof v === 'object' && v !== null && !Array.isArray(v); }
