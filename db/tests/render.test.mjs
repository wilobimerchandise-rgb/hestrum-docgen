// PDF render worker contract (Playbook 7.3). The worker is simulated by calling the three functions as the `render_worker` role.
// Expected values are literals or computed here in JavaScript.
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';

const OWNER = '00000000-0000-0000-0000-0000000000a1';
const STAFF = '00000000-0000-0000-0000-0000000000a2';
const NOBODY = '00000000-0000-0000-0000-000000000099';
const db = new PGlite();
let passed = 0;

const nowSec = () => Math.floor(Date.now() / 1000);
const as = async (uid, role, fn, mfaAgeSec = 10) => {
  const claims = { aal: 'aal2', amr: [{ method: 'totp', timestamp: nowSec() - mfaAgeSec }] };
  await db.exec(`select set_config('app.uid', '${uid}', false)`);
  await db.exec(`select set_config('request.jwt.claims', '${JSON.stringify(claims)}', false)`);
  if (role) await db.exec(`set role ${role}`);
  try { return await fn(); } finally {
    if (role) await db.exec('reset role');
    await db.exec(`select set_config('app.uid', '', false)`);
    await db.exec(`select set_config('request.jwt.claims', '', false)`);
  }
};
const q = async (sql, params) => (await db.query(sql, params)).rows;
const t = async (name, fn) => { await fn(); passed++; console.log('ok  -', name); };
const who = (uid) => (sql, params, age) => as(uid, 'authenticated', () => q(sql, params), age);
const owner = who(OWNER); const staff = who(STAFF);
const wk = (sql, params) => as(OWNER, 'render_worker', () => q(sql, params));
const anon = (sql, params) => as(NOBODY, 'anon', () => q(sql, params));
const svc = (sql, params) => as(NOBODY, 'service_role', () => q(sql, params));
const setSub = (periodEnd) => db.exec(`delete from subscription; insert into subscription(plan, current_period_end) values ('annual', '${periodEnd}')`);
const hex = () => crypto.randomBytes(32).toString('hex');

await db.exec(`
  create schema auth;
  create table auth.users(id uuid primary key);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('app.uid', true), '')::uuid $$;
  create role anon nologin; create role authenticated nologin; create role service_role nologin;
  grant usage on schema auth to anon, authenticated;
  grant execute on function auth.uid() to anon, authenticated;
  insert into auth.users(id) values ('${OWNER}'), ('${STAFF}');
`);
for (const f of fs.readdirSync(new URL('../migrations/', import.meta.url)).sort()) {
  await db.exec(fs.readFileSync(new URL(`../migrations/${f}`, import.meta.url), 'utf8'));
}
await db.exec(`
  insert into commercial_config(trial_days, grace_days, reminder_days, price_notice_days) values (14, 7, '{30,7,1}', 30);
  insert into plan_prices(effective_from, annual_fee_kobo) values ('2000-01-01', 100000000);
  insert into profiles(user_id, full_name, role, role_id) values ('${OWNER}', 'Ngozi Eze', 'owner', (select id from roles where is_owner));
  insert into business_settings(business_name, address, registration_number, tin, vat_enabled, vat_rate_bp, bank_name, account_name, account_number)
    values ('Hestrum Projects & Services Limited', '12 Example Road, Port Harcourt, Rivers State', 'RC 0000000', '00000000-0001', false, 750,
            'Example Bank Plc', 'Hestrum Projects & Services Limited', '0000000000');
`);
await setSub('2099-01-01T00:00:00Z');
await owner('select assign_role($1, $2, $3)', [STAFF, 'Chinedu Eze', (await q("select id from roles where name = 'Staff'"))[0].id]);

