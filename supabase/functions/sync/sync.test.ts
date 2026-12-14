// Tests for the device sync function. The handler runs against the REAL database functions (PGlite, every migration) as the `sync_service` role, with
// REAL ECDSA keys generated here, so signatures, the ledger, replay and revocation are checked end to end. Failure paths use fakes.
// Expected values are literals written here, not read back from the code under test.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { PGlite } from '@electric-sql/pglite';
import { handle, type SyncDb, type SyncDeps } from './handler.ts';
import { createSyncDb, type SqlClient } from './deps.ts';
import { base64ToBytes, bytesToBase64Url, createLeaseSigner, importPublicKey, verifyLease, verifySignature } from './crypto.ts';

const OWNER = '00000000-0000-0000-0000-0000000000a1';
const STAFF = '00000000-0000-0000-0000-0000000000a2';
const GHOST = '11111111-1111-4111-8111-111111111111';
const ECDSA = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const enc = new TextEncoder();
const config = { allowedOrigin: 'https://app.example.com', windowSeconds: 300 };

// ---------------------------------------------------------------- a real database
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
const staff = (sql: string, params?: unknown[]) => as(STAFF, 'authenticated', () => q(sql, params));
await db.exec(`
  create schema auth;
  create table auth.users(id uuid primary key);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('app.uid', true), '')::uuid $$;
  create role anon nologin; create role authenticated nologin;
  grant usage on schema auth to anon, authenticated;
  grant execute on function auth.uid() to anon, authenticated;
  insert into auth.users(id) values ('${OWNER}'), ('${STAFF}');
`);
for (const f of fs.readdirSync(new URL('../../../db/migrations/', import.meta.url)).sort()) await db.exec(fs.readFileSync(new URL(`../../../db/migrations/${f}`, import.meta.url), 'utf8'));
await db.exec(`
  insert into commercial_config(trial_days, grace_days, reminder_days, price_notice_days) values (14, 7, '{30,7,1}', 30);
  insert into plan_prices(effective_from, annual_fee_kobo) values ('2000-01-01', 100000000);
  insert into profiles(user_id, full_name, role, role_id) values ('${OWNER}', 'Ngozi Eze', 'owner', (select id from roles where is_owner));
  insert into business_settings(business_name, address, registration_number, tin, phone, vat_enabled, vat_rate_bp, bank_name, account_name, account_number)
    values ('Hestrum Projects & Services Limited', '12 Example Road, Port Harcourt, Rivers State', 'RC 0000000', '00000000-0001', '+2348030000000', false, 750, 'Example Bank Plc', 'Hestrum Projects & Services Limited', '0000000000');
  delete from subscription; insert into subscription(plan, current_period_end) values ('annual', '2099-01-01T00:00:00Z');
`);
const staffRole = (await q("select id from roles where name = 'Staff'"))[0]!.id;
await owner('select assign_role($1, $2, $3)', [STAFF, 'Chinedu Eze', staffRole]);
const K = (await owner('select create_customer($1, $2) as id', ['Adaeze Okafor Ventures', '45 Sample Street, Port Harcourt']))[0]!.id as string;
const wbDate = new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10);
const draftWaybill = async (): Promise<string> => (await owner('select save_waybill_draft(null, $1::jsonb) as r', [JSON.stringify({ customer_id: K, delivery_date: wbDate, driver_name: 'Musa Bello', vehicle_number: 'abc123xy', receiver_name: 'Site Manager', lines: [{ description: 'Cement 50kg', qty_milli: '10000', unit: 'bags' }] })]))[0]!.r.id;
const docState = async (id: string) => (await q('select status, number from documents where id = $1', [id]))[0]!;
const ledger = async () => Number((await q('select count(*)::int as n from sync_intents'))[0]!.n);

// The database as the sync service sees it (the same SqlClient shape the real program gets from the connection pool).
const client: SqlClient = { query: (text, params) => as('', 'sync_service', async () => ({ rows: await q(text, params) })) };
const realDb = createSyncDb(client);

// ---------------------------------------------------------------- devices, keys, requests
type Dev = { id: string; priv: CryptoKey; spki: string; raw: string };
async function newDevice(who: typeof owner, name: string): Promise<Dev> {
  const kp = await crypto.subtle.generateKey(ECDSA, true, ['sign', 'verify']);
  const spki = Buffer.from(await crypto.subtle.exportKey('spki', kp.publicKey)).toString('base64');
  const raw = Buffer.from(await crypto.subtle.exportKey('raw', kp.publicKey)).toString('base64');
  const id = (await who('select register_device($1, $2) as id', [name, spki]))[0]!.id as string;
  return { id, priv: kp.privateKey, spki, raw };
}
const sign = async (priv: CryptoKey, msg: string) => bytesToBase64Url(new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, priv, enc.encode(msg))));
const D1 = await newDevice(owner, 'Ngozi phone');
const D2 = await newDevice(owner, 'Old tablet');
const D3 = await newDevice(staff, 'Chinedu phone');
const D4 = await newDevice(owner, 'Spare phone');

const leaseKeyPair = await crypto.subtle.generateKey(ECDSA, true, ['sign', 'verify']);
const LEASE_PRIV = Buffer.from(await crypto.subtle.exportKey('pkcs8', leaseKeyPair.privateKey)).toString('base64');
const LEASE_PUB = Buffer.from(await crypto.subtle.exportKey('spki', leaseKeyPair.publicKey)).toString('base64');
const signer = await createLeaseSigner(LEASE_PRIV, 'lease-test-1');

