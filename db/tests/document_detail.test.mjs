// get_document_detail (migration 0034): the read behind the staff app's Document detail screen.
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
const viewerRole = await mkRole('Draft viewer', ['draft.view_all']);
const sellerRole = await mkRole('Seller', ['draft.create_own', 'documents.share']);
for (const [uid, name, role] of [[STAFF, 'Chinedu Eze', await roleId('Staff')], [STAFF2, 'Amaka Obi', await roleId('Staff')], [VIEWER, 'Ada Obi', viewerRole],
  [SELLER, 'Sade Bello', sellerRole], [ACCT, 'Tunde Ojo', await roleId('Accountant')]]) {
  await owner('select assign_role($1, $2, $3)', [uid, name, role]);
}

const cust = async (name) => (await owner('select create_customer($1, $2) as id', [name, '45 Sample Street, Port Harcourt']))[0].id;
const K1 = await cust('Adaeze Okafor Ventures');
const draft = async (by, body) => (await who(by)('select save_draft(null, $1::jsonb) as r', [JSON.stringify(body)]))[0].r.id;
const invBody = (customer, lines, extra = {}) => ({ doc_type: 'invoice', customer_id: customer, payment_terms_days: 14, vat_enabled: false, lines, ...extra });
const oneLine = (unit, description = 'Item') => [{ description, qty_milli: '1000', unit_kobo: String(unit) }];
const pay = async (key, customer, invoice, amount) => {
  const id = (await acct('select record_payment($1, $2, $3, $4, $5::date, $6, $7) as id', [key, customer, String(amount), 'transfer', today, 'REF-' + key, null]))[0].id;
  await owner('select confirm_payment($1::uuid, $2::jsonb, $3)', [id, JSON.stringify([{ invoice_id: invoice, cash_kobo: String(amount), wht_kobo: '0' }]), 'Bank alert checked']);
  return id;
};

// A: made by the Seller, submitted, approved, part-paid, shared and viewed twice.  B: Staff draft with two lines and VAT.  C: paid in full.  D: voided.
// E: invoice with a credit note.  F: an empty draft (no lines).  G: an issued quotation.  W: a waybill.
const A = await draft(SELLER, invBody(K1, [{ description: 'Cement 50kg', qty_milli: '2000', unit_kobo: '1500000' }, { description: 'Delivery', qty_milli: '1000', unit_kobo: '500000' }], { po_reference: 'PO-77', notes: 'Pay by transfer' }));
await seller('select submit_document($1)', [A]);
await owner('select approve_and_issue($1)', [A]);
await pay('pa', K1, A, 1000000);
await db.exec('update business_settings set vat_enabled = true');
const B = await draft(OWNER, invBody(K1, [{ description: 'Pipes', qty_milli: '1000', unit_kobo: '10000000' }, { description: 'Fittings', qty_milli: '2500', unit_kobo: '400000' }], { vat_enabled: true }));
await db.exec('update business_settings set vat_enabled = false');
const H = await draft(STAFF, invBody(K1, oneLine(700000, 'Staff item')));
const C = await draft(OWNER, invBody(K1, oneLine(2500000)));
await owner('select approve_and_issue($1)', [C]);
await pay('pc', K1, C, 2500000);
const D = await draft(OWNER, invBody(K1, oneLine(1000000)));
await owner('select approve_and_issue($1)', [D]);
await owner('select void_document($1, $2)', [D, 'Issued by mistake']);
const E = await draft(OWNER, invBody(K1, oneLine(5000000)));
await owner('select approve_and_issue($1)', [E]);
await owner('select issue_credit_note($1, $2::uuid, $3::jsonb, $4)', ['cn-1', E, JSON.stringify([{ description: 'Returned goods', qty_milli: '1000', unit_kobo: '1200000' }]), 'Goods returned']);
const F = (await q("insert into documents (doc_type, customer_id, created_by) values ('invoice', $1, $2) returning id", [K1, OWNER]))[0].id;
const G = await draft(OWNER, { doc_type: 'quotation', customer_id: K1, valid_until: '2099-01-31', vat_enabled: false, lines: oneLine(800000, 'Quote line') });
await owner('select approve_and_issue($1)', [G]);
const W = (await owner('select save_waybill_draft(null, $1::jsonb) as r', [JSON.stringify({ customer_id: K1, delivery_date: addDays(today, 2), lines: [{ description: 'Cement 50kg', qty_milli: '10000', unit: 'bags' }] })]))[0].r;
const WB = W.id ?? W.document_id ?? W;
const CN = (await q("select id from documents where doc_type = 'credit_note'"))[0].id;
const RECEIPT_A = (await q("select d.id from documents d join payment_allocations a on a.payment_id = d.payment_id where d.doc_type = 'receipt' and a.invoice_id = $1", [A]))[0].id;

