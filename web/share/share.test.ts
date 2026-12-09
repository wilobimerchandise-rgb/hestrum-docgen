// Tests for the customer share page. Part one feeds the page's formatting module the real snapshots the real migrations produce (PGlite).
// Part two loads the real page in real Chromium against a local file server and a mocked share function, and checks what a person sees.
// Expected values are literals written here, not read back from the code under test.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { PGlite } from '@electric-sql/pglite';
import { chromium } from 'playwright';
import type { Browser, BrowserContext, Page, Route } from 'playwright';
import { buildView, formatKobo, formatQty, formatRate, formatDate, tokenFromHash, whatsappDigits, whatsappLink, safeDownloadUrl, statusText } from './format.js';

const NAIRA = '₦';
const TOKEN = 'a'.repeat(64);
const API = 'https://api.test/functions/v1/share';
const bad = (fn: () => unknown) => assert.throws(fn, /snapshot not displayable/);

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
            false, 750, 'Example Bank Plc', 'Hestrum Projects & Services Limited', '0123456789');
  delete from subscription; insert into subscription(plan, current_period_end) values ('annual', '2099-01-01T00:00:00Z');
`);
const HOSTILE = `Ade <script>window.__xss=1</script> & "Sons" Ltd`;
const customer = (await owner('select create_customer($1, $2) as id', [HOSTILE, '45 <b>Sample</b> Street, Port Harcourt']))[0].id as string;
const lineOf = (d: string, qty: number, unit: number) => ({ description: d, qty_milli: String(qty), unit_kobo: String(unit) });
const issueInvoice = async (lines: object[], extra: object = {}) => {
  const body = { doc_type: 'invoice', customer_id: customer, payment_terms_days: 14, vat_enabled: false, notes: 'Pay within 14 days <i>please</i>', lines, ...extra };
  const id = (await owner('select save_draft(null, $1::jsonb) as r', [JSON.stringify(body)]))[0].r.id as string;
  await owner('select approve_and_issue($1)', [id]);
  return id;
};
const snapshotOf = async (id: string) => (await owner('select snapshot from documents where id = $1', [id]))[0].snapshot as Record<string, any>;

const invId = await issueInvoice([lineOf('Cement 50kg', 10500, 450000), lineOf('Delivery', 1000, 25000)]);       // 47,250.00 + 250.00 = 47,500.00
const invoice = await snapshotOf(invId);
await db.exec('update business_settings set vat_enabled = true');
const vatInvoice = await snapshotOf(await issueInvoice([lineOf('Pumps', 2000, 1000000)], { vat_enabled: true, discount_kind: 'fixed', discount_value: '100000' }));   // 20,000 - 1,000 = 19,000; VAT 1,425; 20,425
await db.exec('update business_settings set vat_enabled = false');
const quoteId = (await owner('select save_draft(null, $1::jsonb) as r', [JSON.stringify({ doc_type: 'quotation', customer_id: customer, valid_until: '2099-03-05', vat_enabled: false, lines: [lineOf('Survey', 1000, 150000)] })]))[0].r.id as string;
await owner('select approve_and_issue($1)', [quoteId]);
const quotation = await snapshotOf(quoteId);
const invForPay = await issueInvoice([lineOf('Generator service', 1000, 1000000)]);
const pay = (await owner('select record_payment($1, $2, $3, $4, $5::date, $6, $7) as id', ['rcpt-key-1', customer, '600000', 'transfer', '2026-06-01', 'TRF-0001', null]))[0].id;
await owner('select confirm_payment($1::uuid, $2::jsonb, $3) as r', [pay, JSON.stringify([{ invoice_id: invForPay, cash_kobo: '600000', wht_kobo: '0' }]), 'Bank alert seen']);
const receipt = await snapshotOf((await owner("select id from documents where doc_type = 'receipt' order by created_at desc limit 1"))[0].id);
const cnInv = await issueInvoice([lineOf('Pumps', 2000, 500000)]);
const cnRes = (await owner('select issue_credit_note($1, $2::uuid, $3::jsonb, $4) as r', ['cn-key-1', cnInv, JSON.stringify([lineOf('Returned pump', 1000, 500000)]), 'Faulty pump returned']))[0].r;
const creditNote = await snapshotOf(cnRes.credit_note_id);
const wbDate = new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10);
const wbId = (await owner('select save_waybill_draft(null, $1::jsonb) as r', [JSON.stringify({ customer_id: customer, delivery_date: wbDate, driver_name: 'Musa Bello', vehicle_number: 'abc123xy',
  receiver_name: 'Site Manager', notes: 'Call on arrival', lines: [{ description: 'Cement 50kg', qty_milli: '10000', unit: 'bags' }, { description: 'Tiles', qty_milli: '5000', unit: 'cartons', remarks: 'Handle with care' }] })]))[0].r.id as string;
await owner('select issue_waybill($1)', [wbId]);
const waybill = await snapshotOf(wbId);

// ---------------------------------------------------------------- part one: formatting and view model
test('W1 formatters, token, phone and link rules: literals, edge cases and refusals', () => {
  assert.deepEqual(['0', '5', '99', '100', '123456789', '1000000000000'].map(formatKobo), ['0.00', '0.05', '0.99', '1.00', '1,234,567.89', '10,000,000,000.00']);
  assert.deepEqual(['0', '1', '125', '1000', '2500', '1234567'].map(formatQty), ['0', '0.001', '0.125', '1', '2.5', '1,234.567']);
  assert.deepEqual([0, 1, 750, 10000].map(formatRate), ['0%', '0.01%', '7.5%', '100%']);
  assert.equal(formatDate('2026-11-12'), '12 November 2026');
  for (const b of ['', '-5', '1.5', '1e3', ' 5', '1'.repeat(19)]) bad(() => formatKobo(b));
  for (const b of [-1, 10001, 1.5, '750', null]) bad(() => formatRate(b));
  for (const b of ['', '2026-13-01', '2026-11-32', null, 5]) bad(() => formatDate(b));
  assert.equal(statusText('partly_paid'), 'Partly paid');
  assert.equal(tokenFromHash(`#${TOKEN}`), TOKEN);
  for (const h of ['', '#', `#${'A'.repeat(64)}`, `#${'a'.repeat(63)}`, `#${'a'.repeat(65)}`, `#t=${TOKEN}`, `${TOKEN}`, `#${'g'.repeat(64)}`]) assert.equal(tokenFromHash(h), null, h);
  assert.equal(whatsappDigits('+234 803 000 0000'), '2348030000000');
  assert.equal(whatsappDigits('0803-000-0000'), '2348030000000');
  assert.equal(whatsappDigits('2348030000000'), '2348030000000');
  for (const p of ['', '12345', '+44 20 7946 0958', '0803000000', '080300000000', 'call me', '+234803000000a']) assert.equal(whatsappDigits(p), null, p);
  assert.equal(whatsappLink('08030000000', 'invoice', 'INV-2026-0001'), 'https://wa.me/2348030000000?text=Hello%2C%20I%20am%20writing%20about%20Invoice%20INV-2026-0001.');
  assert.equal(whatsappLink('nope', 'invoice', 'X'), null);
  assert.equal(safeDownloadUrl('https://files.example/a.pdf?token=1'), 'https://files.example/a.pdf?token=1');
  assert.equal(safeDownloadUrl('http://127.0.0.1:9/a.pdf'), 'http://127.0.0.1:9/a.pdf');
  for (const u of ['javascript:alert(1)', 'data:text/html,x', 'http://evil.example/a.pdf', 'ftp://x/a', 'not a url', null, 5]) assert.equal(safeDownloadUrl(u), null, String(u));
});

