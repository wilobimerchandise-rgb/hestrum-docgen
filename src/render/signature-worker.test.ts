// Tests for the signature cleaning worker (Playbook 11.11 step 2: the loop, its database and storage adapters, and the program that runs it).
// The storage server here is a small local HTTP server that behaves as the Supabase Storage calls are documented to behave. It is NOT the hosted
// service: see the README for what is untested. The database is the real migrations (0000 to 0029) in an in-memory PGlite, used AS the
// render_worker role and, for the Owner's side, as an authenticated Owner. Every image is SYNTHETIC, drawn here.
// Expected values are literals or are worked out here from the inputs, never read back from the code under test.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
import sharp from 'sharp';
import { PGlite } from '@electric-sql/pglite';
import { runSignatures, MAX_UPLOAD_BYTES } from './signature-worker.ts';
import type { SignatureStorage, SignatureStore, Queue, TempRead } from './signature-worker.ts';
import { parseQueue, pgSignatureStore, supabaseSignatureStorage } from './signature-io.ts';
import { parseSignatureConfig, runOnce } from './signature-main.ts';
import type { SqlClient } from './db.ts';
import type { Logger } from './worker.ts';

const sha = (b: Uint8Array | string) => crypto.createHash('sha256').update(b).digest('hex');
const TOKEN = 'secret-token-0123456789';
const T1 = '11111111-1111-4111-8111-111111111111';
const T2 = '22222222-2222-4222-8222-222222222222';
const T3 = '33333333-3333-4333-8333-333333333333';
const T4 = '44444444-4444-4444-8444-444444444444';
const tmp = (id: string) => `signature-tmp/${id}`;

