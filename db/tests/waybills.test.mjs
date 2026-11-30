// Waybills (Playbook section 7.9, decisions D21, D22, D24) and the Nigerian mobile-number rule.
// Expected values are literals from the playbook or computed in JavaScript (SHA-256, quantity sums), never by the SQL under test.
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';

const OWNER = '00000000-0000-0000-0000-0000000000a1';
const STAFF = '00000000-0000-0000-0000-0000000000a2';
const STAFF2 = '00000000-0000-0000-0000-0000000000a5';
const ACCT = '00000000-0000-0000-0000-0000000000a7';
const DISP = '00000000-0000-0000-0000-0000000000a8';
const CLERK = '00000000-0000-0000-0000-0000000000a9';
const SELF = '00000000-0000-0000-0000-0000000000aa';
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
const sup = (uid, sql, params, age) => as(uid, null, () => q(sql, params), age);
const owner = who(OWNER); const staff = who(STAFF); const staff2 = who(STAFF2); const acct = who(ACCT);
const disp = who(DISP); const clerk = who(CLERK); const self = who(SELF);
const setSub = (periodEnd) => db.exec(`delete from subscription; insert into subscription(plan, current_period_end) values ('annual', '${periodEnd}')`);
const sha = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
const lagosToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(new Date());
const today = lagosToday();
const YEAR = Number(today.slice(0, 4));
const addDays = (isoDate, n) => new Date(Date.parse(isoDate + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const lagosYearOf = (iso) => Number(new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos', year: 'numeric' }).format(new Date(iso)));
const pad = (n) => String(n).padStart(4, '0');

await db.exec(`
  create schema auth;
  create table auth.users(id uuid primary key);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('app.uid', true), '')::uuid $$;
  create role anon nologin; create role authenticated nologin;
  grant usage on schema auth to anon, authenticated;
  grant execute on function auth.uid() to anon, authenticated;
  insert into auth.users(id) values ('${OWNER}'), ('${STAFF}'), ('${STAFF2}'), ('${ACCT}'), ('${DISP}'), ('${CLERK}'), ('${SELF}');
`);
for (const f of ['0000_profiles.sql', '0001_subscription.sql', '0002_roles_audit.sql', '0003_money.sql', '0004_documents_issue.sql',
  '0005_drafts_customers.sql', '0006_payments_receipts.sql', '0007_credit_notes.sql', '0008_waybills.sql']) {
  await db.exec(fs.readFileSync(new URL(`../migrations/${f}`, import.meta.url), 'utf8'));
}
await db.exec(`
  insert into commercial_config(trial_days, grace_days, reminder_days, price_notice_days) values (14, 7, '{30,7,1}', 30);
  insert into plan_prices(effective_from, annual_fee_kobo) values ('2000-01-01', 100000000);
  insert into profiles(user_id, full_name, role, role_id) values ('${OWNER}', 'Ngozi Eze', 'owner', (select id from roles where is_owner));
  insert into business_settings(business_name, address, registration_number, tin, phone, vat_enabled, vat_rate_bp, bank_name, account_name, account_number)
    values ('Hestrum Projects & Services Limited', '12 Example Road, Port Harcourt, Rivers State', 'RC 0000000', '00000000-0001', '+2348030000000', true, 750,
            'Example Bank Plc', 'Hestrum Projects & Services Limited', '0000000000');
`);
await setSub('2099-01-01T00:00:00Z');
const roleId = async (n) => (await q('select id from roles where name = $1', [n]))[0].id;
const mkRole = async (name, caps) => (await owner('select save_role(null, $1, $2::jsonb) as id', [name, JSON.stringify(caps.map((capability) => ({ capability })))]))[0].id;
const dispatcherRole = await mkRole('Dispatcher', ['waybill.issue', 'waybill.deliver']);
const clerkRole = await mkRole('Delivery clerk', ['waybill.deliver']);
const selfRole = await mkRole('Dispatcher creator', ['draft.create_own', 'customers.manage', 'waybill.issue']);
for (const [uid, name, role] of [[STAFF, 'Chinedu Eze', await roleId('Staff')], [STAFF2, 'Amaka Obi', await roleId('Staff')],
  [ACCT, 'Tunde Ojo', await roleId('Accountant')], [DISP, 'Femi Lawal', dispatcherRole], [CLERK, 'Kemi Adebayo', clerkRole],
  [SELF, 'Ife Okon', selfRole]]) {
  await owner('select assign_role($1, $2, $3)', [uid, name, role]);
}

const cust = async (name, address = '45 Sample Street, Port Harcourt', phone = null) =>
  (await owner('select create_customer($1, $2, null, $3) as id', [name, address, phone]))[0].id;
const wbSave = (fn, id, doc) => fn('select save_waybill_draft($1, $2::jsonb) as r', [id, JSON.stringify(doc)]).then((r) => r[0].r);
const L = (description, qty, unit = 'bags', extra = {}) => ({ description, qty_milli: String(qty), unit, ...extra });
let K;
const mk = (extra = {}) => ({ customer_id: K, delivery_date: addDays(today, 2), lines: [L('Cement 50kg', 10000, 'bags')], ...extra });
const wbCounter = async (year) => Number((await q("select last_value from document_counters where doc_type = 'waybill' and year = $1", [year]))[0]?.last_value ?? 0);
const doc = async (id) => (await q('select * from documents where id = $1', [id]))[0];
const mkInvoice = async (customer, lines, by = OWNER) => {
  const body = { doc_type: 'invoice', customer_id: customer, payment_terms_days: 14, ...(by === OWNER ? { vat_enabled: false } : {}),
    lines: lines.map(([description, qty_milli, unit_kobo]) => ({ description, qty_milli: String(qty_milli), unit_kobo: String(unit_kobo) })) };
  const id = (await who(by)('select save_draft($1, $2::jsonb) as r', [null, JSON.stringify(body)]))[0].r.id;
  await owner('select approve_and_issue($1)', [id]);
  return id;
};
const issueAs = (fn, id) => fn('select issue_waybill($1) as n', [id]).then((r) => r[0].n);
const keysOf = (v, out = []) => { if (Array.isArray(v)) v.forEach((x) => keysOf(x, out)); else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { out.push(k); keysOf(x, out); } return out; };
const counts = async () => (await q(`select (select count(*) from documents where doc_type = 'waybill')::int as d,
  (select coalesce(sum(last_value), 0) from document_counters where doc_type = 'waybill')::int as c,
  (select count(*) from audit_log)::int as au, (select count(*) from render_jobs)::int as j,
  (select count(*) from waybill_lines)::int as l`))[0];

K = await cust('Adaeze Okafor Ventures', '45 Sample Street, Port Harcourt', '0803 123 4567');

await t('W1 phone rule (7.9): Nigerian mobile numbers only, stored as +234; landline and foreign numbers blocked', async () => {
  const norm = async (p) => (await q('select normalize_ng_phone($1) as n', [p]))[0].n;
  for (const [input, want] of [['08031234567', '+2348031234567'], ['+234 803 123 4567', '+2348031234567'], ['2348031234567', '+2348031234567'],
    ['(0803) 123-4567', '+2348031234567'], ['0803.123.4567', '+2348031234567'], ['07011234567', '+2347011234567'], ['09011234567', '+2349011234567'],
    ['09112345678', '+2349112345678'], ['08131234567', '+2348131234567'], [null, null], ['', null], ['   ', null]]) {
    assert.equal(await norm(input), want, String(input));
  }
  for (const bad of ['0123456789', '01234567890', '08231234567', '07211234567', '+15551234567', '0803123456', '080312345678', '+23480312345', 'abc', '0803123456a', '+2340803123456']) {
    await assert.rejects(() => norm(bad), /PHONE_INVALID/, bad);
  }
  await assert.rejects(() => owner('select create_customer($1, $2, null, $3)', ['Landline Ltd', '1 Road', '08231234567']), /PHONE_INVALID/);
  assert.equal((await q('select phone from customers where id = $1', [K]))[0].phone, '+2348031234567');
});

await t('W2 drafts: validation of every field, nothing consumed (no number, no counter), defaults from the customer, normalisation, edit rules', async () => {
  const before = await counts();
  const ghost = '11111111-1111-1111-1111-111111111111';
  const yesterday = addDays(today, -1);
  const bad = [
    [mk({ customer_id: undefined }), /CUSTOMER_MISSING/], [mk({ customer_id: ghost }), /CUSTOMER_MISSING/], [mk({ customer_id: 'not-a-uuid' }), /CUSTOMER_MISSING/],
    [mk({ delivery_address: '   ' }), /ADDRESS_REQUIRED/], [mk({ delivery_address: 'x'.repeat(301) }), /ADDRESS_TOO_LONG/],
    [mk({ deliver_to_name: ' ' }), /NAME_REQUIRED/], [mk({ deliver_to_name: 'x'.repeat(201) }), /NAME_TOO_LONG/],
    [mk({ deliver_to_phone: '0123456789' }), /PHONE_INVALID/], [mk({ receiver_phone: '+15551234567' }), /PHONE_INVALID/],
    [mk({ delivery_date: 'tomorrow' }), /DELIVERY_DATE_INVALID/], [mk({ delivery_date: '2026-02-30' }), /DELIVERY_DATE_INVALID/],
    [mk({ delivery_date: yesterday }), /DELIVERY_DATE_PAST/],
    [mk({ driver_name: 'x'.repeat(101) }), /DRIVER_TOO_LONG/], [mk({ vehicle_number: 'x'.repeat(21) }), /VEHICLE_TOO_LONG/],
    [mk({ receiver_name: 'x'.repeat(101) }), /NAME_TOO_LONG/], [mk({ notes: 'x'.repeat(1001) }), /NOTES_TOO_LONG/],
    [mk({ over_dispatch_reason: 'x'.repeat(301) }), /REASON_TOO_LONG/],
    [mk({ lines: 'x' }), /LINES_INVALID/], [mk({ lines: [1] }), /LINES_INVALID/],
    [mk({ lines: [L('  ', 1000)] }), /DESCRIPTION_REQUIRED/], [mk({ lines: [L('x'.repeat(301), 1000)] }), /DESCRIPTION_TOO_LONG/],
    [mk({ lines: [L('Item', 0)] }), /QTY_RANGE/], [mk({ lines: [L('Item', '-1')] }), /QTY_RANGE/], [mk({ lines: [L('Item', '1.5')] }), /QTY_RANGE/],
    [mk({ lines: [L('Item', '')] }), /QTY_RANGE/], [mk({ lines: [L('Item', 1000000001)] }), /QTY_RANGE/],
    [mk({ lines: [L('Item', 1000, ' ')] }), /UNIT_REQUIRED/], [mk({ lines: [L('Item', 1000, 'x'.repeat(21))] }), /UNIT_TOO_LONG/],
    [mk({ lines: [L('Item', 1000, 'bags', { remarks: 'x'.repeat(201) })] }), /REMARKS_TOO_LONG/],
    [mk({ lines: Array.from({ length: 501 }, (_, i) => L(`Item ${i}`, 1000)) }), /LINES_COUNT/],
    [mk({ lines: [L('Item', 1000, 'bags', { source_position: 1 })] }), /SOURCE_LINE_INVALID/],
    [mk({ source_document_id: 'nope' }), /SOURCE_NOT_FOUND/], [mk({ source_document_id: ghost }), /SOURCE_NOT_FOUND/],
  ];
  for (const [d, re] of bad) {
    await assert.rejects(() => wbSave(owner, null, d), re, String(re));
    assert.deepEqual(await counts(), before);                                         // no document, number, line, audit or job
  }
  await assert.rejects(() => owner('select save_waybill_draft(null, $1::jsonb)', ['null']), /DOC_INVALID/);
  await assert.rejects(() => owner('select save_waybill_draft(null, $1::jsonb)', ['[]']), /DOC_INVALID/);
  for (const fn of [acct, clerk, who(NOBODY), disp]) await assert.rejects(() => wbSave(fn, null, mk()), /CAPABILITY_DENIED/);
  assert.deepEqual(await counts(), before);

  // Boundaries that are allowed.
  const edge = await wbSave(owner, null, mk({ delivery_address: 'a'.repeat(300), notes: 'n'.repeat(1000), over_dispatch_reason: 'r'.repeat(300),
    lines: [L('d'.repeat(300), 1000000000, 'u'.repeat(20), { remarks: 'r'.repeat(200) })] }));
  assert.equal(edge.line_count, 1);
  const big = await wbSave(owner, null, mk({ lines: Array.from({ length: 500 }, (_, i) => L(`Item ${i}`, 1000 + i, i % 2 ? 'kg' : 'pcs')) }));
  assert.equal(big.line_count, 500);

  // Defaults come from the customer, and the customer record is never changed.
  const d1 = await wbSave(staff, null, { customer_id: K, lines: [L('  Cement 50kg  ', 2500, ' Bags ', { remarks: ' fragile ' })] });
  const w1 = (await q('select * from waybills where document_id = $1', [d1.id]))[0];
  assert.deepEqual([w1.deliver_to_name, w1.deliver_to_phone, w1.delivery_address, w1.delivery_date, w1.driver_name, w1.vehicle_number],
    ['Adaeze Okafor Ventures', '+2348031234567', '45 Sample Street, Port Harcourt', null, null, null]);
  const l1 = (await q('select * from waybill_lines where document_id = $1', [d1.id]))[0];
  assert.deepEqual([l1.position, l1.description, String(l1.qty_milli), l1.unit, l1.remarks], [1, 'Cement 50kg', '2500', 'bags', 'fragile']);
  const dd = await doc(d1.id);
  assert.deepEqual([dd.doc_type, dd.status, dd.number, dd.snapshot, dd.created_by, dd.vat_enabled, dd.total_kobo, dd.subtotal_kobo, dd.payment_terms_days],
    ['waybill', 'draft', null, null, STAFF, false, null, null, null]);                      // no number, no snapshot, no money

  const d2 = await wbSave(staff, d1.id, { customer_id: K, deliver_to_name: ' Site Manager ', deliver_to_phone: '07011234567', delivery_address: 'Plot 5, Trans-Amadi',
    delivery_date: addDays(today, 3), driver_name: ' Emeka ', vehicle_number: ' abc 123de ', receiver_name: 'Ngozi', receiver_phone: '0903 123 4567', notes: 'Call before arrival',
    lines: [L('Cement', 10000, 'Bags'), L('Tiles', 5000, 'cartons')] });
  assert.equal(d2.id, d1.id);
  const w2 = (await q('select * from waybills where document_id = $1', [d1.id]))[0];
  assert.deepEqual([w2.deliver_to_name, w2.deliver_to_phone, w2.delivery_address, w2.driver_name, w2.vehicle_number, w2.receiver_phone],
    ['Site Manager', '+2347011234567', 'Plot 5, Trans-Amadi', 'Emeka', 'ABC 123DE', '+2349031234567']);
  assert.equal((await q('select count(*)::int as n from waybill_lines where document_id = $1', [d1.id]))[0].n, 2);   // lines replaced as a whole
  const cu = (await q('select billing_address, phone, name from customers where id = $1', [K]))[0];
  assert.deepEqual([cu.billing_address, cu.phone, cu.name], ['45 Sample Street, Port Harcourt', '+2348031234567', 'Adaeze Okafor Ventures']);

  // Only the creator edits, and only a draft.
  await assert.rejects(() => wbSave(staff2, d1.id, mk()), /NOT_YOUR_DRAFT/);
  await assert.rejects(() => wbSave(owner, d1.id, mk()), /NOT_YOUR_DRAFT/);
  await assert.rejects(() => wbSave(staff, '11111111-1111-1111-1111-111111111111', mk()), /DOCUMENT_NOT_FOUND/);
  const inv = await mkInvoice(K, [['Cement', 1000, 100]]);
  await assert.rejects(() => wbSave(staff, inv, mk()), /DOCUMENT_NOT_FOUND/);            // an invoice id is not a waybill
  assert.equal(await wbCounter(YEAR), 0);
});

let WB1;
await t('W3 issue: WB number at issue only, frozen snapshot with no money anywhere, totals by unit in thousandths, chain, audit, render job', async () => {
  const d = await wbSave(staff, null, { customer_id: K, deliver_to_name: 'Site Manager', deliver_to_phone: '0701 123 4567', delivery_address: 'Plot 5, Trans-Amadi',
    delivery_date: addDays(today, 2), driver_name: 'Emeka', vehicle_number: 'abc 123de', receiver_name: 'Ngozi', notes: 'Call before arrival',
    lines: [L('Cement 50kg', 10000, 'bags'), L('Floor tiles', 5000, 'cartons', { remarks: 'Handle with care' }), L('Sharp sand', 2500, 'bags'), L('Haulage', 1000, 'trips')] });
  WB1 = d.id;
  await staff('select submit_waybill($1)', [d.id]);
  assert.equal((await doc(d.id)).status, 'pending_approval');
  assert.equal((await doc(d.id)).number, null);
  const before = await wbCounter(YEAR);
  const number = await issueAs(disp, d.id);
  assert.equal(number, `WB-${YEAR}-${pad(before + 1)}`);
  const r = await doc(d.id);
  assert.deepEqual([r.status, r.number, r.issued_by, r.issue_date.toISOString?.().slice(0, 10) ?? String(r.issue_date)], ['issued', number, DISP, today]);
  const s = r.snapshot;
  assert.equal(s.document.type, 'waybill');
  assert.equal(s.document.number, number);
  assert.deepEqual([s.document.source_type, s.document.source_number, s.document.source_id], [null, null, null]);
  assert.equal(s.document.notes, 'Call before arrival');
  assert.equal(s.business.name, 'Hestrum Projects & Services Limited');
  assert.deepEqual(s.deliver_to, { customer_id: K, name: 'Site Manager', phone: '+2347011234567', address: 'Plot 5, Trans-Amadi' });
  assert.deepEqual(s.delivery, { date: addDays(today, 2), driver_name: 'Emeka', vehicle_number: 'ABC 123DE', receiver_name: 'Ngozi', receiver_phone: null });
  assert.deepEqual(s.lines.map((x) => [x.sn, x.description, x.qty_milli, x.unit, x.remarks]), [
    [1, 'Cement 50kg', '10000', 'bags', null], [2, 'Floor tiles', '5000', 'cartons', 'Handle with care'],
    [3, 'Sharp sand', '2500', 'bags', null], [4, 'Haulage', '1000', 'trips', null]]);
  assert.deepEqual(s.totals, { line_count: 4, quantities: [{ unit: 'bags', qty_milli: '12500' }, { unit: 'cartons', qty_milli: '5000' }, { unit: 'trips', qty_milli: '1000' }] });
  assert.deepEqual(s.dispatch, { exceeds_source: false });
  assert.equal(s.creator_name, 'Chinedu Eze');
  assert.equal(s.issued_by_name, 'Femi Lawal');

  // No money anywhere: no money key in the frozen snapshot, no money value on the row.
  const bad = keysOf(s).filter((k) => /kobo|price|vat|amount|naira|currency|discount|subtotal|balance/i.test(k));
  assert.deepEqual(bad, []);
  assert.equal(JSON.stringify(s).includes('₦'), false);
  assert.deepEqual([r.subtotal_kobo, r.discount_kobo, r.base_kobo, r.vat_kobo, r.total_kobo, r.discount_value, r.vat_enabled, r.payment_terms_days],
    [null, null, null, null, null, null, false, null]);

  const text = (await q('select snapshot::text as s from documents where id = $1', [d.id]))[0].s;
  assert.equal(r.snapshot_hash, sha(r.prev_hash + '|' + text));
  assert.equal((await q('select verify_snapshot_chain() as ok'))[0].ok, true);
  assert.equal((await q("select count(*)::int as n from render_jobs where document_id = $1 and reason = 'issue' and status = 'queued'", [d.id]))[0].n, 1);
  assert.equal((await q("select count(*)::int as n from audit_log where action = 'ISSUE_WAYBILL' and subject = $1", [d.id]))[0].n, 1);

  // Issuing again returns the same number and writes nothing.
  const after = await counts();
  assert.equal(await issueAs(disp, d.id), number);
  assert.equal(await issueAs(owner, d.id), number);
  assert.deepEqual(await counts(), after);
  assert.equal(await wbCounter(YEAR), before + 1);

  // Issued content is frozen everywhere.
  await assert.rejects(() => wbSave(staff, d.id, mk()), /STATUS_NOT_EDITABLE/);
  await assert.rejects(() => db.exec(`update waybills set driver_name = 'X' where document_id = '${d.id}'`), /DOCUMENT_IMMUTABLE/);
  await assert.rejects(() => db.exec(`update waybill_lines set qty_milli = 1 where document_id = '${d.id}'`), /DOCUMENT_IMMUTABLE/);
  await assert.rejects(() => db.exec(`delete from waybill_lines where document_id = '${d.id}'`), /DOCUMENT_IMMUTABLE/);
  await assert.rejects(() => db.exec(`insert into waybill_lines(document_id, position, description, qty_milli, unit) values ('${d.id}', 9, 'x', 1, 'kg')`), /DOCUMENT_IMMUTABLE/);
  await assert.rejects(() => db.exec(`update documents set notes = 'changed' where id = '${d.id}'`), /DOCUMENT_IMMUTABLE/);
  await assert.rejects(() => db.exec(`delete from documents where id = '${d.id}'`), /DOCUMENT_IMMUTABLE/);
  // Tampering with the frozen snapshot is detected by the chain.
  await db.exec('alter table documents disable trigger documents_guard_row');
  await db.exec(`update documents set snapshot = jsonb_set(snapshot, '{totals,line_count}', '99') where id = '${d.id}'`);
  await db.exec('alter table documents enable trigger documents_guard_row');
  assert.equal((await q('select verify_snapshot_chain() as ok'))[0].ok, false);
  await db.exec('alter table documents disable trigger documents_guard_row');
  await db.exec(`update documents set snapshot = jsonb_set(snapshot, '{totals,line_count}', '4') where id = '${d.id}'`);
  await db.exec('alter table documents enable trigger documents_guard_row');
  assert.equal((await q('select verify_snapshot_chain() as ok'))[0].ok, true);
});

await t('W4 authority and states: submit, return, issue rules; generic document RPCs refuse waybills; read-only mode; visibility', async () => {
  const draft = await wbSave(staff, null, mk());
  const ghostPending = await wbSave(staff, null, mk());
  // Staff lacks waybill.issue: must submit, and cannot issue.
  await assert.rejects(() => issueAs(staff, draft.id), /CAPABILITY_DENIED/);
  await assert.rejects(() => issueAs(clerk, draft.id), /CAPABILITY_DENIED/);
  await assert.rejects(() => issueAs(acct, draft.id), /CAPABILITY_DENIED/);
  await assert.rejects(() => issueAs(who(NOBODY), draft.id), /CAPABILITY_DENIED/);
  // A dispatcher cannot issue someone else's DRAFT (the creator must submit first)...
  await assert.rejects(() => issueAs(disp, draft.id), /STATUS_NOT_ISSUABLE/);
  await assert.rejects(() => issueAs(self, draft.id), /STATUS_NOT_ISSUABLE/);
  // ...nor can anyone else submit it.
  await assert.rejects(() => staff2('select submit_waybill($1)', [draft.id]), /NOT_YOUR_DRAFT/);
  await assert.rejects(() => disp('select submit_waybill($1)', [draft.id]), /CAPABILITY_DENIED/);
  // Submit checks completeness.
  const noDate = await wbSave(staff, null, { customer_id: K, lines: [L('Item', 1000)] });
  await assert.rejects(() => staff('select submit_waybill($1)', [noDate.id]), /DELIVERY_DATE_REQUIRED/);
  const noLines = await wbSave(staff, null, { customer_id: K, delivery_date: addDays(today, 1) });
  await assert.rejects(() => staff('select submit_waybill($1)', [noLines.id]), /LINES_COUNT/);
  await assert.rejects(() => issueAs(owner, noLines.id), /LINES_COUNT/);
  await assert.rejects(() => issueAs(owner, noDate.id), /DELIVERY_DATE_REQUIRED/);
  await assert.rejects(() => staff('select submit_waybill($1)', ['11111111-1111-1111-1111-111111111111']), /DOCUMENT_NOT_FOUND/);

  await staff('select submit_waybill($1)', [draft.id]);
  await assert.rejects(() => staff('select submit_waybill($1)', [draft.id]), /STATUS_NOT_SUBMITTABLE/);
  await assert.rejects(() => wbSave(staff, draft.id, mk()), /STATUS_NOT_EDITABLE/);
  // Return: waybill.issue holders and the Owner, with a reason; the creator may edit again.
  await assert.rejects(() => staff('select return_waybill($1, $2)', [draft.id, 'Fix address']), /CAPABILITY_DENIED/);
  await assert.rejects(() => disp('select return_waybill($1, $2)', [draft.id, '  ']), /REASON_REQUIRED/);
  await assert.rejects(() => disp('select return_waybill($1, $2)', [noDate.id, 'x']), /STATUS_NOT_RETURNABLE/);
  await disp('select return_waybill($1, $2)', [draft.id, 'Fix the delivery address']);
  const ret = await doc(draft.id);
  assert.deepEqual([ret.status, ret.return_reason, ret.returned_by], ['draft', 'Fix the delivery address', DISP]);
  await wbSave(staff, draft.id, mk({ delivery_address: 'Corrected address, Port Harcourt' }));
  await staff('select submit_waybill($1)', [draft.id]);
  // Visibility: another staff member sees nothing of it; the dispatcher sees the submitted one but not drafts.
  assert.equal((await staff2("select count(*)::int as n from documents where doc_type = 'waybill'"))[0].n, 0);
  assert.equal((await staff2("select count(*)::int as n from waybills"))[0].n, 0);
  const seen = (await disp("select id from documents where doc_type = 'waybill'")).map((x) => x.id);
  assert.ok(seen.includes(draft.id) && seen.includes(WB1));
  assert.ok(!seen.includes(noDate.id) && !seen.includes(ghostPending.id));                        // other people's drafts stay private
  assert.ok((await disp('select count(*)::int as n from waybill_lines where document_id = $1', [draft.id]))[0].n > 0);
  assert.equal((await clerk("select count(*)::int as n from documents where doc_type = 'waybill' and status = 'draft'"))[0].n, 0);
  const number = await issueAs(disp, draft.id);                                                   // pending: any holder issues
  assert.match(number, new RegExp(`^WB-\\d{4}-\\d{4}$`));
  assert.equal((await doc(draft.id)).address ?? null, null);
  // A creator who holds waybill.issue may issue their own draft; the Owner may issue any draft.
  const mine = await wbSave(self, null, mk());
  assert.match(await issueAs(self, mine.id), /^WB-/);
  const forOwner = await wbSave(staff2, null, mk());
  assert.match(await issueAs(owner, forOwner.id), /^WB-/);

  // The generic document RPCs never act on a waybill.
  const g = await wbSave(staff, null, mk());
  await assert.rejects(() => owner('select approve_and_issue($1)', [g.id]), /LINES_COUNT/);
  await assert.rejects(() => staff('select submit_document($1)', [g.id]), /LINES_COUNT/);
  await assert.rejects(() => owner('select void_document($1, $2)', [g.id, 'x']), /STATUS_NOT_VOIDABLE/);
  await assert.rejects(() => owner('select void_document($1, $2)', [forOwner.id, 'x']), /STATUS_TRANSITION_INVALID/);   // cancel is the only way out
  await assert.rejects(() => owner('select save_draft(null, $1::jsonb)', [JSON.stringify({ doc_type: 'waybill', customer_id: K })]), /DOC_TYPE_INVALID/);
  assert.equal((await doc(g.id)).status, 'draft');

  // A missing business name blocks issue and consumes no number.
  const nb = await wbSave(owner, null, mk());
  await db.exec('create table bs_backup as select * from business_settings; delete from business_settings');
  const c0 = await counts();
  await assert.rejects(() => issueAs(owner, nb.id), /BUSINESS_NAME_MISSING/);
  assert.deepEqual(await counts(), c0);
  await db.exec('insert into business_settings select * from bs_backup; drop table bs_backup');

  // Read-only mode refuses every waybill write.
  const ro = await wbSave(staff, null, mk());
  await staff('select submit_waybill($1)', [ro.id]);
  await setSub(new Date(Date.now() - 864e5).toISOString());
  await assert.rejects(() => wbSave(staff, null, mk()), /ACCESS_/);
  await assert.rejects(() => issueAs(owner, ro.id), /ACCESS_/);
  await assert.rejects(() => disp('select return_waybill($1, $2)', [ro.id, 'x']), /ACCESS_/);
  await assert.rejects(() => clerk('select mark_waybill_delivered($1, $2, null, now())', [WB1, 'Ngozi']), /ACCESS_/);
  await assert.rejects(() => owner('select cancel_waybill($1, $2)', [WB1, 'x']), /ACCESS_/);
  await assert.rejects(() => owner('select duplicate_waybill($1)', [WB1]), /ACCESS_/);
  await setSub('2099-01-01T00:00:00Z');
});

await t('W5 delivery date against the issue date uses the Lagos date; numbering by Lagos year, gapless; failures consume no number', async () => {
  const core = (id, iso) => sup(OWNER, 'select issue_waybill_core($1::uuid, $2::timestamptz) as n', [id, iso]).then((r) => r[0].n);
  const D = addDays(today, 10);
  const draft = await wbSave(owner, null, mk({ delivery_date: D }));
  const c0 = await counts();
  await assert.rejects(() => core(draft.id, `${addDays(D, 1)}T10:00:00Z`), /DELIVERY_DATE_BEFORE_ISSUE/);          // issued the day after the delivery date
  await assert.rejects(() => core(draft.id, `${D}T23:30:00Z`), /DELIVERY_DATE_BEFORE_ISSUE/);                       // 00:30 next day in Lagos
  assert.deepEqual(await counts(), c0);
  const iso = `${addDays(D, -1)}T23:30:00Z`;                                                                          // 00:30 on D in Lagos: same day as delivery
  const y = lagosYearOf(iso);
  const prior = await wbCounter(y);
  const n1 = await core(draft.id, iso);
  assert.equal(n1, `WB-${y}-${pad(prior + 1)}`);
  assert.equal((await q('select issue_date::text as d from documents where id = $1', [draft.id]))[0].d, D);
  assert.equal(await core(draft.id, `${D}T12:00:00Z`), n1);                                                           // a retry later returns the same number

  // Year boundary: Lagos is UTC+1, so 23:30Z on 31 Dec is already 1 January.
  const mkIn = (date) => wbSave(owner, null, mk({ delivery_date: date }));
  const a = await mkIn(`${YEAR + 1}-01-05`); const b = await mkIn(`${YEAR + 1}-12-31`); const c = await mkIn(`${YEAR + 2}-01-05`);
  const p1 = await wbCounter(YEAR + 1); const p2 = await wbCounter(YEAR + 2);
  assert.equal(await core(a.id, `${YEAR}-12-31T23:30:00Z`), `WB-${YEAR + 1}-${pad(p1 + 1)}`);
  assert.equal((await q('select issue_date::text as d from documents where id = $1', [a.id]))[0].d, `${YEAR + 1}-01-01`);
  assert.equal(await core(b.id, `${YEAR + 1}-12-31T22:59:59Z`), `WB-${YEAR + 1}-${pad(p1 + 2)}`);                      // 23:59:59 on 31 Dec in Lagos
  assert.equal(await core(c.id, `${YEAR + 1}-12-31T23:00:00Z`), `WB-${YEAR + 2}-${pad(p2 + 1)}`);                      // midnight: new year, new sequence
  assert.equal(await wbCounter(YEAR + 1), p1 + 2);
  // Draft saving never accepts a past delivery date (server date, no backdating).
  await assert.rejects(() => wbSave(owner, null, mk({ delivery_date: addDays(today, -1) })), /DELIVERY_DATE_PAST/);
  assert.ok((await wbSave(owner, null, mk({ delivery_date: today }))).id);                                            // today is allowed
});

await t('W6 mark delivered: Owner or waybill.deliver, issued only, receiver name and a time between issue and now; then the waybill cannot be cancelled', async () => {
  const d = await wbSave(owner, null, mk());
  await assert.rejects(() => clerk('select mark_waybill_delivered($1, $2, null, now())', [d.id, 'Ngozi']), /STATUS_NOT_DELIVERABLE/);   // a draft
  await issueAs(owner, d.id);
  const issuedAt = (await doc(d.id)).issued_at;
  const iso = (ms) => new Date(ms).toISOString();
  const mark = (fn, name, phone, at) => fn('select mark_waybill_delivered($1, $2, $3, $4::timestamptz)', [d.id, name, phone, at]);
  await assert.rejects(() => mark(staff, 'Ngozi', null, iso(Date.now())), /CAPABILITY_DENIED/);
  await assert.rejects(() => mark(acct, 'Ngozi', null, iso(Date.now())), /CAPABILITY_DENIED/);
  await assert.rejects(() => mark(clerk, '  ', null, iso(Date.now())), /RECEIVER_NAME_REQUIRED/);
  await assert.rejects(() => mark(clerk, 'x'.repeat(101), null, iso(Date.now())), /NAME_TOO_LONG/);
  await assert.rejects(() => mark(clerk, 'Ngozi', '0123456789', iso(Date.now())), /PHONE_INVALID/);
  await assert.rejects(() => mark(clerk, 'Ngozi', null, null), /DELIVERED_AT_REQUIRED/);
  await assert.rejects(() => mark(clerk, 'Ngozi', null, iso(issuedAt.getTime() - 3600e3)), /DELIVERED_BEFORE_ISSUE/);
  await assert.rejects(() => mark(clerk, 'Ngozi', null, iso(Date.now() + 864e5)), /DELIVERED_IN_FUTURE/);
  assert.equal((await doc(d.id)).status, 'issued');
  assert.equal((await q('select count(*)::int as n from waybill_deliveries'))[0].n, 0);
  const frozen = (await doc(d.id)).snapshot_hash;
  await mark(clerk, ' Ngozi Eze ', '0903 123 4567', iso(issuedAt.getTime()));                                       // exactly the issue time is allowed
  const dd = await doc(d.id);
  assert.equal(dd.status, 'delivered');
  assert.equal(dd.snapshot_hash, frozen);                                                                            // the snapshot is never touched
  const rec = (await q('select receiver_name, receiver_phone, delivered_at, recorded_by from waybill_deliveries where document_id = $1', [d.id]))[0];
  assert.deepEqual([rec.receiver_name, rec.receiver_phone, rec.delivered_at.getTime(), rec.recorded_by], ['Ngozi Eze', '+2349031234567', issuedAt.getTime(), CLERK]);
  assert.equal((await q("select count(*)::int as n from audit_log where action = 'DELIVER_WAYBILL' and subject = $1", [d.id]))[0].n, 1);
  await assert.rejects(() => mark(clerk, 'Ngozi', null, iso(Date.now())), /ALREADY_DELIVERED/);
  await assert.rejects(() => owner('select cancel_waybill($1, $2)', [d.id, 'Wrong customer']), /WAYBILL_DELIVERED/);
  await assert.rejects(() => db.exec(`update waybill_deliveries set receiver_name = 'X'`), /INSERT_ONLY_TABLE/);
  await assert.rejects(() => db.exec(`delete from waybill_deliveries`), /INSERT_ONLY_TABLE/);
  await assert.rejects(() => db.exec(`update documents set status = 'issued' where id = '${d.id}'`), /STATUS_TRANSITION_INVALID/);
  // The Owner and a dispatcher holding waybill.deliver may also deliver.
  const d2 = await wbSave(owner, null, mk()); await issueAs(owner, d2.id);
  await owner('select mark_waybill_delivered($1, $2, null, now())', [d2.id, 'Receiver One']);
  const d3 = await wbSave(owner, null, mk()); await issueAs(owner, d3.id);
  await disp('select mark_waybill_delivered($1, $2, null, now())', [d3.id, 'Receiver Two']);
  assert.equal((await q('select verify_snapshot_chain() as ok'))[0].ok, true);
});

await t('W7 cancel: Owner only with a reason, issued only; number kept and never reused; frozen content intact', async () => {
  const d = await wbSave(owner, null, mk());
  await assert.rejects(() => owner('select cancel_waybill($1, $2)', [d.id, 'x']), /STATUS_NOT_CANCELLABLE/);          // a draft
  const number = await issueAs(owner, d.id);
  const frozen = (await doc(d.id)).snapshot_hash;
  for (const fn of [disp, clerk, staff, self, acct]) await assert.rejects(() => fn('select cancel_waybill($1, $2)', [d.id, 'Customer cancelled']), /CAPABILITY_DENIED/);
  await assert.rejects(() => owner('select cancel_waybill($1, $2)', [d.id, '  ']), /REASON_REQUIRED/);
  await assert.rejects(() => owner('select cancel_waybill($1, $2)', ['11111111-1111-1111-1111-111111111111', 'x']), /DOCUMENT_NOT_FOUND/);
  const y = Number(number.split('-')[1]); const seq = Number(number.split('-')[2]);
  await owner('select cancel_waybill($1, $2)', [d.id, 'Customer cancelled the order']);
  const c = await doc(d.id);
  assert.deepEqual([c.status, c.number, c.void_reason, c.voided_by, c.snapshot_hash], ['cancelled', number, 'Customer cancelled the order', OWNER, frozen]);
  assert.equal((await q("select count(*)::int as n from audit_log where action = 'CANCEL_WAYBILL' and subject = $1", [d.id]))[0].n, 1);
  await assert.rejects(() => owner('select cancel_waybill($1, $2)', [d.id, 'again']), /STATUS_NOT_CANCELLABLE/);
  await assert.rejects(() => issueAs(owner, d.id), /STATUS_NOT_ISSUABLE/);
  await assert.rejects(() => clerk('select mark_waybill_delivered($1, $2, null, now())', [d.id, 'Ngozi']), /STATUS_NOT_DELIVERABLE/);
  await assert.rejects(() => db.exec(`update documents set status = 'issued' where id = '${d.id}'`), /STATUS_TRANSITION_INVALID/);
  await assert.rejects(() => db.exec(`update documents set status = 'void' where id = '${d.id}'`), /STATUS_TRANSITION_INVALID/);
  await assert.rejects(() => db.exec(`update documents set void_reason = 'edited' where id = '${d.id}'`), /DOCUMENT_IMMUTABLE/);
  // The retired number is never reused.
  const next = await wbSave(owner, null, mk());
  assert.equal(await issueAs(owner, next.id), `WB-${y}-${pad(seq + 1)}`);
  assert.equal((await q('select verify_snapshot_chain() as ok'))[0].ok, true);
});

await t('W8 dispatch cap against the source (D24): over-dispatch only with a typed, audited reason; cancelled frees quantity; drafts do not count; voided source blocks new waybills', async () => {
  const invId = await mkInvoice(K, [['Cement 50kg', 10000, 500000], ['Sharp sand', 4000, 250000]], STAFF);     // created by STAFF
  const st0 = (await staff('select waybill_dispatch_status($1) as r', [invId]))[0].r;
  assert.deepEqual(st0.lines.map((x) => [x.position, x.description, x.ordered_milli, x.dispatched_milli, x.remaining_milli]),
    [[1, 'Cement 50kg', '10000', '0', '10000'], [2, 'Sharp sand', '4000', '0', '4000']]);
  assert.equal(st0.customer_id, K);
  assert.equal(st0.delivery_address, '45 Sample Street, Port Harcourt');
  assert.equal(/kobo|price|vat|amount|total/i.test(JSON.stringify(st0)), false);                                // prices are never copied
  // IDOR: another staff member cannot read someone else's invoice through this door.
  await assert.rejects(() => staff2('select waybill_dispatch_status($1)', [invId]), /SOURCE_NOT_FOUND/);
  await assert.rejects(() => wbSave(staff2, null, mk({ customer_id: undefined, source_document_id: invId })), /SOURCE_NOT_FOUND/);
  await assert.rejects(() => who(NOBODY)('select waybill_dispatch_status($1)', [invId]), /SOURCE_NOT_FOUND|NOT_AUTHENTICATED|CAPABILITY_DENIED/);
  assert.equal((await owner('select waybill_dispatch_status($1) as r', [invId]))[0].r.source_id, invId);
  // Source rules.
  const other = await cust('Other Customer Ltd');
  await assert.rejects(() => wbSave(owner, null, mk({ customer_id: other, source_document_id: invId })), /SOURCE_CUSTOMER_MISMATCH/);
  await assert.rejects(() => wbSave(owner, null, mk({ source_document_id: invId, lines: [L('Cement', 1000, 'bags', { source_position: 3 })] })), /SOURCE_LINE_INVALID/);
  const draftInv = (await owner('select save_draft(null, $1::jsonb) as r', [JSON.stringify({ doc_type: 'invoice', customer_id: K, payment_terms_days: 14, vat_enabled: false,
    lines: [{ description: 'D', qty_milli: '1000', unit_kobo: '100' }] })]))[0].r.id;
  await assert.rejects(() => wbSave(owner, null, mk({ source_document_id: draftInv })), /SOURCE_NOT_FOUND/);       // issued documents only
  await assert.rejects(() => wbSave(owner, null, mk({ source_document_id: WB1 })), /SOURCE_NOT_FOUND/);           // a waybill is not a source

  const fromSrc = (qty1, extra = {}) => ({ source_document_id: invId, delivery_date: addDays(today, 2), lines: [L('Cement 50kg', qty1, 'bags', { source_position: 1 })], ...extra });
  const w1 = await wbSave(staff, null, fromSrc(7000));
  assert.deepEqual(w1.over_source_positions, []);
  assert.equal((await q('select customer_id from documents where id = $1', [w1.id]))[0].customer_id, K);          // customer taken from the source
  await staff('select submit_waybill($1)', [w1.id]);
  await issueAs(disp, w1.id);
  const status = async () => (await owner('select waybill_dispatch_status($1) as r', [invId]))[0].r.lines[0];
  assert.deepEqual([(await status()).dispatched_milli, (await status()).remaining_milli], ['7000', '3000']);

  // 5,000 more would exceed the ordered 10,000: allowed only with a typed reason.
  const w2 = await wbSave(owner, null, fromSrc(5000));
  assert.deepEqual(w2.over_source_positions, [1]);
  const c0 = await counts();
  await assert.rejects(() => issueAs(owner, w2.id), /DISPATCH_EXCEEDS_SOURCE/);
  assert.deepEqual(await counts(), c0);                                                                            // no number consumed
  await wbSave(owner, w2.id, fromSrc(5000, { over_dispatch_reason: '   ' }));
  await assert.rejects(() => issueAs(owner, w2.id), /DISPATCH_EXCEEDS_SOURCE/);                                    // a blank reason does not count
  await wbSave(owner, w2.id, fromSrc(5000, { over_dispatch_reason: 'Customer asked for 2 extra bags to cover breakage' }));
  const n2 = await issueAs(owner, w2.id);
  const s2 = (await doc(w2.id)).snapshot;
  assert.deepEqual(s2.dispatch, { exceeds_source: true, positions: [1], reason: 'Customer asked for 2 extra bags to cover breakage' });
  const au = (await q("select after from audit_log where action = 'ISSUE_WAYBILL' and subject = $1", [w2.id]))[0].after;
  assert.deepEqual([au.exceeds_source, au.over_dispatch_reason, au.number], [true, 'Customer asked for 2 extra bags to cover breakage', n2]);
  assert.deepEqual([(await status()).dispatched_milli, (await status()).remaining_milli], ['12000', '0']);
  // Cancelling frees the quantity; a draft never counts; an exact fit needs no reason; delivered still counts.
  await owner('select cancel_waybill($1, $2)', [w2.id, 'Sent in error']);
  assert.deepEqual([(await status()).dispatched_milli, (await status()).remaining_milli], ['7000', '3000']);
  const w3 = await wbSave(owner, null, fromSrc(3000));
  assert.deepEqual([(await status()).dispatched_milli], ['7000']);
  assert.deepEqual(w3.over_source_positions, []);
  await issueAs(owner, w3.id);
  assert.deepEqual([(await status()).dispatched_milli, (await status()).remaining_milli], ['10000', '0']);
  await owner('select mark_waybill_delivered($1, $2, null, now())', [w3.id, 'Receiver']);
  assert.equal((await status()).dispatched_milli, '10000');
  const w4 = await wbSave(owner, null, fromSrc(1));
  assert.deepEqual(w4.over_source_positions, [1]);                                                                 // one thousandth over
  // A free-text line with no source link is never capped.
  const free = await wbSave(owner, null, fromSrc(1, { lines: [L('Extra pallets', 99999, 'pcs')] }));
  assert.deepEqual(free.over_source_positions, []);

  // A voided source: existing waybills stay, new ones are blocked, and a draft made before the void cannot be issued.
  const inv2 = await mkInvoice(K, [['Paint', 5000, 100000]]);
  const pre = await wbSave(owner, null, { source_document_id: inv2, delivery_date: addDays(today, 2), lines: [L('Paint', 1000, 'litres', { source_position: 1 })] });
  const issued = await wbSave(owner, null, { source_document_id: inv2, delivery_date: addDays(today, 2), lines: [L('Paint', 1000, 'litres', { source_position: 1 })] });
  await issueAs(owner, issued.id);
  await db.exec(`update business_settings set short_pay_cap_kobo = short_pay_cap_kobo`);                              // (no-op, keeps settings untouched)
  // The invoice has no payments or credit notes, so it may be voided.
  // A waybill-only invoice with no payments is voidable; the waybill stays.
  await owner('select void_document($1, $2)', [inv2, 'Customer cancelled the order']);
  assert.equal((await doc(issued.id)).status, 'issued');
  await assert.rejects(() => wbSave(owner, null, { source_document_id: inv2, delivery_date: addDays(today, 2), lines: [L('Paint', 1000, 'litres')] }), /SOURCE_VOID/);
  await assert.rejects(() => issueAs(owner, pre.id), /SOURCE_VOID/);
  await assert.rejects(() => owner('select submit_waybill($1)', [pre.id]), /NOT_YOUR_DRAFT|SOURCE_VOID/);
  assert.equal((await owner('select waybill_dispatch_status($1) as r', [inv2]))[0].r.source_status, 'void');
  // A quotation can be a source too.
  const quote = (await owner('select save_draft(null, $1::jsonb) as r', [JSON.stringify({ doc_type: 'quotation', customer_id: K, valid_until: '2099-01-31', vat_enabled: false,
    lines: [{ description: 'Boards', qty_milli: '8000', unit_kobo: '300000' }] })]))[0].r.id;
  await owner('select approve_and_issue($1)', [quote]);
  const wq = await wbSave(owner, null, { source_document_id: quote, delivery_date: addDays(today, 2), lines: [L('Boards', 8000, 'pcs', { source_position: 1 })] });
  await issueAs(owner, wq.id);
  assert.equal((await doc(wq.id)).snapshot.document.source_type, 'quotation');
  assert.equal((await doc(wq.id)).snapshot.document.source_number, (await doc(quote)).number);
  assert.equal((await doc(quote)).status, 'issued');                                                              // the quotation stays unchanged
  assert.equal((await doc(w1.id)).snapshot.document.source_number, (await doc(invId)).number);
});

await t('W9 duplicate: a new draft with the same content; consumes nothing; delivery date, receiver and over-dispatch reason cleared; visibility respected', async () => {
  const src = await wbSave(staff, null, { customer_id: K, delivery_address: 'Plot 5, Trans-Amadi', delivery_date: addDays(today, 2), driver_name: 'Emeka', vehicle_number: 'abc 123de',
    receiver_name: 'Ngozi', over_dispatch_reason: 'Extra', notes: 'Call first', lines: [L('Cement', 10000, 'bags', { remarks: 'dry' }), L('Tiles', 5000, 'cartons')] });
  await staff('select submit_waybill($1)', [src.id]);
  const number = await issueAs(disp, src.id);
  const c0 = await counts();
  await assert.rejects(() => staff2('select duplicate_waybill($1)', [src.id]), /DOCUMENT_NOT_FOUND/);
  await assert.rejects(() => disp('select duplicate_waybill($1)', [src.id]), /CAPABILITY_DENIED/);
  await assert.rejects(() => staff('select duplicate_waybill($1)', ['11111111-1111-1111-1111-111111111111']), /DOCUMENT_NOT_FOUND/);
  const copy = (await staff('select duplicate_waybill($1) as id', [src.id]))[0].id;
  const after = await counts();
  assert.deepEqual([after.d, after.c, after.au, after.j], [c0.d + 1, c0.c, c0.au, c0.j]);                         // one draft more, nothing consumed
  const cd = await doc(copy);
  assert.deepEqual([cd.status, cd.number, cd.snapshot, cd.created_by, cd.customer_id, cd.notes], ['draft', null, null, STAFF, K, 'Call first']);
  const cw = (await q('select * from waybills where document_id = $1', [copy]))[0];
  assert.deepEqual([cw.delivery_address, cw.driver_name, cw.vehicle_number, cw.delivery_date, cw.receiver_name, cw.over_dispatch_reason],
    ['Plot 5, Trans-Amadi', 'Emeka', 'ABC 123DE', null, null, null]);
  assert.deepEqual((await q('select position, description, qty_milli::text as q, unit, remarks from waybill_lines where document_id = $1 order by position', [copy])).map((x) => [x.position, x.description, x.q, x.unit, x.remarks]),
    [[1, 'Cement', '10000', 'bags', 'dry'], [2, 'Tiles', '5000', 'cartons', null]]);
  assert.notEqual((await doc(src.id)).number, null);
  assert.equal((await doc(src.id)).number, number);                                                               // the original is untouched
  await assert.rejects(() => staff('select submit_waybill($1)', [copy]), /DELIVERY_DATE_REQUIRED/);               // the date must be set again
  const ownerCopy = (await owner('select duplicate_waybill($1) as id', [src.id]))[0].id;                           // the Owner can read everything
  assert.equal((await doc(ownerCopy)).created_by, OWNER);
});

await t('W10 privileges and the no-money rule: no direct writes, internal functions closed, a waybill row can never hold money', async () => {
  const id = '11111111-1111-1111-1111-111111111111';
  for (const sql of [
    "insert into waybills(document_id, deliver_to_name, delivery_address) values (gen_random_uuid(), $$x$$, $$y$$)",
    "insert into waybill_lines(document_id, position, description, qty_milli, unit) values (gen_random_uuid(), 1, $$x$$, 1, $$kg$$)",
    "insert into waybill_deliveries(document_id, receiver_name, delivered_at, recorded_by) values (gen_random_uuid(), $$x$$, now(), gen_random_uuid())",
    "insert into documents(doc_type, customer_id, created_by) values ($$waybill$$, gen_random_uuid(), gen_random_uuid())",
    'update waybills set driver_name = $$x$$', 'delete from waybill_lines', 'update waybill_lines set qty_milli = 1',
  ]) await assert.rejects(() => owner(sql), /permission denied/, sql);
  for (const sql of [`select issue_waybill_core('${id}', now())`, `select can_read_document('${id}')`, `select waybill_dispatched_qty('${id}', 1)`,
    `select waybill_over_positions('${id}')`, `select waybill_assert_ready('${id}', current_date, $$X$$)`]) {
    await assert.rejects(() => owner(sql), /permission denied/, sql);
    await assert.rejects(() => as(OWNER, 'anon', () => q(sql)), /permission denied/, sql);
  }
  for (const sql of [`select issue_waybill('${id}')`, `select save_waybill_draft(null, '{}')`, `select cancel_waybill('${id}', 'x')`,
    `select mark_waybill_delivered('${id}', 'x', null, now())`, `select submit_waybill('${id}')`, `select duplicate_waybill('${id}')`,
    `select waybill_dispatch_status('${id}')`, `select return_waybill('${id}', 'x')`]) {
    await assert.rejects(() => as(OWNER, 'anon', () => q(sql)), /permission denied/, sql);
  }
  // The database refuses money on a waybill row, even from a superuser.
  const d = await wbSave(owner, null, mk());
  for (const set of ['total_kobo = 5', 'subtotal_kobo = 5', 'vat_kobo = 1', 'base_kobo = 1', 'discount_kobo = 0', 'vat_enabled = true', 'payment_terms_days = 14', "discount_kind = 'percent', discount_value = 100"]) {
    await assert.rejects(() => db.exec(`update documents set ${set} where id = '${d.id}'`), /documents_waybill_no_money|violates check constraint/, set);
  }
  assert.equal((await doc(d.id)).total_kobo, null);
  // A waybill row cannot be turned into another type or state.
  const draftWb = (await wbSave(owner, null, mk())).id;
  await assert.rejects(() => db.exec(`update documents set status = 'delivered' where id = '${draftWb}'`), /STATUS_TRANSITION_INVALID|documents_check/);
  const inv = await mkInvoice(K, [['Item', 1000, 100]]);
  await assert.rejects(() => db.exec(`update documents set status = 'delivered' where id = '${inv}'`), /documents_waybill_states|STATUS_TRANSITION_INVALID/);
  await assert.rejects(() => db.exec(`update documents set status = 'cancelled' where id = '${inv}'`), /documents_waybill_states|STATUS_TRANSITION_INVALID/);
  // Payments, credit notes and receipts cannot be created against a waybill (they require an invoice).
  const wbIssued = (await q("select id from documents where doc_type = 'waybill' and status = 'issued' limit 1"))[0].id;
  await assert.rejects(() => owner('select issue_credit_note($1, $2::uuid, $3::jsonb, $4)', ['k1', wbIssued, JSON.stringify([{ description: 'x', qty_milli: '1000', unit_kobo: '100' }]), 'x']), /INVOICE_NOT_FOUND/);
  await assert.rejects(() => owner('select adjust_short_pay($1, $2)', [wbIssued, 'x']), /INVOICE_NOT_FOUND/);
  await assert.rejects(() => owner('select invoice_payment_status($1)', [wbIssued]), /INVOICE_NOT_FOUND/);
});

await t('W11 property: 30 random waybills (1 to 6 lines, mixed units) match an independent BigInt model of the totals by unit; a 500-line waybill; gapless numbers', async () => {
  let seed = 20261130;
  const rnd = () => { seed = (seed + 0x6D2B79F5) | 0; let x = Math.imul(seed ^ (seed >>> 15), 1 | seed); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; };
  const units = ['bags', 'cartons', 'pcs', 'kg', 'metres', 'litres'];
  const issuedNumbers = [];
  const startCounter = await wbCounter(YEAR);
  for (let n = 0; n < 30; n++) {
    const lines = Array.from({ length: 1 + Math.floor(rnd() * 6) }, () => [`Item ${n}`, rnd() < 0.1 ? 1000000000 : 1 + Math.floor(rnd() * 5000000), units[Math.floor(rnd() * units.length)]]);
    const d = await wbSave(owner, null, mk({ lines: lines.map(([desc, q2, u]) => L(desc, q2, u)) }));
    const number = await issueAs(owner, d.id);
    issuedNumbers.push(number);
    const model = new Map();
    for (const [, qty, u] of lines) model.set(u, (model.get(u) ?? 0n) + BigInt(qty));
    const want = [...model.entries()].map(([unit, qty]) => ({ unit, qty_milli: String(qty) }));
    const s = (await doc(d.id)).snapshot;
    assert.deepEqual(s.totals, { line_count: lines.length, quantities: want });
  }
  const seqs = issuedNumbers.map((x) => Number(x.split('-')[2]));
  assert.deepEqual(seqs, Array.from({ length: 30 }, (_, i) => startCounter + i + 1));                                // gapless, in order
  assert.equal(await wbCounter(YEAR), startCounter + 30);

  const big = await wbSave(owner, null, mk({ lines: Array.from({ length: 500 }, (_, i) => L(`Item ${i + 1}`, 1000 + i, i % 2 ? 'kg' : 'pcs')) }));
  const num = await issueAs(owner, big.id);
  const s = (await doc(big.id)).snapshot;
  assert.equal(s.lines.length, 500);
  assert.deepEqual(s.lines.map((x) => x.sn), Array.from({ length: 500 }, (_, i) => i + 1));                          // SN continues without gaps
  const kg = Array.from({ length: 500 }, (_, i) => i).filter((i) => i % 2).reduce((a, i) => a + BigInt(1000 + i), 0n);
  const pcs = Array.from({ length: 500 }, (_, i) => i).filter((i) => !(i % 2)).reduce((a, i) => a + BigInt(1000 + i), 0n);
  assert.deepEqual(s.totals, { line_count: 500, quantities: [{ unit: 'pcs', qty_milli: String(pcs) }, { unit: 'kg', qty_milli: String(kg) }] });
  assert.match(num, /^WB-/);

  // Every hash links to the previous one, recomputed here.
  const rows = await q('select chain_seq, prev_hash, snapshot_hash, snapshot::text as s from documents where chain_seq is not null order by chain_seq');
  let prev = '0'.repeat(64);
  for (const r of rows) { assert.equal(r.prev_hash, prev); assert.equal(r.snapshot_hash, sha(prev + '|' + r.s)); prev = r.snapshot_hash; }
  assert.equal((await q('select verify_snapshot_chain() as ok'))[0].ok, true);
});

console.log(`\n${passed} waybill test groups passed`);
assert.equal(passed, 11);
await db.close();