test('W2 an invoice view from the real snapshot: heading, dates, terms, items, totals, bank, notes, WhatsApp link; hostile text stays plain text', () => {
  const v = buildView('invoice', invoice);
  const num = invoice.document.number as string;
  assert.equal(v.heading, `Invoice ${num}`);
  assert.equal(v.issuer.name, 'Hestrum Projects & Services Limited');
  assert.equal(v.issuer.tin, '');                                                                      // TIN only when VAT is on
  assert.ok(v.refs.some((r) => r.label === 'Payment terms' && r.value === '14 days'));
  assert.ok(v.refs.some((r) => r.label === 'Issue date' && r.value === formatDate(invoice.document.issue_date)));
  assert.equal(v.parties[0].name, HOSTILE);
  assert.deepEqual(v.grids[0].rows[0], ['1', 'Cement 50kg', '10.5', '4,500.00', '47,250.00']);
  assert.deepEqual(v.grids[0].rows[1], ['2', 'Delivery', '1', '250.00', '250.00']);
  assert.deepEqual(v.totals, [{ label: 'Subtotal', value: `${NAIRA}47,500.00` }, { label: 'Total', value: `${NAIRA}47,500.00`, strong: true }]);
  assert.deepEqual(v.bank, { bank_name: 'Example Bank Plc', account_name: 'Hestrum Projects & Services Limited', account_number: '0123456789' });
  assert.equal(v.notes, 'Pay within 14 days <i>please</i>');
  assert.equal(v.whatsapp, `https://wa.me/2348030000000?text=${encodeURIComponent(`Hello, I am writing about Invoice ${num}.`)}`);
});