// ---------------------------------------------------------------- synthetic signature photos
const STROKES = 'M60,250 C100,60 180,60 200,200 S260,330 320,180 S420,60 470,200 S560,330 640,150 L700,260';
async function photo(blur = 0): Promise<Buffer> {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1800" height="1200"><rect width="1800" height="1200" fill="rgb(243,240,230)"/>`
    + `<g transform="translate(300,350) scale(1.2)" fill="none" stroke="#1a3fa8" stroke-width="7.5" stroke-linecap="round"><path d="${STROKES}"/></g></svg>`;
  let img = sharp(Buffer.from(svg));
  if (blur > 0) img = sharp(await img.png().toBuffer()).blur(blur);
  return img.jpeg({ quality: 88 }).toBuffer();
}
const GOOD = await photo();
const BLURRY = await photo(3.5);
const POLYGLOT = Buffer.concat([GOOD, Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n')]);

// ---------------------------------------------------------------- fakes for the loop
type Log = string[];
const quiet = (): Logger & { lines: string[] } => {
  const lines: string[] = [];
  return { lines, info: (e, d) => { lines.push(JSON.stringify({ e, ...d })); }, error: (e, d) => { lines.push(JSON.stringify({ e, err: true, ...d })); } };
};
function fakes(queue: Queue, files: Record<string, TempRead | Error>) {
  const calls: Log = [];
  const stored = new Map<string, Uint8Array>();
  const store: SignatureStore = {
    async queue() { return queue; },
    async cleaned(id, s, w, h) { calls.push(`cleaned ${id} ${s} ${w}x${h}`); if (failRecord) throw new Error(failRecord); },
    async rejected(id, code) { calls.push(`rejected ${id} ${code}`); if (failRecord) throw new Error(failRecord); },
    async tempDeleted(id) { calls.push(`tempDeleted ${id}`); if (failTempDeleted) throw new Error(failTempDeleted); },
  };
  const storage: SignatureStorage = {
    async readTemp(path) { calls.push(`read ${path}`); const f = files[path]; if (f instanceof Error) throw f; return f ?? { kind: 'missing' }; },
    async putSignature(path, png) { calls.push(`put ${path}`); stored.set(path, png); },
    async removeTemp(path) { calls.push(`remove ${path}`); if (failRemove) throw new Error(failRemove); },
  };
  let failRecord = ''; let failTempDeleted = ''; let failRemove = '';
  return { store, storage, calls, stored, set: (o: { record?: string; tempDeleted?: string; remove?: string }) => { failRecord = o.record ?? ''; failTempDeleted = o.tempDeleted ?? ''; failRemove = o.remove ?? ''; } };
}
const q = (clean: string[], del: string[] = []): Queue => ({ toClean: clean.map((id) => ({ ticketId: id, uploadPath: tmp(id) })), toDelete: del.map((id) => ({ ticketId: id, uploadPath: tmp(id) })) });
const ok = (bytes: Uint8Array): TempRead => ({ kind: 'ok', bytes });

// ---------------------------------------------------------------- the loop
test('W1 a good photo: the cleaned PNG is stored under the hash of its own bytes BEFORE the database is told, then the original is deleted', async () => {
  const f = fakes(q([T1]), { [tmp(T1)]: ok(GOOD) });
  const log = quiet();
  const r = await runSignatures({ store: f.store, storage: f.storage, logger: log });
  assert.deepEqual([r.ok, r.cleaned, r.rejected, r.errors], [true, 1, 0, []]);
  assert.equal(f.stored.size, 1);
  const [path, png] = [...f.stored.entries()][0];
  assert.equal(path, `signatures/${sha(png)}.png`);                                     // the name is the hash of the stored bytes, computed here
  const meta = await sharp(png).metadata();
  assert.deepEqual([meta.format, meta.hasAlpha, meta.width! <= 900], ['png', true, true]);
  assert.deepEqual(f.calls, [`read ${tmp(T1)}`, `put ${path}`, `cleaned ${T1} ${sha(png)} ${meta.width}x${meta.height}`, `remove ${tmp(T1)}`, `tempDeleted ${T1}`]);
  assert.ok(!log.lines.some((l) => l.includes(path) || l.includes(sha(png))), 'the logs must not carry the stored file name or hash');
});

test('W2 photos that are refused: each gets its own code, nothing is stored, and the original is deleted', async () => {
  const f = fakes(q([T1, T2, T3, T4]), {
    [tmp(T1)]: ok(BLURRY), [tmp(T2)]: ok(POLYGLOT), [tmp(T3)]: { kind: 'too_large' }, [tmp(T4)]: ok(Buffer.alloc(0)),
  });
  const r = await runSignatures({ store: f.store, storage: f.storage, logger: quiet() });
  assert.deepEqual([r.ok, r.cleaned, r.rejected], [true, 0, 4]);
  assert.equal(f.stored.size, 0);
  const rejected = f.calls.filter((c) => c.startsWith('rejected'));
  assert.deepEqual(rejected, [`rejected ${T1} BLURRY`, `rejected ${T2} TRAILING_DATA`, `rejected ${T3} FILE_TOO_LARGE`, `rejected ${T4} EMPTY_FILE`]);
  for (const id of [T1, T2, T3, T4]) assert.ok(f.calls.includes(`remove ${tmp(id)}`) && f.calls.includes(`tempDeleted ${id}`), id);
});

test('W3 an upload that has not arrived yet is left alone: nothing recorded, nothing deleted', async () => {
  const f = fakes(q([T1]), {});
  const r = await runSignatures({ store: f.store, storage: f.storage, logger: quiet() });
  assert.deepEqual([r.ok, r.waiting, r.cleaned, r.rejected], [true, 1, 0, 0]);
  assert.deepEqual(f.calls, [`read ${tmp(T1)}`]);
});

test('W4 a queue row that names any path but signature-tmp/<its own id> is skipped without a single storage call', async () => {
  const evil: Queue = { toClean: [
    { ticketId: T1, uploadPath: 'signatures/' + 'a'.repeat(64) + '.png' }, { ticketId: T2, uploadPath: `signature-tmp/${T1}` },
    { ticketId: T3, uploadPath: `signature-tmp/../pdf/${T3}` }, { ticketId: 'not-a-uuid', uploadPath: 'signature-tmp/not-a-uuid' },
  ], toDelete: [{ ticketId: T4, uploadPath: `pdf/${T4}/1-1.pdf` }] };
  const f = fakes(evil, {});
  const r = await runSignatures({ store: f.store, storage: f.storage, logger: quiet() });
  assert.deepEqual(f.calls, []);
  assert.deepEqual([r.ok, r.skipped, r.cleaned], [false, 5, 0]);
});

test('W5 one ticket failing does not stop the others, and is not turned into a refusal', async () => {
  const f = fakes(q([T1, T2]), { [tmp(T1)]: new Error('STORAGE_READ_FAILED status 500'), [tmp(T2)]: ok(GOOD) });
  const r = await runSignatures({ store: f.store, storage: f.storage, logger: quiet() });
  assert.deepEqual([r.ok, r.cleaned, r.rejected, r.errors], [false, 1, 0, [`ticket_failed ${T1.slice(0, 8)}`]]);
  assert.ok(!f.calls.some((c) => c.startsWith('rejected')), 'a storage fault must never reject the Owner\'s signature');
  assert.ok(!f.calls.includes(`remove ${tmp(T1)}`), 'the original of an unprocessed ticket stays for the next run');
});

test('W6 a crash inside the image code leaves the ticket waiting (tried again next run), not refused', async () => {
  const f = fakes(q([T1]), { [tmp(T1)]: ok(GOOD) });
  const r = await runSignatures({ store: f.store, storage: f.storage, logger: quiet(), clean: async () => { throw new Error('boom'); } });
  assert.deepEqual([r.ok, r.cleaned, r.rejected, r.errors], [false, 0, 0, [`clean_crashed ${T1.slice(0, 8)}`]]);
  assert.deepEqual(f.calls, [`read ${tmp(T1)}`]);
});

test('W7 a ticket that ran out of time or was finished by another run while this one worked is counted as stale, not as an error; its file is kept', async () => {
  for (const code of ['TICKET_EXPIRED', 'TICKET_NOT_WAITING']) {
    const f = fakes(q([T1]), { [tmp(T1)]: ok(GOOD) });
    f.set({ record: code });
    const r = await runSignatures({ store: f.store, storage: f.storage, logger: quiet() });
    assert.deepEqual([r.ok, r.stale, r.cleaned, r.errors], [true, 1, 0, []], code);
    assert.equal(f.stored.size, 1, 'the cleaned file is content-addressed and may belong to an earlier version, so it is never deleted');
  }
  const f = fakes(q([T1]), { [tmp(T1)]: ok(GOOD) });
  f.set({ record: 'RESULT_INVALID' });
  const r = await runSignatures({ store: f.store, storage: f.storage, logger: quiet() });
  assert.deepEqual([r.ok, r.errors], [false, [`record_failed ${T1.slice(0, 8)}`]]);
});

test('W8 the sweep removes originals of finished tickets and tells the database; a failed removal is not recorded as done', async () => {
  const f = fakes(q([], [T1, T2]), {});
  const r = await runSignatures({ store: f.store, storage: f.storage, logger: quiet() });
  assert.deepEqual([r.ok, r.swept], [true, 2]);
  assert.deepEqual(f.calls, [`remove ${tmp(T1)}`, `tempDeleted ${T1}`, `remove ${tmp(T2)}`, `tempDeleted ${T2}`]);
  const g = fakes(q([], [T1]), {});
  g.set({ remove: 'STORAGE_REMOVE_FAILED status 500' });
  const rg = await runSignatures({ store: g.store, storage: g.storage, logger: quiet() });
  assert.deepEqual([rg.ok, rg.swept, rg.errors], [false, 0, [`sweep_failed ${T1.slice(0, 8)}`]]);
  assert.ok(!g.calls.some((c) => c.startsWith('tempDeleted')));
  const h = fakes(q([], [T1]), {});
  h.set({ tempDeleted: 'TICKET_STILL_OPEN' });
  assert.deepEqual((await runSignatures({ store: h.store, storage: h.storage, logger: quiet() })).ok, true);
});

test('W9 a failed removal right after a good result is deferred to the sweep, and the result stays recorded', async () => {
  const f = fakes(q([T1]), { [tmp(T1)]: ok(GOOD) });
  f.set({ remove: 'STORAGE_REMOVE_FAILED status 500' });
  const log = quiet();
  const r = await runSignatures({ store: f.store, storage: f.storage, logger: log });
  assert.deepEqual([r.ok, r.cleaned], [true, 1]);
  assert.ok(log.lines.some((l) => l.includes('temp_delete_deferred')));
});

test('W10 a run that is told to stop does not start another ticket', async () => {
  const stop = new AbortController();
  const f = fakes(q([T1, T2]), { [tmp(T1)]: ok(GOOD), [tmp(T2)]: ok(GOOD) });
  const r = await runSignatures({ store: f.store, storage: f.storage, logger: quiet(), clean: async (b) => { stop.abort(); const { cleanSignature } = await import('./signature.ts'); return cleanSignature(b); }, signal: stop.signal });
  assert.equal(r.cleaned, 1);
  assert.ok(!f.calls.includes(`read ${tmp(T2)}`));
});

test('W11 a reject code that is not a plain code (from a faulty cleaner) is never sent to the database', async () => {
  const f = fakes(q([T1]), { [tmp(T1)]: ok(GOOD) });
  const r = await runSignatures({ store: f.store, storage: f.storage, logger: quiet(), clean: async () => ({ ok: false, code: 'bad code; drop table' as never, measures: {} }) });
  assert.deepEqual([r.ok, r.rejected, r.errors], [false, 0, [`reject_code_invalid ${T1.slice(0, 8)}`]]);
  assert.ok(!f.calls.some((c) => c.startsWith('rejected')));
});

test('W12 a run told to stop does not start the sweep either', async () => {
  const stop = new AbortController(); stop.abort();
  const f = fakes(q([T1], [T2]), { [tmp(T1)]: ok(GOOD) });
  const r = await runSignatures({ store: f.store, storage: f.storage, logger: quiet(), signal: stop.signal });
  assert.deepEqual([f.calls, r.ok], [[], true]);
});

// ---------------------------------------------------------------- the queue answer
test('Q1 the queue answer is checked: anything malformed throws, and nothing is guessed', () => {
  assert.deepEqual(parseQueue({ to_clean: [{ ticket_id: T1, upload_path: tmp(T1), expires_at: 'x' }], to_delete: [] }), { toClean: [{ ticketId: T1, uploadPath: tmp(T1) }], toDelete: [] });
  for (const bad of [null, [], 'x', {}, { to_clean: [], to_delete: 'x' }, { to_clean: [{ ticket_id: 'x', upload_path: 'y' }], to_delete: [] }, { to_clean: [{ ticket_id: T1 }], to_delete: [] },
    { to_clean: Array.from({ length: 201 }, () => ({ ticket_id: T1, upload_path: tmp(T1) })), to_delete: [] }]) {
    assert.throws(() => parseQueue(bad), /SIGNATURE_QUEUE_INVALID/);
  }
});

// ---------------------------------------------------------------- a local storage server
type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders; body: Buffer };
function startServer(handler: (req: Seen, files: Map<string, Buffer>, res: http.ServerResponse) => boolean) {
  const files = new Map<string, Buffer>(); const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const r: Seen = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks) };
      seen.push(r);
      if (handler(r, files, res)) return;
      res.setHeader('content-type', 'application/json');
      const m = /^\/storage\/v1\/object\/([^/]+)\/(.+)$/.exec(r.url);
      if (r.method === 'GET' && m) { const f = files.get(`${m[1]}/${m[2]}`); if (!f) { res.statusCode = 400; res.end(JSON.stringify({ statusCode: '404', error: 'not_found' })); return; } res.setHeader('content-type', 'application/octet-stream'); res.end(f); return; }
      if (r.method === 'POST' && m) {
        const key = `${m[1]}/${m[2]}`;
        if (files.has(key) && r.headers['x-upsert'] !== 'true') { res.statusCode = 400; res.end(JSON.stringify({ statusCode: '409', error: 'Duplicate' })); return; }
        files.set(key, r.body); res.end(JSON.stringify({ Id: 'id', Key: key })); return;
      }
      if (r.method === 'DELETE' && /^\/storage\/v1\/object\/[^/]+$/.test(r.url)) {
        const bucket = r.url.split('/').pop(); for (const p of JSON.parse(r.body.toString()).prefixes as string[]) files.delete(`${bucket}/${p}`);
        res.end('[]'); return;
      }
      res.statusCode = 404; res.end('{}');
    });
  });
  return new Promise<{ url: string; files: Map<string, Buffer>; seen: Seen[]; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      resolve({ url: `http://127.0.0.1:${port}`, files, seen, close: () => new Promise((done) => { server.closeAllConnections(); server.close(() => done()); }) });
    });
  });
}
const store0 = (url: string) => supabaseSignatureStorage({ url, token: TOKEN, bucket: 'documents' });

