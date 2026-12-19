// Settings (Playbook 10.1 settings.manage, 10.4 bank-detail protection, D20).
// Expected values are literals from the playbook; times are compared as numbers computed here, never by the SQL under test.
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import assert from 'node:assert/strict';

const OWNER = '00000000-0000-0000-0000-0000000000a1';
const STAFF = '00000000-0000-0000-0000-0000000000a2';
const ACCT = '00000000-0000-0000-0000-0000000000a7';
const DEV = '00000000-0000-0000-0000-0000000000dd';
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
const owner = who(OWNER); const staff = who(STAFF); const acct = who(ACCT); const dev = who(DEV);
const setSub = (periodEnd) => db.exec(`delete from subscription; insert into subscription(plan, current_period_end) values ('annual', '${periodEnd}')`);

await db.exec(`
  create schema auth;
  create table auth.users(id uuid primary key);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('app.uid', true), '')::uuid $$;
  create role anon nologin; create role authenticated nologin;
  grant usage on schema auth to anon, authenticated;
  grant execute on function auth.uid() to anon, authenticated;
  insert into auth.users(id) values ('${OWNER}'), ('${STAFF}'), ('${ACCT}'), ('${DEV}');
`);
for (const f of fs.readdirSync(new URL('../migrations/', import.meta.url)).sort()) {
  await db.exec(fs.readFileSync(new URL(`../migrations/${f}`, import.meta.url), 'utf8'));
}
await db.exec(`
  insert into commercial_config(trial_days, grace_days, reminder_days, price_notice_days) values (14, 7, '{30,7,1}', 30);
  insert into plan_prices(effective_from, annual_fee_kobo) values ('2000-01-01', 100000000);
  insert into profiles(user_id, full_name, role, role_id) values ('${OWNER}', 'Ngozi Eze', 'owner', (select id from roles where is_owner));
  insert into business_settings(business_name, address, registration_number, tin, phone, vat_enabled, vat_rate_bp, bank_name, account_name, account_number)
    values ('Hestrum Projects & Services Limited', '12 Example Road, Port Harcourt, Rivers State', 'RC 0000000', '00000000-0001', '+2348030000000', true, 750,
            'Example Bank Plc', 'Hestrum Projects & Services Limited', '0000000000');
  insert into platform_admins(user_id) values ('${DEV}');
`);
await setSub('2099-01-01T00:00:00Z');
const roleId = async (n) => (await q('select id from roles where name = $1', [n]))[0].id;
for (const [uid, name, role] of [[STAFF, 'Chinedu Eze', await roleId('Staff')], [ACCT, 'Tunde Ojo', await roleId('Accountant')]]) {
  await owner('select assign_role($1, $2, $3)', [uid, name, role]);
}

const S = async () => (await q('select * from business_settings'))[0];
const counts = async () => (await q(`select (select count(*) from audit_log)::int as au, (select count(*) from owner_alerts)::int as al,
  (select count(*) from bank_detail_changes)::int as ch`))[0];
const last = async (action) => (await q('select * from audit_log where action = $1 order by id desc limit 1', [action]))[0];
const bank = (s) => [s.bank_name, s.account_name, s.account_number];
const OLD = ['Example Bank Plc', 'Hestrum Projects & Services Limited', '0000000000'];
const pendingRow = async () => (await q("select * from bank_detail_changes where status = 'pending'"))[0];
const branding = (doc, fn = owner, age) => fn('select save_branding($1::jsonb) as r', [JSON.stringify(doc)], age).then((r) => r[0].r);
const mkInvoice = async (lines = [['Item', 1000, 100000]]) => {
  const cust = (await owner('select create_customer($1, $2, null, null) as id', ['Settings Customer Ltd', '1 Road, Port Harcourt']))[0].id;
  const body = { doc_type: 'invoice', customer_id: cust, payment_terms_days: 14,
    lines: lines.map(([description, qty_milli, unit_kobo]) => ({ description, qty_milli: String(qty_milli), unit_kobo: String(unit_kobo) })) };
  const id = (await owner('select save_draft($1, $2::jsonb) as r', [null, JSON.stringify(body)]))[0].r.id;
  await owner('select approve_and_issue($1)', [id]);
  return (await q('select * from documents where id = $1', [id]))[0];
};