const K = (await owner('select create_customer($1, $2) as id', ['Adaeze Okafor Ventures', '45 Sample Street, Port Harcourt']))[0].id;
const mkInvoice = async (unit = 500000) => {
  const body = { doc_type: 'invoice', customer_id: K, payment_terms_days: 14, vat_enabled: false, lines: [{ description: 'Item', qty_milli: '2000', unit_kobo: String(unit) }] };
  const id = (await owner('select save_draft($1, $2::jsonb) as r', [null, JSON.stringify(body)]))[0].r.id;
  await owner('select approve_and_issue($1)', [id]);
  return (await q('select * from documents where id = $1', [id]))[0];
};
const job = async (docId, reason = 'issue') => (await q('select * from render_jobs where document_id = $1 and reason = $2 order by id desc limit 1', [docId, reason]))[0];
const claim = async () => (await wk('select render_claim_job() as r'))[0].r;
// Claim until the wanted document's job comes out; other jobs claimed on the way are put back, deferred by an hour.
const claimFor = async (docId) => {
  for (let k = 0; k < 30; k++) {
    const x = await claim();
    if (!x) return null;
    if (x.document.id === docId) return x;
    await db.exec(`update render_jobs set status = 'queued', locked_until = null, attempts = ${x.attempt - 1}, run_after = now() + interval '1 hour' where id = ${x.job_id}`);
  }
  return null;
};
const pick = (o, k, d) => (k in o ? o[k] : d);
const done = (c, over = {}) => wk('select render_complete($1, $2, $3, $4, $5, $6, $7) as r',
  [pick(over, 'job', c.job_id), pick(over, 'attempt', c.attempt), pick(over, 'hash', c.snapshot_hash), pick(over, 'path', `pdf/${c.document.id}/${c.document.number}.pdf`),
    pick(over, 'pages', 1), pick(over, 'pdf', hex()), pick(over, 'text', 'a'.repeat(64))]).then((r) => r[0].r);
const fail = (c, err = 'chromium crashed') => wk('select render_fail($1, $2, $3) as r', [c.job_id, c.attempt, err]).then((r) => r[0].r);
const due = (id) => db.exec(`update render_jobs set run_after = now() - interval '1 second' where id = ${id}`);
const counts = async () => (await q(`select (select count(*) from document_renders)::int as r, (select count(*) from document_pdfs)::int as p,
  (select count(*) from owner_alerts)::int as a, (select count(*) from render_jobs where status = 'done')::int as d`))[0];
const alerts = async (kind) => q('select * from owner_alerts where kind = $1 order by id', [kind]);

const invA = await mkInvoice(); const invB = await mkInvoice(); const invC = await mkInvoice();

await t('R1 privileges: the worker role calls four functions and touches no table; nobody else can call them', async () => {
  const id = '11111111-1111-1111-1111-111111111111';
  for (const sql of ['select * from documents', 'select * from render_jobs', 'select * from document_renders', 'select * from document_pdfs', 'select * from owner_alerts',
    'select * from business_settings', 'update render_jobs set status = $$done$$', 'insert into document_pdfs(document_id, storage_path, page_count) values (gen_random_uuid(), $$x$$, 1)',
    'select create_share_link(gen_random_uuid(), null)', 'select request_rerender(gen_random_uuid())', "select render_alert_once(1)"]) {
    await assert.rejects(() => wk(sql), /permission denied/, sql);
  }
  for (const sql of ['select render_claim_job()', 'select render_complete(1, 1, repeat($$a$$, 64), $$pdf/x/y.pdf$$, 1, repeat($$a$$, 64), repeat($$a$$, 64))', 'select render_fail(1, 1, $$x$$)', 'select render_check_stuck()']) {
    await assert.rejects(() => owner(sql), /permission denied/, sql);
    await assert.rejects(() => staff(sql), /permission denied/, sql);
    await assert.rejects(() => anon(sql), /permission denied/, sql);
  }
  for (const sql of [`select request_rerender('${id}')`, `select document_pdf_status('${id}')`]) await assert.rejects(() => anon(sql), /permission denied/, sql);
  for (const sql of ['select * from document_renders', 'insert into document_renders(document_id, job_id, attempt, snapshot_hash, storage_path, page_count, pdf_sha256, text_sha256, is_first, verified) values (gen_random_uuid(), 1, 1, repeat($$a$$, 64), $$x$$, 1, repeat($$a$$, 64), repeat($$a$$, 64), true, true)']) {
    if (sql.startsWith('select')) assert.equal((await staff(sql)).length, 0);
    else await assert.rejects(() => owner(sql), /permission denied/);
  }
  assert.equal((await wk('select render_check_stuck() as n'))[0].n, 0);                                // allowed, and nothing is old
});

