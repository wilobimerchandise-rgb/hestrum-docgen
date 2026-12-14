// The device sync function (Playbook 10.6 device and offline security, 7.9 offline behaviour, 12.6 sync).
// The phone talks to this function, never to the database, for two things:
//
//   POST /lease   "I am device D, it is time T": answered with a signed lease (who the user is, what they may do, when the plan ends and when the
//                 lease runs out). A revoked device or a deactivated user is answered with a SIGNED "revoked" message, so the app wipes itself only
//                 on a message that really came from the server.
//   POST /pull    "give me what changed since my cursor": the documents this person may see, a page at a time (migration 0025). Signed like a lease.
//   POST /catalogue  the whole item catalogue and its version (migration 0026); the phone asks when a pull shows a newer `catalog_version`. Signed like a lease.
//   POST /intent  one queued action (issue / deliver / cancel a waybill) signed by the device. The signature is checked here (Postgres cannot check
//                 ECDSA); the database then re-checks everything it can know and records the outcome once, so a retry never makes a second number.
//
// The signature is the only proof of identity: a phone that has been offline for days has no live session. Unknown device, wrong key, altered fields,
// a stale request time and a malformed signature all get the same answer (401 invalid_signature), so nothing can be learned by trying device ids.
// Web-standard APIs only; the database and the lease signer are passed in (see deps.ts, crypto.ts).

import { verifySignature, type LeaseSigner } from './crypto.ts';

export type SyncConfig = { allowedOrigin: string; windowSeconds: number };
export type IntentArgs = { deviceId: string; idempotencyKey: string; nonce: string; kind: string; payload: Record<string, unknown>; clientTime: string };

export interface SyncDb {
  /** null when the device is unknown. */
  deviceKey(deviceId: string): Promise<{ publicKey: string; revoked: boolean } | null>;
  leaseClaims(deviceId: string): Promise<Record<string, unknown>>;
  applyIntent(args: IntentArgs): Promise<Record<string, unknown>>;
  /** The active catalogue items this person may read, with the catalogue version. */
  catalogue(deviceId: string): Promise<Record<string, unknown>>;
  /** One page of changes after `cursor` (null = from the start) for the device's user. */
  pull(deviceId: string, cursor: string | null): Promise<Record<string, unknown>>;
  /** Tells the Owner's audit trail that a known device sent a request that failed its signature check. Answers nothing; rate-limited in the database. */
  noteBadSignature(deviceId: string, kind: string | null): Promise<void>;
}

export interface SyncDeps {
  db: SyncDb;
  lease: Pick<LeaseSigner, 'sign'>;
  now(): number;
  logger: { info(event: string, data: Record<string, unknown>): void; error(event: string, data: Record<string, unknown>): void };
  config: SyncConfig;
}

export const MAX_BODY_BYTES = 12288;
export const MAX_PAYLOAD_CHARS = 8192;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY_TEXT = /^[A-Za-z0-9_-]{8,100}$/;
const KIND = /^[a-z]{1,20}\.[a-z_]{1,30}$/;
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/;
const CURSOR = /^[0-9]{1,18}$/;
const SIGNATURE = /^[A-Za-z0-9_-]{86}$/;
const STATUSES = new Set(['applied', 'ignored', 'attention', 'rejected']);

// What the phone signs. Fixed text, one field per line, the payload last (the other fields cannot contain a line break, so no field can be moved
// into another). The version word in front means a signature made for one purpose can never be replayed as another.
export const leaseMessage = (deviceId: string, signedAt: number): string => `hestrum-lease-v1\n${deviceId}\n${signedAt}`;
/** The cursor is part of what is signed, so a request cannot be re-pointed at another position. An empty line stands for "from the start". */
export const pullMessage = (deviceId: string, signedAt: number, cursor: string | null): string => `hestrum-pull-v1\n${deviceId}\n${signedAt}\n${cursor ?? ''}`;
export const catalogueMessage = (deviceId: string, signedAt: number): string => `hestrum-catalogue-v1\n${deviceId}\n${signedAt}`;
export const intentMessage = (a: { deviceId: string; idempotencyKey: string; nonce: string; kind: string; clientTime: string; payloadJson: string }): string =>
  `hestrum-intent-v1\n${a.deviceId}\n${a.idempotencyKey}\n${a.nonce}\n${a.kind}\n${a.clientTime}\n${a.payloadJson}`;