test('S1 reading an upload: the bytes come back; a missing object is "missing" (404, or 400 that says 404); a fault throws without the token', async () => {
  const s = await startServer(() => false);
  try {
    s.files.set(`documents/${tmp(T1)}`, GOOD);
    const st = store0(s.url);
    const got = await st.readTemp(tmp(T1), MAX_UPLOAD_BYTES);
    assert.equal(got.kind, 'ok'); assert.ok(got.kind === 'ok' && Buffer.from(got.bytes).equals(GOOD));
    assert.equal(s.seen[0].headers.authorization, `Bearer ${TOKEN}`);
    assert.deepEqual(await st.readTemp(tmp(T2), MAX_UPLOAD_BYTES), { kind: 'missing' });
    const before = s.seen.length;
    for (const bad of [`signatures/${'a'.repeat(64)}.png`, 'signature-tmp/x', `signature-tmp/${T1}/../${T2}`, `pdf/${T1}/1-1.pdf`]) await assert.rejects(() => st.readTemp(bad, 100), /STORAGE_PATH_INVALID/, bad);
    assert.equal(s.seen.length, before, 'no request for a refused name');
  } finally { await s.close(); }
  const s404 = await startServer((_r, _f, res) => { res.statusCode = 404; res.end('{}'); return true; });
  try { assert.deepEqual(await store0(s404.url).readTemp(tmp(T1), 100), { kind: 'missing' }); } finally { await s404.close(); }
  const s500 = await startServer((_r, _f, res) => { res.statusCode = 500; res.end(TOKEN); return true; });
  try {
    await assert.rejects(() => store0(s500.url).readTemp(tmp(T1), 100), (e: Error) => /STORAGE_READ_FAILED status 500/.test(e.message) && !e.message.includes(TOKEN));
  } finally { await s500.close(); }
});

