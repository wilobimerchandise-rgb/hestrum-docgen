// Makes the lease signing key pair (Playbook 10.7 secrets inventory: "the lease signing key").
//   node scripts/make-lease-key.mjs [key-id]
// Prints three lines:
//   LEASE_KEY_ID=...            put in the sync function's settings and in the app's configuration
//   LEASE_SIGNING_KEY=...       the PRIVATE key (base64 PKCS#8): a secret, only for the sync function (`supabase secrets set`). Never commit it.
//   LEASE_PUBLIC_KEY=...        the public key (base64 SPKI): safe to ship inside the app, which uses it to check leases offline
// To rotate: run this again with a new id, give the app both public keys, then switch the function to the new private key.
import { webcrypto as crypto } from 'node:crypto';

const kid = process.argv[2] ?? `lease-${new Date().toISOString().slice(0, 10)}`;
if (!/^[A-Za-z0-9._-]{1,40}$/.test(kid)) { console.error('The key id may hold letters, digits, dot, dash and underscore only (40 characters at most).'); process.exit(1); }
const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const b64 = (buf) => Buffer.from(buf).toString('base64');
console.log(`LEASE_KEY_ID=${kid}`);
console.log(`LEASE_SIGNING_KEY=${b64(await crypto.subtle.exportKey('pkcs8', pair.privateKey))}`);
console.log(`LEASE_PUBLIC_KEY=${b64(await crypto.subtle.exportKey('spki', pair.publicKey))}`);
