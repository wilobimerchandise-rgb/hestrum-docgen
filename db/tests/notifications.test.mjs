// Notifications and the email outbox (Playbook 9.4, 10.4, 7.4). The sender is simulated by calling the functions as the `email_worker` role.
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


const ew = (sql, params) => as(NOBODY, 'email_worker', () => q(sql, params));
const warp = async (sql) => { await db.exec('set session_replication_role = replica'); try { await db.exec(sql); } finally { await db.exec('set session_replication_role = origin'); } };
const reminders = async (nowIso) => Number((await q('select queue_subscription_reminders_core($1::timestamptz) as n', [nowIso]))[0].n);   // run as the database owner: the core is hidden from every app role
const outbox = async (where = 'true') => q(`select * from email_outbox where ${where} order by id`);
const putSub = async (plan, endIso, extra = '') => {
  await db.exec('delete from subscription');
  if (plan === 'trial') await db.exec(`insert into subscription(plan, trial_ends_at) values ('trial', '${endIso}')`);
  else await db.exec(`insert into subscription(plan, current_period_end) values ('annual', '${endIso}')`);
  if (extra) await db.exec(extra);
};
const AMOUNT_KEY = /\b\d{10}\b/;                                                                                   // a full 10-digit account number must never appear in an email

await t('M1 privileges: the sender runs five functions; the Owner and staff run the in-app ones; internals and tables are closed to everyone', async () => {
  const five = ['select queue_owner_alert_emails()', 'select queue_subscription_reminders()', 'select email_claim_batch(1)', 'select email_mark_sent(1, 1, $$x$$)', 'select email_mark_failed(1, 1, $$x$$)'];
  for (const sql of five) for (const [n, fn] of [['owner', owner], ['staff', staff], ['anon', anon], ['sync', svc]]) await assert.rejects(() => fn(sql), /permission denied/, `${n} ${sql}`);
  for (const sql of ['select queue_subscription_reminders_core(now())', 'select email_give_up(1, $$x$$)', 'select alert_email_text($$BANK_CHANGE_REQUESTED$$, $${}$$::jsonb)', 'select lagos_stamp(now())', 'select lagos_day(now())', 'select mask_account($$0123456789$$)']) {
    for (const [n, fn] of [['owner', owner], ['staff', staff], ['anon', anon], ['sender', ew]]) await assert.rejects(() => fn(sql), /permission denied/, `${n} ${sql}`);
  }
  for (const sql of ['select list_owner_alerts()', 'select mark_alert_read(1)', 'select mark_all_alerts_read()', 'select subscription_banner()']) {
    await assert.rejects(() => anon(sql), /permission denied/, sql);
    await assert.rejects(() => ew(sql), /permission denied/, `sender ${sql}`);
  }
  for (const sql of ['select * from email_outbox', "insert into email_outbox(kind, recipient, subject, body, dedupe_key) values ('OWNER_ALERT', 'owner', 'x', 'y', 'k')", 'update email_outbox set status = $$sent$$', 'delete from email_outbox']) {
    for (const fn of [owner, staff, anon, ew]) await assert.rejects(() => fn(sql), /permission denied/, sql);
  }
  for (const fn of [anon, ew]) await assert.rejects(() => fn('select * from owner_alerts'), /permission denied/, 'alerts');
  assert.deepEqual(await staff('select * from owner_alerts'), []);                                                   // row security: only the Owner sees alerts, even by direct read
  assert.ok((await owner('select * from owner_alerts')).length >= 0);
  assert.equal((await q("select rolcanlogin from pg_roles where rolname = 'email_worker'"))[0].rolcanlogin, false);
});

