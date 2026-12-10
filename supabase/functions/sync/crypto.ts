// The cryptography of the sync function, with web-standard APIs only (runs unchanged in Deno, Node and the phone's browser).
//
//  * Device requests are signed with ECDSA P-256 / SHA-256 by a non-extractable key on the phone (Playbook 10.6). The signature is the 64 byte
//    IEEE P1363 form (r then s) that WebCrypto produces, written as base64url without padding (86 characters). The server holds the PUBLIC key,
//    sent either as a SubjectPublicKeyInfo (what `exportKey('spki')` gives) or as the raw 65 byte uncompressed point, in base64 or base64url.
//  * The lease (Playbook 10.6, 12.6) is a standard JWS compact token, algorithm ES256 (RFC 7515 / 7518), so the phone can verify it offline with
//    `crypto.subtle.verify` and the lease public key. verifyLease is exported for exactly that use.
// Nothing here throws on bad input from outside: a key or signature that cannot be used simply does not verify.

const enc = new TextEncoder();
const dec = new TextDecoder();
const ECDSA = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const SIGN = { name: 'ECDSA', hash: 'SHA-256' } as const;

export function bytesToBase64Url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Standard or url-safe base64, with or without padding. Returns null for anything else. */
export function base64ToBytes(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(text) || /[+/]/.test(text) && /[_-]/.test(text)) return null;
  const std = text.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
  if (std.length % 4 === 1) return null;
  try {
    const raw = atob(std + '='.repeat((4 - (std.length % 4)) % 4));
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  } catch { return null; }
}

export async function importPublicKey(text: string): Promise<CryptoKey | null> {
  const bytes = base64ToBytes(text);
  if (bytes === null) return null;
  try {
    const raw = bytes.length === 65 && bytes[0] === 4;
    return await crypto.subtle.importKey(raw ? 'raw' : 'spki', bytes as BufferSource, ECDSA, false, ['verify']);
  } catch { return null; }
}

/** True only for a valid P1363 signature (86 characters of base64url) made over exactly `message` by the key's private half. */
export async function verifySignature(publicKeyText: string, message: string, signature: string): Promise<boolean> {
  if (!/^[A-Za-z0-9_-]{86}$/.test(signature)) return false;
  const sig = base64ToBytes(signature);
  if (sig === null || sig.length !== 64) return false;
  const key = await importPublicKey(publicKeyText);
  if (key === null) return false;
  try { return await crypto.subtle.verify(SIGN, key, sig as BufferSource, enc.encode(message)); } catch { return false; }
}

export interface LeaseSigner { kid: string; sign(claims: Record<string, unknown>): Promise<string> }

/** `privateKeyPkcs8` is the base64 of a PKCS#8 P-256 private key (made by scripts/make-lease-key.mjs). */
export async function createLeaseSigner(privateKeyPkcs8: string, kid: string): Promise<LeaseSigner> {
  if (!/^[A-Za-z0-9._-]{1,40}$/.test(kid)) throw new Error('lease key id invalid');
  const bytes = base64ToBytes(privateKeyPkcs8.trim());
  if (bytes === null) throw new Error('lease signing key is not base64');
  let key: CryptoKey;
  try { key = await crypto.subtle.importKey('pkcs8', bytes as BufferSource, ECDSA, false, ['sign']); } catch { throw new Error('lease signing key is not a P-256 PKCS#8 key'); }
  const header = bytesToBase64Url(enc.encode(JSON.stringify({ alg: 'ES256', kid, typ: 'JWT' })));
  return {
    kid,
    async sign(claims) {
      const input = `${header}.${bytesToBase64Url(enc.encode(JSON.stringify(claims)))}`;
      const sig = new Uint8Array(await crypto.subtle.sign(SIGN, key, enc.encode(input)));
      return `${input}.${bytesToBase64Url(sig)}`;
    },
  };
}

/** Checks a lease token and returns its claims, or null. The algorithm is fixed to ES256 (a token that names any other algorithm, including "none", is refused). */
export async function verifyLease(token: string, publicKeyText: string, expectedKid?: string): Promise<Record<string, unknown> | null> {
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p))) return null;
  try {
    const head = JSON.parse(dec.decode(base64ToBytes(parts[0]!) ?? new Uint8Array())) as Record<string, unknown>;
    if (head.alg !== 'ES256' || (expectedKid !== undefined && head.kid !== expectedKid)) return null;
    if (!(await verifySignature(publicKeyText, `${parts[0]}.${parts[1]}`, parts[2]!))) return null;
    const claims = JSON.parse(dec.decode(base64ToBytes(parts[1]!) ?? new Uint8Array())) as unknown;
    return typeof claims === 'object' && claims !== null && !Array.isArray(claims) ? claims as Record<string, unknown> : null;
  } catch { return null; }
}
