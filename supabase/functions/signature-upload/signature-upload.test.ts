// Tests for the signature upload function. The handler runs against the REAL database functions (PGlite, every migration) with the caller's own identity,
// so who may start an upload or read a ticket is checked end to end. Answer-shape and failure paths use fakes. The real service layer runs against a local
// fake HTTP server. Expected values are literals written here.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { PGlite } from '@electric-sql/pglite';
import { handle, type UploadDeps, type RpcName, type RpcResult } from './handler.ts';
import { createUserRpc, createSigners } from './deps.ts';

const OWNER = '00000000-0000-0000-0000-0000000000a1';
const STAFF = '00000000-0000-0000-0000-0000000000a2';
const NOBODY = '';
const GHOST = '11111111-1111-4111-8111-111111111111';
const WHO: Record<string, { uid: string; mfaAge: number }> = {
  'owner.t.s': { uid: OWNER, mfaAge: 10 }, 'stale.t.s': { uid: OWNER, mfaAge: 4000 }, 'staff.t.s': { uid: STAFF, mfaAge: 10 }, 'anon.t.s': { uid: NOBODY, mfaAge: 10 },
};
const config = { allowedOrigin: 'https://app.example.com' };
const SHA = crypto.createHash('sha256').update('a synthetic cleaned signature').digest('hex');

// ---------------------------------------------------------------- a real database
const db = new PGlite();
const nowSec = () => Math.floor(Date.now() / 1000);
const as = async <T>(uid: string, role: string, mfaAge: number, fn: () => Promise<T>): Promise<T> => {
  await db.exec(`select set_config('app.uid', '${uid}', false)`);
  await db.exec(`select set_config('request.jwt.claims', '${JSON.stringify({ aal: 'aal2', amr: [{ method: 'totp', timestamp: nowSec() - mfaAge }] })}', false)`);
  await db.exec(`set role ${role}`);
  try { return await fn(); } finally { await db.exec('reset role'); await db.exec(`select set_config('app.uid', '', false)`); await db.exec(`select set_config('request.jwt.claims', '', false)`); }
};
const q = async (sql: string, params?: unknown[]) => (await db.query(sql, params)).rows as Record<string, any>[];
const owner = (sql: string, params?: unknown[]) => as(OWNER, 'authenticated', 10, () => q(sql, params));
const worker = (sql: string, params?: unknown[]) => as(NOBODY, 'render_worker', 10, () => q(sql, params));
await db.exec(`
  create schema auth;
  create table auth.users(id uuid primary key);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('app.uid', true), '')::uuid $$;
  create role anon nologin; create role authenticated nologin;
  grant usage on schema auth to anon, authenticated;
  grant execute on function auth.uid() to anon, authenticated;
  insert into auth.users(id) values ('${OWNER}'), ('${STAFF}');
`);
for (const f of fs.readdirSync(new URL('../../../db/migrations/', import.meta.url)).sort()) await db.exec(fs.readFileSync(new URL(`../../../db/migrations/${f}`, import.meta.url), 'utf8'));
await db.exec(`
  insert into commercial_config(trial_days, grace_days, reminder_days, price_notice_days) values (14, 7, '{30,7,1}', 30);
  insert into plan_prices(effective_from, annual_fee_kobo) values ('2000-01-01', 100000000);
  insert into profiles(user_id, full_name, role, role_id) values ('${OWNER}', 'Ngozi Eze', 'owner', (select id from roles where is_owner));
  insert into business_settings(business_name, address, registration_number, tin, vat_enabled, vat_rate_bp, bank_name, account_name, account_number)
    values ('Hestrum Projects & Services Limited', '12 Example Road, Port Harcourt', 'RC 0000000', '00000000-0001', false, 750, 'Example Bank Plc', 'Hestrum', '0000000000');
  delete from subscription; insert into subscription(plan, current_period_end) values ('annual', '2099-01-01T00:00:00Z');
`);
const staffRole = (await q("select id from roles where name = 'Staff'"))[0]!.id;
await owner('select assign_role($1, $2, $3)', [STAFF, 'Chinedu Eze', staffRole]);
const tickets = async () => (await q('select count(*)::int as n from signature_tickets'))[0]!.n as number;

