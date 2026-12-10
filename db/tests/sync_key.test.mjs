// The device key function (migration 0023): only the sync service can read a device's public key, and reading it changes nothing.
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



const KEY_A = 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEexamplekeyAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const dev = (await owner('select register_device($1, $2) as id', ['Ngozi phone', KEY_A]))[0].id;
const lastSeen = async () => (await q('select last_seen_at from devices where id = $1', [dev]))[0].last_seen_at;

await t('K1 only the sync service can call it; visitors, signed-in people and the Owner cannot', async () => {
  assert.deepEqual((await svc('select sync_device_key($1) as r', [dev]))[0].r, { device_id: dev, public_key: KEY_A, revoked: false });
  await assert.rejects(() => anon('select sync_device_key($1)', [dev]), /permission denied/);
  await assert.rejects(() => owner('select sync_device_key($1)', [dev]), /permission denied/);
  await assert.rejects(() => staff('select sync_device_key($1)', [dev]), /permission denied/);
});

await t('K2 an unknown device raises DEVICE_UNKNOWN', async () => {
  await assert.rejects(() => svc('select sync_device_key($1)', [GHOST]), /DEVICE_UNKNOWN/);
});

await t('K3 it changes nothing: last_seen_at stays empty and no row or audit entry is added', async () => {
  const before = (await q('select (select count(*) from audit_log)::int a, (select count(*) from devices)::int d, (select count(*) from sync_intents)::int i')).at(0);
  assert.equal(await lastSeen(), null);
  await svc('select sync_device_key($1)', [dev]);
  assert.equal(await lastSeen(), null);
  assert.deepEqual((await q('select (select count(*) from audit_log)::int a, (select count(*) from devices)::int d, (select count(*) from sync_intents)::int i')).at(0), before);
});

await t('K4 a revoked device still answers, marked revoked, so the function can sign the revoked message and record the refused intent', async () => {
  await owner('select revoke_device($1)', [dev]);
  assert.deepEqual((await svc('select sync_device_key($1) as r', [dev]))[0].r, { device_id: dev, public_key: KEY_A, revoked: true });
});

await t('K5 the function is stable (read only), runs with the owner\'s rights with a fixed search path, and is granted to nobody but the sync service', async () => {
  const r = (await q("select provolatile, prosecdef, proconfig, proacl::text acl from pg_proc where proname = 'sync_device_key'"))[0];
  assert.equal(r.provolatile, 's');
  assert.equal(r.prosecdef, true);
  assert.ok(r.proconfig.some((c) => c.startsWith('search_path=') && c.includes('pg_temp')));
  const grantees = r.acl.replace(/[{}]/g, '').split(',').map((e) => e.split('=')[0]).sort();   // an empty name means PUBLIC
  assert.deepEqual(grantees, ['postgres', 'sync_service']);
});

console.log(`\n${passed} sync key test groups passed`);
