// Tests for the phone-side sync client. The client talks to the REAL sync handler and the REAL database functions (PGlite, every migration, role
// sync_service), so the signed texts, the lease and the ledger are checked end to end. Failure paths use fakes. Expected texts are literals written here.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { handle, type SyncDeps } from '../../supabase/functions/sync/handler.ts';
import { createSyncDb, type SqlClient } from '../../supabase/functions/sync/deps.ts';
import { createLeaseSigner, verifySignature, importPublicKey } from '../../supabase/functions/sync/crypto.ts';
import { createSyncClient, LEASE_REPLAY_WINDOW_S } from './client.js';
import { catalogueMessage, pullMessage } from './messages.js';
import { createDeviceKey, loadOrCreateDeviceKey, signMessage } from './device-key.js';
import { evaluateLease, verifyLeaseToken, canWrite, mustWipe, CLOCK_SKEW_MS, EXPIRY_WARNING_MS } from './lease.js';
import { base64ToBytes, bytesToBase64Url } from './codec.js';
import { intentMessage, leaseMessage } from './messages.js';

const OWNER = '00000000-0000-0000-0000-0000000000a1';
const ECDSA = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const enc = new TextEncoder();

// ---------------------------------------------------------------- a real database, as in the function's own tests
const db = new PGlite();
const nowSec = () => Math.floor(Date.now() / 1000);
const as = async <T>(uid: string, role: string, fn: () => Promise<T>): Promise<T> => {
  await db.exec(`select set_config('app.uid', '${uid}', false)`);
  await db.exec(`select set_config('request.jwt.claims', '${JSON.stringify({ aal: 'aal2', amr: [{ method: 'totp', timestamp: nowSec() - 10 }] })}', false)`);
  await db.exec(`set role ${role}`);
  try { return await fn(); } finally { await db.exec('reset role'); await db.exec(`select set_config('app.uid', '', false)`); await db.exec(`select set_config('request.jwt.claims', '', false)`); }
};
const q = async (sql: string, params?: unknown[]) => (await db.query(sql, params)).rows as Record<string, any>[];
const owner = (sql: string, params?: unknown[]) => as(OWNER, 'authenticated', () => q(sql, params));
await db.exec(`
  create schema auth;
  create table auth.users(id uuid primary key);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('app.uid', true), '')::uuid $$;
  create role anon nologin; create role authenticated nologin;
  grant usage on schema auth to anon, authenticated;
  grant execute on function auth.uid() to anon, authenticated;
  insert into auth.users(id) values ('${OWNER}');
`);
for (const f of fs.readdirSync(new URL('../../db/migrations/', import.meta.url)).sort()) await db.exec(fs.readFileSync(new URL(`../../db/migrations/${f}`, import.meta.url), 'utf8'));
await db.exec(`
  insert into commercial_config(trial_days, grace_days, reminder_days, price_notice_days) values (14, 7, '{30,7,1}', 30);
  insert into plan_prices(effective_from, annual_fee_kobo) values ('2000-01-01', 100000000);
  insert into profiles(user_id, full_name, role, role_id) values ('${OWNER}', 'Ngozi Eze', 'owner', (select id from roles where is_owner));
  insert into business_settings(business_name, address, registration_number, tin, phone, vat_enabled, vat_rate_bp, bank_name, account_name, account_number)
    values ('Hestrum Projects & Services Limited', '12 Example Road, Port Harcourt, Rivers State', 'RC 0000000', '00000000-0001', '+2348030000000', false, 750, 'Example Bank Plc', 'Hestrum Projects & Services Limited', '0000000000');
  delete from subscription; insert into subscription(plan, current_period_end) values ('annual', '2099-01-01T00:00:00Z');
`);
const K = (await owner('select create_customer($1, $2) as id', ['Adaeze Okafor Ventures', '45 Sample Street, Port Harcourt']))[0]!.id as string;
const wbDate = new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10);
const draftWaybill = async (): Promise<string> => (await owner('select save_waybill_draft(null, $1::jsonb) as r', [JSON.stringify({ customer_id: K, delivery_date: wbDate, driver_name: 'Musa Bello', vehicle_number: 'abc123xy', receiver_name: 'Site Manager', lines: [{ description: 'Cement 50kg', qty_milli: '10000', unit: 'bags' }] })]))[0]!.r.id;
const docStatus = async (id: string) => (await q('select status from documents where id = $1', [id]))[0]!.status as string;
const ledger = async () => Number((await q('select count(*)::int as n from sync_intents'))[0]!.n);