// The real database called as the caller, with errors shaped the way the service layer shapes them.
const dbRpc = async (fn: RpcName, args: Record<string, unknown>, bearer: string): Promise<RpcResult> => {
  const w = WHO[bearer];
  if (w === undefined) return { ok: false, status: 401, code: 'PGRST301', message: 'JWSError' };
  const role = bearer === 'anon.t.s' ? 'anon' : 'authenticated';
  try {
    const rows = await as(w.uid, role, w.mfaAge, () => q(fn === 'prepare_signature_upload' ? 'select prepare_signature_upload() as r' : 'select get_signature_ticket($1) as r', fn === 'prepare_signature_upload' ? [] : [args.p_ticket]));
    return { ok: true, data: rows[0]!.r };
  } catch (e: any) { return { ok: false, status: e.code === '42501' ? 403 : 400, code: e.code ?? null, message: e.message ?? null }; }
};

type Rec = { uploads: string[]; reads: Array<[string, number]>; logs: string[] };
const make = (over: Partial<UploadDeps> = {}): { deps: UploadDeps; rec: Rec } => {
  const rec: Rec = { uploads: [], reads: [], logs: [] };
  const deps: UploadDeps = {
    config, now: () => Date.now(),
    rpc: dbRpc,
    async signUpload(p) { rec.uploads.push(p); return `https://files.example/upload/${p}?token=u`; },
    async signRead(p, t) { rec.reads.push([p, t]); return `https://files.example/read/${p}?token=r`; },
    logger: { info: (e, d) => rec.logs.push(JSON.stringify({ e, d })), error: (e, d) => rec.logs.push(JSON.stringify({ e, d })) },
    ...over,
  };
  return { deps, rec };
};
const post = (b: unknown, o: { jwt?: string | null; type?: string | null; origin?: string; method?: string } = {}): Request => {
  const h: Record<string, string> = {};
  if (o.jwt !== null) h.authorization = `Bearer ${o.jwt ?? 'owner.t.s'}`;
  if (o.type !== null) h['content-type'] = o.type ?? 'application/json';
  if (o.origin) h.origin = o.origin;
  const method = o.method ?? 'POST';
  return new Request('https://x.example/functions/v1/signature-upload', { method, headers: h, body: method === 'GET' ? undefined : typeof b === 'string' ? b : JSON.stringify(b) });
};
const bodyOf = async (r: Response) => await r.json() as Record<string, any>;
const start = (jwt = 'owner.t.s') => post({ action: 'start' }, { jwt });
const status = (id: string, jwt = 'owner.t.s') => post({ action: 'status', ticket_id: id }, { jwt });

after(async () => { await db.close(); });

