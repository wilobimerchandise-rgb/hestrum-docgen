// @ts-check
// The Signature and Stamp screen's calls: database functions (through the project's REST address, as the signed-in person) and the signature-upload
// function. Every answer comes back as a plain object saying what happened, so the screen decides what to show. Every request has a time limit and can be
// cancelled. Nothing is retried here, and nothing is stored. The browser never sends a path or a hash: it holds a ticket id and nothing else.
import { sameProjectUrl } from './logic.js';

const TIMEOUT_MS = 15000;
const UPLOAD_TIMEOUT_MS = 60000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** @typedef {import('./logic.js').FailKind} FailKind */
/** @typedef {{ kind: 'ok', data: unknown } | { kind: FailKind } | { kind: 'unfit', reason: string, code: string }} Outcome */
/** @typedef {{ version_id: string | null, width: number | null, height: number | null, show_signature: boolean, show_stamp: boolean }} SignatureState */
/** @typedef {{ business_name: string, stamp_name: string | null, printed_name: string, fit: unknown }} StampState */
/** @typedef {{ state: 'waiting' | 'cleaned' | 'rejected' | 'saved' | 'expired', reject_code: string | null, width: number | null, height: number | null, expires_at: string, preview_url: string | null }} Ticket */
/** @typedef {{ supabaseUrl: string, anonKey: string, functionUrl: string, auth: { accessToken(): Promise<string | null> }, fetchFn?: typeof fetch }} ApiConfig */

/** @param {unknown} v @returns {Record<string, unknown> | null} */
const asObj = (v) => (typeof v === 'object' && v !== null && !Array.isArray(v) ? /** @type {Record<string, unknown>} */ (v) : null);
/** @param {unknown} v @returns {number | null} */
const dim = (v) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 1 && v <= 5000 ? v : null);

/** What the database said, as one word. @param {number} status @param {unknown} body @returns {Outcome} */
function fromDatabaseError(status, body) {
  const b = asObj(body) ?? {};
  const text = `${typeof b.code === 'string' ? b.code : ''} ${typeof b.message === 'string' ? b.message : ''}`;
  if (status === 401 || /^PGRST30[0-9]/.test(text)) return { kind: 'signin' };
  if (/MFA_REQUIRED/.test(text)) return { kind: 'mfa' };
  if (/ACCESS_[A-Z]+/.test(text)) return { kind: 'blocked' };
  if (/STAMP_NAME_DOES_NOT_FIT/.test(text)) {
    return { kind: 'unfit', reason: typeof b.details === 'string' ? b.details : 'The name does not fit the stamp.', code: typeof b.hint === 'string' ? b.hint : 'DOES_NOT_FIT' };
  }
  if (/CAPABILITY_DENIED/.test(text) || b.code === '42501') return { kind: 'denied' };
  if (/TICKET_REJECTED/.test(text)) return { kind: 'rejected' };
  if (/TICKET_EXPIRED/.test(text)) return { kind: 'expired' };
  if (/TICKET_NOT_READY/.test(text)) return { kind: 'not_ready' };
  if (/TICKET_NOT_FOUND/.test(text)) return { kind: 'not_found' };
  if (/NO_SIGNATURE/.test(text)) return { kind: 'no_signature' };
  return { kind: 'error' };
}

/** What the upload function said, as one word. @param {number} status @param {unknown} body @returns {Outcome} */
function fromFunctionError(status, body) {
  const e = asObj(body)?.error;
  if (status === 401 || e === 'sign_in_required') return { kind: 'signin' };
  if (e === 'fresh_sign_in_required') return { kind: 'mfa' };
  if (e === 'changes_not_allowed_now') return { kind: 'blocked' };
  if (e === 'not_allowed') return { kind: 'denied' };
  if (e === 'not_found') return { kind: 'not_found' };
  return { kind: 'error' };
}