await t('S1 access: Owner only with fresh MFA and full access; no direct writes; internals closed', async () => {
  const calls = [
    ['select get_settings()', []],
    ['select save_branding($1::jsonb)', ['{"phone":"+2348031234567"}']],
    ['select set_vat($1, $2)', [true, 750]],
    ['select save_prefixes($1::jsonb)', ['{}']],
    ['select set_short_pay_cap($1)', [0]],
    ['select set_receipt_stamp_always_paid($1)', [false]],
    ['select request_bank_change($1, $2, $3)', ['Bank', 'Name', '0123456789']],
    ['select cancel_bank_change($1)', ['11111111-1111-1111-1111-111111111111']],
  ];
  const before = await counts(); const snap = await S();
  for (const [sql, params] of calls) {
    for (const fn of [staff, acct, dev, who(NOBODY)]) await assert.rejects(() => fn(sql, params), /CAPABILITY_DENIED/, sql);
    await assert.rejects(() => owner(sql, params, 4000), /MFA_REQUIRED/, sql);                       // MFA older than 5 minutes
    await assert.rejects(() => as(OWNER, 'anon', () => q(sql, params)), /permission denied/, sql);
  }
  assert.deepEqual(await counts(), before);
  assert.deepEqual(await S(), snap);
  for (const sql of ["update business_settings set vat_rate_bp = 1", "update business_settings set bank_name = 'X'", 'delete from business_settings',
    "insert into bank_detail_changes(bank_name, account_name, account_number, requested_by, effective_at) values ('a','b','0123456789', gen_random_uuid(), now())",
    'insert into owner_alerts(kind, payload) values ($$BANK_CHANGE_REQUESTED$$, $${}$$)']) {
    await assert.rejects(() => owner(sql), /permission denied/, sql);
    await assert.rejects(() => staff(sql), /permission denied/, sql);
  }
  for (const sql of ["select activate_due_bank_change(now())", 'select require_settings_manage()', 'select settings_snapshot()']) {
    await assert.rejects(() => owner(sql), /permission denied/, sql);
  }
  // Read-only mode (subscription over) refuses every settings write.
  await setSub(new Date(Date.now() - 30 * 864e5).toISOString());
  for (const [sql, params] of calls.slice(1)) await assert.rejects(() => owner(sql, params), /ACCESS_/, sql);
  await setSub('2099-01-01T00:00:00Z');
  assert.deepEqual(await counts(), before);
  const g = (await owner('select get_settings() as r'))[0].r;
  assert.equal(g.settings.business_name, 'Hestrum Projects & Services Limited');
  assert.equal(g.pending_bank_change, null);
  assert.equal('id' in g.settings, false);
});