test('U1 the Owner starts an upload: the database makes the ticket, the signed address is for exactly that ticket, and the answer shows no path', async () => {
  const { deps, rec } = make();
  const before = await tickets();
  const res = await handle(start(), deps);
  assert.equal(res.status, 200);
  const b = await bodyOf(res);
  assert.deepEqual(Object.keys(b).sort(), ['expires_at', 'ticket_id', 'upload_url']);
  assert.match(b.ticket_id, /^[0-9a-f-]{36}$/);
  assert.equal(await tickets(), before + 1);
  assert.deepEqual(rec.uploads, [`signature-tmp/${b.ticket_id}`]);
  assert.equal(b.upload_url, `https://files.example/upload/signature-tmp/${b.ticket_id}?token=u`);
  const row = (await q('select status, upload_path from signature_tickets where id = $1', [b.ticket_id]))[0]!;
  assert.deepEqual([row.status, row.upload_path], ['waiting', `signature-tmp/${b.ticket_id}`]);
  assert.ok(Math.abs(Date.parse(b.expires_at) - Date.now() - 600_000) < 15_000, 'ten minutes');
  assert.equal(res.headers.get('cache-control'), 'no-store, max-age=0');
  assert.match(res.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
});

test('U2 refusals: Staff, an old multi-factor session, a business that may not change settings, a signed-out caller and a bad token each get one clear answer, make no ticket and sign nothing', async () => {
  const { deps, rec } = make();
  const before = await tickets();
  const a = await handle(start('staff.t.s'), deps); assert.deepEqual([a.status, await bodyOf(a)], [403, { error: 'not_allowed' }]);
  const b = await handle(start('stale.t.s'), deps); assert.deepEqual([b.status, await bodyOf(b)], [403, { error: 'fresh_sign_in_required' }]);
  const c = await handle(start('anon.t.s'), deps); assert.equal(c.status, 403);
  const d = await handle(start('nobody.t.s'), deps); assert.deepEqual([d.status, await bodyOf(d)], [401, { error: 'sign_in_required' }]);
  await db.exec(`delete from subscription; insert into subscription(plan, current_period_end) values ('annual', '2000-01-01T00:00:00Z')`);
  const e = await handle(start(), deps); assert.deepEqual([e.status, await bodyOf(e)], [403, { error: 'changes_not_allowed_now' }]);
  await db.exec(`delete from subscription; insert into subscription(plan, current_period_end) values ('annual', '2099-01-01T00:00:00Z')`);
  assert.equal(await tickets(), before); assert.deepEqual(rec.uploads, []);
  for (const bad of [{ jwt: null }, { jwt: 'not-a-jwt' }]) assert.equal((await handle(post({ action: 'start' }, bad), deps)).status, 401);
  assert.equal(rec.logs.some((l) => /owner\.t\.s|staff\.t\.s|signature-tmp/.test(l)), false, 'no token or path in any log');
});

test('U3 a ticket reads back through every state; a preview link appears only when the picture is cleaned, is for the cleaned file, and lives at most 300 seconds', async () => {
  const { deps, rec } = make();
  const id = (await bodyOf(await handle(start(), deps))).ticket_id as string;
  let s = await bodyOf(await handle(status(id), deps));
  assert.deepEqual([s.state, s.reject_code, s.width, s.height, s.preview_url], ['waiting', null, null, null, null]);
  assert.deepEqual(rec.reads, []);
  await worker('select signature_ticket_cleaned($1, $2, $3, $4)', [id, SHA, 600, 200]);
  const res = await handle(status(id), deps);
  s = await bodyOf(res);
  assert.deepEqual([s.state, s.width, s.height], ['cleaned', 600, 200]);
  assert.equal(s.preview_url, `https://files.example/read/signatures/${SHA}.png?token=r`);
  assert.equal(rec.reads.length, 1); assert.equal(rec.reads[0]![0], `signatures/${SHA}.png`);
  assert.ok(rec.reads[0]![1] >= 5 && rec.reads[0]![1] <= 300, `ttl ${rec.reads[0]![1]}`);
  assert.equal('preview_path' in s, false, 'the stored path is not passed on; only the signed link is');
  assert.deepEqual(Object.keys(s).sort(), ['expires_at', 'height', 'preview_url', 'reject_code', 'state', 'width']);

  const r = (await bodyOf(await handle(start(), deps))).ticket_id as string;
  await worker('select signature_ticket_rejected($1, $2)', [r, 'IMAGE_TOO_FAINT']);
  const rs = await bodyOf(await handle(status(r), deps));
  assert.deepEqual([rs.state, rs.reject_code, rs.preview_url], ['rejected', 'IMAGE_TOO_FAINT', null]);
  assert.equal(rec.reads.length, 1, 'no link for a refused file');
});

test('U4 the preview link never outlives the ticket: with 10 seconds left it lasts 10 seconds; with under 5 left there is no link', async () => {
  const id = (await bodyOf(await handle(start(), make().deps))).ticket_id as string;
  await worker('select signature_ticket_cleaned($1, $2, $3, $4)', [id, SHA, 600, 200]);
  const ends = Date.parse((await q('select expires_at from signature_tickets where id = $1', [id]))[0]!.expires_at as string);
  const near = make({ now: () => ends - 10_000 });
  const ok = await bodyOf(await handle(status(id), near.deps));
  assert.notEqual(ok.preview_url, null); assert.deepEqual(near.rec.reads, [[`signatures/${SHA}.png`, 10]]);
  const late = make({ now: () => ends - 3_000 });
  const none = await bodyOf(await handle(status(id), late.deps));
  assert.equal(none.state, 'cleaned'); assert.equal(none.preview_url, null); assert.deepEqual(late.rec.reads, []);
});

test('U5 someone else\'s ticket and a made-up ticket get the same 404; Staff gets 403 whichever ticket is asked for; nothing is signed', async () => {
  const { deps, rec } = make();
  const other = crypto.randomUUID();
  await db.exec(`insert into signature_tickets (id, requested_by, requested_at, expires_at, upload_path) values ('${other}', '${STAFF}', now(), now() + interval '10 minutes', 'signature-tmp/${other}')`);
  const a = await handle(status(other), deps); const b = await handle(status(GHOST), deps);
  assert.deepEqual([a.status, b.status], [404, 404]);
  assert.equal(await a.text(), await b.text());
  assert.equal((await handle(status(other, 'staff.t.s'), deps)).status, 403);        // Staff is refused before any ticket is looked at
  assert.equal((await handle(status(GHOST, 'staff.t.s'), deps)).status, 403);
  assert.deepEqual(rec.reads, []);
});

test('U6 bad requests are refused before the database is asked: wrong method, type, size, JSON, action, extra keys and ids', async () => {
  let asked = 0;
  const { deps } = make({ rpc: async (...a) => { asked++; return dbRpc(...a); } });
  assert.equal((await handle(post({}, { method: 'GET' }), deps)).status, 405);
  const cases: [string, Parameters<typeof post>[1]][] = [
    ['{"action":"start"}', { type: 'text/plain' }], ['{"action":"start"}', { type: null }], ['{not json', {}], ['[]', {}], ['null', {}], ['{"action":"start","extra":1}', {}],
    ['{"action":"remove"}', {}], ['{"action":"status"}', {}], ['{"action":"status","ticket_id":"nope"}', {}], ['{"action":"status","ticket_id":5}', {}],
    [JSON.stringify({ action: 'status', ticket_id: GHOST, pad: 'x'.repeat(400) }), {}],
  ];
  for (const [b, o] of cases) assert.equal((await handle(post(b, o), deps)).status, 400, b.slice(0, 40));
  assert.equal(asked, 0);
  const sneaky = await handle(post({ action: 'status', ticket_id: GHOST.toUpperCase() }), deps);
  assert.equal(sneaky.status, 404);                                                      // an upper-case id is accepted and treated as the same id
});

test('U7 the database or storage failing, or answering something unexpected, gives 502 try_again with nothing leaked and nothing half done', async () => {
  const good = { ticket_id: GHOST, upload_path: `signature-tmp/${GHOST}`, expires_at: new Date(Date.now() + 600_000).toISOString() };
  const bad: [string, unknown][] = [
    ['not an object', 'x'], ['an array', []], ['path of another ticket', { ...good, upload_path: `signature-tmp/${crypto.randomUUID()}` }],
    ['path outside the folder', { ...good, upload_path: `signature-tmp/../${GHOST}` }], ['no date', { ...good, expires_at: 'soon' }], ['id not an id', { ...good, ticket_id: 'abc' }],
  ];
  for (const [name, data] of bad) {
    const { deps, rec } = make({ rpc: async () => ({ ok: true, data }) });
    const res = await handle(start(), deps);
    assert.deepEqual([res.status, await bodyOf(res)], [502, { error: 'try_again' }], name);
    assert.deepEqual(rec.uploads, [], name);
  }
  const st = { state: 'cleaned', reject_code: null, width: 600, height: 200, expires_at: good.expires_at, preview_path: `signatures/${SHA}.png` };
  const badStatus: [string, unknown][] = [
    ['unknown state', { ...st, state: 'weird' }], ['hash path with capitals', { ...st, preview_path: `signatures/${SHA.toUpperCase()}.png` }], ['path elsewhere', { ...st, preview_path: `pdf/${GHOST}/x.pdf` }],
    ['reject code lower case', { ...st, reject_code: 'bad code' }], ['no date', { ...st, expires_at: null }],
  ];
  for (const [name, data] of badStatus) {
    const { deps, rec } = make({ rpc: async () => ({ ok: true, data }) });
    assert.equal((await handle(status(GHOST), deps)).status, 502, name);
    assert.deepEqual(rec.reads, [], name);
  }
  const boom = make({ rpc: async () => { throw new Error('connect ECONNREFUSED owner.t.s'); } });
  const r1 = await handle(start(), boom.deps); assert.equal(r1.status, 502);
  assert.equal(boom.rec.logs.some((l) => l.includes('owner.t.s')), false, 'a token inside an error text is removed from the log');
  const signFail = make({ signUpload: async () => { throw new Error('storage down'); } });
  assert.equal((await handle(start(), signFail.deps)).status, 502);
  const readFail = make({ signRead: async () => { throw new Error('storage down'); } });
  const id = (await bodyOf(await handle(start(), make().deps))).ticket_id as string;
  await worker('select signature_ticket_cleaned($1, $2, $3, $4)', [id, SHA, 600, 200]);
  assert.equal((await handle(status(id), readFail.deps)).status, 502);
  const odd = make({ rpc: async () => ({ ok: false, status: 500, code: 'XX000', message: 'boom' }) });
  assert.equal((await handle(start(), odd.deps)).status, 502);
});

test('U8 browser rules: a request from the staff app origin is allowed, any other origin gets no allow header; the preflight answers 204', async () => {
  const { deps } = make();
  const ok = await handle(post({ action: 'start' }, { origin: 'https://app.example.com' }), deps);
  assert.equal(ok.headers.get('access-control-allow-origin'), 'https://app.example.com');
  const other = await handle(post({ action: 'start' }, { origin: 'https://evil.example' }), deps);
  assert.equal(other.headers.get('access-control-allow-origin'), null);
  const pre = await handle(post('', { method: 'OPTIONS', origin: 'https://app.example.com', type: null }), deps);
  assert.equal(pre.status, 204); assert.equal(pre.headers.get('access-control-allow-methods'), 'POST, OPTIONS');
  const preOther = await handle(post('', { method: 'OPTIONS', origin: 'https://evil.example', type: null }), deps);
  assert.equal(preOther.headers.get('access-control-allow-methods'), null);
});

// ---------------------------------------------------------------- the real service layer against a fake server
type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders; body: string };
async function server(answer: (r: Seen) => { status: number; body: string; headers?: Record<string, string> }) {
  const seen: Seen[] = [];
  const s = http.createServer((req, res) => {
    const chunks: Buffer[] = []; req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const r: Seen = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString() };
      seen.push(r); const a = answer(r);
      res.statusCode = a.status; for (const [k, v] of Object.entries(a.headers ?? {})) res.setHeader(k, v); res.end(a.body);
    });
  });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  return { url, seen, stop: () => new Promise<void>((r) => { s.closeAllConnections(); s.close(() => r()); }) };
}
const KEY = 'service-role-key-0123456789';
const TMP = `signature-tmp/${GHOST}`;

