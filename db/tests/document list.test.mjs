// Document list and search for quotations, invoices, receipts and credit notes (migration 0018).
// Expected values are literals or computed here in JavaScript, never by the SQL under test.
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import assert from 'node:assert/strict';

const OWNER = '00000000-0000-0000-0000-0000000000a1';
const STAFF = '00000000-0000-0000-0000-0000000000a2';
const STAFF2 = '00000000-0000-0000-0000-0000000000a3';
const VIEWER = '00000000-0000-0000-0000-0000000000a4';
const DISP = '00000000-0000-0000-0000-0000000000a8';
const ACCT = '00000000-0000-0000-0000-0000000000a7';
const CASH = '00000000-0000-0000-0000-0000000000a5';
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
const owner = who(OWNER); const staff = who(STAFF); const staff2 = who(STAFF2); const viewer = who(VIEWER); const disp = who(DISP); const acct = who(ACCT); const cash = who(CASH);
const setSub = (periodEnd) => db.exec(`delete from subscription; insert into subscription(plan, current_period_end) values ('annual', '${periodEnd}')`);
const warp = async (sql) => { await db.exec('set session_replication_role = replica'); try { await db.exec(sql); } finally { await db.exec('set session_replication_role = origin'); } };
const lagosToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(new Date());
const today = lagosToday();
const addDays = (isoDate, n) => new Date(Date.parse(isoDate + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);

await db.exec(`
  create schema auth;
  create table auth.users(id uuid primary key);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('app.uid', true), '')::uuid $$;
  create role anon nologin; create role authenticated nologin;
  grant usage on schema auth to anon, authenticated;
  grant execute on function auth.uid() to anon, authenticated;
  insert into auth.users(id) values ('${OWNER}'), ('${STAFF}'), ('${STAFF2}'), ('${VIEWER}'), ('${DISP}'), ('${ACCT}'), ('${CASH}');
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
const viewerRole = await mkRole('Draft viewer', ['draft.view_all']);
const dispatcherRole = await mkRole('Dispatcher', ['waybill.issue', 'waybill.deliver']);
for (const [uid, name, role] of [[STAFF, 'Chinedu Eze', await roleId('Staff')], [STAFF2, 'Amaka Obi', await roleId('Staff')], [VIEWER, 'Ada Obi', viewerRole],
  [DISP, 'Femi Lawal', dispatcherRole], [ACCT, 'Tunde Ojo', await roleId('Accountant')], [CASH, 'Kemi Adebayo', await roleId('Cashier')]]) {
  await owner('select assign_role($1, $2, $3)', [uid, name, role]);
}

const cust = async (name) => (await owner('select create_customer($1, $2) as id', [name, '45 Sample Street, Port Harcourt']))[0].id;
const K1 = await cust('Adaeze Okafor Ventures');
const K2 = await cust('Other Customer Ltd');
const draft = async (by, body) => (await who(by)('select save_draft(null, $1::jsonb) as r', [JSON.stringify(body)]))[0].r.id;
const invBody = (customer, unit, extra = {}) => ({ doc_type: 'invoice', customer_id: customer, payment_terms_days: 14, vat_enabled: false,
  lines: [{ description: 'Item', qty_milli: '1000', unit_kobo: String(unit) }], ...extra });
const mkInvoice = async (customer, unit, extra, by = OWNER) => {
  const id = await draft(by, invBody(customer, unit, extra));
  await owner('select approve_and_issue($1)', [id]);
  return id;
};
const numberOf = async (id) => (await q('select number from documents where id = $1', [id]))[0].number;

// 4 issued or void invoices, 2 quotations (one issued, one draft), 1 invoice draft by Staff, 2 receipts, 1 credit note, 1 waybill (never listed).
const INV1 = await mkInvoice(K1, 30000000, { po_reference: 'PO_100%' }, STAFF);     // by Staff; will be partly paid
const INV2 = await mkInvoice(K1, 25000000, { po_reference: 'PO-100x' });            // will be fully paid
const INV3 = await mkInvoice(K2, 50000000);                                         // unpaid, overdue, then credited
const INV4 = await mkInvoice(K2, 10000000);                                         // voided
await owner('select void_document($1, $2)', [INV4, 'Issued by mistake']);
const DRAFT_STAFF = await draft(STAFF, invBody(K1, 7000000));
const QUOTE = await draft(OWNER, { doc_type: 'quotation', customer_id: K1, valid_until: '2099-01-31', vat_enabled: false,
  lines: [{ description: 'Quote', qty_milli: '1000', unit_kobo: '5000000' }] });
await owner('select approve_and_issue($1)', [QUOTE]);
const DRAFT_OWNER = await draft(OWNER, { doc_type: 'quotation', customer_id: K2, valid_until: '2099-02-01', vat_enabled: false,
  lines: [{ description: 'Quote 2', qty_milli: '1000', unit_kobo: '3000000' }] });
const pay = async (key, customer, invoice, amount) => {
  const id = (await acct('select record_payment($1, $2, $3, $4, $5::date, $6, $7) as id', [key, customer, String(amount), 'transfer', today, 'REF-' + key, null]))[0].id;
  await owner('select confirm_payment($1::uuid, $2::jsonb, $3)', [id, JSON.stringify([{ invoice_id: invoice, cash_kobo: String(amount), wht_kobo: '0' }]), 'Bank alert checked']);
  return id;
};
await pay('p1', K1, INV1, 10000000);
await pay('p2', K1, INV2, 25000000);
await owner('select issue_credit_note($1, $2::uuid, $3::jsonb, $4)', ['cn-1', INV3, JSON.stringify([{ description: 'Returned goods', qty_milli: '1000', unit_kobo: '5000000' }]), 'Goods returned']);
await owner('select save_waybill_draft(null, $1::jsonb)', [JSON.stringify({ customer_id: K1, delivery_date: addDays(today, 2), lines: [{ description: 'Cement 50kg', qty_milli: '10000', unit: 'bags' }] })]);
// INV3 is due yesterday; INV1 is due exactly today (not overdue yet).
await warp(`update documents set issue_date = '${addDays(today, -15)}', due_date = '${addDays(today, -1)}' where id = '${INV3}';
            update documents set due_date = '${today}' where id = '${INV1}';
            update documents set due_date = '${addDays(today, -1)}' where id in ('${INV2}', '${INV4}')`);   // a paid invoice and a void one are past due too, and are never overdue

const list = async (fn, args = {}) => {
  const a = { query: null, doc_type: null, status: null, customer: null, from: null, to: null, pay: null, overdue: false, limit: 20, offset: 0, ...args };
  return (await fn('select list_documents($1, $2, $3, $4::uuid, $5::date, $6::date, $7, $8, $9, $10) as r',
    [a.query, a.doc_type, a.status, a.customer, a.from, a.to, a.pay, a.overdue, a.limit, a.offset]))[0].r;
};
const ids = (r) => r.items.map((i) => i.id);
const sameSet = (actual, expected, msg) => assert.deepEqual([...actual].sort(), [...expected].sort(), msg);
const receiptIds = (await q("select id from documents where doc_type = 'receipt'")).map((r) => r.id);
const CN = (await q("select id from documents where doc_type = 'credit_note'"))[0].id;
const ALL = [INV1, INV2, INV3, INV4, DRAFT_STAFF, QUOTE, DRAFT_OWNER, CN, ...receiptIds];

await t('D1 the Owner sees every quotation, invoice, receipt and credit note, never the waybill; the data fixtures are what the test assumes', async () => {
  assert.equal(receiptIds.length, 2);
  assert.equal((await q("select count(*)::int as n from documents where doc_type = 'waybill'"))[0].n, 1);
  const r = await list(owner);
  assert.equal(r.total, 10);
  sameSet(ids(r), ALL);
  assert.equal(r.limit, 20);
  assert.equal(r.offset, 0);
  assert.ok(r.items.every((i) => ['quotation', 'invoice', 'receipt', 'credit_note'].includes(i.doc_type)));
  const byType = async (doc_type) => (await list(owner, { doc_type })).total;
  assert.deepEqual([await byType('invoice'), await byType('quotation'), await byType('receipt'), await byType('credit_note')], [5, 2, 2, 1]);
});

await t('D2 invoice rows carry the right derived balance and payment state; money is a string; drafts have no total', async () => {
  const items = Object.fromEntries((await list(owner)).items.map((i) => [i.id, i]));
  const expect = (id, total, balance, state) => {
    assert.equal(items[id].total, total, `total ${id}`);
    assert.equal(items[id].balance, balance, `balance ${id}`);
    assert.equal(items[id].payment_state, state, `state ${id}`);
  };
  expect(INV1, '30000000', '20000000', 'partially_paid');
  expect(INV2, '25000000', '0', 'paid');
  expect(INV3, '50000000', '45000000', 'unpaid');       // credit note of 5,000,000 reduces the balance
  expect(INV4, '10000000', '10000000', 'void');
  expect(DRAFT_STAFF, null, null, null);
  expect(DRAFT_OWNER, null, null, null);
  expect(QUOTE, '5000000', null, null);
  expect(CN, '5000000', null, null);
  for (const id of receiptIds) { assert.equal(items[id].balance, null); assert.equal(items[id].payment_state, null); }
  assert.deepEqual(receiptIds.map((id) => items[id].total).sort(), ['10000000', '25000000']);
  for (const i of Object.values(items)) for (const k of ['total', 'balance']) assert.ok(i[k] === null || typeof i[k] === 'string');
  assert.equal(items[INV1].number, await numberOf(INV1));
  assert.equal(items[INV1].customer.name, 'Adaeze Okafor Ventures');
  assert.equal(items[INV1].customer.id, K1);
  assert.equal(items[INV1].created_by_name, 'Chinedu Eze');
  assert.equal(items[INV1].po_reference, 'PO_100%');
  assert.equal(items[CN].source_document_id, INV3);
  assert.equal(items[CN].source_number, await numberOf(INV3));
  assert.equal(items[DRAFT_STAFF].number, null);
  assert.equal(items[DRAFT_STAFF].status, 'draft');
});

await t('D3 filters: payment state, overdue (the day after the due date), status, customer, issue dates', async () => {
  sameSet(ids(await list(owner, { pay: 'unpaid' })), [INV3]);
  sameSet(ids(await list(owner, { pay: 'partially_paid' })), [INV1]);
  sameSet(ids(await list(owner, { pay: 'paid' })), [INV2]);
  sameSet(ids(await list(owner, { overdue: true })), [INV3]);             // INV1 is due today: not overdue; INV2 is paid; INV4 is void
  assert.equal((await list(owner, { overdue: true })).items[0].overdue, true);
  assert.equal((await list(owner, { overdue: false })).items.find((i) => i.id === INV1).overdue, false);
  sameSet(ids(await list(owner, { status: 'void' })), [INV4]);
  sameSet(ids(await list(owner, { status: 'draft' })), [DRAFT_STAFF, DRAFT_OWNER]);
  sameSet(ids(await list(owner, { customer: K2 })), [INV3, INV4, DRAFT_OWNER, CN]);
  sameSet(ids(await list(owner, { customer: K2, doc_type: 'invoice', status: 'issued' })), [INV3]);
  assert.equal((await list(owner, { from: addDays(today, 1) })).total, 0);
  assert.equal((await list(owner, { to: addDays(today, -16) })).total, 0);
  sameSet(ids(await list(owner, { to: addDays(today, -15) })), [INV3]);   // issue date today - 15 is included by the upper bound
  sameSet(ids(await list(owner, { from: addDays(today, -15), to: addDays(today, -15) })), [INV3]);
  assert.equal((await list(owner, { from: addDays(today, -14), to: today })).total, 7);   // issued today: INV1, INV2, INV4, QUOTE, CN, two receipts
  // Drafts have no issue date: a date range never includes them.
  assert.ok(!ids(await list(owner, { from: addDays(today, -400), to: addDays(today, 400) })).includes(DRAFT_STAFF));
});

await t('D4 search: number, customer name, PO reference; case-insensitive; typed wildcards are literal', async () => {
  const n1 = await numberOf(INV1);
  sameSet(ids(await list(owner, { query: n1 })), [INV1]);
  sameSet(ids(await list(owner, { query: n1.toLowerCase() })), [INV1]);
  sameSet(ids(await list(owner, { query: 'okafor' })), [INV1, INV2, DRAFT_STAFF, QUOTE, ...receiptIds, ]);
  sameSet(ids(await list(owner, { query: 'OTHER CUSTOMER' })), [INV3, INV4, DRAFT_OWNER, CN]);
  sameSet(ids(await list(owner, { query: 'PO_100%' })), [INV1]);
  sameSet(ids(await list(owner, { query: 'po-100' })), [INV2]);
  sameSet(ids(await list(owner, { query: '%' })), [INV1]);                // a bare % matches only the one PO reference that really contains it
  sameSet(ids(await list(owner, { query: '_' })), [INV1]);                // same for _
  assert.equal((await list(owner, { query: 'no such thing' })).total, 0);
  assert.equal((await list(owner, { query: '   ' })).total, 10);          // blank means no search
  assert.equal((await list(owner, { query: 'x'.repeat(100) })).total, 0);
  await assert.rejects(() => list(owner, { query: 'x'.repeat(101) }), /QUERY_TOO_LONG/);
  // Search and filters combine (AND).
  sameSet(ids(await list(owner, { query: 'okafor', doc_type: 'receipt' })), receiptIds);
});

await t('D5 paging: stable order newest first, no gaps or repeats, total never changes, bad limits and offsets are rejected', async () => {
  const expected = (await q(`select id from documents where doc_type in ('quotation','invoice','receipt','credit_note')
                             order by coalesce(issued_at, updated_at) desc, id`)).map((r) => r.id);
  assert.deepEqual(ids(await list(owner)), expected);
  const got = [];
  for (let offset = 0; offset < 10; offset += 3) {
    const r = await list(owner, { limit: 3, offset });
    assert.equal(r.total, 10);
    got.push(...ids(r));
  }
  assert.deepEqual(got, expected);
  const beyond = await list(owner, { limit: 3, offset: 30 });
  assert.deepEqual([beyond.total, beyond.items.length], [10, 0]);
  assert.equal((await list(owner, { limit: 100 })).items.length, 10);
  for (const limit of [0, -1, 101, null]) await assert.rejects(() => list(owner, { limit }), /LIMIT_INVALID/, `limit ${limit}`);
  for (const offset of [-1, 100001, null]) await assert.rejects(() => list(owner, { offset }), /OFFSET_INVALID/, `offset ${offset}`);
  await assert.rejects(() => list(owner, { doc_type: 'waybill' }), /DOC_TYPE_INVALID/);
  await assert.rejects(() => list(owner, { doc_type: 'bogus' }), /DOC_TYPE_INVALID/);
  await assert.rejects(() => list(owner, { status: 'delivered' }), /STATUS_INVALID/);
  await assert.rejects(() => list(owner, { pay: 'void' }), /PAYMENT_STATE_INVALID/);
  await assert.rejects(() => list(owner, { from: today, to: addDays(today, -1) }), /RANGE_INVALID/);
});

await t('D6 who sees what: Staff only their own, other Staff nothing, a draft viewer all, a dispatcher and a cashier none; nothing leaks through search or total', async () => {
  const mine = await list(staff);
  sameSet(ids(mine), [INV1, DRAFT_STAFF]);
  assert.equal(mine.total, 2);
  // Staff cannot discover another person's document by its number, customer or PO reference.
  const hiddenNumber = await numberOf(INV3);
  assert.deepEqual([(await list(staff, { query: hiddenNumber })).total, (await list(staff, { query: 'Other Customer' })).total, (await list(staff, { doc_type: 'receipt' })).total], [0, 0, 0]);
  assert.equal((await list(staff, { pay: 'unpaid' })).total, 0);
  assert.equal((await list(staff, { overdue: true })).total, 0);
  assert.equal((await list(staff2)).total, 0);
  assert.deepEqual((await list(staff2)).items, []);
  sameSet(ids(await list(viewer)), ALL);
  assert.equal((await list(disp)).total, 0);                    // waybill.issue and waybill.deliver give no access to money documents
  assert.equal((await list(acct)).total, 10);                   // the seeded Accountant role holds draft.view_all, so it sees every document
  assert.equal((await list(cash)).total, 0);                    // confirming payments is not the same as reading documents (the Owner made all of these)
});

await t('D7 access: signed-out and deactivated people are refused; it is read-only and works after the subscription ends', async () => {
  await assert.rejects(() => as(NOBODY, 'authenticated', () => list((s, p) => q(s, p))), /CAPABILITY_DENIED/);
  await assert.rejects(() => as(OWNER, 'anon', () => list((s, p) => q(s, p))), /permission denied/);
  await assert.rejects(() => as('', 'authenticated', () => list((s, p) => q(s, p))), /CAPABILITY_DENIED/);
  await db.exec(`update profiles set active = false where user_id = '${STAFF2}'`);
  await assert.rejects(() => list(staff2), /CAPABILITY_DENIED/);
  await db.exec(`update profiles set active = true where user_id = '${STAFF2}'`);

  const snap = async () => (await q(`select (select count(*) from documents)::int d, (select count(*) from audit_log)::int a, (select count(*) from render_jobs)::int j,
    (select count(*) from payments)::int p, (select coalesce(sum(last_value), 0) from document_counters)::int c`))[0];
  const before = await snap();
  await setSub('2000-01-01T00:00:00Z');                         // ended long ago: read-only mode
  const r = await list(owner);
  assert.equal(r.total, 10);
  assert.equal((await list(staff)).total, 2);
  await setSub('2099-01-01T00:00:00Z');
  assert.deepEqual(await snap(), before);                       // listing wrote nothing
});

await t('D8 empty database states: a business with no documents gets an empty page, not an error', async () => {
  await db.exec('begin');
  try {
    await db.exec('set session_replication_role = replica');
    await db.exec('delete from documents');
    await db.exec('set session_replication_role = origin');
    const r = await list(owner);
    assert.deepEqual([r.total, r.items.length], [0, 0]);
    assert.deepEqual(r.items, []);
  } finally { await db.exec('rollback'); }
  assert.equal((await list(owner)).total, 10);
});

console.log(`\n${passed} document list tests passed`);
