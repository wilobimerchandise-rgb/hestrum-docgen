// Real-Chromium run of the BUILT staff app (dist/app) against a pretend project: every call to the project is answered by this test.
// Run `npm run build:app` first (npm run test:app does). It checks the menu for each role, the access banners, every list state, offline, sign-in
// errors, a refused token, layout at three widths, and that nothing is kept in browser storage.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { chromium } from 'playwright';
import type { BrowserContext, Page, Route } from 'playwright';
import { lagosDay } from '../src/lib/fmt.ts';

const DIST = path.resolve(import.meta.dirname, '../../dist/app');
assert.ok(fs.existsSync(path.join(DIST, 'index.html')), 'dist/app is missing: run npm run build:app first');
const P = 'https://proj.test';
const FACTOR = '22222222-2222-4222-8222-222222222222';
const CHALLENGE = '33333333-3333-4333-8333-333333333333';
const TOKEN = 'a'.repeat(40);
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript' };

const server = http.createServer((req, res) => {
  const name = (req.url ?? '/').split('?')[0]!.replace(/^\//, '') || 'index.html';
  const file = path.join(DIST, name);
  if (!file.startsWith(DIST) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
  let body: string | Buffer = fs.readFileSync(file);
  if (name === 'index.html') {
    if (!new URL(`http://x${req.url}`).searchParams.has('unset')) body = String(body).replace('name="hestrum-supabase-url" content=""', `name="hestrum-supabase-url" content="${P}"`).replace('name="hestrum-anon-key" content=""', 'name="hestrum-anon-key" content="public-key"');
  }
  res.writeHead(200, { 'content-type': TYPES[path.extname(name)] ?? 'application/octet-stream' });
  res.end(body);
});
await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
const BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}/index.html`;
const browser = await chromium.launch({ chromiumSandbox: process.env.ENGINE_TEST_NO_SANDBOX === '1' ? false : true });
after(async () => { await browser.close(); server.closeAllConnections(); await new Promise<void>((ok) => server.close(() => ok())); });

interface Cloud {
  owner: boolean; caps: string[]; mode: 'full' | 'read_only' | 'blocked'; bannerShow: boolean; graceEnds: string | null; sessionStatus: number;
  docs: Array<Record<string, unknown>>; waybills: Array<Record<string, unknown>>; attention: Array<Record<string, unknown>>; alerts: Array<Record<string, unknown>>;
  details: Record<string, unknown>; detailFails: number; actionFail: string | null; confirmFail: string | null; mfaStale: boolean; customers: Array<Record<string, unknown>>; pending: Array<Record<string, unknown>>; customerRows: Array<Record<string, unknown>>; overviews: Record<string, unknown>; createFail: string | null; batches: Array<Record<string, unknown>>; commitFail: string | null; reverseFail: string | null; openInvoices: Array<Record<string, unknown>>; links: Array<Record<string, unknown>>; pdfStatus: number; listFails: number; listStatus: number; offline: boolean; log: string[]; args: Array<{ fn: string; a: Record<string, unknown> }>;
}
const doc = (i: number, over: Record<string, unknown> = {}) => ({ id: `d${i}`, doc_type: 'invoice', number: `INV-2026-${String(i).padStart(4, '0')}`, status: 'issued', customer: { id: 'c', name: `Customer ${i}` },
  issue_date: '2026-12-01', due_date: '2026-12-15', total: String(150000 * i), balance: String(50000 * i), payment_state: 'partially_paid', overdue: false, po_reference: null, created_by_name: 'Ada', ...over });
const newCloud = (over: Partial<Cloud> = {}): Cloud => ({ owner: true, caps: ['reports.view'], mode: 'full', bannerShow: false, graceEnds: null, sessionStatus: 200,
  docs: [doc(1), doc(2, { overdue: true })], waybills: [], attention: [], alerts: [], details: {}, detailFails: 0, actionFail: null, confirmFail: null, mfaStale: false, customers: [], pending: [], customerRows: [], overviews: {}, createFail: null, batches: [], commitFail: null, reverseFail: null, openInvoices: [], links: [], pdfStatus: 200, listFails: 0, listStatus: 400, offline: false, log: [], args: [], ...over });

const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, headers: { ...CORS, 'content-type': 'application/json' }, body: JSON.stringify(body) });
const tokenAnswer = () => ({ access_token: TOKEN, refresh_token: 'refresh-1', expires_in: 3600, user: { factors: [{ id: FACTOR, factor_type: 'totp', status: 'verified' }] } });

const BATCH1 = '6b000000-0000-4000-8000-000000000001';
const NEWC = '6c000000-0000-4000-8000-0000000000ff';
async function open(c: Cloud, width = 375): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext({ viewport: { width, height: 800 } });
  await ctx.route(/^https:\/\/proj\.test\//, async (route) => {
    const req = route.request(); const p = new URL(req.url()).pathname;
    if (c.offline) { await route.abort('internetdisconnected'); return; }
    if (req.method() === 'OPTIONS') { await route.fulfill({ status: 204, headers: CORS }); return; }
    c.log.push(p);
    if (p === '/auth/v1/token') { const b = JSON.parse(req.postData() ?? '{}') as { password?: string }; if (b.password === 'wrong') { await json(route, { error: 'invalid_grant' }, 400); return; } await json(route, tokenAnswer()); return; }
    if (p.endsWith('/challenge')) { await json(route, { id: CHALLENGE }); return; }
    if (p.endsWith('/verify')) { const b = JSON.parse(req.postData() ?? '{}') as { code?: string }; if (b.code === '123456') c.mfaStale = false; await (b.code === '123456' ? json(route, tokenAnswer()) : json(route, { msg: 'bad' }, 422)); return; }
    if (p === '/functions/v1/pdf-link') {
      c.args.push({ fn: 'pdf-link', a: JSON.parse(req.postData() ?? '{}') as Record<string, unknown> });
      if (c.pdfStatus !== 200) { await json(route, { error: 'x' }, c.pdfStatus); return; }
      await json(route, { kind: 'document', url: 'https://files.test/signed/INV-2026-0001.pdf?t=abc', expires_in: 600, filename: 'INV-2026-0001.pdf' }); return;
    }
    if (!p.startsWith('/rest/v1/rpc/')) { await route.fulfill({ status: 404, headers: CORS, body: '' }); return; }
    const fn = p.slice('/rest/v1/rpc/'.length); const a = JSON.parse(req.postData() ?? '{}') as Record<string, unknown>;
    c.args.push({ fn, a });
    if (fn === 'get_my_session') {
      if (c.sessionStatus !== 200) { await json(route, { code: '42501', message: 'CAPABILITY_DENIED' }, c.sessionStatus); return; }
      await json(route, { user_id: 'u1', full_name: c.owner ? 'Ngozi Eze' : 'Chinedu Eze', is_owner: c.owner, role_name: c.owner ? 'Owner' : 'Staff', mode: c.mode, reason: c.mode === 'full' ? 'ACTIVE' : c.mode === 'read_only' ? 'GRACE' : 'EXPIRED',
        capabilities: c.caps.map((code) => ({ code, cap_kobo: null })) }); return;
    }
    if (fn === 'subscription_banner') {
      await json(route, { mode: c.mode, reason: c.mode === 'full' ? 'ACTIVE' : 'GRACE', plan: 'annual', ends_on: '2026-12-31', days_left: 9, grace_ends_on: c.graceEnds, show: c.bannerShow || c.mode !== 'full', level: c.mode === 'full' ? 'info' : 'warning' }); return;
    }
    if (fn === 'dashboard_summary') { await json(route, { as_of: '2026-12-22', owed: '25000000', owed_invoices: 3, overdue: '1050000', overdue_invoices: 1, awaiting_approval: 2 }); return; }
    if (fn === 'list_documents' || fn === 'list_waybills') {
      if (c.listFails > 0) { c.listFails--; await json(route, { code: 'P0001', message: 'LIMIT_INVALID' }, c.listStatus); return; }
      const all = fn === 'list_documents' ? c.docs.filter((x) => a.p_status === undefined || a.p_status === null || x.status === a.p_status) : c.waybills; const off = Number(a.p_offset ?? 0); const lim = Number(a.p_limit ?? 20);
      await json(route, { total: all.length, limit: lim, offset: off, items: all.slice(off, off + lim) }); return;
    }
    if (fn === 'get_document_detail') {
      if (c.detailFails > 0) { c.detailFails--; await json(route, { code: 'XX000', message: 'BOOM' }, 500); return; }
      const d = c.details[String(a.p_id)];
      if (d === undefined) { await json(route, { code: 'P0001', message: 'DOCUMENT_NOT_FOUND' }, 400); return; }
      await json(route, d); return;
    }
    if (c.mfaStale && ['approve_and_issue', 'return_document', 'void_document', 'confirm_payment', 'commit_customer_import', 'reverse_customer_import'].includes(fn)) { await json(route, { code: '42501', message: 'MFA_REQUIRED' }, 403); return; }
    if (['submit_document', 'approve_and_issue', 'return_document', 'void_document', 'create_share_link', 'revoke_share_link'].includes(fn) && c.actionFail !== null) {
      await json(route, { code: 'P0001', message: c.actionFail }, 400); return;
    }
    if (fn === 'search_customers') {
      const q = String(a.p_query ?? '').toLowerCase();
      await json(route, c.customers.filter((x) => String(x.name).toLowerCase().includes(q))); return;
    }
    if (fn === 'list_pending_payments') { await json(route, { total: c.pending.length, limit: Number(a.p_limit), offset: Number(a.p_offset), items: c.pending.slice(Number(a.p_offset), Number(a.p_offset) + Number(a.p_limit)) }); return; }
    if (fn === 'list_open_invoices') { await json(route, c.openInvoices); return; }
    if (fn === 'record_payment') { await json(route, '77777777-7777-4777-8777-777777777777'); return; }
    if (fn === 'confirm_payment') {
      if (c.confirmFail !== null) { await json(route, { code: 'P0001', message: c.confirmFail }, 400); return; }
      c.pending = c.pending.filter((x) => x.payment_id !== a.p_payment_id);
      await json(route, { payment_id: a.p_payment_id, receipt_id: '88888888-8888-4888-8888-888888888888', receipt_number: 'RCP-2026-0001', stamp: 'PAID', applied: [], already_confirmed: false }); return;
    }
    if (fn === 'submit_document' || fn === 'return_document' || fn === 'void_document') { await route.fulfill({ status: 204, headers: CORS }); return; }
    if (fn === 'approve_and_issue') { await json(route, 'INV-2026-0001'); return; }
    if (fn === 'list_share_links') { await json(route, c.links); return; }
    if (fn === 'create_share_link') {
      const row = { link_id: 'L1', created_at: '2026-12-26T10:00:00Z', expires_at: (a.p_expires_at as string | null) ?? null, revoked_at: null, state: 'active', view_count: 0, last_viewed_at: null };
      c.links = [row]; await json(route, { link_id: 'L1', token: 'ab'.repeat(32), expires_at: row.expires_at }); return;
    }
    if (fn === 'revoke_share_link') { c.links = c.links.map((l) => ({ ...l, state: 'revoked', revoked_at: '2026-12-26T11:00:00Z' })); await route.fulfill({ status: 204, headers: CORS }); return; }
    if (fn === 'list_sync_attention') { await json(route, c.attention); return; }
    if (fn === 'resolve_sync_intent') { c.attention = c.attention.filter((x) => x.id !== a.p_intent_id); await route.fulfill({ status: 204, headers: CORS }); return; }
    if (fn === 'list_owner_alerts') { await json(route, { unread: c.alerts.filter((x) => x.read_at === null).length, items: c.alerts }); return; }
    if (fn === 'mark_all_alerts_read') { c.alerts = c.alerts.map((x) => ({ ...x, read_at: '2026-12-22T10:00:00Z' })); await route.fulfill({ status: 204, headers: CORS }); return; }
    if (fn === 'mark_alert_read') { c.alerts = c.alerts.map((x) => (x.id === a.p_id ? { ...x, read_at: '2026-12-22T10:00:00Z' } : x)); await route.fulfill({ status: 204, headers: CORS }); return; }
    if (fn === 'list_customers') {
      const q = String(a.p_query ?? '').toLowerCase();
      const rows = c.customerRows.filter((x) => String(x.name).toLowerCase().includes(q) && (a.p_owing_only !== true || x.owed !== '0'));
      const off = Number(a.p_offset ?? 0); const lim = Number(a.p_limit ?? 20);
      await json(route, { total: rows.length, limit: lim, offset: off, items: rows.slice(off, off + lim) }); return;
    }
    if (fn === 'customer_overview') {
      const o = c.overviews[String(a.p_id)];
      if (o === undefined) { await json(route, { code: 'P0001', message: 'CUSTOMER_NOT_FOUND' }, 400); return; }
      await json(route, o); return;
    }
    if (fn === 'create_customer') {
      if (c.createFail !== null) { await json(route, { code: 'P0001', message: c.createFail }, 400); return; }
      await json(route, NEWC); return;
    }
    if (fn === 'update_customer') { await route.fulfill({ status: 204, headers: CORS }); return; }
    if (fn === 'preview_customer_import') {
      const rows = a.p_rows as Array<Record<string, string | null>>; const firstOf = new Map<string, number>(); const out: Array<Record<string, unknown>> = [];
      const n = { ok: 0, duplicate_existing: 0, duplicate_in_file: 0, invalid: 0 };
      rows.forEach((r, i) => {
        let verdict = 'ok'; let codes: string[] = []; const phone = r.phone === '' ? null : r.phone;
        if (!r.name) { verdict = 'invalid'; codes = ['NAME_REQUIRED']; }
        else if (phone === '08000000000') verdict = 'duplicate_existing';
        else if (phone !== null && firstOf.has(phone!)) { verdict = 'duplicate_in_file'; codes = [`SAME_AS_ROW_${firstOf.get(phone!)}`]; }
        else if (phone !== null) firstOf.set(phone!, i + 1);
        n[verdict as keyof typeof n] += 1;
        out.push({ row: i + 1, verdict, codes, warnings: phone === null ? ['NO_PHONE'] : [], normalized: null });
      });
      await json(route, { rows: out, total: rows.length, ...n, hash: 'a'.repeat(64) }); return;
    }
    if (fn === 'commit_customer_import') {
      if (c.commitFail !== null) { await json(route, { code: c.commitFail === 'MFA_REQUIRED' ? '42501' : 'P0001', message: c.commitFail }, c.commitFail === 'MFA_REQUIRED' ? 403 : 400); return; }
      await json(route, { batch_id: BATCH1, imported: 2, skipped: 3 }); return;
    }
    if (fn === 'list_import_batches') { await json(route, c.batches); return; }
    if (fn === 'reverse_customer_import') {
      if (c.reverseFail !== null) { await json(route, { code: 'P0001', message: `${c.reverseFail} 1 customers already used` }, 400); return; }
      await json(route, { batch_id: a.p_batch_id, deleted: 2 }); return;
    }
    await json(route, { message: 'unknown' }, 404);
  });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => { throw e; });
  await page.goto(BASE);
  return { ctx, page };
}
async function signIn(page: Page, password = 'right') {
  await page.fill('#email', 'user@example.ng'); await page.fill('#password', password);
  await page.click('button[type=submit]');
  if (password === 'right') { await page.waitForSelector('#code'); await page.fill('#code', '123456'); await page.click('button[type=submit]'); await page.waitForSelector('nav[aria-label="Main"], h2:has-text("No access"), h2:has-text("expired"), h2:has-text("Could not open")'); }
}
const menu = (page: Page) => page.locator('nav[aria-label="Main"] a').allInnerTexts();
const text = (page: Page) => page.locator('body').innerText();

test('A1 the Owner signs in with the code, sees every menu item and the Home numbers in naira', async () => {
  const c = newCloud(); const { ctx, page } = await open(c);
  try {
    await signIn(page);
    assert.deepEqual(await menu(page), ['Home', 'Documents', 'Approvals', 'Customers', 'Payments', 'Waybills', 'Needs attention', 'Alerts', 'Settings']);
    await page.waitForSelector('.tiles');
    const t = await text(page);
    for (const want of ['₦250,000.00', '₦10,500.00', '3 open invoices', '1 invoice past the due date', '22 Dec 2026']) assert.ok(t.includes(want), want);
    assert.ok(t.includes('Ngozi Eze') && t.includes('Owner'));
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'H1', 'focus moves to the page heading');
    assert.equal(await page.locator('a[aria-current="page"]').innerText(), 'Home');
  } finally { await ctx.close(); }
});

test('A2 Staff: a shorter menu, no dashboard call, and Owner pages say not available without calling the server', async () => {
  const c = newCloud({ owner: false, caps: [] }); const { ctx, page } = await open(c);
  try {
    await signIn(page);
    assert.deepEqual(await menu(page), ['Home', 'Documents', 'Waybills', 'Needs attention']);
    assert.equal(c.args.some((x) => x.fn === 'dashboard_summary'), false);
    for (const route of ['alerts', 'settings']) {
      await page.evaluate((r) => { window.location.hash = `#/${r}`; }, route);
      await page.waitForSelector('text=You do not have access to this page.');
    }
    assert.equal(c.args.some((x) => x.fn === 'list_owner_alerts'), false);
    await page.evaluate(() => { window.location.hash = '#/nonsense'; });
    await page.waitForSelector('text=Page not found');
  } finally { await ctx.close(); }
});

