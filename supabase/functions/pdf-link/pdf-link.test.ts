// Tests for the staff PDF link function. The handler runs against the REAL database functions (PGlite, every migration) with the caller's own identity,
// so who may have which file is checked end to end. Time-dependent preview rules and failure paths use fakes. The real service layer runs against a
// local fake HTTP server. Expected values are literals written here.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { PGlite } from '@electric-sql/pglite';
import { handle, safeDocumentPath, safePreviewPath, type PdfLinkDeps, type RpcName, type RpcResult } from './handler.ts';
import { createUserRpc, createSigner } from './deps.ts';

const OWNER = '00000000-0000-0000-0000-0000000000a1';
const STAFF = '00000000-0000-0000-0000-0000000000a2';
const OTHER = '00000000-0000-0000-0000-0000000000a3';
const ANON_UID = '';
const GHOST = '11111111-1111-4111-8111-111111111111';
const JWTS: Record<string, string> = { owner: 'owner.t.s', staff: 'staff.t.s', other: 'other.t.s', anon: 'anon.t.s' };
const UID_OF: Record<string, string> = { 'owner.t.s': OWNER, 'staff.t.s': STAFF, 'other.t.s': OTHER, 'anon.t.s': ANON_UID };
const config = { allowedOrigin: 'https://app.example.com' };

// ---------------------------------------------------------------- a real database
const db = new PGlite();
const nowSec = () => Math.floor(Date.now() / 1000);
const as = async <T>(uid: string, role: string, fn: () => Promise<T>): Promise<T> => {
  await db.exec(`select set_config('app.uid', '${uid}', false)`);
  await db.exec(`select set_config('request.jwt.claims', '${JSON.stringify({ aal: 'aal2', amr: [{ method: 'totp', timestamp: nowSec() - 10 }] })}', false)`);
  await db.exec(`set role ${role}`);
  try { return await fn(); } finally { await db.exec('reset role'); await db.exec(`select set_config('app.uid', '', false)`); await db.exec(`select set_config('request.jwt.claims', '', false)`); }
};
const q = async (sql: string, params?: unknown[]) => (await db.query(sql, params)).rows as Record<string, any>[];
const owner = (sql: string, params?: unknown[]) => as(OWNER, 'authenticated', () => q(sql, params));
const staff = (sql: string, params?: unknown[]) => as(STAFF, 'authenticated', () => q(sql, params));
await db.exec(`
  create schema auth;
  create table auth.users(id uuid primary key);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('app.uid', true), '')::uuid $$;
  create role anon nologin; create role authenticated nologin;
  grant usage on schema auth to anon, authenticated;
  grant execute on function auth.uid() to anon, authenticated;
  insert into auth.users(id) values ('${OWNER}'), ('${STAFF}'), ('${OTHER}');
`);
for (const f of fs.readdirSync(new URL('../../../db/migrations/', import.meta.url)).sort()) await db.exec(fs.readFileSync(new URL(`../../../db/migrations/${f}`, import.meta.url), 'utf8'));
await db.exec(`
  insert into commercial_config(trial_days, grace_days, reminder_days, price_notice_days) values (14, 7, '{30,7,1}', 30);
  insert into plan_prices(effective_from, annual_fee_kobo) values ('2000-01-01', 100000000);
  insert into profiles(user_id, full_name, role, role_id) values ('${OWNER}', 'Ngozi Eze', 'owner', (select id from roles where is_owner));
  insert into business_settings(business_name, address, registration_number, tin, phone, vat_enabled, vat_rate_bp, bank_name, account_name, account_number)
    values ('Hestrum Projects & Services Limited', '12 Example Road, Port Harcourt, Rivers State', 'RC 0000000', '00000000-0001', '+2348030000000', false, 750, 'Example Bank Plc', 'Hestrum Projects & Services Limited', '0000000000');
  delete from subscription; insert into subscription(plan, current_period_end) values ('annual', '2099-01-01T00:00:00Z');
`);
const staffRole = (await q("select id from roles where name = 'Staff'"))[0]!.id;
await owner('select assign_role($1, $2, $3)', [STAFF, 'Chinedu Eze', staffRole]);
await owner('select assign_role($1, $2, $3)', [OTHER, 'Kemi Adebayo', staffRole]);
const K = (await owner('select create_customer($1, $2) as id', ['Adaeze Okafor Ventures', '45 Sample Street, Port Harcourt']))[0]!.id as string;
const body = JSON.stringify({ doc_type: 'invoice', customer_id: K, payment_terms_days: 14, vat_enabled: false, lines: [{ description: 'Site survey', qty_milli: '1000', unit_kobo: '5000000' }] });
const issue = async (who: typeof owner) => { const id = (await who('select save_draft(null, $1::jsonb) as r', [body]))[0]!.r.id as string; await owner('select approve_and_issue($1)', [id]); return (await q('select * from documents where id = $1', [id]))[0]!; };
const draft = async () => (await owner('select save_draft(null, $1::jsonb) as r', [body]))[0]!.r.id as string;
const withPdf = (d: Record<string, any>) => db.exec(`insert into document_pdfs(document_id, storage_path, page_count) values ('${d.id}', 'pdf/${d.id}/${d.number}.pdf', 1)`);
const A = await issue(owner); await withPdf(A);
const S = await issue(staff); await withPdf(S);
const NOPDF = await issue(owner);
const DRAFT = await draft();

