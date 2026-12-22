// Node tests for the Signature and Stamp screen's rules: the fixed texts, the sign-in steps, and every way the database or the upload function can answer.
// Nothing here uses the real network: a fake fetch answers, and the tests look at exactly what was sent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { QUALITY_MESSAGE, OFFLINE_MESSAGE, failureText, worthSending, pollDelayMs, fitText, sampleDate, sameProjectUrl, MAX_FILE_BYTES } from './logic.js';
import { createAuth } from './auth.js';
import { createApi } from './api.js';

const PROJECT = 'https://proj.supabase.co';
const FN = `${PROJECT}/functions/v1/signature-upload`;
const KEY = 'public-anon-key-for-tests';
const TICKET = '11111111-1111-4111-8111-111111111111';
const FACTOR = '22222222-2222-4222-8222-222222222222';
const CHALLENGE = '33333333-3333-4333-8333-333333333333';
const TOKEN = 'a'.repeat(40);

type Call = { url: string; method: string; headers: Record<string, string>; body: string | null };
function fake(answers: Array<{ status?: number; body?: unknown } | 'throw'>) {
  const calls: Call[] = [];
  let i = 0;
  const fetchFn = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), method: String(init.method), headers: init.headers as Record<string, string>, body: typeof init.body === 'string' ? init.body : init.body ? '[blob]' : null });
    const a = answers[Math.min(i++, answers.length - 1)];
    if (a === 'throw') throw new TypeError('network');
    const status = a.status ?? 200;
    return new Response(a.body === undefined ? '' : JSON.stringify(a.body), { status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  return { fetchFn, calls };
}
const auth = (token: string | null = TOKEN) => ({ accessToken: async () => token });

test('L1 the quality message and the offline message are exactly the playbook words', () => {
  assert.equal(QUALITY_MESSAGE, 'Signature not clear, please retake on plain white paper with black pen.');
  assert.equal(OFFLINE_MESSAGE, 'Connect to internet to change signature.');
  assert.equal(failureText('rejected'), QUALITY_MESSAGE);
  assert.equal(failureText('offline'), OFFLINE_MESSAGE);
  assert.equal(failureText('cancelled'), '');
});

test('L2 worthSending: empty, huge, wrong type and odd sizes are refused; png and jpeg pass', () => {
  assert.equal(worthSending({ size: 1000, type: 'image/png' }), true);
  assert.equal(worthSending({ size: 1000, type: 'image/jpeg' }), true);
  assert.equal(worthSending({ size: 0, type: 'image/png' }), false);
  assert.equal(worthSending({ size: MAX_FILE_BYTES, type: 'image/png' }), true);
  assert.equal(worthSending({ size: MAX_FILE_BYTES + 1, type: 'image/png' }), false);
  assert.equal(worthSending({ size: 1000, type: 'image/gif' }), false);
  assert.equal(worthSending({ size: 1000, type: 'application/pdf' }), false);
  assert.equal(worthSending({ size: Number.NaN, type: 'image/png' }), false);
  assert.equal(worthSending({ size: -5, type: 'image/png' }), false);
});

test('L3 pollDelayMs grows and never passes four seconds; sampleDate is zero padded', () => {
  assert.equal(pollDelayMs(0), 700);
  assert.ok(pollDelayMs(1) > pollDelayMs(0));
  assert.equal(pollDelayMs(1000), 4000);
  assert.equal(pollDelayMs(-3), 700);
  assert.equal(sampleDate(new Date(2026, 0, 5)), '05 January 2026');
  assert.equal(sampleDate(new Date(2026, 11, 31)), '31 December 2026');
});

test('L4 fitText: fits (one or two rows), does not fit with the database reason, and nonsense', () => {
  assert.deepEqual(fitText({ ok: true, name: 'A', size_pt: 11, rows: ['A'] }), { ok: true, text: 'This name fits the stamp on one row at 11 pt.' });
  assert.equal(fitText({ ok: true, name: 'A B', size_pt: 9, rows: ['A', 'B'] }).text, 'This name fits the stamp on two rows at 9 pt.');
  assert.deepEqual(fitText({ ok: false, code: 'TOO_LONG', reason: 'Too long for the stamp.' }), { ok: false, text: 'Too long for the stamp.' });
  assert.equal(fitText({ ok: false }).ok, false);
  assert.equal(fitText(null).ok, false);
  assert.equal(fitText('x').ok, false);
});

test('L5 sameProjectUrl accepts only the project origin over https (or local http for tests)', () => {
  assert.ok(sameProjectUrl(`${PROJECT}/storage/v1/object/upload/sign/b/p?token=t`, PROJECT));
  assert.equal(sameProjectUrl('https://evil.example/x', PROJECT), null);
  assert.equal(sameProjectUrl(`http://proj.supabase.co/x`, PROJECT), null);
  assert.equal(sameProjectUrl('javascript:alert(1)', PROJECT), null);
  assert.equal(sameProjectUrl('not a url', PROJECT), null);
  assert.ok(sameProjectUrl('http://127.0.0.1:5000/x', 'http://127.0.0.1:5000'));
  assert.equal(sameProjectUrl('http://127.0.0.1:5001/x', 'http://127.0.0.1:5000'), null);
});

const session = (extra: Record<string, unknown> = {}) => ({ access_token: TOKEN, refresh_token: 'refresh-1', expires_in: 3600, user: { factors: [{ id: FACTOR, factor_type: 'totp', status: 'verified' }] }, ...extra });

test('A1 sign in with a verified authenticator asks for the code; the code gives a fresh session', async () => {
  const f = fake([{ body: session() }, { body: { id: CHALLENGE } }, { body: session({ access_token: 'b'.repeat(40) }) }]);
  const a = createAuth({ authUrl: `${PROJECT}/auth/v1`, anonKey: KEY, fetchFn: f.fetchFn });
  assert.equal(await a.accessToken(), null);
  assert.deepEqual(await a.signIn('o@x.ng', 'pw'), { kind: 'needs_code' });
  assert.equal(a.needsCode(), true);
  assert.deepEqual(await a.confirmCode('123456'), { kind: 'ok' });
  assert.equal(await a.accessToken(), 'b'.repeat(40));
  assert.match(f.calls[0].url, /\/auth\/v1\/token\?grant_type=password$/);
  assert.match(f.calls[1].url, new RegExp(`/factors/${FACTOR}/challenge$`));
  assert.match(f.calls[2].url, new RegExp(`/factors/${FACTOR}/verify$`));
  assert.deepEqual(JSON.parse(f.calls[2].body ?? ''), { challenge_id: CHALLENGE, code: '123456' });
  assert.equal(f.calls[0].headers.apikey, KEY);
});

test('A2 wrong password, wrong code, no network, bad answers', async () => {
  let f = fake([{ status: 400, body: { error: 'invalid_grant' } }]);
  let a = createAuth({ authUrl: `${PROJECT}/auth/v1`, anonKey: KEY, fetchFn: f.fetchFn });
  assert.deepEqual(await a.signIn('o@x.ng', 'bad'), { kind: 'bad_credentials' });
  assert.equal(a.hasSession(), false);

  f = fake([{ body: session() }, { body: { id: CHALLENGE } }, { status: 422, body: { msg: 'bad code' } }]);
  a = createAuth({ authUrl: `${PROJECT}/auth/v1`, anonKey: KEY, fetchFn: f.fetchFn });
  await a.signIn('o@x.ng', 'pw');
  assert.deepEqual(await a.confirmCode('000000'), { kind: 'bad_code' });
  assert.equal(await a.accessToken(), TOKEN, 'a wrong code does not end the first sign-in');

  f = fake(['throw']);
  a = createAuth({ authUrl: `${PROJECT}/auth/v1`, anonKey: KEY, fetchFn: f.fetchFn });
  assert.equal((await a.signIn('o@x.ng', 'pw')).kind, 'error');

  f = fake([{ body: { access_token: 'short', refresh_token: '', expires_in: 0 } }]);
  a = createAuth({ authUrl: `${PROJECT}/auth/v1`, anonKey: KEY, fetchFn: f.fetchFn });
  assert.equal((await a.signIn('o@x.ng', 'pw')).kind, 'error');
  assert.equal(a.hasSession(), false, 'a half-valid answer is never kept as a sign-in');

  f = fake([{ body: session() }]);
  a = createAuth({ authUrl: `${PROJECT}/auth/v1`, anonKey: KEY, fetchFn: f.fetchFn });
  assert.equal((await a.confirmCode('123456')).kind, 'error', 'a code with no sign-in is refused');
  assert.equal(f.calls.length, 0);
});

test('A3 a sign-in with no authenticator gives a session and no code step; the token is refreshed when close to the end', async () => {
  let clock = 1_000_000;
  const f = fake([{ body: { access_token: TOKEN, refresh_token: 'r1', expires_in: 30, user: { factors: [] } } }, { body: session({ access_token: 'c'.repeat(40) }) }]);
  const a = createAuth({ authUrl: `${PROJECT}/auth/v1`, anonKey: KEY, fetchFn: f.fetchFn, now: () => clock });
  assert.deepEqual(await a.signIn('o@x.ng', 'pw'), { kind: 'ok' });
  assert.equal(a.needsCode(), false);
  assert.equal(await a.accessToken(), 'c'.repeat(40), '30 s left is inside the 60 s margin, so the token is renewed');
});

test('A4 a fresh token is used as it is; a failed renewal ends the session', async () => {
  const f = fake([{ body: { access_token: TOKEN, refresh_token: 'r1', expires_in: 3600, user: { factors: [] } } }, { status: 400, body: {} }]);
  let clock = 0;
  const a = createAuth({ authUrl: `${PROJECT}/auth/v1`, anonKey: KEY, fetchFn: f.fetchFn, now: () => clock });
  await a.signIn('o@x.ng', 'pw');
  assert.equal(await a.accessToken(), TOKEN);
  assert.equal(f.calls.length, 1, 'no renewal call while the token is fresh');
  clock = 3_590_000;
  assert.equal(await a.accessToken(), null);
  assert.equal(a.hasSession(), false);
});

const mk = (answers: Parameters<typeof fake>[0], token: string | null = TOKEN) => {
  const f = fake(answers);
  return { f, api: createApi({ supabaseUrl: PROJECT, anonKey: KEY, functionUrl: FN, auth: auth(token), fetchFn: f.fetchFn }) };
};

test('P1 load reads both settings as the signed-in person and sends no secret other than the bearer', async () => {
  const { f, api } = mk([
    { body: { version_id: 'v1', sha256: 'x', width: 300, height: 100, show_signature: true, show_stamp: false } },
    { body: { business_name: 'Hestrum Projects', stamp_name: null, printed_name: 'Hestrum Projects', fit: { ok: true } } },
  ]);
  const r = await api.load();
  assert.equal(r.kind, 'ok');
  if (r.kind !== 'ok') return;
  assert.equal(r.signature.version_id, 'v1');
  assert.equal(r.signature.show_stamp, false);
  assert.equal(r.stamp.printed_name, 'Hestrum Projects');
  assert.deepEqual(f.calls.map((c) => c.url).sort(), [`${PROJECT}/rest/v1/rpc/get_signature_settings`, `${PROJECT}/rest/v1/rpc/get_stamp_settings`]);
  for (const c of f.calls) { assert.equal(c.headers.Authorization, `Bearer ${TOKEN}`); assert.equal(c.method, 'POST'); }
});

test('P2 load with no signature yet, and with malformed answers', async () => {
  let m = mk([{ body: { version_id: null, sha256: null, width: null, height: null, show_signature: true, show_stamp: true } }, { body: { business_name: 'B', stamp_name: 'Short', printed_name: 'Short' } }]);
  let r = await m.api.load();
  assert.equal(r.kind === 'ok' && r.signature.version_id, null);
  m = mk([{ body: { show_signature: 'yes' } }, { body: {} }]);
  r = await m.api.load();
  assert.equal(r.kind, 'error');
});

test('P3 no token means sign-in, and nothing is sent', async () => {
  const { f, api } = mk([{ body: {} }], null);
  assert.equal((await api.removeSignature()).kind, 'signin');
  assert.equal(f.calls.length, 0);
});

test('P4 database errors map to one word each', async () => {
  const cases: Array<[number, unknown, string]> = [
    [401, { message: 'JWT expired' }, 'signin'],
    [400, { code: 'P0001', message: 'MFA_REQUIRED' }, 'mfa'],
    [400, { code: 'P0001', message: 'ACCESS_READ_ONLY' }, 'blocked'],
    [403, { code: '42501', message: 'CAPABILITY_DENIED settings.manage' }, 'denied'],
    [400, { code: 'P0001', message: 'TICKET_REJECTED' }, 'rejected'],
    [400, { code: 'P0001', message: 'TICKET_EXPIRED' }, 'expired'],
    [400, { code: 'P0001', message: 'TICKET_NOT_READY' }, 'not_ready'],
    [400, { code: 'P0001', message: 'TICKET_NOT_FOUND' }, 'not_found'],
    [400, { code: 'P0001', message: 'NO_SIGNATURE' }, 'no_signature'],
    [500, { message: 'boom' }, 'error'],
  ];
  for (const [status, body, want] of cases) {
    const { api } = mk([{ status, body }]);
    assert.equal((await api.removeSignature()).kind, want, JSON.stringify(body));
  }
  const unfit = await mk([{ status: 400, body: { code: 'P0001', message: 'STAMP_NAME_DOES_NOT_FIT', details: 'Too long.', hint: 'TOO_LONG' } }]).api.setStampName('x');
  assert.deepEqual(unfit, { kind: 'unfit', reason: 'Too long.', code: 'TOO_LONG' });
});

test('P5 calls send the exact argument names the database expects', async () => {
  const m = mk([{ body: {} }]);
  await m.api.saveSignature(TICKET); await m.api.setToggles(true, false); await m.api.checkStampName('Abc'); await m.api.setStampName('');
  assert.deepEqual(m.f.calls.map((c) => JSON.parse(c.body ?? '')), [{ p_ticket: TICKET }, { p_show_signature: true, p_show_stamp: false }, { p_name: 'Abc' }, { p_name: '' }]);
  assert.equal((await mk([{ body: {} }]).api.saveSignature('not-a-uuid')).kind, 'error', 'a bad ticket id never reaches the database');
});

test('P6 startUpload accepts only a project address and a real ticket; the file goes without a sign-in header', async () => {
  const good = { ticket_id: TICKET, upload_url: `${PROJECT}/storage/v1/object/upload/sign/b/signature-tmp/${TICKET}?token=t`, expires_at: '2030-01-01T00:00:00Z' };
  let m = mk([{ body: good }]);
  const r = await m.api.startUpload();
  assert.equal(r.kind, 'ok');
  assert.deepEqual(JSON.parse(m.f.calls[0].body ?? ''), { action: 'start' });
  for (const bad of [{ ...good, upload_url: 'https://evil.example/x' }, { ...good, ticket_id: 'nope' }, { ...good, expires_at: 'soon' }]) {
    m = mk([{ body: bad }]);
    assert.equal((await m.api.startUpload()).kind, 'error');
  }
  m = mk([{ status: 403, body: { error: 'fresh_sign_in_required' } }]);
  assert.equal((await m.api.startUpload()).kind, 'mfa');
  m = mk([{ status: 403, body: { error: 'changes_not_allowed_now' } }]);
  assert.equal((await m.api.startUpload()).kind, 'blocked');
  m = mk([{ status: 403, body: { error: 'not_allowed' } }]);
  assert.equal((await m.api.startUpload()).kind, 'denied');

  m = mk([{ status: 200, body: {} }]);
  const put = await m.api.sendFile(good.upload_url, new Blob(['x'], { type: 'image/png' }));
  assert.equal(put.kind, 'ok');
  assert.equal(m.f.calls[0].method, 'PUT');
  assert.equal(m.f.calls[0].headers.Authorization, undefined);
  assert.equal(m.f.calls[0].headers['Content-Type'], 'image/png');
  m = mk([{ body: {} }]);
  assert.equal((await m.api.sendFile('https://evil.example/x', new Blob(['x'], { type: 'image/png' }))).kind, 'error');
  assert.equal(m.f.calls.length, 0);
  assert.equal((await mk([{ status: 400, body: {} }]).api.sendFile(good.upload_url, new Blob(['x'], { type: 'image/png' }))).kind, 'error');
});

test('P7 ticket status: every state, a foreign preview address is refused, a bad id is not sent', async () => {
  const base = { reject_code: null, width: 300, height: 100, expires_at: '2030-01-01T00:00:00Z', preview_url: null };
  for (const state of ['waiting', 'rejected', 'expired']) {
    const t = await mk([{ body: { ...base, state, reject_code: state === 'rejected' ? 'BLURRY' : null } }]).api.ticket(TICKET);
    assert.equal(t.kind === 'ok' && t.ticket.state, state);
  }
  const cleaned = await mk([{ body: { ...base, state: 'cleaned', preview_url: `${PROJECT}/storage/v1/object/sign/b/signatures/x.png?token=t` } }]).api.ticket(TICKET);
  assert.equal(cleaned.kind === 'ok' && cleaned.ticket.preview_url !== null, true);
  assert.equal((await mk([{ body: { ...base, state: 'cleaned', preview_url: 'https://evil.example/p.png' } }]).api.ticket(TICKET)).kind, 'error');
  assert.equal((await mk([{ body: { ...base, state: 'weird' } }]).api.ticket(TICKET)).kind, 'error');
  const m = mk([{ body: base }]);
  assert.equal((await m.api.ticket('x')).kind, 'error');
  assert.equal(m.f.calls.length, 0);
  assert.equal((await mk([{ status: 404, body: { error: 'not_found' } }]).api.ticket(TICKET)).kind, 'not_found');
});

test('P8 no network is "error" here (online) and an outer abort is "cancelled"', async () => {
  assert.equal((await mk(['throw']).api.removeSignature()).kind, 'error');
  const ac = new AbortController();
  const f = (async (_u: string, init: RequestInit) => new Promise((_, rej) => { init.signal?.addEventListener('abort', () => rej(new DOMException('x', 'AbortError'))); })) as unknown as typeof fetch;
  const api = createApi({ supabaseUrl: PROJECT, anonKey: KEY, functionUrl: FN, auth: auth(), fetchFn: f });
  const p = api.checkStampName('a', ac.signal);
  setTimeout(() => ac.abort(), 10);
  assert.equal((await p).kind, 'cancelled');
});
