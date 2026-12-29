// list_pending_payments and list_open_invoices (migration 0035): the reads behind the staff app's Record payment and Confirm payment screens.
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
const confirmerRole = (await owner('select save_role(null, $1, $2::jsonb) as id', ['Confirmer', JSON.stringify([{ capability: 'payments.confirm', cap_kobo: 60000000 }])]))[0].id;
const sellerRole = await mkRole('Seller', ['draft.create_own', 'documents.share']);
for (const [uid, name, role] of [[STAFF, 'Chinedu Eze', await roleId('Staff')], [STAFF2, 'Amaka Obi', await roleId('Staff')], [VIEWER, 'Ada Obi', confirmerRole],
  [SELLER, 'Sade Bello', sellerRole], [ACCT, 'Tunde Ojo', await roleId('Accountant')]]) {
  await owner('select assign_role($1, $2, $3)', [uid, name, role]);
}

const cust = async (name) => (await owner('select create_customer($1, $2) as id', [name, '45 Sample Street, Port Harcourt']))[0].id;
const K1 = await cust('Adaeze Okafor Ventures');
const draft = async (by, body) => (await who(by)('select save_draft(null, $1::jsonb) as r', [JSON.stringify(body)]))[0].r.id;
const invBody = (customer, lines, extra = {}) => ({ doc_type: 'invoice', customer_id: customer, payment_terms_days: 14, vat_enabled: false, lines, ...extra });
const oneLine = (unit, description = 'Item') => [{ description, qty_milli: '1000', unit_kobo: String(unit) }];


const K2 = await cust('Bello Trading Co');
const K3 = await cust('Customer With Nothing Owed');
const issue = async (customer, unit) => { const id = await draft(OWNER, invBody(customer, oneLine(unit))); await owner('select approve_and_issue($1)', [id]); return id; };
const record = (who_, key, customer, amount, ref) => who_('select record_payment($1, $2, $3, $4, $5::date, $6, null) as id', [key, customer, String(amount), 'transfer', today, ref])
  .then((r) => r[0].id);

// Invoices of K1: A 5,000,000 (part paid 1,000,000), B 3,000,000, C 2,500,000 (paid in full), D 1,000,000 (void). H is a draft. K2 has one invoice E 700,000.
const A = await issue(K1, 5000000); const B = await issue(K1, 3000000); const C = await issue(K1, 2500000); const D = await issue(K1, 1000000);
const H = await draft(STAFF, invBody(K1, oneLine(900000, 'Staff draft')));
const E = await issue(K2, 700000);
await owner('select void_document($1, $2)', [D, 'Issued by mistake']);
const confirm = async (id, invoice, cash) => owner('select confirm_payment($1::uuid, $2::jsonb, $3)', [id, JSON.stringify([{ invoice_id: invoice, cash_kobo: String(cash), wht_kobo: '0' }]), 'Bank alert checked']);
const pa = await record(acct, 'pa', K1, 1000000, 'REF-A'); await confirm(pa, A, 1000000);
const pc = await record(acct, 'pc', K1, 2500000, 'REF-C'); await confirm(pc, C, 2500000);
// Pending: P1 by the accountant for K1, P2 by the Owner for K2, P3 by the accountant for K2 (reversed later), P4 by the accountant for K1.
const P1 = await record(acct, 'p1', K1, 2000000, 'REF-P1');
const P2 = await record(owner, 'p2', K2, 300000, null);
const P3 = await record(acct, 'p3', K2, 150000, 'REF-P3');
const P4 = await record(acct, 'p4', K1, 80000, 'REF-P4');
await warp(`update payments set recorded_at = '2026-12-01T09:00:00Z' where id = '${P1}';
            update payments set recorded_at = '2026-12-02T09:00:00Z' where id = '${P2}';
            update payments set recorded_at = '2026-12-03T09:00:00Z' where id = '${P3}';
            update payments set recorded_at = '2026-12-04T09:00:00Z' where id = '${P4}'`);