test('S2 reading an upload is size-limited: a declared size over the limit is never downloaded; a stream that lies is cut', async () => {
  const big = Buffer.alloc(2000, 7);
  const s = await startServer(() => false);
  try {
    s.files.set(`documents/${tmp(T1)}`, big);
    assert.deepEqual(await store0(s.url).readTemp(tmp(T1), 1999), { kind: 'too_large' });
    const exact = await store0(s.url).readTemp(tmp(T1), 2000);
    assert.ok(exact.kind === 'ok' && exact.bytes.length === 2000);
  } finally { await s.close(); }
  const liar = await startServer((_r, _f, res) => {                                  // chunked, no content-length
    res.setHeader('content-type', 'application/octet-stream'); res.write(Buffer.alloc(800)); res.write(Buffer.alloc(800)); res.end(Buffer.alloc(800)); return true;
  });
  try { assert.deepEqual(await store0(liar.url).readTemp(tmp(T1), 1500), { kind: 'too_large' }); } finally { await liar.close(); }
});

test('S3 storing a signature: image/png, never overwrites, the same content again is fine, a wrong answer fails; odd names are refused before any request', async () => {
  const png = Buffer.from('synthetic png bytes');
  const path = `signatures/${sha(png)}.png`;
  const s = await startServer(() => false);
  try {
    const st = store0(s.url);
    await st.putSignature(path, png);
    assert.equal(s.seen[0].headers['content-type'], 'image/png');
    assert.equal(s.seen[0].headers['x-upsert'], 'false');
    assert.ok(s.files.get(`documents/${path}`)?.equals(png));
    await st.putSignature(path, png);                                                    // the duplicate answer is accepted
    assert.equal(s.files.size, 1);
    const before = s.seen.length;
    for (const bad of ['signatures/x.png', `signatures/${sha(png)}.jpg`, `signatures/../${sha(png)}.png`, `pdf/${T1}/1.pdf`, tmp(T1)]) {
      await assert.rejects(() => st.putSignature(bad, png), /STORAGE_PATH_INVALID/, bad);
    }
    await assert.rejects(() => st.putSignature(path, new Uint8Array(0)), /STORAGE_UPLOAD_INVALID/);
    assert.equal(s.seen.length, before, 'no request for a refused name');
  } finally { await s.close(); }
  const wrong = await startServer((_r, _f, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ Key: 'documents/other.png' })); return true; });
  try { await assert.rejects(() => store0(wrong.url).putSignature(path, png), /STORAGE_UPLOAD_FAILED answer/); } finally { await wrong.close(); }
  const down = await startServer((_r, _f, res) => { res.statusCode = 503; res.end(TOKEN); return true; });
  try { await assert.rejects(() => store0(down.url).putSignature(path, png), (e: Error) => /status 503/.test(e.message) && !e.message.includes(TOKEN)); } finally { await down.close(); }
});

