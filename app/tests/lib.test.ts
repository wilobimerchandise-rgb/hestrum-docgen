// Node tests for the staff app's rules layer: money and date text, routes, who sees what, how server answers are checked, and how failures are classified.
// Expected values are literals written here, never taken from the code under test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { naira, shortDate, daysBetween, lagosDay, plural } from '../src/lib/fmt.ts';
import { parseRoute, hrefFor } from '../src/lib/route.ts';
import { NAV, allowed, can, canWrite, visibleNav } from '../src/lib/caps.ts';
import { parseSession, parseBanner, parseDashboard, parseDocPage, parseWaybillPage, parseAttention, parseAlerts } from '../src/lib/model.ts';
import type { Session } from '../src/lib/model.ts';
import { classify, createRpc } from '../src/lib/rpc.ts';
import { describeAttention, humanise, label, STATUS } from '../src/lib/words.ts';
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
  assert.deepEqual(visibleNav(owner).map((n) => n.route), ['home', 'documents', 'waybills', 'attention', 'alerts', 'settings']);
  assert.deepEqual(visibleNav(session()).map((n) => n.route), ['home', 'documents', 'waybills', 'attention']);
  assert.deepEqual(visibleNav(session({ caps: ['settings.manage'] })).map((n) => n.route), ['home', 'documents', 'waybills', 'attention', 'settings'], 'a capability, not the title, opens Settings');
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
  assert.deepEqual(readConfig(doc({ 'hestrum-supabase-url': 'https://p.supabase.co', 'hestrum-anon-key': 'pub' })), { supabaseUrl: 'https://p.supabase.co', anonKey: 'pub', signaturePage: '../signature/' });
  assert.equal(readConfig(doc({ 'hestrum-supabase-url': 'https://p.supabase.co', 'hestrum-anon-key': '' })), null);
  assert.equal(readConfig(doc({ 'hestrum-supabase-url': 'not a url', 'hestrum-anon-key': 'pub' })), null);
  assert.equal(readConfig(doc({ 'hestrum-supabase-url': 'https://p.supabase.co', 'hestrum-anon-key': 'pub', 'hestrum-signature-page': 'javascript:alert(1)' }))?.signaturePage, '../signature/');
  assert.equal(readConfig(doc({ 'hestrum-supabase-url': 'https://p.supabase.co', 'hestrum-anon-key': 'pub', 'hestrum-signature-page': '/signature/' }))?.signaturePage, '/signature/');
});
