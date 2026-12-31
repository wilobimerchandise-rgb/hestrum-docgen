// Node tests for the staff app's rules layer: money and date text, routes, who sees what, how server answers are checked, and how failures are classified.
// Expected values are literals written here, never taken from the code under test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { naira, shortDate, shortDateTime, qty, daysBetween, lagosDay, plural } from '../src/lib/fmt.ts';
import { parseRoute, hrefFor, documentHref, documentIdFromHash, customerHref, customerIdFromHash } from '../src/lib/route.ts';
import { NAV, allowed, can, canWrite, documentActions, visibleNav } from '../src/lib/caps.ts';
import { parseSession, parseBanner, parseDashboard, parseDocPage, parseWaybillPage, parseAttention, parseAlerts, parseDocDetail, parseShareCreated, parseShareLinks, parseCustomerHits, parseImportBatches, parseImportCommitted, parseImportPreview, parseImportReversed, parseCustomerOverview, parseCustomerPage, parseCustomerId, parsePendingPayments, parseOpenInvoices, parsePaymentId, parseConfirmed } from '../src/lib/model.ts';
import type { Session } from '../src/lib/model.ts';
import { classify, createRpc } from '../src/lib/rpc.ts';
import { customerError, actionError, describeAttention, humanise, label, STATUS } from '../src/lib/words.ts';
import { ALLOCATION_WORDS, checkAllocation, koboToInput, leftToPlace, nairaToKobo, spread } from '../src/lib/payments.ts';
import { csvProblem, errorReportCsv, importError, neutraliseCell, problemLines, rowReason, sourceName } from '../src/lib/importing.ts';
import { parseCustomerCsv } from '../../web/import/customer-csv.js';
import { EMPTY_FIELDS, fieldsProblem, fieldsToArgs, ngPhone, reminderText, sameCustomer, telHref, whatsappTo } from '../src/lib/customers.ts';
import { codeMessage, isSixDigits } from '../src/lib/stepup.ts';
import { expiryFromDays, requestPdfLink, shareUrl, whatsappShare } from '../src/lib/share.ts';
import { readConfig } from '../src/config.ts';

const session = (over: Partial<Session> = {}): Session => ({ userId: 'u', fullName: 'Ada', isOwner: false, roleName: 'Staff', mode: 'full', reason: 'ACTIVE', caps: [], ...over });

test('F1 naira: whole kobo only, digit grouping, negatives, and bad input is a dash not a wrong amount', () => {
  const cases: Array<[unknown, string]> = [
    ['0', '₦0.00'], ['5', '₦0.05'], ['99', '₦0.99'], ['100', '₦1.00'], ['123456789', '₦1,234,567.89'], ['1000000000000', '₦10,000,000,000.00'],
    ['-250050', '-₦2,500.50'], ['007', '₦0.07'],
  ];
  for (const [input, want] of cases) assert.equal(naira(input), want, String(input));
  for (const bad of [12.5, 100, null, undefined, '', '1.5', '1e3', 'abc', '12345678901234567890', {}]) assert.equal(naira(bad), '\u2013', String(bad));
});

test('F2 shortDate reads the date as written, so no time zone can move it', () => {
  assert.equal(shortDate('2026-09-24'), '24 Sep 2026');
  assert.equal(shortDate('2026-12-31T23:59:59Z'), '31 Dec 2026');
  assert.equal(shortDate('2026-01-01T00:00:00+01:00'), '01 Jan 2026');
  for (const bad of [null, undefined, 5, '', 'soon', '2026-13-01', '2026-00-10']) assert.equal(shortDate(bad), '\u2013', String(bad));
});

test('F3 days between dates, the Lagos day, and plurals', () => {
  assert.equal(daysBetween('2026-12-01', '2026-12-08'), 7);
  assert.equal(daysBetween('2026-12-31', '2027-01-01'), 1);
  assert.equal(daysBetween('2026-12-08', '2026-12-01'), -7);
  assert.equal(daysBetween('2028-02-28', '2028-03-01'), 2, 'leap year');
  assert.equal(daysBetween('x', '2026-12-01'), 0);
  assert.equal(lagosDay(Date.UTC(2026, 11, 22, 23, 30)), '2026-12-23', '23:30 UTC is already the next day in Lagos');
  assert.equal(lagosDay(Date.UTC(2026, 11, 22, 22, 59)), '2026-12-22');
  assert.equal(plural(1, 'day', 'days'), '1 day'); assert.equal(plural(0, 'day', 'days'), '0 days'); assert.equal(plural(7, 'day', 'days'), '7 days');
});

test('F4 routes: known pages, the home page, and anything else is not found', () => {
  assert.equal(parseRoute(''), 'home'); assert.equal(parseRoute('#'), 'home'); assert.equal(parseRoute('#/'), 'home');
  for (const r of ['documents', 'waybills', 'attention', 'alerts', 'settings']) assert.equal(parseRoute(`#/${r}`), r);
  assert.equal(parseRoute('#documents'), 'documents');
  assert.equal(parseRoute('#/documents?x=1'), 'documents');
  for (const bad of ['#/nope', '#/documents/123', '#/../etc', '#/Documents', '#//documents']) assert.equal(parseRoute(bad), 'notfound', bad);
  assert.equal(hrefFor('home'), '#/'); assert.equal(hrefFor('waybills'), '#/waybills');
});

test('F5 who sees what: the menu follows the role, hidden means not drawn, and writing needs full access', () => {
  const owner = session({ isOwner: true, roleName: 'Owner' });
  assert.deepEqual(visibleNav(owner).map((n) => n.route), ['home', 'documents', 'approvals', 'customers', 'payments', 'waybills', 'attention', 'alerts', 'settings']);
  assert.deepEqual(visibleNav(session()).map((n) => n.route), ['home', 'documents', 'waybills', 'attention']);
  assert.deepEqual(visibleNav(session({ caps: ['settings.manage'] })).map((n) => n.route), ['home', 'documents', 'waybills', 'attention', 'settings'], 'a capability, not the title, opens Settings');
  assert.deepEqual(visibleNav(session({ caps: ['documents.approve_issue'] })).map((n) => n.route), ['home', 'documents', 'approvals', 'waybills', 'attention'], 'a person who may approve sees Approvals without being the Owner');
  assert.deepEqual(visibleNav(session({ caps: ['payments.record_evidence'] })).map((n) => n.route), ['home', 'documents', 'payments', 'waybills', 'attention'], 'either payment capability opens Payments');
  assert.deepEqual(visibleNav(session({ caps: ['payments.confirm'] })).map((n) => n.route), ['home', 'documents', 'payments', 'waybills', 'attention']);
  assert.equal(can(owner, 'anything.at.all'), true);
  assert.equal(can(session({ caps: ['reports.view'] }), 'reports.view'), true);
  assert.equal(can(session({ caps: ['reports.view'] }), 'reports.export'), false);
  assert.equal(allowed(session(), 'owner'), false); assert.equal(allowed(session(), null), true);
  assert.equal(canWrite(session()), true); assert.equal(canWrite(session({ mode: 'read_only' })), false); assert.equal(canWrite(session({ mode: 'blocked' })), false);
  assert.equal(NAV.filter((n) => n.needs === 'owner').length, 1);
});

test('M1 parseSession accepts the server shape and rejects anything else', () => {
  const ok = { user_id: 'u1', full_name: 'Ngozi Eze', is_owner: true, role_name: 'Owner', mode: 'full', reason: 'ACTIVE', capabilities: [{ code: 'a.b', cap_kobo: null }, { code: 'c.d', cap_kobo: '500' }] };
  assert.deepEqual(parseSession(ok), { userId: 'u1', fullName: 'Ngozi Eze', isOwner: true, roleName: 'Owner', mode: 'full', reason: 'ACTIVE', caps: ['a.b', 'c.d'] });
  assert.equal(parseSession({ ...ok, role_name: null })?.roleName, null);
  for (const bad of [null, 'x', [], { ...ok, mode: 'admin' }, { ...ok, is_owner: 'yes' }, { ...ok, capabilities: 'all' }, { ...ok, capabilities: [{ nope: 1 }] }, { ...ok, user_id: 5 }, { ...ok, role_name: 4 }]) {
    assert.equal(parseSession(bad), null, JSON.stringify(bad));
  }
});

