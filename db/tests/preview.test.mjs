// Draft PDF preview (Playbook 7.4). The render worker is simulated by calling the preview functions as the `render_worker` role.
// Expected values are literals or computed here in JavaScript.
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';

const OWNER = '00000000-0000-0000-0000-0000000000a1';
const STAFF = '00000000-0000-0000-0000-0000000000a2';
const DISP = '00000000-0000-0000-0000-0000000000a8';
const CLERK = '00000000-0000-0000-0000-0000000000a9';
const NOBODY = '00000000-0000-0000-0000-000000000099';
const GHOST = '11111111-1111-1111-1111-111111111111';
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
const owner = who(OWNER); const staff = who(STAFF); const disp = who(DISP); const clerk = who(CLERK);
const anon = (sql, params) => as(NOBODY, 'anon', () => q(sql, params));
const svc = (sql, params) => as(NOBODY, 'sync_service', () => q(sql, params));
const setSub = (periodEnd) => db.exec(`delete from subscription; insert into subscription(plan, current_period_end) values ('annual', '${periodEnd}')`);
const lagosToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(new Date());
const today = lagosToday();
const addDays = (isoDate, n) => new Date(Date.parse(isoDate + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const key = () => crypto.randomBytes(65).toString('base64url');
const tok = () => crypto.randomBytes(12).toString('base64url');
const iso = (ms) => new Date(ms).toISOString();

await db.exec(`
  create schema auth;
  create table auth.users(id uuid primary key);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('app.uid', true), '')::uuid $$;
  create role anon nologin; create role authenticated nologin;
  grant usage on schema auth to anon, authenticated;
  grant execute on function auth.uid() to anon, authenticated;
  insert into auth.users(id) values ('${OWNER}'), ('${STAFF}'), ('${DISP}'), ('${CLERK}');
`);
for (const f of fs.readdirSync(new URL('../migrations/', import.meta.url)).sort()) {
  await db.exec(fs.readFileSync(new URL(`../migrations/${f}`, import.meta.url), 'utf8'));
}
await db.exec(`
  insert into commercial_config(trial_days, grace_days, reminder_days, price_notice_days) values (14, 7, '{30,7,1}', 30);
  insert into plan_prices(effective_from, annual_fee_kobo) values ('2000-01-01', 100000000);
  insert into profiles(user_id, full_name, role, role_id) values ('${OWNER}', 'Ngozi Eze', 'owner', (select id from roles where is_owner));
  insert into business_settings(business_name, address, registration_number, tin, phone, vat_enabled, vat_rate_bp, bank_name, account_name, account_number)
    values ('Hestrum Projects & Services Limited', '12 Example Road, Port Harcourt, Rivers State', 'RC 0000000', '00000000-0001', '+2348030000000', false, 750,
            'Example Bank Plc', 'Hestrum Projects & Services Limited', '0000000000');
`);
await setSub('2099-01-01T00:00:00Z');
const roleId = async (n) => (await q('select id from roles where name = $1', [n]))[0].id;
const mkRole = async (name, caps) => (await owner('select save_role(null, $1, $2::jsonb) as id', [name, JSON.stringify(caps.map((capability) => ({ capability })))]))[0].id;
const dispatcherRole = await mkRole('Dispatcher', ['waybill.issue', 'waybill.deliver']);
const clerkRole = await mkRole('Delivery clerk', ['waybill.deliver']);
for (const [uid, name, role] of [[STAFF, 'Chinedu Eze', await roleId('Staff')], [DISP, 'Femi Lawal', dispatcherRole], [CLERK, 'Kemi Adebayo', clerkRole]]) {
  await owner('select assign_role($1, $2, $3)', [uid, name, role]);
}

const K = (await owner('select create_customer($1, $2, null, $3) as id', ['Adaeze Okafor Ventures', '45 Sample Street, Port Harcourt', '0803 123 4567']))[0].id;
const mkDraft = async () => {
  const doc = { customer_id: K, delivery_date: addDays(today, 2), lines: [{ description: 'Cement 50kg', qty_milli: '10000', unit: 'bags' }] };
  // Made by a Staff member and submitted, which is the path a dispatcher without ownership of the draft must follow (issue_waybill rule).
  const id = (await staff('select save_waybill_draft(null, $1::jsonb) as r', [JSON.stringify(doc)]))[0].r.id;
  await staff('select submit_waybill($1)', [id]);
  return id;
};
const mkIssued = async () => { const id = await mkDraft(); await owner('select issue_waybill($1)', [id]); return id; };
const doc = async (id) => (await q('select * from documents where id = $1', [id]))[0];
const registerRaw = async (uid, name) => (await who(uid)('select register_device($1, $2) as id', [name, key()]))[0].id;
// Test helper: when a person already holds five live phones, the oldest is retired first (the five-device limit has its own test, N2).
const register = async (uid = DISP, name = 'Dispatcher phone') => {
  const live = await q('select id from devices where user_id = $1 and revoked_at is null order by registered_at, id', [uid]);
  if (live.length >= 5) await db.exec(`update devices set revoked_at = now(), revoked_by = '${OWNER}' where id = '${live[0].id}'`);
  return registerRaw(uid, name);
};
const sync = async (device, kind, payload, over = {}) => (await svc('select sync_apply_intent($1, $2, $3, $4, $5::jsonb, $6::timestamptz) as r',
  [device, 'k' in over ? over.k : tok(), 'n' in over ? over.n : tok(), kind, JSON.stringify(payload), 'at' in over ? over.at : iso(Date.now())]))[0].r;
const lease = async (device) => (await svc('select sync_lease_claims($1) as r', [device]))[0].r;
const counts = async () => (await q(`select (select count(*) from documents where doc_type = 'waybill')::int as d,
  (select coalesce(sum(last_value), 0) from document_counters where doc_type = 'waybill')::int as c,
  (select count(*) from audit_log)::int as au, (select count(*) from sync_intents)::int as i, (select count(*) from waybill_deliveries)::int as dl`))[0];


// Test-only time travel: requested_at is immutable in production, so the test switches triggers off just for that statement.
const warp = async (sql) => { await db.exec('set session_replication_role = replica'); try { await db.exec(sql); } finally { await db.exec('set session_replication_role = origin'); } };
const wk = (sql, params) => as(NOBODY, 'render_worker', () => q(sql, params));
const TOTAL = '5000000';
const invDoc = (over = {}) => JSON.stringify({ doc_type: 'invoice', customer_id: K, payment_terms_days: 14, vat_enabled: over.vat ?? false,
  lines: [{ description: 'Site survey', qty_milli: '1000', unit_kobo: over.unit ?? TOTAL }, { description: 'Report', qty_milli: '2500', unit_kobo: '100000' }] });
const mkInv = async (who_ = staff, over = {}) => (await who_('select save_draft(null, $1::jsonb) as r', [invDoc(over)]))[0].r.id;
const jobOf = async (id) => (await q('select * from preview_jobs where id = $1', [id]))[0];
const claim = async () => (await wk('select preview_claim_job() as r'))[0].r;
const pathFor = (docId, jobId) => `preview/${docId}/${jobId}.pdf`;
const request = async (docId, who_ = staff) => Number((await who_('select request_preview($1) as id', [docId]))[0].id);
const side = async () => (await q(`select (select coalesce(sum(last_value), 0) from document_counters)::int as c, (select count(*) from audit_log)::int as au,
  (select count(*) from render_jobs)::int as rj, (select count(*) from document_pdfs)::int as pdf, (select count(*) from documents where snapshot is not null)::int as iss,
  (select count(*) from documents)::int as docs`))[0];
await db.exec('delete from preview_jobs where false');
// Make sure the clock-sensitive rows start clean for every test: jobs are only ever added.

await t('P1 privileges: staff run three preview functions; only the worker runs the other four; the table is not readable; anon gets nothing', async () => {
  const id = await mkInv();
  for (const sql of ['select preview_claim_job()', 'select preview_complete(1, 1, $$x$$, 1)', 'select preview_fail(1, 1, $$x$$)', 'select preview_sweep()', 'select preview_payload(gen_random_uuid())']) {
    for (const [name, fn] of [['staff', staff], ['owner', owner], ['anon', anon]]) await assert.rejects(() => fn(sql), /permission denied/, `${name} ${sql}`);
  }
  for (const sql of ['select request_preview(gen_random_uuid())', 'select preview_status(1)', 'select preview_storage_path(1)']) {
    await assert.rejects(() => anon(sql), /permission denied/, sql);
    await assert.rejects(() => wk(sql), /permission denied/, `worker ${sql}`);
  }
  for (const sql of ['select * from preview_jobs', "insert into preview_jobs(document_id, requested_by) values (gen_random_uuid(), gen_random_uuid())", 'update preview_jobs set status = $$done$$', 'delete from preview_jobs']) {
    for (const fn of [staff, owner, anon, wk]) await assert.rejects(() => fn(sql), /permission denied/, sql);
  }
  const job = await request(id);
  assert.ok(job > 0);
});

await t('P2 request: only drafts of quotations and invoices with lines, readable by this person; one open job per draft; six a minute; not in read-only mode', async () => {
  const mine = await mkInv(staff);
  const j1 = await request(mine);
  assert.equal(await request(mine), j1);                                                                           // asking again returns the open job
  assert.equal((await q('select count(*)::int as n from preview_jobs where document_id = $1', [mine]))[0].n, 1);
  assert.deepEqual(Object.values(await jobOf(j1)).slice(0, 3).length, 3);
  await assert.rejects(() => request(GHOST), /DOCUMENT_NOT_FOUND/);
  await assert.rejects(() => request(mine, disp), /DOCUMENT_NOT_FOUND|CAPABILITY_DENIED/);                         // another person's draft
  assert.ok(await request(mine, owner));                                                                           // the Owner may preview anyone's
  // An issued document is not a draft.
  const iss = await mkInv(owner); await owner('select approve_and_issue($1)', [iss]);
  await assert.rejects(() => request(iss, owner), /PREVIEW_NOT_DRAFT/);
  // Waybills are not supported; quotations are.
  const wb = (await staff('select save_waybill_draft(null, $1::jsonb) as r', [JSON.stringify({ customer_id: K, delivery_date: addDays(today, 2), lines: [{ description: 'Cement', qty_milli: '1000', unit: 'bags' }] })]))[0].r.id;
  await assert.rejects(() => request(wb), /PREVIEW_NOT_SUPPORTED/);
  const qt = (await staff('select save_draft(null, $1::jsonb) as r', [JSON.stringify({ doc_type: 'quotation', customer_id: K, valid_until: addDays(today, 10), lines: [{ description: 'Quote item', qty_milli: '1000', unit_kobo: TOTAL }] })]))[0].r.id;
  assert.ok(await request(qt));
  const empty = (await staff('select save_draft(null, $1::jsonb) as r', [JSON.stringify({ doc_type: 'invoice', customer_id: K, payment_terms_days: 14 })]))[0].r.id;
  await assert.rejects(() => request(empty), /PREVIEW_NEEDS_LINES/);
  // Capability and access mode.
  await assert.rejects(() => disp('select request_preview($1)', [mine]), /DOCUMENT_NOT_FOUND|CAPABILITY_DENIED/);
  await setSub(new Date(Date.now() - 864e5).toISOString());
  await assert.rejects(() => request(mine), /ACCESS_/);
  await setSub('2099-01-01T00:00:00Z');
  // Rate limit: six new jobs in a minute, then refused; drafts that already have an open job do not count again.
  await warp(`update preview_jobs set requested_at = now() - interval '5 minutes' where requested_by = '${STAFF}'`);
  const ids = []; for (let k = 0; k < 6; k++) ids.push(await mkInv(staff));
  for (const id of ids) await request(id);
  const seventh = await mkInv(staff);
  await assert.rejects(() => request(seventh), /PREVIEW_RATE_LIMITED/);
  await warp(`update preview_jobs set requested_at = now() - interval '50 seconds' where requested_by = '${STAFF}'`);
  await assert.rejects(() => request(seventh), /PREVIEW_RATE_LIMITED/);                                          // still inside the minute
  assert.equal(await request(ids[0]), (await q('select id from preview_jobs where document_id = $1', [ids[0]]))[0].id * 1);   // an open job is returned, not limited
  await warp(`update preview_jobs set requested_at = now() - interval '2 minutes' where requested_by = '${STAFF}'`);
  assert.ok(await request(seventh));                                                                               // a minute later it works again
  await assert.rejects(() => db.exec(`update preview_jobs set document_id = '${GHOST}' where id = ${j1}`), /INSERT_ONLY_TABLE|foreign key/);
  await assert.rejects(() => db.exec(`delete from preview_jobs where id = ${j1}`), /INSERT_ONLY_TABLE/);
  await assert.rejects(() => db.exec('truncate preview_jobs'), /INSERT_ONLY_TABLE/);
});

await t('P3 the worker gets a DRAFT-marked snapshot: no number, no dates, server-computed money; and drafting changes nothing that matters', async () => {
  await db.exec("update preview_jobs set status = 'failed', locked_until = null where status in ('queued', 'running')");
  await db.exec('update business_settings set vat_enabled = true');
  const id = await mkInv(owner, { vat: true, unit: '12345600' });
  const before = await side();
  const job = await request(id, owner);
  const c = await claim();
  assert.equal(c.job_id, job); assert.equal(c.attempt, 1); assert.equal(c.document_id, id);
  const p = c.payload;
  assert.equal(p.preview, true); assert.equal(p.watermark, 'DRAFT');
  assert.deepEqual([p.document.number, p.document.issue_date, p.document.due_date, p.document.type], [null, null, null, 'invoice']);
  assert.equal(p.approved_by_name, null); assert.equal(p.creator_name, 'Ngozi Eze');
  assert.equal(p.customer.name, 'Adaeze Okafor Ventures'); assert.equal(p.business.name, 'Hestrum Projects & Services Limited');
  // Expected money, worked out here: 12,345,600 + 2.5 x 100,000 = 12,595,600 ; VAT 7.5% = 944,670 ; total 13,540,270.
  assert.deepEqual([p.totals.subtotal, p.totals.vat, p.totals.total], ['12595600', '944670', '13540270']);
  assert.deepEqual(p.lines.map((l) => [l.sn, l.line_total]), [[1, '12345600'], [2, '250000']]);
  assert.equal(p.vat.enabled, true); assert.equal(p.vat.rate_bp, 750);
  for (const v of JSON.stringify(p).matchAll(/"(?:subtotal|total|vat|amount|unit_kobo|line_total)":\s*(\d+)/g)) assert.fail('money must travel as strings: ' + v[0]);
  const running = await jobOf(job);
  assert.deepEqual([running.status, running.attempts], ['running', 1]);
  assert.ok(running.locked_until > new Date());
  assert.deepEqual(await side(), before);                                                                          // no number, no audit, no render job, no pdf row, no snapshot
  assert.equal((await doc(id)).status, 'draft'); assert.equal((await doc(id)).number, null);
  assert.equal(await claim(), null);                                                                               // nothing else to do
  await db.exec('update business_settings set vat_enabled = false');
});

await t('P4 complete: the path, attempt and page count are checked; then the staff member (and the Owner) can fetch the path for 10 minutes', async () => {
  await db.exec("update preview_jobs set status = 'failed', locked_until = null where status in ('queued', 'running')");
  const id = await mkInv(staff);
  const job = await request(id);
  assert.equal((await staff('select preview_status($1) as s', [job]))[0].s.state, 'preparing');
  await assert.rejects(() => staff('select preview_storage_path($1)', [job]), /PREVIEW_NOT_READY/);
  const c = await claim();
  const good = pathFor(id, job);
  for (const [attempt, path, pages, err] of [[2, good, 1, /PREVIEW_LEASE_LOST/], [1, 'preview/x.pdf', 1, /STORAGE_PATH_INVALID/], [1, pathFor(GHOST, job), 1, /STORAGE_PATH_INVALID/],
    [1, good, 0, /PAGE_COUNT_INVALID/], [1, good, 201, /PAGE_COUNT_INVALID/], [1, good, null, /PAGE_COUNT_INVALID/], [1, null, 1, /STORAGE_PATH_INVALID/]]) {
    await assert.rejects(() => wk('select preview_complete($1, $2, $3, $4)', [job, attempt, path, pages]), err, `${attempt} ${path} ${pages}`);
  }
  await assert.rejects(() => wk('select preview_complete(999999, 1, $1, 1)', [good]), /PREVIEW_NOT_FOUND/);
  assert.equal((await jobOf(job)).status, 'running');
  const t0 = Date.now();
  await wk('select preview_complete($1, 1, $2, 2)', [job, good]);
  const done = await jobOf(job);
  assert.deepEqual([done.status, done.storage_path, done.page_count, done.locked_until], ['done', good, 2, null]);
  const life = done.expires_at.getTime() - done.completed_at.getTime();
  assert.equal(life, 10 * 60e3);                                                                                   // exactly 10 minutes
  assert.ok(Math.abs(done.completed_at.getTime() - t0) < 30e3);
  const st = (await staff('select preview_status($1) as s', [job]))[0].s;
  assert.deepEqual([st.state, st.stale], ['ready', false]); assert.ok(st.expires_at);
  assert.deepEqual((await staff('select preview_storage_path($1) as p', [job]))[0].p.storage_path, good);
  assert.equal((await owner('select preview_storage_path($1) as p', [job]))[0].p.storage_path, good);
  await assert.rejects(() => disp('select preview_storage_path($1)', [job]), /PREVIEW_NOT_FOUND/);
  await assert.rejects(() => disp('select preview_status($1)', [job]), /PREVIEW_NOT_FOUND/);
  await assert.rejects(() => wk('select preview_complete($1, 1, $2, 2)', [job, good]), /PREVIEW_LEASE_LOST/);      // completed once only
  assert.equal(c.attempt, 1);
});

await t('P5 failures: retry after 15 seconds, give up after 3 attempts, a dead worker is recovered, a draft issued meanwhile is dropped', async () => {
  await db.exec("update preview_jobs set status = 'failed', locked_until = null where status in ('queued', 'running')");
  const id = await mkInv(staff);
  const job = await request(id);
  await claim();
  await assert.rejects(() => wk('select preview_fail($1, 2, $2)', [job, 'x']), /PREVIEW_LEASE_LOST/);
  assert.equal((await wk('select preview_fail($1, 1, $2) as r', [job, 'Chromium crashed']))[0].r, 'queued');
  let row = await jobOf(job);
  assert.deepEqual([row.status, row.last_error], ['queued', 'Chromium crashed']);
  assert.ok(row.run_after.getTime() > Date.now() + 10e3 && row.run_after.getTime() < Date.now() + 20e3);
  assert.equal(await claim(), null);                                                                               // not before the backoff
  await db.exec(`update preview_jobs set run_after = now() where id = ${job}`);
  assert.equal((await claim()).attempt, 2);
  assert.equal((await wk('select preview_fail($1, 2, $2) as r', [job, '  ']))[0].r, 'queued');
  assert.equal((await jobOf(job)).last_error, 'RENDER_FAILED');
  await db.exec(`update preview_jobs set run_after = now() where id = ${job}`);
  assert.equal((await claim()).attempt, 3);
  assert.equal((await wk('select preview_fail($1, 3, $2) as r', [job, 'x'.repeat(900)]))[0].r, 'failed');
  row = await jobOf(job);
  assert.deepEqual([row.status, row.last_error.length], ['failed', 500]);
  assert.equal((await staff('select preview_status($1) as s', [job]))[0].s.state, 'failed');
  assert.equal(await claim(), null);
  // The same person may ask again: a failed job is not open.
  const again = await request(id);
  assert.notEqual(again, job);
  await db.exec("update preview_jobs set status = 'failed' where status in ('queued', 'running')");
  // A worker that dies keeps the lease for 5 minutes, then another worker takes over; after the last attempt it is failed, not looped.
  const id2 = await mkInv(staff); const j2 = await request(id2);
  await claim();
  assert.equal(await claim(), null);                                                                               // leased: nobody else touches it
  await db.exec(`update preview_jobs set locked_until = now() - interval '1 second' where id = ${j2}`);
  assert.equal((await claim()).attempt, 2);
  await db.exec(`update preview_jobs set locked_until = now() - interval '1 second', attempts = 3 where id = ${j2}`);
  assert.equal(await claim(), null);
  assert.deepEqual([(await jobOf(j2)).status, (await jobOf(j2)).last_error], ['failed', 'LEASE_EXPIRED_AFTER_LAST_ATTEMPT']);
  // Issued before the worker got to it.
  const id3 = await mkInv(owner); const j3 = await request(id3, owner);
  await owner('select approve_and_issue($1)', [id3]);
  assert.equal(await claim(), null);
  assert.deepEqual([(await jobOf(j3)).status, (await jobOf(j3)).last_error], ['failed', 'DOCUMENT_NO_LONGER_DRAFT']);
  // A job nobody picked up for 10 minutes is dropped.
  const id4 = await mkInv(staff); const j4 = await request(id4);
  await warp(`update preview_jobs set requested_at = now() - interval '11 minutes' where id = ${j4}`);
  assert.equal(await claim(), null);
  assert.equal((await jobOf(j4)).status, 'expired');
  assert.equal((await staff('select preview_status($1) as s', [j4]))[0].s.state, 'expired');
});

await t('P6 expiry: after 10 minutes the preview is gone, its file is listed for deletion once; edits mark it stale', async () => {
  await db.exec("update preview_jobs set status = 'failed', locked_until = null where status in ('queued', 'running')");
  await db.exec("update preview_jobs set swept_at = now() where storage_path is not null and swept_at is null");
  const id = await mkInv(staff);
  const job = await request(id);
  await claim();
  await wk('select preview_complete($1, 1, $2, 1)', [job, pathFor(id, job)]);
  assert.deepEqual(await wk('select preview_sweep() as s').then((r) => r[0].s), []);                              // not expired yet
  // The draft is edited after the preview was drawn.
  await staff('select save_draft($1, $2::jsonb)', [id, invDoc({ unit: '7000000' })]);
  assert.equal((await staff('select preview_status($1) as s', [job]))[0].s.stale, true);
  // Time passes: move the clock rows back 11 minutes.
  await db.exec(`update preview_jobs set completed_at = completed_at - interval '11 minutes', expires_at = expires_at - interval '11 minutes' where id = ${job}`);
  const st = (await staff('select preview_status($1) as s', [job]))[0].s;
  assert.deepEqual([st.state, st.expires_at], ['expired', null]);
  await assert.rejects(() => staff('select preview_storage_path($1)', [job]), /PREVIEW_NOT_READY/);
  assert.deepEqual((await wk('select preview_sweep() as s'))[0].s, [pathFor(id, job)]);
  assert.deepEqual((await wk('select preview_sweep() as s'))[0].s, []);                                            // listed once
  const row = await jobOf(job);
  assert.deepEqual([row.status, row.swept_at !== null], ['expired', true]);
  // Issuing the draft also marks an earlier preview stale.
  const id2 = await mkInv(owner); const j2 = await request(id2, owner); await claim();
  await wk('select preview_complete($1, 1, $2, 1)', [j2, pathFor(id2, j2)]);
  assert.equal((await owner('select preview_status($1) as s', [j2]))[0].s.stale, false);
  await owner('select approve_and_issue($1)', [id2]);
  assert.equal((await owner('select preview_status($1) as s', [j2]))[0].s.stale, true);
  assert.equal((await owner('select preview_status($1) as s', [j2]))[0].s.state, 'ready');
});

await t('P7 a full cycle leaves the books untouched: no numbers used, no audit rows, no PDF row, chain intact, no document changed', async () => {
  await warp("update preview_jobs set requested_at = now() - interval '9 minutes'");
  await db.exec("update preview_jobs set status = 'failed', locked_until = null where status in ('queued', 'running')");
  const id = await mkInv(staff);
  const docBefore = JSON.stringify(await doc(id));
  const before = await side();
  const job = await request(id);
  await claim();
  await wk('select preview_complete($1, 1, $2, 3)', [job, pathFor(id, job)]);
  await staff('select preview_status($1)', [job]); await staff('select preview_storage_path($1)', [job]);
  assert.deepEqual(await side(), before);
  assert.equal(JSON.stringify(await doc(id)), docBefore);
  assert.equal((await q('select verify_snapshot_chain() as ok'))[0].ok, true);
  assert.equal((await q("select count(*)::int as n from document_counters where last_value is null"))[0].n, 0);
});

console.log(`\n${passed} preview test groups passed`);