const pending = async (fn, limit = 20, offset = 0) => (await fn('select list_pending_payments($1, $2) as r', [limit, offset]))[0].r;
const open = async (fn, customer) => (await fn('select list_open_invoices($1::uuid) as r', [customer]))[0].r;
const throwsCode = async (fn, code) => assert.rejects(fn, (e) => String(e.message).includes(code), code);

await t('P1 the Owner sees every payment still waiting, oldest first, with the facts a confirmer needs and money as text', async () => {
  const r = await pending(owner);
  assert.deepEqual([r.total, r.limit, r.offset, r.items.length], [4, 20, 0, 4]);
  assert.deepEqual(r.items.map((x) => x.payment_id), [P1, P2, P3, P4]);
  assert.deepEqual(r.items.map((x) => x.amount), ['2000000', '300000', '150000', '80000']);
  assert.deepEqual(r.items.map((x) => x.reference), ['REF-P1', null, 'REF-P3', 'REF-P4']);
  assert.deepEqual(r.items.map((x) => x.customer.name), ['Adaeze Okafor Ventures', 'Bello Trading Co', 'Bello Trading Co', 'Adaeze Okafor Ventures']);
  assert.deepEqual(r.items.map((x) => x.recorded_by_name), ['Tunde Ojo', 'Ngozi Eze', 'Tunde Ojo', 'Tunde Ojo']);
  assert.deepEqual(r.items.map((x) => x.mine), [false, true, false, false]);
  assert.deepEqual([r.items[0].method, r.items[0].paid_on], ['transfer', today]);
  for (const x of r.items) assert.equal(typeof x.amount, 'string');
});

await t('P2 nothing secret leaves: no evidence path, no idempotency key, no recorder id, no status field to trust', async () => {
  await warp(`update payments set evidence_path = 'evidence/secret-proof.jpg' where id = '${P1}'`);
  const r = await pending(owner);
  assert.deepEqual(Object.keys(r.items[0]).sort(), ['amount', 'customer', 'method', 'mine', 'paid_on', 'payment_id', 'recorded_at', 'recorded_by_name', 'reference']);
  const text = JSON.stringify(r);
  for (const secret of ['secret-proof', 'evidence', 'idempotency', ACCT, OWNER]) assert.ok(!text.includes(secret), secret);
});

await t('P3 who may read: the Owner and a confirmer see all; a person who only records evidence sees only their own; Staff and strangers are refused', async () => {
  const all = (await pending(viewer)).items.map((x) => x.payment_id);
  assert.deepEqual(all, [P1, P2, P3, P4]);
  const mineOnly = await pending(acct);
  assert.deepEqual(mineOnly.items.map((x) => x.payment_id), [P1, P3, P4]);
  assert.equal(mineOnly.total, 3);
  assert.deepEqual(mineOnly.items.map((x) => x.mine), [true, true, true]);
  await throwsCode(() => pending(staff), 'CAPABILITY_DENIED');
  await throwsCode(() => pending(seller), 'CAPABILITY_DENIED');
  await throwsCode(() => pending(nobody), 'CAPABILITY_DENIED');
  await assert.rejects(() => anonQ('select list_pending_payments(20, 0)'), /permission denied/i);
});

await t('P4 confirmed and reversed payments leave the list', async () => {
  await confirm(P1, A, 2000000);
  assert.deepEqual((await pending(owner)).items.map((x) => x.payment_id), [P2, P3, P4]);
  await owner('select confirm_payment($1::uuid, $2::jsonb, $3)', [P3, JSON.stringify([{ invoice_id: E, cash_kobo: '150000', wht_kobo: '0' }]), 'Checked']);
  await owner('select reverse_payment($1::uuid, $2)', [P3, 'Wrong account']);
  assert.deepEqual((await pending(owner)).items.map((x) => x.payment_id), [P2, P4]);
  const r = await pending(acct);
  assert.deepEqual([r.total, r.items.map((x) => x.payment_id)], [1, [P4]]);
});

