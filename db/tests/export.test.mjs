// Export My Data (Playbook 9.8). Expected values are literals or computed here in JavaScript; the CSV is parsed by an
// independent RFC 4180 parser written in this file, never by the SQL under test.
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import assert from 'node:assert/strict';

const OWNER = '00000000-0000-0000-0000-0000000000a1';
const STAFF = '00000000-0000-0000-0000-0000000000a2';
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
const owner = who(OWNER); const staff = who(STAFF); const acct = who(ACCT);
const setSub = (periodEnd) => db.exec(`delete from subscription; insert into subscription(plan, current_period_end) values ('annual', '${periodEnd}')`);
const lagosToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(new Date());
const today = lagosToday();
const addDays = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);

// RFC 4180 parser (quoted fields, doubled quotes, CRLF inside quotes).
const parseCsv = (text) => {
  const rows = []; let row = []; let f = ''; let inq = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inq) { if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else inq = false; } else f += c; }
    else if (c === '"') inq = true;
    else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\r' && text[i + 1] === '\n') { row.push(f); rows.push(row); row = []; f = ''; i++; }
    else f += c;
  }
  assert.equal(inq, false, 'unterminated quote');
  assert.equal(f === '' && row.length === 0, true, 'CSV must end with CRLF');
  return rows;
};