await t('R2 claim: oldest due job first with the frozen snapshot; leased for 5 minutes; nothing else due returns null; an expired lease is taken over', async () => {
  const c1 = await claim();
  assert.equal(c1.attempt, 1);
  assert.equal(c1.reason, 'issue');
  assert.equal(c1.document.id, invA.id);                                                                 // issued first, claimed first
  assert.deepEqual([c1.document.type, c1.document.status, c1.document.number], ['invoice', 'issued', invA.number]);
  assert.equal(c1.snapshot_hash, invA.snapshot_hash);
  assert.deepEqual(c1.snapshot, invA.snapshot);
  const j = await job(invA.id);
  assert.deepEqual([j.status, j.attempts], ['running', 1]);
  const lease = new Date(c1.lease_until).getTime();
  assert.ok(Math.abs(lease - (Date.now() + 5 * 60 * 1000)) < 30000);
  assert.equal(j.locked_until.getTime() - Date.now() > 4 * 60 * 1000, true);
  const c2 = await claim();                                                                              // a second worker gets the next job, never the leased one
  assert.equal(c2.document.id, invB.id);
  const c3 = await claim();
  assert.equal(c3.document.id, invC.id);
  assert.equal(await claim(), null);                                                                     // everything is leased
  // Future run_after is not due; an unexpired lease is not taken.
  await db.exec(`update render_jobs set status = 'queued', run_after = now() + interval '10 minutes', locked_until = null where id = ${c3.job_id}`);
  assert.equal(await claim(), null);
  // A crashed worker: the lease runs out and the job is claimed again as attempt 2.
  await db.exec(`update render_jobs set locked_until = now() - interval '1 second' where id = ${c1.job_id}`);
  const again = await claim();
  assert.deepEqual([again.job_id, again.attempt], [c1.job_id, 2]);
  assert.equal((await job(invA.id)).attempts, 2);
  // The first worker's late answer is refused: it no longer owns the job.
  await assert.rejects(() => done(c1), /JOB_SUPERSEDED/);
  await assert.rejects(() => fail(c1), /JOB_SUPERSEDED/);
  // Put the other two back for the next groups.
  await db.exec(`update render_jobs set status = 'queued', locked_until = null, attempts = 0, run_after = now() - interval '1 second' where id in (${c2.job_id}, ${c3.job_id})`);
  await db.exec(`update render_jobs set status = 'queued', locked_until = null, attempts = 0, run_after = now() - interval '1 second' where id = ${c1.job_id}`);
});