test('W3 VAT and discount: TIN shows when VAT is on, the discount row and the amount before VAT appear, the total includes VAT', () => {
  const v = buildView('invoice', vatInvoice);
  assert.equal(v.issuer.tin, '00000000-0001');
  assert.deepEqual(v.totals.map((r) => [r.label, r.value]), [['Subtotal', `${NAIRA}20,000.00`], ['Discount', `-${NAIRA}1,000.00`], ['Amount before VAT', `${NAIRA}19,000.00`], ['VAT (7.5%)', `${NAIRA}1,425.00`], ['Total', `${NAIRA}20,425.00`]]);
});

test('W4 a quotation shows valid-until and no due date; receipts, credit notes and waybills never show bank details', () => {
  const q = buildView('quotation', quotation);
  assert.ok(q.refs.some((r) => r.label === 'Valid until' && r.value === '5 March 2099'));
  assert.ok(!q.refs.some((r) => r.label === 'Due date' || r.label === 'Payment terms'));
  assert.notEqual(q.bank, null);
  assert.equal(buildView('receipt', receipt).bank, null);
  assert.equal(buildView('credit_note', creditNote).bank, null);
  assert.equal(buildView('waybill', waybill).bank, null);
});

test('W5 a receipt: stamp, what it was applied to, settled totals', () => {
  const v = buildView('receipt', receipt);
  assert.equal(v.stamp, 'PART PAID');
  assert.deepEqual(v.refs.filter((r) => r.label !== 'Issue date').map((r) => [r.label, r.value]), [['Payment received', '1 June 2026'], ['Method', 'transfer'], ['Reference', 'TRF-0001']]);
  assert.equal(v.parties[0].heading, 'Received from');
  assert.deepEqual(v.grids[0].rows[0].slice(2), ['10,000.00', '0.00', '6,000.00', '0.00', '4,000.00']);
  assert.deepEqual(v.totals.map((r) => r.value), [`${NAIRA}6,000.00`, `${NAIRA}0.00`, `${NAIRA}6,000.00`]);
});

test('W6 a credit note: reason, credit totals and the effect on the invoice', () => {
  const v = buildView('credit_note', creditNote);
  assert.ok(v.refs.some((r) => r.label === 'Against invoice'));
  assert.equal(v.parties[0].heading, 'Credited to');
  assert.deepEqual(v.blocks[0], { heading: 'Reason', rows: [{ label: '', value: 'Faulty pump returned' }] });
  assert.equal(v.totals.at(-1)!.value, `${NAIRA}5,000.00`);
  const effect = v.blocks[1];
  assert.deepEqual(effect.rows.map((r) => [r.label, r.value]), [['Invoice total', `${NAIRA}10,000.00`], ['Earlier credits', `${NAIRA}0.00`], ['This credit', `${NAIRA}5,000.00`], ['Net invoice', `${NAIRA}5,000.00`], ['Paid to date', `${NAIRA}0.00`], ['Balance due', `${NAIRA}5,000.00`]]);
});

test('W7 a waybill view carries no money at all and groups quantities by unit', () => {
  const v = buildView('waybill', waybill);
  const everything = JSON.stringify({ ...v, bank: undefined });                                          // bank is null here (asserted in W4); the rest must hold no money words
  assert.deepEqual(everything.match(/\u20A6|naira|kobo|price|\bvat\b|\bbank|account (name|number)/gi) ?? [], [], everything);
  assert.deepEqual(v.totals, [{ label: 'Total lines', value: '2' }, { label: 'Total quantity', value: '10 bags, 5 cartons' }]);
  assert.deepEqual(v.blocks[0].rows.map((r) => [r.label, r.value]).slice(0, 2), [['Driver', 'Musa Bello'], ['Vehicle number', 'ABC123XY']]);
  assert.equal(v.grids[0].rows[1][4], 'Handle with care');
});

