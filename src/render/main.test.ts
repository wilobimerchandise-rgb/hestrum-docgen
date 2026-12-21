// Tests for the storage adapter and the program that runs the render worker. The storage server here is a small local HTTP server that behaves
// as the Supabase Storage upload and delete calls are documented to behave. It is NOT the hosted service: see the README for what is untested.
// Expected values are literals written here or worked out from the inputs, never read back from the code under test.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { PGlite } from '@electric-sql/pglite';
import { supabaseStorage, safePath, baseUrl } from './storage.ts';
import { parseConfig, jsonLogger, withDeadline, runOnce } from './main.ts';
import { createPdfEngine } from './engine.ts';
import type { PdfEngine } from './engine.ts';
import type { SqlClient } from './db.ts';
import type { Logger } from './worker.ts';

const sha = (b: Uint8Array | string) => crypto.createHash('sha256').update(b).digest('hex');
const DOC = '11111111-1111-4111-8111-111111111111';
const TOKEN = 'secret-token-0123456789';

// ---------------------------------------------------------------- a local storage server
type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders; body: Buffer };
function startServer(handler?: (req: Seen, files: Map<string, Buffer>) => { status: number; body: string } | null) {
  const files = new Map<string, Buffer>();
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const r: Seen = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks) };
      seen.push(r);
      const custom = handler?.(r, files) ?? null;
      if (custom) { res.statusCode = custom.status; res.setHeader('content-type', 'application/json'); res.end(custom.body); return; }
      res.setHeader('content-type', 'application/json');
      const m = /^\/storage\/v1\/object\/([^/]+)\/(.+)$/.exec(r.url);
      if (r.method === 'POST' && m) {
        const key = `${m[1]}/${m[2]}`;
        if (files.has(key) && r.headers['x-upsert'] !== 'true') { res.statusCode = 400; res.end(JSON.stringify({ statusCode: '409', error: 'Duplicate', message: 'The resource already exists' })); return; }
        files.set(key, r.body); res.end(JSON.stringify({ Id: 'id', Key: key })); return;
      }
      const d = /^\/storage\/v1\/object\/([^/]+)$/.exec(r.url);
      if (r.method === 'DELETE' && d) {
        const out: unknown[] = [];
        for (const p of (JSON.parse(r.body.toString()) as { prefixes: string[] }).prefixes) { if (files.delete(`${d[1]}/${p}`)) out.push({ name: p }); }
        res.end(JSON.stringify(out)); return;
      }
      res.statusCode = 404; res.end('{}');
    });
  });
  return new Promise<{ url: string; files: Map<string, Buffer>; seen: Seen[]; stop: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      resolve({ url: `http://127.0.0.1:${port}`, files, seen, stop: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }) });
    });
  });
}

const pdfBytes = new TextEncoder().encode('%PDF-1.4 test');
const path = (name: string) => `pdf/${DOC}/${name}.pdf`;

