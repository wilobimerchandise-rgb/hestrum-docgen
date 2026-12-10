// @ts-check
// The lease (Playbook 10.6, 12.6): a signed token the server hands out on each sync. The phone checks it OFFLINE against the one public key built into the
// app, then decides what the app may do. After the lease runs out the app is read-only until it syncs; unsynced work is kept, never wiped, on expiry.
import { base64ToBytes } from './codec.js';

export const CLOCK_SKEW_MS = 5 * 60 * 1000;            // a device clock this far behind the latest server time makes the lease suspect
export const EXPIRY_WARNING_MS = 24 * 60 * 60 * 1000;  // "Connect within a day to keep creating documents."

/** @typedef {Record<string, unknown>} Claims */

/** @param {unknown} v @returns {v is Record<string, unknown>} */
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** @param {string} text @returns {unknown} */
function parseJsonPart(text) {
  const bytes = base64ToBytes(text);
  if (bytes === null) return null;
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { return null; }
}

/**
 * Checks a lease token and returns its claims, or null. The algorithm is fixed to ES256 (a token naming any other algorithm, including "none", is refused),
 * and the key is the one pinned in the app, never one the token names.
 * @param {string} token @param {string} publicKeySpki base64 SPKI of the lease signing key @param {string} [expectedKid]
 * @returns {Promise<Claims | null>}
 */
export async function verifyLeaseToken(token, publicKeySpki, expectedKid) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p))) return null;
  const [h, p, s] = /** @type {[string, string, string]} */ (parts);
  const head = parseJsonPart(h);
  if (!isObject(head) || head.alg !== 'ES256' || (expectedKid !== undefined && head.kid !== expectedKid)) return null;
  const sig = base64ToBytes(s);
  const spki = base64ToBytes(publicKeySpki);
  if (sig === null || sig.length !== 64 || spki === null) return null;
  try {
    const key = await crypto.subtle.importKey('spki', /** @type {BufferSource} */ (spki), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, /** @type {BufferSource} */ (sig), new TextEncoder().encode(`${h}.${p}`));
    if (!ok) return null;
  } catch { return null; }
  const claims = parseJsonPart(p);
  return isObject(claims) ? claims : null;
}

/**
 * @typedef {{
 *   mode: 'none' | 'full' | 'expiring' | 'read_only' | 'suspect' | 'revoked',
 *   reason: string | null,
 *   msLeft: number | null,
 *   lastServerMs: number | null,
 * }} LeaseState
 */

/**
 * What the app may do right now. Checked in this order:
 *  1. no lease yet: "none" (the first sync has not happened);
 *  2. a signed revoked message: "revoked" (the app wipes itself, Playbook 10.6);
 *  3. the device clock reads earlier than the latest server time seen by more than 5 minutes: "suspect" (read-only until it syncs);
 *  4. the lease has expired: "read_only";
 *  5. under 24 hours left: "expiring" (still allowed, with a warning); otherwise "full".
 * @param {{ claims: Claims | null, nowMs: number, lastServerMs: number | null }} input
 * @returns {LeaseState}
 */
export function evaluateLease({ claims, nowMs, lastServerMs }) {
  if (claims === null) return { mode: 'none', reason: 'NO_LEASE', msLeft: null, lastServerMs };
  if (claims.revoked === true) return { mode: 'revoked', reason: typeof claims.reason === 'string' ? claims.reason : 'REVOKED', msLeft: null, lastServerMs };
  const iat = claims.iat; const exp = claims.exp;
  if (claims.revoked !== false || typeof iat !== 'number' || typeof exp !== 'number' || !Number.isSafeInteger(iat) || !Number.isSafeInteger(exp) || exp <= iat) {
    return { mode: 'read_only', reason: 'LEASE_INVALID', msLeft: null, lastServerMs };
  }
  const latest = Math.max(lastServerMs ?? 0, iat * 1000);                  // the lease's own issue time is server time too
  if (nowMs < latest - CLOCK_SKEW_MS) return { mode: 'suspect', reason: 'CLOCK_ROLLBACK', msLeft: null, lastServerMs: latest };
  const msLeft = exp * 1000 - nowMs;
  if (msLeft <= 0) return { mode: 'read_only', reason: 'LEASE_EXPIRED', msLeft: 0, lastServerMs: latest };
  if (msLeft <= EXPIRY_WARNING_MS) return { mode: 'expiring', reason: 'LEASE_EXPIRING', msLeft, lastServerMs: latest };
  return { mode: 'full', reason: null, msLeft, lastServerMs: latest };
}

/** New work (issue, deliver, cancel, drafts that count) is allowed only in these modes. @param {LeaseState} state @returns {boolean} */
export const canWrite = (state) => state.mode === 'full' || state.mode === 'expiring';

/** The app must erase its local data. Unsynced work is NOT wiped by expiry; only by a signed revoked message. @param {LeaseState} state @returns {boolean} */
export const mustWipe = (state) => state.mode === 'revoked';