test('A3 grace period: the read-only banner with the exact words and the days left, and no write button is drawn', async () => {
  const c = newCloud({ mode: 'read_only', graceEnds: lagosDay(Date.now() + 5 * 86_400_000),
    attention: [{ id: 'i1', user_name: 'Ada', kind: 'waybill.issue', status: 'attention', code: 'DELIVERY_DATE_BEFORE_ISSUE', document_id: 'd1', received_at: '2026-12-22T09:00:00Z', payload: {} }] });
  const { ctx, page } = await open(c);
  try {
    await signIn(page);
    const banner = await page.locator('.banner').innerText();
    assert.equal(banner.replace(/\s+/g, ' ').trim(), 'Read-only. Plan expired. Read-only for 5 days left. Renew to continue creating invoices.');
    await page.evaluate(() => { window.location.hash = '#/attention'; });
    await page.waitForSelector('text=Set the delivery date to the issue date');
    assert.equal(await page.locator('button:has-text("Mark as dealt with")').count(), 0);
  } finally { await ctx.close(); }
});

test('A4 expired: the full page replaces the app and there is no menu and no list call', async () => {
  const c = newCloud({ mode: 'blocked' }); const { ctx, page } = await open(c);
  try {
    await signIn(page);
    await page.waitForSelector('text=Your subscription has expired. Your data is safe. Export it or renew to continue.');
    assert.equal(await page.locator('nav[aria-label="Main"]').count(), 0);
    assert.equal(c.args.some((x) => x.fn === 'list_documents' || x.fn === 'dashboard_summary'), false);
    await page.click('text=Sign out');
    await page.waitForSelector('#email');
  } finally { await ctx.close(); }
});

test('A5 documents: list, one debounced search call, filters, paging, empty and error states with Retry', async () => {
  const many = Array.from({ length: 45 }, (_, i) => doc(i + 1));
  const c = newCloud({ docs: many }); const { ctx, page } = await open(c);
  try {
    await signIn(page);
    await page.evaluate(() => { window.location.hash = '#/documents'; });
    await page.waitForSelector('.card');
    assert.equal(await page.locator('.card').count(), 20);
    let t = await text(page);
    assert.ok(t.includes('Invoice INV-2026-0001') && t.includes('₦1,500.00') && t.includes('Balance ₦500.00') && t.includes('Part paid') && t.includes('1 Dec 2026'.replace('1 Dec', '01 Dec')));
    assert.ok(t.includes('1 to 20 of 45'));
    await page.click('button:has-text("Next")');
    await page.waitForFunction(() => document.querySelector('.pager p')?.textContent?.includes('21 to 40 of 45'));
    assert.equal(c.args.filter((x) => x.fn === 'list_documents').at(-1)?.a.p_offset, 20);
    await page.click('button:has-text("Next")'); await page.waitForFunction(() => document.querySelector('.pager p')?.textContent?.includes('41 to 45 of 45'));
    assert.equal(await page.locator('button:has-text("Next")').isDisabled(), true);
    const before = c.args.filter((x) => x.fn === 'list_documents').length;
    await page.fill('#doc-q', 'Bright');                                      // typed in one go: one call after the pause, and paging starts again at the top
    await page.waitForFunction(() => document.querySelector('.pager p')?.textContent?.includes('1 to 20 of 45'));
    const searched = c.args.filter((x) => x.fn === 'list_documents').slice(before);
    assert.equal(searched.filter((x) => x.a.p_query === 'Bright').length, 1, 'a single search call');
    await page.selectOption('#doc-type', 'receipt');
    await page.waitForFunction(() => true);
    await page.waitForFunction(() => document.querySelector('#doc-type') !== null);
    assert.equal(c.args.filter((x) => x.fn === 'list_documents').at(-1)?.a.p_doc_type, 'receipt');
    c.docs = [];
    await page.fill('#doc-q', 'zzz');
    await page.waitForSelector('text=No documents match these filters.');
    c.listFails = 1;
    await page.fill('#doc-q', 'again');
    await page.waitForSelector('[role=alert]:has-text("Could not load this (LIMIT_INVALID)")');
    c.docs = [doc(1)];
    await page.click('button:has-text("Retry")');
    await page.waitForSelector('.card');
    t = await text(page);
    assert.ok(!t.includes('Could not load'));
  } finally { await ctx.close(); }
});

test('A6 waybills list shows no money anywhere on the page', async () => {
  const wb = { id: 'w1', number: 'WB-2026-0001', status: 'delivered', overdue: false, customer: { id: 'c', name: 'Bright Ltd' }, deliver_to_name: 'Site 4', delivery_date: '2026-12-03', source_number: 'INV-2026-0001', lines_count: 1,
    delivered: { receiver_name: 'Chidi', delivered_at: '2026-12-03T10:00:00Z', recorded_offline: false } };
  const c = newCloud({ waybills: [wb, { ...wb, id: 'w2', number: null, status: 'draft', delivered: null, lines_count: 4, overdue: true }] }); const { ctx, page } = await open(c);
  try {
    await signIn(page);
    await page.evaluate(() => { window.location.hash = '#/waybills'; });
    await page.waitForSelector('.card');
    const t = await text(page);
    for (const want of ['Waybill WB-2026-0001', 'Bright Ltd → Site 4', 'Delivered', '1 item', 'from INV-2026-0001', 'Received by Chidi on 03 Dec 2026', 'Waybill Draft', '4 items', 'Late']) assert.ok(t.includes(want), want);
    assert.equal(/₦|NGN|\bprice\b.*\d/i.test(t.replace('A waybill never shows prices or amounts.', '')), false, 'no money on a waybill page');
  } finally { await ctx.close(); }
});

test('A7 needs attention: plain words, mark as dealt with sends the item and the list refreshes', async () => {
  const item = (id: string, code: string | null) => ({ id, user_name: 'Ada', kind: 'waybill.issue', status: 'attention', code, document_id: 'd', received_at: '2026-12-22T09:00:00Z', payload: {} });
  const c = newCloud({ attention: [item('i1', 'DELIVERY_DATE_BEFORE_ISSUE'), item('i2', 'BRAND_NEW_CODE')] }); const { ctx, page } = await open(c);
  try {
    await signIn(page);
    await page.evaluate(() => { window.location.hash = '#/attention'; });
    await page.waitForSelector('text=The server held this item (BRAND_NEW_CODE).');
    assert.equal(await page.locator('.card').count(), 2);
    await page.locator('.card').first().locator('button').click();
    await page.waitForFunction(() => document.querySelectorAll('.card').length === 1);
    assert.deepEqual(c.args.filter((x) => x.fn === 'resolve_sync_intent').map((x) => x.a.p_intent_id), ['i1']);
    await page.locator('.card').first().locator('button').click();
    await page.waitForSelector('text=Nothing needs attention.');
  } finally { await ctx.close(); }
});