test('M2 parseBanner and parseDashboard', () => {
  const b = { mode: 'read_only', reason: 'GRACE', plan: 'annual', ends_on: '2026-12-01', days_left: -3, grace_ends_on: '2026-12-08', show: true, level: 'warning' };
  assert.deepEqual(parseBanner(b), { show: true, level: 'warning', mode: 'read_only', reason: 'GRACE', endsOn: '2026-12-01', daysLeft: -3, graceEndsOn: '2026-12-08' });
  assert.equal(parseBanner({ mode: 'blocked', reason: 'NO_CONFIG', show: true, level: 'danger', ends_on: null, days_left: null, grace_ends_on: null })?.endsOn, null);
  assert.equal(parseBanner({ ...b, level: 'loud' }), null); assert.equal(parseBanner({ ...b, show: 'yes' }), null); assert.equal(parseBanner({ ...b, days_left: 1.5 }), null);
  const d = { as_of: '2026-12-22', owed: '250000', owed_invoices: 3, overdue: '100000', overdue_invoices: '1', awaiting_approval: 2 };
  assert.deepEqual(parseDashboard(d), { asOf: '2026-12-22', owed: '250000', owedInvoices: 3, overdue: '100000', overdueInvoices: 1, awaitingApproval: 2 });
  assert.equal(parseDashboard({ ...d, owed: 250000 }), null, 'money as a number is refused');
  assert.equal(parseDashboard({ ...d, owed: '12.5' }), null);
  assert.equal(parseDashboard({ ...d, awaiting_approval: -1 }), null);
});

test('M3 parseDocPage and parseWaybillPage: good rows pass, one bad row refuses the whole page', () => {
  const row = { id: 'd1', doc_type: 'invoice', number: 'INV-2026-0001', status: 'issued', customer: { id: 'c', name: 'Bright Ltd' }, issue_date: '2026-12-01', due_date: '2026-12-15',
    total: '150000', balance: '50000', payment_state: 'partially_paid', overdue: true, created_by_name: 'Ada' };
  const page = parseDocPage({ total: 1, limit: 20, offset: 0, items: [row] });
  assert.equal(page?.items[0]?.customer, 'Bright Ltd'); assert.equal(page?.items[0]?.balance, '50000'); assert.equal(page?.items[0]?.overdue, true);
  assert.equal(parseDocPage({ total: 1, limit: 20, offset: 0, items: [{ ...row, balance: null, payment_state: null, number: null }] })?.items[0]?.balance, null);
  assert.equal(parseDocPage({ total: 1, limit: 20, offset: 0, items: [{ ...row, total: 1500 }] }), null);
  assert.equal(parseDocPage({ total: 1, limit: 20, offset: 0, items: [{ ...row, balance: 'x' }] }), null);
  assert.equal(parseDocPage({ total: 2, limit: 20, offset: 0, items: [row, null] }), null);
  assert.equal(parseDocPage({ total: 'many', limit: 20, offset: 0, items: [] }), null);
  assert.deepEqual(parseDocPage({ total: 0, limit: 20, offset: 0, items: [] })?.items, []);
  const wb = { id: 'w1', number: 'WB-2026-0001', status: 'delivered', overdue: false, customer: { id: 'c', name: 'Bright Ltd' }, deliver_to_name: 'Site', delivery_date: '2026-12-03', source_number: 'INV-2026-0001',
    lines_count: 4, delivered: { receiver_name: 'Chidi', delivered_at: '2026-12-03T10:00:00Z', recorded_offline: false } };
  const w = parseWaybillPage({ total: 1, limit: 20, offset: 0, items: [wb] })?.items[0];
  assert.deepEqual([w?.lines, w?.receiver, w?.sourceNumber], [4, 'Chidi', 'INV-2026-0001']);
  assert.equal(parseWaybillPage({ total: 1, limit: 20, offset: 0, items: [{ ...wb, delivered: null }] })?.items[0]?.receiver, null);
  assert.equal(parseWaybillPage({ total: 1, limit: 20, offset: 0, items: [{ ...wb, delivered: 'yes' }] }), null);
  assert.equal(JSON.stringify(w).includes('total'), false, 'a waybill row carries no money field');
});

test('M4 parseAttention and parseAlerts', () => {
  const a = { id: 'i1', user_name: 'Ada', kind: 'waybill.issue', status: 'attention', code: 'DELIVERY_DATE_BEFORE_ISSUE', document_id: 'd1', received_at: '2026-12-22T09:00:00Z', payload: {} };
  assert.equal(parseAttention([a])?.[0]?.code, 'DELIVERY_DATE_BEFORE_ISSUE');
  assert.deepEqual(parseAttention([]), []);
  assert.equal(parseAttention([{ ...a, code: null }])?.[0]?.code, null);
  assert.equal(parseAttention([{ ...a, id: 5 }]), null); assert.equal(parseAttention({}), null);
  const al = parseAlerts({ unread: 1, items: [{ id: 7, kind: 'signature_changed', payload: { old: 'abc', new: 'def', nested: { x: 1 }, n: 3 }, created_at: '2026-12-22T09:00:00Z', read_at: null, emailed_at: null }] });
  assert.equal(al?.unread, 1); assert.equal(al?.items[0]?.id, '7'); assert.equal(al?.items[0]?.read, false);
  assert.deepEqual(al?.items[0]?.facts, [['old', 'abc'], ['new', 'def'], ['n', '3']], 'only plain values are shown');
  assert.equal(parseAlerts({ unread: 0, items: [{ id: 1, kind: 'k', created_at: 'x', read_at: '2026-12-22' }] })?.items[0]?.read, true);
  assert.equal(parseAlerts({ unread: 'x', items: [] }), null);
});

test('R1 classify: each way the server says no maps to one kind', () => {
  assert.deepEqual(classify(401, { message: 'JWT expired' }), { kind: 'signin', code: null });
  assert.equal(classify(400, { code: 'PGRST301', message: 'JWT invalid' }).kind, 'signin');
  assert.deepEqual(classify(400, { code: 'P0001', message: 'MFA_REQUIRED' }), { kind: 'mfa', code: 'MFA_REQUIRED' });
  assert.deepEqual(classify(400, { code: 'P0001', message: 'ACCESS_EXPIRED' }), { kind: 'blocked', code: 'ACCESS_EXPIRED' });
  assert.equal(classify(403, { code: '42501', message: 'CAPABILITY_DENIED reports.view' }).kind, 'denied');
  assert.deepEqual(classify(400, { code: 'P0001', message: 'LIMIT_INVALID' }), { kind: 'error', code: 'LIMIT_INVALID' });
  assert.deepEqual(classify(500, null), { kind: 'error', code: null });
  assert.deepEqual(classify(500, 'boom'), { kind: 'error', code: null });
});

const mkRpc = (answers: Array<{ status?: number; body?: unknown } | 'throw'>, token: string | null = 'tok') => {
  const calls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
  let i = 0;
  const fetchFn = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), headers: init.headers as Record<string, string>, body: String(init.body) });
    const a = answers[Math.min(i++, answers.length - 1)]!;
    if (a === 'throw') throw new TypeError('network');
    return new Response(a.body === undefined ? '' : JSON.stringify(a.body), { status: a.status ?? 200 });
  }) as unknown as typeof fetch;
  return { calls, call: createRpc({ supabaseUrl: 'https://proj.supabase.co', anonKey: 'public', token: async () => token, fetchFn }) };
};