// The real database called as the caller, with errors shaped the way the service layer shapes them.
const dbRpc = async (fn: RpcName, args: Record<string, unknown>, bearer: string): Promise<RpcResult> => {
  const uid = UID_OF[bearer];
  if (uid === undefined) return { ok: false, status: 401, code: 'PGRST301', message: 'JWSError' };
  const role = bearer === 'anon.t.s' ? 'anon' : 'authenticated';
  try {
    const rows = await as(uid, role, () => q(fn === 'document_pdf_path' ? 'select document_pdf_path($1) as r' : 'select preview_storage_path($1) as r', [Object.values(args)[0]]));
    return { ok: true, data: rows[0]!.r };
  } catch (e: any) { return { ok: false, status: e.code === '42501' ? 403 : 400, code: e.code ?? null, message: e.message ?? null }; }
};

type Rec = { signed: Array<[string, number]>; logs: string[]; rpcs: number };
const make = (over: Partial<PdfLinkDeps> = {}, sign: (p: string, t: number) => string | Error = (p) => `https://files.example/${p}?token=t`): { deps: PdfLinkDeps; rec: Rec } => {
  const rec: Rec = { signed: [], logs: [], rpcs: 0 };
  const deps: PdfLinkDeps = {
    config, now: () => Date.now(),
    rpc: async (fn, args, bearer) => { rec.rpcs++; return dbRpc(fn, args, bearer); },
    async signPdf(p, t) { rec.signed.push([p, t]); const s = sign(p, t); if (s instanceof Error) throw s; return s; },
    logger: { info: (e, d) => rec.logs.push(JSON.stringify({ e, d })), error: (e, d) => rec.logs.push(JSON.stringify({ e, d })) },
    ...over,
  };
  return { deps, rec };
};
const post = (b: unknown, o: { jwt?: string | null; type?: string | null; origin?: string; method?: string } = {}): Request => {
  const h: Record<string, string> = {};
  if (o.jwt !== null) h.authorization = `Bearer ${o.jwt ?? JWTS.owner}`;
  if (o.type !== null) h['content-type'] = o.type ?? 'application/json';
  if (o.origin) h.origin = o.origin;
  return new Request('https://x.example/functions/v1/pdf-link', { method: o.method ?? 'POST', headers: h, body: (o.method ?? 'POST') === 'GET' ? undefined : typeof b === 'string' ? b : JSON.stringify(b) });
};
const docReq = (id: string, jwt = JWTS.owner) => post({ kind: 'document', document_id: id }, { jwt });
const bodyOf = async (r: Response) => await r.json() as Record<string, any>;

after(async () => { await db.close(); });