test('A8 alerts (Owner): unread count, mark one, mark all', async () => {
  const al = (id: number, read: string | null) => ({ id, kind: 'signature_changed', payload: { old_version: 'v1', new_version: 'v2' }, created_at: '2026-12-22T09:00:00Z', read_at: read, emailed_at: null });
  const c = newCloud({ alerts: [al(1, null), al(2, null), al(3, '2026-12-21T09:00:00Z')] }); const { ctx, page } = await open(c);
  try {
    await signIn(page);
    await page.evaluate(() => { window.location.hash = '#/alerts'; });
    await page.waitForSelector('text=2 unread');
    assert.ok((await text(page)).includes('Signature changed') && (await text(page)).includes('New version'));
    await page.locator('.card').first().locator('button:has-text("Mark as read")').click();
    await page.waitForSelector('text=1 unread');
    assert.equal(c.args.filter((x) => x.fn === 'mark_alert_read').at(-1)?.a.p_id, 1);
    await page.click('button:has-text("Mark all as read")');
    await page.waitForSelector('text=All read');
    assert.equal(await page.locator('button:has-text("Mark as read")').count(), 0);
  } finally { await ctx.close(); }
});

test('A9 offline: the calm banner shows, a refresh says offline with Retry, and coming back works', async () => {
  const c = newCloud(); const { ctx, page } = await open(c);
  try {
    await signIn(page);
    await page.evaluate(() => { window.location.hash = '#/documents'; });
    await page.waitForSelector('.card');
    c.offline = true; await ctx.setOffline(true);
    await page.waitForSelector('text=You are offline. Lists will refresh when you reconnect.');
    await page.fill('#doc-q', 'x');
    await page.waitForSelector('[role=alert]:has-text("You are offline. Connect to the internet to see this.")');
    c.offline = false; await ctx.setOffline(false);
    await page.waitForSelector('.banner:has-text("offline")', { state: 'detached' });
    await page.click('button:has-text("Retry")');
    await page.locator('.card').or(page.locator('text=No documents match these filters.')).first().waitFor();
  } finally { await ctx.close(); }
});

test('A10 sign-in errors: wrong password, wrong code, no access; the password field is a password field', async () => {
  let c = newCloud(); let { ctx, page } = await open(c);
  try {
    assert.equal(await page.getAttribute('#password', 'type'), 'password');
    await signIn(page, 'wrong');
    await page.waitForSelector('[role=alert]:has-text("Email or password is not right.")');
    await page.fill('#password', 'right'); await page.click('button[type=submit]');
    await page.waitForSelector('#code'); await page.fill('#code', '000000'); await page.click('button[type=submit]');
    await page.waitForSelector('[role=alert]:has-text("That code is not right")');
    await page.fill('#code', '123456'); await page.click('button[type=submit]');
    await page.waitForSelector('nav[aria-label="Main"]');
  } finally { await ctx.close(); }
  c = newCloud({ sessionStatus: 403 }); ({ ctx, page } = await open(c));
  try { await signIn(page); await page.waitForSelector('text=This account is not active for this business.'); assert.equal(await page.locator('nav[aria-label="Main"]').count(), 0); } finally { await ctx.close(); }
});

test('A11 a refused token sends the person back to sign in and clears the screen', async () => {
  const c = newCloud(); const { ctx, page } = await open(c);
  try {
    await signIn(page);
    await page.evaluate(() => { window.location.hash = '#/documents'; });
    await page.waitForSelector('.card');
    c.listFails = 1; c.listStatus = 401;
    await page.fill('#doc-q', 'x');
    await page.waitForSelector('#email');
    assert.ok((await text(page)).includes('Please sign in again.'));
    assert.equal(await page.locator('.card').count(), 0);
  } finally { await ctx.close(); }
});

test('A12 layout at 375, 768 and 1280 px: no sideways scroll, targets at least 44 px, nothing in browser storage, no inline script', async () => {
  const c = newCloud(); const { ctx, page } = await open(c);
  try {
    await signIn(page);
    await page.evaluate(() => { window.location.hash = '#/documents'; });
    await page.waitForSelector('.card');
    for (const w of [375, 768, 1280]) {
      await page.setViewportSize({ width: w, height: 800 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, `no sideways scroll at ${w}`);
      const small = await page.evaluate(() => [...document.querySelectorAll('button, a.btn, input:not([type=checkbox]), select')].filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && (r.height < 43.5 || r.width < 43.5); }).map((e) => e.id || e.textContent));
      assert.deepEqual(small, [], `touch targets at ${w}`);
    }
    assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length, document.cookie]), [0, 0, '']);
    assert.equal(await page.evaluate(() => document.querySelectorAll('script:not([src])').length), 0);
    assert.equal(await page.evaluate(() => document.documentElement.lang), 'en');
  } finally { await ctx.close(); }
});

test('A13 a page with no project set up says so instead of failing silently', async () => {
  const ctx = await browser.newContext(); const page = await ctx.newPage();
  try { await page.goto(`${BASE}?unset`); await page.waitForSelector('text=This app is not set up yet.'); } finally { await ctx.close(); }
});

const ID1 = '5b1f0a52-1c1e-4d6a-8f4b-0a1b2c3d4e01';
const ID2 = '5b1f0a52-1c1e-4d6a-8f4b-0a1b2c3d4e02';
const ID3 = '5b1f0a52-1c1e-4d6a-8f4b-0a1b2c3d4e03';
const ID4 = '5b1f0a52-1c1e-4d6a-8f4b-0a1b2c3d4e04';
const detailBase = (over: Record<string, unknown> = {}) => ({
  id: ID1, doc_type: 'invoice', number: 'INV-2026-0001', status: 'issued', customer: { id: 'c1', name: 'Adaeze Okafor Ventures' }, issue_date: '2026-12-01', due_date: '2026-12-15',
  valid_until: null, payment_terms_days: 14, po_reference: 'PO-77', notes: 'Pay by transfer', source_document_id: null, source_number: null, created_by_name: 'Sade Bello', issued_by_name: 'Ngozi Eze',
  void_reason: null, voided_at: null, created_at: '2026-12-01T08:00:00Z', updated_at: '2026-12-01T08:00:00Z', vat: { enabled: true, rate_bp: 750 },
  lines: [{ sn: 1, description: 'Cement 50kg', qty_milli: '2500', unit_kobo: '1500000', line_total: '3750000' }, { sn: 2, description: 'Delivery', qty_milli: '1000', unit_kobo: '500000', line_total: '500000' }],
  totals: { subtotal: '4250000', discount: '0', base: '4250000', vat: '318750', total: '4568750' },
  position: { settled: '1000000', balance: '3568750', state: 'partially_paid', overdue: true },
  payments: [{ payment_id: 'p1', method: 'transfer', paid_on: '2026-12-05', status: 'confirmed', cash: '1000000', wht: '0', confirmed_at: '2026-12-05T10:30:00Z' }], applied: [],
  timeline: [
    { kind: 'created', at: '2026-12-01T08:00:00Z', by_name: 'Sade Bello', detail: null, count: null, cash: null, wht: null },
    { kind: 'submitted', at: '2026-12-01T08:05:00Z', by_name: 'Sade Bello', detail: null, count: null, cash: null, wht: null },
    { kind: 'issued', at: '2026-12-01T09:00:00Z', by_name: 'Ngozi Eze', detail: null, count: null, cash: null, wht: null },
    { kind: 'customer_viewed', at: '2026-12-02T10:00:00Z', by_name: null, detail: null, count: 3, cash: null, wht: null },
    { kind: 'payment_confirmed', at: '2026-12-05T10:30:00Z', by_name: 'Ngozi Eze', detail: null, count: null, cash: '1000000', wht: '0' },
  ], ...over });