await t('R3 complete (first render): records the PDF with its hash, unlocks sharing, and refuses stale, mis-pathed or malformed results', async () => {
  const c = await claimFor(invA.id);
  assert.equal(c.document.id, invA.id);
  const before = await counts();
  const bad = [[{ hash: hex() }, /RENDER_STALE/], [{ hash: null }, /RENDER_STALE/], [{ path: `pdf/${invB.id}/x.pdf` }, /STORAGE_PATH_INVALID/],
    [{ path: `pdf/${invA.id}/../${invB.id}/x.pdf` }, /STORAGE_PATH_INVALID/], [{ path: `pdf/${invA.id}/sub/x.pdf` }, /STORAGE_PATH_INVALID/], [{ path: `pdf/${invA.id}/x.exe` }, /STORAGE_PATH_INVALID/],
    [{ path: `other/${invA.id}/x.pdf` }, /STORAGE_PATH_INVALID/], [{ path: `/pdf/${invA.id}/x.pdf` }, /STORAGE_PATH_INVALID/], [{ path: null }, /STORAGE_PATH_INVALID/], [{ path: `pdf/${invA.id}/${'x'.repeat(101)}.pdf` }, /STORAGE_PATH_INVALID/],
    [{ pages: 0 }, /RENDER_INVALID/], [{ pages: null }, /RENDER_INVALID/], [{ pdf: 'abc' }, /RENDER_INVALID/], [{ pdf: 'A'.repeat(64) }, /RENDER_INVALID/], [{ text: null }, /RENDER_INVALID/], [{ text: 'g'.repeat(64) }, /RENDER_INVALID/],
    [{ attempt: 2 }, /JOB_SUPERSEDED/], [{ job: 999999 }, /JOB_NOT_FOUND/]];
  for (const [o, re] of bad) {
    await assert.rejects(() => done(c, o), re, JSON.stringify(o).slice(0, 60));
    assert.deepEqual(await counts(), before);
    assert.equal((await job(invA.id)).status, 'running');                                               // a refusal does not finish the job
  }
  assert.equal((await owner('select document_pdf_status($1) as r', [invA.id]))[0].r.state, 'preparing');
  await assert.rejects(() => owner('select create_share_link($1, null)', [invA.id]), /PDF_NOT_READY/);
  const pdf = hex(); const text = hex();
  const r = await done(c, { pdf, text, pages: 2 });
  assert.deepEqual(r, { first: true, verified: true });
  const row = (await q('select * from document_renders where document_id = $1', [invA.id]))[0];
  assert.deepEqual([row.is_first, row.verified, row.attempt, row.page_count, row.pdf_sha256, row.text_sha256, row.snapshot_hash, row.storage_path],
    [true, true, 1, 2, pdf, text, invA.snapshot_hash, `pdf/${invA.id}/${invA.number}.pdf`]);
  const pdfRow = (await q('select * from document_pdfs where document_id = $1', [invA.id]))[0];
  assert.deepEqual([pdfRow.storage_path, pdfRow.page_count], [row.storage_path, 2]);
  const j = await job(invA.id);
  assert.deepEqual([j.status, j.last_error, j.locked_until], ['done', null, null]);
  assert.equal((await owner('select document_pdf_status($1) as r', [invA.id]))[0].r.state, 'ready');
  // The worker output now unlocks sharing end to end, with no hand-made fixture.
  const link = (await owner('select create_share_link($1, null) as r', [invA.id]))[0].r;
  const page = (await svc('select resolve_share_link($1, $2) as r', [link.token, 'c-1']))[0].r;
  assert.deepEqual(page.pdf, { storage_path: `pdf/${invA.id}/${invA.number}.pdf`, ttl_seconds: 600 });
  await assert.rejects(() => done(c), /JOB_SUPERSEDED/);                                                  // finishing twice is refused
});

await t('R4 failures: backoff 30, 60, 120, 240 seconds, then failed with one alert; errors are bounded; a dead worker on the last attempt ends the job', async () => {
  await db.exec(`update render_jobs set run_after = now() - interval '1 second' where document_id = '${invB.id}' and status = 'queued'`);   // R3 deferred it
  const c0 = await claimFor(invB.id);
  assert.equal(c0.document.id, invB.id);
  let c = c0; const waits = [];
  for (let n = 1; n <= 4; n++) {
    const t0 = Date.now();
    const r = await fail(c, n === 1 ? 'chromium crashed' : `error ${n}`);
    assert.equal(r.status, 'queued');
    waits.push(Math.round((new Date(r.retry_at).getTime() - t0) / 1000));
    assert.equal(await claimFor(invB.id), null);                                                          // not due yet: never handed out early
    await due(c.job_id);
    c = await claimFor(invB.id);
    assert.equal(c.attempt, n + 1);
  }
  assert.deepEqual(waits.map((w) => Math.round(w / 5) * 5), [30, 60, 120, 240]);
  assert.equal((await job(invB.id)).last_error, 'error 4');
  const a0 = (await alerts('RENDER_STUCK')).length;
  const last = await fail(c, 'x'.repeat(900));
  assert.deepEqual(last, { status: 'failed', retry_at: null });
  const j = await job(invB.id);
  assert.deepEqual([j.status, j.attempts, j.last_error.length, j.locked_until], ['failed', 5, 500, null]);
  const al = await alerts('RENDER_STUCK');
  assert.equal(al.length, a0 + 1);
  assert.deepEqual([al.at(-1).payload.document_number, al.at(-1).payload.attempts, al.at(-1).payload.status], [invB.number, 5, 'failed']);
  assert.equal((await owner('select document_pdf_status($1) as r', [invB.id]))[0].r.state, 'failed');
  await due(j.id);
  assert.equal((await claimFor(invB.id)), null);                                         // a failed job is never claimed again
  await assert.rejects(() => fail(c), /JOB_SUPERSEDED/);
  // Blank errors are recorded as UNKNOWN.
  const inv = await mkInvoice(); const cc = await claimFor(inv.id);
  await wk('select render_fail($1, $2, $3)', [cc.job_id, cc.attempt, '   ']);
  assert.equal((await job(inv.id)).last_error, 'UNKNOWN');
  // A worker that dies on its 5th attempt: the expired lease ends the job instead of starting a 6th.
  await db.exec(`update render_jobs set status = 'running', attempts = 5, run_after = now() - interval '1 hour', locked_until = now() - interval '1 second', alerted_at = null, last_error = null where id = ${(await job(inv.id)).id}`);
  const nxt = await mkInvoice();
  const got = await claimFor(nxt.id);
  assert.equal(got.document.id, nxt.id);                                                                 // the dead job was closed and the next one served
  const dead = await job(inv.id);
  assert.deepEqual([dead.status, dead.last_error, dead.attempts], ['failed', 'LEASE_EXPIRED_AFTER_LAST_ATTEMPT', 5]);
  assert.equal((await alerts('RENDER_STUCK')).length, a0 + 2);
  await wk('select render_fail($1, $2, $3)', [got.job_id, got.attempt, 'x']);
  await db.exec(`update render_jobs set status = 'queued', run_after = now() - interval '1 second', attempts = 0 where id = ${got.job_id}`);
});