test('L1 the Owner gets a link for an issued document: the path is the one the database holds, the life is 600 seconds, the file name is the number', async () => {
  const { deps, rec } = make();
  const res = await handle(docReq(A.id), deps);
  assert.equal(res.status, 200);
  assert.deepEqual(await bodyOf(res), { kind: 'document', url: `https://files.example/pdf/${A.id}/${A.number}.pdf?token=t`, expires_in: 600, filename: `${A.number}.pdf` });
  assert.deepEqual(rec.signed, [[`pdf/${A.id}/${A.number}.pdf`, 600]]);
  assert.equal(res.headers.get('cache-control'), 'no-store, max-age=0');
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  assert.match(res.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
});

test('L2 the creator gets their own document; another Staff member, a missing document and an upper-case id all behave correctly; refusals look identical', async () => {
  const { deps, rec } = make();
  assert.equal((await handle(docReq(S.id, JWTS.staff), deps)).status, 200);
  assert.equal((await handle(docReq(S.id.toUpperCase(), JWTS.staff), deps)).status, 200);
  const other = await handle(docReq(A.id, JWTS.staff), deps);          // Staff without view-all, someone else's document
  const ghost = await handle(docReq(GHOST, JWTS.staff), deps);
  const ownerGhost = await handle(docReq(GHOST), deps);
  assert.equal(other.status, 404); assert.equal(ghost.status, 404); assert.equal(ownerGhost.status, 404);
  const otherText = await other.text();
  assert.deepEqual(JSON.parse(otherText), { error: 'not_found' });
  assert.equal(otherText, await ghost.text());
  assert.equal(rec.signed.length, 2);                                   // nothing was signed for a refusal
});

test('L3 a document whose PDF is not drawn yet, and a draft, answer 409 not_ready and sign nothing', async () => {
  const { deps, rec } = make();
  for (const id of [NOPDF.id, DRAFT]) {
    const res = await handle(docReq(id), deps);
    assert.equal(res.status, 409); assert.deepEqual(await bodyOf(res), { error: 'not_ready' });
  }
  assert.equal(rec.signed.length, 0);
});

test('L4 a visitor token (the anon role) is refused with 403, a token the platform rejects with 401, and neither reaches signing', async () => {
  const { deps, rec } = make();
  const anon = await handle(docReq(A.id, JWTS.anon), deps);
  assert.equal(anon.status, 403); assert.deepEqual(await bodyOf(anon), { error: 'not_allowed' });
  const unknown = await handle(docReq(A.id, 'forged.t.s'), deps);
  assert.equal(unknown.status, 401);
  assert.equal(rec.signed.length, 0);
});

test('L5 a missing or badly formed sign-in header is 401 and the database is never asked', async () => {
  for (const jwt of [null, '', 'notajwt', 'a.b', 'a b.c.d', `${'a'.repeat(3000)}.b.c`]) {
    const { deps, rec } = make();
    const res = await handle(jwt === null ? post({ kind: 'document', document_id: A.id }, { jwt: null }) : new Request('https://x.example/', { method: 'POST', headers: { authorization: `Bearer ${jwt}`, 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'document', document_id: A.id }) }), deps);
    assert.equal(res.status, 401, String(jwt)); assert.equal(rec.rpcs, 0);
  }
  const { deps, rec } = make();
  const basic = await handle(new Request('https://x.example/', { method: 'POST', headers: { authorization: 'Basic abc', 'content-type': 'application/json' }, body: '{}' }), deps);
  assert.equal(basic.status, 401); assert.equal(rec.rpcs, 0);
});

test('L6 bad requests are 400 with no database call: wrong kind, bad ids, missing fields, other types, bad JSON, too big, wrong content type', async () => {
  const bad: unknown[] = [{}, { kind: 'zip' }, { kind: 'document' }, { kind: 'document', document_id: 'abc' }, { kind: 'document', document_id: 5 }, { kind: 'document', document_id: `${A.id}x` },
    { kind: 'preview' }, { kind: 'preview', job_id: 0 }, { kind: 'preview', job_id: -1 }, { kind: 'preview', job_id: 1.5 }, { kind: 'preview', job_id: '7' }, { kind: 'preview', job_id: 2 ** 60 },
    [], 'not json', '{"kind":"document","document_id":"' + A.id + '","pad":"' + 'x'.repeat(600) + '"}'];
  for (const b of bad) { const { deps, rec } = make(); assert.equal((await handle(post(b), deps)).status, 400, JSON.stringify(b)); assert.equal(rec.rpcs, 0); }
  const { deps, rec } = make();
  assert.equal((await handle(post({ kind: 'document', document_id: A.id }, { type: 'text/plain' }), deps)).status, 400);
  assert.equal(rec.rpcs, 0);
});