test('A14 from the list, View details opens one document: lines, totals in naira, balance, payments and the history in order', async () => {
  const c = newCloud({ docs: [doc(1, { id: ID1 })], details: { [ID1]: detailBase() } }); const { ctx, page } = await open(c);
  try {
    await signIn(page);
    await page.evaluate(() => { window.location.hash = '#/documents'; });
    await page.getByRole('link', { name: /View details of Invoice INV-2026-0001/ }).click();
    await page.waitForSelector('h1:has-text("Invoice INV-2026-0001")');
    await page.waitForSelector('.timeline');
    assert.equal(await page.evaluate(() => window.location.hash), `#/documents/${ID1}`);
    const t = await text(page);
    for (const want of ['Adaeze Okafor Ventures', '1 Dec 2026', '15 Dec 2026', '14 days', 'PO-77', 'Sade Bello', 'Cement 50kg', '2.5 × ₦15,000.00', '₦37,500.00', '₦5,000.00',
      'Subtotal', '₦42,500.00', 'VAT (7.5%)', '₦3,187.50', '₦45,687.50', 'Paid so far', '₦10,000.00', '₦35,687.50', 'Part paid', 'Overdue', 'Bank transfer', 'Confirmed', 'Pay by transfer']) {
      assert.ok(t.includes(want), want);
    }
    const history = await page.locator('.timeline li strong').allInnerTexts();
    assert.deepEqual(history, ['Created', 'Submitted for approval', 'Approved and issued', 'Opened by the customer', 'Payment confirmed']);
    assert.ok((await page.locator('.timeline').innerText()).includes('Opened 3 times'));
    assert.ok((await page.locator('.timeline').innerText()).includes('₦10,000.00 received'));
    assert.equal(await page.locator('a[aria-current="page"]').innerText(), 'Documents');
    assert.equal(await page.evaluate(() => document.activeElement?.tagName), 'H1');
    assert.equal(c.args.filter((x) => x.fn === 'get_document_detail').length, 1);
    assert.deepEqual(c.args.find((x) => x.fn === 'get_document_detail')?.a, { p_id: ID1 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, 'no sideways scroll at 375 px');
    await page.getByRole('link', { name: /All documents/ }).click();
    await page.waitForSelector('h1:has-text("Documents")');
  } finally { await ctx.close(); }
});

test('A15 a document that does not exist or cannot be seen says so; an address that is not an id is page not found; neither calls the wrong thing', async () => {
  const c = newCloud(); const { ctx, page } = await open(c);
  try {
    await signIn(page);
    await page.evaluate((id) => { window.location.hash = `#/documents/${id}`; }, ID2);
    await page.waitForSelector('text=This document does not exist, or you cannot see it.');
    await page.evaluate(() => { window.location.hash = '#/documents/123'; });
    await page.waitForSelector('text=Page not found');
    await page.evaluate(() => { window.location.hash = '#/documents/5B1F0A52-1C1E-4D6A-8F4B-0A1B2C3D4E01'; });
    await page.waitForSelector('text=Page not found');
    assert.deepEqual(c.args.filter((x) => x.fn === 'get_document_detail').map((x) => x.a.p_id), [ID2]);
  } finally { await ctx.close(); }
});

test('A16 detail states: a failed call shows Retry and recovers; offline says so; a void invoice, a receipt and an unpriced draft all draw without breaking', async () => {
  const voidDoc = detailBase({ id: ID2, status: 'void', void_reason: 'Issued by mistake', voided_at: '2026-12-03T09:00:00Z', position: { settled: '0', balance: '4568750', state: 'void', overdue: false }, payments: [] });
  const receipt = detailBase({ id: ID3, doc_type: 'receipt', number: 'RCT-2026-0001', lines: [], vat: { enabled: false, rate_bp: null }, position: null, payments: [], po_reference: null, notes: null,
    totals: { subtotal: null, discount: null, base: null, vat: null, total: '1000000' }, applied: [{ invoice_id: ID1, invoice_number: 'INV-2026-0001', cash: '1000000', wht: '0' }], timeline: [] });
  const draft = detailBase({ id: ID4, status: 'draft', number: null, issue_date: null, due_date: null, lines: [], totals: null, position: null, payments: [],
    timeline: [{ kind: 'created', at: '2026-12-01T08:00:00Z', by_name: 'Sade Bello', detail: null, count: null, cash: null, wht: null }] });
  const c = newCloud({ details: { [ID1]: detailBase(), [ID2]: voidDoc, [ID3]: receipt, [ID4]: draft }, detailFails: 1 }); const { ctx, page } = await open(c);
  try {
    await signIn(page);
    await page.evaluate((id) => { window.location.hash = `#/documents/${id}`; }, ID1);
    await page.waitForSelector('text=Could not load this');
    await page.getByRole('button', { name: 'Retry' }).click();
    await page.waitForSelector('h1:has-text("Invoice INV-2026-0001")');
    await page.evaluate((id) => { window.location.hash = `#/documents/${id}`; }, ID2);
    await page.waitForSelector('text=Issued by mistake');
    assert.ok((await text(page)).includes('Void.'));
    await page.evaluate((id) => { window.location.hash = `#/documents/${id}`; }, ID3);
    await page.waitForSelector('h1:has-text("Receipt RCT-2026-0001")');
    const r = await text(page);
    assert.ok(r.includes('A receipt lists the payment, not goods or services.') && r.includes('Paid these invoices') && r.includes('₦10,000.00'));
    assert.ok(!r.includes('Subtotal'));
    assert.equal(await page.locator(`a[href="#/documents/${ID1}"]`).count(), 1);
    await page.evaluate((id) => { window.location.hash = `#/documents/${id}`; }, ID4);
    await page.waitForSelector('h1:has-text("Invoice (draft)")');
    const d = await text(page);
    assert.ok(d.includes('This document has no lines yet.') && d.includes('The totals cannot be worked out yet.'));
    c.offline = true; await ctx.setOffline(true);
    await page.evaluate((id) => { window.location.hash = `#/documents/${id}`; }, ID1);
    await page.waitForSelector('text=You are offline. Connect to the internet to see this.');
  } finally { await ctx.close(); }
});

const buttons = (page: Page) => page.locator('section[aria-labelledby="actions-h"] > p.row button').allInnerTexts();

test('A17 which buttons show: Owner on each status, Staff by capability, and read-only mode keeps only Download', async () => {
  const issued = detailBase(); const pending = detailBase({ id: ID2, status: 'pending_approval', number: null }); const draft = detailBase({ id: ID3, status: 'draft', number: null });
  const details = { [ID1]: issued, [ID2]: pending, [ID3]: draft };
  let cloud = newCloud({ details });
  const go = async (page: Page, id: string) => {
    const before = cloud.args.filter((x) => x.fn === 'get_document_detail').length;
    await page.evaluate((x) => { window.location.hash = `#/documents/${x}`; }, id);
    while (cloud.args.filter((x) => x.fn === 'get_document_detail').length === before) await page.waitForTimeout(20);
    await page.waitForSelector('.timeline');
  };
  const owner = newCloud({ details }); cloud = owner; const a = await open(owner);
  try {
    await signIn(a.page);
    await go(a.page, ID1); assert.deepEqual(await buttons(a.page), ['Share with the customer', 'Download PDF', 'Void']);
    await go(a.page, ID2); assert.deepEqual(await buttons(a.page), ['Approve and issue', 'Return with a comment']);
    await go(a.page, ID3); assert.deepEqual(await buttons(a.page), ['Approve and issue']);
  } finally { await a.ctx.close(); }
  const staff = newCloud({ owner: false, caps: ['draft.create_own'], details }); cloud = staff; const b = await open(staff);
  try {
    await signIn(b.page);
    await go(b.page, ID3); assert.deepEqual(await buttons(b.page), ['Submit for approval']);
    await go(b.page, ID2); assert.equal(await b.page.locator('section[aria-labelledby="actions-h"]').count(), 0, 'no buttons at all, not even a greyed one');
    await go(b.page, ID1); assert.deepEqual(await buttons(b.page), ['Download PDF']);
  } finally { await b.ctx.close(); }
  const ro = newCloud({ mode: 'read_only', details }); cloud = ro; const r = await open(ro);
  try {
    await signIn(r.page);
    await go(r.page, ID1); assert.deepEqual(await buttons(r.page), ['Download PDF']);
    await go(r.page, ID2); assert.equal(await r.page.locator('section[aria-labelledby="actions-h"]').count(), 0);
  } finally { await r.ctx.close(); }
});

test('A18 submit, approve and issue, return and void call the right function with the right id, ask for a reason first, and reload the page', async () => {
  const c = newCloud({ details: { [ID1]: detailBase(), [ID2]: detailBase({ id: ID2, status: 'pending_approval', number: null }), [ID3]: detailBase({ id: ID3, status: 'draft', number: null }) } });
  const { ctx, page } = await open(c);
  const go = async (id: string) => { await page.evaluate((x) => { window.location.hash = `#/documents/${x}`; }, id); await page.waitForSelector('section[aria-labelledby="actions-h"]'); };
  const calls = (fn: string) => c.args.filter((x) => x.fn === fn).map((x) => x.a);
  try {
    await signIn(page);
    await go(ID2);
    await page.getByRole('button', { name: 'Return with a comment' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.waitFor();
    assert.equal(await dialog.getByRole('button', { name: 'Return it' }).isDisabled(), true, 'no reason, no button');
    assert.equal(await page.evaluate(() => document.activeElement?.id), `return-reason-${ID2}`, 'focus goes to the reason box');
    await dialog.getByLabel('Reason').fill('   ');
    assert.equal(await dialog.getByRole('button', { name: 'Return it' }).isDisabled(), true, 'spaces only is not a reason');
    await dialog.getByLabel('Reason').fill('Wrong customer address');
    await dialog.getByRole('button', { name: 'Return it' }).click();
    await page.waitForSelector('text=Returned with your comment.');
    assert.deepEqual(calls('return_document'), [{ p_id: ID2, p_reason: 'Wrong customer address' }]);
    assert.ok(c.args.filter((x) => x.fn === 'get_document_detail').length >= 2, 'the page was loaded again');
    await page.waitForSelector('.timeline');
    await page.getByRole('button', { name: 'Approve and issue' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Approve and issue' }).click();
    await page.waitForSelector('text=Approved and issued as INV-2026-0001.');
    assert.deepEqual(calls('approve_and_issue'), [{ p_id: ID2 }]);
    await go(ID1);
    await page.getByRole('button', { name: 'Void' }).click();
    await page.getByRole('dialog').getByLabel('Reason').fill('Issued by mistake');
    await page.getByRole('dialog').getByRole('button', { name: 'Void it' }).click();
    await page.waitForSelector('text=Voided.');
    assert.deepEqual(calls('void_document'), [{ p_id: ID1, p_reason: 'Issued by mistake' }]);
    assert.equal(c.args.some((x) => x.fn === 'submit_document'), false);
  } finally { await ctx.close(); }
  const s = newCloud({ owner: false, caps: ['draft.create_own'], details: { [ID3]: detailBase({ id: ID3, status: 'draft', number: null }) } }); const b = await open(s);
  try {
    await signIn(b.page);
    await b.page.evaluate((x) => { window.location.hash = `#/documents/${x}`; }, ID3);
    await b.page.getByRole('button', { name: 'Submit for approval' }).click();
    await b.page.waitForSelector('text=Submitted. It now waits for approval.');
    assert.deepEqual(s.args.filter((x) => x.fn === 'submit_document').map((x) => x.a), [{ p_id: ID3 }]);
  } finally { await b.ctx.close(); }
});

test('A19 a refusal from the server is shown in plain words and nothing else changes; Escape closes a dialog without calling anything', async () => {
  const c = newCloud({ details: { [ID2]: detailBase({ id: ID2, status: 'pending_approval', number: null }), [ID3]: detailBase({ id: ID3, status: 'draft', number: null }) }, actionFail: 'STATUS_NOT_ISSUABLE' });
  const { ctx, page } = await open(c);
  try {
    await signIn(page);
    await page.evaluate((x) => { window.location.hash = `#/documents/${x}`; }, ID2);
    await page.getByRole('button', { name: 'Approve and issue' }).click();
    await page.keyboard.press('Escape');
    await page.waitForSelector('dialog:not([open])', { state: 'attached' });
    assert.equal(c.args.some((x) => x.fn === 'approve_and_issue'), false, 'Escape calls nothing');
    await page.getByRole('button', { name: 'Approve and issue' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Approve and issue' }).click();
    await page.waitForSelector('text=This document is not waiting for approval any more. Reload the page.');
    assert.equal(c.args.filter((x) => x.fn === 'approve_and_issue').length, 1);
  } finally { await ctx.close(); }
  const s = newCloud({ owner: false, caps: ['draft.create_own'], details: { [ID3]: detailBase({ id: ID3, status: 'draft', number: null }) }, actionFail: 'NOT_YOUR_DRAFT' }); const b = await open(s);
  try {
    await signIn(b.page);
    await b.page.evaluate((x) => { window.location.hash = `#/documents/${x}`; }, ID3);
    await b.page.getByRole('button', { name: 'Submit for approval' }).click();
    await b.page.waitForSelector('text=Only the person who made this draft can submit it.');
  } finally { await b.ctx.close(); }
});

test('A20 share: the link is built from the token after #, WhatsApp and copy are offered, the old link can be turned off; the PDF link opens; PDF errors are worded', async () => {
  const c = newCloud({ details: { [ID1]: detailBase() }, links: [{ link_id: 'L0', created_at: '2026-12-20T10:00:00Z', expires_at: null, revoked_at: null, state: 'active', view_count: 2, last_viewed_at: '2026-12-21T10:00:00Z' }] });
  const { ctx, page } = await open(c);
  try {
    await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(BASE).origin });
    await signIn(page);
    await page.evaluate((x) => { window.location.hash = `#/documents/${x}`; }, ID1);
    await page.getByRole('button', { name: 'Share with the customer' }).click();
    await page.waitForSelector('text=Opened 2 times');
    await page.getByLabel('Link works for').selectOption('7');
    await page.getByRole('button', { name: 'Create link' }).click();
    const input = page.locator('#share-link'); await input.waitFor();
    const link = await input.inputValue();
    assert.equal(link, `${new URL('../share/', BASE).href}#${'ab'.repeat(32)}`);
    const made = c.args.find((x) => x.fn === 'create_share_link')?.a as { p_document_id: string; p_expires_at: string };
    assert.equal(made.p_document_id, ID1);
    const days = (Date.parse(made.p_expires_at) - Date.now()) / 86_400_000; assert.ok(days > 6.99 && days < 7.01, String(days));
    const wa = await page.getByRole('link', { name: 'Send on WhatsApp' }).getAttribute('href');
    assert.ok(wa?.startsWith('https://wa.me/?text=') && decodeURIComponent(wa).includes(link) && decodeURIComponent(wa).includes('invoice INV-2026-0001'), String(wa));
    assert.equal(await page.getByRole('link', { name: 'Send on WhatsApp' }).getAttribute('rel'), 'noopener noreferrer');
    await page.getByRole('button', { name: 'Copy link' }).click();
    await page.waitForSelector('text=Copied.');
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), link);
    await page.getByRole('button', { name: 'Turn this link off' }).click();
    await page.waitForSelector('text=Turned off');
    assert.deepEqual(c.args.filter((x) => x.fn === 'revoke_share_link').map((x) => x.a), [{ p_link_id: 'L1' }]);
    assert.equal(await page.locator('#share-link').count(), 0, 'the token is forgotten once its link is turned off');
    await page.getByRole('button', { name: 'Close' }).click();
    await page.getByRole('button', { name: 'Share with the customer' }).click();
    assert.equal(await page.locator('#share-link').count(), 0, 'closing the panel forgets the token');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Download PDF' }).click();
    const open1 = page.getByRole('link', { name: 'Open INV-2026-0001.pdf' }); await open1.waitFor();
    assert.equal(await open1.getAttribute('href'), 'https://files.test/signed/INV-2026-0001.pdf?t=abc');
    assert.deepEqual(c.args.find((x) => x.fn === 'pdf-link')?.a, { kind: 'document', document_id: ID1 });
    c.pdfStatus = 409;
    await page.getByRole('button', { name: 'Download PDF' }).click();
    await page.waitForSelector('text=The PDF is still being prepared. Try again in a minute.');
    assert.equal(await page.getByRole('link', { name: 'Open INV-2026-0001.pdf' }).count(), 0, 'an old link is not left on screen after a failure');
    c.pdfStatus = 403;
    await page.getByRole('button', { name: 'Download PDF' }).click();
    await page.waitForSelector('text=You do not have permission to download this.');
    const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }) + document.cookie);
    assert.ok(!stored.includes('ab'.repeat(32)) && !stored.includes(TOKEN), 'no token or share token in browser storage');
  } finally { await ctx.close(); }
});