// ---------------------------------------------------------------- the server side, as the handler sees it
const sqlClient: SqlClient = { query: (text, params) => as('', 'sync_service', async () => ({ rows: await q(text, params) })) };
const leasePair = await crypto.subtle.generateKey(ECDSA, true, ['sign', 'verify']);
const LEASE_PRIV = Buffer.from(await crypto.subtle.exportKey('pkcs8', leasePair.privateKey)).toString('base64');
const LEASE_PUB = Buffer.from(await crypto.subtle.exportKey('spki', leasePair.publicKey)).toString('base64');
const KID = 'lease-test-1';
const signer = await createLeaseSigner(LEASE_PRIV, KID);
let clock = Date.now();
const logs: string[] = [];
const serverDeps: SyncDeps = { db: createSyncDb(sqlClient), lease: signer, now: () => clock, config: { allowedOrigin: 'https://app.example.com', windowSeconds: 300 },
  logger: { info: (e, d) => logs.push(JSON.stringify({ e, d })), error: (e, d) => logs.push(JSON.stringify({ e, d })) } };
/** The phone's fetch, wired straight to the handler. */
const toServer = (async (url: string, init: RequestInit) => handle(new Request(url, init), serverDeps)) as unknown as typeof fetch;
const BASE = 'https://x.example/functions/v1/sync';

const registerPhone = async (name: string) => {
  const key = await createDeviceKey();
  const id = (await owner('select register_device($1, $2) as id', [name, key.publicKeySpki]))[0]!.id as string;
  return { key, id };
};
const phoneFor = (p: { key: Awaited<ReturnType<typeof createDeviceKey>>; id: string }, over: Record<string, unknown> = {}) =>
  createSyncClient({ baseUrl: BASE, deviceId: p.id, deviceKey: p.key, leasePublicKey: LEASE_PUB, leaseKid: KID, fetch: toServer, now: () => clock, ...over } as Parameters<typeof createSyncClient>[0]);

const P1 = await registerPhone('Ngozi phone');
const P2 = await registerPhone('Old tablet');
after(async () => { await db.close(); });

test('C1 the signed texts are exactly the wire format (written out here, not read from the code), and the server accepts what the phone signs', async () => {
  assert.equal(leaseMessage('dev-1', 1700000000), 'hestrum-lease-v1\ndev-1\n1700000000');
  assert.equal(intentMessage({ deviceId: 'dev-1', idempotencyKey: 'ik-12345', nonce: 'nc-12345', kind: 'waybill.issue', clientTime: '2026-12-09T10:00:00.000Z', payloadJson: '{"a":1}' }),
    'hestrum-intent-v1\ndev-1\nik-12345\nnc-12345\nwaybill.issue\n2026-12-09T10:00:00.000Z\n{"a":1}');
  const sig = await signMessage(P1.key, 'hello');
  assert.match(sig, /^[A-Za-z0-9_-]{86}$/);
  assert.equal(await verifySignature(P1.key.publicKeySpki, 'hello', sig), true);       // the server's check
  assert.equal(await verifySignature(P1.key.publicKeySpki, 'hello!', sig), false);
  assert.equal(await verifySignature(P2.key.publicKeySpki, 'hello', sig), false);
});