await t('M2 owner alerts become one email each, in plain words, with account numbers masked; the email-failure alert is never emailed; nothing is queued twice', async () => {
  const baseAlerts = (await q('select count(*)::int as n from owner_alerts'))[0].n;
  await owner('select request_bank_change($1, $2, $3)', ['Zenith Bank Plc', 'Hestrum Projects & Services Limited', '0123456789']);
  const req = (await q("select * from owner_alerts where kind = 'BANK_CHANGE_REQUESTED' order by id desc limit 1"))[0];
  // Let the 24 hours pass, then any normal call activates the change (the lazy rule from batch 11).
  await warp(`update bank_detail_changes set requested_at = now() - interval '3 days', effective_at = now() - interval '2 days' where status = 'pending'`);
  await owner('select create_customer($1, $2, null, null)', ['Activation Trigger Ltd', '3 Test Road, Aba']);
  const act = (await q("select * from owner_alerts where kind = 'BANK_CHANGE_ACTIVATED' order by id desc limit 1"))[0];
  await db.exec(`insert into owner_alerts(kind, payload) values ('RENDER_STUCK', '{"job_id": 7, "document_id": null, "document_number": "INV-2027-0042", "status": "running", "attempts": 3, "last_error": "timeout"}'),
    ('RENDER_MISMATCH', '{"document_id": null, "document_number": "INV-2027-0043", "job_id": 8, "first_pages": 1, "new_pages": 2}'),
    ('EMAIL_FAILED', '{"email_id": 1, "email_kind": "OWNER_ALERT", "subject": "x", "last_error": "smtp down"}')`);
  const queued = Number((await ew('select queue_owner_alert_emails() as n'))[0].n);
  const total = (await q('select count(*)::int as n from owner_alerts'))[0].n;
  assert.equal(queued, total - baseAlerts + (baseAlerts - (await q("select count(*)::int as n from owner_alerts where kind = 'EMAIL_FAILED'"))[0].n));     // every alert except EMAIL_FAILED
  const rows = await outbox("kind = 'OWNER_ALERT'");
  assert.equal(rows.length, queued);
  assert.ok(rows.every((r) => r.recipient === 'owner' && r.status === 'queued' && r.attempts === 0 && r.sent_at === null));
  assert.equal(rows.filter((r) => r.source_alert_id === null).length, 0);
  const byAlert = (id) => rows.find((r) => r.source_alert_id === id);
  const e1 = byAlert(req.id);
  assert.equal(e1.subject, 'Hestrum DocGen: a change to your bank details was requested');
  assert.ok(e1.body.includes('Zenith Bank Plc, Hestrum Projects & Services Limited, ****6789'), e1.body);
  assert.ok(e1.body.includes('(Lagos time)') && e1.body.includes('Settings > Bank') && e1.body.includes('cancel the change now'));
  const e2 = byAlert(act.id);
  assert.equal(e2.subject, 'Hestrum DocGen: your bank details have changed');
  assert.ok(e2.body.includes('****6789') && e2.body.includes('Documents already issued keep the details'));
  const stuck = rows.find((r) => r.subject === 'Hestrum DocGen: a PDF is taking too long');
  assert.ok(stuck.body.includes('INV-2027-0042') && stuck.body.includes('3 attempts') && stuck.body.includes('issued'));
  const mism = rows.find((r) => r.subject === 'Hestrum DocGen: a re-rendered PDF came out different');
  assert.ok(mism.body.includes('INV-2027-0043') && mism.body.includes('produced 2 pages; the first render had 1.'));
  for (const r of rows) { assert.ok(!AMOUNT_KEY.test(r.body), `a full account number leaked: ${r.body}`); assert.ok(!r.body.includes('smtp down')); }
  assert.ok(!rows.some((r) => r.body.includes('EMAIL_FAILED') || r.subject.includes('failed')));
  assert.equal(Number((await ew('select queue_owner_alert_emails() as n'))[0].n), 0);                                 // once only
  assert.equal((await outbox("kind = 'OWNER_ALERT'")).length, rows.length);
  // The Owner's alert rows still hold the full payload for the in-app view.
  assert.equal((await q('select payload from owner_alerts where id = $1', [req.id]))[0].payload.account_number, '0123456789');
  // An alert already marked as emailed is not queued again.
  await db.exec(`insert into owner_alerts(kind, payload, emailed_at) values ('RENDER_STUCK', '{"document_number": "INV-2027-0099", "attempts": 1}', now())`);
  assert.equal(Number((await ew('select queue_owner_alert_emails() as n'))[0].n), 0);
});