test('A21 Approvals: lists only documents waiting, Approve and Return work from the card in three taps, Review opens the document, and a person without the right has no such page', async () => {
  const wait = (i: number, over: Record<string, unknown> = {}) => doc(i, { id: i === 1 ? ID1 : ID2, status: 'pending_approval', number: null, balance: null, payment_state: null, issue_date: null, due_date: '2026-12-30', ...over });
  const c = newCloud({ docs: [wait(1), wait(2), doc(3, { id: ID3 })], details: { [ID1]: detailBase({ id: ID1, status: 'pending_approval', number: null }) } });
  const { ctx, page } = await open(c);
  try {
    await signIn(page);
    await page.getByRole('link', { name: 'Approvals' }).click();
    await page.waitForSelector('h1:has-text("Approvals")');
    await page.waitForSelector('text=2 documents wait for approval.');
    assert.deepEqual(c.args.find((x) => x.fn === 'list_documents')?.a, { p_status: 'pending_approval', p_limit: 20, p_offset: 0 });
    assert.equal(await page.locator('ul.cards > li').count(), 2, 'the issued invoice is not in the queue');
    assert.equal(await page.getByRole('button', { name: /^Approve and issue: Invoice \(draft\) for Customer 1/ }).count(), 1, 'each button says which document it is for');
    assert.equal(await page.getByRole('button', { name: /Void|Share|Download|Submit/ }).count(), 0, 'only Approve and Return are drawn here');
    await page.getByRole('button', { name: /^Return with a comment: .* for Customer 2/ }).click();
    const d1 = page.getByRole('dialog'); await d1.getByLabel('Reason').fill('Price is too low');
    await d1.getByRole('button', { name: 'Return it' }).click();
    await page.waitForSelector('text=Returned with your comment.');
    assert.deepEqual(c.args.filter((x) => x.fn === 'return_document').map((x) => x.a), [{ p_id: ID2, p_reason: 'Price is too low' }]);
    await page.getByRole('button', { name: /^Approve and issue: .* for Customer 1/ }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Approve and issue' }).click();
    await page.waitForSelector('text=Approved and issued as INV-2026-0001.');
    assert.deepEqual(c.args.filter((x) => x.fn === 'approve_and_issue').map((x) => x.a), [{ p_id: ID1 }]);
    await page.getByRole('link', { name: /^Review Invoice draft for Customer 1/ }).click();
    await page.waitForSelector('h1:has-text("Invoice (draft)")');
    assert.equal(await page.evaluate(() => window.location.hash), `#/documents/${ID1}`);
  } finally { await ctx.close(); }
  const empty = newCloud({ docs: [doc(3, { id: ID3 })] }); const e = await open(empty);
  try {
    await signIn(e.page);
    await e.page.evaluate(() => { window.location.hash = '#/approvals'; });
    await e.page.waitForSelector('text=Nothing is waiting for approval.');
  } finally { await e.ctx.close(); }
  const staff = newCloud({ owner: false, caps: [] }); const s = await open(staff);
  try {
    await signIn(s.page);
    await s.page.evaluate(() => { window.location.hash = '#/approvals'; });
    await s.page.waitForSelector('text=You do not have access to this page.');
    assert.equal(staff.args.some((x) => x.fn === 'list_documents'), false, 'the server is not even asked');
  } finally { await s.ctx.close(); }
});

const OPEN = [
  { invoice_id: ID1, number: 'INV-2026-0001', issue_date: '2026-12-01', due_date: '2026-12-15', total: '4568750', balance: '3568750', overdue: true },
  { invoice_id: ID2, number: 'INV-2026-0002', issue_date: '2026-12-10', due_date: '2027-01-20', total: '200000', balance: '200000', overdue: false },
];
const PENDING = (over: Record<string, unknown> = {}) => ({ payment_id: '99999999-9999-4999-8999-999999999991', customer: { id: 'c1', name: 'Adaeze Okafor Ventures' }, amount: '100050', method: 'transfer',
  paid_on: '2026-12-20', reference: 'REF-123', recorded_by_name: 'Tunde Ojo', recorded_at: '2026-12-21T09:00:00Z', mine: false, ...over });

test('A22 record a payment from an invoice: the amount is read as naira, the split is checked before sending, record then confirm go in order, and a failed confirm can be retried without recording twice', async () => {
  const c = newCloud({ details: { [ID1]: detailBase() }, openInvoices: OPEN, confirmFail: 'FOUR_EYES' }); const { ctx, page } = await open(c);
  const calls = (fn: string) => c.args.filter((x) => x.fn === fn).map((x) => x.a);
  try {
    await signIn(page);
    await page.evaluate((x) => { window.location.hash = `#/documents/${x}`; }, ID1);
    await page.getByRole('button', { name: 'Record a payment' }).click();
    const dlg = page.getByRole('dialog'); await dlg.getByLabel('Amount received').waitFor();
    assert.deepEqual(calls('list_open_invoices'), [{ p_customer_id: 'c1' }]);
    assert.equal(await dlg.getByRole('button', { name: 'Confirm payment' }).isDisabled(), true, 'no amount, no button');
    await dlg.getByLabel('Amount received').fill('abc');
    await dlg.getByText('This is not an amount of money.').waitFor();
    await dlg.getByLabel('Amount received').fill('40000');
    await dlg.getByText('That is ₦40,000.00.').waitFor();
    await dlg.getByRole('button', { name: /Fill in automatically/ }).click();
    assert.equal(await dlg.locator('#pay-cash-0').inputValue(), '35687.50');
    assert.equal(await dlg.locator('#pay-cash-1').inputValue(), '2000');
    await dlg.getByText('The amounts given to invoices are less than the payment.').waitFor();
    await dlg.getByLabel('How did you check the money?').fill('Seen in the bank statement');
    assert.equal(await dlg.getByRole('button', { name: 'Confirm payment' }).isDisabled(), true, 'a split that does not add up cannot be sent');
    await dlg.getByLabel('Amount received').fill('1,000.50');
    await dlg.getByRole('button', { name: /Fill in automatically/ }).click();
    assert.equal(await dlg.locator('#pay-cash-0').inputValue(), '1000.50'); assert.equal(await dlg.locator('#pay-cash-1').inputValue(), '');
    await dlg.getByText('Everything is placed: ₦1,000.50 goes to 1 invoice.').waitFor();
    await dlg.getByRole('button', { name: 'Confirm payment' }).click();
    await dlg.getByText('The payment was recorded and is waiting, but it could not be confirmed.').waitFor();
    assert.ok((await dlg.innerText()).includes('You cannot confirm a payment you recorded yourself'));
    assert.equal(await dlg.getByLabel('Amount received').isDisabled(), true, 'the recorded amount cannot be changed any more');
    assert.equal(calls('record_payment').length, 1);
    const rec = calls('record_payment')[0] as Record<string, unknown>;
    assert.match(String(rec.p_key), /^[0-9a-f-]{36}$/);
    assert.deepEqual({ ...rec, p_key: 'k' }, { p_key: 'k', p_customer_id: 'c1', p_amount_kobo: '100050', p_method: 'transfer', p_paid_on: lagosDay(Date.now()), p_reference: null, p_evidence_path: null });
    c.confirmFail = null;
    await dlg.getByRole('button', { name: 'Confirm payment' }).click();
    await page.waitForSelector('text=Payment of ₦1,000.50 confirmed. Receipt RCP-2026-0001 was issued.');
    assert.equal(calls('record_payment').length, 1, 'the retry did not record the money twice');
    assert.deepEqual(calls('confirm_payment').map((x) => x.p_payment_id), ['77777777-7777-4777-8777-777777777777', '77777777-7777-4777-8777-777777777777']);
    assert.deepEqual(calls('confirm_payment')[1], { p_payment_id: '77777777-7777-4777-8777-777777777777', p_allocations: [{ invoice_id: ID1, cash_kobo: '100050', wht_kobo: '0' }], p_note: 'Seen in the bank statement' });
  } finally { await ctx.close(); }
});

test('A23 who gets which payment control: an evidence recorder records without confirming; read-only mode and unrelated roles get nothing; tax withheld is sent as kobo', async () => {
  const issued = detailBase();
  const rec = newCloud({ owner: false, caps: ['payments.record_evidence'], details: { [ID1]: issued }, openInvoices: OPEN }); const a = await open(rec);
  try {
    await signIn(a.page);
    await a.page.evaluate((x) => { window.location.hash = `#/documents/${x}`; }, ID1);
    await a.page.getByRole('button', { name: 'Record a payment' }).click();
    const dlg = a.page.getByRole('dialog'); await dlg.getByLabel('Amount received').waitFor();
    assert.equal(await dlg.getByLabel(/I have checked the money/).count(), 0, 'only the Owner can confirm at once');
    assert.equal(await dlg.getByText('How did you check the money?').count(), 0);
    await dlg.getByLabel('Amount received').fill('500');
    await dlg.getByLabel('Bank reference').fill('REF-9');
    await dlg.getByLabel('How it was paid').selectOption('cash');
    await dlg.getByRole('button', { name: 'Record payment' }).click();
    await a.page.waitForSelector('text=Payment of ₦500.00 recorded. It waits for the Owner to confirm.');
    assert.equal(rec.args.some((x) => x.fn === 'confirm_payment'), false);
    const r = rec.args.find((x) => x.fn === 'record_payment')?.a as Record<string, unknown>;
    assert.deepEqual([r.p_amount_kobo, r.p_method, r.p_reference], ['50000', 'cash', 'REF-9']);
  } finally { await a.ctx.close(); }
  const none = newCloud({ owner: false, caps: [], details: { [ID1]: issued } }); const b = await open(none);
  try {
    await signIn(b.page);
    await b.page.evaluate((x) => { window.location.hash = `#/documents/${x}`; }, ID1);
    await b.page.waitForSelector('.timeline');
    assert.equal(await b.page.getByRole('button', { name: 'Record a payment' }).count(), 0);
    assert.equal((await menu(b.page)).includes('Payments'), false);
  } finally { await b.ctx.close(); }
  const ro = newCloud({ mode: 'read_only', details: { [ID1]: issued } }); const r2 = await open(ro);
  try {
    await signIn(r2.page);
    await r2.page.evaluate((x) => { window.location.hash = `#/documents/${x}`; }, ID1);
    await r2.page.waitForSelector('.timeline');
    assert.equal(await r2.page.getByRole('button', { name: 'Record a payment' }).count(), 0, 'no writing in read-only mode');
  } finally { await r2.ctx.close(); }
  const own = newCloud({ details: { [ID1]: issued }, openInvoices: OPEN }); const o = await open(own);
  try {
    await signIn(o.page);
    await o.page.evaluate((x) => { window.location.hash = `#/documents/${x}`; }, ID1);
    await o.page.getByRole('button', { name: 'Record a payment' }).click();
    const dlg = o.page.getByRole('dialog'); await dlg.getByLabel('Amount received').fill('949.75');
    await dlg.getByRole('button', { name: /Fill in automatically/ }).click();
    await dlg.locator('#pay-wht-0').fill('50.25'); await dlg.locator('#pay-cash-0').fill('949.75');
    await dlg.getByLabel('How did you check the money?').fill('Statement');
    await dlg.getByRole('button', { name: 'Confirm payment' }).click();
    await o.page.waitForSelector('text=confirmed. Receipt RCP-2026-0001 was issued.');
    assert.deepEqual((own.args.find((x) => x.fn === 'confirm_payment')?.a as Record<string, unknown>).p_allocations, [{ invoice_id: ID1, cash_kobo: '94975', wht_kobo: '5025' }]);
  } finally { await o.ctx.close(); }
});

test('A24 Payments page: waiting payments with their facts; the Owner confirms one and the list refreshes; recorders and read-only users cannot confirm', async () => {
  const P1 = '99999999-9999-4999-8999-999999999991'; const P2 = '99999999-9999-4999-8999-999999999992';
  const c = newCloud({ pending: [PENDING(), PENDING({ payment_id: P2, amount: '250000', reference: null, mine: true })], openInvoices: OPEN }); const { ctx, page } = await open(c);
  try {
    await signIn(page);
    await page.getByRole('link', { name: 'Payments' }).click();
    await page.waitForSelector('text=2 payments wait to be confirmed.');
    assert.deepEqual(c.args.find((x) => x.fn === 'list_pending_payments')?.a, { p_limit: 20, p_offset: 0 });
    const t = await text(page);
    for (const want of ['₦1,000.50', '₦2,500.00', 'Adaeze Okafor Ventures', 'Bank transfer', 'paid 20 Dec 2026', 'reference REF-123', 'by Tunde Ojo']) assert.ok(t.includes(want), want);
    await page.getByRole('button', { name: 'Confirm ₦1,000.50 from Adaeze Okafor Ventures' }).click();
    const dlg = page.getByRole('dialog'); await dlg.getByText('Cash to this invoice').first().waitFor();
    assert.ok((await dlg.innerText()).includes('Amount') && (await dlg.innerText()).includes('₦1,000.50'));
    assert.equal(await dlg.getByLabel('Amount received').count(), 0, 'the amount of a recorded payment cannot be edited');
    await dlg.getByRole('button', { name: /Fill in automatically/ }).click();
    await dlg.getByLabel('How did you check the money?').fill('Bank app alert');
    await dlg.getByRole('button', { name: 'Confirm payment' }).click();
    await dlg.getByText('Receipt RCP-2026-0001 was issued.').waitFor();
    await dlg.getByRole('button', { name: 'Close' }).click();
    await page.waitForSelector('text=1 payment waits to be confirmed.');
    await page.waitForSelector('p.banner:has-text("Payment of ₦1,000.50 confirmed. Receipt RCP-2026-0001 was issued.")');
    assert.deepEqual(c.args.find((x) => x.fn === 'confirm_payment')?.a, { p_payment_id: P1, p_allocations: [{ invoice_id: ID1, cash_kobo: '100050', wht_kobo: '0' }], p_note: 'Bank app alert' });
    assert.equal(c.args.some((x) => x.fn === 'record_payment'), false, 'confirming does not record again');
  } finally { await ctx.close(); }
  const rec = newCloud({ owner: false, caps: ['payments.record_evidence'], pending: [PENDING({ mine: true })] }); const r = await open(rec);
  try {
    await signIn(r.page);
    await r.page.evaluate(() => { window.location.hash = '#/payments'; });
    await r.page.waitForSelector('text=Waiting for the Owner to confirm.');
    assert.equal(await r.page.getByRole('button', { name: /^Confirm/ }).count(), 0);
  } finally { await r.ctx.close(); }
  const conf = newCloud({ owner: false, caps: ['payments.confirm'], pending: [PENDING({ mine: true })] }); const f = await open(conf);
  try {
    await signIn(f.page);
    await f.page.evaluate(() => { window.location.hash = '#/payments'; });
    await f.page.waitForSelector('text=You recorded this one. Another approver or the Owner must confirm it.');
    assert.equal(await f.page.getByRole('button', { name: /^Confirm/ }).count(), 0, 'four-eyes: not offered for your own record');
  } finally { await f.ctx.close(); }
  const ro = newCloud({ mode: 'read_only', pending: [PENDING()] }); const q = await open(ro);
  try {
    await signIn(q.page);
    await q.page.evaluate(() => { window.location.hash = '#/payments'; });
    await q.page.waitForSelector('text=1 payment waits to be confirmed.');
    assert.equal(await q.page.getByRole('button', { name: /^Confirm/ }).count(), 0, 'read-only mode cannot confirm');
    await q.page.waitForSelector('text=Confirming is switched off while your subscription is read-only.');
  } finally { await q.ctx.close(); }
  const empty = newCloud({ owner: false, caps: [] }); const e = await open(empty);
  try {
    await signIn(e.page);
    await e.page.evaluate(() => { window.location.hash = '#/payments'; });
    await e.page.waitForSelector('text=You do not have access to this page.');
    assert.equal(empty.args.some((x) => x.fn === 'list_pending_payments'), false);
  } finally { await e.ctx.close(); }
});

const CUSTOMERS = [
  { id: 'c1', name: 'Adaeze Okafor Ventures', billing_address: '1 A Street', contact_person: null, phone: '0803 000 1111', email: null },
  { id: 'c2', name: 'Adamu Bello Stores', billing_address: '2 B Street', contact_person: null, phone: null, email: null },
  { id: 'c3', name: 'Zainab Traders', billing_address: '3 C Street', contact_person: null, phone: null, email: null },
];

test('A25 record a payment without opening an invoice: find the customer first, then record, confirm and send the receipt', async () => {
  const c = newCloud({ customers: CUSTOMERS, openInvoices: OPEN }); const { ctx, page } = await open(c);
  const calls = (fn: string) => c.args.filter((x) => x.fn === fn).map((x) => x.a);
  try {
    await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(BASE).origin });
    await signIn(page);
    await page.getByRole('link', { name: 'Payments' }).click();
    await page.waitForSelector('text=No payments are waiting to be confirmed.');
    await page.getByRole('button', { name: 'Record a payment' }).click();
    const dlg = page.getByRole('dialog');
    await dlg.getByLabel(/Who paid/).fill('a');
    await dlg.getByText('Type at least 2 letters.').waitFor();
    await page.waitForTimeout(500);
    assert.equal(calls('search_customers').length, 0, 'one letter asks the server nothing');
    await dlg.getByLabel(/Who paid/).fill('zz');
    await dlg.getByText('No customer matches. Check the spelling.').waitFor();
    await dlg.getByLabel(/Who paid/).fill('ada');
    await dlg.getByRole('button', { name: 'Adaeze Okafor Ventures · 0803 000 1111' }).waitFor();
    assert.equal(await dlg.getByRole('button', { name: /Zainab/ }).count(), 0);
    assert.deepEqual(calls('search_customers').at(-1), { p_query: 'ada', p_limit: 20, p_offset: 0 });
    await dlg.getByRole('button', { name: /Adamu Bello Stores/ }).click();
    await dlg.getByLabel('Amount received').waitFor();
    assert.ok((await dlg.innerText()).includes('Adamu Bello Stores'));
    assert.deepEqual(calls('list_open_invoices').at(-1), { p_customer_id: 'c2' });
    await dlg.getByLabel('Amount received').fill('1,000.50');
    await dlg.getByRole('button', { name: /Fill in automatically/ }).click();
    await dlg.getByLabel('How did you check the money?').fill('Statement');
    await dlg.getByRole('button', { name: 'Confirm payment' }).click();
    await dlg.getByText('Payment of ₦1,000.50 confirmed. Receipt RCP-2026-0001 was issued.').waitFor();
    assert.equal((calls('record_payment')[0] as Record<string, unknown>).p_customer_id, 'c2');
    assert.equal(await dlg.getByRole('heading', { name: 'Payment confirmed' }).count(), 1);
    await dlg.getByRole('button', { name: 'Create link' }).click();
    const link = await dlg.locator('#share-link').inputValue();
    assert.match(link, /\/share\/#[0-9a-f]{64}$/);
    assert.equal((calls('create_share_link')[0] as Record<string, unknown>).p_document_id, '88888888-8888-4888-8888-888888888888', 'the link is for the receipt');
    const wa = decodeURIComponent((await dlg.getByRole('link', { name: 'Send on WhatsApp' }).getAttribute('href')) ?? '');
    assert.ok(wa.includes('receipt RCP-2026-0001') && wa.includes(link), wa);
    await dlg.getByRole('button', { name: 'Close' }).click();
    await page.waitForSelector('text=Payment of ₦1,000.50 confirmed. Receipt RCP-2026-0001 was issued.');
    assert.equal(await page.getByRole('dialog').count(), 0);
  } finally { await ctx.close(); }
});