test('C2 the device key cannot be read out, only the public half leaves; a stored key is reused; an unsafe stored key is refused, never replaced', async () => {
  const k = await createDeviceKey();
  assert.equal(k.privateKey.extractable, false); assert.equal(k.privateKey.type, 'private');
  await assert.rejects(() => crypto.subtle.exportKey('pkcs8', k.privateKey));
  assert.notEqual(await importPublicKey(k.publicKeySpki), null);                        // the server can read the public half
  let saved: typeof k | null = null; let saves = 0;
  const store = { load: async () => saved, save: async (x: typeof k) => { saved = x; saves++; }, clear: async () => { saved = null; } };
  const first = await loadOrCreateDeviceKey(store);
  const second = await loadOrCreateDeviceKey(store);
  assert.equal(saves, 1); assert.equal(second.publicKeySpki, first.publicKeySpki);
  const readable = await crypto.subtle.generateKey(ECDSA, true, ['sign', 'verify']);
  const unsafe = { load: async () => ({ privateKey: readable.privateKey, publicKeySpki: first.publicKeySpki }), save: async () => { throw new Error('must not save'); }, clear: async () => {} };
  await assert.rejects(() => loadOrCreateDeviceKey(unsafe), /DEVICE_KEY_UNSAFE/);
  const junk = { load: async () => ({ privateKey: 'x', publicKeySpki: 'y' }) as never, save: async () => { throw new Error('must not save'); }, clear: async () => {} };
  await assert.rejects(() => loadOrCreateDeviceKey(junk), /DEVICE_KEY_UNSAFE/);
});

test('C3 a lease request is accepted by the real server; the phone checks the lease offline and finds it good for 7 days', async () => {
  const phone = phoneFor(P1);
  const r = await phone.requestLease();
  assert.equal(r.kind, 'lease');
  if (r.kind !== 'lease') return;
  assert.equal(r.claims.user_id, OWNER); assert.equal(r.claims.device_id, P1.id); assert.equal(r.claims.max_offline_days, 7);
  assert.equal((r.claims.exp as number) - (r.claims.iat as number), 7 * 86400);
  const state = evaluateLease({ claims: r.claims, nowMs: clock, lastServerMs: null });
  assert.equal(state.mode, 'full'); assert.equal(canWrite(state), true); assert.equal(mustWipe(state), false);
  assert.ok(logs.every((l) => !l.includes(P1.key.publicKeySpki)));
});

test('C4 a queued action is signed on the phone and applied by the real database; sending the same record again never makes a second number', async () => {
  const id = await draftWaybill();
  const phone = phoneFor(P1);
  const intent = await phone.prepareIntent({ kind: 'waybill.issue', payload: { document_id: id } });
  const snapshot = JSON.stringify(intent);
  const a = await phone.sendIntent(intent);
  assert.equal(a.kind, 'result');
  if (a.kind !== 'result') return;
  assert.equal(a.result.status, 'applied'); assert.equal(a.result.duplicate, false); assert.equal(a.result.document_id, id); assert.match(a.result.number ?? '', /^[A-Z]+-/);
  assert.equal(await docStatus(id), 'issued');
  const before = await ledger();
  const b = await phone.sendIntent(intent);
  assert.equal(b.kind, 'result');
  if (b.kind !== 'result') return;
  assert.deepEqual(b.result, { ...a.result, duplicate: true });
  assert.equal(await ledger(), before);
  assert.equal(JSON.stringify(intent), snapshot);                                       // sending does not change the record
});

test('C5 each prepared action gets its own key and nonce, the text is signed as sent, and an action the server would refuse is refused on the phone first', async () => {
  const phone = phoneFor(P1);
  const a = await phone.prepareIntent({ kind: 'waybill.issue', payload: { document_id: 'x' } });
  const b = await phone.prepareIntent({ kind: 'waybill.issue', payload: { document_id: 'x' } });
  assert.notEqual(a.idempotency_key, b.idempotency_key); assert.notEqual(a.nonce, b.nonce); assert.notEqual(a.idempotency_key, a.nonce);
  assert.equal(a.payload_json, '{"document_id":"x"}');
  assert.equal(a.client_time, new Date(clock).toISOString());
  assert.equal(await verifySignature(P1.key.publicKeySpki, ['hestrum-intent-v1', a.device_id, a.idempotency_key, a.nonce, a.kind, a.client_time, a.payload_json].join('\n'), a.signature), true);
  const fixed = await phone.prepareIntent({ kind: 'waybill.cancel', payload: { document_id: 'y' }, idempotencyKey: 'my-own-key-001' });
  assert.equal(fixed.idempotency_key, 'my-own-key-001');
  const bad: Array<[string, any]> = [['kind upper', { kind: 'Waybill.Issue', payload: {} }], ['kind no dot', { kind: 'waybill', payload: {} }], ['array payload', { kind: 'waybill.issue', payload: [] }],
    ['null payload', { kind: 'waybill.issue', payload: null }], ['too big', { kind: 'waybill.issue', payload: { pad: 'x'.repeat(9000) } }], ['short key', { kind: 'waybill.issue', payload: {}, idempotencyKey: 'abc' }],
    ['key with space', { kind: 'waybill.issue', payload: {}, idempotencyKey: 'has a space here' }]];
  for (const [name, input] of bad) await assert.rejects(() => phone.prepareIntent(input), /INTENT_/, name);
  await assert.rejects(() => phone.sendIntent({ ...a, device_id: P2.id }), /INTENT_DEVICE_MISMATCH/);
});