await t('R5 re-render: Owner only after a first render; verified by page count and text hash, never by file hash; every render keeps its own row', async () => {
  const doc = invA; const ghost = '11111111-1111-1111-1111-111111111111';
  for (const [fn, id, re] of [[staff, doc.id, /CAPABILITY_DENIED/], [owner, ghost, /DOCUMENT_NOT_FOUND/], [owner, invB.id, /NO_FIRST_RENDER/]]) await assert.rejects(() => fn('select request_rerender($1)', [id]), re);
  const draft = (await owner('select save_draft($1, $2::jsonb) as r', [null, JSON.stringify({ doc_type: 'invoice', customer_id: K, vat_enabled: false, lines: [{ description: 'D', qty_milli: '1000', unit_kobo: '100' }] })]))[0].r.id;
  await assert.rejects(() => owner('select request_rerender($1)', [draft]), /DOCUMENT_NOT_FOUND/);
  await setSub(new Date(Date.now() - 30 * 864e5).toISOString());
  await assert.rejects(() => owner('select request_rerender($1)', [doc.id]), /ACCESS_/);
  await setSub('2099-01-01T00:00:00Z');
  const first = (await q('select * from document_renders where document_id = $1 and is_first', [doc.id]))[0];
  const jobId = (await owner('select request_rerender($1) as id', [doc.id]))[0].id;
  assert.equal((await q('select reason, status from render_jobs where id = $1', [jobId]))[0].reason, 'rerender');
  assert.equal((await q("select count(*)::int as n from audit_log where action = 'RERENDER_REQUESTED' and subject = $1", [doc.id]))[0].n, 1);
  await assert.rejects(() => owner('select request_rerender($1)', [doc.id]), /RERENDER_ALREADY_QUEUED/);
  assert.equal((await owner('select document_pdf_status($1) as r', [doc.id]))[0].r.state, 'ready');         // the old PDF stays available meanwhile
  let c = await claimFor(doc.id);
  assert.equal(c.reason, 'rerender');
  const same = await done(c, { pages: first.page_count, text: first.text_sha256, path: `pdf/${doc.id}/rerender-1.pdf` });             // a different file hash, same pages and text
  assert.deepEqual(same, { first: false, verified: true });
  const m0 = (await alerts('RENDER_MISMATCH')).length;
  await owner('select request_rerender($1)', [doc.id]);
  const c2 = await claimFor(doc.id);
  const diff = await done(c2, { pages: first.page_count + 1, text: hex(), path: `pdf/${doc.id}/rerender-2.pdf` });
  assert.deepEqual(diff, { first: false, verified: false });
  const mm = await alerts('RENDER_MISMATCH');
  assert.equal(mm.length, m0 + 1);
  assert.deepEqual([mm.at(-1).payload.document_number, mm.at(-1).payload.first_pages, mm.at(-1).payload.new_pages], [doc.number, first.page_count, first.page_count + 1]);
  // Each check counts on its own: only the page count differs, then only the extracted text differs.
  for (const [label, o] of [['pages', { pages: first.page_count + 2, text: first.text_sha256 }], ['text', { pages: first.page_count, text: hex() }]]) {
    await owner('select request_rerender($1)', [doc.id]);
    const cx = await claimFor(doc.id);
    assert.deepEqual(await done(cx, { ...o, path: `pdf/${doc.id}/rerender-${label}.pdf` }), { first: false, verified: false }, label);
  }
  assert.equal((await alerts('RENDER_MISMATCH')).length, m0 + 3);
  const rows = await q('select is_first, verified, storage_path, attempt from document_renders where document_id = $1 order by id', [doc.id]);
  assert.deepEqual(rows.map((x) => [x.is_first, x.verified]), [[true, true], [false, true], [false, false], [false, false], [false, false]]);
  assert.equal(new Set(rows.map((x) => x.storage_path)).size, 5);
  // The first render stays the document's PDF.
  const pdfRow = (await q('select * from document_pdfs where document_id = $1', [doc.id]))[0];
  assert.equal(pdfRow.storage_path, first.storage_path);
  assert.equal((await q('select pdf_sha256 from document_renders where document_id = $1 and is_first', [doc.id]))[0].pdf_sha256, first.pdf_sha256);
  // A stale re-render (content changed) is refused, so a wrong file is never recorded.
  await owner('select request_rerender($1)', [doc.id]);
  const c3 = await claimFor(doc.id);
  await assert.rejects(() => done(c3, { hash: hex(), path: `pdf/${doc.id}/stale.pdf` }), /RENDER_STALE/);
  await fail(c3, 'abandoned');
});