await t('M3 subscription reminders: 30, 7 and 1 days before the end (Lagos dates), once per threshold, never a burst, nothing after the end or while paused', async () => {
  await db.exec("update email_outbox set status = 'failed' where status in ('queued', 'sending')");
  const base = (await outbox("kind = 'SUBSCRIPTION_REMINDER'")).length;
  // A: an annual period ending 10 March 2027.
  await putSub('annual', '2027-03-10T12:00:00Z');
  assert.equal(await reminders('2027-02-07T10:00:00Z'), 0);                                                         // 31 days left: too early
  assert.equal(await reminders('2027-02-08T10:00:00Z'), 1);                                                         // 30 days left
  let r = (await outbox("kind = 'SUBSCRIPTION_REMINDER'")).at(-1);
  assert.equal(r.subject, 'Hestrum DocGen: your subscription ends in 30 days');
  assert.equal(r.dedupe_key, 'SUBREM:annual:2027-03-10:30'); assert.equal(r.recipient, 'owner'); assert.equal(r.status, 'queued');
  assert.ok(r.body.includes('10 Mar 2027') && r.body.includes('7 days') && r.body.includes('Nothing is deleted') && r.body.includes('contact your Developer'));
  assert.equal(await reminders('2027-02-08T10:00:00Z'), 0);                                                         // same day twice
  assert.equal(await reminders('2027-02-20T10:00:00Z'), 0);                                                         // 18 days left: the 30-day one already went
  assert.equal(await reminders('2027-03-03T10:00:00Z'), 1);
  assert.equal((await outbox("dedupe_key = 'SUBREM:annual:2027-03-10:7'"))[0].subject, 'Hestrum DocGen: your subscription ends in 7 days');
  assert.equal(await reminders('2027-03-09T10:00:00Z'), 1);
  assert.equal((await outbox("dedupe_key = 'SUBREM:annual:2027-03-10:1'"))[0].subject, 'Hestrum DocGen: your subscription ends tomorrow');
  assert.equal(await reminders('2027-03-09T22:30:00Z'), 0);                                                         // 23:30 in Lagos on 9 March: still 1 day left
  assert.equal(await reminders('2027-03-09T23:30:00Z'), 0);                                                         // 00:30 in Lagos on 10 March: 0 days left, the 1-day message already went
  assert.equal(await reminders('2027-03-10T09:00:00Z'), 0);
  assert.equal(await reminders('2027-03-11T09:00:00Z'), 0);                                                         // after the end: no reminders (the banner takes over)
  assert.equal((await outbox("dedupe_key like 'SUBREM:annual:2027-03-10:%'")).length, 3);
  // A2: after the end nothing is queued, even with no earlier reminder on record; and the day is the LAGOS day, not the UTC day.
  await putSub('annual', '2030-01-10T12:00:00Z');
  assert.equal(await reminders('2030-01-11T09:00:00Z'), 0);
  assert.equal(await reminders('2030-01-12T09:00:00Z'), 0);
  assert.equal((await outbox("dedupe_key like 'SUBREM:annual:2030-01-10:%'")).length, 0);
  await putSub('annual', '2030-04-10T12:00:00Z');
  assert.equal(await reminders('2030-04-09T23:30:00Z'), 1);                                                         // 00:30 on 10 April in Lagos, still 9 April in UTC
  assert.equal((await outbox("dedupe_key = 'SUBREM:annual:2030-04-10:1'"))[0].subject, 'Hestrum DocGen: your subscription ends today');
  // B: the sender was down: the first run is 5 days before the end. One message, not a burst.
  await putSub('annual', '2027-06-10T12:00:00Z');
  assert.equal(await reminders('2027-06-05T10:00:00Z'), 1);
  assert.equal((await outbox("dedupe_key = 'SUBREM:annual:2027-06-10:7'"))[0].subject, 'Hestrum DocGen: your subscription ends in 5 days');
  assert.equal(await reminders('2027-06-06T10:00:00Z'), 0);
  assert.equal(await reminders('2027-06-09T10:00:00Z'), 1);
  // C: first noticed on the last day.
  await putSub('annual', '2027-09-10T12:00:00Z');
  assert.equal(await reminders('2027-09-10T08:00:00Z'), 1);
  assert.equal((await outbox("dedupe_key = 'SUBREM:annual:2027-09-10:1'"))[0].subject, 'Hestrum DocGen: your subscription ends today');
  // D: a trial reads as a trial.
  await putSub('trial', '2027-12-10T12:00:00Z');
  assert.equal(await reminders('2027-12-09T10:00:00Z'), 1);
  const d = (await outbox("dedupe_key = 'SUBREM:trial:2027-12-10:1'"))[0];
  assert.equal(d.subject, 'Hestrum DocGen: your free trial ends tomorrow');
  // E: paused: nothing is sent; once unpaused it is.
  await putSub('annual', '2028-01-10T12:00:00Z', "update subscription set paused_at = now(), pause_reason = 'NON_PAYMENT'");
  assert.equal(await reminders('2028-01-09T10:00:00Z'), 0);
  await db.exec('update subscription set paused_at = null, pause_reason = null');
  assert.equal(await reminders('2028-01-09T10:00:00Z'), 1);
  // F: a renewal moves the end date, so the next year's reminders are new messages.
  await putSub('annual', '2029-01-10T12:00:00Z');
  assert.equal(await reminders('2028-12-11T10:00:00Z'), 1);
  assert.ok((await outbox("dedupe_key = 'SUBREM:annual:2029-01-10:30'")).length === 1);
  // G: the thresholds are the frozen setting, not hard-coded.
  await db.exec("update commercial_config set reminder_days = '{14}'");
  await putSub('annual', '2029-05-10T12:00:00Z');
  assert.equal(await reminders('2029-04-20T10:00:00Z'), 0);                                                         // 20 days left, threshold 14
  assert.equal(await reminders('2029-04-26T10:00:00Z'), 1);
  assert.equal((await outbox("dedupe_key = 'SUBREM:annual:2029-05-10:14'"))[0].subject, 'Hestrum DocGen: your subscription ends in 14 days');
  assert.equal(await reminders('2029-04-27T10:00:00Z'), 0);
  await db.exec("update commercial_config set reminder_days = '{}'");
  await putSub('annual', '2029-06-10T12:00:00Z');
  assert.equal(await reminders('2029-06-09T10:00:00Z'), 0);                                                         // no thresholds, no mail
  await db.exec("update commercial_config set reminder_days = '{30,7,1}'");
  await db.exec('delete from subscription');
  assert.equal(await reminders('2029-06-09T10:00:00Z'), 0);                                                         // no subscription row: nothing, no crash
  // The wrapper uses the real clock: a period ending today is the proof.
  await putSub('annual', new Date(Date.now() + 36e5).toISOString());
  const before = (await outbox()).length;
  assert.equal(Number((await ew('select queue_subscription_reminders() as n'))[0].n), 1);
  assert.equal(Number((await ew('select queue_subscription_reminders() as n'))[0].n), 0);
  assert.equal((await outbox()).length, before + 1);
  await putSub('annual', '2099-01-01T00:00:00Z');
});