test('S4 removing an upload: only signature-tmp/<id> names; a missing file is fine; a fault throws', async () => {
  const s = await startServer(() => false);
  try {
    s.files.set(`documents/${tmp(T1)}`, GOOD);
    const st = store0(s.url);
    await st.removeTemp(tmp(T1));
    assert.equal(s.files.size, 0);
    await st.removeTemp(tmp(T1));                                                        // already gone
    assert.deepEqual(JSON.parse(s.seen[0].body.toString()), { prefixes: [tmp(T1)] });
    const before = s.seen.length;
    for (const bad of [`signatures/${'a'.repeat(64)}.png`, 'signature-tmp/x', `signature-tmp/${T1}/../${T2}`, `pdf/${T1}/1-1.pdf`]) await assert.rejects(() => st.removeTemp(bad), /STORAGE_PATH_INVALID/, bad);
    assert.equal(s.seen.length, before);
  } finally { await s.close(); }
  const down = await startServer((_r, _f, res) => { res.statusCode = 500; res.end('{}'); return true; });
  try { await assert.rejects(() => store0(down.url).removeTemp(tmp(T1)), /STORAGE_REMOVE_FAILED status 500/); } finally { await down.close(); }
});

test('S5 settings are checked: a bad address, token or bucket name is refused, and a timed-out server is an error, not a hang', async () => {
  for (const opts of [{ url: 'ftp://x', token: 't', bucket: 'documents' }, { url: 'https://a.example', token: '', bucket: 'documents' }, { url: 'https://a.example', token: 'a b', bucket: 'documents' }, { url: 'https://a.example', token: 't', bucket: 'Bad Bucket' }]) {
    assert.throws(() => supabaseSignatureStorage(opts));
  }
  const slow = await startServer(() => true);                                          // never answers
  try {
    await assert.rejects(() => supabaseSignatureStorage({ url: slow.url, token: TOKEN, bucket: 'documents', readTimeoutMs: 100 }).readTemp(tmp(T1), 100), /STORAGE_READ_FAILED timeout/);
  } finally { await slow.close(); }
});