test('C6 a revoked device is told so by a SIGNED message the phone can check; the unsynced work it queued earlier is recorded as rejected', async () => {
  const id = await draftWaybill();
  const phone = phoneFor(P2);
  const queued = await phone.prepareIntent({ kind: 'waybill.issue', payload: { document_id: id } });
  await owner('select revoke_device($1)', [P2.id]);
  const r = await phone.requestLease();
  assert.equal(r.kind, 'revoked');
  if (r.kind === 'revoked') { assert.equal(r.reason, 'DEVICE_REVOKED'); assert.equal(mustWipe(evaluateLease({ claims: r.claims, nowMs: clock, lastServerMs: null })), true); }
  const s = await phone.sendIntent(queued);
  assert.equal(s.kind, 'result');
  if (s.kind === 'result') { assert.equal(s.result.status, 'rejected'); assert.equal(s.result.code, 'DEVICE_REVOKED'); }
  assert.equal(await docStatus(id), 'draft');
});

test('C7 lease tokens: only one signed by the pinned key, with ES256, and the expected key id, is believed', async () => {
  const token = await signer.sign({ a: 1 });
  const [h, p, s] = token.split('.') as [string, string, string];
  const json = (o: unknown) => bytesToBase64Url(enc.encode(JSON.stringify(o)));
  const sign = async (priv: CryptoKey, text: string) => bytesToBase64Url(new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, priv, enc.encode(text))));
  assert.deepEqual(await verifyLeaseToken(token, LEASE_PUB, KID), { a: 1 });
  assert.deepEqual(await verifyLeaseToken(token, LEASE_PUB), { a: 1 });
  assert.equal(await verifyLeaseToken(token, LEASE_PUB, 'other-kid'), null);
  assert.equal(await verifyLeaseToken(token, P1.key.publicKeySpki), null);                              // another key
  assert.equal(await verifyLeaseToken(`${h}.${json({ a: 2 })}.${s}`, LEASE_PUB), null);                 // edited claims
  assert.equal(await verifyLeaseToken(`${json({ alg: 'none', kid: KID })}.${p}.`, LEASE_PUB), null);
  const hs = json({ alg: 'HS256', kid: KID });
  assert.equal(await verifyLeaseToken(`${hs}.${p}.${await sign(leasePair.privateKey, `${hs}.${p}`)}`, LEASE_PUB), null);   // right key and signature, wrong algorithm named
  const arr = json([1]);
  assert.equal(await verifyLeaseToken(`${h}.${arr}.${await sign(leasePair.privateKey, `${h}.${arr}`)}`, LEASE_PUB), null);   // validly signed but not an object
  for (const bad of ['', 'a.b', 'a.b.c.d', '..', 'not a token', `${h}.${p}.${'A'.repeat(86)}`]) assert.equal(await verifyLeaseToken(bad, LEASE_PUB), null, bad);
  assert.equal(await verifyLeaseToken(token, 'not base64!'), null);
  assert.equal(await verifyLeaseToken(token, ''), null);
  assert.equal(await verifyLeaseToken(undefined as never, LEASE_PUB), null);
  assert.equal(base64ToBytes('ab+c/d-e'), null);
});