/** @param {ApiConfig} config */
export function createApi(config) {
  const doFetch = config.fetchFn ?? ((/** @type {RequestInfo | URL} */ i, /** @type {RequestInit | undefined} */ n) => fetch(i, n));
  const rest = `${new URL(config.supabaseUrl).origin}/rest/v1/rpc`;
  const fnUrl = new URL(config.functionUrl).toString().replace(/\/+$/, '');

  /** @param {string} url @param {RequestInit} init @param {AbortSignal | undefined} outer @param {number} ms @returns {Promise<Response | 'offline' | 'error' | 'aborted'>} */
  async function send(url, init, outer, ms) {
    const controller = new AbortController();
    const onOuter = () => controller.abort();
    outer?.addEventListener('abort', onOuter);
    const timer = setTimeout(() => controller.abort(), ms);
    try {
      return await doFetch(url, { ...init, credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', redirect: 'error', signal: controller.signal });
    } catch {
      if (outer?.aborted) return 'aborted';
      return typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'error';
    } finally { clearTimeout(timer); outer?.removeEventListener('abort', onOuter); }
  }

  /** @param {string} fn @param {Record<string, unknown>} args @param {AbortSignal} [signal] @returns {Promise<Outcome>} */
  async function rpc(fn, args, signal) {
    const token = await config.auth.accessToken();
    if (token === null) return { kind: 'signin' };
    const res = await send(`${rest}/${fn}`, { method: 'POST', body: JSON.stringify(args), headers: { 'Content-Type': 'application/json', apikey: config.anonKey, Authorization: `Bearer ${token}` } }, signal, TIMEOUT_MS);
    if (res === 'offline') return { kind: 'offline' };
    if (res === 'error') return { kind: 'error' };
    if (res === 'aborted') return { kind: 'cancelled' };
    /** @type {unknown} */
    let body = null;
    try { body = await res.json(); } catch { body = null; }
    return res.ok ? { kind: 'ok', data: body } : fromDatabaseError(res.status, body);
  }

  /** @param {Record<string, unknown>} body @param {AbortSignal} [signal] @returns {Promise<Outcome>} */
  async function fn(body, signal) {
    const token = await config.auth.accessToken();
    if (token === null) return { kind: 'signin' };
    const res = await send(fnUrl, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', apikey: config.anonKey, Authorization: `Bearer ${token}` } }, signal, TIMEOUT_MS);
    if (res === 'offline') return { kind: 'offline' };
    if (res === 'error') return { kind: 'error' };
    if (res === 'aborted') return { kind: 'cancelled' };
    /** @type {unknown} */
    let parsed = null;
    try { parsed = await res.json(); } catch { parsed = null; }
    return res.ok ? { kind: 'ok', data: parsed } : fromFunctionError(res.status, parsed);
  }

  /** @param {Outcome} o @param {(data: unknown) => Outcome} check @returns {Outcome} */
  const checked = (o, check) => (o.kind === 'ok' ? check(o.data) : o);

  return {
    /** The signature settings and the stamp settings, read together.
     *  @param {AbortSignal} [signal] @returns {Promise<{ kind: 'ok', signature: SignatureState, stamp: StampState } | Exclude<Outcome, { kind: 'ok' }>>} */
    async load(signal) {
      const [s, t] = await Promise.all([rpc('get_signature_settings', {}, signal), rpc('get_stamp_settings', {}, signal)]);
      if (s.kind !== 'ok') return s;
      if (t.kind !== 'ok') return t;
      const a = asObj(s.data); const b = asObj(t.data);
      if (a === null || b === null || typeof a.show_signature !== 'boolean' || typeof a.show_stamp !== 'boolean'
          || typeof b.business_name !== 'string' || typeof b.printed_name !== 'string' || !(b.stamp_name === null || typeof b.stamp_name === 'string')) return { kind: 'error' };
      return {
        kind: 'ok',
        signature: { version_id: typeof a.version_id === 'string' ? a.version_id : null, width: dim(a.width), height: dim(a.height), show_signature: a.show_signature, show_stamp: a.show_stamp },
        stamp: { business_name: b.business_name, stamp_name: b.stamp_name, printed_name: b.printed_name, fit: b.fit },
      };
    },

    /** A new ticket and the address to send the photo to. @param {AbortSignal} [signal] @returns {Promise<Outcome>} */
    async startUpload(signal) {
      return checked(await fn({ action: 'start' }, signal), (d) => {
        const o = asObj(d);
        const url = typeof o?.upload_url === 'string' ? sameProjectUrl(o.upload_url, config.supabaseUrl) : null;
        if (o === null || url === null || typeof o.ticket_id !== 'string' || !UUID.test(o.ticket_id) || typeof o.expires_at !== 'string' || !Number.isFinite(Date.parse(o.expires_at))) return { kind: 'error' };
        return { kind: 'ok', data: { ticketId: o.ticket_id, uploadUrl: url, expiresAt: Date.parse(o.expires_at) } };
      });
    },

    /** Sends the photo straight to storage on the signed address (no sign-in header: the address is the permission).
     *  @param {string} uploadUrl @param {Blob} blob @param {AbortSignal} [signal] @returns {Promise<Outcome>} */
    async sendFile(uploadUrl, blob, signal) {
      if (sameProjectUrl(uploadUrl, config.supabaseUrl) === null) return { kind: 'error' };
      const res = await send(uploadUrl, { method: 'PUT', body: blob, headers: { 'Content-Type': blob.type } }, signal, UPLOAD_TIMEOUT_MS);
      if (res === 'offline') return { kind: 'offline' };
      if (res === 'error') return { kind: 'error' };
      if (res === 'aborted') return { kind: 'cancelled' };
      await res.arrayBuffer().catch(() => undefined);
      return res.ok ? { kind: 'ok', data: null } : { kind: 'error' };
    },

    /** What the worker did with the file. @param {string} ticketId @param {AbortSignal} [signal] @returns {Promise<{ kind: 'ok', ticket: Ticket } | Exclude<Outcome, { kind: 'ok' }>>} */
    async ticket(ticketId, signal) {
      if (!UUID.test(ticketId)) return { kind: 'error' };
      const o = await fn({ action: 'status', ticket_id: ticketId }, signal);
      if (o.kind !== 'ok') return o;
      const d = asObj(o.data);
      const states = ['waiting', 'cleaned', 'rejected', 'saved', 'expired'];
      if (d === null || typeof d.state !== 'string' || !states.includes(d.state) || typeof d.expires_at !== 'string') return { kind: 'error' };
      const preview = typeof d.preview_url === 'string' ? sameProjectUrl(d.preview_url, config.supabaseUrl) : null;
      if (d.preview_url !== null && preview === null) return { kind: 'error' };
      return {
        kind: 'ok',
        ticket: { state: /** @type {Ticket['state']} */ (d.state), reject_code: typeof d.reject_code === 'string' ? d.reject_code : null, width: dim(d.width), height: dim(d.height), expires_at: d.expires_at, preview_url: preview },
      };
    },

    /** @param {string} ticketId @returns {Promise<Outcome>} */
    saveSignature: (ticketId) => (UUID.test(ticketId) ? rpc('save_signature', { p_ticket: ticketId }) : Promise.resolve({ kind: 'error' })),
    /** @returns {Promise<Outcome>} */
    removeSignature: () => rpc('remove_signature', {}),
    /** @param {boolean} showSignature @param {boolean} showStamp @returns {Promise<Outcome>} */
    setToggles: (showSignature, showStamp) => rpc('set_signature_toggles', { p_show_signature: showSignature, p_show_stamp: showStamp }),
    /** @param {string} name @param {AbortSignal} [signal] @returns {Promise<Outcome>} */
    checkStampName: (name, signal) => rpc('check_stamp_name', { p_name: name }, signal),
    /** @param {string} name @returns {Promise<Outcome>} */
    setStampName: (name) => rpc('set_stamp_name', { p_name: name }),
  };
}