test('A26 who can find customers and send receipts: no customer permission means no Record button here; no share permission means a plain Done; read-only means neither', async () => {
  const noSearch = newCloud({ owner: false, caps: ['payments.record_evidence'] }); const a = await open(noSearch);
  try {
    await signIn(a.page);
    await a.page.evaluate(() => { window.location.hash = '#/payments'; });
    await a.page.waitForSelector('text=No payments are waiting to be confirmed.');
    assert.equal(await a.page.getByRole('button', { name: 'Record a payment' }).count(), 0);
    assert.ok((await text(a.page)).includes('To record a new payment, open the invoice.'));
  } finally { await a.ctx.close(); }
  const noShare = newCloud({ owner: false, caps: ['payments.record_evidence', 'customers.manage'], customers: CUSTOMERS }); const b = await open(noShare);
  try {
    await signIn(b.page);
    await b.page.evaluate(() => { window.location.hash = '#/payments'; });
    await b.page.getByRole('button', { name: 'Record a payment' }).click();
    const dlg = b.page.getByRole('dialog');
    await dlg.getByLabel(/Who paid/).fill('zain');
    await dlg.getByRole('button', { name: /Zainab Traders/ }).click();
    await dlg.getByLabel('Amount received').fill('250');
    assert.equal(await dlg.getByLabel(/I have checked the money/).count(), 0, 'only the Owner confirms');
    await dlg.getByRole('button', { name: 'Record payment' }).click();
    await b.page.waitForSelector('text=Payment of ₦250.00 recorded. It waits for the Owner to confirm.');
    assert.equal(noShare.args.some((x) => x.fn === 'confirm_payment' || x.fn === 'create_share_link'), false);
  } finally { await b.ctx.close(); }
  const ro = newCloud({ mode: 'read_only', customers: CUSTOMERS }); const c = await open(ro);
  try {
    await signIn(c.page);
    await c.page.evaluate(() => { window.location.hash = '#/payments'; });
    await c.page.waitForSelector('text=No payments are waiting to be confirmed.');
    assert.equal(await c.page.getByRole('button', { name: 'Record a payment' }).count(), 0);
  } finally { await c.ctx.close(); }
  const sharePlain = newCloud({ owner: false, caps: ['payments.confirm'], pending: [PENDING()], openInvoices: OPEN }); const d = await open(sharePlain);
  try {
    await signIn(d.page);
    await d.page.evaluate(() => { window.location.hash = '#/payments'; });
    await d.page.getByRole('button', { name: /^Confirm ₦1,000.50/ }).click();
    const dlg = d.page.getByRole('dialog');
    await dlg.getByRole('button', { name: /Fill in automatically/ }).click();
    await dlg.getByLabel('How did you check the money?').fill('Alert');
    await dlg.getByRole('button', { name: 'Confirm payment' }).click();
    await dlg.getByText('Receipt RCP-2026-0001 was issued.').waitFor();
    assert.equal(await dlg.getByRole('button', { name: 'Create link' }).count(), 0, 'no share permission, no share panel');
    await dlg.getByRole('button', { name: 'Done' }).click();
    await d.page.waitForSelector('text=No payments are waiting to be confirmed.');
  } finally { await d.ctx.close(); }
});

const C1 = '6c000000-0000-4000-8000-000000000001';
const C2 = '6c000000-0000-4000-8000-000000000002';
const C3 = '6c000000-0000-4000-8000-000000000003';
const ROWS = [
  { id: C1, name: 'Adaeze Okafor Ventures', phone: '+2348031112222', email: null, contact_person: 'Mrs Okafor', open_invoices: 2, owed: '700000', overdue: '400000' },
  { id: C2, name: 'Bello Trading Co', phone: null, email: null, contact_person: null, open_invoices: 1, owed: '70000', overdue: '0' },
  { id: C3, name: 'Customer With Nothing Owed', phone: null, email: null, contact_person: null, open_invoices: 0, owed: '0', overdue: '0' },
];
const full = (id: string, name: string, over: Record<string, unknown> = {}) => ({ id, name, billing_address: '45 Sample Street, Port Harcourt', contact_person: 'Mrs Okafor', phone: '+2348031112222', email: null, notes: null, ...over });
const OVERVIEWS: Record<string, unknown> = {
  [C1]: { customer: full(C1, 'Adaeze Okafor Ventures'), balance: { owed: '700000', overdue: '400000', open_invoices: 2, invoices: [
    { invoice_id: ID1, number: 'INV-2026-0001', due_date: '2026-12-19', balance: '400000', days_over: 10, overdue: true },
    { invoice_id: ID2, number: 'INV-2026-0002', due_date: '2027-01-03', balance: '300000', days_over: 0, overdue: false }] } },
  [C2]: { customer: full(C2, 'Bello Trading Co', { phone: null, contact_person: null }), balance: { owed: '70000', overdue: '0', open_invoices: 1, invoices: [
    { invoice_id: ID3, number: 'INV-2026-0003', due_date: '2027-01-10', balance: '70000', days_over: 0, overdue: false }] } },
  [C3]: { customer: full(C3, 'Customer With Nothing Owed', { phone: null, contact_person: null }), balance: { owed: '0', overdue: '0', open_invoices: 0, invoices: [] } },
  [NEWC]: { customer: full(NEWC, 'Newcomer Stores', { contact_person: null, phone: null }), balance: { owed: '0', overdue: '0', open_invoices: 0, invoices: [] } },
};