test('C8 what the app may do: full, a warning in the last day, read-only after expiry, read-only when the clock has been wound back, wipe only on a signed revoke', () => {
  const T = 1_800_000_000;                                                                              // issue time, epoch seconds
  const claims = { revoked: false, iat: T, exp: T + 7 * 86400 };
  const at = (ms: number, last: number | null = null, c: Record<string, unknown> | null = claims) => evaluateLease({ claims: c, nowMs: ms, lastServerMs: last });
  const issued = T * 1000; const expiry = (T + 7 * 86400) * 1000;
  assert.equal(at(issued).mode, 'full');
  assert.equal(at(expiry - EXPIRY_WARNING_MS - 1).mode, 'full');
  assert.equal(at(expiry - EXPIRY_WARNING_MS).mode, 'expiring');                                        // exactly 24 hours left already warns
  assert.equal(at(expiry - 1).mode, 'expiring'); assert.equal(canWrite(at(expiry - 1)), true);
  assert.equal(at(expiry - 1).msLeft, 1);
  assert.equal(at(expiry).mode, 'read_only'); assert.equal(at(expiry).reason, 'LEASE_EXPIRED'); assert.equal(canWrite(at(expiry)), false);
  assert.equal(mustWipe(at(expiry + 99 * 86400e3)), false);                                             // expiry never wipes
  assert.equal(at(issued - CLOCK_SKEW_MS).mode, 'full');                                                // exactly 5 minutes behind is allowed
  assert.equal(at(issued - CLOCK_SKEW_MS - 1).mode, 'suspect'); assert.equal(at(issued - CLOCK_SKEW_MS - 1).reason, 'CLOCK_ROLLBACK');
  assert.equal(canWrite(at(issued - CLOCK_SKEW_MS - 1)), false);
  assert.equal(at(issued + 3 * 86400e3, issued + 4 * 86400e3).mode, 'suspect');                         // a day behind the latest server time seen: read-only until it syncs
  assert.equal(at(issued + 5 * 86400e3, issued + 5 * 86400e3 + CLOCK_SKEW_MS).mode, 'full');
  assert.equal(at(issued + 5 * 86400e3, issued + 5 * 86400e3 + CLOCK_SKEW_MS + 1).mode, 'suspect');
  const revoked = at(issued, null, { revoked: true, reason: 'USER_DEACTIVATED' });
  assert.equal(revoked.mode, 'revoked'); assert.equal(revoked.reason, 'USER_DEACTIVATED'); assert.equal(mustWipe(revoked), true); assert.equal(canWrite(revoked), false);
  assert.equal(at(issued, null, null).mode, 'none'); assert.equal(canWrite(at(issued, null, null)), false);
  for (const odd of [{}, { revoked: false }, { revoked: 'no', iat: T, exp: T + 9 }, { revoked: false, iat: T, exp: T }, { revoked: false, iat: T, exp: 'x' }, { revoked: false, iat: 1.5, exp: 9 }]) {
    assert.equal(at(issued, null, odd).mode, 'read_only', JSON.stringify(odd)); assert.equal(at(issued, null, odd).reason, 'LEASE_INVALID');
  }
});