await db.exec(`
  create schema auth;
  create table auth.users(id uuid primary key);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('app.uid', true), '')::uuid $$;
  create role anon nologin; create role authenticated nologin;
  grant usage on schema auth to anon, authenticated;
  grant execute on function auth.uid() to anon, authenticated;
  insert into auth.users(id) values ('${OWNER}'), ('${STAFF}'), ('${ACCT}');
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
const roleId = async (n) => (await q('select id from roles where name = $1', [n]))[0].id;
for (const [uid, name, role] of [[STAFF, 'Chinedu Eze', await roleId('Staff')], [ACCT, 'Tunde Ojo', await roleId('Accountant')]]) {
  await owner('select assign_role($1, $2, $3)', [uid, name, role]);
}

let done = 0;                                                            // successful CSV exports so far
const ex = async (kind, fn = owner, age) => {
  const r = (await fn('select export_csv($1) as r', [kind], age))[0].r; done++;
  return { ...r, rows: parseCsv(r.csv) };
};
const HEAD = {
  customers: ['name', 'billing_address', 'contact_person', 'phone', 'email', 'notes', 'created_at'],
  documents: ['number', 'type', 'status', 'customer', 'issue_date', 'due_date', 'subtotal_kobo', 'discount_kobo', 'amount_before_vat_kobo', 'vat_enabled', 'vat_kobo', 'total_kobo', 'source_number', 'created_by', 'issued_by', 'issued_at'],
  payments: ['recorded_at', 'paid_on', 'method', 'reference', 'payment_amount_kobo', 'status', 'customer', 'invoice_number', 'allocated_cash_kobo', 'allocated_wht_kobo', 'wht_credit_note_reference', 'receipt_number', 'confirmed_at', 'reversal_reason'],
  adjustments_credit_notes: ['kind', 'credit_note_number', 'invoice_number', 'amount_kobo', 'vat_kobo', 'reason', 'by', 'at'],
  staff_roles: ['name', 'role', 'active', 'capabilities', 'created_at'],
  audit_summary: ['action', 'count', 'first_at', 'last_at'],
};
const col = (r, name) => HEAD[r.kind].indexOf(name);

await t('X1 access: Owner only, fresh MFA; works with the subscription over; no direct table access; unknown kind refused', async () => {
  for (const [sql, params] of [['select export_csv($1)', ['customers']], ['select request_pdf_export()', []], ['select list_exports()', []]]) {
    for (const fn of [staff, acct, who(NOBODY)]) await assert.rejects(() => fn(sql, params), /CAPABILITY_DENIED/, sql);
    await assert.rejects(() => owner(sql, params, 4000), /MFA_REQUIRED/, sql);
    await assert.rejects(() => as(OWNER, 'anon', () => q(sql, params)), /permission denied/, sql);
  }
  await assert.rejects(() => owner('select export_csv($1)', ['everything']), /EXPORT_KIND_INVALID/);
  await assert.rejects(() => owner('select export_csv(null)'), /EXPORT_KIND_INVALID/);
  await assert.rejects(() => owner('select list_exports(0)'), /LIMIT_INVALID/);
  await assert.rejects(() => owner('select list_exports(201)'), /LIMIT_INVALID/);
  for (const sql of ['select * from data_exports', 'insert into data_exports(kind, requested_by, row_count) values ($$customers$$, gen_random_uuid(), 0)', 'update data_exports set row_count = 1', 'delete from data_exports']) {
    if (sql.startsWith('select')) assert.equal((await staff(sql)).length, 0);
    else await assert.rejects(() => owner(sql), /permission denied/, sql);
  }
  await assert.rejects(() => owner('select require_data_export()'), /permission denied/);
  assert.equal((await q('select count(*)::int as n from data_exports'))[0].n, 0);       // refusals logged nothing

  // Expired subscription: the Owner can still take the data out ("Export always works").
  await setSub(new Date(Date.now() - 60 * 864e5).toISOString());
  assert.equal((await q("select mode from app_access()"))[0].mode, 'blocked');
  const r = await ex('customers');
  assert.equal(r.row_count, 0);
  await setSub('2099-01-01T00:00:00Z');
});

await t('X2 empty state: every export still returns its exact header, CRLF, and zero rows', async () => {
  for (const kind of ['customers', 'documents', 'payments', 'adjustments_credit_notes']) {
    const r = await ex(kind);
    assert.deepEqual(r.rows, [HEAD[kind]], kind);
    assert.equal(r.row_count, 0);
    assert.equal(r.csv, HEAD[kind].join(',') + '\r\n');
    assert.match(r.filename, new RegExp(`^hestrum-${kind.replaceAll('_', '-')}-\\d{8}\\.csv$`));
  }
});

// ---- fixtures ----------------------------------------------------------------------------------------------------
const NAMES = {
  plain: 'Acme, "Quoted" Ltd', eq: '=HYPERLINK("http://evil.example","click")', plus: '+234 Traders', minus: '-Dash Co', at: '@SUM(A1:A9) Stores',
  uni: 'Ọbịọma Ventures ₦ Ltd', nl: 'Line One\nLine Two', tab: '\t=cmd|calc', mid: 'Safe = Name + Co', apos: "O'Brien & Sons", lead: ' =space first',
};
const custId = {};
for (const [k, name] of Object.entries(NAMES)) {
  custId[k] = (await owner('select create_customer($1, $2, $3, $4, $5, $6) as id',
    [name, k === 'eq' ? '=1+1 Road, Port Harcourt' : '45 Sample Street, Port Harcourt', k === 'at' ? '@boss' : null, null, k === 'plus' ? 'a@b.example' : null, k === 'nl' ? '-note\nsecond line' : null]))[0].id;
}
const mkInvoice = async (customer, qty, unit, extra = {}) => {
  const body = { doc_type: 'invoice', customer_id: customer, payment_terms_days: 14, vat_enabled: false,
    lines: [{ description: 'Item', qty_milli: String(qty), unit_kobo: String(unit) }], ...extra };
  const id = (await owner('select save_draft($1, $2::jsonb) as r', [null, JSON.stringify(body)]))[0].r.id;
  await owner('select approve_and_issue($1)', [id]);
  return (await q('select * from documents where id = $1', [id]))[0];
};
const invA = await mkInvoice(custId.plain, 2000, 500000);                         // 1,000,000 kobo
const invB = await mkInvoice(custId.plain, 1000, 300000);                         // 300,000
const invC = await mkInvoice(custId.eq, 1000, 1000000, { vat_enabled: true });    // 1,000,000 + 75,000 VAT
const invD = await mkInvoice(custId.plus, 1000, 100000);                          // 100,000
const invE = await mkInvoice(custId.uni, 1000, 5000);                             // to be voided
await owner('select void_document($1, $2)', [invE.id, '=Customer cancelled, wrong "order"']);
const draft = (await owner('select save_draft($1, $2::jsonb) as r', [null, JSON.stringify({ doc_type: 'invoice', customer_id: custId.plain, vat_enabled: false,
  lines: [{ description: 'Never issued', qty_milli: '1000', unit_kobo: '100' }] })]))[0].r.id;
const wb = (await owner('select save_waybill_draft($1, $2::jsonb) as r', [null, JSON.stringify({ customer_id: custId.plain, delivery_date: addDays(today, 1),
  lines: [{ description: 'Cement', qty_milli: '10000', unit: 'bags' }] })]))[0].r.id;
const wbNo = (await owner('select issue_waybill($1) as n', [wb]))[0].n;
const rec = async (key, cust, amount, ref) => (await owner('select record_payment($1, $2, $3, $4, $5::date, $6, $7) as id', [key, cust, String(amount), 'transfer', today, ref, null]))[0].id;
const alloc = (...rows) => JSON.stringify(rows.map(([invoice_id, cash_kobo, wht_kobo]) => ({ invoice_id, cash_kobo: String(cash_kobo), wht_kobo: String(wht_kobo ?? 0) })));
const P1 = await rec('x-p1', custId.plain, 1070000, '=NIP-P1');                    // 1,070,000 cash: A 1,000,000 and B 70,000 (+30,000 WHT on B)
await owner('select confirm_payment($1::uuid, $2::jsonb, $3)', [P1, alloc([invA.id, 1000000], [invB.id, 70000, 30000]), 'Bank alert seen']);
const aidB = (await q('select id from payment_allocations where payment_id = $1 and invoice_id = $2', [P1, invB.id]))[0].id;
await owner('select record_wht_credit_note($1, $2, $3::date)', [aidB, '@WHT-CN-77', today]);
const P2 = await rec('x-p2', custId.plain, 50000, 'NIP-PENDING');                   // never confirmed
const P3 = await rec('x-p3', custId.plain, 20000, 'NIP-REVERSED');
await owner('select confirm_payment($1::uuid, $2::jsonb, $3)', [P3, alloc([invB.id, 20000]), 'Bank alert seen']);
await owner('select reverse_payment($1, $2)', [P3, 'Sent to the wrong account, "refunded"']);
const P4 = await rec('x-p4', custId.plus, 99500, 'NIP-P4');                         // 500 short on D, inside the 500,000-kobo cap
await owner('select confirm_payment($1::uuid, $2::jsonb, $3)', [P4, alloc([invD.id, 99500]), 'Bank alert seen']);
await owner('select adjust_short_pay($1, $2)', [invD.id, '=Bank charges']);
await owner('select issue_credit_note($1, $2::uuid, $3::jsonb, $4)', ['x-cn1', invC.id,
  JSON.stringify([{ description: 'Return', qty_milli: '1000', unit_kobo: '100000' }]), '+Returned goods']);
const cn = (await q("select * from documents where doc_type = 'credit_note'"))[0];

await t('X3 customers CSV: quoting, doubled quotes, newlines, unicode, and every formula starter neutralised', async () => {
  const r = await ex('customers');
  assert.deepEqual(r.rows[0], HEAD.customers);
  assert.equal(r.row_count, Object.keys(NAMES).length);
  assert.equal(r.rows.length, 1 + Object.keys(NAMES).length);
  assert.equal(r.csv.endsWith('\r\n'), true);
  for (const row of r.rows.slice(1)) assert.equal(row.length, HEAD.customers.length);               // no row broke its shape
  const stamps = r.rows.slice(1).map((x) => x[6]);
  assert.deepEqual(stamps, [...stamps].sort());                                                      // oldest customer first
  const byName = (cell) => r.rows.slice(1).find((x) => x[0] === cell);
  // Round trip of tricky but harmless values.
  assert.ok(byName(NAMES.plain)); assert.ok(byName(NAMES.uni)); assert.ok(byName(NAMES.nl)); assert.ok(byName(NAMES.mid)); assert.ok(byName(NAMES.apos));
  // Values that could run as formulas get a leading apostrophe and nothing else changes.
  assert.ok(byName("'" + NAMES.eq)); assert.ok(byName("'" + NAMES.plus)); assert.ok(byName("'" + NAMES.minus));
  assert.ok(byName("'" + NAMES.at)); assert.ok(byName("'" + NAMES.tab));
  assert.ok(byName("'=space first"));                                                               // the API trims the name, so it starts with = and is neutralised
  // The helper itself: only a first character of = + @ tab CR or - is neutralised; a leading space or a mid-text sign is not.
  const f = async (v) => (await q('select csv_text($1) as r', [v]))[0].r;
  assert.equal(await f(' =x'), '" =x"');
  assert.equal(await f('a=b+c-d@e'), '"a=b+c-d@e"');
  for (const c of ['=', '+', '-', '@', '\t', '\r']) assert.equal(await f(c + 'x'), `"'${c}x"`, JSON.stringify(c));
  assert.equal(await f(null), '');
  assert.equal(await f(''), '""');
  assert.equal(await f('say "hi"'), '"say ""hi"""');
  for (const row of r.rows.slice(1)) for (const cell of row) assert.equal(/^[=+@\t\r-]/.test(cell), false, `unsafe cell: ${cell}`);
  assert.equal(byName("'" + NAMES.eq)[1], "'=1+1 Road, Port Harcourt");
  assert.equal(byName("'" + NAMES.at)[2], "'@boss");
  assert.equal(byName(NAMES.nl)[5], "'-note\nsecond line");
  assert.equal(byName("'" + NAMES.plus)[4], 'a@b.example');
  assert.match(byName(NAMES.plain)[6], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  assert.equal(byName(NAMES.plain)[3], '');                                                          // a missing value is an empty field
  // The database itself is not altered by neutralising.
  assert.equal((await q('select name from customers where id = $1', [custId.eq]))[0].name, NAMES.eq);
});

await t('X4 documents CSV: issued only, exact kobo, VAT, status, source, no money on a waybill', async () => {
  const r = await ex('documents');
  assert.deepEqual(r.rows[0], HEAD.documents);
  const issuedCount = (await q('select count(*)::int as n from documents where number is not null'))[0].n;
  assert.equal(r.row_count, issuedCount);
  assert.equal(r.rows.length - 1, issuedCount);
  assert.equal(r.csv.includes('Never issued'), false);
  assert.equal(r.rows.some((x) => x[0] === ''), false);                                              // the draft has no number and is excluded
  const row = (no) => r.rows.find((x) => x[0] === no);
  const c = (no, n) => row(no)[col(r, n)];
  assert.deepEqual([c(invA.number, 'type'), c(invA.number, 'status'), c(invA.number, 'subtotal_kobo'), c(invA.number, 'vat_enabled'), c(invA.number, 'vat_kobo'), c(invA.number, 'total_kobo')],
    ['invoice', 'issued', '1000000', 'false', '0', '1000000']);
  assert.deepEqual([c(invC.number, 'subtotal_kobo'), c(invC.number, 'amount_before_vat_kobo'), c(invC.number, 'vat_enabled'), c(invC.number, 'vat_kobo'), c(invC.number, 'total_kobo')],
    ['1000000', '1000000', 'true', '75000', '1075000']);
  assert.equal(c(invC.number, 'customer'), "'" + NAMES.eq);                                          // neutralised in this file too
  assert.equal(c(invA.number, 'issue_date'), invA.issue_date.toISOString?.().slice(0, 10) ?? String(invA.issue_date));
  assert.equal(c(invA.number, 'due_date'), addDays(today, 14));
  assert.equal(c(invE.number, 'status'), 'void');
  assert.equal(c(invA.number, 'created_by'), 'Ngozi Eze');
  assert.equal(c(invA.number, 'issued_by'), 'Ngozi Eze');
  assert.match(c(invA.number, 'issued_at'), /Z$/);
  assert.deepEqual([c(cn.number, 'type'), c(cn.number, 'source_number'), c(cn.number, 'subtotal_kobo'), c(cn.number, 'vat_kobo'), c(cn.number, 'total_kobo')],
    ['credit_note', invC.number, '100000', '7500', '107500']);
  assert.equal(c(wbNo, 'type'), 'waybill');
  assert.deepEqual(['subtotal_kobo', 'discount_kobo', 'amount_before_vat_kobo', 'vat_kobo', 'total_kobo'].map((n) => c(wbNo, n)), ['', '', '', '', '']);
  assert.equal(c(wbNo, 'vat_enabled'), 'false');
  // Receipts appear too, linked to nothing but their own number.
  assert.equal(r.rows.filter((x) => x[1] === 'receipt').length, 3);
  // The file's totals equal the database's totals, summed independently in BigInt.
  const dbSum = (await q("select coalesce(sum(total_kobo), 0)::text as s from documents where number is not null and doc_type = 'invoice'"))[0].s;
  const csvSum = r.rows.slice(1).filter((x) => x[1] === 'invoice').reduce((a, x) => a + BigInt(x[col(r, 'total_kobo')]), 0n);
  assert.equal(String(csvSum), dbSum);
  assert.equal(csvSum, 1000000n + 300000n + 1075000n + 100000n + 5000n);
  const nums = r.rows.slice(1).map((x) => x[0]);
  assert.equal(new Set(nums).size, nums.length);                                                      // each number once
});

await t('X5 payments CSV: one row per allocation, pending and reversed payments present, WHT, receipt, reversal reason', async () => {
  const r = await ex('payments');
  assert.deepEqual(r.rows[0], HEAD.payments);
  assert.equal(r.row_count, 5);                                                                       // P1 x2 allocations, P2, P3, P4
  const c = (row, n) => row[col(r, n)];
  const rows = r.rows.slice(1);
  const p1 = rows.filter((x) => c(x, 'reference') === "'=NIP-P1");
  assert.equal(p1.length, 2);
  assert.deepEqual(p1.map((x) => [c(x, 'payment_amount_kobo'), c(x, 'invoice_number'), c(x, 'allocated_cash_kobo'), c(x, 'allocated_wht_kobo'), c(x, 'status')]).sort(),
    [['1070000', invA.number, '1000000', '0', 'confirmed'], ['1070000', invB.number, '70000', '30000', 'confirmed']].sort());
  assert.equal(p1.find((x) => c(x, 'invoice_number') === invB.number)[col(r, 'wht_credit_note_reference')], "'@WHT-CN-77");
  assert.equal(p1.find((x) => c(x, 'invoice_number') === invA.number)[col(r, 'wht_credit_note_reference')], '');
  assert.match(c(p1[0], 'receipt_number'), /^RCP-\d{4}-\d{4}$/);
  assert.equal(c(p1[0], 'paid_on'), today);
  const pending = rows.find((x) => c(x, 'reference') === 'NIP-PENDING');
  assert.deepEqual([c(pending, 'status'), c(pending, 'invoice_number'), c(pending, 'allocated_cash_kobo'), c(pending, 'receipt_number'), c(pending, 'confirmed_at')], ['pending_verification', '', '', '', '']);
  const rev = rows.find((x) => c(x, 'reference') === 'NIP-REVERSED');
  assert.deepEqual([c(rev, 'status'), c(rev, 'reversal_reason'), c(rev, 'allocated_cash_kobo')], ['reversed', 'Sent to the wrong account, "refunded"', '20000']);
  // Cash in the file equals cash in the database for confirmed payments.
  const cashCsv = rows.filter((x) => c(x, 'status') === 'confirmed').reduce((a, x) => a + BigInt(c(x, 'allocated_cash_kobo')), 0n);
  assert.equal(cashCsv, 1000000n + 70000n + 99500n);
});

await t('X6 adjustments and credit notes CSV: both kinds, reasons neutralised, exact amounts and VAT', async () => {
  const r = await ex('adjustments_credit_notes');
  assert.deepEqual(r.rows[0], HEAD.adjustments_credit_notes);
  assert.equal(r.row_count, 2);
  const c = (row, n) => row[col(r, n)];
  const adj = r.rows.slice(1).find((x) => c(x, 'kind') === 'adjustment');
  assert.deepEqual([c(adj, 'credit_note_number'), c(adj, 'invoice_number'), c(adj, 'amount_kobo'), c(adj, 'vat_kobo'), c(adj, 'reason'), c(adj, 'by')],
    ['', invD.number, '500', '', "'=Bank charges", 'Ngozi Eze']);
  const note = r.rows.slice(1).find((x) => c(x, 'kind') === 'credit_note');
  assert.deepEqual([c(note, 'credit_note_number'), c(note, 'invoice_number'), c(note, 'amount_kobo'), c(note, 'vat_kobo'), c(note, 'reason')],
    [cn.number, invC.number, '107500', '7500', "'+Returned goods"]);
});

await t('X7 staff and roles, audit summary', async () => {
  const s = await ex('staff_roles');
  assert.deepEqual(s.rows[0], HEAD.staff_roles);
  assert.equal(s.row_count, 3);
  const c = (row, n) => row[col(s, n)];
  const own = s.rows.find((x) => x[0] === 'Ngozi Eze');
  assert.deepEqual([c(own, 'role'), c(own, 'active'), c(own, 'capabilities')], ['Owner', 'true', 'ALL (Owner)']);
  const st = s.rows.find((x) => x[0] === 'Chinedu Eze');
  assert.equal(c(st, 'role'), 'Staff');
  assert.match(c(st, 'capabilities'), /draft\.create_own/);
  assert.equal(c(st, 'capabilities').includes('payments.confirm'), false);
  assert.equal(c(s.rows.find((x) => x[0] === 'Tunde Ojo'), 'role'), 'Accountant');
  await db.exec(`update profiles set active = false where user_id = '${ACCT}'`);
  assert.equal(c((await ex('staff_roles')).rows.find((x) => x[0] === 'Tunde Ojo'), 'active'), 'false');       // inactive staff stay listed
  await db.exec(`update profiles set active = true where user_id = '${ACCT}'`);

  const a = await ex('audit_summary');
  assert.deepEqual(a.rows[0], HEAD.audit_summary);
  const exp = (await q('select action, count(*)::int as n from audit_log group by action order by action')).map((x) => [x.action, String(x.n)]);
  // The summary is taken before this export writes its own audit row.
  const got = a.rows.slice(1).map((x) => [x[0], x[1]]);
  const dataExportCount = Number(got.find((x) => x[0] === 'DATA_EXPORT')[1]);
  assert.equal(dataExportCount, done - 1);                                                           // every earlier export was audited
  assert.deepEqual(got.filter((x) => x[0] !== 'DATA_EXPORT'), exp.filter((x) => x[0] !== 'DATA_EXPORT'));
  assert.equal(a.row_count, a.rows.length - 1);
  assert.ok(got.some((x) => x[0] === 'ISSUE_WAYBILL'));
});

await t('X8 export log: every export has actor, time and row count; ZIP job is queued once; progress fields only; rows are frozen', async () => {
  const logs = await q("select * from data_exports where kind <> 'pdf_zip' order by requested_at, id");
  assert.equal(logs.length, done);
  for (const l of logs) assert.deepEqual([l.requested_by, l.status], [OWNER, 'done']);
  const byKind = Object.groupBy(logs, (l) => l.kind);
  assert.deepEqual(byKind.payments.map((l) => l.row_count), [0, 5]);
  assert.deepEqual(byKind.adjustments_credit_notes.map((l) => l.row_count), [0, 2]);
  assert.ok(byKind.customers.some((l) => l.row_count === Object.keys(NAMES).length));
  const au = (await q("select after from audit_log where action = 'DATA_EXPORT' and subject = $1", [byKind.payments[1].id]))[0].after;
  assert.deepEqual(au, { kind: 'payments', row_count: 5 });

  const issued = (await q('select count(*)::int as n from documents where number is not null'))[0].n;
  const job = (await owner('select request_pdf_export() as r'))[0].r;
  assert.deepEqual([job.status, job.row_count], ['queued', issued]);
  await assert.rejects(() => owner('select request_pdf_export()'), /EXPORT_ALREADY_RUNNING/);
  // The render worker (a superuser or service role) may move only status, completion time and path of a ZIP job.
  await db.exec(`update data_exports set status = 'processing' where id = '${job.id}'`);
  await assert.rejects(() => owner('select request_pdf_export()'), /EXPORT_ALREADY_RUNNING/);
  await db.exec(`update data_exports set status = 'done', completed_at = now(), storage_path = 'exports/all.zip' where id = '${job.id}'`);
  assert.equal((await owner('select request_pdf_export() as r'))[0].r.status, 'queued');           // a finished one no longer blocks
  await assert.rejects(() => db.exec(`update data_exports set row_count = 1 where id = '${job.id}'`), /INSERT_ONLY_TABLE/);
  await assert.rejects(() => db.exec(`update data_exports set requested_by = '${STAFF}' where id = '${job.id}'`), /INSERT_ONLY_TABLE/);
  await assert.rejects(() => db.exec(`update data_exports set status = 'processing' where id = '${logs[0].id}'`), /INSERT_ONLY_TABLE/);      // a CSV row never changes
  await assert.rejects(() => db.exec(`delete from data_exports where id = '${job.id}'`), /INSERT_ONLY_TABLE/);
  await assert.rejects(() => db.exec('truncate data_exports'), /INSERT_ONLY_TABLE|cannot truncate/);
  const list = (await owner('select list_exports(3) as r'))[0].r;
  assert.equal(list.length, 3);
  assert.equal(list.some((x) => 'storage_path' in x), false);
  assert.equal((await owner('select jsonb_array_length(list_exports()) as n'))[0].n, done + 2);
  assert.equal((await q('select verify_snapshot_chain() as ok'))[0].ok, true);                       // exporting never touches the chain
});

console.log(`\n${passed} export test groups passed`);
assert.equal(passed, 8);
await db.close();