await t('S2 branding: partial update keeps the rest, optional fields clear, name and address never blank, every limit, audited before and after', async () => {
  const before = await counts(); const snap = await S();
  const bad = [[{ business_name: '  ' }, /NAME_REQUIRED/], [{ business_name: null }, /NAME_REQUIRED/], [{ business_name: 'x'.repeat(201) }, /NAME_TOO_LONG/],
    [{ address: ' ' }, /ADDRESS_REQUIRED/], [{ address: 'x'.repeat(301) }, /ADDRESS_TOO_LONG/], [{ phone: 'x'.repeat(31) }, /PHONE_TOO_LONG/],
    [{ email: 'not-an-email' }, /EMAIL_INVALID/], [{ email: 'a@b' }, /EMAIL_INVALID/], [{ email: 'a b@c.com' }, /EMAIL_INVALID/],
    [{ email: `${'x'.repeat(195)}@c.com` }, /EMAIL_INVALID/], [{ registration_number: 'x'.repeat(51) }, /REGISTRATION_TOO_LONG/], [{ tin: 'x'.repeat(51) }, /TIN_TOO_LONG/]];
  for (const [d, re] of bad) {
    await assert.rejects(() => branding(d), re, JSON.stringify(d).slice(0, 40));
    assert.deepEqual(await counts(), before); assert.deepEqual(await S(), snap);                      // a failure changes nothing
  }
  for (const d of [null, [], 'x', 5]) await assert.rejects(() => owner('select save_branding($1::jsonb)', [JSON.stringify(d)]), /DOC_INVALID/);
  await assert.rejects(() => owner('select save_branding(null)'), /DOC_INVALID/);

  const r = await branding({ phone: ' 0803 000 0000 ', email: 'Accounts@Hestrum.example' });
  const s1 = await S();
  assert.deepEqual([s1.business_name, s1.address, s1.registration_number, s1.tin, s1.phone, s1.email],
    ['Hestrum Projects & Services Limited', '12 Example Road, Port Harcourt, Rivers State', 'RC 0000000', '00000000-0001', '0803 000 0000', 'Accounts@Hestrum.example']);
  assert.equal(r.phone, '0803 000 0000');
  assert.equal('id' in r, false);
  const au = await last('SETTINGS_BRANDING');
  assert.deepEqual([au.actor, au.before.phone, au.after.phone, au.before.email, au.after.email], [OWNER, '+2348030000000', '0803 000 0000', null, 'Accounts@Hestrum.example']);
  // Optional fields clear with null or blank; the name and address are replaced and trimmed.
  await branding({ phone: null, email: '', registration_number: '   ', tin: null, business_name: '  Hestrum Projects Ltd ', address: ' 1 New Road ' });
  const s2 = await S();
  assert.deepEqual([s2.business_name, s2.address, s2.phone, s2.email, s2.registration_number, s2.tin], ['Hestrum Projects Ltd', '1 New Road', null, null, null, null]);
  // Boundary lengths are accepted. A 200-character name cannot print on the stamp (D25, migration 0030), so it is only accepted while a short stamp name is set.
  await q("update signature_settings set stamp_name = 'Hestrum'");                                  // set directly: this test counts audit rows
  await branding({ business_name: 'n'.repeat(200), address: 'a'.repeat(300), phone: 'p'.repeat(30), registration_number: 'r'.repeat(50), tin: 't'.repeat(50), email: `${'x'.repeat(190)}@c.com` });
  assert.equal((await S()).business_name.length, 200);
  await q("update signature_settings set stamp_name = null");
  await branding({ business_name: 'Hestrum Projects & Services Limited', address: '12 Example Road, Port Harcourt, Rivers State', phone: '+2348030000000',
    registration_number: 'RC 0000000', tin: '00000000-0001', email: null });
  assert.equal((await q("select count(*)::int as n from audit_log where action = 'SETTINGS_BRANDING'"))[0].n, 4);
  assert.deepEqual(await counts(), { ...before, au: before.au + 4 });                                // no alert, no bank change
});

await t('S3 VAT master and rate: bounds, audited, and an issued document keeps its frozen VAT', async () => {
  const inv = await mkInvoice();
  assert.equal(inv.snapshot.totals.vat_rate_bp ?? inv.snapshot.vat?.rate_bp ?? 750, 750);
  const frozen = inv.snapshot_hash; const frozenText = JSON.stringify(inv.snapshot);
  const before = await counts();
  for (const [e, r, re] of [[null, 750, /VAT_FLAG_REQUIRED/], [true, null, /VAT_RATE_INVALID/], [true, -1, /VAT_RATE_INVALID/], [true, 10001, /VAT_RATE_INVALID/]]) {
    await assert.rejects(() => owner('select set_vat($1, $2)', [e, r]), re);
  }
  assert.deepEqual(await counts(), before);
  assert.deepEqual([(await S()).vat_enabled, (await S()).vat_rate_bp], [true, 750]);
  const r = (await owner('select set_vat($1, $2) as r', [false, 500]))[0].r;
  assert.deepEqual([r.vat_enabled, r.vat_rate_bp], [false, 500]);
  const au = await last('SETTINGS_VAT');
  assert.deepEqual([au.before.vat_enabled, au.before.vat_rate_bp, au.after.vat_enabled, au.after.vat_rate_bp], [true, 750, false, 500]);
  const again = (await q('select * from documents where id = $1', [inv.id]))[0];
  assert.equal(again.snapshot_hash, frozen);                                                          // the issued document never moves
  assert.equal(JSON.stringify(again.snapshot), frozenText);
  assert.equal((await q('select verify_snapshot_chain() as ok'))[0].ok, true);
  await owner('select set_vat($1, $2)', [true, 0]);                                                   // 0 and 10000 are the limits
  await owner('select set_vat($1, $2)', [true, 10000]);
  await owner('select set_vat($1, $2)', [true, 750]);
  assert.equal((await q("select count(*)::int as n from audit_log where action = 'SETTINGS_VAT'"))[0].n, 4);
});