test('L7 methods and CORS: GET is 405, OPTIONS grants only the allowed origin, other origins get no permission', async () => {
  const { deps } = make();
  const g = await handle(post(null, { method: 'GET' }), deps);
  assert.equal(g.status, 405); assert.equal(g.headers.get('allow'), 'POST, OPTIONS');
  const ok = await handle(new Request('https://x.example/', { method: 'OPTIONS', headers: { origin: config.allowedOrigin } }), deps);
  assert.equal(ok.status, 204); assert.equal(ok.headers.get('access-control-allow-origin'), config.allowedOrigin);
  assert.match(ok.headers.get('access-control-allow-headers') ?? '', /Authorization/);
  const bad = await handle(new Request('https://x.example/', { method: 'OPTIONS', headers: { origin: 'https://evil.example' } }), deps);
  assert.equal(bad.headers.get('access-control-allow-origin'), null); assert.equal(bad.headers.get('access-control-allow-methods'), null);
  const post2 = await handle(post({ kind: 'document', document_id: A.id }, { origin: 'https://evil.example' }), deps);
  assert.equal(post2.headers.get('access-control-allow-origin'), null);
});

const previewRpc = (data: unknown, over: Partial<PdfLinkDeps> = {}) => make({ rpc: async () => ({ ok: true, data }), ...over });
const PID = '123e4567-e89b-42d3-a456-426614174000';
const previewReq = () => post({ kind: 'preview', job_id: 42 });

test('L8 a preview link lives only as long as the preview: 600 seconds at most, the time left when shorter, and not at all when under 5 seconds', async () => {
  const now = Date.parse('2026-12-09T10:00:00Z');
  const cases: Array<[string, number, number]> = [['2026-12-09T10:10:00Z', 200, 600], ['2026-12-09T10:03:00Z', 200, 180], ['2026-12-09T10:00:05Z', 200, 5], ['2026-12-09T10:00:04.9Z', 409, 0], ['2026-12-09T09:59:00Z', 409, 0], ['2026-12-09T11:00:00Z', 200, 600]];
  for (const [ends, status, ttl] of cases) {
    const { deps, rec } = previewRpc({ storage_path: `preview/${PID}/42.pdf`, expires_at: ends }, { now: () => now });
    const res = await handle(previewReq(), deps);
    assert.equal(res.status, status, ends);
    if (status === 200) { const b = await bodyOf(res); assert.equal(b.expires_in, ttl); assert.deepEqual(rec.signed, [[`preview/${PID}/42.pdf`, ttl]]); assert.equal(b.filename, 'draft-preview.pdf'); } else assert.equal(rec.signed.length, 0);
  }
});

test('L9 the preview database answers map to the right status codes', async () => {
  for (const [msg, status, error] of [['PREVIEW_NOT_FOUND', 404, 'not_found'], ['PREVIEW_NOT_READY', 409, 'not_ready'], ['CAPABILITY_DENIED', 403, 'not_allowed']] as const) {
    const { deps } = make({ rpc: async () => ({ ok: false, status: 400, code: 'P0001', message: msg }) });
    const res = await handle(previewReq(), deps);
    assert.equal(res.status, status); assert.deepEqual(await bodyOf(res), { error });
  }
});

test('L10 a path from the database that is not a clean file for that kind is refused and never signed (traversal, other prefix, other document, hidden file, odd answers)', async () => {
  const docCases = [`pdf/${GHOST}/${A.number}.pdf`, `preview/${A.id}/x.pdf`, `pdf/${A.id}/../x.pdf`, `pdf/${A.id}/.hidden.pdf`, `pdf/${A.id}/a b.pdf`, `pdf/${A.id}/a.txt`, `/pdf/${A.id}/a.pdf`, 'https://evil.example/a.pdf', 5, null];
  for (const p of docCases) {
    const { deps, rec } = make({ rpc: async () => ({ ok: true, data: { storage_path: p, number: A.number, status: 'issued' } }) });
    assert.equal((await handle(docReq(A.id), deps)).status, 502, String(p)); assert.equal(rec.signed.length, 0);
  }
  for (const data of [null, [], 'x', { storage_path: `pdf/${PID}/a.pdf`, expires_at: '2099-01-01T00:00:00Z' }, { storage_path: `preview/${PID}/a.pdf`, expires_at: 'soon' }, { storage_path: `preview/${PID}/a.pdf` }]) {
    const { deps, rec } = make({ rpc: async () => ({ ok: true, data }), now: () => 0 });
    assert.equal((await handle(previewReq(), deps)).status, 502, JSON.stringify(data)); assert.equal(rec.signed.length, 0);
  }
  assert.equal(safeDocumentPath(`pdf/${A.id}/${A.number}.pdf`, A.id), true);
  assert.equal(safePreviewPath(`preview/${PID}/42.pdf`), true);
});

