// get_my_session (migration 0033): what the staff app reads after sign-in to decide what to show. Expected values are literals, or come from direct
// table reads made here in JavaScript, never from the function under test. The function never writes. It is a screen helper only: the server still checks
// every action itself.
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';

const OWNER = '00000000-0000-0000-0000-0000000000a1';
const STAFF = '00000000-0000-0000-0000-0000000000a2';
const DEPUTY = '00000000-0000-0000-0000-0000000000a3';
const ACCT = '00000000-0000-0000-0000-0000000000a7';
const NOBODY = '00000000-0000-0000-0000-000000000099';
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
const owner = who(OWNER); const staff = who(STAFF); const deputy = who(DEPUTY); const acct = who(ACCT);
const worker = (sql, params) => as(NOBODY, 'render_worker', () => q(sql, params));
const anonQ = (sql, params) => as(NOBODY, 'anon', () => q(sql, params));
const ew = (sql, params) => as(NOBODY, 'email_worker', () => q(sql, params));
const setSub = (periodEnd) => db.exec(`delete from subscription; insert into subscription(plan, current_period_end) values ('annual', '${periodEnd}')`);
const sha = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
const SIG1 = sha('synthetic signature image one');
const SIG2 = sha('synthetic signature image two');
const n = async (sql, params) => (await q(sql, params))[0].n;

await db.exec(`
  create schema auth;
  create table auth.users(id uuid primary key);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('app.uid', true), '')::uuid $$;
  create role anon nologin; create role authenticated nologin;
  grant usage on schema auth to anon, authenticated;
  grant execute on function auth.uid() to anon, authenticated;
  insert into auth.users(id) values ('${OWNER}'), ('${STAFF}'), ('${DEPUTY}'), ('${ACCT}');
`);
for (const f of fs.readdirSync(new URL('../migrations/', import.meta.url)).sort()) {
  await db.exec(fs.readFileSync(new URL(`../migrations/${f}`, import.meta.url), 'utf8'));
}
await db.exec(`
  insert into commercial_config(trial_days, grace_days, reminder_days, price_notice_days) values (14, 7, '{30,7,1}', 30);
  insert into plan_prices(effective_from, annual_fee_kobo) values ('2000-01-01', 100000000);
  insert into profiles(user_id, full_name, role, role_id) values ('${OWNER}', 'Ngozi Eze', 'owner', (select id from roles where is_owner));
  insert into business_settings(business_name, address, registration_number, tin, vat_enabled, vat_rate_bp, bank_name, account_name, account_number, short_pay_cap_kobo)
    values ('Hestrum Projects & Services Limited', '12 Example Road, Port Harcourt, Rivers State', 'RC 0000000', '00000000-0001', true, 750,
            'Example Bank Plc', 'Hestrum Projects & Services Limited', '0000000000', 500000);
`);
await setSub('2099-01-01T00:00:00Z');
const roleId = async (name) => (await q('select id from roles where name = $1', [name]))[0].id;
for (const [uid, name, role] of [[STAFF, 'Chinedu Eze', 'Staff'], [DEPUTY, 'Ada Okoro', 'Deputy approver'], [ACCT, 'Tunde Ojo', 'Accountant']]) {
  await owner('select assign_role($1, $2, $3)', [uid, name, await roleId(role)]);
}

const session = async (fn) => (await fn('select get_my_session() as r'))[0].r;
const codes = (s) => s.capabilities.map((c) => c.code);

await t('M1 the Owner: owner flag, role name Owner, full mode, every catalogue capability, no cap amounts', async () => {
  const s = await session(owner);
  assert.deepEqual([s.user_id, s.full_name, s.is_owner, s.role_name, s.mode, s.reason], [OWNER, 'Ngozi Eze', true, 'Owner', 'full', 'ACTIVE']);
  const catalogue = (await q('select code from capabilities order by code')).map((r) => r.code);
  assert.ok(catalogue.length > 10, 'the catalogue is not empty');
  assert.deepEqual(codes(s), catalogue);
  assert.ok(s.capabilities.every((c) => c.cap_kobo === null));
  for (const need of ['settings.manage', 'waybill.issue', 'reports.view']) assert.ok(codes(s).includes(need), need);
});