await t('M4 the sender: claim with a lease, send once, retry after 1, 5, 15 and 60 minutes, give up after five tries and tell the Owner in the app', async () => {
  await db.exec("update email_outbox set status = 'failed' where status in ('queued', 'sending')");
  const mk = async (key, source = null) => (await q(`insert into email_outbox(kind, recipient, subject, body, dedupe_key, source_alert_id) values ('OWNER_ALERT', 'owner', $1, 'Body text', $2, $3) returning id`, ['Subject ' + key, key, source]))[0].id;
  for (const l of [0, -1, 51, null]) await assert.rejects(() => ew('select email_claim_batch($1)', [l]), /LIMIT_INVALID/, String(l));
  assert.deepEqual((await ew('select email_claim_batch(5) as c'))[0].c, []);                                          // nothing to do
  const a = await mk('T-a'); const b = await mk('T-b'); const c = await mk('T-c');
  const two = (await ew('select email_claim_batch(2) as c'))[0].c;
  assert.deepEqual(two.map((x) => [x.id, x.attempt, x.recipient, x.subject, x.body]), [[a, 1, 'owner', 'Subject T-a', 'Body text'], [b, 1, 'owner', 'Subject T-b', 'Body text']]);   // oldest first, limit respected
  assert.deepEqual((await ew('select email_claim_batch(5) as c'))[0].c.map((x) => x.id), [c]);                         // a and b are leased
  for (const id of [a, b, c]) assert.equal((await q('select status from email_outbox where id = $1', [id]))[0].status, 'sending');
  // Send: wrong attempt, then right, then a second report is refused.
  await assert.rejects(() => ew('select email_mark_sent($1, 2, $2)', [a, 'x']), /EMAIL_LEASE_LOST/);
  await assert.rejects(() => ew('select email_mark_sent(999999, 1, $1)', ['x']), /EMAIL_NOT_FOUND/);
  await ew('select email_mark_sent($1, 1, $2)', [a, '  provider-123  ']);
  let row = (await q('select * from email_outbox where id = $1', [a]))[0];
  assert.deepEqual([row.status, row.provider_ref, row.locked_until, row.last_error], ['sent', 'provider-123', null, null]); assert.ok(row.sent_at);
  await assert.rejects(() => ew('select email_mark_sent($1, 1, $2)', [a, 'x']), /EMAIL_LEASE_LOST/);
  await assert.rejects(() => ew('select email_mark_failed($1, 1, $2)', [a, 'x']), /EMAIL_LEASE_LOST/);
  await assert.rejects(() => db.exec(`update email_outbox set subject = 'Changed' where id = ${b}`), /INSERT_ONLY_TABLE/);
  await assert.rejects(() => db.exec(`update email_outbox set status = 'queued' where id = ${a}`), /INSERT_ONLY_TABLE/);                  // a sent message never goes back
  await assert.rejects(() => db.exec(`delete from email_outbox where id = ${a}`), /INSERT_ONLY_TABLE/);
  await assert.rejects(() => db.exec('truncate email_outbox cascade'), /INSERT_ONLY_TABLE/);
  // Failure ladder on b.
  const waits = [1, 5, 15, 60];
  for (let k = 1; k <= 4; k++) {
    assert.equal((await ew('select email_mark_failed($1, $2, $3) as r', [b, k, k === 2 ? '  ' : 'SMTP 421 try later']))[0].r, 'queued');
    row = (await q('select * from email_outbox where id = $1', [b]))[0];
    assert.deepEqual([row.status, row.attempts, row.locked_until], ['queued', k, null]);
    assert.equal(row.last_error, k === 2 ? 'SEND_FAILED' : 'SMTP 421 try later');
    const wait = row.run_after.getTime() - Date.now();
    assert.ok(Math.abs(wait - waits[k - 1] * 60e3) < 20e3, `attempt ${k}: waits ${wait} ms`);
    assert.ok(!(await ew('select email_claim_batch(10) as c'))[0].c.some((x) => x.id === b));                         // not before its time
    await db.exec(`update email_outbox set run_after = now() where id = ${b}`);
    const again = (await ew('select email_claim_batch(10) as c'))[0].c.find((x) => x.id === b);
    assert.equal(again.attempt, k + 1);
  }
  const alertsBefore = (await q("select count(*)::int as n from owner_alerts where kind = 'EMAIL_FAILED'"))[0].n;
  assert.equal((await ew('select email_mark_failed($1, 5, $2) as r', [b, 'x'.repeat(900)]))[0].r, 'failed');
  row = (await q('select * from email_outbox where id = $1', [b]))[0];
  assert.deepEqual([row.status, row.last_error.length, row.locked_until], ['failed', 500, null]);
  const al = (await q("select * from owner_alerts where kind = 'EMAIL_FAILED' order by id desc limit 1"))[0];
  assert.equal((await q("select count(*)::int as n from owner_alerts where kind = 'EMAIL_FAILED'"))[0].n, alertsBefore + 1);
  assert.deepEqual([al.payload.email_id, al.payload.email_kind, al.payload.subject], [b, 'OWNER_ALERT', 'Subject T-b']); assert.equal(al.payload.last_error.length, 200);
  assert.equal(Number((await ew('select queue_owner_alert_emails() as n'))[0].n), 0);                                  // the failure notice is in-app only
  // A worker that died: the lease runs out and another sender takes over; on the last attempt it is failed, not looped.
  await db.exec(`update email_outbox set locked_until = now() - interval '1 second' where id = ${c}`);
  const re = (await ew('select email_claim_batch(10) as c'))[0].c.find((x) => x.id === c);
  assert.equal(re.attempt, 2);
  await db.exec(`update email_outbox set locked_until = now() - interval '1 second', attempts = 5 where id = ${c}`);
  assert.deepEqual((await ew('select email_claim_batch(10) as c'))[0].c, []);
  row = (await q('select * from email_outbox where id = $1', [c]))[0];
  assert.deepEqual([row.status, row.last_error], ['failed', 'LEASE_EXPIRED_AFTER_LAST_ATTEMPT']);
  assert.equal((await q("select count(*)::int as n from owner_alerts where kind = 'EMAIL_FAILED'"))[0].n, alertsBefore + 2);
  // Sending an alert email stamps the alert as emailed; sending a reminder touches no alert.
  const alertRow = (await q("insert into owner_alerts(kind, payload) values ('RENDER_STUCK', '{\"document_number\": \"INV-2027-0100\", \"attempts\": 2}') returning id"))[0].id;
  assert.equal(Number((await ew('select queue_owner_alert_emails() as n'))[0].n), 1);
  const em = (await ew('select email_claim_batch(10) as c'))[0].c.find((x) => x.subject.includes('PDF is taking too long'));
  assert.equal((await q('select emailed_at from owner_alerts where id = $1', [alertRow]))[0].emailed_at, null);
  await ew('select email_mark_sent($1, $2, null)', [em.id, em.attempt]);
  assert.ok((await q('select emailed_at from owner_alerts where id = $1', [alertRow]))[0].emailed_at);
  assert.equal((await q('select provider_ref from email_outbox where id = $1', [em.id]))[0].provider_ref, null);
  assert.equal(Number((await ew('select queue_owner_alert_emails() as n'))[0].n), 0);
});