let clock = Date.now();
type Counts = { key: number; claims: number; apply: number; note: number; pull: number; catalogue: number };
const counted = (inner: SyncDb): { db: SyncDb; n: Counts } => {
  const n: Counts = { key: 0, claims: 0, apply: 0, note: 0, pull: 0, catalogue: 0 };
  return { n, db: { deviceKey: (i) => { n.key++; return inner.deviceKey(i); }, leaseClaims: (i) => { n.claims++; return inner.leaseClaims(i); }, applyIntent: (a) => { n.apply++; return inner.applyIntent(a); }, noteBadSignature: (i, k) => { n.note++; return inner.noteBadSignature(i, k); }, pull: (i, c) => { n.pull++; return inner.pull(i, c); }, catalogue: (i) => { n.catalogue++; return inner.catalogue(i); } } };
};
const make = (inner: SyncDb = realDb, logs: string[] = []): { deps: SyncDeps; n: Counts; logs: string[] } => {
  const c = counted(inner);
  return { n: c.n, logs, deps: { db: c.db, lease: signer, now: () => clock, config, logger: { info: (e, d) => logs.push(JSON.stringify({ e, d })), error: (e, d) => logs.push(JSON.stringify({ e, d })) } } };
};
const post = (route: string, body: unknown, o: { origin?: string; type?: string | null; method?: string } = {}): Request => {
  const h: Record<string, string> = {};
  if (o.type !== null) h['content-type'] = o.type ?? 'application/json';
  if (o.origin) h.origin = o.origin;
  const method = o.method ?? 'POST';
  return new Request(`https://x.example/functions/v1/sync/${route}`, { method, headers: h, body: method === 'GET' || method === 'OPTIONS' ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
};
const leaseBody = async (d: Dev, signedAt = Math.floor(clock / 1000)) => ({ device_id: d.id, signed_at: signedAt, signature: await sign(d.priv, `hestrum-lease-v1\n${d.id}\n${signedAt}`) });   // the wire format, written out here, not taken from the code under test
let seq = 0;
type IntentIn = { dev: Dev; kind?: string; payload: unknown; ik?: string; nonce?: string; clientTime?: string };
const intentBody = async (f: IntentIn) => {
  seq++;
  const payloadJson = typeof f.payload === 'string' ? f.payload : JSON.stringify(f.payload);
  const a = { deviceId: f.dev.id, idempotencyKey: f.ik ?? `ik-${seq}-aaaaaaaa`, nonce: f.nonce ?? `nc-${seq}-bbbbbbbb`, kind: f.kind ?? 'waybill.issue', clientTime: f.clientTime ?? new Date(clock).toISOString(), payloadJson };
  return { device_id: a.deviceId, idempotency_key: a.idempotencyKey, nonce: a.nonce, kind: a.kind, client_time: a.clientTime, payload_json: payloadJson, signature: await sign(f.dev.priv, ['hestrum-intent-v1', a.deviceId, a.idempotencyKey, a.nonce, a.kind, a.clientTime, a.payloadJson].join('\n')) };
};
const bodyOf = async (r: Response) => await r.json() as Record<string, any>;
const SAME_401 = JSON.stringify({ error: 'invalid_signature' });

after(async () => { await db.close(); });

test('Y1 a signed lease request gets a lease that the app can verify offline: who, what they may do, the plan, and a 7 day life', async () => {
  const { deps, logs } = make();
  const res = await handle(post('lease', await leaseBody(D1)), deps);
  assert.equal(res.status, 200);
  const { lease } = await bodyOf(res);
  const claims = await verifyLease(lease, LEASE_PUB, 'lease-test-1');
  assert.notEqual(claims, null);
  assert.equal(claims!.revoked, false); assert.equal(claims!.user_id, OWNER); assert.equal(claims!.device_id, D1.id);
  assert.equal(claims!.v, 1); assert.equal(claims!.iss, 'hestrum-sync');
  assert.equal((claims!.access as any).owner, true);
  assert.equal((claims!.subscription as any).plan, 'annual');
  assert.equal(claims!.max_offline_days, 7);
  assert.equal((claims!.exp as number) - (claims!.iat as number), 7 * 86400);
  assert.equal(claims!.iat, Math.floor(Date.parse(claims!.issued_at as string) / 1000));
  assert.notEqual((await q('select last_seen_at from devices where id = $1', [D1.id]))[0]!.last_seen_at, null);
  assert.equal(await verifyLease(lease, LEASE_PUB, 'other-kid'), null);
  assert.ok(logs.every((l) => !l.includes(lease) && !l.includes(D1.spki)));
  assert.equal(res.headers.get('cache-control'), 'no-store, max-age=0');
});

test('Y2 a revoked device and a deactivated user each get a SIGNED revoked message (so the app wipes itself only on a real one), with no expiry', async () => {
  await owner('select revoke_device($1)', [D2.id]);
  await owner('select deactivate_user($1)', [STAFF]);
  const { deps } = make();
  for (const [dev, reason] of [[D2, 'DEVICE_REVOKED'], [D3, 'USER_DEACTIVATED']] as const) {
    const res = await handle(post('lease', await leaseBody(dev)), deps);
    assert.equal(res.status, 200);
    const claims = await verifyLease((await bodyOf(res)).lease, LEASE_PUB);
    assert.equal(claims!.revoked, true); assert.equal(claims!.reason, reason); assert.equal(claims!.device_id, dev.id);
    assert.equal(claims!.exp, undefined); assert.equal(claims!.access, undefined);
  }
});

test('Y3 the request time must be within 5 minutes of the server clock: a stale or future request cannot be replayed for a fresh lease', async () => {
  const { deps, n } = make();
  const now = Math.floor(clock / 1000);
  for (const [at, status] of [[now - 300, 200], [now + 300, 200], [now - 301, 401], [now + 301, 401], [now - 86400, 401], [1, 401]] as const) {
    const res = await handle(post('lease', await leaseBody(D1, at)), deps);
    assert.equal(res.status, status, String(at - now));
    if (status === 401) assert.equal(await res.text(), SAME_401);
  }
  const before = n.key;
  await handle(post('lease', await leaseBody(D1, now - 1000)), deps);
  assert.equal(n.key, before);                                                  // a stale request never reaches the database
});

test('Y4 every kind of bad signature gets the identical 401, and the database is never asked for a lease', async () => {
  const { deps, n } = make();
  const good = await leaseBody(D1);
  const other = await leaseBody(D4);
  const forged = { ...good, signature: other.signature };                               // another device's key
  const moved = { ...good, signed_at: good.signed_at + 1 };                             // altered after signing
  const swapped = { ...good, device_id: D4.id };                                        // signature of D1 on D4
  const intentSig = (await intentBody({ dev: D1, payload: {} })).signature;             // a signature made for another purpose
  const cases: Array<[string, unknown]> = [['forged', forged], ['moved', moved], ['swapped', swapped], ['intent signature', { ...good, signature: intentSig }],
    ['85 chars', { ...good, signature: good.signature.slice(0, 85) }], ['87 chars', { ...good, signature: `${good.signature}A` }], ['bad char', { ...good, signature: `${good.signature.slice(0, 85)}+` }],
    ['zeros', { ...good, signature: 'A'.repeat(86) }], ['unknown device', { ...good, device_id: GHOST }]];
  const bodies = new Set<string>();
  for (const [name, b] of cases) {
    const res = await handle(post('lease', b), deps);
    assert.equal(res.status, 401, name);
    bodies.add(await res.text());
  }
  assert.deepEqual([...bodies], [SAME_401]);
  assert.equal(n.claims, 0);
  const keysBefore = n.key;
  for (const sig of ['A'.repeat(85), 'A'.repeat(87), `${'A'.repeat(85)}+`, '']) assert.equal((await handle(post('lease', { ...good, signature: sig }), deps)).status, 401);
  assert.equal(n.key, keysBefore);                                                  // a malformed signature is refused before any database call
});

test('Y5 an intent signed by the device is applied by the real database; a retry returns the same result and never a second number', async () => {
  const id = await draftWaybill();
  const { deps, n } = make();
  const body = await intentBody({ dev: D1, payload: { document_id: id } });
  const first = await handle(post('intent', body), deps);
  assert.equal(first.status, 200);
  const r1 = (await bodyOf(first)).result;
  assert.equal(r1.status, 'applied'); assert.equal(r1.duplicate, false); assert.equal(r1.document_id, id); assert.match(r1.number, /^[A-Z]+-/);
  assert.deepEqual(await docState(id), { status: 'issued', number: r1.number });
  const before = await ledger();
  const again = (await bodyOf(await handle(post('intent', body), deps))).result;
  assert.deepEqual(again, { ...r1, duplicate: true });
  assert.equal(await ledger(), before);
  assert.deepEqual(Object.keys(r1).sort(), ['code', 'document_id', 'duplicate', 'intent_id', 'number', 'status']);
  assert.equal(n.apply, 2);
});

test('Y6 changing any signed field after signing, or reusing a lease signature, is refused and nothing reaches the ledger', async () => {
  const id = await draftWaybill();
  const good = await intentBody({ dev: D1, payload: { document_id: id } });
  const lease = await leaseBody(D1);
  const cases: Array<[string, Record<string, unknown>]> = [
    ['payload spacing', { ...good, payload_json: JSON.stringify({ document_id: id }).replace('{', '{ ') }], ['kind', { ...good, kind: 'waybill.cancel' }], ['nonce', { ...good, nonce: 'nc-changed-xxxx' }],
    ['idempotency key', { ...good, idempotency_key: 'ik-changed-xxxx' }], ['client time', { ...good, client_time: new Date(clock + 1000).toISOString() }], ['device', { ...good, device_id: D4.id }],
    ['lease signature', { ...good, signature: lease.signature }]];
  const { deps, n } = make();
  const before = await ledger();
  for (const [name, b] of cases) { const res = await handle(post('intent', b), deps); assert.equal(res.status, 401, name); assert.equal(await res.text(), SAME_401); }
  assert.equal(n.apply, 0); assert.equal(await ledger(), before);
  assert.equal((await docState(id)).status, 'draft');
});

test('Y7 a nonce used again for a different action is answered "rejected NONCE_REUSED" (a correctly signed request, a refused action)', async () => {
  const a = await draftWaybill(); const b = await draftWaybill();
  const { deps } = make();
  assert.equal((await bodyOf(await handle(post('intent', await intentBody({ dev: D1, payload: { document_id: a }, nonce: 'shared-nonce-1' })), deps))).result.status, 'applied');
  const res = await handle(post('intent', await intentBody({ dev: D1, payload: { document_id: b }, nonce: 'shared-nonce-1' })), deps);
  assert.equal(res.status, 200);
  assert.deepEqual((await bodyOf(res)).result, { intent_id: null, status: 'rejected', code: 'NONCE_REUSED', document_id: null, number: null, duplicate: false });
  assert.equal((await docState(b)).status, 'draft');
});

test('Y8 an intent from a revoked device, or from a deactivated user, is recorded as rejected and changes nothing', async () => {
  const id = await draftWaybill();
  const { deps } = make();
  const before = await ledger();
  const revoked = (await bodyOf(await handle(post('intent', await intentBody({ dev: D2, payload: { document_id: id } })), deps))).result;
  assert.equal(revoked.status, 'rejected'); assert.equal(revoked.code, 'DEVICE_REVOKED');
  const gone = (await bodyOf(await handle(post('intent', await intentBody({ dev: D3, payload: { document_id: id } })), deps))).result;
  assert.equal(gone.status, 'rejected'); assert.equal(gone.code, 'USER_DEACTIVATED');
  assert.equal(await ledger(), before + 2);
  assert.equal((await docState(id)).status, 'draft');
});

test('Y9 a deliver or cancel intent for a document that does not exist is recorded for the Owner, not lost and not a server error', async () => {
  const { deps } = make();
  const res = await handle(post('intent', await intentBody({ dev: D1, kind: 'waybill.cancel', payload: { document_id: GHOST, reason: 'x' } })), deps);
  assert.equal(res.status, 200);
  const r = (await bodyOf(res)).result;
  assert.ok(['attention', 'rejected'].includes(r.status)); assert.notEqual(r.code, null);
});

test('Y10 bad requests are 400 and the database is never asked: missing or wrong fields, bad ids, odd payloads, too big, wrong content type, not JSON', async () => {
  const lease = await leaseBody(D1); const intent = await intentBody({ dev: D1, payload: { document_id: GHOST } });
  const { deps, n } = make();
  const big = JSON.stringify({ document_id: GHOST, pad: 'x'.repeat(9000) });
  const bad: Array<[string, unknown, unknown]> = [
    ['lease no device', 'lease', { ...lease, device_id: undefined }], ['lease bad uuid', 'lease', { ...lease, device_id: 'abc' }], ['lease no signature', 'lease', { ...lease, signature: undefined }],
    ['lease no time', 'lease', { ...lease, signed_at: undefined }], ['lease float time', 'lease', { ...lease, signed_at: 1.5 }], ['lease string time', 'lease', { ...lease, signed_at: '5' }], ['lease zero time', 'lease', { ...lease, signed_at: 0 }],
    ['intent short nonce', 'intent', { ...intent, nonce: 'abc' }], ['intent bad key chars', 'intent', { ...intent, idempotency_key: 'bad key bad key' }], ['intent bad kind', 'intent', { ...intent, kind: 'Waybill Issue' }],
    ['intent time text', 'intent', { ...intent, client_time: 'yesterday' }], ['intent time no zone', 'intent', { ...intent, client_time: '2026-12-09T10:00:00' }], ['intent array payload', 'intent', { ...intent, payload_json: '[]' }],
    ['intent null payload', 'intent', { ...intent, payload_json: 'null' }], ['intent string payload', 'intent', { ...intent, payload_json: '"x"' }], ['intent broken payload', 'intent', { ...intent, payload_json: '{"a":' }],
    ['intent object payload field', 'intent', { ...intent, payload_json: { document_id: GHOST } }], ['intent payload too big', 'intent', { ...intent, payload_json: big }], ['array body', 'intent', []], ['text body', 'intent', 'not json'],
  ];
  for (const [name, route, b] of bad) assert.equal((await handle(post(route as string, b), deps)).status, 400, name);
  assert.equal((await handle(post('lease', lease, { type: 'text/plain' }), deps)).status, 400);
  assert.equal((await handle(post('lease', lease, { type: null }), deps)).status, 400);
  assert.equal(n.key + n.claims + n.apply, 0);
});

test('Y11 routes, methods and CORS: unknown path 404, GET 405, OPTIONS grants only the allowed origin', async () => {
  const { deps } = make();
  assert.equal((await handle(post('other', {}), deps)).status, 404);
  const g = await handle(post('lease', null, { method: 'GET' }), deps);
  assert.equal(g.status, 405); assert.equal(g.headers.get('allow'), 'POST, OPTIONS');
  const ok = await handle(post('lease', null, { method: 'OPTIONS', origin: config.allowedOrigin }), deps);
  assert.equal(ok.status, 204); assert.equal(ok.headers.get('access-control-allow-origin'), config.allowedOrigin);
  const no = await handle(post('lease', null, { method: 'OPTIONS', origin: 'https://evil.example' }), deps);
  assert.equal(no.headers.get('access-control-allow-origin'), null); assert.equal(no.headers.get('access-control-allow-methods'), null);
});

test('Y12 failures are mapped without detail: database down 502, an unknown device 401, invalid field 400, malformed answers 502; no payload, signature or key is logged', async () => {
  const body = await intentBody({ dev: D1, payload: { document_id: GHOST, secret_note: 'PAYLOAD-SECRET' } });
  const lease = await leaseBody(D1);
  const key = { publicKey: D1.spki, revoked: false };
  const fakeDb = (over: Partial<SyncDb>): SyncDb => ({ deviceKey: async () => key, leaseClaims: async () => ({}), applyIntent: async () => ({}), noteBadSignature: async () => {}, pull: async () => ({ cursor: '0', has_more: false, items: [], catalog_version: '0' }), catalogue: async () => ({ version: '0', items: [] }), ...over });
  const run = async (route: string, b: unknown, over: Partial<SyncDb>) => { const logs: string[] = []; const { deps } = make(fakeDb(over), logs); return { res: await handle(post(route, b), deps), logs }; };
  const claims = { revoked: false, device_id: D1.id, user_id: OWNER, issued_at: '2026-12-09T10:00:00+00:00', expires_at: '2026-12-16T10:00:00+00:00' };
  const cases: Array<[string, string, unknown, Partial<SyncDb>, number]> = [
    ['key lookup down', 'lease', lease, { deviceKey: async () => { throw new Error('connect ECONNREFUSED'); } }, 502],
    ['device vanished', 'intent', body, { applyIntent: async () => { throw new Error('DEVICE_UNKNOWN'); } }, 401],
    ['invalid nonce', 'intent', body, { applyIntent: async () => { throw new Error('NONCE_INVALID'); } }, 400],
    ['db crash', 'intent', body, { applyIntent: async () => { throw new Error('boom PAYLOAD-SECRET'); } }, 502],
    ['dependency pending', 'intent', body, { applyIntent: async () => { throw new Error('DEPENDENCY_PENDING'); } }, 409],
    ['odd status', 'intent', body, { applyIntent: async () => ({ status: 'weird' }) }, 502],
    ['no status', 'intent', body, { applyIntent: async () => ({}) }, 502],
    ['claims not boolean', 'lease', lease, { leaseClaims: async () => ({ ...claims, revoked: 'no' }) }, 502],
    ['claims no expiry', 'lease', lease, { leaseClaims: async () => ({ ...claims, expires_at: undefined }) }, 502],
    ['claims expiry before issue', 'lease', lease, { leaseClaims: async () => ({ ...claims, expires_at: '2026-12-01T10:00:00+00:00' }) }, 502],
    ['claims fine', 'lease', lease, { leaseClaims: async () => claims }, 200],
  ];
  for (const [name, route, b, over, status] of cases) {
    const { res, logs } = await run(route, b, over);
    assert.equal(res.status, status, name);
    if (status === 502) assert.deepEqual(await bodyOf(res), { error: 'try_again' }, name);
    for (const l of logs) assert.ok(!l.includes('PAYLOAD-SECRET') && !l.includes(D1.spki) && !l.includes((b as any).signature), `${name}: ${l}`);
  }
});

test('Y13 the lease signature checks: both public key formats and both base64 forms verify; garbage keys never verify; a lease cannot be forged by switching algorithm, editing, or using another key', async () => {
  const msg = 'hello\nworld';
  const sig = await sign(D1.priv, msg);
  const urlSafe = (s: string) => s.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  for (const k of [D1.spki, D1.raw, urlSafe(D1.spki), urlSafe(D1.raw)]) assert.equal(await verifySignature(k, msg, sig), true, k.slice(0, 12));
  for (const k of ['', 'AAAA', 'not base64!!', D1.spki.slice(0, 40), D4.spki]) assert.equal(await verifySignature(k, msg, sig), false, k.slice(0, 12));
  assert.equal(await verifySignature(D1.spki, `${msg}!`, sig), false);
  assert.equal(await importPublicKey('+-/_'), null);
  assert.equal(base64ToBytes('ab+c/d-e'), null);
  const token = await signer.sign({ a: 1 });
  const [h, p, s] = token.split('.') as [string, string, string];
  const json = (o: unknown) => bytesToBase64Url(enc.encode(JSON.stringify(o)));
  assert.deepEqual(await verifyLease(token, LEASE_PUB), { a: 1 });
  assert.equal(await verifyLease(`${h}.${json({ a: 2 })}.${s}`, LEASE_PUB), null);                         // edited claims
  assert.equal(await verifyLease(`${json({ alg: 'none', kid: 'lease-test-1' })}.${p}.`, LEASE_PUB), null);   // alg none
  assert.equal(await verifyLease(`${json({ alg: 'HS256', kid: 'lease-test-1' })}.${p}.${s}`, LEASE_PUB), null);
  assert.equal(await verifyLease(token, D1.spki), null);                                                    // another key
  const hs = json({ alg: 'HS256', kid: 'lease-test-1', typ: 'JWT' });
  assert.equal(await verifyLease(`${hs}.${p}.${await sign(leaseKeyPair.privateKey, `${hs}.${p}`)}`, LEASE_PUB), null);   // right key, signature valid, but the header names another algorithm
  assert.equal(await verifyLease(`${h}.${p}`, LEASE_PUB), null);
  assert.equal(await verifyLease('a.b.c.d', LEASE_PUB), null);
  assert.equal(await verifyLease(`${h}.${json([1])}.${await sign(leaseKeyPair.privateKey, `${h}.${json([1])}`)}`, LEASE_PUB), null);   // validly signed, but not an object
  await assert.rejects(() => createLeaseSigner('not a key', 'k1'), /lease signing key/);
  await assert.rejects(() => createLeaseSigner(D1.spki, 'k1'), /lease signing key/);
  await assert.rejects(() => createLeaseSigner(LEASE_PRIV, 'bad kid!'), /key id/);
});

test('Y16 a bad signature from a KNOWN device is noted once for the Owner (kind only), the answer stays the identical 401; unknown devices, malformed signatures and failed notes change nothing', async () => {
  const before = Number((await q("select count(*)::int as n from audit_log where action = 'SYNC_SIGNATURE_REJECTED'"))[0]!.n);
  const { deps, n } = make();
  const T = await newDevice(owner, 'Tamper phone');                                  // earlier tests already tripped the hourly limit for D1 to D4
  const good = await intentBody({ dev: T, payload: { document_id: GHOST }, kind: 'waybill.deliver' });
  const forged = { ...good, signature: (await intentBody({ dev: D1, payload: {} })).signature };
  const res = await handle(post('intent', forged), deps);
  assert.equal(res.status, 401); assert.equal(await res.text(), SAME_401);
  assert.equal(n.note, 1); assert.equal(n.apply, 0);
  const rows = await q("select actor, subject, after from audit_log where action = 'SYNC_SIGNATURE_REJECTED' order by id");
  assert.equal(rows.length, before + 1);
  assert.deepEqual([rows.at(-1)!.actor, rows.at(-1)!.subject, rows.at(-1)!.after], [OWNER, T.id, { kind: 'waybill.deliver', device_name: 'Tamper phone' }]);
  // The same device again within the hour: the call is made, the database keeps one row.
  await handle(post('intent', forged), deps);
  assert.equal(Number((await q("select count(*)::int as n from audit_log where action = 'SYNC_SIGNATURE_REJECTED'"))[0]!.n), before + 1);
  // A lease request with a bad signature is noted without a kind.
  const T2 = await newDevice(owner, 'Tamper phone 2');
  const lb = await leaseBody(T2); const l2 = await handle(post('lease', { ...lb, signature: (await leaseBody(D1)).signature }), deps);
  assert.equal(l2.status, 401); assert.equal(await l2.text(), SAME_401);
  assert.equal((await q("select after from audit_log where action = 'SYNC_SIGNATURE_REJECTED' and subject = $1", [T2.id]))[0]!.after.kind, null);
  // Unknown device and malformed signature: no note at all.
  const k = n.note;
  assert.equal((await handle(post('intent', { ...good, device_id: GHOST }), deps)).status, 401);
  assert.equal((await handle(post('intent', { ...good, signature: 'A'.repeat(85) }), deps)).status, 401);
  assert.equal(n.note, k);
  // If noting fails, the phone still gets the same 401 and the failure is logged as a bare code.
  const logs: string[] = [];
  const failing = make({ ...realDb, noteBadSignature: async () => { throw new Error('boom PAYLOAD-SECRET'); } }, logs);
  const r3 = await handle(post('intent', forged), failing.deps);
  assert.equal(r3.status, 401); assert.equal(await r3.text(), SAME_401);
  assert.ok(logs.some((x) => x.includes('"step":"note"')) && logs.every((x) => !x.includes('PAYLOAD-SECRET')));
});

test('Y17 the real database answers DEPENDENCY_PENDING and the handler turns it into 409 with nothing recorded; once the earlier action is applied the same request is accepted', async () => {
  const { deps } = make();
  const id = await draftWaybill();
  const first = await intentBody({ dev: D1, payload: { document_id: id }, ik: 'dep-first-0001' });
  const second = await intentBody({ dev: D1, kind: 'waybill.deliver', payload: { document_id: id, receiver_name: 'Kunle Bello', delivered_at: new Date().toISOString(), depends_on: 'dep-first-0001' }, ik: 'dep-second-0001' });
  const l0 = await ledger();
  const res = await handle(post('intent', second), deps);
  assert.equal(res.status, 409); assert.deepEqual(await bodyOf(res), { error: 'dependency_pending' });
  assert.equal(await ledger(), l0);
  assert.equal((await bodyOf(await handle(post('intent', first), deps))).result.status, 'applied');
  assert.equal(await ledger(), l0 + 1);
});

const pullBody = async (d: Dev, cursor: string | null = null, signedAt = Math.floor(clock / 1000)) =>
  ({ device_id: d.id, signed_at: signedAt, cursor, signature: await sign(d.priv, `hestrum-pull-v1\n${d.id}\n${signedAt}\n${cursor ?? ''}`) });          // the wire format, written out here, not imported

test('Y18 pull: a signed request returns the person\'s documents and a cursor; the cursor is signed too; retired devices and bad shapes get the documented answers', async () => {
  const { deps, n } = make();
  const id = await draftWaybill();
  await db.exec("update doc_changes set changed_at = changed_at - interval '1 minute'");
  const res = await handle(post('pull', await pullBody(D1)), deps);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store, max-age=0');
  const b = await bodyOf(res);
  assert.deepEqual(Object.keys(b).sort(), ['catalog_version', 'cursor', 'has_more', 'items', 'server_time', 'settings']);
  assert.ok(Array.isArray(b.items) && b.items.some((x: { id: string }) => x.id === id));
  assert.match(b.cursor, /^[0-9]{1,18}$/);
  // From that cursor there is nothing more.
  const next = await bodyOf(await handle(post('pull', await pullBody(D1, b.cursor)), deps));
  assert.deepEqual([next.items.length, next.has_more, next.cursor], [0, false, b.cursor]);
  // The cursor is part of what was signed: changing it after signing is a bad signature (same 401), and the database is not asked.
  const signedForZero = await pullBody(D1, '0');
  const moved = await handle(post('pull', { ...signedForZero, cursor: b.cursor }), deps);
  assert.equal(moved.status, 401); assert.equal(await moved.text(), SAME_401);
  const calls = n.pull;
  // A pull signed with a lease signature, or a lease signed with a pull signature, is refused: the version words differ.
  const asLease = await handle(post('pull', { ...(await pullBody(D1)), signature: (await leaseBody(D1)).signature }), deps);
  assert.equal(asLease.status, 401); assert.equal(await asLease.text(), SAME_401);
  assert.equal(n.pull, calls);
  // Stale time, unknown device, retired device, retired person: the identical 401.
  for (const body of [await pullBody(D1, null, Math.floor(clock / 1000) - 400), await pullBody(D1, null, Math.floor(clock / 1000) + 400), { ...(await pullBody(D1)), device_id: GHOST }]) {
    const r = await handle(post('pull', body), deps); assert.equal(r.status, 401); assert.equal(await r.text(), SAME_401);
  }
  const gone = await newDevice(owner, 'Retired pull phone'); await owner('select revoke_device($1)', [gone.id]);
  const rr = await handle(post('pull', await pullBody(gone)), deps); assert.equal(rr.status, 401); assert.equal(await rr.text(), SAME_401);
  // Shapes.
  for (const bad of [{ ...(await pullBody(D1)), cursor: 5 }, { ...(await pullBody(D1)), cursor: '' }, { ...(await pullBody(D1)), cursor: '-1' }, { ...(await pullBody(D1)), cursor: '1'.repeat(19) },
                     { ...(await pullBody(D1)), cursor: undefined }, { ...(await pullBody(D1)), signed_at: '1' }]) {
    const r = await handle(post('pull', bad), deps); assert.equal(r.status, 400, JSON.stringify(bad).slice(0, 80));
  }
  // Only POST.
  assert.equal((await handle(post('pull', {}, { method: 'GET' }), deps)).status, 405);
});

test('Y19 pull: a database fault is 502 try_again, an answer that is not a page is refused, and nothing leaks into the log', async () => {
  const logs: string[] = [];
  const boom = make({ ...realDb, pull: async () => { throw new Error('secret row text'); } }, logs);
  const r = await handle(post('pull', await pullBody(D1)), boom.deps);
  assert.equal(r.status, 502); assert.deepEqual(await bodyOf(r), { error: 'try_again' });
  assert.ok(logs.every((x) => !x.includes('secret row text')));
  for (const bad of [{ cursor: 5, has_more: false, items: [], catalog_version: '0' }, { cursor: '1', has_more: 'no', items: [], catalog_version: '0' }, { cursor: '1', has_more: false, items: {}, catalog_version: '0' }, { cursor: 'x', has_more: false, items: [], catalog_version: '0' }, { cursor: '1', has_more: false, items: [] }, { cursor: '1', has_more: false, items: [], catalog_version: 7 }, { cursor: '1', has_more: false, items: [], catalog_version: 'x' }]) {
    const m = make({ ...realDb, pull: async () => bad as never });
    assert.equal((await handle(post('pull', await pullBody(D1)), m.deps)).status, 502);
  }
});

const catBody = async (d: Dev, signedAt = Math.floor(clock / 1000)) => ({ device_id: d.id, signed_at: signedAt, signature: await sign(d.priv, `hestrum-catalogue-v1\n${d.id}\n${signedAt}`) });   // the wire format, written out here

test('Y20 catalogue: a signed request returns the version and the active items from the real database; the usual refusals apply; junk answers are refused', async () => {
  const { deps, n } = make();
  await owner("select save_catalog_item(null, '{\"name\":\"Cement 50kg\",\"unit\":\"bag\",\"default_price_kobo\":\"4500000\"}'::jsonb)");
  const res = await handle(post('catalogue', await catBody(D1)), deps);
  assert.equal(res.status, 200); assert.equal(res.headers.get('cache-control'), 'no-store, max-age=0');
  const b = await bodyOf(res);
  assert.deepEqual(Object.keys(b).sort(), ['items', 'version']);
  assert.match(b.version, /^[0-9]+$/);
  assert.deepEqual(b.items.map((i: { name: string; unit: string; default_price_kobo: string }) => [i.name, i.unit, i.default_price_kobo]), [['Cement 50kg', 'bag', '4500000']]);
  // Same refusals as a lease: wrong signature (a lease signature does not work), stale time, unknown device, retired device.
  const calls = n.catalogue;
  const asLease = await handle(post('catalogue', { ...(await catBody(D1)), signature: (await leaseBody(D1)).signature }), deps);
  assert.equal(asLease.status, 401); assert.equal(await asLease.text(), SAME_401);
  for (const body of [await catBody(D1, Math.floor(clock / 1000) - 400), { ...(await catBody(D1)), device_id: GHOST }]) {
    const r = await handle(post('catalogue', body), deps); assert.equal(r.status, 401); assert.equal(await r.text(), SAME_401);
  }
  const gone = await newDevice(owner, 'Retired catalogue phone'); await owner('select revoke_device($1)', [gone.id]);
  const rr = await handle(post('catalogue', await catBody(gone)), deps); assert.equal(rr.status, 401); assert.equal(await rr.text(), SAME_401);
  assert.equal(n.catalogue, calls + 1, 'a bad signature or stale time never reaches the database; the retired device (valid signature) does, and is refused there');
  assert.equal((await handle(post('catalogue', { ...(await catBody(D1)), signed_at: '1' }), deps)).status, 400);
  assert.equal((await handle(post('catalogue', {}, { method: 'GET' }), deps)).status, 405);
  // Junk answers and faults.
  const logs: string[] = [];
  for (const bad of [{ version: 5, items: [] }, { version: 'x', items: [] }, { version: '1', items: {} }, { items: [] }]) {
    const m = make({ ...realDb, catalogue: async () => bad as never }, logs);
    assert.equal((await handle(post('catalogue', await catBody(D1)), m.deps)).status, 502);
  }
  const boom = make({ ...realDb, catalogue: async () => { throw new Error('secret item text'); } }, logs);
  assert.equal((await handle(post('catalogue', await catBody(D1)), boom.deps)).status, 502);
  assert.ok(logs.every((x) => !x.includes('secret item text')));
});

test('Y14 the database adapter refuses answers that are not what the functions promise, and maps an unknown device to null', async () => {
  const fake = (rows: unknown): SqlClient => ({ query: async () => ({ rows: rows as Record<string, unknown>[] }) });
  const fail = (msg: string): SqlClient => ({ query: async () => { throw new Error(msg); } });
  await assert.rejects(() => createSyncDb(fake([])).deviceKey(D1.id), /SYNC_ANSWER_INVALID/);
  await assert.rejects(() => createSyncDb(fake([{ r: null }])).deviceKey(D1.id), /SYNC_ANSWER_INVALID/);
  await assert.rejects(() => createSyncDb(fake([{ r: { device_id: GHOST, public_key: 'k', revoked: false } }])).deviceKey(D1.id), /SYNC_ANSWER_INVALID/);
  await assert.rejects(() => createSyncDb(fake([{ r: { device_id: D1.id, public_key: '', revoked: false } }])).deviceKey(D1.id), /SYNC_ANSWER_INVALID/);
  await assert.rejects(() => createSyncDb(fake([{ r: { device_id: D1.id, public_key: 'k', revoked: 'no' } }])).deviceKey(D1.id), /SYNC_ANSWER_INVALID/);
  assert.equal(await createSyncDb(fail('DEVICE_UNKNOWN')).deviceKey(D1.id), null);
  await assert.rejects(() => createSyncDb(fail('connection lost')).deviceKey(D1.id), /connection lost/);
  await assert.rejects(() => createSyncDb(fake([{ r: { device_id: D1.id, revoked: false } }])).leaseClaims(D1.id), /SYNC_ANSWER_INVALID/);
  await assert.rejects(() => createSyncDb(fake([{ r: { device_id: D1.id, revoked: false, user_id: 'x', access: {}, subscription: {} } }])).leaseClaims(D1.id), /SYNC_ANSWER_INVALID/);
  await assert.rejects(() => createSyncDb(fake([{ r: { intent_id: 'x' } }])).applyIntent({ deviceId: D1.id, idempotencyKey: 'a'.repeat(8), nonce: 'b'.repeat(8), kind: 'waybill.issue', payload: {}, clientTime: new Date().toISOString() }), /SYNC_ANSWER_INVALID/);
  await assert.rejects(() => createSyncDb(fake([{ r: { cursor: 5, has_more: false, items: [], catalog_version: '0' } }])).pull(D1.id, null), /SYNC_ANSWER_INVALID/);
  await assert.rejects(() => createSyncDb(fake([{ r: { version: 5, items: [] } }])).catalogue(D1.id), /SYNC_ANSWER_INVALID/);
  await createSyncDb(fake([])).noteBadSignature(D1.id, null);                        // answers nothing, and never throws on an empty answer
  assert.deepEqual(await createSyncDb(fake([{ r: { device_id: D1.id, revoked: true, reason: 'DEVICE_REVOKED' } }])).leaseClaims(D1.id), { device_id: D1.id, revoked: true, reason: 'DEVICE_REVOKED' });
});

test('Y15 the key maker script produces a key pair that signs and verifies, and refuses a bad key id', async () => {
  const out = execFileSync('node', [new URL('../../../scripts/make-lease-key.mjs', import.meta.url).pathname, 'kid-x'], { encoding: 'utf8' });
  const v = Object.fromEntries(out.trim().split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  assert.deepEqual(Object.keys(v), ['LEASE_KEY_ID', 'LEASE_SIGNING_KEY', 'LEASE_PUBLIC_KEY']);
  assert.equal(v.LEASE_KEY_ID, 'kid-x');
  const s = await createLeaseSigner(v.LEASE_SIGNING_KEY!, v.LEASE_KEY_ID!);
  assert.deepEqual(await verifyLease(await s.sign({ ok: true }), v.LEASE_PUBLIC_KEY!, 'kid-x'), { ok: true });
  assert.notEqual(v.LEASE_SIGNING_KEY, v.LEASE_PUBLIC_KEY);
  assert.throws(() => execFileSync('node', [new URL('../../../scripts/make-lease-key.mjs', import.meta.url).pathname, 'bad id!'], { stdio: 'pipe' }));
});