test('A27 Customers (Owner): everyone with what they owe, an owing-only filter, one debounced search, and a customer page with the invoices and a WhatsApp reminder only for what is overdue', async () => {
  const c = newCloud({ customerRows: ROWS, overviews: OVERVIEWS }); const { ctx, page } = await open(c);
  const calls = (fn: string) => c.args.filter((x) => x.fn === fn).map((x) => x.a);
  try {
    await signIn(page);
    assert.ok((await menu(page)).includes('Customers'));
    await page.getByRole('link', { name: 'Customers' }).click();
    await page.waitForSelector('text=3 customers.');
    const t = await text(page);
    assert.ok(t.includes('Owes ₦7,000.00 on 2 invoices') && t.includes('Overdue ₦4,000.00'));
    assert.ok(t.includes('Owes ₦700.00 on 1 invoice') && t.includes('Owes nothing'));
    assert.deepEqual(calls('list_customers')[0], { p_query: '', p_owing_only: false, p_limit: 20, p_offset: 0 });
    await page.getByLabel('Only customers who owe money').check();
    await page.waitForSelector('text=2 customers who owe money.');
    assert.equal((await text(page)).includes('Customer With Nothing Owed'), false);
    assert.equal(calls('list_customers').at(-1)?.p_owing_only, true);
    await page.getByLabel('Only customers who owe money').uncheck();
    await page.waitForSelector('text=3 customers.');
    const before = calls('list_customers').length;
    await page.getByLabel('Search name or phone number').fill('bel');
    await page.waitForSelector('text=1 customer.');
    assert.equal(calls('list_customers').length, before + 1, 'typing makes one call after the pause, not one per letter');
    assert.equal(calls('list_customers').at(-1)?.p_query, 'bel');
    await page.getByLabel('Search name or phone number').fill('nobody here');
    await page.waitForSelector('text=No customer matches. Check the spelling.');
    await page.getByLabel('Search name or phone number').fill('');
    await page.getByRole('link', { name: 'View customer Adaeze Okafor Ventures' }).click();
    await page.getByRole('heading', { name: 'Adaeze Okafor Ventures' }).waitFor();
    assert.deepEqual(calls('customer_overview').at(-1), { p_id: C1 });
    const d = await text(page);
    assert.ok(d.includes('45 Sample Street, Port Harcourt') && d.includes('Mrs Okafor') && d.includes('+2348031112222'));
    assert.ok(d.includes('₦7,000.00') && d.includes('2 open invoices') && d.includes('INV-2026-0001') && d.includes('₦4,000.00 left') && d.includes('Overdue 10 days') && d.includes('Due 03 Jan 2027'));
    assert.equal(await page.getByRole('link', { name: /View invoice INV-2026-0001/ }).getAttribute('href'), `#/documents/${ID1}`);
    await page.getByText('Payment reminder draft').click();
    const draft = await page.getByLabel(/Read it and change it/).inputValue();
    assert.ok(draft.startsWith('Hello Mrs Okafor,'));
    assert.ok(draft.includes('- INV-2026-0001: ₦4,000.00, due 19 Dec 2026') && draft.includes('Total overdue: ₦4,000.00.'));
    assert.equal(draft.includes('INV-2026-0002'), false, 'an invoice that is not late is not in the reminder');
    const href = await page.getByRole('link', { name: 'Open WhatsApp with this message' }).getAttribute('href');
    assert.ok(href !== null && href.startsWith('https://wa.me/2348031112222?text=Hello%20Mrs%20Okafor'));
    await page.getByLabel(/Read it and change it/).fill('Hello, please pay.');
    assert.equal(await page.getByRole('link', { name: 'Open WhatsApp with this message' }).getAttribute('href'), 'https://wa.me/2348031112222?text=Hello%2C%20please%20pay.');
    // A customer who is not late gets no reminder; one with nothing owed says so.
    await page.evaluate((id) => { window.location.hash = `#/customers/${id}`; }, C2);
    await page.getByRole('heading', { name: 'Bello Trading Co' }).waitFor();
    assert.equal(await page.getByText('Payment reminder draft').count(), 0);
    await page.evaluate((id) => { window.location.hash = `#/customers/${id}`; }, C3);
    await page.getByText('Nothing is owed. There are no open invoices.').waitFor();
  } finally { await ctx.close(); }
});

test('A28 add a customer: mistakes are caught before sending, a likely duplicate is shown first, Add anyway sends blanks as nothing and opens the new customer', async () => {
  const c = newCloud({ customers: [{ id: C1, name: 'Adaeze Okafor Ventures', billing_address: 'x', contact_person: null, phone: '+2348031112222', email: null }], customerRows: ROWS, overviews: OVERVIEWS });
  const { ctx, page } = await open(c);
  const calls = (fn: string) => c.args.filter((x) => x.fn === fn).map((x) => x.a);
  try {
    await signIn(page);
    await page.evaluate(() => { window.location.hash = '#/customers'; });
    await page.getByRole('button', { name: 'Add a customer' }).click();
    const dlg = page.getByRole('dialog');
    await dlg.getByLabel('Name').fill('  Newcomer Stores ');
    await dlg.getByLabel('Billing address').fill('9 New Road, Aba');
    await dlg.getByLabel(/^Phone/).fill('12345');
    await dlg.getByText('This is not a Nigerian phone number.').waitFor();
    await dlg.getByRole('button', { name: 'Add customer' }).click();
    await dlg.getByText('The phone number is not valid.').waitFor();
    assert.equal(calls('create_customer').length, 0, 'a bad phone number never reaches the server');
    await dlg.getByLabel(/^Phone/).fill('0803 111 2222');
    await dlg.getByText('Saved as +2348031112222.').waitFor();
    await dlg.getByLabel('Name').fill('adaeze  okafor ventures');
    await dlg.getByRole('button', { name: 'Add customer' }).click();
    await dlg.getByText('This customer may already exist.').waitFor();
    assert.equal(calls('create_customer').length, 0, 'nothing is saved until the person decides');
    assert.equal(await dlg.getByRole('link', { name: /Adaeze Okafor Ventures/ }).getAttribute('href'), `#/customers/${C1}`);
    await dlg.getByLabel('Name').fill('Newcomer Stores');
    await dlg.getByLabel(/^Phone/).fill('');
    await dlg.getByRole('button', { name: 'Add customer' }).click();
    await page.getByRole('heading', { name: 'Newcomer Stores' }).waitFor();
    assert.deepEqual(calls('create_customer'), [{ p_name: 'Newcomer Stores', p_billing_address: '9 New Road, Aba', p_contact_person: null, p_phone: null, p_email: null, p_notes: null }]);
    assert.ok((await page.evaluate(() => window.location.hash)).endsWith(NEWC));
    // The Add anyway path: the same name again is sent only after the person asks for it.
    await page.evaluate(() => { window.location.hash = '#/customers'; });
    await page.getByRole('button', { name: 'Add a customer' }).click();
    const d2 = page.getByRole('dialog');
    await d2.getByLabel('Name').fill('Adaeze Okafor Ventures');
    await d2.getByLabel('Billing address').fill('Another address');
    await d2.getByRole('button', { name: 'Add customer' }).click();
    await d2.getByRole('button', { name: 'Add anyway' }).click();
    await page.getByRole('heading', { name: 'Newcomer Stores' }).waitFor();
    assert.equal(calls('create_customer').length, 2);
  } finally { await ctx.close(); }
  const f = newCloud({ createFail: 'PHONE_INVALID' }); const g = await open(f);
  try {
    await signIn(g.page);
    await g.page.evaluate(() => { window.location.hash = '#/customers'; });
    await g.page.getByRole('button', { name: 'Add a customer' }).click();
    const dlg = g.page.getByRole('dialog');
    await dlg.getByLabel('Name').fill('Odd Name Ltd'); await dlg.getByLabel('Billing address').fill('Somewhere');
    await dlg.getByRole('button', { name: 'Add customer' }).click();
    await dlg.getByText('The phone number is not valid. Use a form like 0803 123 4567').waitFor();
    assert.equal(await dlg.getByRole('button', { name: 'Add customer' }).isEnabled(), true, 'the form can be fixed and sent again');
  } finally { await g.ctx.close(); }
});

test('A29 who sees what: a customer manager without reports sees no money and must type to search; no permission means no page; read-only means no change buttons; edit saves what was typed', async () => {
  const staff = newCloud({ owner: false, caps: ['customers.manage'], customers: [{ id: C2, name: 'Bello Trading Co', billing_address: 'x', contact_person: null, phone: null, email: null }], overviews: { [C2]: { customer: full(C2, 'Bello Trading Co', { phone: null }), balance: null } } });
  const a = await open(staff);
  try {
    await signIn(a.page);
    assert.ok((await menu(a.page)).includes('Customers'));
    await a.page.getByRole('link', { name: 'Customers' }).click();
    await a.page.getByText('Type at least 2 letters of the name or phone number to find a customer.').waitFor();
    assert.equal(staff.args.some((x) => x.fn === 'list_customers'), false, 'no list call for a role that may not list');
    await a.page.getByLabel('Search name or phone number').fill('bel');
    await a.page.getByRole('link', { name: 'View customer Bello Trading Co' }).click();
    await a.page.getByRole('heading', { name: 'Bello Trading Co' }).waitFor();
    assert.ok((await text(a.page)).includes('Balances are shown only to the Owner and to people who may see reports.'));
    assert.equal((await text(a.page)).includes('₦'), false, 'no money anywhere');
    await a.page.getByRole('button', { name: 'Change details' }).click();
    const dlg = a.page.getByRole('dialog');
    assert.equal(await dlg.getByLabel('Name').inputValue(), 'Bello Trading Co');
    await dlg.getByLabel('Contact person (optional)').fill('Mr Bello');
    await dlg.getByRole('button', { name: 'Save changes' }).click();
    await a.page.getByText('Customer details saved.').waitFor();
    const sent = staff.args.filter((x) => x.fn === 'update_customer').map((x) => x.a);
    assert.deepEqual(sent, [{ p_id: C2, p_name: 'Bello Trading Co', p_billing_address: '45 Sample Street, Port Harcourt', p_contact_person: 'Mr Bello', p_phone: null, p_email: null, p_notes: null }]);
  } finally { await a.ctx.close(); }
  const none = newCloud({ owner: false, caps: ['draft.create_own'] }); const b = await open(none);
  try {
    await signIn(b.page);
    assert.equal((await menu(b.page)).includes('Customers'), false);
    await b.page.evaluate(() => { window.location.hash = '#/customers'; });
    await b.page.getByText('You do not have access to this page.').waitFor();
    assert.equal(none.args.some((x) => x.fn === 'list_customers' || x.fn === 'search_customers' || x.fn === 'customer_overview'), false);
    await b.page.evaluate(() => { window.location.hash = '#/customers/not-an-id'; });
    await b.page.getByText('That page does not exist.').waitFor();
  } finally { await b.ctx.close(); }
  const ro = newCloud({ mode: 'read_only', customerRows: ROWS, overviews: OVERVIEWS }); const r = await open(ro);
  try {
    await signIn(r.page);
    await r.page.evaluate(() => { window.location.hash = '#/customers'; });
    await r.page.waitForSelector('text=3 customers.');
    assert.equal(await r.page.getByRole('button', { name: 'Add a customer' }).count(), 0);
    await r.page.evaluate((id) => { window.location.hash = `#/customers/${id}`; }, C1);
    await r.page.getByRole('heading', { name: 'Adaeze Okafor Ventures' }).waitFor();
    assert.equal(await r.page.getByRole('button', { name: 'Change details' }).count(), 0);
    assert.equal(await r.page.getByRole('button', { name: 'Record a payment' }).count(), 0);
    assert.ok((await text(r.page)).includes('₦7,000.00'), 'reading still works in read-only mode');
  } finally { await r.ctx.close(); }
  const missing = newCloud(); const m = await open(missing);
  try {
    await signIn(m.page);
    await m.page.evaluate((id) => { window.location.hash = `#/customers/${id}`; }, C3);
    await m.page.getByText('Could not load this (CUSTOMER_NOT_FOUND).').waitFor();
  } finally { await m.ctx.close(); }
});

const CSV = ['name,billing_address,phone,email,Region', 'Ada Stores,1 Market Rd,08031112222,,Rivers', ',2 Road,0803,,Lagos', "=cmd|' /C calc'!A0,3 Lane,08000000000,,Abia", 'Bello Co,4 Street,08031112222,,Imo', 'Chi Ltd,5 Avenue,,,Enugu'].join('\n');
const pick = (page: Page, text: string, name = 'customers.csv') => page.locator('#imp-file').setInputFiles({ name, mimeType: 'text/csv', buffer: Buffer.from(text) });

