// Dashboard numbers, receivables ageing with top customers, and collections (migration 0019).
// Expected values are literals or computed here in JavaScript, never by the SQL under test.
// The day is pinned by calling the internal functions as the database owner with an explicit date, so the bucket edges
// (30/31, 60/61, 90/91 days) are tested exactly and the test does not depend on the time of day.
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import assert from 'node:assert/strict';

const OWNER = '00000000-0000-0000-0000-0000000000a1';
const STAFF = '00000000-0000-0000-0000-0000000000a2';
const REPORTER = '00000000-0000-0000-0000-0000000000a4';
const DISP = '00000000-0000-0000-0000-0000000000a8';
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
const owner = who(OWNER); const staff = who(STAFF); const reporter = who(REPORTER); const disp = who(DISP); const acct = who(ACCT);
const setSub = (periodEnd) => db.exec(`delete from subscription; insert into subscription(plan, current_period_end) values ('annual', '${periodEnd}')`);
const warp = async (sql) => { await db.exec('set session_replication_role = replica'); try { await db.exec(sql); } finally { await db.exec('set session_replication_role = origin'); } };
const lagosToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(new Date());
const T = lagosToday();
const addDays = (isoDate, n) => new Date(Date.parse(isoDate + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);

await db.exec(`
  create schema auth;
  create table auth.users(id uuid primary key);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('app.uid', true), '')::uuid $$;
  create role anon nologin; create role authenticated nologin;
  grant usage on schema auth to anon, authenticated;
  grant execute on function auth.uid() to anon, authenticated;
  -- Hosted Supabase grants execute on every new function to anon and authenticated by default; copy that, so a missing revoke is caught.
  alter default privileges in schema public grant execute on functions to anon, authenticated;
  insert into auth.users(id) values ('${OWNER}'), ('${STAFF}'), ('${REPORTER}'), ('${DISP}'), ('${ACCT}');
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
const reporterRole = await mkRole('Report reader', ['reports.view']);
const dispatcherRole = await mkRole('Dispatcher', ['waybill.issue', 'waybill.deliver']);
const accountantRole = await roleId('Accountant');
for (const [uid, name, role] of [[STAFF, 'Chinedu Eze', await roleId('Staff')], [REPORTER, 'Ada Obi', reporterRole], [DISP, 'Femi Lawal', dispatcherRole]]) {
  await owner('select assign_role($1, $2, $3)', [uid, name, role]);
}
// The seeded Accountant role holds reports.view as well as payments.record_evidence, so it is used both to record payments and as a reader.
await owner('select assign_role($1, $2, $3)', [ACCT, 'Tunde Ojo', accountantRole]);

const cust = async (name) => (await owner('select create_customer($1, $2) as id', [name, '45 Sample Street, Port Harcourt']))[0].id;
const K1 = await cust('Adaeze Okafor Ventures');
const K2 = await cust('Other Customer Ltd');
const K3 = await cust('Zenith Supplies');
const body = (customer, unit) => ({ doc_type: 'invoice', customer_id: customer, payment_terms_days: 14, vat_enabled: false,
  lines: [{ description: 'Item', qty_milli: '1000', unit_kobo: String(unit) }] });
const mkInvoice = async (customer, unit, dueOffset) => {
  const id = (await owner('select save_draft(null, $1::jsonb) as r', [JSON.stringify(body(customer, unit))]))[0].r.id;
  await owner('select approve_and_issue($1)', [id]);
  await warp(`update documents set due_date = '${addDays(T, dueOffset)}' where id = '${id}'`);
  return id;
};
const pay = async (key, customer, invoice, amount, paidOn = T) => {
  const id = (await acct('select record_payment($1, $2, $3, $4, $5::date, $6, $7) as id', [key, customer, String(amount), 'transfer', paidOn, 'REF-' + key, null]))[0].id;
  await owner('select confirm_payment($1::uuid, $2::jsonb, $3)', [id, JSON.stringify([{ invoice_id: invoice, cash_kobo: String(amount), wht_kobo: '0' }]), 'Bank alert checked']);
  return id;
};

const A = await mkInvoice(K1, 30000000, 0);      // due today: not yet overdue; 10,000,000 paid -> owes 20,000,000
const B = await mkInvoice(K1, 25000000, -1);     // 1 day late
const C = await mkInvoice(K2, 50000000, -30);    // 30 days late; credit note 5,000,000 -> owes 45,000,000
const D = await mkInvoice(K2, 10000000, -31);    // 31 days late
const E = await mkInvoice(K3, 8000000, -60);     // 60 days late
const F = await mkInvoice(K3, 7000000, -61);     // 61 days late
const G = await mkInvoice(K1, 6000000, -90);     // 90 days late
const H = await mkInvoice(K1, 4000000, -91);     // 91 days late
const I = await mkInvoice(K3, 12000000, -100);   // fully paid: not owed
const J = await mkInvoice(K3, 3000000, -100);    // void: not owed
await owner('select void_document($1, $2)', [J, 'Issued by mistake']);
await pay('p1', K1, A, 10000000, T);
await pay('p2', K3, I, 12000000, addDays(T, -35));
await owner('select issue_credit_note($1, $2::uuid, $3::jsonb, $4)', ['cn-1', C, JSON.stringify([{ description: 'Returned goods', qty_milli: '1000', unit_kobo: '5000000' }]), 'Goods returned']);
// A pending payment and a reversed payment must never count as collected.
await acct('select record_payment($1, $2, $3, $4, $5::date, $6, $7)', ['pend-1', K2, '999', 'transfer', T, 'REF-PEND', null]);
await warp(`insert into payments (customer_id, amount_kobo, method, paid_on, reference, idempotency_key, status, recorded_by, confirmed_by, confirmed_at, verification_note)
            values ('${K2}', 3000000, 'transfer', '${T}', 'REF-REV', 'rev-1', 'reversed', '${ACCT}', '${OWNER}', now(), 'Bank alert checked')`);
// Awaiting approval: one invoice and one quotation submitted by Staff; a draft, and a submitted waybill, do not count.
const staffDraft = async (b) => (await staff('select save_draft(null, $1::jsonb) as r', [JSON.stringify(b)]))[0].r.id;
const S1 = await staffDraft(body(K1, 1000000));
const S2 = await staffDraft({ doc_type: 'quotation', customer_id: K1, valid_until: '2099-01-31', vat_enabled: false, lines: [{ description: 'Quote', qty_milli: '1000', unit_kobo: '2000000' }] });
await staffDraft(body(K2, 1100000));                                                                // stays a draft
await staff('select submit_document($1)', [S1]);
await staff('select submit_document($1)', [S2]);
const W = (await staff('select save_waybill_draft(null, $1::jsonb) as r', [JSON.stringify({ customer_id: K1, delivery_date: addDays(T, 2), lines: [{ description: 'Cement 50kg', qty_milli: '10000', unit: 'bags' }] })]))[0].r.id;
await staff('select submit_waybill($1)', [W]);

const core = async (sql, params) => (await q(sql, params))[0].r;       // internal functions, called as the database owner
const bucket = (r, name) => r.buckets.find((b) => b.bucket === name);

await t('R1 ageing buckets: every edge day lands in the right bucket; paid, void and draft invoices are not owed', async () => {
  const r = await core('select receivables_ageing_core($1::date, 10) as r', [T]);
  assert.deepEqual(r.buckets.map((b) => b.bucket), ['not_due', '1_30', '31_60', '61_90', 'over_90']);
  assert.deepEqual(r.buckets.map((b) => [b.invoices, b.balance]), [
    [1, '20000000'],                // A (due today)
    [2, '70000000'],                // B (1 day) + C (30 days, after the credit note)
    [2, '18000000'],                // D (31 days) + E (60 days)
    [2, '13000000'],                // F (61 days) + G (90 days)
    [1, '4000000'],                 // H (91 days)
  ]);
  assert.equal(r.invoices, 8);
  assert.equal(r.total_outstanding, '125000000');
  assert.equal(r.total_overdue, '105000000');
  assert.equal(r.as_of, T);
  // The buckets add up to the total (computed here, not by the SQL).
  assert.equal(r.buckets.reduce((s, b) => s + BigInt(b.balance), 0n), BigInt(r.total_outstanding));
  assert.equal(r.buckets.reduce((s, b) => s + b.invoices, 0), r.invoices);
  for (const x of [I, J]) assert.ok(!(await q('select 1 from open_invoices($1::date) where id = $2', [T, x])).length, 'paid or void invoice listed');
});

await t('R2 moving the day moves invoices between buckets by exactly the days that passed', async () => {
  const next = await core('select receivables_ageing_core($1::date, 10) as r', [addDays(T, 1)]);
  // One day later: A 1, B 2, C 31, D 32, E 61, F 62, G 91, H 92 days late.
  assert.deepEqual(next.buckets.map((b) => [b.invoices, b.balance]), [
    [0, '0'],
    [2, '45000000'],                // A 20M + B 25M
    [2, '55000000'],                // C 45M + D 10M
    [2, '15000000'],                // E 8M + F 7M
    [2, '10000000'],                // G 6M + H 4M
  ]);
  assert.equal(next.total_outstanding, '125000000');
  assert.equal(next.total_overdue, '125000000');
});

await t('R3 top customers: ranked by what they still owe, ties by name, limited by p_top; overdue part is separate', async () => {
  const r = await core('select receivables_ageing_core($1::date, 10) as r', [T]);
  assert.deepEqual(r.top_customers.map((c) => [c.name, c.invoices, c.outstanding, c.overdue]), [
    ['Adaeze Okafor Ventures', 4, '55000000', '35000000'],     // A 20M (not late) + B 25M + G 6M + H 4M
    ['Other Customer Ltd', 2, '55000000', '55000000'],         // C 45M + D 10M: same total, ranked after by name
    ['Zenith Supplies', 2, '15000000', '15000000'],            // E 8M + F 7M
  ]);
  assert.deepEqual(r.top_customers.map((c) => c.customer_id), [K1, K2, K3]);
  assert.deepEqual((await core('select receivables_ageing_core($1::date, 2) as r', [T])).top_customers.map((c) => c.customer_id), [K1, K2]);
  assert.deepEqual((await core('select receivables_ageing_core($1::date, 1) as r', [T])).top_customers.map((c) => c.customer_id), [K1]);   // the tie at the cut is broken by name
});

await t('R4 dashboard: owed, overdue, awaiting approval (quotations and invoices only)', async () => {
  const r = await core('select dashboard_core($1::date) as r', [T]);
  assert.deepEqual([r.owed, r.owed_invoices, r.overdue, r.overdue_invoices, r.awaiting_approval], ['125000000', 8, '105000000', 7, 2]);
  const live = (await owner('select dashboard_summary() as r'))[0].r;           // the public function uses today's Lagos date
  assert.deepEqual([live.owed, live.overdue, live.awaiting_approval, live.as_of], ['125000000', '105000000', 2, T]);
  // Paying an invoice off moves it out of both numbers.
  await pay('p3', K1, B, 25000000, T);
  const after = (await owner('select dashboard_summary() as r'))[0].r;
  assert.deepEqual([after.owed, after.owed_invoices, after.overdue, after.overdue_invoices], ['100000000', 7, '80000000', 6]);
  const ageing = (await owner('select receivables_ageing(10) as r'))[0].r;
  assert.equal(ageing.total_outstanding, '100000000');
  assert.equal(bucket(ageing, '1_30').balance, '45000000');
});

await t('R5 collections: confirmed payments by the date paid; pending and reversed never count; month groups and range edges', async () => {
  const col = async (from, to) => (await owner('select collections_summary($1::date, $2::date) as r', [from, to]))[0].r;
  const m1 = addDays(T, -35).slice(0, 7), m2 = T.slice(0, 7);
  assert.notEqual(m1, m2);
  const both = await col(addDays(T, -40), T);
  assert.deepEqual([both.payments, both.collected], [3, '47000000']);          // 10M (p1) + 12M (p2) + 25M (p3, paid in R4)
  assert.deepEqual(both.by_month, [{ month: m1, payments: 1, collected: '12000000' }, { month: m2, payments: 2, collected: '35000000' }]);
  const today = await col(T, T);
  assert.deepEqual([today.payments, today.collected], [2, '35000000']);        // pending 999 and reversed 3,000,000 are not counted
  assert.deepEqual(await col(addDays(T, -34), addDays(T, -1)), { from: addDays(T, -34), to: addDays(T, -1), payments: 0, collected: '0', by_month: [] });
  const edgeLow = await col(addDays(T, -35), addDays(T, -35));
  assert.deepEqual([edgeLow.payments, edgeLow.collected], [1, '12000000']);     // both ends are included
  assert.equal((await col(addDays(T, -365), T)).payments, 3);                  // exactly 365 days apart is allowed
  await assert.rejects(() => col(addDays(T, -366), T), /RANGE_TOO_LARGE/);
  await assert.rejects(() => col(T, addDays(T, -1)), /RANGE_INVALID/);
  await assert.rejects(() => col(null, T), /RANGE_REQUIRED/);
  await assert.rejects(() => col(T, null), /RANGE_REQUIRED/);
});

await t('R6 who may read: the Owner and reports.view holders; Staff, dispatchers, signed-out and deactivated people may not', async () => {
  const calls = ['select dashboard_summary() as r', 'select receivables_ageing(5) as r', `select collections_summary('${addDays(T, -5)}', '${T}') as r`];
  for (const sql of calls) {
    assert.ok((await owner(sql))[0].r);
    assert.ok((await reporter(sql))[0].r);
    assert.ok((await acct(sql))[0].r);                                             // the seeded Accountant role holds reports.view
    await assert.rejects(() => staff(sql), /CAPABILITY_DENIED/);
    await assert.rejects(() => disp(sql), /CAPABILITY_DENIED/);
    await assert.rejects(() => as(NOBODY, 'authenticated', () => q(sql)), /CAPABILITY_DENIED/);
    await assert.rejects(() => as('', 'authenticated', () => q(sql)), /CAPABILITY_DENIED/);
    await assert.rejects(() => as(OWNER, 'anon', () => q(sql)), /permission denied/);
  }
  await db.exec(`update profiles set active = false where user_id = '${REPORTER}'`);
  await assert.rejects(() => reporter(calls[0]), /CAPABILITY_DENIED/);
  await db.exec(`update profiles set active = true where user_id = '${REPORTER}'`);
  // The internal functions cannot be called by anyone who signs in.
  for (const sql of [`select open_invoices('${T}')`, `select receivables_ageing_core('${T}', 5)`, `select dashboard_core('${T}')`]) {
    await assert.rejects(() => owner(sql), /permission denied/);
    await assert.rejects(() => reporter(sql), /permission denied/);
  }
});

await t('R7 bad input is refused; reading writes nothing and still works after the subscription ends', async () => {
  for (const top of [0, -1, 51, null]) await assert.rejects(() => owner('select receivables_ageing($1) as r', [top]), /LIMIT_INVALID/, `top ${top}`);
  assert.ok((await owner('select receivables_ageing(50) as r'))[0].r);
  const snap = async () => (await q(`select (select count(*) from documents)::int d, (select count(*) from audit_log)::int a, (select count(*) from render_jobs)::int j,
    (select count(*) from payments)::int p, (select coalesce(sum(last_value), 0) from document_counters)::int c`))[0];
  const before = await snap();
  await setSub('2000-01-01T00:00:00Z');                                           // ended long ago: read-only mode
  assert.equal((await owner('select dashboard_summary() as r'))[0].r.owed, '100000000');
  assert.ok((await owner('select receivables_ageing(10) as r'))[0].r.buckets.length === 5);
  assert.ok((await owner(`select collections_summary('${addDays(T, -5)}', '${T}') as r`))[0].r);
  await setSub('2099-01-01T00:00:00Z');
  assert.deepEqual(await snap(), before);
});

await t('R8 a business with no documents gets zeros and empty lists, never an error or a null', async () => {
  await db.exec('begin');
  try {
    await db.exec('set session_replication_role = replica');
    await db.exec('delete from payment_allocations; delete from payments; delete from documents');
    await db.exec('set session_replication_role = origin');
    const d = (await owner('select dashboard_summary() as r'))[0].r;
    assert.deepEqual([d.owed, d.owed_invoices, d.overdue, d.overdue_invoices, d.awaiting_approval], ['0', 0, '0', 0, 0]);
    const a = (await owner('select receivables_ageing(10) as r'))[0].r;
    assert.deepEqual(a.top_customers, []);
    assert.deepEqual([a.invoices, a.total_outstanding, a.total_overdue], [0, '0', '0']);
    assert.deepEqual(a.buckets.map((b) => [b.bucket, b.invoices, b.balance]),
      [['not_due', 0, '0'], ['1_30', 0, '0'], ['31_60', 0, '0'], ['61_90', 0, '0'], ['over_90', 0, '0']]);
    const c = (await owner(`select collections_summary('${addDays(T, -5)}', '${T}') as r`))[0].r;
    assert.deepEqual([c.payments, c.collected, c.by_month], [0, '0', []]);
  } finally { await db.exec('rollback'); }
  assert.equal((await owner('select dashboard_summary() as r'))[0].r.owed, '100000000');
});

console.log(`\n${passed} report tests passed`);