await t('S4 prefixes: 2 to 6 capitals, all five different, never one already carried by another type; used for new numbers', async () => {
  const before = await counts(); const snap = await S();
  const p = (d) => owner('select save_prefixes($1::jsonb) as r', [JSON.stringify(d)]).then((r) => r[0].r);
  for (const [d, re] of [[{ invoice: 'a' }, /PREFIX_INVALID invoice/], [{ invoice: 'A' }, /PREFIX_INVALID invoice/], [{ receipt: 'ABCDEFG' }, /PREFIX_INVALID receipt/],
    [{ quotation: 'AB1' }, /PREFIX_INVALID quotation/], [{ credit_note: '' }, /PREFIX_INVALID credit_note/], [{ waybill: null }, /PREFIX_INVALID waybill/],
    [{ waybill: 5 }, /PREFIX_INVALID waybill/], [{ invoice: 'IN V' }, /PREFIX_INVALID invoice/],
    [{ receipt: 'ZZZ', credit_note: 'ZZZ' }, /PREFIX_DUPLICATE/], [{ invoice: 'QTN' }, /PREFIX_DUPLICATE/], [{ waybill: 'RCP' }, /PREFIX_DUPLICATE/]]) {
    await assert.rejects(() => p(d), re, JSON.stringify(d));
    assert.deepEqual(await counts(), before); assert.deepEqual(await S(), snap);
  }
  await assert.rejects(() => owner('select save_prefixes(null)'), /DOC_INVALID/);
  await assert.rejects(() => owner('select save_prefixes($1::jsonb)', ['[]']), /DOC_INVALID/);
  const inv1 = await mkInvoice();
  assert.match(inv1.number, /^INV-\d{4}-\d{4}$/);
  const r = await p({ invoice: 'BIL', waybill: 'DSP', receipt: ' RCT ' });
  assert.deepEqual([r.prefix_invoice, r.prefix_waybill, r.prefix_receipt, r.prefix_quotation, r.prefix_credit_note], ['BIL', 'DSP', 'RCT', 'QTN', 'CRN']);
  const au = await last('SETTINGS_PREFIXES');
  assert.deepEqual([au.before.prefix_invoice, au.after.prefix_invoice], ['INV', 'BIL']);
  const inv2 = await mkInvoice();
  assert.match(inv2.number, /^BIL-\d{4}-\d{4}$/);
  assert.equal(Number(inv2.number.split('-')[2]), Number(inv1.number.split('-')[2]) + 1);             // same counter, gapless
  // 'INV' now appears in an issued invoice number, so another type may not take it; the invoice type itself may go back.
  await assert.rejects(() => p({ quotation: 'INV' }), /PREFIX_IN_USE quotation/);
  await assert.rejects(() => p({ receipt: 'BIL' }), /PREFIX_IN_USE receipt/);
  assert.equal((await S()).prefix_quotation, 'QTN');
  await p({ invoice: 'INV' });
  assert.match((await mkInvoice()).number, /^INV-\d{4}-\d{4}$/);
  // A prefix nothing ever used is free to take (DSP was never on an issued number).
  const r2 = await p({ quotation: 'DSP', waybill: 'WBL' });
  assert.deepEqual([r2.prefix_quotation, r2.prefix_waybill], ['DSP', 'WBL']);
  await p({ quotation: 'QTN', waybill: 'WB', receipt: 'RCP' });
  const s = await S();
  assert.deepEqual([s.prefix_quotation, s.prefix_invoice, s.prefix_receipt, s.prefix_credit_note, s.prefix_waybill], ['QTN', 'INV', 'RCP', 'CRN', 'WB']);
  assert.equal(new Set([s.prefix_quotation, s.prefix_invoice, s.prefix_receipt, s.prefix_credit_note, s.prefix_waybill]).size, 5);
});

