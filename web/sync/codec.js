// @ts-check
// Base64 helpers for the device sync client. Standard or URL-safe text, with or without padding, is read; URL-safe text without padding is written.

/** @param {Uint8Array} bytes @returns {string} */
export function bytesToBase64Url(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(/** @type {number} */ (bytes[i]));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Standard base64 with padding (the form the server stores for a device public key).
 *  @param {Uint8Array} bytes @returns {string} */
export function bytesToBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(/** @type {number} */ (bytes[i]));
  return btoa(s);
}

/** Reads standard or URL-safe base64. Returns null for anything else, including text that mixes the two alphabets.
 *  @param {string} text @returns {Uint8Array | null} */
export function base64ToBytes(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(text) || (/[+/]/.test(text) && /[_-]/.test(text))) return null;
  const std = text.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
  if (std.length % 4 === 1) return null;
  try {
    const raw = atob(std + '='.repeat((4 - (std.length % 4)) % 4));
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  } catch { return null; }
}