test('R2 a call sends the person\'s token and nothing else secret, and checks the answer before using it', async () => {
  const m = mkRpc([{ body: { n: 1 } }]);
  const r = await m.call('list_x', { p_limit: 5 }, (v) => (typeof v === 'object' && v !== null ? (v as { n: number }).n : null));
  assert.deepEqual(r, { ok: true, data: 1 });
  assert.equal(m.calls[0]!.url, 'https://proj.supabase.co/rest/v1/rpc/list_x');
  assert.equal(m.calls[0]!.headers.Authorization, 'Bearer tok'); assert.equal(m.calls[0]!.headers.apikey, 'public');
  assert.deepEqual(JSON.parse(m.calls[0]!.body), { p_limit: 5 });
  assert.deepEqual(await mkRpc([{ body: { n: 'x' } }]).call('f', {}, () => null), { ok: false, kind: 'invalid', code: null });
});

test('R3 no token means sign in and nothing is sent; failures and cancelling are results, not exceptions', async () => {
  const none = mkRpc([{ body: {} }], null);
  assert.deepEqual(await none.call('f', {}, () => 1), { ok: false, kind: 'signin', code: null });
  assert.equal(none.calls.length, 0);
  assert.deepEqual(await mkRpc(['throw']).call('f', {}, () => 1), { ok: false, kind: 'error', code: null });
  assert.equal((await mkRpc([{ status: 403, body: { code: '42501', message: 'CAPABILITY_DENIED' } }]).call('f', {}, () => 1)).ok, false);
  const ac = new AbortController();
  const hang = createRpc({ supabaseUrl: 'https://p.co', anonKey: 'k', token: async () => 't', fetchFn: ((_u: string, init: RequestInit) => new Promise((_, rej) => init.signal?.addEventListener('abort', () => rej(new DOMException('x', 'AbortError'))))) as unknown as typeof fetch });
  const p = hang('f', {}, () => 1, ac.signal); setTimeout(() => ac.abort(), 5);
  assert.deepEqual(await p, { ok: false, kind: 'cancelled', code: null });
});

test('W1 words: known codes are explained, unknown codes are shown as they are, nothing is hidden', () => {
  assert.match(describeAttention('DELIVERY_DATE_BEFORE_ISSUE'), /Set the delivery date to the issue date/);
  assert.equal(describeAttention('SOMETHING_NEW'), 'The server held this item (SOMETHING_NEW).');
  assert.equal(describeAttention(null), 'This item needs a look.');
  assert.equal(label(STATUS, 'pending_approval'), 'Waiting for approval'); assert.equal(label(STATUS, 'mystery'), 'mystery'); assert.equal(label(STATUS, null), '');
  assert.equal(humanise('signature_changed'), 'Signature changed'); assert.equal(humanise('waybill.issue'), 'Waybill issue');
});