await t('S5 short-pay cap and receipt stamp wording (D20): bounds, audited', async () => {
  const before = await counts();
  for (const v of [null, -1, '1000000000001']) await assert.rejects(() => owner('select set_short_pay_cap($1)', [v]), /CAP_INVALID/);
  await assert.rejects(() => owner('select set_receipt_stamp_always_paid($1)', [null]), /FLAG_REQUIRED/);
  assert.deepEqual(await counts(), before);
  assert.equal(String((await S()).short_pay_cap_kobo), '0');
  const r = (await owner('select set_short_pay_cap($1) as r', [50000]))[0].r;
  assert.equal(String(r.short_pay_cap_kobo), '50000');
  assert.deepEqual([String((await last('SETTINGS_SHORT_PAY_CAP')).before.short_pay_cap_kobo), String((await last('SETTINGS_SHORT_PAY_CAP')).after.short_pay_cap_kobo)], ['0', '50000']);
  await owner('select set_short_pay_cap($1)', [1000000000000]);
  await owner('select set_short_pay_cap($1)', [0]);
  assert.equal((await S()).receipt_stamp_always_paid, false);
  await owner('select set_receipt_stamp_always_paid($1)', [true]);
  assert.equal((await S()).receipt_stamp_always_paid, true);
  const a = await last('SETTINGS_RECEIPT_STAMP');
  assert.deepEqual([a.before.receipt_stamp_always_paid, a.after.receipt_stamp_always_paid], [false, true]);
  await owner('select set_receipt_stamp_always_paid($1)', [false]);
  assert.equal((await S()).receipt_stamp_always_paid, false);
});

await t('S6 bank details, first-time setup: exempt from the delay, validated, audited; an identical request is refused', async () => {
  await db.exec('update business_settings set bank_name = null, account_name = null, account_number = null');
  const before = await counts();
  for (const [a, b, c, re] of [[' ', 'N', '0123456789', /BANK_NAME_REQUIRED/], [null, 'N', '0123456789', /BANK_NAME_REQUIRED/], ['x'.repeat(101), 'N', '0123456789', /BANK_NAME_TOO_LONG/],
    ['B', ' ', '0123456789', /ACCOUNT_NAME_REQUIRED/], ['B', 'x'.repeat(201), '0123456789', /ACCOUNT_NAME_TOO_LONG/],
    ['B', 'N', '123', /ACCOUNT_NUMBER_INVALID/], ['B', 'N', '01234567890', /ACCOUNT_NUMBER_INVALID/], ['B', 'N', 'abcdefghij', /ACCOUNT_NUMBER_INVALID/],
    ['B', 'N', null, /ACCOUNT_NUMBER_INVALID/], ['B', 'N', '012345678.', /ACCOUNT_NUMBER_INVALID/]]) {
    await assert.rejects(() => owner('select request_bank_change($1, $2, $3)', [a, b, c]), re);
    assert.deepEqual(await counts(), before);
  }
  const r = (await owner('select request_bank_change($1, $2, $3) as r', [' Example Bank Plc ', ' Hestrum Projects & Services Limited ', '0000-000 000']))[0].r;
  assert.deepEqual([r.status, r.change_id], ['applied', null]);
  assert.deepEqual(bank(await S()), OLD);                                                              // trimmed, separators removed
  const au = await last('BANK_FIRST_SETUP');
  assert.deepEqual([au.actor, au.before.bank_name, au.after.account_number], [OWNER, null, '0000000000']);
  assert.deepEqual(await counts(), { au: before.au + 1, al: before.al, ch: before.ch });              // no pending row, no alert
  await assert.rejects(() => owner('select request_bank_change($1, $2, $3)', ['Example Bank Plc', 'Hestrum Projects & Services Limited', '0000000000']), /BANK_UNCHANGED/);
});