// ---------------------------------------------------------------- the real database, the real cleaning and a storage server, end to end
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
const asRole = (role: string): SqlClient => ({
  query: async (text, params) => { await db.exec(`set role ${role}`); try { return { rows: (await db.query(text, params)).rows as Record<string, unknown>[] }; } finally { await db.exec('reset role'); } },
});
const ticketRow = async (id: string) => (await db.query('select status, reject_code, result_sha256, result_width, result_height, temp_deleted_at from signature_tickets where id = $1', [id])).rows[0] as Record<string, any>;

test('E1 end to end: the Owner asks for an upload, the phone uploads, the worker cleans it, and the Owner can then save exactly that signature', async () => {
  const s = await startServer(() => false);
  try {
    const prep = (await owner('select prepare_signature_upload() as r'))[0].r;
    const id = prep.ticket_id as string;
    assert.equal(prep.upload_path, tmp(id));
    s.files.set(`documents/${prep.upload_path}`, GOOD);                                  // the phone's upload
    const log = quiet();
    const out = await runOnce({ client: asRole('render_worker'), storage: store0(s.url), logger: log, deadlineMs: 60_000 });
    assert.equal(out.code, 0, JSON.stringify(out.result) + log.lines.join('\n'));
    assert.deepEqual([out.result!.cleaned, out.result!.rejected], [1, 0]);
    const row = await ticketRow(id);
    assert.equal(row.status, 'cleaned');
    assert.ok(row.temp_deleted_at, 'the original is recorded as deleted');
    assert.ok(![...s.files.keys()].some((k) => k.includes('signature-tmp')), 'the original is gone from storage');
    const [key, bytes] = [...s.files.entries()].find(([k]) => k.startsWith('documents/signatures/'))!;
    assert.equal(key, `documents/signatures/${sha(bytes)}.png`);
    assert.equal(row.result_sha256, sha(bytes));
    const meta = await sharp(bytes).metadata();
    assert.deepEqual([row.result_width, row.result_height], [meta.width, meta.height]);
    // the Owner's save accepts this ticket, and the version points at the stored file
    await owner('select save_signature($1)', [id]);
    const v = (await db.query('select sha256, path, width, height from signature_versions')).rows as Record<string, any>[];
    assert.deepEqual(v, [{ sha256: sha(bytes), path: `signatures/${sha(bytes)}.png`, width: meta.width, height: meta.height }]);
    // a second run has nothing left to do
    const again = await runOnce({ client: asRole('render_worker'), storage: store0(s.url), logger: quiet(), deadlineMs: 60_000 });
    assert.deepEqual([again.code, again.result!.cleaned, again.result!.swept], [0, 0, 0]);
  } finally { await s.close(); }
});