const detail = async (fn, id) => (await fn('select get_document_detail($1::uuid) as r', [id]))[0].r;
const kinds = (r) => r.timeline.map((e) => e.kind);
const throwsCode = async (fn, code) => assert.rejects(fn, (e) => String(e.message).includes(code), code);

await t('D1 an issued invoice: header, lines from the frozen snapshot, totals from stored columns, all money as strings', async () => {
  const r = await detail(owner, A);
  assert.deepEqual([r.id, r.doc_type, r.status, r.customer.name, r.po_reference, r.notes, r.created_by_name, r.issued_by_name],
    [A, 'invoice', 'issued', 'Adaeze Okafor Ventures', 'PO-77', 'Pay by transfer', 'Sade Bello', 'Ngozi Eze']);
  assert.match(r.number, /^INV-\d{4}-\d{4}$/);
  assert.deepEqual(r.lines.map((l) => [l.sn, l.description, l.qty_milli, l.unit_kobo, l.line_total]),
    [[1, 'Cement 50kg', '2000', '1500000', '3000000'], [2, 'Delivery', '1000', '500000', '500000']]);
  assert.deepEqual(r.totals, { subtotal: '3500000', discount: '0', base: '3500000', vat: '0', total: '3500000' });
  assert.deepEqual(r.vat, { enabled: false, rate_bp: null });
  assert.equal(r.source_document_id, null);
  for (const v of Object.values(r.totals)) assert.equal(typeof v, 'string');
  const stored = (await q('select total_kobo::text as t from documents where id = $1', [A]))[0].t;
  assert.equal(r.totals.total, stored);
});

await t('D2 a part-paid invoice: position, the payment that settled it, and no bank reference or evidence in the answer', async () => {
  const r = await detail(owner, A);
  assert.deepEqual(r.position, { settled: '1000000', balance: '2500000', state: 'partially_paid', overdue: false });
  assert.equal(r.payments.length, 1);
  const p = r.payments[0];
  assert.deepEqual([p.method, p.paid_on, p.status, p.cash, p.wht], ['transfer', today, 'confirmed', '1000000', '0']);
  assert.ok(p.confirmed_at);
  const text = JSON.stringify(r);
  assert.ok(!text.includes('REF-pa'), 'the bank reference is never returned');
  assert.ok(!/evidence|verification_note|idempotency/.test(text));
});

await t('D3 timeline of A in time order, built from recorded facts, names included', async () => {
  const r = await detail(owner, A);
  assert.deepEqual(kinds(r), ['created', 'submitted', 'issued', 'payment_confirmed']);
  assert.deepEqual(r.timeline.map((e) => e.by_name), ['Sade Bello', 'Sade Bello', 'Ngozi Eze', 'Ngozi Eze']);
  const pc = r.timeline.at(-1);
  assert.deepEqual([pc.cash, pc.wht], ['1000000', '0']);
  const ats = r.timeline.map((e) => Date.parse(e.at));
  assert.deepEqual(ats, [...ats].sort((x, y) => x - y));
  assert.ok(ats.every(Number.isFinite));
});

await t('D4 a fully paid invoice reads paid, balance 0, and is never overdue even when past due', async () => {
  await warp(`update documents set due_date = '${addDays(today, -3)}' where id = '${C}'`);
  const r = await detail(owner, C);
  assert.deepEqual(r.position, { settled: '2500000', balance: '0', state: 'paid', overdue: false });
});