test('L11 failures are 502 try_again with no detail: database down, odd database status, signing fails; and no sign-in token, path or id reaches a log', async () => {
  const a = make({ rpc: async () => { throw new Error(`boom ${JWTS.owner} ${A.id}`); } });
  const b = make({ rpc: async () => ({ ok: false, status: 500, code: 'XX000', message: 'internal' }) });
  const c = make({}, () => new Error(`storage down for ${A.id}`));
  for (const x of [a, b, c]) { const r = await handle(docReq(A.id), x.deps); assert.equal(r.status, 502); assert.deepEqual(await bodyOf(r), { error: 'try_again' }); }
  const ok = make(); await handle(docReq(A.id), ok.deps);
  for (const x of [a, b, c, ok]) { assert.ok(x.rec.logs.length > 0); for (const line of x.rec.logs) assert.ok(!line.includes('owner.t.s') && !line.includes(A.id) && !line.includes(A.number) && !line.includes('pdf/'), line); }
});

test('L15 a plain 401 from the platform is 401; an odd document number never becomes an odd file name; a declared body size over the limit is refused before reading', async () => {
  const a = make({ rpc: async () => ({ ok: false, status: 401, code: null, message: null }) });
  assert.equal((await handle(docReq(A.id), a.deps)).status, 401);
  const denied = make({ rpc: async () => ({ ok: false, status: 403, code: '42501', message: null }) });                    // the code alone is enough, whatever the message says
  assert.equal((await handle(docReq(A.id), denied.deps)).status, 403);
  for (const [number, name] of [['INV-2026-0001', 'INV-2026-0001.pdf'], ['../x', 'document.pdf'], ['a b', 'document.pdf'], [null, 'document.pdf'], ['x'.repeat(61), 'document.pdf']] as const) {
    const { deps } = make({ rpc: async () => ({ ok: true, data: { storage_path: `pdf/${A.id}/${A.number}.pdf`, number, status: 'issued' } }) });
    assert.equal((await bodyOf(await handle(docReq(A.id), deps))).filename, name, String(number));
  }
  const { deps, rec } = make();
  const big = new Request('https://x.example/', { method: 'POST', headers: { authorization: `Bearer ${JWTS.owner}`, 'content-type': 'application/json', 'content-length': '100000' }, body: JSON.stringify({ kind: 'document', document_id: A.id }) });
  assert.equal((await handle(big, deps)).status, 400); assert.equal(rec.rpcs, 0);
});

// ---------------------------------------------------------------- the real service layer against a local fake server
type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders; body: string };
async function server(reply: (s: Seen) => { status: number; body: string; headers?: Record<string, string> }): Promise<{ url: string; seen: Seen[]; close: () => Promise<void> }> {
  const seen: Seen[] = [];
  const srv = http.createServer((rq, rs) => {
    let b = '';
    rq.on('data', (d) => { b += d; });
    rq.on('end', () => { const s: Seen = { method: rq.method ?? '', url: rq.url ?? '', headers: rq.headers, body: b }; seen.push(s); const r = reply(s); rs.writeHead(r.status, { 'content-type': 'application/json', ...(r.headers ?? {}) }); rs.end(r.body); });
  });
  await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok));
  return { url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, seen, close: () => new Promise<void>((ok) => { srv.closeAllConnections(); srv.close(() => ok()); }) };
}
const ANON_KEY = 'anon-key-0123456789abcdef';
const SERVICE_KEY = 'service-role-key-0123456789';

