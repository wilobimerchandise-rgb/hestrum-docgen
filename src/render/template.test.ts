// Tests for the document template and the amount-in-words function. Expected values are literals written here or computed in the test from the
// inputs, never read back from the code under test. The "D" tests feed the template the real snapshots the real migrations produce (PGlite),
// so a change to a snapshot's shape that the template does not understand fails here instead of in production.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { numberInWords, nairaInWords } from './words.ts';
import { renderPage, esc, formatKobo, formatQty, formatRate, formatDate } from './template.ts';
import type { Theme } from './template.ts';

const THEME: Theme = { brand: '#1f6b3a', brandLight: '#e3f1e8', creditText: null };
const NAIRA = '₦';
const textOf = (html: string) => html.replace(/<style>[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const bad = (fn: () => unknown) => assert.throws(fn, /TEMPLATE_DATA_INVALID/);

// ---------------------------------------------------------------- words
test('W1 numbers in words: boundaries, hyphens, "and", scales', () => {
  const cases: [bigint, string][] = [[0n, 'Zero'], [1n, 'One'], [13n, 'Thirteen'], [20n, 'Twenty'], [21n, 'Twenty-One'], [99n, 'Ninety-Nine'], [100n, 'One Hundred'],
    [101n, 'One Hundred and One'], [110n, 'One Hundred and Ten'], [999n, 'Nine Hundred and Ninety-Nine'], [1000n, 'One Thousand'], [1005n, 'One Thousand and Five'],
    [1250n, 'One Thousand Two Hundred and Fifty'], [100000n, 'One Hundred Thousand'], [1_000_000n, 'One Million'], [1_000_005n, 'One Million and Five'],
    [2_500_000n, 'Two Million Five Hundred Thousand'], [10_000_000_000n, 'Ten Billion'], [1_234_567_890n, 'One Billion Two Hundred and Thirty-Four Million Five Hundred and Sixty-Seven Thousand Eight Hundred and Ninety'],
    [999_999_999_999_999n, 'Nine Hundred and Ninety-Nine Trillion Nine Hundred and Ninety-Nine Billion Nine Hundred and Ninety-Nine Million Nine Hundred and Ninety-Nine Thousand Nine Hundred and Ninety-Nine']];
  for (const [n, w] of cases) assert.equal(numberInWords(n), w, String(n));
  assert.throws(() => numberInWords(-1n), /WORDS_OUT_OF_RANGE/);
  assert.throws(() => numberInWords(1_000_000_000_000_000n), /WORDS_OUT_OF_RANGE/);
});

test('W2 naira and kobo in words from whole kobo', () => {
  assert.equal(nairaInWords('500000'), 'Five Thousand Naira Only');
  assert.equal(nairaInWords('537500'), 'Five Thousand Three Hundred and Seventy-Five Naira Only');
  assert.equal(nairaInWords('125050'), 'One Thousand Two Hundred and Fifty Naira and Fifty Kobo Only');
  assert.equal(nairaInWords('50'), 'Fifty Kobo Only');
  assert.equal(nairaInWords('1'), 'One Kobo Only');
  assert.equal(nairaInWords('100'), 'One Naira Only');
  assert.equal(nairaInWords('0'), 'Zero Naira Only');
  assert.equal(nairaInWords(1_000_000_000_000n), 'Ten Billion Naira Only');
  for (const b of ['', '-5', '1.5', '1e3', ' 5', '5 ', 'abc', '1'.repeat(19)]) assert.throws(() => nairaInWords(b), /WORDS_AMOUNT_INVALID/, JSON.stringify(b));
  assert.throws(() => nairaInWords(-1n), /WORDS_AMOUNT_INVALID/);
});

// ---------------------------------------------------------------- formatters
test('F1 formatters: literals, edge cases and refusals', () => {
  assert.deepEqual(['0', '5', '99', '100', '123456789', '1000000000000'].map(formatKobo), ['0.00', '0.05', '0.99', '1.00', '1,234,567.89', '10,000,000,000.00']);
  assert.deepEqual(['0', '1', '125', '1000', '2500', '10000', '1234567'].map(formatQty), ['0', '0.001', '0.125', '1', '2.5', '10', '1,234.567']);
  assert.deepEqual([0, 1, 50, 500, 750, 1000, 10000].map(formatRate), ['0%', '0.01%', '0.5%', '5%', '7.5%', '10%', '100%']);
  assert.equal(formatDate('2026-11-12'), '12 November 2026');
  assert.equal(formatDate('2026-01-01T00:00:00+00:00'), '1 January 2026');
  for (const b of ['', '-5', '1.5', '1e3', ' 5', '1'.repeat(19)]) bad(() => formatKobo(b));
  for (const b of ['', '-1', '1.5', 'x', '1'.repeat(16)]) bad(() => formatQty(b));
  for (const b of [-1, 10001, 1.5, '750', null]) bad(() => formatRate(b));
  for (const b of ['', '2026-13-01', '2026-00-10', '2026-11-32', '12/11/2026', null, 5]) bad(() => formatDate(b));
});

test('F2 esc turns every markup character into text', () => {
  assert.equal(esc(`<script>alert("x")</script> & 'y'`), '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;y&#39;');
  assert.equal(esc(null), '');
  assert.equal(esc(undefined), '');
  assert.equal(esc(5), '5');
});

// ---------------------------------------------------------------- real snapshots from the real migrations
const OWNER = '00000000-0000-0000-0000-0000000000a1';
const db = new PGlite();
const nowSec = () => Math.floor(Date.now() / 1000);
const owner = async (sql: string, params?: unknown[]) => {
  const claims = { aal: 'aal2', amr: [{ method: 'totp', timestamp: nowSec() - 10 }] };
  await db.exec(`select set_config('app.uid', '${OWNER}', false)`);
  await db.exec(`select set_config('request.jwt.claims', '${JSON.stringify(claims)}', false)`);
  await db.exec('set role authenticated');
  try { return (await db.query(sql, params)).rows as Record<string, any>[]; } finally {
    await db.exec('reset role');
    await db.exec(`select set_config('app.uid', '', false)`);
    await db.exec(`select set_config('request.jwt.claims', '', false)`);
  }
};
await db.exec(`
  create schema auth;
  create table auth.users(id uuid primary key);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('app.uid', true), '')::uuid $$;
  create role anon nologin; create role authenticated nologin;
  grant usage on schema auth to anon, authenticated;
  grant execute on function auth.uid() to anon, authenticated;
  insert into auth.users(id) values ('${OWNER}');
`);
for (const f of fs.readdirSync(new URL('../../db/migrations/', import.meta.url)).sort()) {
  await db.exec(fs.readFileSync(new URL(`../../db/migrations/${f}`, import.meta.url), 'utf8'));
}
await db.exec(`
  insert into commercial_config(trial_days, grace_days, reminder_days, price_notice_days) values (14, 7, '{30,7,1}', 30);
  insert into plan_prices(effective_from, annual_fee_kobo) values ('2000-01-01', 100000000);
  insert into profiles(user_id, full_name, role, role_id) values ('${OWNER}', 'Ngozi Eze', 'owner', (select id from roles where is_owner));
  insert into business_settings(business_name, address, registration_number, tin, phone, email, vat_enabled, vat_rate_bp, bank_name, account_name, account_number)
    values ('Hestrum Projects & Services Limited', '12 Example Road, Port Harcourt, Rivers State', 'RC 0000000', '00000000-0001', '+2348030000000', 'accounts@example.com',
            false, 750, 'Example Bank Plc', 'Hestrum Projects & Services Limited', '0000000000');
  delete from subscription; insert into subscription(plan, current_period_end) values ('annual', '2099-01-01T00:00:00Z');
`);
const HOSTILE = `Ade <script>alert(1)</script> & "Sons" Ltd`;
const customer = (await owner('select create_customer($1, $2) as id', [HOSTILE, '45 <b>Sample</b> Street, Port Harcourt']))[0].id as string;
const lineOf = (d: string, qty: number, unit: number) => ({ description: d, qty_milli: String(qty), unit_kobo: String(unit) });
const issueInvoice = async (lines: object[], extra: object = {}) => {
  const body = { doc_type: 'invoice', customer_id: customer, payment_terms_days: 14, vat_enabled: false, notes: 'Pay within 14 days <i>please</i>', lines, ...extra };
  const id = (await owner('select save_draft(null, $1::jsonb) as r', [JSON.stringify(body)]))[0].r.id as string;
  await owner('select approve_and_issue($1)', [id]);
  return id;
};
const snapshotOf = async (id: string) => (await owner('select snapshot from documents where id = $1', [id]))[0].snapshot as Record<string, unknown>;
const issued = (type: string, data: Record<string, unknown>) => renderPage({ kind: 'issued', documentType: type, data }, THEME);

test('D1 an issued invoice: number, dates, formatted amounts, words, bank details, notes, no watermark; hostile text stays text', async () => {
  const id = await issueInvoice([lineOf('Cement 50kg', 10500, 450000), lineOf('Delivery', 1000, 25000)]);   // 10.5 x 4,500.00 = 47,250.00; + 250.00
  const snap = await snapshotOf(id);
  const { html, footer } = issued('invoice', snap);
  const t = textOf(html);
  assert.match(t, /INVOICE/);
  assert.ok(t.includes(`Invoice No: ${(snap.document as any).number}`));
  assert.match(t, /Payment terms: 14 days/);
  assert.ok(t.includes('Cement 50kg') && t.includes('10.5') && t.includes('4,500.00') && t.includes('47,250.00'));
  assert.ok(t.includes(`Total ${NAIRA}47,500.00`), t);
  assert.ok(t.includes('Amount in words: Forty-Seven Thousand Five Hundred Naira Only'));
  assert.ok(t.includes('Bank: Example Bank Plc') && t.includes('Account number: 0000000000') && t.includes('Account name: Hestrum Projects & Services Limited'));
  assert.ok(t.includes('Pay within 14 days <i>please</i>'));                                              // shown as text, not as markup
  assert.ok(!html.includes('<script>alert(1)') && !html.includes('<b>Sample</b>') && !html.includes('<i>please</i>'));
  assert.ok(html.includes('Ade &lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;Sons&quot; Ltd'));
  assert.ok(!html.includes('class="watermark"') && !html.includes('DRAFT'));
  assert.ok(html.includes(`Content-Security-Policy" content="default-src 'none'`));
  assert.ok(!/<script|<img|<link|<iframe|src=|href=/i.test(html.replace(/&lt;[\s\S]*?&gt;/g, '')));       // the page itself loads nothing
  assert.ok(!t.includes('VAT'));                                                                          // VAT off: no VAT row
  assert.ok(!t.includes('TIN:'));                                                                         // TIN only when VAT is on
  assert.ok(!t.includes('Discount'));
  const f = textOf(footer);
  assert.ok(f.includes('Prepared by Ngozi Eze') && f.includes(`Issued ${formatDate((snap.document as any).issue_date)}`) && f.includes('Thank you for your business.'));
  assert.ok(footer.includes('class="pageNumber"') && footer.includes('class="totalPages"'));
});

test('D2 VAT on: TIN in the letterhead, a VAT row with its rate, the total includes it; a discount shows its amount and the amount before VAT', async () => {
  await db.exec('update business_settings set vat_enabled = true');
  const id = await issueInvoice([lineOf('Pipes', 2000, 1000000)], { vat_enabled: true, discount_kind: 'fixed', discount_value: '100000' });
  const snap = await snapshotOf(id);
  const totals = snap.totals as Record<string, string>;
  // 2 x 10,000.00 = 20,000.00; discount 1,000.00; base 19,000.00; VAT 7.5% = 1,425.00; total 20,425.00 (worked by hand, then compared to the database)
  assert.deepEqual([totals.subtotal, totals.discount, totals.base, totals.vat, totals.total], ['2000000', '100000', '1900000', '142500', '2042500']);
  const t = textOf(issued('invoice', snap).html);
  assert.ok(t.includes('TIN: 00000000-0001'));
  assert.ok(t.includes(`Subtotal ${NAIRA}20,000.00`) && t.includes(`Discount -${NAIRA}1,000.00`) && t.includes(`Amount before VAT ${NAIRA}19,000.00`));
  assert.ok(t.includes(`VAT (7.5%) ${NAIRA}1,425.00`) && t.includes(`Total ${NAIRA}20,425.00`));
  assert.ok(t.includes('Amount in words: Twenty Thousand Four Hundred and Twenty-Five Naira Only'));
  await db.exec('update business_settings set vat_enabled = false');
  assert.ok(t.indexOf('Subtotal') < t.indexOf('Discount') && t.indexOf('Discount') < t.indexOf('Amount before VAT') && t.indexOf('Amount before VAT') < t.indexOf('VAT (7.5%)') && t.indexOf('VAT (7.5%)') < t.indexOf('Total'));
});

test('D3 a quotation shows its valid-until date and no due date', async () => {
  const id = (await owner('select save_draft(null, $1::jsonb) as r', [JSON.stringify({ doc_type: 'quotation', customer_id: customer, valid_until: '2099-03-05', vat_enabled: false, lines: [lineOf('Survey', 1000, 150000)] })]))[0].r.id as string;
  await owner('select approve_and_issue($1)', [id]);
  const t = textOf(issued('quotation', await snapshotOf(id)).html);
  assert.ok(t.includes('QUOTATION') && t.includes('Valid until: 5 March 2099') && t.includes('Quotation No:'));
  assert.ok(!t.includes('Due date') && !t.includes('Payment terms'));
});

test('D4 a 40 line invoice keeps every row, in order, under one repeating header', async () => {
  const id = await issueInvoice(Array.from({ length: 40 }, (_, i) => lineOf(`Item number ${i + 1}`, 1000, 10000 + i)));
  const { html } = issued('invoice', await snapshotOf(id));
  const rows = [...html.matchAll(/<tr><td class="c">(\d+)<\/td><td class="">Item number (\d+)<\/td>/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(rows, Array.from({ length: 40 }, (_, i) => [String(i + 1), String(i + 1)]));
  assert.equal([...html.matchAll(/<thead>/g)].length, 1);
  assert.ok(textOf(html).includes('Item number 40') && textOf(html).includes('Total'));
});

test('D5 a draft preview: DRAFT watermark, no number, no dates of issue, footer says draft; kinds and payloads must agree', async () => {
  const draft = (await owner('select save_draft(null, $1::jsonb) as r', [JSON.stringify({ doc_type: 'invoice', customer_id: customer, payment_terms_days: 7, vat_enabled: false, lines: [lineOf('Item', 1000, 250000)] })]))[0].r.id as string;
  await owner('select request_preview($1)', [draft]);
  await assert.rejects(() => owner('select preview_payload($1)', [draft]), /permission denied/);       // staff and owners cannot call it; only the worker's claim does
  // The worker receives this payload through preview_claim_job; the test reads the same function as the database superuser.
  const p = (await db.query('select preview_payload($1) as p', [draft])).rows[0] as { p: Record<string, unknown> };
  const page = renderPage({ kind: 'preview', documentType: 'invoice', data: p.p }, THEME);
  const t = textOf(page.html);
  assert.ok(page.html.includes('class="watermark"') && page.html.includes('<span>DRAFT</span>'));
  assert.ok(t.includes('INVOICE') && !t.includes('Invoice No') && !t.includes('Issue date') && t.includes(`Total ${NAIRA}2,500.00`));
  const f = textOf(page.footer);
  assert.ok(f.includes('Draft preview. Not an issued document.') && !f.includes('Issued') && !f.includes('Thank you'));
  assert.throws(() => renderPage({ kind: 'issued', documentType: 'invoice', data: p.p }, THEME), /TEMPLATE_DATA_INVALID/);
  const issuedSnap = await snapshotOf(await issueInvoice([lineOf('X', 1000, 100)]));
  assert.throws(() => renderPage({ kind: 'preview', documentType: 'invoice', data: issuedSnap }, THEME), /TEMPLATE_DATA_INVALID/);
  assert.throws(() => renderPage({ kind: 'preview', documentType: 'receipt', data: p.p }, THEME), /TEMPLATE_DATA_INVALID/);
});

let invoiceForPayment = '';
let receiptSnap: Record<string, unknown> = {};
test('D6 a receipt: stamp, what it was applied to, the three grid figures, amount in words', async () => {
  invoiceForPayment = await issueInvoice([lineOf('Generator service', 1000, 1000000)]);       // 10,000.00
  const inv = (await snapshotOf(invoiceForPayment)).document as any;
  const pay = (await owner('select record_payment($1, $2, $3, $4, $5::date, $6, $7) as id', ['rcpt-key-1', customer, '600000', 'transfer', '2026-06-01', 'TRF-0001', null]))[0].id;
  await owner('select confirm_payment($1::uuid, $2::jsonb, $3) as r', [pay, JSON.stringify([{ invoice_id: invoiceForPayment, cash_kobo: '600000', wht_kobo: '0' }]), 'Bank alert seen']);
  const rid = (await owner("select id from documents where doc_type = 'receipt' order by created_at desc limit 1"))[0].id;
  receiptSnap = await snapshotOf(rid);
  const t = textOf(issued('receipt', receiptSnap).html);
  assert.ok(t.includes('RECEIPT') && t.includes('Receipt No:') && t.includes('Payment received: 1 June 2026') && t.includes('Method: transfer') && t.includes('Reference: TRF-0001'));
  assert.ok(t.includes('PART PAID') && !t.includes('PAID PAID'));
  assert.ok(t.includes(inv.number) && t.includes('10,000.00') && t.includes('6,000.00') && t.includes('4,000.00'));          // total, paid now, balance after
  assert.ok(t.includes(`Paid on this receipt ${NAIRA}6,000.00`) && t.includes(`Withholding tax credited ${NAIRA}0.00`) && t.includes(`Total settled ${NAIRA}6,000.00`));
  assert.ok(t.includes('Amount in words: Six Thousand Naira Only'));
  assert.ok(t.includes('Received from') && t.includes('Applied to'));
});

test('D7 a credit note: reason, credit grid, effect on the invoice', async () => {
  const inv = await issueInvoice([lineOf('Pumps', 2000, 500000)]);                     // 10,000.00
  const num = ((await snapshotOf(inv)).document as any).number as string;
  const r = (await owner('select issue_credit_note($1, $2::uuid, $3::jsonb, $4) as r', ['cn-key-1', inv, JSON.stringify([lineOf('Returned pump', 1000, 500000)]), 'Faulty pump returned'])).at(0)!.r;
  const t = textOf(issued('credit_note', await snapshotOf(r.credit_note_id)).html);
  assert.ok(t.includes('CREDIT NOTE') && t.includes(`Against invoice: ${num}`) && t.includes('Faulty pump returned') && t.includes('Credited to'));
  assert.ok(t.includes(`Total credit ${NAIRA}5,000.00`) && t.includes('Amount in words: Five Thousand Naira Only'));
  assert.ok(t.includes(`Invoice total ${NAIRA}10,000.00`) && t.includes(`This credit ${NAIRA}5,000.00`) && t.includes(`Net invoice ${NAIRA}5,000.00`) && t.includes(`Balance due ${NAIRA}5,000.00`));
});

test('D8 a waybill: items with units, quantities grouped by unit, delivery details, receiver line, and no money anywhere', async () => {
  const delivery = new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10);
  const id = (await owner('select save_waybill_draft(null, $1::jsonb) as r', [JSON.stringify({ customer_id: customer, delivery_date: delivery, driver_name: 'Musa Bello', vehicle_number: 'abc123xy',
    receiver_name: 'Site Manager', notes: 'Call on arrival', lines: [{ description: 'Cement 50kg', qty_milli: '10000', unit: 'bags' }, { description: 'Tiles', qty_milli: '5000', unit: 'cartons', remarks: 'Handle with care' },
      { description: 'Sand', qty_milli: '2500', unit: 'bags' }] })]))[0].r.id as string;
  await owner('select issue_waybill($1)', [id]);
  const snap = await snapshotOf(id);
  const { html, footer } = issued('waybill', snap);
  const t = textOf(html);
  assert.ok(t.includes('WAYBILL') && t.includes('Waybill No:') && t.includes('Deliver to') && t.includes('From') && t.includes('Musa Bello') && t.includes('ABC123XY') && t.includes('Site Manager'));
  assert.ok(t.includes('Cement 50kg') && t.includes('Handle with care') && t.includes('Call on arrival'));
  assert.ok(t.includes('Total lines 3') && t.includes('Total quantity 12.5 bags, 5 cartons'), t);        // grouped by unit, never one grand total
  assert.ok(t.includes('Goods received in good condition.'));
  assert.ok(!html.includes(NAIRA) && !/naira|kobo|unit price|amount|vat|total quantity \d+ (?!bags|cartons)/i.test(t.replace('Total quantity', '')), 'no money on a waybill');
  assert.ok(!textOf(footer).includes('Thank you'));
});

// ---------------------------------------------------------------- layout rules, refusals, determinism
test('L1 the print rules of 11.5a are in the page: collapsed borders, repeating header, rows that never split, thick totals grid, readable sizes', async () => {
  const { html } = issued('invoice', await snapshotOf(await issueInvoice([lineOf('A', 1000, 100)])));
  const css = /<style>([\s\S]*?)<\/style>/.exec(html)![1];
  assert.match(css, /border-collapse: collapse/);
  assert.match(css, /thead \{ display: table-header-group; \}/);
  assert.match(css, /tr \{ break-inside: avoid; page-break-inside: avoid; \}/);
  assert.match(css, /th, td \{ border: 1px solid #111;/);
  assert.match(css, /table\.grid \{[^}]*border: 3px solid #111;/);
  assert.match(css, /table\.grid th, table\.grid td \{ border: 2px solid #111;/);
  assert.match(css, /size: A4 portrait/);
  assert.match(css, /#1f6b3a/);
  assert.match(css, /#e3f1e8/);
  assert.ok(html.includes('<th scope="col"'));
  const sizes = [...css.matchAll(/font-size: ([0-9.]+)pt/g)].map((m) => Number(m[1]));
  assert.ok(sizes.length >= 5 && sizes.every((s) => s >= 9), `font sizes ${sizes}`);                   // 9 pt body and table minimum, 8 pt only in the footer
  assert.match(css, /html \{[^}]*font-size: 10pt/);
  assert.match(css, /table \{[^}]*font-size: 9pt/);
});

test('L2 the credit line appears only when given; colours must be #RRGGBB; unknown types and malformed snapshots are refused, never half drawn', async () => {
  const snap = await snapshotOf(await issueInvoice([lineOf('A', 1000, 100)]));
  assert.ok(textOf(renderPage({ kind: 'issued', documentType: 'invoice', data: snap }, { ...THEME, creditText: 'Prepared with Hestrum DocGen' }).footer).includes('Prepared with Hestrum DocGen'));
  assert.ok(!textOf(issued('invoice', snap).footer).includes('Prepared with'));
  for (const t of [{ ...THEME, brand: 'green' }, { ...THEME, brandLight: '#fff' }, { ...THEME, brand: 'url(x)' }, { ...THEME, creditText: '' }, { ...THEME, creditText: '   ' }]) {
    bad(() => renderPage({ kind: 'issued', documentType: 'invoice', data: snap }, t));
  }
  bad(() => issued('memo', snap));
  bad(() => issued('invoice', {}));
  bad(() => issued('invoice', { ...snap, lines: [] }));
  bad(() => issued('invoice', { ...snap, lines: [{ sn: 1, description: 'x', qty_milli: '1000', unit_kobo: '1.5', line_total: '1' }] }));
  bad(() => issued('invoice', { ...snap, totals: { ...(snap.totals as object), total: '-5' } }));
  bad(() => issued('invoice', { ...snap, business: null }));
  bad(() => issued('invoice', { ...snap, document: { ...(snap.document as object), issue_date: 'yesterday' } }));
  bad(() => issued('waybill', snap));
  bad(() => issued('receipt', snap));
  bad(() => renderPage({ kind: 'issued', documentType: 'invoice', data: null as unknown as Record<string, unknown> }, THEME));
});

test('L3 the same snapshot always gives the same page: nothing depends on the clock', async () => {
  const snap = await snapshotOf(await issueInvoice([lineOf('A', 1000, 100), lineOf('B', 3000, 250)]));
  const a = issued('invoice', snap); const b = issued('invoice', JSON.parse(JSON.stringify(snap)));
  assert.deepEqual(a, b);
  assert.ok(!/20[0-9]{2}-[0-9]{2}-[0-9]{2}T[0-9:]+/.test(a.html + a.footer), 'no timestamp in the page');
});

test('L4 only a stamp the database can produce is drawn, and only invoices and quotations may be previews', () => {
  assert.ok(textOf(issued('receipt', { ...receiptSnap, stamp: 'PAID' }).html).includes('PAID'));
  for (const stamp of ['X', 'paid', '', 'PAID <b>', null]) bad(() => issued('receipt', { ...receiptSnap, stamp }));
  // a receipt-shaped payload that claims to be a preview is refused, even though the flags agree
  bad(() => renderPage({ kind: 'preview', documentType: 'receipt', data: { ...receiptSnap, preview: true } }, THEME));
});
