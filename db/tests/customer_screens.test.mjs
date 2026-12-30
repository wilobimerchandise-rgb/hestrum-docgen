// list_customers and customer_overview (migration 0036): the reads behind the staff app's Customers screen.
// Expected values are literals or come from direct table reads made here in JavaScript, never from the function under test.
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';

const OWNER = '00000000-0000-0000-0000-0000000000a1';
const STAFF = '00000000-0000-0000-0000-0000000000a2';
const STAFF2 = '00000000-0000-0000-0000-0000000000a3';
const VIEWER = '00000000-0000-0000-0000-0000000000a4';
const SELLER = '00000000-0000-0000-0000-0000000000a5';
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
const owner = who(OWNER); const staff = who(STAFF); const staff2 = who(STAFF2); const viewer = who(VIEWER); const seller = who(SELLER); const acct = who(ACCT);
const nobody = who(NOBODY);
const anonQ = (sql, params) => as(NOBODY, 'anon', () => q(sql, params));
const setSub = (periodEnd) => db.exec(`delete from subscription; insert into subscription(plan, current_period_end) values ('annual', '${periodEnd}')`);
const sha = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
const lagosToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(new Date());
const today = lagosToday();
const addDays = (isoDate, n) => new Date(Date.parse(isoDate + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const warp = async (sql) => { await db.exec('set session_replication_role = replica'); try { await db.exec(sql); } finally { await db.exec('set session_replication_role = origin'); } };

await db.exec(`
  create schema auth;
  create table auth.users(id uuid primary key);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('app.uid', true), '')::uuid $$;
  create role anon nologin; create role authenticated nologin;
  grant usage on schema auth to anon, authenticated;
  grant execute on function auth.uid() to anon, authenticated;
  insert into auth.users(id) values ('${OWNER}'), ('${STAFF}'), ('${STAFF2}'), ('${VIEWER}'), ('${SELLER}'), ('${ACCT}');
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
const managerRole = await mkRole('Customer manager', ['customers.manage', 'reports.view']);
const sellerRole = await mkRole('Seller', ['draft.create_own', 'documents.share']);
const recorderRole = await mkRole('Recorder', ['payments.record_evidence', 'customers.manage']);
for (const [uid, name, role] of [[STAFF, 'Chinedu Eze', await roleId('Staff')], [VIEWER, 'Ada Obi', managerRole], [SELLER, 'Sade Bello', sellerRole], [ACCT, 'Tunde Ojo', recorderRole]]) {
  await owner('select assign_role($1, $2, $3)', [uid, name, role]);
}
const staffCaps = (await q("select capability from role_capabilities where role_id = $1 order by 1", [await roleId('Staff')])).map((r) => r.capability);
assert.ok(staffCaps.includes('customers.manage') && !staffCaps.includes('reports.view'), 'fixture assumption: Staff manage customers but cannot view reports');

const cust = async (name, phone) => (await owner('select create_customer($1, $2, null, $3) as id', [name, '45 Sample Street, Port Harcourt', phone ?? null]))[0].id;
const K1 = await cust('Adaeze Okafor Ventures', '0803 111 2222');
const K2 = await cust('Bello Trading Co', null);
const K3 = await cust('Customer With Nothing Owed', null);
const K4 = await cust('Zainab Stores', '08099998888');
const draft = async (by, body) => (await who(by)('select save_draft(null, $1::jsonb) as r', [JSON.stringify(body)]))[0].r.id;
const invBody = (customer, unit, extra = {}) => ({ doc_type: 'invoice', customer_id: customer, payment_terms_days: 14, vat_enabled: false, lines: [{ description: 'Item', qty_milli: '1000', unit_kobo: String(unit) }], ...extra });
const issue = async (customer, unit) => { const id = await draft(OWNER, invBody(customer, unit)); await owner('select approve_and_issue($1)', [id]); return id; };
const record = (who_, key, customer, amount) => who_('select record_payment($1, $2, $3, $4, $5::date, $6, null) as id', [key, customer, String(amount), 'transfer', today, 'REF-' + key]).then((r) => r[0].id);
const confirm = async (id, invoice, cash) => owner('select confirm_payment($1::uuid, $2::jsonb, $3)', [id, JSON.stringify([{ invoice_id: invoice, cash_kobo: String(cash), wht_kobo: '0' }]), 'Bank alert checked']);

// K1: A 5,000,000 (1,000,000 paid, so 4,000,000 left, due 10 days ago), B 3,000,000 (due in 5 days), C 2,500,000 (paid in full), D 1,000,000 (void), H a draft.
// K2: E 700,000 (not due yet). K3 nothing. K4: F 9,000,000.
const A = await issue(K1, 5000000); const B = await issue(K1, 3000000); const C = await issue(K1, 2500000); const D = await issue(K1, 1000000);
const H = await draft(OWNER, invBody(K1, 900000));
const E = await issue(K2, 700000); const F = await issue(K4, 9000000);
await owner('select void_document($1, $2)', [D, 'Issued by mistake']);
await confirm(await record(acct, 'pa', K1, 1000000), A, 1000000);
await confirm(await record(acct, 'pc', K1, 2500000), C, 2500000);
await record(acct, 'pending', K1, 80000);
await warp(`update documents set due_date = '${addDays(today, -10)}' where id = '${A}';
            update documents set due_date = '${addDays(today, 5)}' where id = '${B}'`);

const list = async (fn, query = '', owing = false, limit = 50, offset = 0) => (await fn('select list_customers($1, $2, $3, $4) as r', [query, owing, limit, offset]))[0].r;
const overview = async (fn, id) => (await fn('select customer_overview($1::uuid) as r', [id]))[0].r;
const throwsCode = async (fn, code) => assert.rejects(fn, (e) => String(e.message).includes(code), code);
const names = (r) => r.items.map((x) => x.name);

await t('L1 the Owner sees every customer by name with what is owed, what is overdue and how many invoices are open (void, draft, paid and pending money handled)', async () => {
  const r = await list(owner);
  assert.deepEqual([r.total, r.limit, r.offset], [4, 50, 0]);
  assert.deepEqual(names(r), ['Adaeze Okafor Ventures', 'Bello Trading Co', 'Customer With Nothing Owed', 'Zainab Stores']);
  assert.deepEqual(r.items.map((x) => x.owed), ['7000000', '700000', '0', '9000000']);
  assert.deepEqual(r.items.map((x) => x.overdue), ['4000000', '0', '0', '0']);
  assert.deepEqual(r.items.map((x) => x.open_invoices), [2, 1, 0, 1]);
  for (const x of r.items) { assert.equal(typeof x.owed, 'string'); assert.equal(typeof x.overdue, 'string'); }
  assert.deepEqual(r.items[0].phone, '+2348031112222');
  assert.deepEqual(Object.keys(r.items[0]).sort(), ['contact_person', 'email', 'id', 'name', 'open_invoices', 'overdue', 'owed', 'phone']);
});

await t('L2 owing only drops the customer who owes nothing and puts the biggest debt first', async () => {
  const r = await list(owner, '', true);
  assert.deepEqual(names(r), ['Zainab Stores', 'Adaeze Okafor Ventures', 'Bello Trading Co']);
  assert.equal(r.total, 3);
});

await t('L3 search by name (any case) and by phone digits; % and _ are plain characters, not wildcards', async () => {
  assert.deepEqual(names(await list(owner, 'BELLO')), ['Bello Trading Co']);
  assert.deepEqual(names(await list(owner, '0803 111')), ['Adaeze Okafor Ventures']);
  assert.deepEqual(names(await list(owner, '+234 809 999')), ['Zainab Stores']);
  const none = await list(owner, '%');
  assert.deepEqual([none.total, none.items], [0, []]);
  assert.equal((await list(owner, '_')).total, 0);
  assert.equal((await list(owner, 'no such customer')).total, 0);
});

await t('L4 paging is stable and total counts every match', async () => {
  const p = await list(owner, '', false, 1, 1);
  assert.deepEqual([p.total, p.limit, p.offset, names(p)], [4, 1, 1, ['Bello Trading Co']]);
  const past = await list(owner, '', false, 10, 50);
  assert.deepEqual([past.total, past.items], [4, []]);
});

await t('L5 who may list: the Owner and a customers.manage + reports.view role; Staff, a recorder, a seller and strangers are refused', async () => {
  assert.equal((await list(viewer)).total, 4);
  await throwsCode(() => list(staff), 'CAPABILITY_DENIED');
  await throwsCode(() => list(acct), 'CAPABILITY_DENIED');
  await throwsCode(() => list(seller), 'CAPABILITY_DENIED');
  await throwsCode(() => list(nobody), 'CAPABILITY_DENIED');
  await assert.rejects(() => anonQ("select list_customers('', false, 50, 0)"), /permission denied/i);
});

await t('L6 bad paging and over-long search are refused', async () => {
  await throwsCode(() => list(owner, '', false, 0, 0), 'LIMIT_INVALID');
  await throwsCode(() => list(owner, '', false, 101, 0), 'LIMIT_INVALID');
  await throwsCode(() => list(owner, '', false, 10, -1), 'OFFSET_INVALID');
  await throwsCode(() => list(owner, 'x'.repeat(101)), 'QUERY_TOO_LONG');
});

await t('L7 the overview gives the Owner the customer, the totals and the open invoices, the one overdue first', async () => {
  const r = await overview(owner, K1);
  assert.deepEqual([r.customer.name, r.customer.phone, r.customer.billing_address], ['Adaeze Okafor Ventures', '+2348031112222', '45 Sample Street, Port Harcourt']);
  assert.deepEqual([r.balance.owed, r.balance.overdue, r.balance.open_invoices], ['7000000', '4000000', 2]);
  assert.deepEqual(r.balance.invoices.map((x) => x.invoice_id), [A, B]);
  assert.deepEqual(r.balance.invoices.map((x) => x.balance), ['4000000', '3000000']);
  assert.deepEqual(r.balance.invoices.map((x) => [x.overdue, x.days_over]), [[true, 10], [false, 0]]);
  assert.deepEqual(r.balance.invoices.map((x) => x.due_date), [addDays(today, -10), addDays(today, 5)]);
  assert.ok(!JSON.stringify(r).includes(C) && !JSON.stringify(r).includes(D) && !JSON.stringify(r).includes(H));
});

await t('L8 a customer who owes nothing shows zero and no invoices; a customer without a balance shown is null, never zero', async () => {
  const z = await overview(owner, K3);
  assert.deepEqual([z.balance.owed, z.balance.overdue, z.balance.open_invoices, z.balance.invoices], ['0', '0', 0, []]);
  const s = await overview(staff, K1);
  assert.equal(s.balance, null);
  assert.equal(s.customer.name, 'Adaeze Okafor Ventures');
  assert.ok(!JSON.stringify(s).includes('7000000'));
});

await t('L9 overview refuses unknown customers and people without customers.manage', async () => {
  await throwsCode(() => overview(owner, '00000000-0000-0000-0000-00000000dead'), 'CUSTOMER_NOT_FOUND');
  await throwsCode(() => overview(seller, K1), 'CAPABILITY_DENIED');
  await throwsCode(() => overview(nobody, K1), 'CAPABILITY_DENIED');
  await assert.rejects(() => anonQ('select customer_overview($1::uuid)', [K1]), /permission denied/i);
});

await t('L10 reading changes nothing, works when the subscription is read-only, and the helper is closed to everyone', async () => {
  const count = async () => (await q('select (select count(*) from customers)::int as c, (select count(*) from audit_log)::int as a, (select count(*) from documents)::int as d, (select count(*) from payments)::int as p'))[0];
  const before = await count();
  await setSub('2000-01-01T00:00:00Z');
  try {
    assert.equal((await list(owner)).total, 4);
    assert.equal((await overview(owner, K1)).balance.owed, '7000000');
  } finally { await setSub('2099-01-01T00:00:00Z'); }
  assert.deepEqual(await count(), before);
  await assert.rejects(() => owner('select customer_reader()'), /permission denied/i);
});

await t('L11 the picker search (search_customers) now finds a phone typed the local way, and still refuses short searches from Staff', async () => {
  const hits = async (fn, text) => (await fn('select name from search_customers($1, 20, 0)', [text])).map((r) => r.name);
  assert.deepEqual(await hits(staff, '0803 111'), ['Adaeze Okafor Ventures']);
  assert.deepEqual(await hits(staff, '+234 803 111'), ['Adaeze Okafor Ventures']);
  assert.deepEqual(await hits(staff, '08099998888'), ['Zainab Stores']);
  assert.deepEqual(await hits(staff, '08'), []);
  await throwsCode(() => hits(staff, 'a'), 'QUERY_TOO_SHORT');
  assert.deepEqual(await hits(owner, 'zain'), ['Zainab Stores']);
});

console.log(`${passed} customer screen read tests passed`);