let FIRST;
await t('S7 bank change: 24 hours, old details stay in use, one pending at a time, alert and audit, Owner can cancel; staff see nothing', async () => {
  const before = await counts();
  const t0 = Date.now();
  const r = (await owner('select request_bank_change($1, $2, $3) as r', ['New Bank Plc', 'Hestrum Projects & Services Limited', '1111111111']))[0].r;
  FIRST = r.change_id;
  assert.equal(r.status, 'pending');
  const row = await pendingRow();
  assert.equal(row.id, r.change_id);
  assert.equal(row.effective_at.getTime() - row.requested_at.getTime(), 24 * 3600 * 1000);            // exactly 24 hours
  assert.ok(Math.abs(row.requested_at.getTime() - t0) < 60000);
  assert.equal(row.requested_by, OWNER);
  assert.deepEqual(bank(await S()), OLD);                                                              // nothing changes yet
  const al = (await q("select * from owner_alerts where kind = 'BANK_CHANGE_REQUESTED'"))[0];
  assert.deepEqual([al.payload.change_id, al.payload.account_number, al.payload.bank_name], [FIRST, '1111111111', 'New Bank Plc']);
  const au = await last('BANK_CHANGE_REQUESTED');
  assert.deepEqual([au.subject, au.before.account_number, au.after.account_number], [FIRST, '0000000000', '1111111111']);
  assert.deepEqual(await counts(), { au: before.au + 1, al: before.al + 1, ch: before.ch + 1 });
  // A second request while one is pending is refused, even an identical one; the current details are untouched.
  await assert.rejects(() => owner('select request_bank_change($1, $2, $3)', ['Other', 'Name', '2222222222']), /BANK_CHANGE_PENDING/);
  await assert.rejects(() => owner('select request_bank_change($1, $2, $3)', ['New Bank Plc', 'Hestrum Projects & Services Limited', '1111111111']), /BANK_CHANGE_PENDING/);
  // A document issued while the change is pending carries the OLD details.
  const inv = await mkInvoice();
  assert.deepEqual([inv.snapshot.bank.bank_name, inv.snapshot.bank.account_number], ['Example Bank Plc', '0000000000']);
  // The pending banner reads the pending row; staff and others cannot read the table or the alerts.
  const g = (await owner('select get_settings() as r'))[0].r;
  assert.deepEqual([g.pending_bank_change.id, g.pending_bank_change.account_number], [FIRST, '1111111111']);
  assert.equal('requested_by' in g.pending_bank_change, false);
  for (const fn of [staff, acct, dev]) {
    assert.equal((await fn('select count(*)::int as n from bank_detail_changes'))[0].n, 0);
    assert.equal((await fn('select count(*)::int as n from owner_alerts'))[0].n, 0);
  }
  assert.equal((await owner('select count(*)::int as n from owner_alerts'))[0].n, before.al + 1);
  // Cancel.
  for (const fn of [staff, acct, dev]) await assert.rejects(() => fn('select cancel_bank_change($1)', [FIRST]), /CAPABILITY_DENIED/);
  await assert.rejects(() => owner('select cancel_bank_change($1)', ['11111111-1111-1111-1111-111111111111']), /CHANGE_NOT_FOUND/);
  await owner('select cancel_bank_change($1)', [FIRST]);
  const c = (await q('select * from bank_detail_changes where id = $1', [FIRST]))[0];
  assert.deepEqual([c.status, c.resolved_by], ['cancelled', OWNER]);
  assert.ok(c.resolved_at);
  assert.deepEqual(bank(await S()), OLD);
  assert.equal((await last('BANK_CHANGE_CANCELLED')).subject, FIRST);
  await assert.rejects(() => owner('select cancel_bank_change($1)', [FIRST]), /CHANGE_NOT_PENDING/);
  assert.equal(await pendingRow(), undefined);
  // Even if the 24 hours had passed, a cancelled change never activates.
  assert.equal((await sup(OWNER, 'select activate_due_bank_change($1::timestamptz) as r', [new Date(Date.now() + 3 * 864e5).toISOString()]))[0].r, false);
  assert.deepEqual(bank(await S()), OLD);
});

