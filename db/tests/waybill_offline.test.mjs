// Offline waybills (Playbook T-84 and T-87): retry with the same key, a failed issue, the Needs-attention list and its fix, and a revoked capability.
// Expected values are literals from the playbook or computed here in JavaScript, never by the SQL under test.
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
const dispatcherRole = await mkRole('Dispatcher', ['draft.create_own', 'waybill.issue', 'waybill.deliver']);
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

const mkOwn = async (deliveryDate) => {
  const doc = { customer_id: K, delivery_date: deliveryDate, lines: [{ description: 'Cement 50kg', qty_milli: '10000', unit: 'bags' }] };
  return (await disp('select save_waybill_draft(null, $1::jsonb) as r', [JSON.stringify(doc)]))[0].r.id;     // a dispatcher may issue their own draft
};
const attention = async (fn) => (await fn('select list_sync_attention(100) as r'))[0].r;

await t('O1 (T-84, T-87) a queued issue runs once: the same key and nonce again returns the same number and changes nothing', async () => {
  const dev = await register(DISP, 'Offline phone');
  const d = await mkOwn(addDays(today, 3));
  const k = tok(); const n = tok();
  const before = await counts();
  const first = await sync(dev, 'waybill.issue', { document_id: d }, { k, n });
  assert.equal(first.status, 'applied', JSON.stringify(first));
  assert.match(first.number, /^WB-\d{4}-\d{4}$/);
  const mid = await counts();
  assert.equal(mid.c, before.c + 1); assert.equal(mid.d, before.d + 0);
  for (let i = 0; i < 3; i++) {
    const again = await sync(dev, 'waybill.issue', { document_id: d }, { k, n });
    assert.deepEqual([again.duplicate, again.status, again.number, again.intent_id], [true, 'applied', first.number, first.intent_id]);
  }
  assert.deepEqual(await counts(), mid, 'three retries consumed no number, wrote no audit row and stored no new intent');
  assert.equal((await q('select count(*)::int as n from documents where doc_type = $1 and number = $2', ['waybill', first.number]))[0].n, 1);
});

await t('O2 (T-84, T-87) consecutive offline issues from one phone take consecutive WB numbers in the order the server received them', async () => {
  const dev = await register(DISP, 'Queue phone');
  const ids = []; for (let i = 0; i < 20; i++) ids.push(await mkOwn(addDays(today, 3)));
  const nums = [];
  for (const id of ids) { const r = await sync(dev, 'waybill.issue', { document_id: id }); assert.equal(r.status, 'applied', JSON.stringify(r)); nums.push(Number(r.number.slice(-4))); }
  for (let i = 1; i < nums.length; i++) assert.equal(nums[i], nums[i - 1] + 1, `no gap and no duplicate at ${i}`);
  assert.equal(new Set(nums).size, 20);
});

await t('O3 (T-87) an issue whose delivery date is already past lands in Needs-attention as DELIVERY_DATE_BEFORE_ISSUE, consumes nothing, keeps the draft, and the fix then works', async () => {
  const dev = await register(DISP, 'Late phone');
  const d = await mkOwn(addDays(today, 1));
  await db.exec(`update waybills set delivery_date = '${addDays(today, -1)}' where document_id = '${d}'`);        // typed yesterday, issued today
  const before = await counts();
  const r = await sync(dev, 'waybill.issue', { document_id: d });
  assert.deepEqual([r.status, r.code, r.number], ['attention', 'DELIVERY_DATE_BEFORE_ISSUE', null]);
  const after = await counts();
  assert.equal(after.c, before.c); assert.equal(after.d, before.d); assert.equal(after.au, before.au, 'a refused issue writes no audit row');
  assert.equal(after.i, before.i + 1, 'only the intent record is added');
  const dd = await doc(d);
  assert.deepEqual([dd.status, dd.number], ['draft', null]);                                                       // the draft is kept
  for (const fn of [disp, owner]) {
    const row = (await attention(fn)).find((x) => x.id === r.intent_id);
    assert.ok(row, 'listed for the person and for the Owner');
    assert.equal(row.code, 'DELIVERY_DATE_BEFORE_ISSUE'); assert.equal(row.document_id, d);
  }
  assert.equal((await attention(staff)).some((x) => x.id === r.intent_id), false, 'another person does not see it');
  // The one-tap fix of the playbook: set the delivery date to the issue date, send the issue again, mark the old item dealt with.
  const fixed = { customer_id: K, delivery_date: today, lines: [{ description: 'Cement 50kg', qty_milli: '10000', unit: 'bags' }] };
  await disp('select save_waybill_draft($1, $2::jsonb)', [d, JSON.stringify(fixed)]);
  const again = await sync(dev, 'waybill.issue', { document_id: d });
  assert.equal(again.status, 'applied', JSON.stringify(again));
  assert.match(again.number, /^WB-\d{4}-\d{4}$/);
  await disp('select resolve_sync_intent($1, $2)', [r.intent_id, 'Delivery date set to the issue date']);
  assert.equal((await attention(disp)).some((x) => x.id === r.intent_id), false);
  assert.equal((await q('select count(*)::int as n from sync_intents where id = $1', [r.intent_id]))[0].n, 1, 'the record is never deleted');
});

await t('O4 (T-87) an offline delivery stamped before the waybill was issued is held with its own code and changes nothing; a delivery in the future too', async () => {
  const dev = await register(DISP, 'Delivery phone');
  const d = await mkOwn(addDays(today, 3));
  const issued = await sync(dev, 'waybill.issue', { document_id: d });
  assert.equal(issued.status, 'applied');
  const at = (await doc(d)).issued_at.getTime();
  const before = await counts();
  const early = await sync(dev, 'waybill.deliver', { document_id: d, receiver_name: 'Ngozi Eze', delivered_at: iso(at - 3600_000) });
  assert.deepEqual([early.status, early.code], ['attention', 'DELIVERED_BEFORE_ISSUE']);
  const future = await sync(dev, 'waybill.deliver', { document_id: d, receiver_name: 'Ngozi Eze', delivered_at: iso(Date.now() + 3600_000) });
  assert.deepEqual([future.status, future.code], ['attention', 'DELIVERED_IN_FUTURE']);
  const after = await counts();
  assert.equal(after.dl, before.dl); assert.equal(after.au, before.au);
  assert.equal((await doc(d)).status, 'issued', 'the status stays issued');
  const ok = await sync(dev, 'waybill.deliver', { document_id: d, receiver_name: 'Ngozi Eze', delivered_at: iso(Math.floor(at + (Date.now() - at) / 2)) });
  assert.equal(ok.status, 'applied', JSON.stringify(ok));
});

await t('O5 (T-87) a revoked capability is refused at sync with CAPABILITY_REVOKED, uses no number and keeps the draft', async () => {
  const dev = await register(CLERK, 'Clerk phone');
  const d = await mkOwn(addDays(today, 3));
  const before = await counts();
  const r = await sync(dev, 'waybill.issue', { document_id: d });                                                  // the clerk holds waybill.deliver only
  assert.deepEqual([r.status, r.code, r.number], ['rejected', 'CAPABILITY_REVOKED', null]);
  const after = await counts();
  assert.equal(after.c, before.c); assert.equal(after.au, before.au);
  assert.equal((await doc(d)).status, 'draft');
  assert.ok((await attention(owner)).some((x) => x.id === r.intent_id), 'the Owner sees it');
});

await t('O6 the chain still verifies after all offline traffic', async () => {
  assert.equal((await q('select verify_snapshot_chain() as ok'))[0].ok, true);
});

console.log(`\n${passed} offline waybill test groups passed`);