await t('M2 each role gets exactly the capabilities its role rows hold, and only the Owner holds an owner-only one', async () => {
  const ownerOnly = (await q(`select code from capabilities where delegation = 'owner_only'`)).map((r) => r.code);
  assert.ok(ownerOnly.length > 0);
  const seen = new Map();
  for (const [fn, uid, name, role] of [[staff, STAFF, 'Chinedu Eze', 'Staff'], [deputy, DEPUTY, 'Ada Okoro', 'Deputy approver'], [acct, ACCT, 'Tunde Ojo', 'Accountant']]) {
    const s = await session(fn);
    assert.deepEqual([s.user_id, s.full_name, s.is_owner, s.role_name, s.mode], [uid, name, false, role, 'full']);
    const rows = (await q('select capability from role_capabilities where role_id = $1 order by capability', [await roleId(role)])).map((r) => r.capability);
    assert.deepEqual(codes(s), rows, `${role} capabilities`);
    assert.deepEqual(codes(s).filter((c) => ownerOnly.includes(c)), [], `${role} holds no owner-only capability`);
    seen.set(role, codes(s).join());
  }
  assert.equal(new Set(seen.values()).size, 3, 'the three roles really differ');
  assert.ok(!codes(await session(staff)).includes('settings.manage'));
});

await t('M3 a safeguarded cap comes back as text in whole kobo', async () => {
  const cap = (await q(`select code from capabilities where delegation = 'safeguarded' order by code limit 1`))[0].code;
  await db.exec(`insert into role_capabilities(role_id, capability, cap_kobo) values ('${await roleId('Staff')}', '${cap}', 123450000) on conflict (role_id, capability) do update set cap_kobo = 123450000`);
  const c = (await session(staff)).capabilities.find((x) => x.code === cap);
  assert.strictEqual(c.cap_kobo, '123450000');
  assert.equal(typeof c.cap_kobo, 'string');
});

await t('M4 the mode follows the subscription: full, then read-only in grace, then blocked; it still answers each time', async () => {
  await setSub(new Date(Date.now() - 2 * 86400_000).toISOString());                 // ended two days ago, inside the 7 grace days
  let s = await session(owner);
  assert.deepEqual([s.mode, s.reason], ['read_only', 'GRACE']);
  await setSub(new Date(Date.now() - 30 * 86400_000).toISOString());
  s = await session(owner);
  assert.deepEqual([s.mode, s.reason], ['blocked', 'EXPIRED']);
  assert.equal(s.is_owner, true, 'who the person is does not depend on the subscription');
  await db.exec('delete from subscription');
  s = await session(owner);
  assert.deepEqual([s.mode, s.reason], ['blocked', 'NO_SUBSCRIPTION'], 'a missing subscription fails closed');
  await setSub('2099-01-01T00:00:00Z');
  assert.equal((await session(owner)).mode, 'full');
});

await t('M5 no session means no answer: a visitor, a made-up user and a deactivated person are all refused', async () => {
  await assert.rejects(() => anonQ('select get_my_session()'), /permission denied/i);
  await assert.rejects(() => as(NOBODY, 'authenticated', () => q('select get_my_session()')), /CAPABILITY_DENIED/);
  await db.exec('select set_config(\'app.uid\', \'\', false)');
  await assert.rejects(() => as('', 'authenticated', () => q('select get_my_session()')), /CAPABILITY_DENIED|invalid input/);
  await owner('select deactivate_user($1)', [ACCT]);
  await assert.rejects(() => acct('select get_my_session()'), /CAPABILITY_DENIED/);
});

await t('M6 reading it writes nothing: no audit row, no change to profiles or roles', async () => {
  const before = [await n('select count(*)::int as n from audit_log'), await n('select count(*)::int as n from role_capabilities'), await n('select count(*)::int as n from profiles')];
  for (let i = 0; i < 3; i++) { await session(owner); await session(staff); }
  assert.deepEqual([await n('select count(*)::int as n from audit_log'), await n('select count(*)::int as n from role_capabilities'), await n('select count(*)::int as n from profiles')], before);
});

console.log(`${passed} get_my_session test groups passed`);