function headers(config: SyncConfig, req: Request): Headers {
  const h = new Headers({
    'Cache-Control': 'no-store, max-age=0', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': 'noindex, nofollow',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'", 'Content-Type': 'application/json; charset=utf-8', Vary: 'Origin',
  });
  if (req.headers.get('origin') === config.allowedOrigin) h.set('Access-Control-Allow-Origin', config.allowedOrigin);
  return h;
}
const json = (c: SyncConfig, req: Request, status: number, body: unknown, extra: Record<string, string> = {}): Response => {
  const h = headers(c, req);
  for (const [k, v] of Object.entries(extra)) h.set(k, v);
  return new Response(JSON.stringify(body), { status, headers: h });
};
const NOT_SIGNED = { error: 'invalid_signature' };
// Only a bare error code is ever logged. Database messages can echo values from the request (payload text, ids), so any other message is replaced.
const safeError = (e: unknown): string => { const m = e instanceof Error ? e.message : ''; return /^[A-Z][A-Z0-9_]{2,40}$/.test(m) ? m : 'db_error'; };
const seconds = (iso: unknown): number | null => { const t = typeof iso === 'string' ? Date.parse(iso) : NaN; return Number.isFinite(t) ? Math.floor(t / 1000) : null; };

async function readJson(req: Request): Promise<Record<string, unknown> | null> {
  if (!/^application\/json\b/i.test(req.headers.get('content-type') ?? '')) return null;
  const length = Number(req.headers.get('content-length') ?? '0');
  if (Number.isFinite(length) && length > MAX_BODY_BYTES) return null;
  let text: string;
  try { text = await req.text(); } catch { return null; }
  if (text.length > MAX_BODY_BYTES) return null;
  try { const b = JSON.parse(text) as unknown; return typeof b === 'object' && b !== null && !Array.isArray(b) ? b as Record<string, unknown> : null; } catch { return null; }
}