await t('D5 an unpaid invoice past its due date is overdue; due today is not', async () => {
  await warp(`update documents set due_date = '${addDays(today, -1)}' where id = '${E}'`);
  assert.equal((await detail(owner, E)).position.overdue, true);
  await warp(`update documents set due_date = '${today}' where id = '${E}'`);
  assert.equal((await detail(owner, E)).position.overdue, false);
});

await t('D6 a voided invoice: state void, reason and who voided it, with a voided event last', async () => {
  const r = await detail(owner, D);
  assert.deepEqual([r.status, r.position.state, r.void_reason], ['void', 'void', 'Issued by mistake']);
  assert.ok(r.voided_at);
  const last = r.timeline.at(-1);
  assert.deepEqual([last.kind, last.by_name, last.detail], ['voided', 'Ngozi Eze', 'Issued by mistake']);
});

await t('D7 a draft is computed live: VAT at 7.5 percent, two lines, number null, only a created event', async () => {
  await db.exec('update business_settings set vat_enabled = true');
  const r = await detail(owner, B).finally(() => db.exec('update business_settings set vat_enabled = false'));
  assert.deepEqual([r.status, r.number, r.issue_date], ['draft', null, null]);
  assert.deepEqual(r.lines.map((l) => [l.description, l.line_total]), [['Pipes', '10000000'], ['Fittings', '1000000']]);
  assert.deepEqual(r.totals, { subtotal: '11000000', discount: '0', base: '11000000', vat: '825000', total: '11825000' });
  assert.deepEqual(r.vat, { enabled: true, rate_bp: 750 });
  assert.equal(r.position, null);
  assert.deepEqual(r.payments, []);
  assert.deepEqual(kinds(r), ['created']);
});

await t('D8 a draft that cannot be priced (no lines) is still shown, with no totals and no lines', async () => {
  const r = await detail(owner, F);
  assert.deepEqual([r.status, r.lines, r.totals], ['draft', [], null]);
  const b = await detail(owner, B);        // a VAT draft whose business has since switched VAT off cannot be priced: shown without numbers, not hidden
  assert.deepEqual([b.status, b.lines, b.totals, b.vat.enabled], ['draft', [], null, true]);
});

await t('D9 a credit note carries its source invoice, its own lines and total', async () => {
  const r = await detail(owner, CN);
  assert.equal(r.doc_type, 'credit_note');
  assert.equal(r.source_document_id, E);
  assert.equal(r.source_number, (await q('select number from documents where id = $1', [E]))[0].number);
  assert.deepEqual(r.lines.map((l) => [l.description, l.line_total]), [['Returned goods', '1200000']]);
  assert.equal(r.totals.total, '1200000');
  assert.equal(r.position, null);
});

await t('D10 a receipt has no lines but names the invoice it paid and the amounts', async () => {
  const r = await detail(owner, RECEIPT_A);
  assert.equal(r.doc_type, 'receipt');
  assert.deepEqual(r.lines, []);
  assert.equal(r.totals.total, '1000000');
  assert.deepEqual(r.applied.map((a) => [a.invoice_id, a.cash, a.wht]), [[A, '1000000', '0']]);
  assert.equal(r.applied[0].invoice_number, (await q('select number from documents where id = $1', [A]))[0].number);
});

await t('D11 an issued quotation reads as issued with its valid-until date', async () => {
  const r = await detail(owner, G);
  assert.deepEqual([r.doc_type, r.status, r.valid_until], ['quotation', 'issued', '2099-01-31']);
  assert.equal(r.position, null);
});

await t('D12 who may read: owner all; a creator their own; a view-all reader; another Staff, nobody-profile and a waybill id get DOCUMENT_NOT_FOUND or CAPABILITY_DENIED', async () => {
  assert.equal((await detail(staff, H)).id, H);
  assert.equal((await detail(viewer, H)).id, H);                      // draft.view_all
  await throwsCode(() => detail(staff2, H), 'DOCUMENT_NOT_FOUND');
  await throwsCode(() => detail(staff, A), 'DOCUMENT_NOT_FOUND');     // Staff did not make A
  await throwsCode(() => detail(owner, WB), 'DOCUMENT_NOT_FOUND');    // waybills are not served here
  await throwsCode(() => detail(owner, '00000000-0000-0000-0000-00000000dead'), 'DOCUMENT_NOT_FOUND');
  await throwsCode(() => owner('select get_document_detail(null)'), 'DOCUMENT_NOT_FOUND');
  await throwsCode(() => detail(nobody, A), 'CAPABILITY_DENIED');
  await assert.rejects(() => anonQ('select get_document_detail($1::uuid)', [A]), /permission denied/i);
});