test('C9 failures come back as plain outcomes: no network, server fault, refused signature, bad request, junk answer, time limit, cancel', async () => {
  const lease = (fetchFn: unknown, extra: Record<string, unknown> = {}) => phoneFor(P1, { fetch: fetchFn, ...extra });
  const reply = (status: number, body: unknown) => async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  const kinds: Array<[string, unknown, string]> = [
    ['offline', async () => { throw new TypeError('fetch failed'); }, 'retry'], ['502', reply(502, { error: 'try_again' }), 'retry'], ['500', reply(500, 'oops'), 'retry'], ['429', reply(429, {}), 'retry'], ['408', reply(408, {}), 'retry'], ['409 dependency pending', reply(409, { error: 'dependency_pending' }), 'retry'],
    ['401', reply(401, { error: 'invalid_signature' }), 'rejected'], ['400', reply(400, { error: 'bad_request' }), 'bad_request'], ['404', reply(404, {}), 'bad_request'],
    ['200 no json', reply(200, 'hello'), 'invalid_response'], ['200 no lease', reply(200, { x: 1 }), 'invalid_response'], ['200 number lease', reply(200, { lease: 5 }), 'invalid_response'],
    ['200 bad token', reply(200, { lease: 'a.b.c' }), 'invalid_lease'],
  ];
  for (const [name, f, kind] of kinds) assert.equal((await lease(f).requestLease()).kind, kind, name);
  const intent = await phoneFor(P1).prepareIntent({ kind: 'waybill.issue', payload: {} });
  const bad = (result: unknown) => lease(reply(200, { result }));
  for (const [name, r] of [['no result', undefined], ['status odd', { status: 'weird', duplicate: false }], ['no duplicate', { status: 'applied' }], ['number is a number', { status: 'applied', duplicate: false, number: 5 }], ['duplicate is text', { intent_id: null, status: 'applied', code: null, document_id: null, number: null, duplicate: 'yes' }]] as const) {
    assert.equal((await bad(r).sendIntent(intent)).kind, 'invalid_response', name);
  }
  const good = await lease(reply(200, { result: { intent_id: null, status: 'attention', code: 'X', document_id: null, number: null, duplicate: false } })).sendIntent(intent);
  assert.deepEqual(good, { kind: 'result', result: { intent_id: null, status: 'attention', code: 'X', document_id: null, number: null, duplicate: false } });
  const hang = (async (_u: string, init: RequestInit) => new Promise<Response>((_, reject) => { init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))); })) as unknown;
  assert.equal((await lease(hang, { timeoutMs: 20 }).requestLease()).kind, 'retry');                  // the time limit
  const cancel = new AbortController();
  let started!: () => void; const inFlight = new Promise<void>((r) => { started = r; });
  const announcing = (async (u: string, init: RequestInit) => { started(); return (hang as (u: string, i: RequestInit) => Promise<Response>)(u, init); }) as unknown;
  const pending = lease(announcing, { timeoutMs: 5000 }).requestLease({ signal: cancel.signal });
  await inFlight; cancel.abort();                                                                        // cancelled while the request is on its way
  assert.equal((await pending).kind, 'aborted');
  let calls = 0;
  const counting = (async () => { calls++; return new Response('{}'); }) as unknown;
  assert.equal((await lease(counting).requestLease({ signal: AbortSignal.abort() })).kind, 'aborted');
  assert.equal((await lease(counting).sendIntent(intent, { signal: AbortSignal.abort() })).kind, 'aborted');
  assert.equal(calls, 0);                                                                                // already cancelled: nothing is sent
  assert.equal((await lease(hang, { timeoutMs: 20 }).sendIntent(intent)).kind, 'retry');
});

test('C10 a lease that is not for this device, an old one replayed, or one with the wrong shape is refused', async () => {
  const signClaims = (c: Record<string, unknown>) => signer.sign(c);
  const t = Math.floor(clock / 1000);
  const base = { v: 1, iss: 'hestrum-sync', revoked: false, device_id: P1.id, iat: t, exp: t + 3600 };
  const ask = async (claims: Record<string, unknown>) => {
    const token = await signClaims(claims);
    return phoneFor(P1, { fetch: async () => new Response(JSON.stringify({ lease: token }), { status: 200 }) }).requestLease();
  };
  assert.equal((await ask(base)).kind, 'lease');
  assert.equal((await ask({ ...base, device_id: P2.id })).kind, 'invalid_lease');                       // another device's lease
  assert.equal((await ask({ ...base, device_id: undefined })).kind, 'invalid_lease');
  assert.equal((await ask({ ...base, v: 2 })).kind, 'invalid_lease');
  assert.equal((await ask({ ...base, iat: t - LEASE_REPLAY_WINDOW_S, exp: t + 10 })).kind, 'lease');     // exactly at the edge of the window
  assert.equal((await ask({ ...base, iat: t - LEASE_REPLAY_WINDOW_S - 1, exp: t + 10 })).kind, 'invalid_lease');   // an old answer played back
  assert.equal((await ask({ ...base, exp: t })).kind, 'invalid_lease');
  assert.equal((await ask({ ...base, iat: undefined })).kind, 'invalid_lease');
  assert.equal((await ask({ ...base, revoked: 'false' })).kind, 'invalid_lease');
  const rev = await ask({ v: 1, revoked: true, reason: 'DEVICE_REVOKED', device_id: P1.id });
  assert.equal(rev.kind, 'revoked');
  assert.equal((await ask({ v: 1, revoked: true, reason: 'DEVICE_REVOKED', device_id: P2.id })).kind, 'invalid_lease');   // a revoke aimed at another phone does not wipe this one
  const wrongKid = await createLeaseSigner(LEASE_PRIV, 'other-kid');
  const token = await wrongKid.sign(base);
  assert.equal((await phoneFor(P1, { fetch: async () => new Response(JSON.stringify({ lease: token }), { status: 200 }) }).requestLease()).kind, 'invalid_lease');
});