test('W8 a snapshot that is not shaped like an issued snapshot is refused, never half shown', () => {
  bad(() => buildView('invoice', null));
  bad(() => buildView('invoice', {}));
  bad(() => buildView('letter', invoice));
  bad(() => buildView('invoice', { ...invoice, lines: [] }));
  bad(() => buildView('invoice', { ...invoice, totals: { ...invoice.totals, total: 4750.5 } }));
  bad(() => buildView('invoice', { ...invoice, totals: { ...invoice.totals, total: '1e3' } }));
  bad(() => buildView('receipt', { ...receipt, stamp: 'FREE' }));
  bad(() => buildView('invoice', { ...invoice, document: { ...invoice.document, issue_date: 'yesterday' } }));
});

// ---------------------------------------------------------------- part two: the real page in real Chromium
const webDir = new URL('./', import.meta.url);
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript' };
let apiMeta = API;
const server = http.createServer((req, res) => {
  const name = (req.url ?? '/').split('?')[0].replace(/^\//, '') || 'index.html';
  if (!/^[a-z]+\.(html|css|js)$/.test(name) || !fs.existsSync(new URL(name, webDir))) { res.writeHead(404); res.end(); return; }
  let body = fs.readFileSync(new URL(name, webDir), 'utf8');
  if (name === 'index.html') body = body.replace('<meta name="share-api" content="">', `<meta name="share-api" content="${apiMeta}">`);
  res.writeHead(200, { 'content-type': TYPES[name.slice(name.lastIndexOf('.'))] });
  res.end(body);
});
await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
const BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const browser: Browser = await chromium.launch({ chromiumSandbox: process.env.ENGINE_TEST_NO_SANDBOX === '1' ? false : true });
after(async () => { await browser.close(); server.closeAllConnections(); await new Promise<void>((ok) => server.close(() => ok())); await db.close(); });

type Answer = { status: number; body?: unknown };
type Api = { resolves: Array<{ body: any; headers: Record<string, string> }>; views: Array<{ body: any }>; answer: (n: number) => Answer | 'abort' };
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'POST, OPTIONS' };

async function open(opts: { answer: Api['answer']; width?: number; colorScheme?: 'light' | 'dark'; hash?: string; meta?: string; hidden?: boolean; clock?: boolean }): Promise<{ page: Page; ctx: BrowserContext; api: Api }> {
  apiMeta = opts.meta ?? API;
  const ctx = await browser.newContext({ viewport: { width: opts.width ?? 375, height: 800 }, colorScheme: opts.colorScheme ?? 'light', permissions: ['clipboard-read', 'clipboard-write'] });
  const api: Api = { resolves: [], views: [], answer: opts.answer };
  await ctx.route('https://api.test/**', async (route: Route) => {
    const r = route.request();
    if (r.method() === 'OPTIONS') { await route.fulfill({ status: 204, headers: CORS }); return; }
    if (r.url().endsWith('/resolve')) {
      api.resolves.push({ body: JSON.parse(r.postData() ?? '{}'), headers: r.headers() });
      const a = api.answer(api.resolves.length);
      if (a === 'abort') { await route.abort('connectionrefused'); return; }
      await route.fulfill({ status: a.status, headers: { ...CORS, 'content-type': 'application/json' }, body: JSON.stringify(a.body ?? {}) });
    } else if (r.url().endsWith('/view')) {
      api.views.push({ body: JSON.parse(r.postData() ?? '{}') });
      await route.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'application/json' }, body: '{"counted":true}' });
    } else await route.fulfill({ status: 404, headers: CORS, body: '{}' });
  });
  const page = await ctx.newPage();
  if (opts.hidden) await page.addInitScript(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (window as any).__vis ?? 'hidden' }); });
  if (opts.clock) await page.clock.install();
  await page.goto(`${BASE}/index.html${opts.hash ?? `#${TOKEN}`}`);
  return { page, ctx, api };
}
const settled = (page: Page) => page.waitForSelector('main[aria-busy="false"]');
const live = (type: string, snapshot: unknown, extra: Record<string, unknown> = {}): Answer => ({ status: 200, body: { available: true, document_type: type, status: 'issued', number: (snapshot as any).document?.number ?? null, snapshot, pdf: { url: 'https://files.example/pdf/x/INV.pdf?token=t1', expires_in: 600 }, expires_at: null, ...extra } });
const PDF_URL = 'https://files.example/pdf/x/INV.pdf?token=t1';