await t('S8 activation at exactly 24 hours: exact boundary, lazy on the next write, alerts and audit once, read-only mode waits', async () => {
  const r = (await owner('select request_bank_change($1, $2, $3) as r', ['New Bank Plc', 'Hestrum Projects & Services Limited', '1111111111']))[0].r;
  const eff = new Date((await pendingRow()).effective_at);
  const act = (ms) => sup(OWNER, 'select activate_due_bank_change($1::timestamptz) as r', [new Date(ms).toISOString()]).then((x) => x[0].r);
  assert.equal(await act(eff.getTime() - 1000), false);                                               // one second early
  assert.equal(await act(eff.getTime() - 1), false);
  assert.deepEqual(bank(await S()), OLD);
  const before = await counts();
  assert.equal(await act(eff.getTime()), true);                                                       // exactly on time
  assert.deepEqual(bank(await S()), ['New Bank Plc', 'Hestrum Projects & Services Limited', '1111111111']);
  assert.equal(await act(eff.getTime() + 1000), false);                                               // once only
  const row = (await q('select * from bank_detail_changes where id = $1', [r.change_id]))[0];
  assert.deepEqual([row.status, row.resolved_at.getTime()], ['active', eff.getTime()]);
  const au = await last('BANK_CHANGE_ACTIVATED');
  assert.deepEqual([au.actor, au.subject, au.before.account_number, au.after.account_number], [OWNER, r.change_id, '0000000000', '1111111111']);
  assert.equal((await q("select count(*)::int as n from owner_alerts where kind = 'BANK_CHANGE_ACTIVATED'"))[0].n, 1);
  assert.deepEqual(await counts(), { au: before.au + 1, al: before.al + 1, ch: before.ch });
  // The resolved row is frozen.
  await db.exec('select 1');
  await assert.rejects(() => db.exec(`update bank_detail_changes set status = 'pending', resolved_at = null where id = '${r.change_id}'`), /INSERT_ONLY_TABLE/);
  await assert.rejects(() => db.exec(`update bank_detail_changes set account_number = '9999999999' where id = '${r.change_id}'`), /INSERT_ONLY_TABLE/);
  await assert.rejects(() => db.exec(`delete from bank_detail_changes where id = '${r.change_id}'`), /INSERT_ONLY_TABLE/);
  await assert.rejects(() => db.exec('truncate bank_detail_changes'), /INSERT_ONLY_TABLE|cannot truncate/);

  // Lazy activation through the real clock: back-date a pending change by 25 hours, then any mutating call applies it first.
  await owner('select request_bank_change($1, $2, $3)', ['Third Bank', 'Hestrum Projects & Services Limited', '3333333333']);
  await db.exec('alter table bank_detail_changes disable trigger bank_detail_changes_guard');
  await db.exec("update bank_detail_changes set requested_at = now() - interval '25 hours', effective_at = now() - interval '1 hour' where status = 'pending'");
  await db.exec('alter table bank_detail_changes enable trigger bank_detail_changes_guard');
  assert.deepEqual(bank(await S()), ['New Bank Plc', 'Hestrum Projects & Services Limited', '1111111111']);   // still old until a write happens
  // Read-only mode: the gate refuses first, so the change waits.
  await setSub(new Date(Date.now() - 30 * 864e5).toISOString());
  await assert.rejects(() => owner('select set_short_pay_cap($1)', [0]), /ACCESS_/);
  assert.equal((await pendingRow()).bank_name, 'Third Bank');
  await setSub('2099-01-01T00:00:00Z');
  // Reading never activates (read-only calls do not start with the gate).
  await owner('select get_settings()');
  assert.equal((await pendingRow()).bank_name, 'Third Bank');
  // A document issued after the due time carries the NEW details: activation runs before the issue starts.
  const inv = await mkInvoice();
  assert.deepEqual([inv.snapshot.bank.bank_name, inv.snapshot.bank.account_number], ['Third Bank', '3333333333']);
  assert.equal(await pendingRow(), undefined);
  assert.equal((await q("select count(*)::int as n from owner_alerts where kind = 'BANK_CHANGE_ACTIVATED'"))[0].n, 2);
  // A staff member's write also triggers it (any mutating RPC starts with the gate), attributed to the requesting Owner in the audit.
  await owner('select request_bank_change($1, $2, $3)', ['Fourth Bank', 'Hestrum Projects & Services Limited', '4444444444']);
  await db.exec('alter table bank_detail_changes disable trigger bank_detail_changes_guard');
  await db.exec("update bank_detail_changes set requested_at = now() - interval '30 hours', effective_at = now() - interval '6 hours' where status = 'pending'");
  await db.exec('alter table bank_detail_changes enable trigger bank_detail_changes_guard');
  await staff('select save_draft($1, $2::jsonb)', [null, JSON.stringify({ doc_type: 'quotation', customer_id: (await q('select id from customers limit 1'))[0].id, valid_until: '2099-01-31', lines: [] })]).catch(() => {});
  assert.deepEqual(bank(await S()), ['Fourth Bank', 'Hestrum Projects & Services Limited', '4444444444']);
  assert.equal((await last('BANK_CHANGE_ACTIVATED')).actor, OWNER);
  // The audit trail of the account is complete: requested, activated, for every change that happened.
  assert.deepEqual((await q("select action, count(*)::int as n from audit_log where action like 'BANK_%' group by action order by action")).map((x) => [x.action, x.n]),
    [['BANK_CHANGE_ACTIVATED', 3], ['BANK_CHANGE_CANCELLED', 1], ['BANK_CHANGE_REQUESTED', 4], ['BANK_FIRST_SETUP', 1]]);
});