test('E2 end to end: a blurry photo is refused with its code in the ticket, no signature file is stored, and the Owner cannot save it', async () => {
  const s = await startServer(() => false);
  try {
    const id = (await owner('select prepare_signature_upload() as r'))[0].r.ticket_id as string;
    s.files.set(`documents/${tmp(id)}`, BLURRY);
    const out = await runOnce({ client: asRole('render_worker'), storage: store0(s.url), logger: quiet(), deadlineMs: 60_000 });
    assert.equal(out.code, 0);
    const row = await ticketRow(id);
    assert.deepEqual([row.status, row.reject_code, row.result_sha256, !!row.temp_deleted_at], ['rejected', 'BLURRY', null, true]);
    assert.equal([...s.files.keys()].length, 0, 'neither the original nor any signature is left');
    await assert.rejects(() => owner('select save_signature($1)', [id]), /TICKET_REJECTED/);
  } finally { await s.close(); }
});

test('E3 end to end: a ticket whose upload never arrives stays waiting, then expires, and the sweep records it as deleted', async () => {
  const s = await startServer(() => false);
  try {
    const id = (await owner('select prepare_signature_upload() as r'))[0].r.ticket_id as string;
    const idle = await runOnce({ client: asRole('render_worker'), storage: store0(s.url), logger: quiet(), deadlineMs: 60_000 });
    assert.deepEqual([idle.code, idle.result!.waiting], [0, 1]);
    assert.equal((await ticketRow(id)).status, 'waiting');
    await db.exec('set session_replication_role = replica');
    await db.exec(`update signature_tickets set requested_at = now() - interval '11 minutes', expires_at = now() - interval '1 minute' where id = '${id}'`);
    await db.exec('set session_replication_role = origin');
    const swept = await runOnce({ client: asRole('render_worker'), storage: store0(s.url), logger: quiet(), deadlineMs: 60_000 });
    assert.deepEqual([swept.code, swept.result!.swept], [0, 1]);
    assert.ok((await ticketRow(id)).temp_deleted_at);
  } finally { await s.close(); }
});

test('E4 end to end: the worker can read the queue and record results, and nothing else in the signature tables', async () => {
  const w = asRole('render_worker');
  assert.ok(parseQueue((await w.query('select signature_worker_queue() as r')).rows[0].r));
  for (const sql of ['select * from signature_tickets', 'select * from signature_settings', 'select created_by from signature_versions']) {
    await assert.rejects(() => w.query(sql), /permission denied/, sql);
  }
  const store = pgSignatureStore(w);
  await assert.rejects(() => store.cleaned(T1, 'a'.repeat(64), 100, 100), /TICKET_NOT_FOUND/);
  await assert.rejects(() => store.rejected(T1, 'BLURRY'), /TICKET_NOT_FOUND/);
});