await t('D13 a not-readable document and a missing one give the same message (no probing by id)', async () => {
  const msg = async (fn, id) => { try { await detail(fn, id); return 'no error'; } catch (e) { return String(e.message); } };
  assert.equal(await msg(staff2, H), await msg(staff2, '00000000-0000-0000-0000-00000000beef'));
});

await t('D14 share events: the person who made the link and the Owner see them; a reader without documents.share does not', async () => {
  const hash = sha('link-one');
  await db.query('insert into share_links (document_id, token_hash, created_by) values ($1, $2, $3)', [A, hash, SELLER]);
  const linkId = (await q('select id from share_links where token_hash = $1', [hash]))[0].id;
  await db.query('insert into share_views (link_id, client_key) values ($1, $2), ($1, $3)', [linkId, 'client-1', 'client-2']);
  const asOwner = await detail(owner, A);
  assert.deepEqual(kinds(asOwner), ['created', 'submitted', 'issued', 'payment_confirmed', 'share_link_created', 'customer_viewed']);
  const viewed = asOwner.timeline.at(-1);
  assert.equal(Number(viewed.count), 2);
  assert.equal(asOwner.timeline.at(-2).by_name, 'Sade Bello');
  assert.deepEqual(kinds(await detail(seller, A)), kinds(asOwner));
  assert.ok(!JSON.stringify(await detail(viewer, B)).includes('share_link'));
  assert.deepEqual(kinds(await detail(viewer, A)), ['created', 'submitted', 'issued', 'payment_confirmed']);   // can read A (draft.view_all), holds no documents.share
});

await t('D15 a revoked link adds a revoked event; the view count never shows who viewed (no client key in the answer)', async () => {
  const linkId = (await q('select id from share_links where document_id = $1', [A]))[0].id;
  await owner('select revoke_share_link($1::uuid)', [linkId]);
  const r = await detail(owner, A);
  assert.ok(kinds(r).includes('share_link_revoked'));
  assert.ok(!JSON.stringify(r).includes('client-1'));
});

await t('D16 a reversed payment shows a reversed event and the payment row says reversed; the balance goes back up', async () => {
  const pid = (await q('select payment_id from payment_allocations where invoice_id = $1', [A]))[0].payment_id;
  await owner('select reverse_payment($1::uuid, $2)', [pid, 'Bank returned the transfer']);
  const r = await detail(owner, A);
  assert.equal(r.payments[0].status, 'reversed');
  assert.ok(kinds(r).includes('payment_reversed'));
  assert.equal(r.timeline.find((e) => e.kind === 'payment_reversed').detail, 'Bank returned the transfer');
  assert.equal(r.position.balance, '3500000');
});

await t('D17 reading changes nothing: row counts of documents, audit_log and payments are the same before and after, in every access mode', async () => {
  const count = async () => (await q("select (select count(*) from documents)::int d, (select count(*) from audit_log)::int a, (select count(*) from payments)::int p"))[0];
  const before = await count();
  for (const id of [A, B, H, C, D, E, F, G, CN, RECEIPT_A]) await detail(owner, id);
  await setSub('2000-01-01T00:00:00Z');
  try { assert.equal((await detail(owner, A)).id, A); } finally { await setSub('2099-01-01T00:00:00Z'); }
  assert.deepEqual(await count(), before);
});

await t('D18 the function is not callable by anon; authenticated may call it', async () => {
  const r = await q("select has_function_privilege('anon', 'get_document_detail(uuid)', 'execute') as a, has_function_privilege('authenticated', 'get_document_detail(uuid)', 'execute') as b");
  assert.deepEqual([r[0].a, r[0].b], [false, true]);
});

console.log(`\n${passed} document detail tests passed`);