// ---------------------------------------------------------------- storage adapter
test('S1 an upload sends the right request and is accepted only on a clean answer', async () => {
  const s = await startServer();
  try {
    const st = supabaseStorage({ url: `${s.url}/`, token: TOKEN, bucket: 'docs' });
    await st.put(path('7-1'), pdfBytes, 'application/pdf');
    assert.equal(s.seen.length, 1);
    const r = s.seen[0];
    assert.equal(r.method, 'POST');
    assert.equal(r.url, `/storage/v1/object/docs/pdf/${DOC}/7-1.pdf`);
    assert.equal(r.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(r.headers.apikey, TOKEN);
    assert.equal(r.headers['content-type'], 'application/pdf');
    assert.equal(r.headers['x-upsert'], 'false');
    assert.deepEqual(new Uint8Array(r.body), pdfBytes);
    assert.deepEqual(new Uint8Array(s.files.get(`docs/pdf/${DOC}/7-1.pdf`)!), pdfBytes);
  } finally { await s.stop(); }
});

test('S2 a file is never overwritten: the second upload of the same name fails and the first file is untouched', async () => {
  const s = await startServer();
  try {
    const st = supabaseStorage({ url: s.url, token: TOKEN, bucket: 'docs' });
    await st.put(path('7-1'), pdfBytes, 'application/pdf');
    await assert.rejects(() => st.put(path('7-1'), new TextEncoder().encode('%PDF-other'), 'application/pdf'), /STORAGE_UPLOAD_FAILED status 400/);
    assert.deepEqual(new Uint8Array(s.files.get(`docs/pdf/${DOC}/7-1.pdf`)!), pdfBytes);
    assert.ok(s.seen.every((r) => r.headers['x-upsert'] === 'false'));
  } finally { await s.stop(); }
});

test('S3 unsafe names are refused before any request: dot-dot, other folders, other characters, empty files, wrong type', async () => {
  const s = await startServer();
  try {
    const st = supabaseStorage({ url: s.url, token: TOKEN, bucket: 'docs' });
    const bad = [`pdf/${DOC}/../x.pdf`, `pdf/../${DOC}/x.pdf`, `other/${DOC}/x.pdf`, `pdf/${DOC}/x.txt`, `pdf/${DOC}/.hidden.pdf`, `pdf/${DOC}/a b.pdf`, `pdf/${DOC}/a/b.pdf`, `/pdf/${DOC}/x.pdf`,
      `pdf/not-a-uuid/x.pdf`, `pdf/AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA/x.pdf`, `pdf/${DOC}/${'a'.repeat(101)}.pdf`, `pdf/${DOC}/x.pdf?x=1`, ''];
    for (const p of bad) await assert.rejects(() => st.put(p, pdfBytes, 'application/pdf'), /STORAGE_PATH_INVALID/, JSON.stringify(p));
    await assert.rejects(() => st.put(path('1-1'), new Uint8Array(0), 'application/pdf'), /STORAGE_UPLOAD_INVALID/);
    await assert.rejects(() => st.put(path('1-1'), pdfBytes, 'image/png' as 'application/pdf'), /STORAGE_UPLOAD_INVALID/);
    await assert.rejects(() => st.remove([path('1-1'), `pdf/${DOC}/../x.pdf`]), /STORAGE_PATH_INVALID/);
    assert.equal(s.seen.length, 0);
    assert.equal(safePath(`preview/${DOC}/12.pdf`), true);
    assert.equal(safePath(`pdf/${DOC}/7-1.pdf`), true);
  } finally { await s.stop(); }
});

test('S4 bad answers fail the upload: error status, no body, the wrong key, a server that never answers; no error text carries the token or the address', async () => {
  const cases: [string, (r: Seen) => { status: number; body: string }, RegExp][] = [
    ['500', () => ({ status: 500, body: '{}' }), /status 500/], ['401', () => ({ status: 401, body: '{"message":"bad"}' }), /status 401/],
    ['not json', () => ({ status: 200, body: 'ok' }), /answer/], ['no key', () => ({ status: 200, body: '{}' }), /answer/],
    ['wrong key', () => ({ status: 200, body: '{"Key":"docs/pdf/other.pdf"}' }), /answer/], ['null', () => ({ status: 200, body: 'null' }), /answer/],
  ];
  for (const [name, handler, re] of cases) {
    const s = await startServer((r) => handler(r));
    try {
      const st = supabaseStorage({ url: s.url, token: TOKEN, bucket: 'docs' });
      const err = await st.put(path('7-1'), pdfBytes, 'application/pdf').then(() => null, (e: Error) => e);
      assert.ok(err && re.test(err.message), `${name}: ${err?.message}`);
      assert.ok(!err.message.includes(TOKEN) && !err.message.includes('127.0.0.1'), `${name}: error text leaks`);
    } finally { await s.stop(); }
  }
  const hang = http.createServer(() => undefined);
  await new Promise<void>((r) => hang.listen(0, '127.0.0.1', r));
  try {
    const url = `http://127.0.0.1:${(hang.address() as { port: number }).port}`;
    const st = supabaseStorage({ url, token: TOKEN, bucket: 'docs', uploadTimeoutMs: 200, removeTimeoutMs: 200 });
    await assert.rejects(() => st.put(path('7-1'), pdfBytes, 'application/pdf'), /^Error: STORAGE_UPLOAD_FAILED timeout$/);
    await assert.rejects(() => st.remove([path('7-1')]), /^Error: STORAGE_REMOVE_FAILED timeout$/);
  } finally { hang.closeAllConnections(); await new Promise((r) => hang.close(r)); }
  const dead = supabaseStorage({ url: 'http://127.0.0.1:1', token: TOKEN, bucket: 'docs' });
  await assert.rejects(() => dead.put(path('7-1'), pdfBytes, 'application/pdf'), /^Error: STORAGE_UPLOAD_FAILED network$/);
});

test('S5 removal: uses the delete call, removes only what is named, takes 100 at a time, an empty list sends nothing, and a refusal fails', async () => {
  const s = await startServer();
  try {
    const st = supabaseStorage({ url: s.url, token: TOKEN, bucket: 'docs' });
    const names = Array.from({ length: 250 }, (_, i) => `preview/${DOC}/${i + 1}.pdf`);
    for (const n of names.slice(0, 3)) await st.put(n, pdfBytes, 'application/pdf');
    await st.put(path('9-1'), pdfBytes, 'application/pdf');
    s.seen.length = 0;
    await st.remove(names);
    assert.deepEqual(s.seen.map((r) => [r.method, r.url, JSON.parse(r.body.toString()).prefixes.length]), [['DELETE', '/storage/v1/object/docs', 100], ['DELETE', '/storage/v1/object/docs', 100], ['DELETE', '/storage/v1/object/docs', 50]]);
    assert.equal(s.seen[0].headers['content-type'], 'application/json');
    assert.deepEqual([...s.files.keys()], [`docs/pdf/${DOC}/9-1.pdf`]);            // the issued file is still there
    s.seen.length = 0;
    await st.remove([]);
    assert.equal(s.seen.length, 0);
  } finally { await s.stop(); }
  const refuse = await startServer(() => ({ status: 403, body: '{}' }));
  try {
    await assert.rejects(() => supabaseStorage({ url: refuse.url, token: TOKEN, bucket: 'docs' }).remove([path('1-1')]), /STORAGE_REMOVE_FAILED status 403/);
  } finally { await refuse.stop(); }
});

test('S6 settings of the adapter are checked: https only (plain http only for this machine), no secrets in the address, a sane bucket and token', () => {
  for (const u of ['', 'not a url', 'http://example.com', 'ftp://x.example', 'https://user:pw@x.example', 'https://x.example/?a=1', 'https://x.example/#f']) assert.throws(() => baseUrl(u), /STORAGE_URL_INVALID/, u);
  assert.equal(baseUrl('https://abcd.supabase.co/'), 'https://abcd.supabase.co');
  assert.equal(baseUrl('http://localhost:54321'), 'http://localhost:54321');
  assert.equal(baseUrl('http://127.0.0.1:9'), 'http://127.0.0.1:9');
  for (const t of ['', '  ', 'a b', 'a\nb']) assert.throws(() => supabaseStorage({ url: 'https://x.example', token: t, bucket: 'docs' }), /STORAGE_TOKEN_INVALID/);
  for (const b of ['', 'A', 'a', '-bad', 'has space', 'a/b', 'x'.repeat(64)]) assert.throws(() => supabaseStorage({ url: 'https://x.example', token: TOKEN, bucket: b }), /STORAGE_BUCKET_INVALID/, b);
});

// ---------------------------------------------------------------- settings, logger, deadline
const GOOD_ENV = { RENDER_DATABASE_URL: 'postgresql://render_worker.proj:pw@db.example:6543/postgres', SUPABASE_URL: 'https://abcd.supabase.co', STORAGE_TOKEN: TOKEN,
  STORAGE_BUCKET: 'documents', BRAND_COLOUR: '#1f6b3a', BRAND_LIGHT_COLOUR: '#e3f1e8' };

test('C1 good settings give the config; optional ones default; the credit text can be set', () => {
  const c = parseConfig(GOOD_ENV);
  assert.deepEqual(c, { databaseUrl: GOOD_ENV.RENDER_DATABASE_URL, supabaseUrl: 'https://abcd.supabase.co', storageToken: TOKEN, bucket: 'documents',
    theme: { brand: '#1f6b3a', brandLight: '#e3f1e8', creditText: null }, chromiumSandbox: true, deadlineMs: 600000 });
  const d = parseConfig({ ...GOOD_ENV, CREDIT_TEXT: '  Prepared with Hestrum DocGen ', RENDER_CHROMIUM_SANDBOX: '0', RENDER_DEADLINE_MS: '10000' });
  assert.deepEqual([d.theme.creditText, d.chromiumSandbox, d.deadlineMs], ['Prepared with Hestrum DocGen', false, 10000]);
  assert.equal(parseConfig({ ...GOOD_ENV, CREDIT_TEXT: '   ' }).theme.creditText, null);
  assert.equal(parseConfig({ ...GOOD_ENV, RENDER_DEADLINE_MS: '3600000' }).deadlineMs, 3600000);
});

test('C2 wrong settings are all named at once, by variable name only, never by value', () => {
  assert.throws(() => parseConfig({}), (e: Error) => e.message === 'CONFIG_INVALID RENDER_DATABASE_URL, SUPABASE_URL, STORAGE_TOKEN, STORAGE_BUCKET, BRAND_COLOUR, BRAND_LIGHT_COLOUR');
  const cases: [Record<string, string>, string][] = [
    [{ RENDER_DATABASE_URL: 'mysql://x' }, 'RENDER_DATABASE_URL'], [{ RENDER_DATABASE_URL: 'nonsense' }, 'RENDER_DATABASE_URL'], [{ SUPABASE_URL: 'http://abcd.supabase.co' }, 'SUPABASE_URL'],
    [{ STORAGE_TOKEN: 'has space' }, 'STORAGE_TOKEN'], [{ STORAGE_BUCKET: 'Bad Bucket' }, 'STORAGE_BUCKET'], [{ BRAND_COLOUR: 'green' }, 'BRAND_COLOUR'], [{ BRAND_LIGHT_COLOUR: '#fff' }, 'BRAND_LIGHT_COLOUR'],
    [{ CREDIT_TEXT: 'x'.repeat(121) }, 'CREDIT_TEXT'], [{ RENDER_CHROMIUM_SANDBOX: 'yes' }, 'RENDER_CHROMIUM_SANDBOX'], [{ RENDER_DEADLINE_MS: '9999' }, 'RENDER_DEADLINE_MS'],
    [{ RENDER_DEADLINE_MS: '3600001' }, 'RENDER_DEADLINE_MS'], [{ RENDER_DEADLINE_MS: '1e5' }, 'RENDER_DEADLINE_MS'], [{ RENDER_DEADLINE_MS: '-5' }, 'RENDER_DEADLINE_MS'],
  ];
  for (const [over, name] of cases) {
    const err = (() => { try { parseConfig({ ...GOOD_ENV, ...over }); return null; } catch (e) { return e as Error; } })();
    assert.ok(err, `${name} accepted ${JSON.stringify(over)}`);
    assert.equal(err.message, `CONFIG_INVALID ${name}`);
    for (const v of Object.values(over)) assert.ok(v === '' || !err.message.includes(v) || name === v, 'value leaked');
  }
  assert.throws(() => parseConfig({ ...GOOD_ENV, SUPABASE_URL: '', STORAGE_TOKEN: '' }), /^Error: CONFIG_INVALID SUPABASE_URL, STORAGE_TOKEN$/);
});

test('C3 the logger writes one JSON line per event with a timestamp; the deadline helper passes results and errors through and fires when late', async () => {
  const lines: string[] = [];
  const log = jsonLogger((l) => lines.push(l), () => new Date('2026-12-06T05:04:03.000Z'));
  log.info('run_summary', { rendered: 2 }); log.error('wrong_role', { role: 'postgres' });
  assert.deepEqual(lines.map((l) => JSON.parse(l)), [{ ts: '2026-12-06T05:04:03.000Z', level: 'info', event: 'run_summary', rendered: 2 }, { ts: '2026-12-06T05:04:03.000Z', level: 'error', event: 'wrong_role', role: 'postgres' }]);
  assert.equal(await withDeadline(Promise.resolve(5), 1000), 5);
  await assert.rejects(() => withDeadline(Promise.reject(new Error('boom')), 1000), /boom/);
  await assert.rejects(() => withDeadline(new Promise(() => undefined), 30), /^Error: RUN_DEADLINE$/);
});

test('C4 the real program, started as a process: wrong settings and an unreachable database both end with exit code 2 and print no secret', () => {
  const entry = new URL('./main.ts', import.meta.url).pathname;
  const clean = { PATH: process.env.PATH ?? '' };
  const bad = spawnSync(process.execPath, [entry], { env: { ...clean, ...GOOD_ENV, BRAND_COLOUR: 'green' }, encoding: 'utf8', timeout: 60_000 });
  assert.equal(bad.status, 2);
  assert.deepEqual(bad.stdout.trim().split('\n').map((l) => { const j = JSON.parse(l); return [j.level, j.event, j.error]; }), [['error', 'config_invalid', 'CONFIG_INVALID BRAND_COLOUR']]);
  const down = spawnSync(process.execPath, [entry], { env: { ...clean, ...GOOD_ENV, RENDER_DATABASE_URL: 'postgresql://render_worker:db-password-xyz@127.0.0.1:1/docgen', SUPABASE_URL: 'http://127.0.0.1:1' }, encoding: 'utf8', timeout: 60_000 });
  assert.equal(down.status, 2);
  assert.deepEqual(down.stdout.trim().split('\n').map((l) => JSON.parse(l).event), ['connect_failed']);
  for (const out of [bad.stdout + bad.stderr, down.stdout + down.stderr]) assert.ok(!out.includes(TOKEN) && !out.includes('db-password-xyz'), 'a secret was printed');
});

// ---------------------------------------------------------------- the whole program against a real database, browser and storage server
const OWNER = '00000000-0000-0000-0000-0000000000a1';
const db = new PGlite();
const nowSec = () => Math.floor(Date.now() / 1000);
const owner = async (sql: string, params?: unknown[]) => {
  const claims = { aal: 'aal2', amr: [{ method: 'totp', timestamp: nowSec() - 10 }] };
  await db.exec(`select set_config('app.uid', '${OWNER}', false)`);
  await db.exec(`select set_config('request.jwt.claims', '${JSON.stringify(claims)}', false)`);
  await db.exec('set role authenticated');
  try { return (await db.query(sql, params)).rows as Record<string, any>[]; } finally {
    await db.exec('reset role'); await db.exec(`select set_config('app.uid', '', false)`); await db.exec(`select set_config('request.jwt.claims', '', false)`);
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
for (const f of fs.readdirSync(new URL('../../db/migrations/', import.meta.url)).sort()) await db.exec(fs.readFileSync(new URL(`../../db/migrations/${f}`, import.meta.url), 'utf8'));
await db.exec(`
  insert into commercial_config(trial_days, grace_days, reminder_days, price_notice_days) values (14, 7, '{30,7,1}', 30);
  insert into plan_prices(effective_from, annual_fee_kobo) values ('2000-01-01', 100000000);
  insert into profiles(user_id, full_name, role, role_id) values ('${OWNER}', 'Ngozi Eze', 'owner', (select id from roles where is_owner));
  insert into business_settings(business_name, address, registration_number, tin, phone, email, vat_enabled, vat_rate_bp, bank_name, account_name, account_number)
    values ('Hestrum Projects & Services Limited', '12 Example Road, Port Harcourt', 'RC 0000000', '00000000-0001', '+2348030000000', 'accounts@example.com', false, 750, 'Example Bank Plc', 'Hestrum Projects & Services Limited', '0000000000');
  delete from subscription; insert into subscription(plan, current_period_end) values ('annual', '2099-01-01T00:00:00Z');
`);
const customer = (await owner('select create_customer($1, $2) as id', ['Ade & Sons Ltd', '45 Sample Street, Port Harcourt']))[0].id as string;
const issueInvoice = async (n: number) => {
  const lines = Array.from({ length: n }, (_, i) => ({ description: `Item number ${i + 1}`, qty_milli: '1000', unit_kobo: String(10000 + i) }));
  const id = (await owner('select save_draft(null, $1::jsonb) as r', [JSON.stringify({ doc_type: 'invoice', customer_id: customer, payment_terms_days: 14, vat_enabled: false, lines })]))[0].r.id as string;
  await owner('select approve_and_issue($1)', [id]);
  return id;
};
const clearQueue = async () => { await db.exec('set session_replication_role = replica'); await db.exec("update render_jobs set status = 'done' where status in ('queued','running')"); await db.exec('set session_replication_role = origin'); };
const asRole = (role: string): SqlClient => ({
  query: async (text, params) => { await db.exec(`set role ${role}`); try { return { rows: (await db.query(text, params)).rows as Record<string, unknown>[] }; } finally { await db.exec('reset role'); } },
});
const quiet = (): Logger & { events: string[] } => { const events: string[] = []; return { events, info: (e) => { events.push(e); }, error: (e) => { events.push(`ERR ${e}`); } }; };
const THEME = { brand: '#1f6b3a', brandLight: '#e3f1e8', creditText: null };
const engine = createPdfEngine({ theme: THEME, chromiumSandbox: process.env.ENGINE_TEST_NO_SANDBOX === '1' ? false : true });
after(async () => { await engine.close(); });

test('P1 the whole program: an issued invoice is drawn, uploaded to the storage server and recorded; what the database holds is the hash of the file the server holds', async () => {
  await clearQueue();
  const id = await issueInvoice(3);
  const s = await startServer();
  try {
    const log = quiet();
    const out = await runOnce({ client: asRole('render_worker'), engine, storage: supabaseStorage({ url: s.url, token: TOKEN, bucket: 'documents' }), logger: log, deadlineMs: 120_000 });
    assert.equal(out.code, 0, JSON.stringify([out, log.events]));
    assert.equal(out.result?.rendered, 1);
    assert.equal(s.files.size, 1);
    const [[key, bytes]] = [...s.files.entries()];
    assert.match(key, new RegExp(`^documents/pdf/${id}/[0-9]+-1\\.pdf$`));
    assert.equal(bytes.subarray(0, 5).toString('latin1'), '%PDF-');
    const rec = (await db.query('select storage_path, page_count, pdf_sha256, is_first, verified from document_renders where document_id = $1', [id])).rows as Record<string, any>[];
    assert.equal(rec.length, 1);
    assert.equal(`documents/${rec[0].storage_path}`, key);
    assert.equal(rec[0].pdf_sha256, sha(bytes));
    assert.equal(rec[0].page_count, 1);
    assert.equal(rec[0].is_first, true);
    const first = (await db.query('select storage_path from document_pdfs where document_id = $1', [id])).rows as Record<string, any>[];
    assert.deepEqual(first.map((r) => r.storage_path), [rec[0].storage_path]);
    assert.ok(s.seen.every((r) => r.headers.authorization === `Bearer ${TOKEN}`));
    // a second run with nothing queued does nothing and still exits cleanly
    const idle = await runOnce({ client: asRole('render_worker'), engine, storage: supabaseStorage({ url: s.url, token: TOKEN, bucket: 'documents' }), logger: quiet(), deadlineMs: 120_000 });
    assert.equal(idle.code, 0);
    assert.equal(idle.result?.rendered, 0);
    assert.equal(s.files.size, 1);
  } finally { await s.stop(); }
});

test('P2 when storage refuses the upload nothing is recorded, the job is retried later, and no half file is left behind', async () => {
  await clearQueue();
  const id = await issueInvoice(1);
  const s = await startServer((r) => (r.method === 'POST' ? { status: 500, body: '{}' } : null));
  try {
    const out = await runOnce({ client: asRole('render_worker'), engine, storage: supabaseStorage({ url: s.url, token: TOKEN, bucket: 'documents' }), logger: quiet(), deadlineMs: 120_000 });
    assert.equal(out.result?.rendered, 0);
    assert.equal(out.result?.retried, 1);
    assert.equal(s.files.size, 0);
    assert.equal(((await db.query<{ n: number }>('select count(*)::int as n from document_renders where document_id = $1', [id]))).rows[0]!.n, 0);
    const job = (await db.query("select status, attempts from render_jobs where document_id = $1 and status = 'queued'", [id])).rows as Record<string, any>[];
    assert.equal(job.length, 1);
  } finally { await s.stop(); }
});

test('P3 the program refuses to run as any role but render_worker, and does not touch the queue', async () => {
  await clearQueue();
  await issueInvoice(1);
  const before = ((await db.query<{ n: number }>("select count(*)::int as n from render_jobs where status = 'queued'"))).rows[0]!.n;
  const s = await startServer();
  try {
    for (const role of ['authenticated', 'anon']) {
      const log = quiet();
      const out = await runOnce({ client: asRole(role), engine, storage: supabaseStorage({ url: s.url, token: TOKEN, bucket: 'documents' }), logger: log, deadlineMs: 120_000 });
      assert.equal(out.code, 2);
      assert.deepEqual(log.events, ['ERR wrong_role']);
    }
    const superuser: SqlClient = { query: async (t, p) => ({ rows: (await db.query(t, p)).rows as Record<string, unknown>[] }) };
    assert.equal((await runOnce({ client: superuser, engine, storage: supabaseStorage({ url: s.url, token: TOKEN, bucket: 'documents' }), logger: quiet(), deadlineMs: 120_000 })).code, 2);
    const broken: SqlClient = { query: async () => { throw new Error('connection terminated: secret-host'); } };
    const log = quiet();
    assert.equal((await runOnce({ client: broken, engine, storage: supabaseStorage({ url: s.url, token: TOKEN, bucket: 'documents' }), logger: log, deadlineMs: 120_000 })).code, 2);
    assert.deepEqual(log.events, ['ERR connect_check_failed']);
    assert.equal(s.seen.length, 0);
    assert.equal(((await db.query<{ n: number }>("select count(*)::int as n from render_jobs where status = 'queued'"))).rows[0]!.n, before);
  } finally { await s.stop(); }
});

test('P4 exit codes: the database failing mid-run is 3, a run past its deadline is 4, a run that could not record a result is 1', async () => {
  const worker = asRole('render_worker');
  const failing: SqlClient = { query: async (t, p) => { if (t.includes('current_user')) return worker.query(t, p); throw new Error('server closed the connection\nunexpectedly'); } };
  const log3 = quiet();
  assert.equal((await runOnce({ client: failing, engine, storage: supabaseStorage({ url: 'http://127.0.0.1:1', token: TOKEN, bucket: 'documents' }), logger: log3, deadlineMs: 120_000 })).code, 3);
  assert.deepEqual(log3.events, ['ERR run_failed']);

  const hung: PdfEngine = { draw: () => new Promise(() => undefined), close: async () => undefined };
  await clearQueue();
  await issueInvoice(1);
  const log4 = quiet();
  const out4 = await runOnce({ client: worker, engine: hung, storage: supabaseStorage({ url: 'http://127.0.0.1:1', token: TOKEN, bucket: 'documents' }), logger: log4, deadlineMs: 300 });
  assert.equal(out4.code, 4);
  assert.deepEqual(log4.events, ['ERR run_deadline']);

  // the file is stored but the database cannot be told: the file is taken away again and the job is failed for a retry; the run is still clean
  await clearQueue();
  const id = await issueInvoice(1);
  const noRecord: SqlClient = { query: async (t, p) => { if (t.includes('render_complete')) throw new Error('RECORD_DOWN'); return worker.query(t, p); } };
  const s = await startServer();
  try {
    const out0 = await runOnce({ client: noRecord, engine, storage: supabaseStorage({ url: s.url, token: TOKEN, bucket: 'documents' }), logger: quiet(), deadlineMs: 120_000 });
    assert.deepEqual([out0.code, out0.result?.rendered, out0.result?.retried, s.files.size], [0, 0, 1, 0]);
  } finally { await s.stop(); }
  // the database cannot be told of the failure either: the job stays leased, the run is not ok (exit 1)
  await clearQueue();
  await db.exec('set session_replication_role = replica'); await db.exec("update render_jobs set status = 'queued', run_after = now() - interval '1 hour' where document_id = '" + id + "'"); await db.exec('set session_replication_role = origin');
  const allDown: SqlClient = { query: async (t, p) => { if (t.includes('render_complete') || t.includes('render_fail')) throw new Error('DB_DOWN'); return worker.query(t, p); } };
  const s1 = await startServer();
  try {
    const out2 = await runOnce({ client: allDown, engine, storage: supabaseStorage({ url: s1.url, token: TOKEN, bucket: 'documents' }), logger: quiet(), deadlineMs: 120_000 });
    assert.deepEqual([out2.code, out2.result?.unrecorded, s1.files.size], [1, 1, 0]);
  } finally { await s1.stop(); }
  // the same, but the file cannot be taken away either: a file is left behind, the run says so (exit 1)
  await clearQueue();
  await db.exec('set session_replication_role = replica'); await db.exec("update render_jobs set status = 'queued', run_after = now() - interval '1 hour' where document_id = '" + id + "'"); await db.exec('set session_replication_role = origin');
  const s2 = await startServer((r) => (r.method === 'DELETE' ? { status: 500, body: '{}' } : null));
  try {
    const log = quiet();
    const out1 = await runOnce({ client: noRecord, engine, storage: supabaseStorage({ url: s2.url, token: TOKEN, bucket: 'documents' }), logger: log, deadlineMs: 120_000 });
    assert.equal(out1.code, 1, JSON.stringify([out1, log.events]));
    assert.equal(s2.files.size, 1);
    assert.ok(log.events.includes('ERR ORPHAN_FILES'), log.events.join());
  } finally { await s2.stop(); }
});

// ---------------------------------------------------------------- reading a signature picture
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7, 6]);
const H64 = sha(PNG_BYTES);

test('S10 getSignature reads signatures/<hash>.png with the bearer token and returns the bytes; a missing file is null', async () => {
  const files = new Map<string, Buffer>([[`docs/signatures/${H64}.png`, PNG_BYTES]]);
  const server = http.createServer((req, res) => {
    const m = /^\/storage\/v1\/object\/docs\/(signatures\/[0-9a-f]{64}\.png)$/.exec(req.url ?? '');
    const f = m ? files.get(`docs/${m[1]}`) : undefined;
    if (req.method === 'GET' && f && req.headers.authorization === `Bearer ${TOKEN}` && req.headers.apikey === TOKEN) { res.setHeader('content-type', 'image/png'); res.end(f); return; }
    res.statusCode = m && req.method === 'GET' ? 400 : 404; res.end(JSON.stringify({ statusCode: '404', error: 'not_found' }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const st = supabaseStorage({ url, token: TOKEN, bucket: 'docs' });
    assert.deepEqual(new Uint8Array((await st.getSignature(H64, 1000))!), new Uint8Array(PNG_BYTES));
    assert.equal(await st.getSignature('b'.repeat(64), 1000), null);                                  // Supabase says 400 with statusCode 404 for a missing object
    await assert.rejects(() => st.getSignature(H64, 5), /SIGNATURE_ASSET_TOO_LARGE/);                   // over the limit: refused, never half read
    for (const bad of ['', 'A'.repeat(64), 'a'.repeat(63), `${H64}/../x`, `${H64}.png`]) await assert.rejects(() => st.getSignature(bad, 1000), /STORAGE_PATH_INVALID/, bad);
    await assert.rejects(() => st.getSignature(H64, 0), /STORAGE_PATH_INVALID/);
    const wrongToken = supabaseStorage({ url, token: 'other-token-0123456789', bucket: 'docs' });
    assert.equal(await wrongToken.getSignature(H64, 1000), null);                                      // the server answers as for a missing file; the worker then fails the job
  } finally { server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); }
});

test('S11 getSignature: a server error or a dead address is an error, never "missing"; a stream longer than it said is cut at the limit', async () => {
  const boom = http.createServer((_q, res) => { res.statusCode = 500; res.end('x'); });
  await new Promise<void>((r) => boom.listen(0, '127.0.0.1', r));
  const big = http.createServer((_q, res) => { res.write(Buffer.alloc(600)); res.end(Buffer.alloc(600)); });
  await new Promise<void>((r) => big.listen(0, '127.0.0.1', r));
  const at = (srv: http.Server) => `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  try {
    await assert.rejects(() => supabaseStorage({ url: at(boom), token: TOKEN, bucket: 'docs' }).getSignature(H64, 1000), /STORAGE_READ_FAILED status 500/);
    await assert.rejects(() => supabaseStorage({ url: at(big), token: TOKEN, bucket: 'docs' }).getSignature(H64, 1000), /SIGNATURE_ASSET_TOO_LARGE/);
    await assert.rejects(() => supabaseStorage({ url: 'http://127.0.0.1:1', token: TOKEN, bucket: 'docs' }).getSignature(H64, 1000), /STORAGE_READ_FAILED network/);
  } finally {
    for (const srv of [boom, big]) { srv.closeAllConnections(); await new Promise<void>((r) => srv.close(() => r())); }
  }
});