test('V1 the signed upload address: the request names the bucket and the one path, sends no upsert header, and the answer is accepted only in the documented shape on the project\'s own origin', async () => {
  const s = await server(() => ({ status: 200, body: JSON.stringify({ url: `/object/upload/sign/docs/${TMP}?token=abc.def.ghi` }) }));
  try {
    const { signUpload } = createSigners({ supabaseUrl: s.url, serviceRoleKey: KEY, bucket: 'docs' });
    assert.equal(await signUpload(TMP), `${s.url}/storage/v1/object/upload/sign/docs/${TMP}?token=abc.def.ghi`);
    const r = s.seen[0]!;
    assert.deepEqual([r.method, r.url, r.headers.authorization, r.headers['x-upsert']], ['POST', `/storage/v1/object/upload/sign/docs/${TMP}`, `Bearer ${KEY}`, undefined]);
    for (const p of ['signature-tmp/x', `signature-tmp/${GHOST}/../x`, `signatures/${SHA}.png`, `pdf/${GHOST}/a.pdf`, '', `/${TMP}`]) await assert.rejects(() => signUpload(p), /upload path invalid/, p);
    assert.equal(s.seen.length, 1, 'a bad path never reaches the network');
  } finally { await s.stop(); }
  for (const body of [{ url: 'https://evil.example/x?token=a' }, { url: `/object/sign/docs/x?token=a` }, { url: '/object/upload/sign/docs/x' }, {}, []]) {
    const bad = await server(() => ({ status: 200, body: JSON.stringify(body) }));
    try { await assert.rejects(() => createSigners({ supabaseUrl: bad.url, serviceRoleKey: KEY, bucket: 'docs' }).signUpload(TMP), /signing answer not recognised/); } finally { await bad.stop(); }
  }
  const down = await server(() => ({ status: 500, body: 'x' }));
  try { await assert.rejects(() => createSigners({ supabaseUrl: down.url, serviceRoleKey: KEY, bucket: 'docs' }).signUpload(TMP), /signing failed \(500\)/); } finally { await down.stop(); }
  const redirect = await server(() => ({ status: 302, body: '', headers: { location: 'https://evil.example/' } }));
  try { await assert.rejects(() => createSigners({ supabaseUrl: redirect.url, serviceRoleKey: KEY, bucket: 'docs' }).signUpload(TMP)); } finally { await redirect.stop(); }
  assert.throws(() => createSigners({ supabaseUrl: 'http://example.com', serviceRoleKey: KEY, bucket: 'docs' }), /https/);
  assert.throws(() => createSigners({ supabaseUrl: 'https://x.example', serviceRoleKey: 'short', bucket: 'docs' }), /service role key/);
  assert.throws(() => createSigners({ supabaseUrl: 'https://x.example', serviceRoleKey: KEY, bucket: 'Bad Bucket' }), /bucket name/);
});

