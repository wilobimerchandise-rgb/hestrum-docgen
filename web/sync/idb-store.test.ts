// The IndexedDB key store, run in a REAL Chromium (Node has no IndexedDB). A tiny local web server serves the real modules on 127.0.0.1 (a secure
// context, so WebCrypto and IndexedDB behave as on a phone). Checks: a non-extractable key survives being stored and reloaded and still signs, the public
// half matches, it stays non-extractable, clear removes it, an empty store gives null, and a second store name is separate.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium } from 'playwright';
import { verifySignature } from '../../supabase/functions/sync/crypto.ts';

const dir = new URL('./', import.meta.url);
const server = http.createServer((req, res) => {
  const name = (req.url ?? '/').replace(/^\//, '').split('?')[0]!;
  if (name === '' ) { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<!doctype html><meta charset="utf-8"><title>t</title>'); return; }
  if (!/^[a-z-]+\.js$/.test(name) || !fs.existsSync(new URL(name, dir))) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': 'text/javascript' }); res.end(fs.readFileSync(new URL(name, dir)));
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const browser = await chromium.launch({ chromiumSandbox: process.env.ENGINE_TEST_NO_SANDBOX !== '1' });
after(async () => { await browser.close(); server.close(); });

test('B1 the key store keeps a non-extractable key across a page reload; it still signs, stays unreadable, and clear removes it', async () => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(`${origin}/`);
  const first = await page.evaluate(async () => {
    const { createIndexedDbKeyStore } = await import(('/idb-store.js') as string);
    const { loadOrCreateDeviceKey } = await import(('/device-key.js') as string);
    const store = createIndexedDbKeyStore({ name: 'hestrum-test-a' });
    const empty = await store.load();
    const key = await loadOrCreateDeviceKey(store);
    return { empty, spki: key.publicKeySpki, extractable: key.privateKey.extractable };
  });
  assert.equal(first.empty, null); assert.equal(first.extractable, false);
  await page.reload();
  const second = await page.evaluate(async () => {
    const { createIndexedDbKeyStore } = await import(('/idb-store.js') as string);
    const { loadOrCreateDeviceKey, signMessage } = await import(('/device-key.js') as string);
    const store = createIndexedDbKeyStore({ name: 'hestrum-test-a' });
    const key = await loadOrCreateDeviceKey(store);                       // loaded, not recreated
    let readOut = 'readable';
    try { await crypto.subtle.exportKey('pkcs8', key.privateKey); } catch { readOut = 'blocked'; }
    const other = await loadOrCreateDeviceKey(createIndexedDbKeyStore({ name: 'hestrum-test-b' }));
    const signature = await signMessage(key, 'hello from the phone');
    await store.clear();
    return { spki: key.publicKeySpki, extractable: key.privateKey.extractable, readOut, signature, otherSpki: other.publicKeySpki, after: await store.load() };
  });
  assert.equal(second.spki, first.spki);                                  // the same key came back
  assert.equal(second.extractable, false); assert.equal(second.readOut, 'blocked');
  assert.notEqual(second.otherSpki, first.spki);                          // another store name holds another key
  assert.equal(await verifySignature(second.spki, 'hello from the phone', second.signature), true);   // the server accepts what the reloaded key signed
  assert.equal(second.after, null);
  const storage = await page.evaluate(() => ({ local: Object.keys(localStorage).length, session: Object.keys(sessionStorage).length, cookie: document.cookie }));
  assert.deepEqual(storage, { local: 0, session: 0, cookie: '' });        // nothing was written to the storage a script can read as text
  assert.deepEqual(errors, []);
  await context.close();
});
