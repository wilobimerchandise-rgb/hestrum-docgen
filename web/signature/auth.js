// @ts-check
// Signing in for this screen: email and password, then the six-digit code from the authenticator app. The sign-in lives in memory only. It is never written
// to localStorage, sessionStorage or a cookie by this page, so a reload asks for the password again. The staff app's own shell replaces this when it exists.
// The code step also gives the "fresh multi-factor" proof the database asks for before a signature change (Playbook 11.11, 10.4): the screen simply asks
// for the code again whenever the database says the proof has gone stale.
//
// NOT VERIFIED against a hosted project: the exact GoTrue answers. The calls follow Supabase's documented REST shape: POST /token?grant_type=password,
// POST /factors/<id>/challenge, POST /factors/<id>/verify, POST /token?grant_type=refresh_token. Anything unexpected is treated as a failure, never as a sign-in.

const TIMEOUT_MS = 15000;
const REFRESH_MARGIN_MS = 60000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** @typedef {{ kind: 'ok' } | { kind: 'needs_code' } | { kind: 'bad_credentials' } | { kind: 'bad_code' } | { kind: 'offline' } | { kind: 'error' }} AuthOutcome */
/** @typedef {{ authUrl: string, anonKey: string, fetchFn?: typeof fetch, now?: () => number }} AuthConfig */

/** @param {unknown} v @returns {Record<string, unknown> | null} */
const asObj = (v) => (typeof v === 'object' && v !== null && !Array.isArray(v) ? /** @type {Record<string, unknown>} */ (v) : null);

/** @param {AuthConfig} config */
export function createAuth(config) {
  const doFetch = config.fetchFn ?? ((/** @type {RequestInfo | URL} */ i, /** @type {RequestInit | undefined} */ n) => fetch(i, n));
  const now = config.now ?? (() => Date.now());
  const base = new URL(config.authUrl).toString().replace(/\/+$/, '');
  /** @type {{ access: string, refresh: string, expiresAt: number } | null} */
  let session = null;
  /** @type {string | null} */
  let factorId = null;

  /** @param {string} path @param {unknown} body @param {string | null} bearer @returns {Promise<{ status: number, body: Record<string, unknown> | null } | 'offline' | 'error'>} */
  async function post(path, body, bearer) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const res = await doFetch(`${base}${path}`, {
        method: 'POST', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', signal: controller.signal, body: JSON.stringify(body),
        headers: { 'Content-Type': 'application/json', apikey: config.anonKey, Authorization: `Bearer ${bearer ?? config.anonKey}` },
      });
      /** @type {unknown} */
      let parsed = null;
      try { parsed = await res.json(); } catch { parsed = null; }
      return { status: res.status, body: asObj(parsed) };
    } catch { return typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'error'; }
    finally { clearTimeout(timer); }
  }

  /** @param {Record<string, unknown> | null} b @returns {boolean} */
  function keep(b) {
    if (b === null) return false;
    const access = b.access_token; const refresh = b.refresh_token; const life = b.expires_in;
    if (typeof access !== 'string' || access.length < 20 || typeof refresh !== 'string' || refresh.length < 1 || typeof life !== 'number' || !(life > 0)) return false;
    session = { access, refresh, expiresAt: now() + life * 1000 };
    return true;
  }

  /** @param {string} email @param {string} password @returns {Promise<AuthOutcome>} */
  async function signIn(email, password) {
    session = null; factorId = null;
    const r = await post('/token?grant_type=password', { email, password }, null);
    if (r === 'offline' || r === 'error') return { kind: r };
    if (r.status === 400 || r.status === 401 || r.status === 422) return { kind: 'bad_credentials' };
    if (r.status !== 200 || !keep(r.body)) { session = null; return { kind: 'error' }; }
    const factors = r.body !== null && asObj(r.body.user)?.factors;
    const totp = Array.isArray(factors)
      ? factors.map(asObj).find((f) => f !== null && f.factor_type === 'totp' && f.status === 'verified' && typeof f.id === 'string' && UUID.test(f.id))
      : undefined;
    if (!totp) return { kind: 'ok' };
    factorId = /** @type {string} */ (totp.id);
    return { kind: 'needs_code' };
  }

  /** Proves the person holds the authenticator now. Works for the first sign-in and for every later "confirm again".
   *  @param {string} code @returns {Promise<AuthOutcome>} */
  async function confirmCode(code) {
    if (session === null || factorId === null) return { kind: 'error' };
    const ch = await post(`/factors/${factorId}/challenge`, {}, session.access);
    if (ch === 'offline' || ch === 'error') return { kind: ch };
    const challengeId = ch.status === 200 && ch.body !== null ? ch.body.id : null;
    if (typeof challengeId !== 'string' || !UUID.test(challengeId)) return { kind: 'error' };
    const v = await post(`/factors/${factorId}/verify`, { challenge_id: challengeId, code }, session.access);
    if (v === 'offline' || v === 'error') return { kind: v };
    if (v.status === 400 || v.status === 422) return { kind: 'bad_code' };
    if (v.status !== 200 || !keep(v.body)) return { kind: 'error' };
    return { kind: 'ok' };
  }

  /** The token to send, refreshed first if it is about to run out. Null when nobody is signed in.
   *  @returns {Promise<string | null>} */
  async function accessToken() {
    if (session === null) return null;
    if (session.expiresAt - now() > REFRESH_MARGIN_MS) return session.access;
    const r = await post('/token?grant_type=refresh_token', { refresh_token: session.refresh }, null);
    if (r === 'offline' || r === 'error') return session.expiresAt > now() ? session.access : null;
    if (r.status !== 200 || !keep(r.body)) { session = null; return null; }
    return session === null ? null : /** @type {{ access: string }} */ (session).access;
  }

  return {
    signIn, confirmCode, accessToken,
    hasSession: () => session !== null,
    needsCode: () => factorId !== null,
    signOut() { session = null; factorId = null; },
  };
}