test('B1 an invoice shows what the customer needs; hostile text is shown as text; one resolve and exactly one view beacon, both carrying only the token', async () => {
  const { page, ctx, api } = await open({ answer: () => live('invoice', invoice) });
  await settled(page);
  assert.equal(await page.locator('h1').innerText(), `Invoice ${invoice.document.number}`);
  assert.equal(await page.title(), `Hestrum Projects & Services Limited - Invoice ${invoice.document.number}`);
  assert.equal(await page.getByRole('link', { name: 'Download PDF' }).getAttribute('href'), PDF_URL);
  assert.equal(await page.getByRole('link', { name: 'Message us on WhatsApp' }).getAttribute('target'), '_blank');
  const text = await page.locator('main').innerText();
  assert.ok(text.includes(HOSTILE) && text.includes('Pay within 14 days <i>please</i>') && text.includes('0123456789') && text.includes('Example Bank Plc'));
  assert.equal(await page.locator('main script, main b, main i, main img, main iframe').count(), 0);
  assert.equal(await page.evaluate(() => (window as any).__xss), undefined);
  const grid = page.getByRole('region', { name: /Items/ });
  assert.equal(await grid.getAttribute('tabindex'), '0');
  assert.deepEqual(await grid.locator('th').allInnerTexts(), ['SN', 'Description', 'Qty', `Unit price (${NAIRA})`, `Amount (${NAIRA})`]);
  await page.waitForFunction(() => true);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(api.resolves.length, 1);
  assert.deepEqual(api.resolves[0].body, { token: TOKEN });
  assert.equal(api.resolves[0].headers.referer, undefined);
  assert.equal(api.views.length, 1);
  assert.deepEqual(api.views[0].body, { token: TOKEN });
  await ctx.close();
});

test('B2 Copy account number puts the number on the clipboard and says so; the button is usable again afterwards', async () => {
  const { page, ctx } = await open({ answer: () => live('invoice', invoice) });
  await settled(page);
  const btn = page.getByRole('button', { name: 'Copy account number' });
  await btn.click();
  await page.getByText('Account number copied.').waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), '0123456789');
  assert.equal(await btn.isDisabled(), false);
  await ctx.close();
});

test('B3 an unknown link, a malformed link and a missing token all give the same page; a malformed link makes no request at all', async () => {
  const pages: string[] = [];
  const a = await open({ answer: () => ({ status: 404, body: { available: false } }) });
  await settled(a.page); pages.push(await a.page.locator('main').innerText()); assert.equal(a.api.resolves.length, 1); assert.equal(a.api.views.length, 0); await a.ctx.close();
  for (const hash of ['', '#abc', `#${'A'.repeat(64)}`, `#t=${TOKEN}`]) {
    const m = await open({ answer: () => live('invoice', invoice), hash });
    await settled(m.page); pages.push(await m.page.locator('main').innerText());
    assert.equal(m.api.resolves.length, 0, hash); assert.equal(m.api.views.length, 0);
    await m.ctx.close();
  }
  assert.ok(pages.every((p) => p === pages[0]) && pages[0].includes('This link is not available'));
});

test('B4 a rate limit, a server error and a network failure each offer Try again, and trying again shows the next answer', async () => {
  const { page, ctx, api } = await open({ answer: (n) => (n === 1 ? { status: 429, body: { error: 'too_many_requests' } } : n === 2 ? { status: 502, body: { error: 'try_again' } } : n === 3 ? 'abort' : live('invoice', invoice)) });
  await settled(page);
  assert.ok((await page.locator('main').innerText()).includes('Too many attempts'));
  await page.getByRole('button', { name: 'Try again' }).click();
  await page.getByText('We could not load your document').waitFor();
  await page.getByRole('button', { name: 'Try again' }).click();
  await page.getByText('We could not load your document').waitFor();
  assert.equal(api.resolves.length, 3);
  await page.getByRole('button', { name: 'Try again' }).click();
  await page.getByRole('link', { name: 'Download PDF' }).waitFor();
  assert.equal(api.resolves.length, 4);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(api.views.length, 1);
  await ctx.close();
});