test('C11 each request carries only what the server needs: no cookies, no sign-in header, no referrer, no caching; the private key and signature text stay off the logs', async () => {
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const spy = (async (url: string, init: RequestInit) => { seen.push({ url, init }); return handle(new Request(url, init), serverDeps); }) as unknown as typeof fetch;
  const phone = phoneFor(P1, { fetch: spy, baseUrl: `${BASE}///` });
  const id = await draftWaybill();
  const intent = await phone.prepareIntent({ kind: 'waybill.issue', payload: { document_id: id } });
  await phone.requestLease(); await phone.sendIntent(intent);
  assert.deepEqual(seen.map((s) => s.url), [`${BASE}/lease`, `${BASE}/intent`]);
  for (const { init } of seen) {
    assert.equal(init.method, 'POST'); assert.equal(init.credentials, 'omit'); assert.equal(init.cache, 'no-store'); assert.equal(init.referrerPolicy, 'no-referrer');
    assert.deepEqual(Object.keys(init.headers as object), ['Content-Type']);
  }
  assert.deepEqual(Object.keys(JSON.parse(seen[0]!.init.body as string)).sort(), ['device_id', 'signature', 'signed_at']);
  assert.deepEqual(Object.keys(JSON.parse(seen[1]!.init.body as string)).sort(), ['client_time', 'device_id', 'idempotency_key', 'kind', 'nonce', 'payload_json', 'signature']);
  assert.ok(logs.every((l) => !l.includes(intent.signature) && !l.includes(id)));
});