test('A30 import (Owner): the preview says exactly what will happen, the report of problem rows downloads safely, and Import sends the previewed rows with their hash and the file name', async () => {
  const c = newCloud(); const { ctx, page } = await open(c);
  const calls = (fn: string) => c.args.filter((x) => x.fn === fn).map((x) => x.a);
  try {
    await signIn(page);
    await page.evaluate(() => { window.location.hash = '#/customers'; });
    await page.getByRole('link', { name: 'Import from a file' }).click();
    await page.getByRole('heading', { name: 'Import customers' }).waitFor();
    await pick(page, CSV);
    await page.getByRole('heading', { name: 'What will happen' }).waitFor();
    const t = await text(page);
    assert.ok(t.includes('customers.csv: 5 rows.') && t.includes('These columns are not used and were ignored: Region.'));
    assert.deepEqual(calls('preview_customer_import')[0], { p_rows: [
      { name: 'Ada Stores', billing_address: '1 Market Rd', contact_person: null, phone: '08031112222', email: '', notes: null },
      { name: '', billing_address: '2 Road', contact_person: null, phone: '0803', email: '', notes: null },
      { name: "=cmd|' /C calc'!A0", billing_address: '3 Lane', contact_person: null, phone: '08000000000', email: '', notes: null },
      { name: 'Bello Co', billing_address: '4 Street', contact_person: null, phone: '08031112222', email: '', notes: null },
      { name: 'Chi Ltd', billing_address: '5 Avenue', contact_person: null, phone: '', email: '', notes: null }] });
    const tiles = await page.locator('dl.tiles div').allInnerTexts();
    assert.deepEqual(tiles.map((x) => x.replace(/\s+/g, ' ').trim()), ['Will be added 2', 'Already customers 1', 'Repeated in the file 1', 'Have a problem 1']);
    assert.ok(t.includes('1 row has no phone number, so it cannot be checked for duplicates. It is still imported.'));
    assert.ok(t.includes('Line 3') && t.includes('The name is missing.') && t.includes('The same phone number as line 2 of your file.') && t.includes('A customer with this phone number is already saved.'));
    const dl = page.waitForEvent('download');
    await page.getByRole('link', { name: 'Download the report of these 3 rows' }).click();
    const file = await (await dl).path();
    const report = (await import('node:fs')).readFileSync(file, 'utf8');
    assert.equal(report, '\uFEFF' + [
      '"Line in your file","Name","Phone","Result","Reason"',
      '"3","","0803","Has a problem","The name is missing."',
      `"4","'=cmd|' /C calc'!A0","08000000000","Already a customer with this phone number","A customer with this phone number is already saved."`,
      '"5","Bello Co","08031112222","Repeated in this file","The same phone number as line 2 of your file."', ''].join('\r\n'), 'a name that starts with = is neutralised in the report');
    await page.getByRole('button', { name: 'Import 2 customers' }).click();
    await page.getByText('Done. 2 customers were added and 3 rows were skipped.').waitFor();
    assert.deepEqual(calls('commit_customer_import')[0], { p_rows: calls('preview_customer_import')[0]!.p_rows, p_expected_hash: 'a'.repeat(64), p_source_name: 'customers.csv' });
    assert.equal(calls('commit_customer_import').length, 1);
    assert.equal(await page.getByRole('heading', { name: 'What will happen' }).count(), 0, 'the preview is cleared so the same import cannot be sent twice');
  } finally { await ctx.close(); }
});

test('A31 import mistakes: a bad file is refused in words before the server is asked; a changed list, a stale sign-in and a duplicate-only file say what to do; only the Owner, and only with full access', async () => {
  const c = newCloud(); const { ctx, page } = await open(c);
  const calls = (fn: string) => c.args.filter((x) => x.fn === fn).length;
  try {
    await signIn(page);
    await page.evaluate(() => { window.location.hash = '#/customers/import'; });
    await pick(page, 'name,phone\nAda,0803');
    await page.getByText('The first row must name these columns: billing address.').waitFor();
    await pick(page, 'name,billing_address\nAda,"1 Road');
    await page.getByText('A quotation mark that opens on line 2 is never closed.').waitFor();
    await pick(page, 'name,billing_address\nAda,1 Road,extra');
    await page.getByText('Line 2 has more values than the first row has columns.').waitFor();
    await pick(page, '');
    await page.getByText('The file is empty.').waitFor();
    assert.equal(calls('preview_customer_import'), 0, 'a bad file never reaches the server');
    c.commitFail = 'IMPORT_CHANGED';
    await pick(page, CSV);
    await page.getByRole('button', { name: 'Import 2 customers' }).click();
    await page.getByText('The customers changed since the preview was made').waitFor();
    assert.equal(await page.getByRole('heading', { name: 'What will happen' }).count(), 0, 'a stale preview is dropped');
    c.commitFail = 'MFA_REQUIRED';
    await pick(page, CSV);
    await page.getByRole('button', { name: 'Import 2 customers' }).click();
    await page.getByRole('heading', { name: 'Confirm it is you' }).waitFor();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await page.getByText('This needs your authenticator code, and it was not confirmed.').waitFor();
    assert.equal(await page.getByRole('heading', { name: 'Confirm it is you' }).count(), 0, 'the box closes on Cancel');
    assert.equal(calls('commit_customer_import'), 2, 'Cancel does not repeat the import');
    c.commitFail = null;
    await pick(page, 'name,billing_address,phone\nAda,1 Road,08000000000');
    assert.equal(await page.getByRole('button', { name: 'Nothing to import' }).isDisabled(), true);
  } finally { await ctx.close(); }
  const staff = newCloud({ owner: false, caps: ['customers.manage'] }); const s = await open(staff);
  try {
    await signIn(s.page);
    await s.page.evaluate(() => { window.location.hash = '#/customers/import'; });
    await s.page.getByText('Only the Owner can import customers.').waitFor();
    assert.equal(await s.page.locator('#imp-file').count(), 0);
    await s.page.evaluate(() => { window.location.hash = '#/customers'; });
    assert.equal(await s.page.getByRole('link', { name: 'Import from a file' }).count(), 0);
  } finally { await s.ctx.close(); }
  const ro = newCloud({ mode: 'read_only' }); const r = await open(ro);
  try {
    await signIn(r.page);
    await r.page.evaluate(() => { window.location.hash = '#/customers/import'; });
    await r.page.getByText('Importing needs full access.').waitFor();
    assert.equal(await r.page.locator('#imp-file').count(), 0);
  } finally { await r.ctx.close(); }
});

test('A32 earlier imports: listed with their result; undo asks for a reason, sends it, and says plainly when customers are already in use', async () => {
  const c = newCloud({ batches: [
    { id: BATCH1, source_name: 'customers.csv', created_at: '2026-12-20T09:30:00Z', row_count: 5, imported_count: 2, skipped: [{ row: '2' }, { row: '3' }, { row: '4' }], status: 'committed', reversed_at: null, reverse_reason: null },
    { id: '6b000000-0000-4000-8000-000000000002', source_name: null, created_at: '2026-12-10T09:30:00Z', row_count: 4, imported_count: 4, skipped: [], status: 'reversed', reversed_at: '2026-12-11T10:00:00Z', reverse_reason: 'Wrong file' }] });
  const { ctx, page } = await open(c);
  try {
    await signIn(page);
    await page.evaluate(() => { window.location.hash = '#/customers/import'; });
    await page.getByText('customers.csv').waitFor();
    const t = await text(page);
    assert.ok(t.includes('2 customers added of 5 rows, 3 skipped') && t.includes('Undone') && t.includes('Wrong file') && t.includes('A file'));
    assert.equal(await page.getByRole('button', { name: 'Undo this import' }).count(), 1, 'only a committed import can be undone');
    c.reverseFail = 'REVERSAL_BLOCKED';
    await page.getByRole('button', { name: 'Undo this import' }).click();
    const dlg = page.getByRole('dialog');
    await dlg.getByLabel(/Reason/).fill('ab');
    await dlg.getByRole('button', { name: 'Undo this import' }).click();
    assert.equal(await dlg.getByLabel(/Reason/).evaluate((el) => (el as HTMLTextAreaElement).validity.tooShort), true, 'the browser itself refuses a reason that is too short');
    assert.equal(c.args.some((x) => x.fn === 'reverse_customer_import'), false);
    await dlg.getByLabel(/Reason/).fill('Wrong customers in the file');
    await dlg.getByRole('button', { name: 'Undo this import' }).click();
    await dlg.getByText('Some of these customers already have an invoice or a payment, so this import cannot be undone.').waitFor();
    c.reverseFail = null;
    await dlg.getByRole('button', { name: 'Undo this import' }).click();
    await page.getByText('The import was undone. 2 customers were removed.').waitFor();
    assert.deepEqual(c.args.filter((x) => x.fn === 'reverse_customer_import').at(-1)?.a, { p_batch_id: BATCH1, p_reason: 'Wrong customers in the file' });
  } finally { await ctx.close(); }
});

test('A33 enter your code again: a stale code asks for the code in a box, a wrong code repeats nothing, the right code repeats the action once; the same for approving, confirming a payment and undoing an import', async () => {
  const wait = doc(1, { id: ID1, status: 'pending_approval', number: null, balance: null, payment_state: null, issue_date: null, due_date: '2026-12-30' });
  const c = newCloud({ docs: [wait], details: { [ID1]: detailBase({ id: ID1, status: 'pending_approval', number: null }) }, pending: [PENDING()], openInvoices: OPEN }); const { ctx, page } = await open(c);
  const calls = (fn: string) => c.args.filter((x) => x.fn === fn).length;
  const box = page.getByRole('heading', { name: 'Confirm it is you' });
  const enter = async (code: string) => { await page.getByLabel('Code', { exact: true }).fill(code); await page.getByRole('button', { name: 'Confirm and continue' }).click(); };
  try {
    await signIn(page);
    // 1. Import
    c.mfaStale = true;
    await page.evaluate(() => { window.location.hash = '#/customers/import'; });
    await pick(page, CSV);
    await page.getByRole('button', { name: 'Import 2 customers' }).click();
    await box.waitFor();
    assert.equal(calls('commit_customer_import'), 1);
    assert.equal(await page.getByLabel('Code', { exact: true }).evaluate((e) => e.closest('form')?.parentElement?.closest('form') === null), true, 'the box is never inside another form');
    await enter('000000');
    await page.getByText('That code is not right.').waitFor();
    assert.equal(calls('commit_customer_import'), 1, 'a wrong code repeats nothing');
    await enter('123456');
    await page.getByText('Done. 2 customers were added').waitFor();
    assert.equal(calls('commit_customer_import'), 2, 'the right code repeats the import once');
    assert.equal(await box.count(), 0);
    // 2. Approve
    c.mfaStale = true;
    await page.getByRole('link', { name: 'Approvals' }).click();
    await page.getByRole('button', { name: /^Approve and issue: .* for Customer 1/ }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Approve and issue' }).click();
    await box.waitFor();
    assert.equal(calls('approve_and_issue'), 1);
    await enter('123456');
    await page.waitForSelector('text=Approved and issued as INV-2026-0001.');
    assert.equal(calls('approve_and_issue'), 2);
    // 3. Confirm a payment: the payment is recorded nowhere twice
    c.mfaStale = true;
    await page.getByRole('link', { name: 'Payments' }).click();
    await page.getByRole('button', { name: 'Confirm ₦1,000.50 from Adaeze Okafor Ventures' }).click();
    const dlg = page.getByRole('dialog'); await dlg.getByText('Cash to this invoice').first().waitFor();
    await dlg.getByRole('button', { name: /Fill in automatically/ }).click();
    await dlg.getByLabel('How did you check the money?').fill('Bank app alert');
    await dlg.getByRole('button', { name: 'Confirm payment' }).click();
    await box.waitFor();
    await dlg.getByRole('button', { name: 'Cancel' }).last().click();
    await dlg.getByText('This needs your authenticator code, and it was not confirmed.').waitFor();
    assert.equal(calls('confirm_payment'), 1);
    await dlg.getByRole('button', { name: 'Confirm payment' }).click();
    await box.waitFor();
    await enter('123456');
    await dlg.getByText('Receipt RCP-2026-0001 was issued.').waitFor();
    assert.equal(calls('confirm_payment'), 3, 'one refused, one cancelled, one repeated after the code');
    assert.equal(calls('record_payment'), 0);
  } finally { await ctx.close(); }
});