await t('M5 the Owner inbox: only the Owner, newest first, unread count, read once, works when the subscription has lapsed', async () => {
  const all = (await owner('select list_owner_alerts() as r'))[0].r;
  assert.ok(all.items.length >= 5);
  assert.equal(all.unread, all.items.filter((x) => x.read_at === null).length);
  const times = all.items.map((x) => x.created_at); assert.deepEqual(times, [...times].sort().reverse());
  assert.ok(all.items.every((x) => ['id', 'kind', 'payload', 'created_at', 'read_at', 'emailed_at'].every((k) => k in x)));
  assert.ok(all.items.some((x) => x.kind === 'BANK_CHANGE_REQUESTED' && x.payload.account_number === '0123456789'));      // the Owner sees the full number in the app
  assert.equal((await owner('select list_owner_alerts(false, 2) as r'))[0].r.items.length, 2);
  for (const l of [0, 201, null]) await assert.rejects(() => owner('select list_owner_alerts(false, $1)', [l]), /LIMIT_INVALID/, String(l));
  for (const fn of [staff, disp, clerk]) {
    await assert.rejects(() => fn('select list_owner_alerts()'), /CAPABILITY_DENIED/);
    await assert.rejects(() => fn('select mark_alert_read(1)'), /CAPABILITY_DENIED/);
    await assert.rejects(() => fn('select mark_all_alerts_read()'), /CAPABILITY_DENIED/);
  }
  const first = all.items.at(-1);
  await owner('select mark_alert_read($1)', [first.id]);
  const read1 = (await q('select read_at from owner_alerts where id = $1', [first.id]))[0].read_at; assert.ok(read1);
  await owner('select mark_alert_read($1)', [first.id]);
  assert.equal((await q('select read_at from owner_alerts where id = $1', [first.id]))[0].read_at.getTime(), read1.getTime());   // reading twice keeps the first time
  await assert.rejects(() => owner('select mark_alert_read(999999)'), /ALERT_NOT_FOUND/);
  const unreadNow = (await owner('select list_owner_alerts(true, 200) as r'))[0].r;
  assert.ok(unreadNow.items.every((x) => x.read_at === null)); assert.equal(unreadNow.unread, all.unread - 1);
  // Read-only mode: alerts stay visible and can be dismissed.
  await putSub('annual', new Date(Date.now() - 864e5).toISOString());
  assert.equal((await owner('select list_owner_alerts() as r'))[0].r.items.length, all.items.length);
  assert.equal(Number((await owner('select mark_all_alerts_read() as n'))[0].n), all.unread - 1);
  assert.equal((await owner('select list_owner_alerts() as r'))[0].r.unread, 0);
  assert.equal(Number((await owner('select mark_all_alerts_read() as n'))[0].n), 0);
  await putSub('annual', '2099-01-01T00:00:00Z');
  // An alert's content cannot be edited, only its read and emailed marks.
  await assert.rejects(() => db.exec(`update owner_alerts set payload = '{}' where id = ${first.id}`), /INSERT_ONLY_TABLE/);
  await assert.rejects(() => db.exec(`delete from owner_alerts where id = ${first.id}`), /INSERT_ONLY_TABLE/);
});