// ---------------------------------------------------------------- the program
test('M1 the program refuses to run as any role but render_worker, and touches nothing', async () => {
  const s = await startServer(() => false);
  try {
    const id = (await owner('select prepare_signature_upload() as r'))[0].r.ticket_id as string;
    s.files.set(`documents/${tmp(id)}`, GOOD);
    const log = quiet();
    for (const role of ['authenticated', 'anon']) {
      const out = await runOnce({ client: asRole(role), storage: store0(s.url), logger: log, deadlineMs: 60_000 });
      assert.equal(out.code, 2, role);
    }
    assert.equal((await ticketRow(id)).status, 'waiting');
    assert.equal(s.seen.length, 0, 'no storage request was made');
  } finally { await s.close(); }
});

test('M2 exit codes: a database fault mid-run is 3, a run past its deadline is 4, a ticket that could not be handled is 1', async () => {
  const roleOk = (extra: (text: string) => Promise<{ rows: Record<string, unknown>[] }> | null): SqlClient => ({
    query: async (text) => (/current_user/.test(text) ? { rows: [{ u: 'render_worker' }] } : (await extra(text)) ?? { rows: [] }),
  });
  const st: SignatureStorage = { async readTemp() { return { kind: 'missing' }; }, async putSignature() {}, async removeTemp() {} };
  const down = await runOnce({ client: roleOk(() => Promise.reject(new Error('connection lost'))), storage: st, logger: quiet(), deadlineMs: 60_000 });
  assert.equal(down.code, 3);
  const slow = await runOnce({ client: roleOk(() => new Promise(() => undefined)), storage: st, logger: quiet(), deadlineMs: 50 });
  assert.equal(slow.code, 4);
  const bad = await runOnce({ client: roleOk(() => Promise.resolve({ rows: [{ r: { to_clean: [{ ticket_id: T1, upload_path: 'signatures/x' }], to_delete: [] } }] })), storage: st, logger: quiet(), deadlineMs: 60_000 });
  assert.equal(bad.code, 1);
  const none = await runOnce({ client: roleOk(() => Promise.resolve({ rows: [{ r: { to_clean: [], to_delete: [] } }] })), storage: st, logger: quiet(), deadlineMs: 60_000 });
  assert.equal(none.code, 0);
});

test('M3 settings come from environment variables; a problem names the variable and never prints a value', () => {
  const GOOD_ENV = { RENDER_DATABASE_URL: 'postgresql://render_worker.proj:pw@db.example:6543/postgres', SUPABASE_URL: 'https://abcd.supabase.co', STORAGE_TOKEN: TOKEN, STORAGE_BUCKET: 'documents' };
  assert.deepEqual(parseSignatureConfig(GOOD_ENV), { databaseUrl: GOOD_ENV.RENDER_DATABASE_URL, supabaseUrl: GOOD_ENV.SUPABASE_URL, storageToken: TOKEN, bucket: 'documents', deadlineMs: 120_000 });
  assert.equal(parseSignatureConfig({ ...GOOD_ENV, SIGNATURE_DEADLINE_MS: '10000' }).deadlineMs, 10_000);
  for (const [name, value] of [['RENDER_DATABASE_URL', 'mysql://x'], ['SUPABASE_URL', 'ftp://x'], ['STORAGE_TOKEN', 'a b'], ['STORAGE_BUCKET', 'Bad Bucket'], ['SIGNATURE_DEADLINE_MS', '9999'], ['SIGNATURE_DEADLINE_MS', '600001'], ['SIGNATURE_DEADLINE_MS', 'abc']] as const) {
    assert.throws(() => parseSignatureConfig({ ...GOOD_ENV, [name]: value }), (e: Error) => e.message === `CONFIG_INVALID ${name}`, `${name}=${value}`);
  }
  assert.throws(() => parseSignatureConfig({}), (e: Error) => e.message === 'CONFIG_INVALID RENDER_DATABASE_URL, SUPABASE_URL, STORAGE_TOKEN, STORAGE_BUCKET');
});

after(async () => { await db.close(); });