test('B5 a bot refusal and an answer that is not a document show a plain page, never a broken one', async () => {
  const a = await open({ answer: () => ({ status: 403, body: { error: 'not_for_bots' } }) });
  await settled(a.page); assert.ok((await a.page.locator('main').innerText()).includes('Open this link in a web browser')); await a.ctx.close();
  const b = await open({ answer: () => ({ status: 200, body: { available: true, document_type: 'invoice', status: 'issued', snapshot: { nothing: 1 } } }) });
  await settled(b.page); assert.ok((await b.page.locator('main').innerText()).includes('We could not show this document')); assert.equal(b.api.views.length, 0); await b.ctx.close();
  const c = await open({ answer: () => ({ status: 200, body: 'nonsense' }) });
  await settled(c.page); assert.ok((await c.page.locator('main').innerText()).includes('We could not load your document')); await c.ctx.close();
});

test('B6 a cancelled document says so in words, offers no download and no bank details; a document without a PDF says it is not ready', async () => {
  const a = await open({ answer: () => live('invoice', invoice, { status: 'void', pdf: null }) });
  await settled(a.page);
  const t = await a.page.locator('main').innerText();
  assert.ok(t.includes('This document has been cancelled') && t.includes('Void'));
  assert.equal(await a.page.getByRole('link', { name: 'Download PDF' }).count(), 0);
  assert.ok(!t.includes('0123456789') && !t.includes('Payment details') && !t.includes('not ready'));
  await a.ctx.close();
  const d = await open({ answer: () => live('invoice', invoice, { status: 'cancelled' }) });          // even if a link were sent for a cancelled document, none is offered
  await d.page.waitForSelector('main[aria-busy="false"]');
  assert.equal(await d.page.getByRole('link', { name: 'Download PDF' }).count(), 0);
  await d.ctx.close();
  const b = await open({ answer: () => live('invoice', invoice, { pdf: null }) });
  await settled(b.page);
  assert.ok((await b.page.locator('main').innerText()).includes('The PDF is not ready yet'));
  assert.equal(await b.page.getByRole('link', { name: 'Download PDF' }).count(), 0);
  await b.ctx.close();
  const c = await open({ answer: () => live('invoice', invoice, { pdf: { url: 'javascript:alert(1)', expires_in: 600 } }) });
  await settled(c.page);
  assert.equal(await c.page.getByRole('link', { name: 'Download PDF' }).count(), 0);
  await c.ctx.close();
});

test('B7 a page with no function address says it is not set up and makes no request', async () => {
  const { page, ctx, api } = await open({ answer: () => live('invoice', invoice), meta: '' });
  await settled(page);
  assert.ok((await page.locator('main').innerText()).includes('This page is not set up'));
  assert.equal(api.resolves.length, 0);
  await ctx.close();
  const o = await open({ answer: () => live('invoice', invoice), meta: 'http://evil.example/share' });
  await settled(o.page);
  assert.ok((await o.page.locator('main').innerText()).includes('This page is not set up'));
  await o.ctx.close();
});

test('B8 a view is sent only once the page is visible to a person', async () => {
  const { page, ctx, api } = await open({ answer: () => live('invoice', invoice), hidden: true });
  await settled(page);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(api.views.length, 0);
  await page.evaluate(() => { (window as any).__vis = 'visible'; document.dispatchEvent(new Event('visibilitychange')); document.dispatchEvent(new Event('visibilitychange')); });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(api.views.length, 1);
  await ctx.close();
});

test('B9 before the signed link runs out the page offers a fresh one, and the fresh one works', async () => {
  const { page, ctx, api } = await open({ clock: true, answer: (n) => live('invoice', invoice, { pdf: { url: n === 1 ? PDF_URL : 'https://files.example/pdf/x/INV.pdf?token=t2', expires_in: 20 } }) });
  await settled(page);
  assert.equal(await page.getByRole('link', { name: 'Download PDF' }).getAttribute('href'), PDF_URL);
  await page.clock.fastForward(6000);
  await page.getByRole('button', { name: 'Get a new download link' }).click();
  await page.waitForFunction(() => document.querySelector('a.btn')?.getAttribute('href')?.endsWith('token=t2'));
  assert.equal(api.resolves.length, 2);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(api.views.length, 1);                                                                   // getting a new link is not a new view
  await ctx.close();
});

