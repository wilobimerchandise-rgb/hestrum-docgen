// Offline sync contract (Playbook 10.6, 7.9, 12.6). The edge function is simulated by calling the two sync functions as the `sync_service` role.
// Expected values are literals or computed here in JavaScript.
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';

const OWNER = '00000000-0000-0000-0000-0000000000a1';
const STAFF = '00000000-0000-0000-0000-0000000000a2';
const DISP = '00000000-0000-0000-0000-0000000000a8';
const CLERK = '00000000-0000-0000-0000-0000000000a9';
const NOBODY = '00000000-0000-0000-0000-000000000099';
const GHOST = '11111111-1111-1111-1111-111111111111';
const db = new PGlite();
let passed = 0;

const nowSec = () => Math.floor(Date.now() / 1000);
const as = async (uid, role, fn, mfaAgeSec = 10) => {
  const claims = { aal: 'aal2', amr: [{ method: 'totp', timestamp: nowSec() - mfaAgeSec }] };
  await db.exec(`select set_config('app.uid', '${uid}', false)`);
  await db.exec(`select set_config('request.jwt.claims', '${JSON.stringify(claims)}', false)`);
  if (role) await db.exec(`set role ${role}`);
  try { return await fn(); } finally {
    if (role) await db.exec('reset role');
    await db.exec(`select set_config('app.uid', '', false)`);
    await db.exec(`select set_config('request.jwt.claims', '', false)`);
  }
};
const q = async (sql, params) => (await db.query(sql, params)).rows;
const t = async (name, fn) => { await fn(); passed++; console.log('ok  -', name); };
const who = (uid) => (sql, params, age) => as(uid, 'authenticated', () => q(sql, params), age);
const owner = who(OWNER); const staff = who(STAFF); const disp = who(DISP); const clerk = who(CLERK);
const anon = (sql, params) => as(NOBODY, 'anon', () => q(sql, params));
const svc = (sql, params) => as(NOBODY, 'sync_service', () => q(sql, params));
const setSub = (periodEnd) => db.exec(`delete from subscription; insert into subscription(plan, current_period_end) values ('annual', '${periodEnd}')`);
const lagosToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(new Date());
const today = lagosToday();
const addDays = (isoDate, n) => new Date(Date.parse(isoDate + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const key = () => crypto.randomBytes(65).toString('base64url');
const tok = () => crypto.randomBytes(12).toString('base64url');
const iso = (ms) => new Date(ms).toISOString();

await db.exec(`
  create schema auth;
  create table auth.users(id uuid primary key);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('app.uid', true), '')::uuid $$;
  create role anon nologin; create role authenticated nologin;
  grant usage on schema auth to anon, authenticated;
  grant execute on function auth.uid() to anon, authenticated;
  insert into auth.users(id) values ('${OWNER}'), ('${STAFF}'), ('${DISP}'), ('${CLERK}');
`);
for (const f of fs.readdirSync(new URL('../migrations/', import.meta.url)).sort()) {
  await db.exec(fs.readFileSync(new URL(`../migrations/${f}`, import.meta.url), 'utf8'));
}
await db.exec(`
  insert into commercial_config(trial_days, grace_days, reminder_days, price_notice_days) values (14, 7, '{30,7,1}', 30);
  insert into plan_prices(effective_from, annual_fee_kobo) values ('2000-01-01', 100000000);
  insert into profiles(user_id, full_name, role, role_id) values ('${OWNER}', 'Ngozi Eze', 'owner', (select id from roles where is_owner));
  insert into business_settings(business_name, address, registration_number, tin, phone, vat_enabled, vat_rate_bp, bank_name, account_name, account_number)
    values ('Hestrum Projects & Services Limited', '12 Example Road, Port Harcourt, Rivers State', 'RC 0000000', '00000000-0001', '+2348030000000', false, 750,
            'Example Bank Plc', 'Hestrum Projects & Services Limited', '0000000000');
`);
await setSub('2099-01-01T00:00:00Z');
const roleId = async (n) => (await q('select id from roles where name = $1', [n]))[0].id;
const mkRole = async (name, caps) => (await owner('select save_role(null, $1, $2::jsonb) as id', [name, JSON.stringify(caps.map((capability) => ({ capability })))]))[0].id;
const dispatcherRole = await mkRole('Dispatcher', ['waybill.issue', 'waybill.deliver']);
const clerkRole = await mkRole('Delivery clerk', ['waybill.deliver']);
for (const [uid, name, role] of [[STAFF, 'Chinedu Eze', await roleId('Staff')], [DISP, 'Femi Lawal', dispatcherRole], [CLERK, 'Kemi Adebayo', clerkRole]]) {
  await owner('select assign_role($1, $2, $3)', [uid, name, role]);
}

const K = (await owner('select create_customer($1, $2, null, $3) as id', ['Adaeze Okafor Ventures', '45 Sample Street, Port Harcourt', '0803 123 4567']))[0].id;
const mkDraft = async () => {
  const doc = { customer_id: K, delivery_date: addDays(today, 2), lines: [{ description: 'Cement 50kg', qty_milli: '10000', unit: 'bags' }] };
  // Made by a Staff member and submitted, which is the path a dispatcher without ownership of the draft must follow (issue_waybill rule).
  const id = (await staff('select save_waybill_draft(null, $1::jsonb) as r', [JSON.stringify(doc)]))[0].r.id;
  await staff('select submit_waybill($1)', [id]);
  return id;
};
const mkIssued = async () => { const id = await mkDraft(); await owner('select issue_waybill($1)', [id]); return id; };
const doc = async (id) => (await q('select * from documents where id = $1', [id]))[0];
const registerRaw = async (uid, name) => (await who(uid)('select register_device($1, $2) as id', [name, key()]))[0].id;
// Test helper: when a person already holds five live phones, the oldest is retired first (the five-device limit has its own test, N2).
const register = async (uid = DISP, name = 'Dispatcher phone') => {
  const live = await q('select id from devices where user_id = $1 and revoked_at is null order by registered_at, id', [uid]);
  if (live.length >= 5) await db.exec(`update devices set revoked_at = now(), revoked_by = '${OWNER}' where id = '${live[0].id}'`);
  return registerRaw(uid, name);
};
const sync = async (device, kind, payload, over = {}) => (await svc('select sync_apply_intent($1, $2, $3, $4, $5::jsonb, $6::timestamptz) as r',
  [device, 'k' in over ? over.k : tok(), 'n' in over ? over.n : tok(), kind, JSON.stringify(payload), 'at' in over ? over.at : iso(Date.now())]))[0].r;
const lease = async (device) => (await svc('select sync_lease_claims($1) as r', [device]))[0].r;
const counts = async () => (await q(`select (select count(*) from documents where doc_type = 'waybill')::int as d,
  (select coalesce(sum(last_value), 0) from document_counters where doc_type = 'waybill')::int as c,
  (select count(*) from audit_log)::int as au, (select count(*) from sync_intents)::int as i, (select count(*) from waybill_deliveries)::int as dl`))[0];

await t('N1 privileges: the service role runs two functions and reads no table; nobody else can run them; devices and intents are not writable directly', async () => {
  const dev = await register();
  for (const sql of ['select * from devices', 'select * from sync_intents', 'select * from documents', 'select * from profiles', 'select * from sync_resolutions',
    'select * from audit_log', "insert into sync_intents(device_id, user_id, idempotency_key, nonce, kind, payload, client_time, status) values (gen_random_uuid(), gen_random_uuid(), 'aaaaaaaa', 'bbbbbbbb', 'waybill.issue', '{}', now(), 'applied')",
    'select register_device($$x$$, $$y$$)', 'select issue_waybill(gen_random_uuid())', 'select list_sync_attention(1)', 'select sync_code($$A$$, $$B$$)']) {
    await assert.rejects(() => svc(sql), /permission denied/, sql);
  }
  for (const [who_, fn] of [['owner', owner], ['staff', staff], ['anon', anon]]) {
    await assert.rejects(() => fn('select sync_lease_claims($1)', [dev]), /permission denied/, who_);
    await assert.rejects(() => fn('select sync_apply_intent($1, $2, $3, $4, $5::jsonb, now())', [dev, 'aaaaaaaa', 'bbbbbbbb', 'waybill.issue', '{}']), /permission denied/, who_);
    await assert.rejects(() => fn('select sync_code($1, $2)', ['A', 'B']), /permission denied/, who_);
  }
  for (const sql of ['select register_device($$x$$, $$y$$)', 'select revoke_device(gen_random_uuid())', 'select list_devices()', 'select list_sync_attention(1)', 'select resolve_sync_intent(gen_random_uuid(), null)']) {
    await assert.rejects(() => anon(sql), /permission denied/, sql);
  }
  for (const sql of ["insert into devices(user_id, name, public_key) values (gen_random_uuid(), 'x', repeat($$a$$, 30))", "update devices set name = $$x$$", 'delete from devices',
    "insert into sync_intents(device_id, user_id, idempotency_key, nonce, kind, payload, client_time, status) values (gen_random_uuid(), gen_random_uuid(), 'aaaaaaaa', 'bbbbbbbb', 'waybill.issue', '{}', now(), 'applied')",
    "update sync_intents set status = $$applied$$", "insert into sync_resolutions(intent_id, resolved_by) values (gen_random_uuid(), gen_random_uuid())"]) {
    await assert.rejects(() => owner(sql), /permission denied/, sql);
  }
  // Row visibility: the Owner sees every device, a person only their own.
  const staffDev = await register(STAFF, 'Staff phone');
  assert.deepEqual((await staff('select id from devices')).map((r) => r.id), [staffDev]);
  assert.equal((await owner('select id from devices')).length, 2);
  assert.equal((await q("select has_table_privilege('authenticated', 'devices', 'select') as s, has_column_privilege('authenticated', 'devices', 'public_key', 'select') as k"))[0].s, true);
});

await t('N2 register: fresh MFA, valid name and key, one key one device, five live devices at most, not in read-only mode', async () => {
  const k1 = key();
  await assert.rejects(() => disp('select register_device($1, $2)', ['Phone', k1], 600), /MFA_REQUIRED/);
  await assert.rejects(() => disp('select register_device($1, $2)', ['  ', k1]), /DEVICE_NAME_REQUIRED/);
  await assert.rejects(() => disp('select register_device($1, $2)', [null, k1]), /DEVICE_NAME_REQUIRED/);
  await assert.rejects(() => disp('select register_device($1, $2)', ['x'.repeat(101), k1]), /DEVICE_NAME_TOO_LONG/);
  for (const bad of [null, '', 'short', 'has space in it which is long enough', 'x'.repeat(2001), 'abc!@#$%^&*()_+abc!@#$%^&*()']) {
    await assert.rejects(() => disp('select register_device($1, $2)', ['Phone', bad]), /PUBLIC_KEY_INVALID/, String(bad));
  }
  const before = (await q('select count(*)::int as n from devices'))[0].n;
  const id = (await disp('select register_device($1, $2) as id', [' Femi phone ', k1]))[0].id;
  const row = (await q('select * from devices where id = $1', [id]))[0];
  assert.deepEqual([row.user_id, row.name, row.public_key, row.revoked_at, row.last_seen_at], [DISP, 'Femi phone', k1, null, null]);
  assert.equal((await q("select count(*)::int as n from audit_log where action = 'DEVICE_REGISTERED' and subject = $1", [id]))[0].n, 1);
  await assert.rejects(() => staff('select register_device($1, $2)', ['Other', k1]), /PUBLIC_KEY_IN_USE/);
  await assert.rejects(() => disp('select register_device($1, $2)', ['Again', k1]), /PUBLIC_KEY_IN_USE/);
  // Five live devices at most; a revoked one frees a place.
  const have = (await q('select count(*)::int as n from devices where user_id = $1 and revoked_at is null', [DISP]))[0].n;
  const made = [];
  for (let k = have; k < 5; k++) made.push(await registerRaw(DISP, `Phone ${k}`));
  await assert.rejects(() => registerRaw(DISP, 'Sixth'), /TOO_MANY_DEVICES/);
  await disp('select revoke_device($1)', [made[0]]);
  assert.ok(await registerRaw(DISP, 'Replacement'));
  assert.equal((await q('select count(*)::int as n from devices'))[0].n, before + 1 + made.length + 1);
  // A deactivated person cannot register; read-only mode blocks registration.
  const gone = '00000000-0000-0000-0000-0000000000b1';
  await db.exec(`insert into auth.users(id) values ('${gone}')`);
  await owner('select assign_role($1, $2, $3)', [gone, 'Left Company', await roleId('Staff')]);
  await owner('select deactivate_user($1)', [gone]);
  await assert.rejects(() => who(gone)('select register_device($1, $2)', ['Phone', key()]), /CAPABILITY_DENIED/);
  await setSub(new Date(Date.now() - 864e5).toISOString());
  await assert.rejects(() => staff('select register_device($1, $2)', ['Phone', key()]), /ACCESS_/);
  await setSub('2099-01-01T00:00:00Z');
});

await t('N3 revoke and list: Owner revokes any device, a person only their own; works in read-only mode; revoked is final; rows cannot be edited or deleted', async () => {
  const dd = await register(DISP, 'To revoke'); const ss = await register(STAFF, 'Staff to revoke');
  await assert.rejects(() => staff('select revoke_device($1)', [dd]), /DEVICE_NOT_FOUND/);
  await assert.rejects(() => staff('select revoke_device($1)', [GHOST]), /DEVICE_NOT_FOUND/);
  await assert.rejects(() => anon('select revoke_device($1)', [dd]), /permission denied/);
  await staff('select revoke_device($1)', [ss]);
  const r1 = (await q('select revoked_at, revoked_by from devices where id = $1', [ss]))[0];
  assert.equal(r1.revoked_by, STAFF); assert.ok(r1.revoked_at);
  await assert.rejects(() => staff('select revoke_device($1)', [ss]), /DEVICE_ALREADY_REVOKED/);
  await setSub(new Date(Date.now() - 864e5).toISOString());
  await owner('select revoke_device($1)', [dd]);                                                                   // a security action: allowed when the subscription lapsed
  await setSub('2099-01-01T00:00:00Z');
  assert.equal((await q('select revoked_by from devices where id = $1', [dd]))[0].revoked_by, OWNER);
  assert.equal((await q("select count(*)::int as n from audit_log where action = 'DEVICE_REVOKED' and subject in ($1, $2)", [dd, ss]))[0].n, 2);
  await assert.rejects(() => db.exec(`update devices set revoked_at = null, revoked_by = null where id = '${dd}'`), /INSERT_ONLY_TABLE/);
  await assert.rejects(() => db.exec(`update devices set name = 'Renamed' where id = '${dd}'`), /INSERT_ONLY_TABLE/);
  await assert.rejects(() => db.exec(`delete from devices where id = '${dd}'`), /INSERT_ONLY_TABLE/);
  await assert.rejects(() => db.exec('truncate devices cascade'), /INSERT_ONLY_TABLE/);
  const live = await register(STAFF, 'Staff live');
  await assert.rejects(() => db.exec(`update devices set name = 'Edited' where id = '${live}'`), /INSERT_ONLY_TABLE/);
  await db.exec(`update devices set last_seen_at = now() where id = '${live}'`);                                   // only last_seen_at may change on a live device
  const ownList = await owner('select list_devices() as l');
  const staffList = await staff('select list_devices() as l');
  assert.ok(ownList[0].l.some((d) => d.device_id === dd) && ownList[0].l.some((d) => d.user_name === 'Femi Lawal'));
  assert.ok(staffList[0].l.length > 0 && staffList[0].l.every((d) => d.user_id === STAFF));
  assert.ok(!JSON.stringify(ownList[0].l).includes('public_key'));
});

await t('N4 lease claims: capability snapshot, subscription dates, expiry from the setting; revoked device and deactivated user get a wipe signal', async () => {
  const dev = await register(DISP, 'Lease phone');
  const l = await lease(dev);
  assert.equal(l.revoked, false);
  assert.equal(l.user_id, DISP);
  assert.equal(l.access.owner, false);
  assert.equal(l.access.role.name, 'Dispatcher');
  assert.deepEqual(l.access.role.capabilities.map((c) => c.capability ?? c).sort(), ['waybill.deliver', 'waybill.issue']);
  assert.equal(l.max_offline_days, 7);
  assert.equal(Date.parse(l.expires_at) - Date.parse(l.issued_at), 7 * 864e5);
  assert.equal(l.subscription.plan, 'annual');
  assert.equal(Date.parse(l.subscription.current_period_end), Date.parse('2099-01-01T00:00:00Z'));
  assert.equal(Date.parse(l.subscription.grace_end), Date.parse('2099-01-01T00:00:00Z') + 7 * 864e5);
  assert.ok((await q('select last_seen_at from devices where id = $1', [dev]))[0].last_seen_at);
  await db.exec('update commercial_config set offline_lease_days = 3');
  const l3 = await lease(dev);
  assert.equal(Date.parse(l3.expires_at) - Date.parse(l3.issued_at), 3 * 864e5);
  await assert.rejects(() => db.exec('update commercial_config set offline_lease_days = 0'), /check/);
  await assert.rejects(() => db.exec('update commercial_config set offline_lease_days = 31'), /check/);
  await db.exec('update commercial_config set offline_lease_days = 7');
  // The Owner's lease lists every capability code.
  const ownerDev = await register(OWNER, 'Owner phone');
  const lo = await lease(ownerDev);
  assert.equal(lo.access.owner, true);
  assert.equal(lo.access.capabilities.length, (await q('select count(*)::int as n from capabilities'))[0].n);
  // Role change shows up in the next lease.
  await owner('select assign_role($1, $2, $3)', [DISP, 'Femi Lawal', clerkRole]);
  assert.deepEqual((await lease(dev)).access.role.capabilities.map((c) => c.capability ?? c), ['waybill.deliver']);
  await owner('select assign_role($1, $2, $3)', [DISP, 'Femi Lawal', dispatcherRole]);
  // Revoked and deactivated.
  const dev2 = await register(STAFF, 'Staff lease phone');
  await staff('select revoke_device($1)', [dev2]);
  assert.deepEqual(await lease(dev2), { revoked: true, reason: 'DEVICE_REVOKED', device_id: dev2 });
  const gone = '00000000-0000-0000-0000-0000000000b2';
  await db.exec(`insert into auth.users(id) values ('${gone}')`);
  await owner('select assign_role($1, $2, $3)', [gone, 'Soon Gone', await roleId('Staff')]);
  const dev3 = await register(gone, 'Gone phone');
  await owner('select deactivate_user($1)', [gone]);
  assert.deepEqual(await lease(dev3), { revoked: true, reason: 'USER_DEACTIVATED', device_id: dev3 });
  await assert.rejects(() => lease(GHOST), /DEVICE_UNKNOWN/);
});

await t('N5 apply: issue, deliver and cancel run as the real user; the number comes from the server; offline delivery is labelled; the identity is restored afterwards', async () => {
  const dev = await register(DISP, 'Apply phone');
  const d1 = await mkDraft();
  const before = await counts();
  const r = await sync(dev, 'waybill.issue', { document_id: d1 });
  assert.equal(r.status, 'applied', JSON.stringify(r)); assert.equal(r.code, null); assert.equal(r.duplicate, false); assert.equal(r.document_id, d1);
  assert.match(r.number, /^[A-Z]+-\d{4}-\d{4}$/);
  const dd = await doc(d1);
  assert.equal(dd.status, 'issued'); assert.equal(dd.number, r.number);
  assert.equal(dd.issued_by, DISP);                                                                                  // acted as Femi, not as the service role
  const after = await counts();
  assert.equal(after.c, before.c + 1); assert.equal(after.i, before.i + 1);
  const au = (await q("select actor from audit_log where subject = $1 and action like 'ISSUE%' order by id desc limit 1", [d1]));
  assert.equal(au[0].actor, DISP);
  // Deliver offline: the device's claimed time is kept, the label is set.
  const claimed = iso(dd.issued_at.getTime());
  const dl = await sync(dev, 'waybill.deliver', { document_id: d1, receiver_name: ' Ngozi Eze ', receiver_phone: '0903 123 4567', delivered_at: claimed });
  assert.equal(dl.status, 'applied'); assert.equal(dl.number, r.number);
  const rec = (await q('select * from waybill_deliveries where document_id = $1', [d1]))[0];
  assert.deepEqual([rec.receiver_name, rec.receiver_phone, rec.delivered_at.toISOString(), rec.recorded_by, rec.recorded_offline], ['Ngozi Eze', '+2349031234567', claimed, DISP, true]);
  assert.equal((await doc(d1)).status, 'delivered');
  // The same action online is not labelled offline.
  const d2 = await mkIssued();
  await disp('select mark_waybill_delivered($1, $2, null, now())', [d2, 'Online Receiver']);
  assert.equal((await q('select recorded_offline from waybill_deliveries where document_id = $1', [d2]))[0].recorded_offline, false);
  // Cancel by the Owner's device.
  const ownerDev = await register(OWNER, 'Owner apply phone');
  const d3 = await mkIssued();
  const c = await sync(ownerDev, 'waybill.cancel', { document_id: d3, reason: 'Wrong customer' });
  assert.equal(c.status, 'applied');
  assert.equal((await doc(d3)).status, 'cancelled');
  // After every call the session identity is back to what it was.
  assert.equal((await q("select coalesce(current_setting('app.uid', true), '') as u, coalesce(current_setting('app.recorded_offline', true), '') as o"))[0].o, '');
  assert.equal((await q("select current_setting('app.uid', true) as u"))[0].u === '' || (await q("select current_setting('app.uid', true) as u"))[0].u === null, true);
  assert.equal((await q('select verify_snapshot_chain() as ok'))[0].ok, true);
});

await t('N6 replay and retry: the same intent never runs twice; changed payloads and reused nonces are refused; the stored answer is returned', async () => {
  const dev = await register(DISP, 'Replay phone');
  const d = await mkDraft(); const d2 = await mkDraft();
  const k = tok(); const n = tok();
  const otherDev = await register(DISP, 'Replay phone 2');
  const first = await sync(dev, 'waybill.issue', { document_id: d }, { k, n });
  const before = await counts();
  const again = await sync(dev, 'waybill.issue', { document_id: d }, { k, n });
  assert.equal(again.duplicate, true); assert.equal(again.status, 'applied'); assert.equal(again.number, first.number); assert.equal(again.intent_id, first.intent_id);
  const sameKeyNewNonce = await sync(dev, 'waybill.issue', { document_id: d }, { k, n: tok() });
  assert.equal(sameKeyNewNonce.duplicate, true); assert.equal(sameKeyNewNonce.number, first.number);
  const fromOtherDevice = await sync(otherDev, 'waybill.issue', { document_id: d }, { k, n: tok() });          // same person, same key from a second phone
  assert.equal(fromOtherDevice.duplicate, true); assert.equal(fromOtherDevice.number, first.number);
  assert.deepEqual(await counts(), before);                                                                         // no new number, no new row, no new audit
  const mismatchKey = await sync(dev, 'waybill.issue', { document_id: d2 }, { k, n: tok() });
  assert.deepEqual([mismatchKey.status, mismatchKey.code], ['rejected', 'IDEMPOTENCY_MISMATCH']);
  const mismatchNonce = await sync(dev, 'waybill.issue', { document_id: d2 }, { k: tok(), n });
  assert.deepEqual([mismatchNonce.status, mismatchNonce.code], ['rejected', 'NONCE_REUSED']);
  const sameNonceChangedPayload = await sync(dev, 'waybill.issue', { document_id: d2 }, { k, n });
  assert.deepEqual([sameNonceChangedPayload.status, sameNonceChangedPayload.code], ['rejected', 'NONCE_REUSED']);
  assert.equal((await doc(d2)).status, 'pending_approval');
  assert.deepEqual(await counts(), before);
  // A refused intent is also stored once and answered the same way on retry.
  const k2 = tok(); const n2 = tok();
  const badBody = { document_id: d2, receiver_name: 'X', delivered_at: iso(Date.now()) };                          // a retry sends the identical body
  const bad = await sync(dev, 'waybill.deliver', badBody, { k: k2, n: n2 });
  assert.equal(bad.status, 'attention'); assert.equal(bad.code, 'STATUS_NOT_DELIVERABLE');
  const badAgain = await sync(dev, 'waybill.deliver', badBody, { k: k2, n: n2 });
  assert.equal(badAgain.duplicate, true); assert.equal(badAgain.code, 'STATUS_NOT_DELIVERABLE'); assert.equal(badAgain.intent_id, bad.intent_id);
  assert.equal((await q('select count(*)::int as n from sync_intents where idempotency_key = $1', [k2]))[0].n, 1);
  await assert.rejects(() => db.exec(`update sync_intents set status = 'applied'`), /INSERT_ONLY_TABLE/);
  await assert.rejects(() => db.exec('delete from sync_intents'), /INSERT_ONLY_TABLE/);
  await assert.rejects(() => db.exec('truncate sync_intents cascade'), /INSERT_ONLY_TABLE/);
});

await t('N7 refusals: revoked device, deactivated user, removed capability, lapsed subscription; each outcome is stored and nothing partial is left behind', async () => {
  // Revoked device.
  const rdev = await register(DISP, 'Revoked soon');
  const d1 = await mkDraft();
  await disp('select revoke_device($1)', [rdev]);
  let before = await counts();
  let r = await sync(rdev, 'waybill.issue', { document_id: d1 });
  assert.deepEqual([r.status, r.code, r.number], ['rejected', 'DEVICE_REVOKED', null]);
  assert.equal((await doc(d1)).status, 'pending_approval');
  assert.equal((await counts()).c, before.c);
  // Deactivated user: work is kept for the Owner, not applied.
  const gone = '00000000-0000-0000-0000-0000000000b3';
  await db.exec(`insert into auth.users(id) values ('${gone}')`);
  await owner('select assign_role($1, $2, $3)', [gone, 'Left Dispatcher', dispatcherRole]);
  const gdev = await register(gone, 'Left phone');
  await owner('select deactivate_user($1)', [gone]);
  r = await sync(gdev, 'waybill.issue', { document_id: d1 });
  assert.deepEqual([r.status, r.code], ['rejected', 'USER_DEACTIVATED']);
  assert.equal((await doc(d1)).status, 'pending_approval');
  const held = (await owner('select list_sync_attention(100) as l'))[0].l;
  assert.ok(held.some((x) => x.user_id === gone && x.code === 'USER_DEACTIVATED' && x.document_id === d1));
  // Capability removed after the lease was signed.
  const cdev = await register(CLERK, 'Clerk phone');
  r = await sync(cdev, 'waybill.issue', { document_id: d1 });                                                       // a delivery clerk holds no waybill.issue
  assert.deepEqual([r.status, r.code], ['rejected', 'CAPABILITY_REVOKED']);
  assert.equal((await doc(d1)).status, 'pending_approval');
  await owner('select assign_role($1, $2, $3)', [CLERK, 'Kemi Adebayo', await roleId('Staff')]);
  const dd = await mkIssued();
  r = await sync(cdev, 'waybill.deliver', { document_id: dd, receiver_name: 'X', delivered_at: iso(Date.now()) });  // the clerk role was swapped away
  assert.deepEqual([r.status, r.code], ['rejected', 'CAPABILITY_REVOKED']);
  assert.equal((await doc(dd)).status, 'issued');
  await owner('select assign_role($1, $2, $3)', [CLERK, 'Kemi Adebayo', clerkRole]);
  // Subscription lapsed: the action is held for attention, not applied.
  const ddev = await register(DISP, 'Lapse phone');
  await setSub(new Date(Date.now() - 864e5).toISOString());
  before = await counts();
  r = await sync(ddev, 'waybill.issue', { document_id: d1 });
  assert.equal(r.status, 'attention'); assert.match(r.code, /^ACCESS_/);
  assert.equal((await doc(d1)).status, 'pending_approval');
  assert.equal((await counts()).c, before.c);
  await setSub('2099-01-01T00:00:00Z');
  // Once access is back, a new intent for the same document goes through.
  r = await sync(ddev, 'waybill.issue', { document_id: d1 });
  assert.equal(r.status, 'applied');
});

await t('N8 business conflicts become Needs attention with a clear code; nothing is half-applied and no number is consumed', async () => {
  const dev = await register(DISP, 'Conflict phone');
  const d = await mkIssued();
  const issuedAt = (await doc(d)).issued_at;
  const ms = issuedAt instanceof Date ? issuedAt.getTime() : Date.parse(issuedAt);
  const before = await counts();
  const cases = [
    [{ document_id: d, receiver_name: 'X', delivered_at: iso(ms - 3600e3) }, 'DELIVERED_BEFORE_ISSUE'],
    [{ document_id: d, receiver_name: ' ', delivered_at: iso(Date.now()) }, 'RECEIVER_NAME_REQUIRED'],
    [{ document_id: d, receiver_name: 'X', receiver_phone: '0123456789', delivered_at: iso(Date.now()) }, 'CUSTOMER_PHONE_INVALID'],
    [{ document_id: d, receiver_name: 'X' }, 'DELIVERED_AT_REQUIRED'],
    [{ document_id: d, receiver_name: 'X', delivered_at: 'not a time' }, 'PAYLOAD_INVALID'],
    [{ document_id: GHOST, receiver_name: 'X', delivered_at: iso(Date.now()) }, 'DOCUMENT_NOT_FOUND'],
    [{ document_id: 'not-a-uuid', receiver_name: 'X', delivered_at: iso(Date.now()) }, 'PAYLOAD_INVALID'],
    [{ receiver_name: 'X', delivered_at: iso(Date.now()) }, 'PAYLOAD_INVALID'],
  ];
  for (const [payload, code] of cases) {
    const r = await sync(dev, 'waybill.deliver', payload);
    assert.deepEqual([r.status, r.code, r.number], ['attention', code, null], code);
  }
  const noSuch = await sync(dev, 'waybill.issue', { document_id: GHOST });
  assert.deepEqual([noSuch.status, noSuch.code, noSuch.document_id], ['attention', 'DOCUMENT_NOT_FOUND', null]);   // an unknown document id is not stored as a reference
  const after = await counts();
  assert.equal(after.c, before.c); assert.equal(after.d, before.d); assert.equal(after.dl, before.dl);
  assert.equal((await doc(d)).status, 'issued');
  assert.equal(after.i, before.i + cases.length + 1);
  // Delivered once; a second delivery from another phone is ignored, not an error.
  const ok = await sync(dev, 'waybill.deliver', { document_id: d, receiver_name: 'First Receiver', delivered_at: iso(Date.now()) });
  assert.equal(ok.status, 'applied');
  const dev2 = await register(CLERK, 'Second phone');
  const dup = await sync(dev2, 'waybill.deliver', { document_id: d, receiver_name: 'Second Receiver', delivered_at: iso(Date.now()) });
  assert.deepEqual([dup.status, dup.code], ['ignored', 'DUPLICATE']);
  assert.equal((await q('select receiver_name from waybill_deliveries where document_id = $1', [d]))[0].receiver_name, 'First Receiver');
  // Cancelling a delivered waybill, and issuing an issued one, are held for attention.
  const ownerDev = await register(OWNER, 'Owner conflict phone');
  const c = await sync(ownerDev, 'waybill.cancel', { document_id: d, reason: 'Too late' });
  assert.deepEqual([c.status, c.code], ['attention', 'WAYBILL_DELIVERED']);
  const cBefore = (await counts()).c;
  const i2 = await sync(dev, 'waybill.issue', { document_id: d });                                                 // issuing twice (new key) returns the same number, consumes nothing
  assert.equal(i2.status, 'applied'); assert.equal(i2.number, (await doc(d)).number); assert.equal((await counts()).c, cBefore);
  const cancelledDoc = await mkIssued(); await owner('select cancel_waybill($1, $2)', [cancelledDoc, 'Test']);
  const i3 = await sync(dev, 'waybill.issue', { document_id: cancelledDoc });
  assert.deepEqual([i3.status, i3.code], ['attention', 'STATUS_NOT_ISSUABLE']);
  const noReason = await sync(ownerDev, 'waybill.cancel', { document_id: await mkIssued() });
  assert.deepEqual([noReason.status, noReason.code], ['attention', 'REASON_REQUIRED']);
  // The audit trail has no entry for anything that was refused.
  assert.equal((await q("select count(*)::int as n from audit_log where action = 'DELIVER_WAYBILL' and subject = $1", [d]))[0].n, 1);
});

await t('N9 device clock: 5 minutes ahead is tolerated, further ahead is held; older than the lease plus one day is refused', async () => {
  const dev = await register(DISP, 'Clock phone');
  const mk = async () => ({ document_id: await mkDraft() });
  let r = await sync(dev, 'waybill.issue', await mk(), { at: iso(Date.now() + 4 * 60e3) });
  assert.equal(r.status, 'applied');
  const d2 = await mk();
  r = await sync(dev, 'waybill.issue', d2, { at: iso(Date.now() + 6 * 60e3) });
  assert.deepEqual([r.status, r.code], ['attention', 'CLOCK_AHEAD']);
  assert.equal((await doc(d2.document_id)).status, 'pending_approval');
  r = await sync(dev, 'waybill.issue', d2, { at: iso(Date.now() - 8 * 864e5 + 60e3) });                           // inside lease + 1 day
  assert.equal(r.status, 'applied');
  const d3 = await mk();
  r = await sync(dev, 'waybill.issue', d3, { at: iso(Date.now() - 8 * 864e5 - 60e3) });
  assert.deepEqual([r.status, r.code], ['rejected', 'LEASE_EXPIRED']);
  assert.equal((await doc(d3.document_id)).status, 'pending_approval');
  await db.exec('update commercial_config set offline_lease_days = 1');
  r = await sync(dev, 'waybill.issue', d3, { at: iso(Date.now() - 3 * 864e5) });
  assert.deepEqual([r.status, r.code], ['rejected', 'LEASE_EXPIRED']);
  r = await sync(dev, 'waybill.issue', d3, { at: iso(Date.now() - 1.5 * 864e5) });
  assert.equal(r.status, 'applied');
  await db.exec('update commercial_config set offline_lease_days = 7');
});

await t('N10 input validation: unknown device, kind, key, nonce, payload and time are refused before anything is stored', async () => {
  const dev = await register(DISP, 'Input phone');
  const d = await mkDraft();
  const before = await counts();
  const call = (over) => sync(over.dev ?? dev, 'kind' in over ? over.kind : 'waybill.issue', over.payload ?? { document_id: d }, over);
  await assert.rejects(() => call({ dev: GHOST }), /DEVICE_UNKNOWN/);
  await assert.rejects(() => call({ kind: 'invoice.issue' }), /KIND_INVALID/);
  await assert.rejects(() => call({ kind: null }), /KIND_INVALID/);
  await assert.rejects(() => call({ k: 'short' }), /IDEMPOTENCY_KEY_INVALID/);
  await assert.rejects(() => call({ k: null }), /IDEMPOTENCY_KEY_INVALID/);
  await assert.rejects(() => call({ k: 'has space in it' }), /IDEMPOTENCY_KEY_INVALID/);
  await assert.rejects(() => call({ n: 'short' }), /NONCE_INVALID/);
  await assert.rejects(() => call({ n: null }), /NONCE_INVALID/);
  await assert.rejects(() => call({ payload: [] }), /PAYLOAD_INVALID/);
  await assert.rejects(() => call({ at: null }), /CLIENT_TIME_REQUIRED/);
  await assert.rejects(() => svc('select sync_apply_intent($1, $2, $3, $4, null, now())', [dev, tok(), tok(), 'waybill.issue']), /PAYLOAD_INVALID/);
  assert.deepEqual(await counts(), before);
});

await t('N11 Needs attention: refused items listed for the person (Owner sees all), resolved once, never deleted; applied items are not listed', async () => {
  const dev = await register(DISP, 'Attention phone');
  const dev2 = await register(CLERK, 'Attention phone 2');
  const d = await mkDraft();
  const bad = await sync(dev, 'waybill.deliver', { document_id: d, receiver_name: 'X', delivered_at: iso(Date.now()) });          // draft: not deliverable
  const bad2 = await sync(dev2, 'waybill.issue', { document_id: d });                                                              // clerk: no capability
  const good = await sync(dev, 'waybill.issue', { document_id: d });
  assert.equal(good.status, 'applied');
  const mine = (await disp('select list_sync_attention(100) as l'))[0].l;
  assert.ok(mine.some((x) => x.id === bad.intent_id) && !mine.some((x) => x.id === bad2.intent_id) && !mine.some((x) => x.id === good.intent_id));
  assert.ok(mine.every((x) => x.user_id === DISP));
  const all = (await owner('select list_sync_attention(100) as l'))[0].l;
  assert.ok(all.some((x) => x.id === bad.intent_id) && all.some((x) => x.id === bad2.intent_id));
  assert.deepEqual(all.map((x) => x.received_at), [...all.map((x) => x.received_at)].sort());                                      // oldest first
  assert.equal((await owner('select list_sync_attention(1) as l'))[0].l.length, 1);
  for (const bad_ of [0, -1, 501, null]) await assert.rejects(() => owner('select list_sync_attention($1)', [bad_]), /LIMIT_INVALID/);
  await assert.rejects(() => anon('select list_sync_attention(10)'), /permission denied/);
  // Resolve.
  await assert.rejects(() => staff('select resolve_sync_intent($1, null)', [bad.intent_id]), /INTENT_NOT_FOUND/);
  await assert.rejects(() => disp('select resolve_sync_intent($1, null)', [bad2.intent_id]), /INTENT_NOT_FOUND/);
  await assert.rejects(() => disp('select resolve_sync_intent($1, null)', [GHOST]), /INTENT_NOT_FOUND/);
  await assert.rejects(() => disp('select resolve_sync_intent($1, null)', [good.intent_id]), /INTENT_NOT_OPEN/);
  await assert.rejects(() => disp('select resolve_sync_intent($1, $2)', [bad.intent_id, 'x'.repeat(301)]), /NOTE_TOO_LONG/);
  await disp('select resolve_sync_intent($1, $2)', [bad.intent_id, '  Delivered after issue  ']);
  const res = (await q('select * from sync_resolutions where intent_id = $1', [bad.intent_id]))[0];
  assert.deepEqual([res.resolved_by, res.note], [DISP, 'Delivered after issue']);
  await assert.rejects(() => disp('select resolve_sync_intent($1, null)', [bad.intent_id]), /INTENT_ALREADY_RESOLVED/);
  assert.ok(!(await disp('select list_sync_attention(100) as l'))[0].l.some((x) => x.id === bad.intent_id));
  assert.ok(!(await owner('select list_sync_attention(100) as l'))[0].l.some((x) => x.id === bad.intent_id));
  assert.equal((await q('select count(*)::int as n from sync_intents where id = $1', [bad.intent_id]))[0].n, 1);               // the ledger row stays
  await owner('select resolve_sync_intent($1, null)', [bad2.intent_id]);                                                           // the Owner may resolve anyone's
  await assert.rejects(() => db.exec(`update sync_resolutions set note = 'x'`), /INSERT_ONLY_TABLE/);
  await assert.rejects(() => db.exec('delete from sync_resolutions'), /INSERT_ONLY_TABLE/);
});

await t('N12 each persons intents are applied in arrival order, so numbers follow the order the server received them', async () => {
  const dev = await register(DISP, 'Order phone');
  const a = await mkDraft(); const b = await mkDraft();
  const ra = await sync(dev, 'waybill.issue', { document_id: a });
  const rb = await sync(dev, 'waybill.issue', { document_id: b });
  const na = Number(ra.number.split('-').pop()); const nb = Number(rb.number.split('-').pop());
  assert.equal(nb, na + 1);                                                                                           // arrival order is number order
  const rows = await q('select id, received_at from sync_intents where id in ($1, $2) order by received_at, id', [ra.intent_id, rb.intent_id]);
  assert.deepEqual(rows.map((x) => x.id), [ra.intent_id, rb.intent_id]);
  assert.equal((await q('select verify_snapshot_chain() as ok'))[0].ok, true);
});

console.log(`\n${passed} sync test groups passed`);