test('L12 the database call goes out with the CALLER\'s token and the anon key, never the service key, and an error answer keeps only its code and message', async () => {
  const s = await server((r) => (r.url.endsWith('document_pdf_path') ? { status: 400, body: '{"code":"P0001","details":null,"hint":null,"message":"PDF_NOT_READY"}' } : { status: 200, body: '{"storage_path":"x"}' }));
  try {
    const rpc = createUserRpc({ supabaseUrl: s.url, anonKey: ANON_KEY });
    assert.deepEqual(await rpc('document_pdf_path', { p_document_id: A.id }, 'user.t.s'), { ok: false, status: 400, code: 'P0001', message: 'PDF_NOT_READY' });
    assert.deepEqual(await rpc('preview_storage_path', { p_job_id: 7 }, 'user.t.s'), { ok: true, data: { storage_path: 'x' } });
    const first = s.seen[0]!;
    assert.equal(first.method, 'POST'); assert.equal(first.url, '/rest/v1/rpc/document_pdf_path');
    assert.equal(first.headers.authorization, 'Bearer user.t.s'); assert.equal(first.headers.apikey, ANON_KEY);
    assert.deepEqual(JSON.parse(first.body), { p_document_id: A.id });
    assert.ok(!JSON.stringify(s.seen).includes(SERVICE_KEY));
    await assert.rejects(() => rpc('create_share_link' as RpcName, {}, 'user.t.s'), /unknown function/);
  } finally { await s.close(); }
});

test('L13 odd error bodies and redirects: an error that is not JSON is a generic failure, a redirect is refused, a hung service times out, bad settings are refused', async () => {
  const a = await server(() => ({ status: 502, body: '<html>bad gateway</html>', headers: { 'content-type': 'text/html' } }));
  try { assert.deepEqual(await createUserRpc({ supabaseUrl: a.url, anonKey: ANON_KEY })('document_pdf_path', { p_document_id: A.id }, 'u.t.s'), { ok: false, status: 502, code: null, message: null }); } finally { await a.close(); }
  const r = await server(() => ({ status: 302, body: '', headers: { location: '/elsewhere' } }));
  try { await assert.rejects(() => createUserRpc({ supabaseUrl: r.url, anonKey: ANON_KEY })('document_pdf_path', { p_document_id: A.id }, 'u.t.s')); assert.equal(r.seen.length, 1); } finally { await r.close(); }
  const hung = http.createServer(() => { /* never answers */ });
  await new Promise<void>((ok) => hung.listen(0, '127.0.0.1', ok));
  try { await assert.rejects(() => createUserRpc({ supabaseUrl: `http://127.0.0.1:${(hung.address() as AddressInfo).port}`, anonKey: ANON_KEY, timeoutMs: 150 })('document_pdf_path', { p_document_id: A.id }, 'u.t.s')); } finally { hung.closeAllConnections(); await new Promise<void>((ok) => hung.close(() => ok())); }
  assert.throws(() => createUserRpc({ supabaseUrl: 'http://example.com', anonKey: ANON_KEY }), /https/);
  assert.throws(() => createUserRpc({ supabaseUrl: 'https://a.supabase.co', anonKey: 'short' }), /anon key/);
});

test('L14 the signer asks Storage with the service key for exactly the path and life it was given', async () => {
  const s = await server(() => ({ status: 200, body: `{"signedURL":"/object/sign/documents/pdf/${A.id}/x.pdf?token=abc.def"}` }));
  try {
    const sign = createSigner({ supabaseUrl: s.url, serviceRoleKey: SERVICE_KEY, bucket: 'documents' });
    assert.equal(await sign(`pdf/${A.id}/x.pdf`, 300), `${s.url}/storage/v1/object/sign/documents/pdf/${A.id}/x.pdf?token=abc.def`);
    assert.equal(s.seen[0]!.url, `/storage/v1/object/sign/documents/pdf/${A.id}/x.pdf`);
    assert.deepEqual(JSON.parse(s.seen[0]!.body), { expiresIn: 300 });
    assert.equal(s.seen[0]!.headers.authorization, `Bearer ${SERVICE_KEY}`);
  } finally { await s.close(); }
});