test('C13 pull: the phone signs the cursor, reads a page from the real server and database, keeps paging from the cursor, and refuses answers that are not a page', async () => {
  assert.equal(pullMessage('dev-1', 1700000000, null), 'hestrum-pull-v1\ndev-1\n1700000000\n');
  assert.equal(pullMessage('dev-1', 1700000000, '42'), 'hestrum-pull-v1\ndev-1\n1700000000\n42');
  const id = await draftWaybill();
  await db.exec("update doc_changes set changed_at = changed_at - interval '1 minute'");
  const phone = phoneFor(P1);
  const a = await phone.pull(null);
  assert.equal(a.kind, 'page'); if (a.kind !== 'page') return;
  assert.ok(a.items.some((x) => x.id === id)); assert.equal(typeof a.cursor, 'string');
  const b = await phone.pull(a.cursor);
  assert.deepEqual(b.kind === 'page' ? [b.items.length, b.hasMore, b.cursor] : b, [0, false, a.cursor]);
  await assert.rejects(() => phone.pull('abc'), /CURSOR_INVALID/);
  await assert.rejects(() => phone.pull('-1'), /CURSOR_INVALID/);
  // A retired phone gets the refusal outcome and no data.
  const gone = await registerPhone('Retired pull phone'); await owner('select revoke_device($1)', [gone.id]);
  assert.deepEqual(await phoneFor(gone).pull(null), { kind: 'rejected' });
  // Answers that are not a page, a cursor that goes backwards, and the transport failures.
  const fixed = (body: unknown, status = 200) => ({ fetch: (async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch });
  const GHOST = '11111111-1111-1111-1111-111111111111';
  const good = { cursor: '10', has_more: false, items: [], catalog_version: '3' };
  assert.equal((await phoneFor(P1, fixed(good)).pull('5')).kind, 'page');
  for (const bad of [{ ...good, catalog_version: 3 }, { ...good, catalog_version: 'x' }, { cursor: '10', has_more: false, items: [] }, { ...good, cursor: 10 }, { ...good, cursor: '4' }, { ...good, has_more: 'no' }, { ...good, items: {} }, { ...good, items: [{ id: 'x', seq: '1' }] }, { ...good, items: [{ id: GHOST, seq: 1 }] }, null, []]) {
    assert.deepEqual(await phoneFor(P1, fixed(bad)).pull('5'), { kind: 'invalid_response' }, JSON.stringify(bad));
  }
  assert.deepEqual(await phoneFor(P1, fixed({}, 502)).pull(null), { kind: 'retry' });
  assert.deepEqual(await phoneFor(P1, fixed({}, 409)).pull(null), { kind: 'retry' });
  assert.deepEqual(await phoneFor(P1, fixed({}, 400)).pull(null), { kind: 'bad_request' });
  const ac = new AbortController(); ac.abort();
  assert.deepEqual(await phoneFor(P1).pull(null, { signal: ac.signal }), { kind: 'aborted' });
});

test('C14 catalogue: the phone signs the request, reads the real server\'s list, and refuses answers that are not a catalogue', async () => {
  assert.equal(catalogueMessage('dev-1', 1700000000), 'hestrum-catalogue-v1\ndev-1\n1700000000');
  await owner(`select save_catalog_item(null, '{"name":"Cement 50kg","unit":"bag","default_price_kobo":"4500000"}'::jsonb)`);
  const phone = phoneFor(P1);
  const a = await phone.catalogue();
  assert.equal(a.kind, 'catalogue'); if (a.kind !== 'catalogue') return;
  assert.deepEqual(a.items.map((i) => [i.name, i.unit, i.default_price_kobo]), [['Cement 50kg', 'bag', '4500000']]);
  const p = await phone.pull(null); assert.equal(p.kind === 'page' ? p.catalogVersion : null, a.version, 'the pull and the catalogue agree on the version');
  const gone = await registerPhone('Retired catalogue phone'); await owner('select revoke_device($1)', [gone.id]);
  assert.deepEqual(await phoneFor(gone).catalogue(), { kind: 'rejected' });
  const fixed = (body: unknown, status = 200) => ({ fetch: (async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch });
  const ID = '11111111-1111-1111-1111-111111111111';
  const row = { id: ID, name: 'Sand', unit: null, default_price_kobo: '100' };
  assert.deepEqual(await phoneFor(P1, fixed({ version: '2', items: [row] })).catalogue(), { kind: 'catalogue', version: '2', items: [row] });
  const many = Array.from({ length: 2001 }, () => row);
  for (const bad of [null, [], { version: 2, items: [] }, { version: 'x', items: [] }, { version: '2' }, { version: '2', items: {} }, { version: '2', items: many },
      { version: '2', items: [{ ...row, id: 'x' }] }, { version: '2', items: [{ ...row, name: '  ' }] }, { version: '2', items: [{ ...row, name: 5 }] }, { version: '2', items: [{ ...row, unit: 5 }] },
      { version: '2', items: [{ ...row, default_price_kobo: 100 }] }, { version: '2', items: [{ ...row, default_price_kobo: '-1' }] }, { version: '2', items: [{ ...row, default_price_kobo: '1.5' }] }, { version: '2', items: [{ ...row, default_price_kobo: '1'.repeat(14) }] }, { version: '2', items: [{ ...row, unit: undefined }] }]) {
    assert.deepEqual(await phoneFor(P1, fixed(bad)).catalogue(), { kind: 'invalid_response' }, JSON.stringify(bad)?.slice(0, 90));
  }
  assert.deepEqual(await phoneFor(P1, fixed({}, 502)).catalogue(), { kind: 'retry' });
  assert.deepEqual(await phoneFor(P1, fixed({}, 400)).catalogue(), { kind: 'bad_request' });
  const ac = new AbortController(); ac.abort();
  assert.deepEqual(await phoneFor(P1).catalogue({ signal: ac.signal }), { kind: 'aborted' });
});

test('C12 the sources hold no browser storage of secrets, no HTML injection, no eval, no jQuery', () => {
  for (const f of ['codec.js', 'messages.js', 'device-key.js', 'idb-store.js', 'lease.js', 'client.js']) {
    const src = fs.readFileSync(new URL(`./${f}`, import.meta.url), 'utf8').split('\n').filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('*')).join('\n');
    for (const bad of [/localStorage/, /sessionStorage/, /document\.cookie/, /innerHTML/, /outerHTML/, /insertAdjacentHTML/, /\beval\s*\(/, /new Function/, /\bvar\s/, /jquery/i, /console\.(log|info|debug)/]) assert.doesNotMatch(src, bad, `${f}: ${bad}`);
  }
});