await t('P5 paging: limit and offset are checked, the total is the whole list, a page past the end is empty', async () => {
  const one = await pending(owner, 1, 0); assert.deepEqual([one.total, one.items.length], [2, 1]);
  const next = await pending(owner, 1, 1); assert.equal(next.items.length, 1); assert.notEqual(next.items[0].payment_id, one.items[0].payment_id);
  const past = await pending(owner, 20, 50); assert.deepEqual([past.total, past.items], [2, []]);
  for (const [l, o] of [[0, 0], [101, 0], [-1, 0], [null, 0], [20, -1], [20, 100001], [20, null]]) await throwsCode(() => pending(owner, l, o), l === 0 || l === 101 || l === -1 || l === null ? 'LIMIT_INVALID' : 'OFFSET_INVALID');
});

await t('P6 open invoices of one customer: issued with a balance only, oldest due date first, balance after earlier payments, all money as text', async () => {
  await warp(`update documents set due_date = '${addDays(today, -5)}' where id = '${B}';
              update documents set due_date = '${addDays(today, 10)}' where id = '${A}'`);
  const r = await open(owner, K1);
  assert.deepEqual(r.map((x) => x.invoice_id), [B, A], 'paid (C), void (D) and draft (H) are not offered');
  assert.deepEqual(r.map((x) => x.balance), ['3000000', '2000000'], 'A had 1,000,000 paid and 2,000,000 confirmed in P4');
  assert.deepEqual(r.map((x) => x.total), ['3000000', '5000000']);
  assert.deepEqual(r.map((x) => x.overdue), [true, false]);
  assert.deepEqual(r.map((x) => x.due_date), [addDays(today, -5), addDays(today, 10)]);
  assert.match(r[0].number, /^INV-\d{4}-\d{4}$/);
  for (const x of r) { assert.equal(typeof x.balance, 'string'); assert.equal(typeof x.total, 'string'); }
});

await t('P7 an invoice with no due date comes last; another customer is never mixed in; a customer who owes nothing gets an empty list', async () => {
  await warp(`update documents set due_date = null where id = '${B}'`);
  assert.deepEqual((await open(owner, K1)).map((x) => x.invoice_id), [A, B]);
  assert.deepEqual((await open(owner, K2)).map((x) => x.invoice_id), [E]);
  assert.deepEqual(await open(owner, K3), []);
});

await t('P8 open invoices follow the same access: Owner, a confirmer and an evidence recorder; Staff, strangers and unknown customers are refused', async () => {
  assert.equal((await open(viewer, K1)).length, 2);
  assert.equal((await open(acct, K1)).length, 2);
  await throwsCode(() => open(staff, K1), 'CAPABILITY_DENIED');
  await throwsCode(() => open(nobody, K1), 'CAPABILITY_DENIED');
  await throwsCode(() => open(owner, '00000000-0000-0000-0000-00000000dead'), 'CUSTOMER_NOT_FOUND');
  await throwsCode(() => open(owner, null), 'CUSTOMER_NOT_FOUND');
  await assert.rejects(() => anonQ('select list_open_invoices($1::uuid)', [K1]), /permission denied/i);
});

await t('P9 reading changes nothing and still works when the subscription is read-only; the helper is closed to everyone', async () => {
  const before = (await q('select (select count(*) from payments)::int as p, (select count(*) from audit_log)::int as a, (select count(*) from documents)::int as d'))[0];
  await setSub('2000-01-01T00:00:00Z');
  try {
    assert.ok((await pending(owner)).total >= 1);
    assert.ok((await open(owner, K1)).length >= 1);
  } finally { await setSub('2099-01-01T00:00:00Z'); }
  const after = (await q('select (select count(*) from payments)::int as p, (select count(*) from audit_log)::int as a, (select count(*) from documents)::int as d'))[0];
  assert.deepEqual(after, before);
  await assert.rejects(() => owner('select payment_reader()'), /permission denied/i);
});

console.log(`${passed} payment screen read tests passed`);