test('C1 config: both values needed; the signature page address is checked', () => {
  const doc = (metas: Record<string, string>) => ({ querySelector: (sel: string) => { const m = /name="([^"]+)"/.exec(sel); const v = m ? metas[m[1]!] : undefined; return v === undefined ? null : { getAttribute: () => v }; } }) as unknown as Document;
  assert.deepEqual(readConfig(doc({ 'hestrum-supabase-url': 'https://p.supabase.co', 'hestrum-anon-key': 'pub' })), { supabaseUrl: 'https://p.supabase.co', anonKey: 'pub', signaturePage: '../signature/', sharePage: '../share/', pdfLinkUrl: 'https://p.supabase.co/functions/v1/pdf-link' });
  assert.equal(readConfig(doc({ 'hestrum-supabase-url': 'https://p.supabase.co', 'hestrum-anon-key': '' })), null);
  assert.equal(readConfig(doc({ 'hestrum-supabase-url': 'not a url', 'hestrum-anon-key': 'pub' })), null);
  assert.equal(readConfig(doc({ 'hestrum-supabase-url': 'https://p.supabase.co', 'hestrum-anon-key': 'pub', 'hestrum-signature-page': 'javascript:alert(1)' }))?.signaturePage, '../signature/');
  assert.equal(readConfig(doc({ 'hestrum-supabase-url': 'https://p.supabase.co', 'hestrum-anon-key': 'pub', 'hestrum-signature-page': '/signature/' }))?.signaturePage, '/signature/');
  const base = { 'hestrum-supabase-url': 'https://p.supabase.co/', 'hestrum-anon-key': 'pub' };
  assert.equal(readConfig(doc({ ...base, 'hestrum-share-page': '/s/' }))?.sharePage, '/s/');
  assert.equal(readConfig(doc({ ...base, 'hestrum-share-page': 'javascript:alert(1)' }))?.sharePage, '../share/');
  assert.equal(readConfig(doc({ ...base, 'hestrum-pdf-link-url': 'https://fn.example.ng/pdf-link' }))?.pdfLinkUrl, 'https://fn.example.ng/pdf-link');
  assert.equal(readConfig(doc({ ...base, 'hestrum-pdf-link-url': 'http://fn.example.ng/pdf-link' }))?.pdfLinkUrl, 'https://p.supabase.co/functions/v1/pdf-link', 'only https is accepted');
  assert.equal(readConfig(doc({ ...base, 'hestrum-pdf-link-url': 'javascript:alert(1)' }))?.pdfLinkUrl, 'https://p.supabase.co/functions/v1/pdf-link');
});

test('F6 quantity in thousandths and date-times in Lagos time; bad input is a dash', () => {
  const cases: Array<[unknown, string]> = [['2000', '2'], ['2500', '2.5'], ['1250', '1.25'], ['500', '0.5'], ['1', '0.001'], ['0', '0'], ['10000', '10'], ['1234567', '1234.567']];
  for (const [input, want] of cases) assert.equal(qty(input), want, String(input));
  for (const bad of [2000, null, undefined, '', '-5', '1.5', 'abc']) assert.equal(qty(bad), '\u2013', String(bad));
  assert.equal(shortDateTime('2026-12-05T10:30:00Z'), '05 Dec 2026, 11:30', 'Lagos is one hour ahead of UTC');
  assert.equal(shortDateTime('2026-12-05T23:30:00Z'), '06 Dec 2026, 00:30', 'the Lagos day, not the UTC day');
  for (const bad of [null, undefined, 5, '', 'soon']) assert.equal(shortDateTime(bad), '\u2013', String(bad));
});

test('F7 one document is opened at #/documents/<id>; the id must look exactly like a server id', () => {
  const id = '5b1f0a52-1c1e-4d6a-8f4b-0a1b2c3d4e01';
  assert.equal(parseRoute(`#/documents/${id}`), 'document');
  assert.equal(parseRoute(`#/documents/${id}?x=1`), 'document');
  assert.equal(documentIdFromHash(`#/documents/${id}`), id);
  for (const bad of ['#/documents/', '#/documents/123', `#/documents/${id.toUpperCase()}`, `#/documents/${id}/x`, `#/documents/${id}x`, '#/documents/../waybills', '#/waybills/' + id, '#/documents/%5Cx']) {
    assert.equal(parseRoute(bad), 'notfound', bad); assert.equal(documentIdFromHash(bad), null, bad);
  }
  assert.equal(documentIdFromHash('#/documents'), null);
  assert.equal(documentHref(id), `#/documents/${id}`);
  assert.equal(documentHref('d1'), '#/documents', 'a value that is not a server id never makes an address');
  assert.equal(documentHref('"><script>'), '#/documents');
});

const detailOk = () => ({
  id: '5b1f0a52-1c1e-4d6a-8f4b-0a1b2c3d4e01', doc_type: 'invoice', number: 'INV-2026-0001', status: 'issued', customer: { id: 'c1', name: 'Adaeze Okafor Ventures' },
  issue_date: '2026-12-01', due_date: '2026-12-15', valid_until: null, payment_terms_days: 14, po_reference: 'PO-77', notes: null, source_document_id: null, source_number: null,
  created_by_name: 'Sade Bello', issued_by_name: 'Ngozi Eze', void_reason: null, voided_at: null, vat: { enabled: true, rate_bp: 750 },
  lines: [{ sn: 1, description: 'Cement', qty_milli: '2500', unit_kobo: '1500000', line_total: '3750000' }],
  totals: { subtotal: '3750000', discount: '0', base: '3750000', vat: '281250', total: '4031250' },
  position: { settled: '0', balance: '4031250', state: 'unpaid', overdue: false },
  payments: [{ payment_id: 'p1', method: 'transfer', paid_on: '2026-12-05', status: 'confirmed', cash: '1000000', wht: '0', confirmed_at: '2026-12-05T10:30:00Z' }],
  applied: [{ invoice_id: 'i1', invoice_number: 'INV-2026-0001', cash: '1000000', wht: '0' }],
  timeline: [{ kind: 'customer_viewed', at: '2026-12-02T10:00:00Z', by_name: null, detail: null, count: 3, cash: null, wht: null }],
});

test('M8 parseDocDetail accepts the server shape (money stays text) and rejects a wrong shape instead of drawing half a page', () => {
  const d = parseDocDetail(detailOk());
  assert.ok(d);
  assert.deepEqual([d.docType, d.number, d.customer, d.vatEnabled, d.vatRateBp, d.termsDays], ['invoice', 'INV-2026-0001', 'Adaeze Okafor Ventures', true, 750, 14]);
  assert.deepEqual(d.lines, [{ sn: 1, description: 'Cement', qty: '2500', unit: '1500000', total: '3750000' }]);
  assert.equal(d.totals?.total, '4031250'); assert.equal(typeof d.totals?.total, 'string');
  assert.deepEqual(d.position, { settled: '0', balance: '4031250', state: 'unpaid', overdue: false });
  assert.equal(d.timeline[0]?.count, 3);
  const receipt = parseDocDetail({ ...detailOk(), doc_type: 'receipt', lines: [], totals: { subtotal: null, discount: null, base: null, vat: null, total: '1000000' }, position: null });
  assert.deepEqual(receipt?.totals, { subtotal: null, discount: null, base: null, vat: null, total: '1000000' });
  assert.equal(parseDocDetail({ ...detailOk(), totals: null, lines: [] })?.totals, null, 'a draft that cannot be priced');
});

test('M9 parseDocDetail refuses numbers where money should be text, missing parts, wrong types and unknown shapes', () => {
  const o = detailOk();
  const bads: unknown[] = [
    null, 'x', [], {}, { ...o, id: 5 }, { ...o, customer: null }, { ...o, vat: null }, { ...o, vat: { enabled: 'yes', rate_bp: 750 } }, { ...o, lines: 'none' }, { ...o, timeline: null },
    { ...o, totals: { ...o.totals, total: 4031250 } }, { ...o, totals: { ...o.totals, total: null } }, { ...o, totals: { ...o.totals, vat: 281250 } },
    { ...o, lines: [{ ...o.lines[0], line_total: 3750000 }] }, { ...o, lines: [{ ...o.lines[0], qty_milli: '2.5' }] }, { ...o, lines: [{ ...o.lines[0], description: null }] },
    { ...o, position: { ...o.position, balance: 4031250 } }, { ...o, position: { ...o.position, overdue: 'no' } },
    { ...o, payments: [{ ...o.payments[0], cash: 1000000 }] }, { ...o, applied: [{ ...o.applied[0], wht: 0 }] }, { ...o, timeline: [{ ...o.timeline[0], at: 5 }] }, { ...o, timeline: [{ ...o.timeline[0], count: -1 }] },
    { ...o, number: 5 }, { ...o, payment_terms_days: 'x' }, { ...o, payment_terms_days: -3 },
  ];
  for (const bad of bads) assert.equal(parseDocDetail(bad), null, JSON.stringify(bad)?.slice(0, 120));
});

const sess = (over: Partial<Session> = {}): Session => ({ userId: 'u', fullName: 'N', isOwner: false, roleName: 'Staff', mode: 'full', reason: 'ACTIVE', caps: [], ...over });
const dd = (status: string, number: string | null = 'INV-2026-0001') => ({ status, number, docType: 'invoice' });

test('K1 which action buttons show, by status, role, capability and access mode', () => {
  const owner = sess({ isOwner: true });
  assert.deepEqual(documentActions(owner, dd('draft', null)), ['approve']);
  assert.deepEqual(documentActions(owner, dd('pending_approval', null)), ['approve', 'return']);
  assert.deepEqual(documentActions(owner, dd('issued')), ['void', 'share', 'download']);
  assert.deepEqual(documentActions(owner, dd('accepted')), ['share', 'download']);
  assert.deepEqual(documentActions(owner, dd('void')), ['download']);
  const maker = sess({ caps: ['draft.create_own'] });
  assert.deepEqual(documentActions(maker, dd('draft', null)), ['submit']);
  assert.deepEqual(documentActions(maker, dd('pending_approval', null)), []);
  assert.deepEqual(documentActions(maker, dd('issued')), ['download']);
  const approver = sess({ caps: ['documents.approve_issue', 'documents.void', 'documents.share'] });
  assert.deepEqual(documentActions(approver, dd('pending_approval', null)), ['approve'], 'only the Owner returns a document');
  assert.deepEqual(documentActions(approver, dd('draft', null)), [], 'a non-Owner approves only what was submitted');
  assert.deepEqual(documentActions(approver, dd('issued')), ['void', 'share', 'download']);
  assert.deepEqual(documentActions(sess({ caps: ['documents.share'] }), dd('issued', null)), [], 'no number, no share and no PDF');
  for (const mode of ['read_only', 'blocked'] as const) {
    assert.deepEqual(documentActions(sess({ isOwner: true, mode }), dd('issued')), ['download'], mode);
    assert.deepEqual(documentActions(sess({ isOwner: true, mode }), dd('pending_approval', null)), [], mode);
  }
});

test('K2 the customer link: token after #, only 64 lower-case hex, page address checked, WhatsApp text encoded', () => {
  const t = 'ab'.repeat(32);
  assert.equal(shareUrl('../share/', 'https://app.example.ng/app/index.html', t), `https://app.example.ng/share/#${t}`);
  assert.equal(shareUrl('/s/', 'https://app.example.ng/app/?x=1#/documents', t), `https://app.example.ng/s/#${t}`);
  assert.equal(shareUrl('https://pay.example.ng/v/?a=1#old', 'https://app.example.ng/', t), `https://pay.example.ng/v/#${t}`);
  for (const bad of ['', 'AB'.repeat(32), 'ab'.repeat(31), 'ab'.repeat(33), `${t} `, 'zz'.repeat(32)]) assert.equal(shareUrl('../share/', 'https://a.test/', bad), null, bad);
  assert.equal(shareUrl('javascript:alert(1)', 'https://a.test/', t), null);
  assert.equal(whatsappShare('invoice INV-1', 'https://a.test/#x'), `https://wa.me/?text=${encodeURIComponent('Hello, here is your invoice INV-1 from us: https://a.test/#x')}`);
});

test('K3 link expiry from days: none, a future time, or a refusal', () => {
  const now = Date.UTC(2026, 11, 26, 10, 0, 0);
  assert.equal(expiryFromDays('0', now), null); assert.equal(expiryFromDays('', now), null);
  assert.equal(expiryFromDays('7', now), '2027-01-02T10:00:00.000Z');
  assert.equal(expiryFromDays('365', now), '2027-12-26T10:00:00.000Z');
  for (const bad of ['-1', '1.5', 'abc', '366', '1000', ' 7']) assert.equal(expiryFromDays(bad, now), undefined, bad);
});

test('K4 share answers are checked: the token must be 64 hex, links need every field', () => {
  const t = 'cd'.repeat(32);
  assert.deepEqual(parseShareCreated({ link_id: 'L', token: t, expires_at: null }), { linkId: 'L', token: t, expiresAt: null });
  for (const bad of [null, [], { link_id: 'L', token: 'short', expires_at: null }, { link_id: 'L', token: t.toUpperCase(), expires_at: null }, { token: t, expires_at: null }, { link_id: 'L', token: t, expires_at: 5 }]) assert.equal(parseShareCreated(bad), null);
  const row = { link_id: 'L', created_at: '2026-12-20T10:00:00Z', expires_at: null, revoked_at: null, state: 'active', view_count: 3, last_viewed_at: null };
  assert.deepEqual(parseShareLinks([row]), [{ linkId: 'L', createdAt: '2026-12-20T10:00:00Z', expiresAt: null, revokedAt: null, state: 'active', views: 3, lastViewedAt: null }]);
  assert.deepEqual(parseShareLinks([]), []);
  for (const bad of [{}, null, [{ ...row, state: 'weird' }], [{ ...row, view_count: -1 }], [{ ...row, created_at: undefined }], ['x']]) assert.equal(parseShareLinks(bad), null);
});

test('K5 action errors are plain words; a code with no words is shown, not hidden; offline and mfa are named', () => {
  assert.equal(actionError('error', 'NOT_YOUR_DRAFT'), 'Only the person who made this draft can submit it.');
  assert.equal(actionError('denied', 'CAPABILITY_DENIED'), 'You do not have permission to do this.');
  assert.equal(actionError('denied', null), 'You do not have permission to do this.');
  assert.equal(actionError('error', 'SOMETHING_NEW'), 'The server refused this (SOMETHING_NEW).');
  assert.equal(actionError('error', null), 'That did not work. Try again.');
  assert.match(actionError('offline', null), /offline/); assert.match(actionError('mfa', 'MFA_REQUIRED'), /authenticator code/); assert.match(actionError('blocked', 'ACCESS_READ_ONLY'), /subscription/);
});

test('K6 the PDF link call: sends the bearer and id, accepts only an https link, and names each refusal', async () => {
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const make = (status: number, body: unknown): typeof fetch => (async (url: RequestInfo | URL, init?: RequestInit) => { seen.push({ url: String(url), init: init ?? {} }); return new Response(JSON.stringify(body), { status }); }) as typeof fetch;
  const base = { url: 'https://p.supabase.co/functions/v1/pdf-link', anonKey: 'pub', token: 'tok', documentId: 'd1' };
  const ok = await requestPdfLink({ ...base, fetchFn: make(200, { url: 'https://f.test/a.pdf?t=1', filename: 'INV-1.pdf' }) });
  assert.deepEqual(ok, { ok: true, url: 'https://f.test/a.pdf?t=1', filename: 'INV-1.pdf' });
  assert.equal(seen[0]!.init.body, JSON.stringify({ kind: 'document', document_id: 'd1' }));
  assert.equal((seen[0]!.init.headers as Record<string, string>).Authorization, 'Bearer tok');
  assert.equal(seen[0]!.init.credentials, 'omit');
  assert.deepEqual(await requestPdfLink({ ...base, fetchFn: make(200, { url: 'https://f.test/a.pdf', filename: '../evil' }) }), { ok: true, url: 'https://f.test/a.pdf', filename: 'document.pdf' });
  for (const bad of [{ url: 'http://f.test/a.pdf' }, { url: 'javascript:alert(1)' }, { url: 5 }, {}, null]) assert.deepEqual(await requestPdfLink({ ...base, fetchFn: make(200, bad) }), { ok: false, kind: 'error' });
  const kinds: Array<[number, string]> = [[401, 'signin'], [403, 'denied'], [404, 'missing'], [409, 'not_ready'], [502, 'error'], [500, 'error']];
  for (const [status, kind] of kinds) assert.deepEqual(await requestPdfLink({ ...base, fetchFn: make(status, { error: 'x' }) }), { ok: false, kind }, String(status));
  const down = (async () => { throw new TypeError('network'); }) as unknown as typeof fetch;
  assert.deepEqual(await requestPdfLink({ ...base, fetchFn: down }), { ok: false, kind: 'error' });
});

test('K7 naira typed by a person becomes whole kobo exactly, and anything odd is refused', () => {
  const ok: Array<[string, string]> = [['1500', '150000'], ['1,500.5', '150050'], ['0.5', '50'], ['\u20A6 2,000', '200000'], ['0', '0'], ['0.05', '5'], ['  12  ', '1200'], ['10000000000', '1000000000000'], ['1,000,000.99', '100000099']];
  for (const [text, want] of ok) assert.equal(nairaToKobo(text), want, text);
  for (const bad of ['', ' ', '-5', '+5', '1e3', '1.234', 'abc', '1.', '.5', '10000000000.01', '99999999999999', '1 000', '\u0661\u0662', '1,5,0', '1,50', '12,34,567', ',500', '500,', '1,0000', 'NaN', '0x10']) assert.equal(nairaToKobo(bad), null, bad);
});

test('K8 kobo back to input text, and the leftover to place is signed', () => {
  for (const [kobo, want] of [['150050', '1500.50'], ['150000', '1500'], ['5', '0.05'], ['50', '0.50'], ['0', '0'], ['100', '1'], ['123456789', '1234567.89'], ['x', ''], ['-5', '']] as const) assert.equal(koboToInput(kobo), want, kobo);
  assert.equal(leftToPlace('1000', [{ invoiceId: 'a', cash: '400', wht: '0' }, { invoiceId: 'b', cash: '600', wht: '50' }]), '0');
  assert.equal(leftToPlace('1000', [{ invoiceId: 'a', cash: '1200', wht: '0' }]), '-200');
  assert.equal(leftToPlace('1000', []), '1000');
});

test('K9 spreading a payment over invoices: oldest first, never above a balance, the remainder is reported, no floating point', () => {
  const inv = [{ invoiceId: 'a', balance: '300' }, { invoiceId: 'b', balance: '500' }, { invoiceId: 'c', balance: '200' }];
  assert.deepEqual(spread('600', inv), { rows: [{ invoiceId: 'a', cash: '300', wht: '0' }, { invoiceId: 'b', cash: '300', wht: '0' }], left: '0' });
  assert.deepEqual(spread('1200', inv).left, '200'); assert.equal(spread('1200', inv).rows.length, 3);
  assert.deepEqual(spread('0', inv), { rows: [], left: '0' });
  assert.deepEqual(spread('100', [{ invoiceId: 'z', balance: '0' }, { invoiceId: 'a', balance: '300' }]), { rows: [{ invoiceId: 'a', cash: '100', wht: '0' }], left: '0' });
  assert.deepEqual(spread('100', []), { rows: [], left: '100' });
  const big = spread('1000000000000', [{ invoiceId: 'a', balance: '999999999999999' }]);
  assert.deepEqual(big, { rows: [{ invoiceId: 'a', cash: '1000000000000', wht: '0' }], left: '0' }, 'amounts above 2^53 stay exact');
  assert.equal(spread('9007199254740993', [{ invoiceId: 'a', balance: '9007199254740993' }]).rows[0]!.cash, '9007199254740993');
});

test('K10 allocation check: every rule the server enforces is caught first', () => {
  const inv = [{ invoiceId: 'a', balance: '300' }, { invoiceId: 'b', balance: '500' }];
  const row = (invoiceId: string, cash: string, wht = '0') => ({ invoiceId, cash, wht });
  assert.equal(checkAllocation('600', [row('a', '300'), row('b', '300')], inv), null);
  assert.equal(checkAllocation('250', [row('a', '250', '50')], inv), null, 'tax withheld counts against the balance but is not part of the cash');
  assert.equal(checkAllocation('600', [], inv), 'EMPTY');
  assert.equal(checkAllocation('600', [row('a', '300'), row('a', '300')], inv), 'DUPLICATE');
  assert.equal(checkAllocation('600', [row('q', '600')], inv), 'UNKNOWN_INVOICE');
  assert.equal(checkAllocation('600', [row('a', '0'), row('b', '600')], inv), 'ZERO_ROW');
  assert.equal(checkAllocation('301', [row('a', '301')], inv), 'OVER_BALANCE');
  assert.equal(checkAllocation('300', [row('a', '300', '1')], inv), 'OVER_BALANCE', 'cash plus tax may not pass the balance');
  assert.equal(checkAllocation('600', [row('a', '300'), row('b', '200')], inv), 'SUM_SHORT');
  assert.equal(checkAllocation('500', [row('a', '300'), row('b', '300')], inv), 'SUM_OVER');
  for (const code of ['EMPTY', 'DUPLICATE', 'UNKNOWN_INVOICE', 'ZERO_ROW', 'OVER_BALANCE', 'SUM_SHORT', 'SUM_OVER'] as const) assert.ok(ALLOCATION_WORDS[code].length > 10, code);
});

test('K11 payment answers from the server are checked before the app uses them', () => {
  const id = '99999999-9999-4999-8999-999999999991';
  const row = { payment_id: id, customer: { id: 'c1', name: 'Adaeze' }, amount: '100050', method: 'transfer', paid_on: '2026-12-20', reference: null, recorded_by_name: 'Tunde', recorded_at: '2026-12-21T09:00:00Z', mine: false };
  assert.deepEqual(parsePendingPayments({ total: 1, limit: 20, offset: 0, items: [row] })?.items[0], { paymentId: id, customerId: 'c1', customer: 'Adaeze', amount: '100050', method: 'transfer', paidOn: '2026-12-20', reference: null, recordedBy: 'Tunde', recordedAt: '2026-12-21T09:00:00Z', mine: false });
  for (const bad of [{ ...row, amount: 100050 }, { ...row, amount: '-5' }, { ...row, mine: 'no' }, { ...row, customer: null }, { ...row, paid_on: undefined }, { ...row, reference: 5 }]) assert.equal(parsePendingPayments({ total: 1, limit: 20, offset: 0, items: [bad] }), null);
  assert.equal(parsePendingPayments({ total: 0, limit: 20, offset: 0, items: [] })?.items.length, 0);
  const inv = { invoice_id: id, number: 'INV-1', issue_date: '2026-12-01', due_date: null, total: '500', balance: '300', overdue: false };
  assert.deepEqual(parseOpenInvoices([inv]), [{ invoiceId: id, number: 'INV-1', issueDate: '2026-12-01', dueDate: null, total: '500', balance: '300', overdue: false }]);
  assert.deepEqual(parseOpenInvoices([]), []);
  for (const bad of [null, {}, [{ ...inv, balance: 300 }], [{ ...inv, balance: '-1' }], [{ ...inv, overdue: 'x' }], [{ ...inv, invoice_id: undefined }], ['x']]) assert.equal(parseOpenInvoices(bad), null);
  const hexId = 'abcdef12-3456-4789-8abc-def012345678';
  assert.equal(parsePaymentId(id), id); for (const bad of [null, 5, 'nope', hexId.toUpperCase(), `${id} `]) assert.equal(parsePaymentId(bad), null);
  assert.deepEqual(parseConfirmed({ payment_id: id, receipt_id: id, receipt_number: 'RCP-2026-0001', already_confirmed: true }), { paymentId: id, receiptId: id, receiptNumber: 'RCP-2026-0001', already: true });
  for (const bad of [null, {}, { payment_id: id, receipt_id: id, receipt_number: 5, already_confirmed: false }, { payment_id: id, receipt_id: id, receipt_number: 'R', already_confirmed: 'no' }]) assert.equal(parseConfirmed(bad), null);
});

test('K12 customer search rows keep only the name and phone, and bad rows are refused', () => {
  const row = { id: 'c1', name: 'Adaeze', billing_address: 'x', contact_person: null, phone: '0803', email: null };
  assert.deepEqual(parseCustomerHits([row]), [{ id: 'c1', name: 'Adaeze', phone: '0803' }]);
  assert.deepEqual(parseCustomerHits([{ ...row, phone: null }]), [{ id: 'c1', name: 'Adaeze', phone: null }]);
  assert.deepEqual(parseCustomerHits([]), []);
  for (const bad of [null, {}, [{ ...row, id: 5 }], [{ ...row, name: null }], [{ ...row, phone: 803 }], ['x']]) assert.equal(parseCustomerHits(bad), null);
});

const CID = '6c000000-0000-4000-8000-000000000001';

test('K13 phone numbers: three Nigerian forms become +234, anything else is refused, never guessed', () => {
  for (const good of ['0803 111 2222', '08031112222', '0803-111-2222', '(0803) 111.2222', '2348031112222', '+234 803 111 2222', ' +2348031112222 ']) assert.equal(ngPhone(good), '+2348031112222', good);
  for (const bad of ['', '12345', '0803111222', '080311122223', '+2358031112222', '+44 7700 900123', 'abc', '0803 111 222a']) assert.equal(ngPhone(bad), null, bad);
  assert.equal(telHref('+2348031112222'), 'tel:+2348031112222');
  for (const bad of [null, '08031112222', 'tel:1', '+2348031112222;rm']) assert.equal(telHref(bad), null);
  assert.equal(whatsappTo('+2348031112222', 'Hi & bye'), 'https://wa.me/2348031112222?text=Hi%20%26%20bye');
  for (const bad of [null, '08031112222', '+23480311122']) assert.equal(whatsappTo(bad, 'x'), null);
});

test('K14 the customer form: the first mistake is named in words; blank optional fields go to the server as nothing', () => {
  const ok = { ...EMPTY_FIELDS, name: ' Adaeze Okafor ', address: ' 45 Sample Street ' };
  assert.equal(fieldsProblem(ok), null);
  assert.equal(fieldsProblem({ ...ok, name: '   ' }), 'Write the customer\u2019s name.');
  assert.equal(fieldsProblem({ ...ok, address: '' }), 'Write the billing address. It is printed on every invoice.');
  assert.equal(fieldsProblem({ ...ok, name: 'x'.repeat(201) }), 'The name is too long.');
  assert.ok(fieldsProblem({ ...ok, phone: '123' })?.startsWith('The phone number is not valid.'));
  assert.equal(fieldsProblem({ ...ok, phone: '0803 111 2222' }), null);
  assert.equal(fieldsProblem({ ...ok, email: 'no-at-sign' }), 'The email address does not look right.');
  assert.equal(fieldsProblem({ ...ok, email: 'ada@example.ng' }), null);
  assert.deepEqual(fieldsToArgs(ok), { p_name: 'Adaeze Okafor', p_billing_address: '45 Sample Street', p_contact_person: null, p_phone: null, p_email: null, p_notes: null });
  assert.deepEqual(fieldsToArgs({ ...ok, contact: ' Mrs O ', phone: '08031112222', email: ' a@b.ng ', notes: ' n ' }), { p_name: 'Adaeze Okafor', p_billing_address: '45 Sample Street', p_contact_person: 'Mrs O', p_phone: '08031112222', p_email: 'a@b.ng', p_notes: 'n' });
});

test('K15 the same customer twice: same name in any case and spacing, or the same phone number written differently; different people are not matched', () => {
  const a = { name: 'Adaeze Okafor Ventures', phone: '+2348031112222' };
  assert.equal(sameCustomer(a, { name: '  adaeze   OKAFOR ventures', phone: null }), true);
  assert.equal(sameCustomer({ name: 'Other Name', phone: '0803 111 2222' }, a), true);
  assert.equal(sameCustomer({ name: 'Other Name', phone: null }, { name: 'Another', phone: null }), false);
  assert.equal(sameCustomer({ name: 'Adaeze Okafor', phone: null }, a), false, 'a part of a name is not the same name');
  assert.equal(sameCustomer({ name: 'A', phone: 'junk' }, { name: 'B', phone: 'junk' }), false, 'two unreadable phones are not the same phone');
});

test('K16 the reminder: only what is overdue, the server total, a few lines at most, and nothing at all when nobody is late', () => {
  const inv = (n: string, balance: string, overdue: boolean, due = '2026-12-19') => ({ invoiceId: `i${n}`, number: `INV-${n}`, dueDate: due, balance, daysOver: overdue ? 10 : 0, overdue });
  const one = reminderText({ name: 'Adaeze Okafor Ventures', contact: null, overdueTotal: '400000', invoices: [inv('1', '400000', true), inv('2', '300000', false, '2027-01-03')] });
  assert.equal(one, [
    'Hello Adaeze Okafor Ventures,', '', 'This is a friendly reminder that this invoice is overdue:', '- INV-1: ₦4,000.00, due 19 Dec 2026', '',
    'Total overdue: ₦4,000.00.',
    'Please let us know when we can expect payment. If you have already paid, please send us the transfer details so we can match it. Thank you.',
  ].join('\n'));
  const many = reminderText({ name: 'N', contact: ' Mr B ', overdueTotal: '1200000', invoices: Array.from({ length: 12 }, (_, i) => inv(String(i + 1), '100000', true)) }) ?? '';
  assert.ok(many.startsWith('Hello Mr B,') && many.includes('these invoices are overdue') && many.includes('- and 2 more') && many.includes('Total overdue: ₦12,000.00.'));
  assert.equal(many.split('\n').filter((l) => l.startsWith('- INV-')).length, 10);
  assert.equal(reminderText({ name: 'N', contact: null, overdueTotal: '0', invoices: [inv('1', '100', false)] }), null);
  assert.equal(reminderText({ name: 'N', contact: null, overdueTotal: '300000', invoices: [inv('1', '300000', false)] }), null, 'not late, not nagged');
  assert.equal(reminderText({ name: 'N', contact: null, overdueTotal: 'abc', invoices: [inv('1', '100', true)] }), null, 'a total that is not money is never written into a message');
});

test('K17 customer addresses: only a server id opens a customer; anything else is page not found', () => {
  assert.equal(parseRoute('#/customers'), 'customers');
  assert.equal(parseRoute(`#/customers/${CID}`), 'customer');
  for (const bad of ['#/customers/', '#/customers/abc', `#/customers/${CID}/x`, `#/customers/${CID.toUpperCase()}`]) assert.equal(parseRoute(bad), 'notfound', bad);
  assert.equal(customerIdFromHash(`#/customers/${CID}`), CID);
  assert.equal(customerIdFromHash('#/customers/abc'), null);
  assert.equal(customerHref(CID), `#/customers/${CID}`);
  assert.equal(customerHref('x'), '#/customers');
  assert.equal(hrefFor('customers'), '#/customers');
});

test('K18 the Customers menu needs customers.manage, and customer errors are worded for the customer record', () => {
  assert.equal(NAV.find((n) => n.route === 'customers')?.needs, 'customers.manage');
  assert.equal(visibleNav(session({ caps: ['customers.manage'] })).some((n) => n.route === 'customers'), true);
  assert.equal(visibleNav(session({ caps: ['reports.view'] })).some((n) => n.route === 'customers'), false, 'seeing reports is not managing customers');
  assert.equal(customerError('error', 'ADDRESS_REQUIRED'), 'Write the billing address. It is printed on every invoice.');
  assert.equal(actionError('error', 'ADDRESS_REQUIRED'), 'The business address in Settings is not complete.', 'the document wording is unchanged');
  assert.ok(customerError('error', 'PHONE_INVALID').startsWith('The phone number is not valid.'));
  assert.equal(customerError('offline', null), actionError('offline', null));
  assert.equal(customerError('denied', 'CAPABILITY_DENIED'), 'You do not have permission to do this.');
  assert.equal(customerError('error', 'CUSTOMER_NOT_FOUND'), 'The customer could not be found.');
});

test('K19 customer answers from the server are checked: money must be whole kobo text, a missing balance stays null (never zero), bad rows are refused', () => {
  const row = { id: CID, name: 'Adaeze', phone: '+2348031112222', email: null, contact_person: null, open_invoices: 2, owed: '700000', overdue: '400000' };
  assert.deepEqual(parseCustomerPage({ total: 1, limit: 20, offset: 0, items: [row] })?.items[0], { id: CID, name: 'Adaeze', phone: '+2348031112222', email: null, contactPerson: null, openInvoices: 2, owed: '700000', overdue: '400000' });
  for (const bad of [{ ...row, owed: 700000 }, { ...row, owed: '-5' }, { ...row, overdue: null }, { ...row, open_invoices: 'x' }, { ...row, name: null }, { ...row, phone: 5 }]) assert.equal(parseCustomerPage({ total: 1, limit: 20, offset: 0, items: [bad] }), null);
  const cust = { id: CID, name: 'Adaeze', billing_address: '45 Sample Street', contact_person: null, phone: null, email: null, notes: null };
  const inv = { invoice_id: CID, number: 'INV-1', due_date: null, balance: '300', days_over: 0, overdue: false };
  const full = parseCustomerOverview({ customer: cust, balance: { owed: '300', overdue: '0', open_invoices: 1, invoices: [inv] } });
  assert.deepEqual(full?.balance, { owed: '300', overdue: '0', openInvoices: 1, invoices: [{ invoiceId: CID, number: 'INV-1', dueDate: null, balance: '300', daysOver: 0, overdue: false }] });
  assert.equal(parseCustomerOverview({ customer: cust, balance: null })?.balance, null);
  assert.equal(parseCustomerOverview({ customer: cust }), null, 'a missing balance field is not the same as a hidden one');
  assert.equal(parseCustomerOverview({ customer: { ...cust, billing_address: null }, balance: null }), null);
  for (const bad of [{ owed: '300', overdue: '0', open_invoices: 1, invoices: [{ ...inv, balance: 300 }] }, { owed: '-1', overdue: '0', open_invoices: 0, invoices: [] }, { owed: '1', overdue: '0', open_invoices: 0, invoices: [{ ...inv, overdue: 'x' }] }, { owed: '1', overdue: '0', open_invoices: 0 }]) assert.equal(parseCustomerOverview({ customer: cust, balance: bad }), null);
  assert.equal(parseCustomerId(CID), CID); assert.equal(parseCustomerId('x'), null); assert.equal(parseCustomerId(null), null);
});

test('K20 file problems are explained in words, with the line and the columns, and every refusal the reader can give has a sentence', () => {
  const cases: Array<[Parameters<typeof csvProblem>[0], string]> = [
    [{ ok: false, error: 'EMPTY_FILE' }, 'The file is empty.'],
    [{ ok: false, error: 'NOT_TEXT' }, 'The file could not be read as text. Save it as a CSV file and choose it again.'],
    [{ ok: false, error: 'FILE_TOO_LARGE' }, 'The file is too large. The limit is 2 million characters.'],
    [{ ok: false, error: 'TOO_MANY_ROWS' }, 'The file has more than 1,000 customers. Split it into smaller files and import them one at a time.'],
    [{ ok: false, error: 'NO_DATA_ROWS' }, 'The file has a header row but no customers under it.'],
    [{ ok: false, error: 'UNTERMINATED_QUOTE', line: 7 }, 'A quotation mark that opens on line 7 is never closed. Nothing was read, so nothing can be shifted into the wrong column.'],
    [{ ok: false, error: 'HEADER_MISSING', line: 1, columns: ['name', 'billing_address'] }, 'The first row must name these columns: name and billing address. Add them and choose the file again.'],
    [{ ok: false, error: 'HEADER_DUPLICATE', line: 1, columns: ['phone'] }, 'The first row names the same column twice: phone. Keep one of them.'],
    [{ ok: false, error: 'RAGGED_ROW', line: 4 }, 'Line 4 has more values than the first row has columns. Look for a comma inside a name or address that is not in quotation marks.'],
  ];
  for (const [f, words] of cases) assert.equal(csvProblem(f), words);
  // The real reader gives exactly these refusals for these files.
  assert.deepEqual(parseCustomerCsv('name,phone\nA,1'), { ok: false, error: 'HEADER_MISSING', line: 1, columns: ['billing_address'] });
  assert.equal(parseCustomerCsv('name,billing_address\nA,"x')['error' as never], 'UNTERMINATED_QUOTE');
});

test('K21 row reasons: every server code has words, a repeated phone number names the line of the FILE, an unknown code is shown, not hidden', () => {
  const lineOf = (n: number) => n + 10;
  assert.equal(rowReason('NAME_REQUIRED', lineOf), 'The name is missing.');
  assert.equal(rowReason('ADDRESS_REQUIRED', lineOf), 'The billing address is missing.');
  assert.equal(rowReason('PHONE_INVALID', lineOf), 'The phone number is not a Nigerian number.');
  assert.equal(rowReason('CONTROL_CHARACTER', lineOf), 'A value contains a hidden control character.');
  assert.equal(rowReason('SAME_AS_ROW_3', lineOf), 'The same phone number as line 13 of your file.');
  assert.equal(rowReason('SOMETHING_NEW', lineOf), 'Not accepted (SOMETHING_NEW).');
});

test('K22 the problem report: lines of the file (not row numbers), the written values, plain reasons, and nothing a spreadsheet could run', () => {
  const preview = { total: 4, ok: 1, duplicateExisting: 1, duplicateInFile: 1, invalid: 1, noPhone: 0, hash: 'a'.repeat(64), rows: [
    { row: 1, verdict: 'ok' as const, codes: [], warnings: [] },
    { row: 2, verdict: 'invalid' as const, codes: ['NAME_REQUIRED', 'PHONE_INVALID'], warnings: [] },
    { row: 3, verdict: 'duplicate_existing' as const, codes: [], warnings: [] },
    { row: 4, verdict: 'duplicate_in_file' as const, codes: ['SAME_AS_ROW_1'], warnings: [] }] };
  const rows = [
    { name: 'A', billing_address: 'x', contact_person: null, phone: '0803', email: null, notes: null },
    { name: null, billing_address: 'x', contact_person: null, phone: '12', email: null, notes: null },
    { name: '@SUM(A1)', billing_address: 'x', contact_person: null, phone: '0803', email: null, notes: null },
    { name: 'Say "hi", ok', billing_address: 'x', contact_person: null, phone: '0803', email: null, notes: null }];
  const lines = [2, 4, 5, 9];
  const items = problemLines(preview, rows, lines);
  assert.deepEqual(items.map((i) => i.line), [4, 5, 9]);
  assert.deepEqual(items.map((i) => i.reason), ['The name is missing. The phone number is not a Nigerian number.', 'A customer with this phone number is already saved.', 'The same phone number as line 2 of your file.']);
  assert.deepEqual(items.map((i) => i.name), ['', '@SUM(A1)', 'Say "hi", ok']);
  assert.equal(errorReportCsv(items), '\uFEFF' + [
    '"Line in your file","Name","Phone","Result","Reason"',
    '"4","","12","Has a problem","The name is missing. The phone number is not a Nigerian number."',
    `"5","'@SUM(A1)","0803","Already a customer with this phone number","A customer with this phone number is already saved."`,
    '"9","Say ""hi"", ok","0803","Repeated in this file","The same phone number as line 2 of your file."', ''].join('\r\n'));
  for (const v of ['=1+1', '+1', '-1', '@x', '\tx', '\rx']) assert.equal(neutraliseCell(v), `'${v}`, JSON.stringify(v));
  for (const v of ['Ada', '1 + 1', 'a=b', '']) assert.equal(neutraliseCell(v), v);
  assert.equal(errorReportCsv([]), '\uFEFF"Line in your file","Name","Phone","Result","Reason"\r\n');
  assert.deepEqual(problemLines({ ...preview, rows: [preview.rows[0]!] }, rows, lines), []);
});

test('K23 source names and import errors: control characters never travel, long names are cut, each server refusal tells the person what to do', () => {
  assert.equal(sourceName('customers.csv'), 'customers.csv');
  assert.equal(sourceName(' a\nb\u0000c.csv '), 'abc.csv');
  assert.equal(sourceName('\n\t'), null);
  assert.equal(sourceName('x'.repeat(300))?.length, 200);
  assert.ok(importError('error', 'IMPORT_CHANGED').startsWith('The customers changed since the preview was made'));
  assert.ok(importError('error', 'REVERSAL_BLOCKED').startsWith('Some of these customers already have an invoice or a payment'));
  assert.ok(importError('mfa', 'MFA_REQUIRED').includes('authenticator code'));
  assert.equal(importError('offline', null), actionError('offline', null));
  assert.equal(importError('denied', 'CAPABILITY_DENIED'), 'You do not have permission to do this.');
  assert.equal(importError('error', 'SURPRISE_CODE'), 'The server refused this (SURPRISE_CODE).');
});

test('K24 import answers from the server are checked: counts must add up, every row once and in order, a hash must look like a hash', () => {
  const row = (n: number, verdict: string, codes: string[] = [], warnings: string[] = []) => ({ row: n, verdict, codes, warnings, normalized: null });
  const good = { total: 3, ok: 1, duplicate_existing: 1, duplicate_in_file: 0, invalid: 1, hash: 'b'.repeat(64), rows: [row(1, 'ok', [], ['NO_PHONE']), row(2, 'duplicate_existing'), row(3, 'invalid', ['NAME_REQUIRED'])] };
  const p = parseImportPreview(good);
  assert.deepEqual([p?.total, p?.ok, p?.duplicateExisting, p?.invalid, p?.noPhone, p?.rows.length], [3, 1, 1, 1, 1, 3]);
  for (const bad of [
    { ...good, ok: 2 }, { ...good, total: 4 }, { ...good, hash: 'xyz' }, { ...good, rows: good.rows.slice(0, 2) },
    { ...good, rows: [good.rows[1], good.rows[0], good.rows[2]] }, { ...good, rows: [row(1, 'maybe'), row(2, 'duplicate_existing'), row(3, 'invalid')] },
    { ...good, rows: [row(1, 'ok'), row(2, 'ok'), row(3, 'invalid')] }, { ...good, total: 0, ok: 0, duplicate_existing: 0, invalid: 0, rows: [] }, null, 'x',
  ]) assert.equal(parseImportPreview(bad), null, JSON.stringify(bad).slice(0, 60));
  assert.deepEqual(parseImportCommitted({ batch_id: CID, imported: 2, skipped: 3 }), { batchId: CID, imported: 2, skipped: 3 });
  for (const bad of [{ batch_id: CID, imported: 0, skipped: 3 }, { batch_id: 5, imported: 2, skipped: 0 }, { imported: 2, skipped: 0 }, null]) assert.equal(parseImportCommitted(bad), null);
  assert.deepEqual(parseImportReversed({ batch_id: CID, deleted: 4 }), { batchId: CID, deleted: 4 });
  assert.equal(parseImportReversed({ batch_id: CID }), null);
  const b = { id: CID, source_name: null, created_at: '2026-12-20T09:30:00Z', row_count: 5, imported_count: 2, skipped: [{}, {}], status: 'committed', reversed_at: null, reverse_reason: null };
  assert.deepEqual(parseImportBatches([b])?.[0], { id: CID, sourceName: null, createdAt: '2026-12-20T09:30:00Z', rowCount: 5, importedCount: 2, skippedCount: 2, status: 'committed', reversedAt: null, reverseReason: null });
  assert.deepEqual(parseImportBatches([]), []);
  for (const bad of [{ ...b, status: 'gone' }, { ...b, skipped: 'x' }, { ...b, row_count: 'x' }, { ...b, id: null }]) assert.equal(parseImportBatches([bad]), null);
  assert.equal(parseImportBatches({}), null);
});

test('K25 the code step: only six digits pass; every outcome has words, and only success has none', () => {
  for (const ok of ['123456', '000000']) assert.equal(isSixDigits(ok), true);
  for (const bad of ['', '12345', '1234567', '12345a', ' 12345', '12 456', '١٢٣٤٥٦', '123456\n']) assert.equal(isSixDigits(bad), false, JSON.stringify(bad));
  assert.equal(codeMessage('ok'), null);
  for (const o of ['bad_code', 'offline', 'no_factor', 'error'] as const) assert.ok((codeMessage(o) ?? '').length > 10, o);
  assert.match(codeMessage('bad_code') ?? '', /not right/);
  assert.match(codeMessage('offline') ?? '', /offline/);
});