test('B10 on a 375px phone a 40-line invoice never makes the page scroll sideways; the item grid scrolls inside its own box', async () => {
  const lines = Array.from({ length: 40 }, (_, i) => lineOf(`Item number ${i + 1} with a long description to force wide columns`, 1000, 123456));
  const big = await snapshotOf(await issueInvoice(lines));
  const { page, ctx } = await open({ answer: () => live('invoice', big), width: 375 });
  await settled(page);
  const m = await page.evaluate(() => {
    const region = document.querySelector('.scroll') as HTMLElement;
    return { page: document.documentElement.scrollWidth <= window.innerWidth, inner: region.scrollWidth > region.clientWidth, rows: region.querySelectorAll('tbody tr').length };
  });
  assert.deepEqual(m, { page: true, inner: true, rows: 40 });
  await ctx.close();
});

for (const scheme of ['light', 'dark'] as const) {
  test(`B11 accessibility in ${scheme} mode: text at least 14px, targets at least 44px, text contrast at least 4.5:1, visible focus, status never by colour alone`, async () => {
    const { page, ctx } = await open({ answer: () => live('invoice', invoice, { status: 'accepted' }), colorScheme: scheme, width: 375 });
    await settled(page);
    const r = await page.evaluate(() => {
      const lum = (c: string) => { const [R, G, B] = (c.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number).map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }); return 0.2126 * R + 0.7152 * G + 0.0722 * B; };
      const ratio = (a: string, b: string) => { const x = lum(a); const y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
      const bgOf = (e: Element): string => { let n: Element | null = e; while (n) { const c = getComputedStyle(n).backgroundColor; if (c && !/rgba\(.*, 0\)|transparent/.test(c)) return c; n = n.parentElement; } return 'rgb(255, 255, 255)'; };
      const small: string[] = []; const low: string[] = [];
      for (const e of document.querySelectorAll('main *')) {
        const own = [...e.childNodes].some((n) => n.nodeType === 3 && (n.textContent ?? '').trim() !== '');
        if (!own || e.classList.contains('sr-only')) continue;
        const cs = getComputedStyle(e);
        if (parseFloat(cs.fontSize) < 14) small.push(e.tagName + ':' + cs.fontSize);
        const c = ratio(cs.color, bgOf(e)); if (c < 4.5) low.push(`${e.tagName}.${e.className} ${c.toFixed(2)}`);
      }
      const targets = [...document.querySelectorAll('a.btn, button')].map((e) => { const b = e.getBoundingClientRect(); return [e.textContent, Math.round(b.height), Math.round(b.width)]; });
      const badge = document.querySelector('.badge');
      return { small, low, targets, badge: badge?.textContent ?? null, scheme: getComputedStyle(document.body).backgroundColor };
    });
    assert.deepEqual(r.small, []); assert.deepEqual(r.low, []);
    assert.ok(r.targets.length >= 3 && r.targets.every(([, h, w]) => (h as number) >= 44 && (w as number) >= 44), JSON.stringify(r.targets));
    assert.equal(r.badge, 'Accepted');
    assert.equal(r.scheme, scheme === 'dark' ? 'rgb(18, 18, 18)' : 'rgb(255, 255, 255)');
    await page.getByRole('button', { name: 'Copy account number' }).focus();
    const outline = await page.evaluate(() => { const s = getComputedStyle(document.activeElement!); return [s.outlineStyle, parseFloat(s.outlineWidth)]; });
    assert.deepEqual(outline, ['solid', 3]);
    await ctx.close();
  });
}

test('B12 receipts, credit notes and waybills render in the real page; the waybill shows no money and no payment details', async () => {
  for (const [type, snap] of [['receipt', receipt], ['credit_note', creditNote], ['waybill', waybill]] as const) {
    const { page, ctx } = await open({ answer: () => live(type, snap), width: 768 });
    await settled(page);
    const t = await page.locator('main').innerText();
    assert.ok(t.includes((snap as any).document.number), type);
    if (type === 'receipt') assert.ok(t.includes('PART PAID') && t.includes('Received from'));
    if (type === 'credit_note') assert.ok(t.includes('Faulty pump returned') && t.includes('Effect on invoice'));
    if (type === 'waybill') assert.ok(!t.includes(NAIRA) && !t.includes('Payment details') && t.includes('10 bags, 5 cartons'));
    await ctx.close();
  }
});