await t('R6 status for staff: only for documents they can read; preparing, ready, failed', async () => {
  await assert.rejects(() => staff('select document_pdf_status($1)', [invA.id]), /DOCUMENT_NOT_FOUND/);       // the Owner's invoice is not visible to Staff
  await assert.rejects(() => owner('select document_pdf_status($1)', ['11111111-1111-1111-1111-111111111111']), /DOCUMENT_NOT_FOUND/);
  const s = (await owner('select document_pdf_status($1) as r', [invA.id]))[0].r;
  assert.deepEqual([s.state, s.ready], ['ready', true]);
  const fresh = await mkInvoice();
  assert.deepEqual((await owner('select document_pdf_status($1) as r', [fresh.id]))[0].r, { ready: false, attempts: 0, state: 'preparing' });
  const draftOwn = (await staff("select save_draft($1, $2::jsonb) as r", [null, JSON.stringify({ doc_type: 'invoice', customer_id: K, vat_enabled: false, lines: [{ description: 'D', qty_milli: '1000', unit_kobo: '100' }] })]).catch(() => null));
  if (draftOwn) assert.equal((await staff('select document_pdf_status($1) as r', [draftOwn[0].r.id]))[0].r.state, 'preparing');
});

await t('R7 stuck check: anything older than 15 minutes without a PDF alerts once, and never twice', async () => {
  const old = await mkInvoice(); const young = await mkInvoice();
  await db.exec(`update render_jobs set created_at = now() - interval '16 minutes' where document_id = '${old.id}'`);
  await db.exec(`update render_jobs set created_at = now() - interval '14 minutes' where document_id = '${young.id}'`);
  // earlier test jobs that never finished are old too; clear them from the question
  await db.exec(`update render_jobs set alerted_at = now() where alerted_at is null and document_id not in ('${old.id}', '${young.id}')`);
  const a0 = (await alerts('RENDER_STUCK')).length;
  assert.equal((await wk('select render_check_stuck() as n'))[0].n, 1);
  assert.equal((await wk('select render_check_stuck() as n'))[0].n, 0);
  const al = await alerts('RENDER_STUCK');
  assert.equal(al.length, a0 + 1);
  assert.deepEqual([al.at(-1).payload.document_number, al.at(-1).payload.status], [old.number, 'queued']);
  assert.notEqual((await job(old.id)).alerted_at, null);
  assert.equal((await job(young.id)).alerted_at, null);
  // Failing the already-alerted job five times adds no second alert.
  let c = await claimFor(old.id);
  for (let n = 1; n <= 5; n++) { await fail(c, 'again'); if (n < 5) { await due(c.job_id); c = await claimFor(old.id); } }
  assert.equal((await job(old.id)).status, 'failed');
  assert.equal((await alerts('RENDER_STUCK')).length, a0 + 1);
});

