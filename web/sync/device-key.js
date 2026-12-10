// @ts-check
// The device signing key (Playbook 10.6): ECDSA P-256 / SHA-256, created on the phone as NON-EXTRACTABLE, so the private half can sign but can never be
// read out, copied or sent anywhere. Only the public half (SPKI, base64) leaves the phone, to be registered online with fresh MFA.
// Google Modern Web Guidance applied: security/digital-signatures (explicit key formats, non-extractable private key, version-prefixed signed text).
import { bytesToBase64, bytesToBase64Url } from './codec.js';

const KEY_ALGORITHM = { name: 'ECDSA', namedCurve: 'P-256' };
const SIGN_ALGORITHM = { name: 'ECDSA', hash: 'SHA-256' };
const encoder = new TextEncoder();

/** @typedef {{ privateKey: CryptoKey, publicKeySpki: string }} DeviceKey */
/** Where the key lives between visits. A real one is idb-store.js; tests pass a plain object.
 *  @typedef {{ load(): Promise<DeviceKey | null>, save(key: DeviceKey): Promise<void>, clear(): Promise<void> }} KeyStore */

/** Makes a new key pair. @returns {Promise<DeviceKey>} */
export async function createDeviceKey() {
  const pair = /** @type {CryptoKeyPair} */ (await crypto.subtle.generateKey(KEY_ALGORITHM, false, ['sign', 'verify']));
  const spki = new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey));     // a public key can always be exported
  return { privateKey: pair.privateKey, publicKeySpki: bytesToBase64(spki) };
}

/** @param {unknown} k @returns {k is DeviceKey} */
function isSafeDeviceKey(k) {
  if (typeof k !== 'object' || k === null) return false;
  const { privateKey, publicKeySpki } = /** @type {Record<string, unknown>} */ (k);
  return privateKey instanceof CryptoKey && privateKey.type === 'private' && privateKey.extractable === false && privateKey.usages.includes('sign')
    && privateKey.algorithm.name === 'ECDSA' && typeof publicKeySpki === 'string' && publicKeySpki.length > 40;
}

/**
 * The stored key, or a new one saved to the store. A stored key that is not what this app would have made (readable-out, wrong type, no public half)
 * is refused with an error, never silently replaced: replacing it would orphan the device's registration.
 * @param {KeyStore} store @returns {Promise<DeviceKey>}
 */
export async function loadOrCreateDeviceKey(store) {
  const existing = await store.load();
  if (existing !== null) {
    if (!isSafeDeviceKey(existing)) throw new Error('DEVICE_KEY_UNSAFE');
    return existing;
  }
  const fresh = await createDeviceKey();
  await store.save(fresh);
  return fresh;
}

/** Signs text. The answer is 86 characters of base64url (the 64 byte IEEE P1363 form the server expects).
 *  @param {DeviceKey} key @param {string} message @returns {Promise<string>} */
export async function signMessage(key, message) {
  const sig = await crypto.subtle.sign(SIGN_ALGORITHM, key.privateKey, encoder.encode(message));
  return bytesToBase64Url(new Uint8Array(sig));
}