test('V2 the signed read address uses the same signer as the PDF links; the user RPC sends the caller\'s token and only the two known function names', async () => {
  const s = await server((r) => r.url.includes('/object/sign/')
    ? { status: 200, body: JSON.stringify({ signedURL: `/object/sign/docs/signatures/${SHA}.png?token=t.t.t` }) }
    : { status: 200, body: JSON.stringify({ state: 'waiting' }) });
  try {
    const { signRead } = createSigners({ supabaseUrl: s.url, serviceRoleKey: KEY, bucket: 'docs' });
    assert.equal(await signRead(`signatures/${SHA}.png`, 120), `${s.url}/storage/v1/object/sign/docs/signatures/${SHA}.png?token=t.t.t`);
    assert.deepEqual(JSON.parse(s.seen[0]!.body), { expiresIn: 120 });
    const rpc = createUserRpc({ supabaseUrl: s.url, anonKey: 'anon-key-0123456789abcdef' });
    assert.deepEqual(await rpc('get_signature_ticket', { p_ticket: GHOST }, 'a.b.c'), { ok: true, data: { state: 'waiting' } });
    const r = s.seen[1]!;
    assert.deepEqual([r.url, r.headers.authorization, r.headers.apikey], ['/rest/v1/rpc/get_signature_ticket', 'Bearer a.b.c', 'anon-key-0123456789abcdef']);
    await assert.rejects(() => rpc('remove_signature' as RpcName, {}, 'a.b.c'), /unknown function/);
  } finally { await s.stop(); }
  const err = await server(() => ({ status: 400, body: JSON.stringify({ code: 'P0001', message: 'MFA_REQUIRED', details: 'secret' }) }));
  try {
    const rpc = createUserRpc({ supabaseUrl: err.url, anonKey: 'anon-key-0123456789abcdef' });
    assert.deepEqual(await rpc('prepare_signature_upload', {}, 'a.b.c'), { ok: false, status: 400, code: 'P0001', message: 'MFA_REQUIRED' });
  } finally { await err.stop(); }
});