await t('R8 integrity: one open job per document and reason, one issue job per document, renders insert-only, Owner-only reads, chain untouched', async () => {
  const d = await mkInvoice();
  await assert.rejects(() => db.exec(`insert into render_jobs(document_id, reason) values ('${d.id}', 'issue')`), /duplicate key|unique/);
  await assert.rejects(() => db.exec(`insert into render_jobs(document_id, reason) values ('${d.id}', 'rerender'), ('${d.id}', 'rerender')`), /duplicate key|unique/);
  await assert.rejects(() => db.exec(`insert into render_jobs(document_id, reason) values ('${d.id}', 'preview')`), /render_jobs_reason_check|violates check/);
  const first = (await q('select id from document_renders limit 1'))[0].id;
  await assert.rejects(() => db.exec(`update document_renders set verified = false where id = ${first}`), /INSERT_ONLY_TABLE|forbid|not allowed|immutable/i);
  await assert.rejects(() => db.exec(`delete from document_renders where id = ${first}`), /INSERT_ONLY_TABLE|forbid|not allowed|immutable/i);
  await assert.rejects(() => db.exec('truncate document_renders'), /INSERT_ONLY_TABLE|forbid|not allowed|immutable|cannot truncate/i);
  const dup = (await q('select * from document_renders where is_first limit 1'))[0];
  await assert.rejects(() => db.exec(`insert into document_renders(document_id, job_id, attempt, snapshot_hash, storage_path, page_count, pdf_sha256, text_sha256, is_first, verified)
    values ('${dup.document_id}', ${dup.job_id}, 1, '${dup.snapshot_hash}', 'pdf/${dup.document_id}/second.pdf', 1, '${hex()}', '${hex()}', true, true)`), /duplicate key|unique/);          // only one first render per document
  await assert.rejects(() => db.exec(`insert into document_renders(document_id, job_id, attempt, snapshot_hash, storage_path, page_count, pdf_sha256, text_sha256, is_first, verified)
    values ('${dup.document_id}', ${dup.job_id}, 1, '${dup.snapshot_hash}', 'pdf/${invB.id}/other.pdf', 1, '${hex()}', '${hex()}', false, true)`), /document_renders_check|violates check/);   // another document's folder
  await assert.rejects(() => db.exec(`insert into document_renders(document_id, job_id, attempt, snapshot_hash, storage_path, page_count, pdf_sha256, text_sha256, is_first, verified)
    values ('${dup.document_id}', ${dup.job_id}, 1, '${dup.snapshot_hash}', 'pdf/${dup.document_id}/a.pdf', 1, '${hex()}', '${hex()}', true, false)`), /violates check|duplicate key/);   // a first render is always verified
  assert.equal((await staff('select count(*)::int as n from document_renders'))[0].n, 0);
  assert.ok((await owner('select count(*)::int as n from document_renders'))[0].n >= 3);
  assert.equal((await q('select verify_snapshot_chain() as ok'))[0].ok, true);                           // rendering never touches the frozen snapshots
  for (const r of await q('select d.id, d.snapshot_hash, r.snapshot_hash as rh from documents d join document_renders r on r.document_id = d.id')) assert.equal(r.snapshot_hash, r.rh);
});

console.log(`\n${passed} render test groups passed`);
assert.equal(passed, 8);
await db.close();