await t('M6 the banner: days left by Lagos calendar day, quiet until the first reminder window, warning near the end, read-only and blocked states, paused, deactivated', async () => {
  const dayAt = (n) => new Date(Date.now() + n * 864e5).toISOString();
  const banner = async (fn = staff) => (await fn('select subscription_banner() as b'))[0].b;
  await putSub('annual', dayAt(90));
  let b = await banner();
  assert.deepEqual([b.mode, b.reason, b.plan, b.days_left, b.show, b.level], ['full', 'ACTIVE', 'annual', 90, false, 'info']);
  await putSub('annual', dayAt(31)); assert.equal((await banner()).show, false);
  await putSub('annual', dayAt(30)); b = await banner(); assert.deepEqual([b.days_left, b.show, b.level], [30, true, 'info']);
  await putSub('annual', dayAt(2)); b = await banner(); assert.deepEqual([b.days_left, b.show, b.level], [2, true, 'info']);
  await putSub('annual', dayAt(1)); b = await banner(); assert.deepEqual([b.days_left, b.show, b.level], [1, true, 'warning']);
  await putSub('annual', new Date(Date.now() + 36e5).toISOString()); b = await banner(); assert.equal(b.days_left === 0 || b.days_left === 1, true);
  // After the end: read-only during the grace days, then blocked.
  await putSub('annual', dayAt(-1)); b = await banner();
  assert.deepEqual([b.mode, b.reason, b.days_left, b.show, b.level], ['read_only', 'GRACE', -1, true, 'warning']);
  assert.ok(b.grace_ends_on > b.ends_on);
  await putSub('annual', dayAt(-8)); b = await banner();
  assert.deepEqual([b.mode, b.reason, b.show, b.level], ['blocked', 'EXPIRED', true, 'danger']);
  // Trial, paused, no row.
  await putSub('trial', dayAt(10)); b = await banner(); assert.deepEqual([b.mode, b.reason, b.plan, b.days_left, b.show], ['full', 'TRIAL', 'trial', 10, true]);
  await putSub('annual', dayAt(90), "update subscription set paused_at = now(), pause_reason = 'ABUSE'");
  b = await banner(); assert.deepEqual([b.mode, b.reason, b.level, b.show], ['blocked', 'PAUSED', 'danger', true]);
  await db.exec('delete from subscription');
  b = await banner(); assert.deepEqual([b.mode, b.show, b.level, b.ends_on, b.days_left], ['blocked', true, 'danger', null, null]);
  await putSub('annual', '2099-01-01T00:00:00Z');
  // Everyone signed in sees it; a deactivated person and an anonymous caller do not.
  for (const fn of [owner, disp, clerk]) assert.equal((await banner(fn)).mode, 'full');
  const gone = '00000000-0000-0000-0000-0000000000c1'; await db.exec(`insert into auth.users(id) values ('${gone}')`);
  await owner('select assign_role($1, $2, $3)', [gone, 'Left Staff', await roleId('Staff')]);
  await owner('select deactivate_user($1)', [gone]);
  await assert.rejects(() => banner(who(gone)), /CAPABILITY_DENIED/);
  await assert.rejects(() => banner(who(NOBODY)), /CAPABILITY_DENIED/);
  await assert.rejects(() => banner(anon), /permission denied/);
});

await t('M7 the outbox never touches the books: no audit rows, numbers, documents or access change from any sender call', async () => {
  const snap = async () => (await q(`select (select count(*) from audit_log)::int as au, (select coalesce(sum(last_value), 0) from document_counters)::int as c,
    (select count(*) from documents)::int as d, (select count(*) from render_jobs)::int as rj, (select count(*) from payments)::int as p, (select count(*)::int from subscription) as s,
    (select (app_access()).mode) as mode`))[0];
  await putSub('annual', new Date(Date.now() + 5 * 864e5).toISOString());
  const before = await snap();
  await ew('select queue_owner_alert_emails()'); await ew('select queue_subscription_reminders()');
  const got = (await ew('select email_claim_batch(50) as c'))[0].c;
  for (const m of got) await ew('select email_mark_failed($1, $2, $3)', [m.id, m.attempt, 'x']);
  await owner('select list_owner_alerts()'); await staff('select subscription_banner()');
  assert.deepEqual(await snap(), before);
  assert.equal((await q('select verify_snapshot_chain() as ok'))[0].ok, true);
  await putSub('annual', '2099-01-01T00:00:00Z');
});

console.log(`\n${passed} notification test groups passed`);