export async function handle(req: Request, deps: SyncDeps): Promise<Response> {
  const { config, logger, db } = deps;
  if (req.method === 'OPTIONS') {
    const h = headers(config, req);
    h.delete('Content-Type');
    if (req.headers.get('origin') === config.allowedOrigin) {
      h.set('Access-Control-Allow-Methods', 'POST, OPTIONS'); h.set('Access-Control-Allow-Headers', 'Content-Type'); h.set('Access-Control-Max-Age', '600');
    }
    return new Response(null, { status: 204, headers: h });
  }
  const route = /\/(lease|intent|pull|catalogue)\/?$/.exec(new URL(req.url).pathname)?.[1];
  if (route === undefined) return json(config, req, 404, { error: 'not_found' });
  if (req.method !== 'POST') return json(config, req, 405, { error: 'method_not_allowed' }, { Allow: 'POST, OPTIONS' });

  const b = await readJson(req);
  const bad = () => json(config, req, 400, { error: 'bad_request' });
  if (b === null || typeof b.device_id !== 'string' || !UUID.test(b.device_id) || typeof b.signature !== 'string' || b.signature.length > 400) return bad();
  const deviceId = b.device_id.toLowerCase();
  const who = deviceId.slice(0, 8);

  // Work out exactly what was signed, from the request alone.
  let message: string;
  let intent: IntentArgs | null = null;
  let pullCursor: string | null = null;
  if (route === 'lease' || route === 'pull' || route === 'catalogue') {
    if (typeof b.signed_at !== 'number' || !Number.isSafeInteger(b.signed_at) || b.signed_at < 1) return bad();
    if (route === 'pull') {
      if (b.cursor !== null && (typeof b.cursor !== 'string' || !CURSOR.test(b.cursor))) return bad();
      pullCursor = b.cursor;
      message = pullMessage(deviceId, b.signed_at, pullCursor);
    } else message = route === 'catalogue' ? catalogueMessage(deviceId, b.signed_at) : leaseMessage(deviceId, b.signed_at);
    // A request signed long ago (or in the future) cannot be replayed to fetch a fresh lease.
    if (Math.abs(Math.floor(deps.now() / 1000) - b.signed_at) > config.windowSeconds) { logger.info('sync_refused', { route, device: who, why: 'time' }); return json(config, req, 401, NOT_SIGNED); }
  } else {
    const { idempotency_key: ik, nonce, kind, client_time: ct, payload_json: pj } = b;
    if (typeof ik !== 'string' || !KEY_TEXT.test(ik) || typeof nonce !== 'string' || !KEY_TEXT.test(nonce) || typeof kind !== 'string' || !KIND.test(kind)
        || typeof ct !== 'string' || !TIME.test(ct) || !Number.isFinite(Date.parse(ct)) || typeof pj !== 'string' || pj.length < 2 || pj.length > MAX_PAYLOAD_CHARS) return bad();
    let payload: unknown;
    try { payload = JSON.parse(pj); } catch { return bad(); }
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return bad();
    message = intentMessage({ deviceId, idempotencyKey: ik, nonce, kind, clientTime: ct, payloadJson: pj });
    intent = { deviceId, idempotencyKey: ik, nonce, kind, payload: payload as Record<string, unknown>, clientTime: ct };
  }

  if (!SIGNATURE.test(b.signature)) { logger.info('sync_refused', { route, device: who, why: 'signature_shape' }); return json(config, req, 401, NOT_SIGNED); }   // a malformed signature is a bad signature: same answer, no database call
  let known: { publicKey: string; revoked: boolean } | null;
  try { known = await db.deviceKey(deviceId); } catch (e) { logger.error('sync_db_failed', { route, device: who, step: 'key', error: safeError(e) }); return json(config, req, 502, { error: 'try_again' }); }
  if (known === null || !(await verifySignature(known.publicKey, message, b.signature))) {
    logger.info('sync_refused', { route, device: who, why: 'signature' });
    // A registered device that fails its signature is a security event (12.6 INVALID_SIGNATURE). The phone's answer is the same 401 either way, and a failure to note it never changes that answer.
    if (known !== null) { try { await db.noteBadSignature(deviceId, intent ? intent.kind : null); } catch (e) { logger.error('sync_db_failed', { route, device: who, step: 'note', error: safeError(e) }); } }
    return json(config, req, 401, NOT_SIGNED);
  }

  try {
    if (route === 'lease') {
      const claims = await db.leaseClaims(deviceId);
      const revoked = claims.revoked === true;
      const iat = seconds(claims.issued_at); const exp = seconds(claims.expires_at);
      if (claims.revoked !== true && claims.revoked !== false) throw new Error('LEASE_CLAIMS_INVALID');
      if (!revoked && (iat === null || exp === null || exp <= iat)) throw new Error('LEASE_CLAIMS_INVALID');
      const token = await deps.lease.sign({ ...claims, v: 1, iss: 'hestrum-sync', ...(iat !== null ? { iat } : {}), ...(exp !== null ? { exp } : {}) });
      logger.info('sync_lease', { device: who, revoked });
      return json(config, req, 200, { lease: token });
    }
    if (route === 'catalogue') {
      const c = await db.catalogue(deviceId);
      if (typeof c.version !== 'string' || !CURSOR.test(c.version) || !Array.isArray(c.items)) throw new Error('CATALOGUE_ANSWER_INVALID');
      logger.info('sync_catalogue', { device: who, items: c.items.length });
      return json(config, req, 200, { version: c.version, items: c.items });
    }
    if (route === 'pull') {
      const p = await db.pull(deviceId, pullCursor);
      if (typeof p.cursor !== 'string' || !CURSOR.test(p.cursor) || typeof p.has_more !== 'boolean' || !Array.isArray(p.items) || typeof p.catalog_version !== 'string' || !CURSOR.test(p.catalog_version)) throw new Error('PULL_ANSWER_INVALID');
      logger.info('sync_pull', { device: who, items: p.items.length, more: p.has_more });
      return json(config, req, 200, { cursor: p.cursor, has_more: p.has_more, items: p.items, catalog_version: p.catalog_version, settings: p.settings ?? null, server_time: p.server_time ?? null });
    }
    const r = await db.applyIntent(intent!);
    if (typeof r.status !== 'string' || !STATUSES.has(r.status)) throw new Error('INTENT_ANSWER_INVALID');
    logger.info('sync_intent', { device: who, kind: intent!.kind, status: r.status, code: typeof r.code === 'string' ? r.code : null, duplicate: r.duplicate === true });
    // Only the documented fields go back to the phone.
    return json(config, req, 200, { result: { intent_id: r.intent_id ?? null, status: r.status, code: r.code ?? null, document_id: r.document_id ?? null, number: r.number ?? null, duplicate: r.duplicate === true } });
  } catch (e) {
    const msg = e instanceof Error ? e.message : '';
    if (/^(DEVICE_UNKNOWN|DEVICE_REVOKED|USER_DEACTIVATED)/.test(msg)) return json(config, req, 401, NOT_SIGNED);     // a pull from a retired device or person gets nothing, and says nothing
    // The action this one depends on has not reached the server yet. Nothing was recorded; the phone sends it again after the earlier one.
    if (/^DEPENDENCY_PENDING/.test(msg)) { logger.info('sync_refused', { route, device: who, why: 'dependency_pending' }); return json(config, req, 409, { error: 'dependency_pending' }); }
    if (/^(IDEMPOTENCY_KEY_INVALID|NONCE_INVALID|KIND_INVALID|PAYLOAD_INVALID|CLIENT_TIME_REQUIRED|CURSOR_INVALID)/.test(msg)) { logger.info('sync_refused', { route, device: who, why: 'invalid' }); return bad(); }
    logger.error('sync_db_failed', { route, device: who, step: 'apply', error: safeError(e) });
    return json(config, req, 502, { error: 'try_again' });
  }
}