await t('S9 alerts are insert-only except the read and emailed marks; settings changes never touch issued documents', async () => {
  const id = (await q('select id from owner_alerts order by id limit 1'))[0].id;
  await db.exec(`update owner_alerts set read_at = now() where id = ${id}`);
  await db.exec(`update owner_alerts set emailed_at = now() where id = ${id}`);
  await assert.rejects(() => db.exec(`update owner_alerts set payload = '{}'::jsonb where id = ${id}`), /INSERT_ONLY_TABLE/);
  await assert.rejects(() => db.exec(`update owner_alerts set kind = 'BANK_CHANGE_ACTIVATED' where id = ${id}`), /INSERT_ONLY_TABLE/);
  await assert.rejects(() => db.exec(`update owner_alerts set created_at = now() where id = ${id}`), /INSERT_ONLY_TABLE/);
  await assert.rejects(() => db.exec(`delete from owner_alerts where id = ${id}`), /INSERT_ONLY_TABLE/);
  await assert.rejects(() => db.exec('truncate owner_alerts'), /INSERT_ONLY_TABLE|cannot truncate/);
  // Every issued snapshot in the chain is intact after all the settings changes above.
  assert.equal((await q('select verify_snapshot_chain() as ok'))[0].ok, true);
  const banks = (await q("select snapshot->'bank'->>'account_number' as a from documents where status = 'issued' order by chain_seq")).map((x) => x.a);
  assert.deepEqual(banks.filter((x, i) => i === 0 || x !== banks[i - 1]), ['0000000000', '3333333333']);   // old details stayed on old documents
});

console.log(`\n${passed} settings test groups passed`);
assert.equal(passed, 9);
await db.close();
