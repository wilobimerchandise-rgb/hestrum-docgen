// Signature settings, versions and upload tickets (Playbook 11.11, delivery step 1; tests T-54 (database side), T-60 to T-65, T-68 (database side), T-64).
// Expected values are literals or are computed here in JavaScript; the SQL under test is never asked what the answer should be.
// What is NOT tested here: the image cleaning (step 2), the stamp (step 3), the PDF block (step 4) and real storage.
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';

const OWNER = '00000000-0000-0000-0000-0000000000a1';
const STAFF = '00000000-0000-0000-0000-0000000000a2';
const DEPUTY = '00000000-0000-0000-0000-0000000000a3';
const ACCT = '00000000-0000-0000-0000-0000000000a7';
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
const owner = who(OWNER); const staff = who(STAFF); const deputy = who(DEPUTY); const acct = who(ACCT);
const worker = (sql, params) => as(NOBODY, 'render_worker', () => q(sql, params));
const anonQ = (sql, params) => as(NOBODY, 'anon', () => q(sql, params));
const ew = (sql, params) => as(NOBODY, 'email_worker', () => q(sql, params));
const setSub = (periodEnd) => db.exec(`delete from subscription; insert into subscription(plan, current_period_end) values ('annual', '${periodEnd}')`);
const sha = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
const SIG1 = sha('synthetic signature image one');
const SIG2 = sha('synthetic signature image two');
const n = async (sql, params) => (await q(sql, params))[0].n;

await db.exec(`
  create schema auth;
  create table auth.users(id uuid primary key);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('app.uid', true), '')::uuid $$;
  create role anon nologin; create role authenticated nologin;
  grant usage on schema auth to anon, authenticated;
  grant execute on function auth.uid() to anon, authenticated;
  insert into auth.users(id) values ('${OWNER}'), ('${STAFF}'), ('${DEPUTY}'), ('${ACCT}');
`);
for (const f of fs.readdirSync(new URL('../migrations/', import.meta.url)).sort()) {
  await db.exec(fs.readFileSync(new URL(`../migrations/${f}`, import.meta.url), 'utf8'));
}
await db.exec(`
  insert into commercial_config(trial_days, grace_days, reminder_days, price_notice_days) values (14, 7, '{30,7,1}', 30);
  insert into plan_prices(effective_from, annual_fee_kobo) values ('2000-01-01', 100000000);
  insert into profiles(user_id, full_name, role, role_id) values ('${OWNER}', 'Ngozi Eze', 'owner', (select id from roles where is_owner));
  insert into business_settings(business_name, address, registration_number, tin, vat_enabled, vat_rate_bp, bank_name, account_name, account_number, short_pay_cap_kobo)
    values ('Hestrum Projects & Services Limited', '12 Example Road, Port Harcourt, Rivers State', 'RC 0000000', '00000000-0001', true, 750,
            'Example Bank Plc', 'Hestrum Projects & Services Limited', '0000000000', 500000);
`);
await setSub('2099-01-01T00:00:00Z');
const roleId = async (name) => (await q('select id from roles where name = $1', [name]))[0].id;
for (const [uid, name, role] of [[STAFF, 'Chinedu Eze', 'Staff'], [DEPUTY, 'Ada Okoro', 'Deputy approver'], [ACCT, 'Tunde Ojo', 'Accountant']]) {
  await owner('select assign_role($1, $2, $3)', [uid, name, await roleId(role)]);
}

// ---- helpers ---------------------------------------------------------------------------------------------------------------
const prepare = async () => (await owner('select prepare_signature_upload() as r'))[0].r;
const clean = (ticket, s = SIG1, w = 600, h = 200) => worker('select signature_ticket_cleaned($1, $2, $3, $4)', [ticket, s, w, h]);
const save = async (ticket, age) => (await owner('select save_signature($1) as r', [ticket], age))[0].r;
// A complete, successful change from start to finish.
const change = async (s, w = 600, h = 200) => { const tk = await prepare(); await clean(tk.ticket_id, s, w, h); return save(tk.ticket_id); };
// Moves a ticket's clock into the past, as a database superuser could (triggers off for this one statement), to test expiry without waiting 10 minutes.
const age = async (id) => {
  await db.exec(`set session_replication_role = replica`);
  try { await db.exec(`update signature_tickets set requested_at = now() - interval '11 minutes', expires_at = now() - interval '1 minute' where id = '${id}'`); }
  finally { await db.exec(`set session_replication_role = origin`); }
};
const settings = async () => (await owner('select get_signature_settings() as r'))[0].r;
const audits = (action) => q('select * from audit_log where action = $1 order by id', [action]);

// ---- tests -----------------------------------------------------------------------------------------------------------------
await t('G1 the start state: one settings row, no signature, both toggles on; nobody can read or write the tables directly', async () => {
  assert.equal(await n('select count(*)::int as n from signature_settings'), 1);
  assert.deepEqual(await settings(), { version_id: null, sha256: null, width: null, height: null, show_signature: true, show_stamp: true });
  for (const tb of ['signature_versions', 'signature_settings', 'signature_tickets']) {
    for (const run of [owner, staff, anonQ]) await assert.rejects(() => run(`select * from ${tb}`), /permission denied/, tb);
    for (const sql of [`insert into ${tb} default values`, `update ${tb} set created_by = null`, `delete from ${tb}`]) {
      await assert.rejects(() => owner(sql), /permission denied|does not exist|column/, sql);
    }
  }
  // The worker may read where a version's file is, and nothing else in these tables.
  assert.equal(await n('select count(*)::int as n from signature_versions', []), 0);
  await worker('select sha256, path, width, height from signature_versions');
  await assert.rejects(() => worker('select created_by from signature_versions'), /permission denied/);
  await assert.rejects(() => worker('select * from signature_tickets'), /permission denied/);
  await assert.rejects(() => worker('select * from signature_settings'), /permission denied/);
  for (const sql of ['select signature_state()', 'select authorisation_snapshot()']) {
    for (const run of [owner, staff, worker, anonQ]) await assert.rejects(() => run(sql), /permission denied/, sql);
  }
});

await t('G2 (T-60) only the Owner may use the owner functions: Staff, Deputy approver, Accountant and a signed-out caller are all refused', async () => {
  const tk = await prepare();
  await clean(tk.ticket_id);
  const before = await n('select count(*)::int as n from audit_log');
  const calls = [
    ['select get_signature_settings()'], ['select prepare_signature_upload()'], ['select save_signature($1)', [tk.ticket_id]],
    ['select remove_signature()'], ['select set_signature_toggles(false, false)'],
  ];
  for (const run of [staff, deputy, acct]) {
    for (const [sql, params] of calls) await assert.rejects(() => run(sql, params), /CAPABILITY_DENIED/, sql);
  }
  for (const [sql, params] of calls) await assert.rejects(() => anonQ(sql, params), /permission denied/, sql);
  // A forged owner id is not a thing a caller can supply: the ticket belongs to whoever asked for it. The Owner's ticket is invisible to others.
  assert.equal(await n('select count(*)::int as n from audit_log'), before);
  assert.equal((await settings()).sha256, null);
  // the one ticket is used up later by the flow tests; leave it unsaved and abandon it here
  await db.exec(`update signature_tickets set status = 'rejected', reject_code = 'ABANDONED', result_sha256 = null, result_width = null, result_height = null, saved_at = null where id = '${tk.ticket_id}'`)
    .catch((e) => assert.match(String(e.message), /INSERT_ONLY_TABLE/));
});

await t('G3 (T-61) a stale multi-factor session is refused at prepare, at save, at remove and at the toggles; a fresh one works', async () => {
  const STALE = 4000;
  await assert.rejects(() => owner('select prepare_signature_upload()', [], STALE), /MFA_REQUIRED/);
  const tk = await prepare();
  await clean(tk.ticket_id);
  await assert.rejects(() => save(tk.ticket_id, STALE), /MFA_REQUIRED/);
  assert.equal((await settings()).sha256, null);                                                       // nothing saved
  await assert.rejects(() => owner('select remove_signature()', [], STALE), /MFA_REQUIRED/);
  await assert.rejects(() => owner('select set_signature_toggles(false, true)', [], STALE), /MFA_REQUIRED/);
  assert.deepEqual(await q('select show_signature, show_stamp from signature_settings'), [{ show_signature: true, show_stamp: true }]);
  const ok = await save(tk.ticket_id);                                                                 // the same ticket works with a fresh session
  assert.equal(ok.sha256, SIG1);
});

await t('G4 (T-63) read-only and blocked subscriptions refuse every change but still allow reading', async () => {
  await setSub(new Date(Date.now() - 30 * 864e5).toISOString());
  try {
    for (const sql of ['select prepare_signature_upload()', 'select remove_signature()', 'select set_signature_toggles(false, false)', 'select save_signature(gen_random_uuid())']) {
      await assert.rejects(() => owner(sql), /ACCESS_/, sql);
    }
    assert.equal((await settings()).sha256, SIG1);
  } finally { await setSub('2099-01-01T00:00:00Z'); }
  await setSub(new Date(Date.now() - 400 * 864e5).toISOString());
  try {
    await assert.rejects(() => owner('select prepare_signature_upload()'), /ACCESS_/);
    await assert.rejects(() => owner('select set_signature_toggles(true, true)'), /ACCESS_/);
  } finally { await setSub('2099-01-01T00:00:00Z'); }
});

await t('G5 the first save wrote one version row, moved the pointer, wrote one audit row with old and new version ids and hashes, and alerted the Owner (T-64)', async () => {
  const v = await q('select * from signature_versions');
  assert.equal(v.length, 1);
  assert.deepEqual([v[0].sha256, v[0].path, v[0].width, v[0].height, v[0].created_by], [SIG1, `signatures/${SIG1}.png`, 600, 200, OWNER]);
  const a = await audits('SIGNATURE_CHANGED');
  assert.equal(a.length, 1);
  assert.equal(a[0].actor, OWNER);
  assert.equal(a[0].subject, 'signature');
  assert.deepEqual(a[0].before, { version_id: null, sha256: null, width: null, height: null, show_signature: true, show_stamp: true });
  assert.deepEqual(a[0].after, { version_id: v[0].id, sha256: SIG1, width: 600, height: 200, show_signature: true, show_stamp: true });
  assert.deepEqual(Object.keys(a[0].after).sort(), ['height', 'sha256', 'show_signature', 'show_stamp', 'version_id', 'width']);   // ids and hashes only, never image bytes
  const al = await q("select payload from owner_alerts where kind = 'SIGNATURE_CHANGED' order by id");
  assert.deepEqual(al.map((r) => r.payload), [{ action: 'added', old_sha256: null, new_sha256: SIG1 }]);
  const tk = await q("select status, saved_at is not null as saved from signature_tickets where status = 'saved'");
  assert.deepEqual(tk, [{ status: 'saved', saved: true }]);
});

await t('G6 the ticket: valid for exactly 10 minutes, a save before cleaning is refused, a retry of a finished save changes nothing', async () => {
  const tk = await prepare();
  assert.equal(tk.upload_path, `signature-tmp/${tk.ticket_id}`);
  const row = (await q('select requested_at, expires_at, requested_by, upload_path, status from signature_tickets where id = $1', [tk.ticket_id]))[0];
  assert.equal(row.expires_at.getTime() - row.requested_at.getTime(), 600000);
  assert.deepEqual([row.requested_by, row.upload_path, row.status], [OWNER, `signature-tmp/${tk.ticket_id}`, 'waiting']);
  await assert.rejects(() => save(tk.ticket_id), /TICKET_NOT_READY/);
  const queue = (await worker('select signature_worker_queue() as r'))[0].r;
  assert.deepEqual(queue.to_clean.map((x) => x.ticket_id), [tk.ticket_id]);
  assert.deepEqual(queue.to_delete.map((x) => x.ticket_id).includes(tk.ticket_id), false);
  await clean(tk.ticket_id, SIG2, 640, 180);
  await assert.rejects(() => clean(tk.ticket_id, SIG2, 640, 180), /TICKET_NOT_WAITING/);                // a second report is refused
  await assert.rejects(() => worker('select signature_ticket_rejected($1, $2)', [tk.ticket_id, 'TOO_FAINT']), /TICKET_NOT_WAITING/);
  const first = await save(tk.ticket_id);
  const again = await save(tk.ticket_id);                                                                // retry after a lost answer
  assert.deepEqual(again, first);
  assert.equal(first.sha256, SIG2);
  assert.equal(await n("select count(*)::int as n from audit_log where action = 'SIGNATURE_CHANGED'"), 2);   // one per real change
  assert.equal(await n('select count(*)::int as n from signature_versions'), 2);
  assert.deepEqual((await q("select payload from owner_alerts where kind = 'SIGNATURE_CHANGED' order by id desc limit 1"))[0].payload,
    { action: 'replaced', old_sha256: SIG1, new_sha256: SIG2 });
  const a = (await audits('SIGNATURE_CHANGED'))[1];
  assert.equal(a.before.sha256, SIG1);
  assert.equal(a.after.sha256, SIG2);
  assert.notEqual(a.before.version_id, a.after.version_id);
});

await t('G7 (T-54, T-57, T-58 database side) a rejected or invalid result is never saved and the current signature stays', async () => {
  const before = await settings();
  const versions = await n('select count(*)::int as n from signature_versions');
  const tk = await prepare();
  await worker('select signature_ticket_rejected($1, $2)', [tk.ticket_id, 'IMAGE_TOO_BLURRY']);
  await assert.rejects(() => save(tk.ticket_id), /TICKET_REJECTED/);
  await assert.rejects(() => clean(tk.ticket_id), /TICKET_NOT_WAITING/);
  const tk2 = await prepare();
  for (const [s, w, h] of [[SIG1.toUpperCase(), 600, 200], ['abc', 600, 200], [SIG1, 901, 200], [SIG1, 0, 200], [SIG1, 600, 0], [SIG1, 600, 5001], [null, 600, 200]]) {
    await assert.rejects(() => clean(tk2.ticket_id, s, w, h), /RESULT_INVALID/, `${s} ${w} ${h}`);
  }
  for (const code of ['lower', 'AB', null, 'HAS SPACE', 'X'.repeat(41)]) {
    await assert.rejects(() => worker('select signature_ticket_rejected($1, $2)', [tk2.ticket_id, code]), /REJECT_CODE_INVALID/, String(code));
  }
  await assert.rejects(() => save(tk2.ticket_id), /TICKET_NOT_READY/);
  await assert.rejects(() => clean('00000000-0000-0000-0000-00000000dead', SIG1, 1, 1), /TICKET_NOT_FOUND/);
  assert.deepEqual(await settings(), before);
  assert.equal(await n('select count(*)::int as n from signature_versions'), versions);
});

await t('G8 a ticket belongs to the Owner who asked; an unknown ticket gives the same answer as someone else\'s', async () => {
  const tk = await prepare();
  await clean(tk.ticket_id, SIG1, 600, 200);
  await assert.rejects(() => owner('select save_signature($1)', ['00000000-0000-0000-0000-00000000dead']), /TICKET_NOT_FOUND/);
  // a different (second) person cannot even reach save: capability is refused first, so the ticket id is never confirmed to them
  await assert.rejects(() => staff('select save_signature($1)', [tk.ticket_id]), /CAPABILITY_DENIED/);
  // A cleaned ticket that someone else asked for (made directly, as a database superuser could) is not the Owner's to save: same answer as an unknown ticket.
  const foreign = '00000000-0000-0000-0000-00000000f0f0';
  await db.exec(`insert into signature_tickets(id, requested_by, requested_at, expires_at, upload_path, status, result_sha256, result_width, result_height, cleaned_at)
    values ('${foreign}', '${STAFF}', now(), now() + interval '10 minutes', 'signature-tmp/${foreign}', 'cleaned', '${SIG2}', 10, 10, now())`);
  await assert.rejects(() => owner('select save_signature($1)', [foreign]), /TICKET_NOT_FOUND/);
  assert.equal((await q('select status from signature_tickets where id = $1', [foreign]))[0].status, 'cleaned');
  // Same hash again: the existing version row is reused (versions are unique by hash), the pointer moves back, and it is audited as a change.
  const before = await n('select count(*)::int as n from signature_versions');
  const s = await save(tk.ticket_id);
  assert.equal(s.sha256, SIG1);
  assert.equal(await n('select count(*)::int as n from signature_versions'), before);
  assert.equal((await audits('SIGNATURE_CHANGED')).length, 3);
});

await t('G9 expiry on the database clock: an expired ticket cannot be cleaned or saved; its temporary upload is listed for deletion and can be marked deleted only when it is closed', async () => {
  const tk = await prepare();
  await age(tk.ticket_id);
  await assert.rejects(() => clean(tk.ticket_id), /TICKET_EXPIRED/);
  const queue0 = (await worker('select signature_worker_queue() as r'))[0].r;
  assert.equal(queue0.to_clean.some((x) => x.ticket_id === tk.ticket_id), false);
  assert.equal(queue0.to_delete.some((x) => x.ticket_id === tk.ticket_id), true);
  await worker('select signature_ticket_temp_deleted($1)', [tk.ticket_id]);
  await worker('select signature_ticket_temp_deleted($1)', [tk.ticket_id]);                           // idempotent
  const after = (await worker('select signature_worker_queue() as r'))[0].r;
  assert.equal(after.to_delete.some((x) => x.ticket_id === tk.ticket_id), false);
  // cleaned in time, but the Owner confirms too late
  const tk2 = await prepare();
  await clean(tk2.ticket_id, SIG2, 640, 180);
  await age(tk2.ticket_id);
  await assert.rejects(() => save(tk2.ticket_id), /TICKET_EXPIRED/);
  assert.equal((await settings()).sha256, SIG1);
  // a ticket that is still open and in time may not be marked as deleted
  const tk3 = await prepare();
  await assert.rejects(() => worker('select signature_ticket_temp_deleted($1)', [tk3.ticket_id]), /TICKET_STILL_OPEN/);
  await assert.rejects(() => worker('select signature_ticket_temp_deleted($1)', ['00000000-0000-0000-0000-00000000dead']), /TICKET_NOT_FOUND/);
  // finished tickets (cleaned, rejected, saved) are listed for deletion straight away, and leave the list once marked
  await clean(tk3.ticket_id, SIG2, 640, 180);
  let queue = (await worker('select signature_worker_queue() as r'))[0].r;
  assert.equal(queue.to_delete.some((x) => x.ticket_id === tk3.ticket_id), true);
  assert.equal(queue.to_clean.some((x) => x.ticket_id === tk3.ticket_id), false);
  for (const x of queue.to_delete) await worker('select signature_ticket_temp_deleted($1)', [x.ticket_id]);
  queue = (await worker('select signature_worker_queue() as r'))[0].r;
  assert.deepEqual(queue.to_delete, []);
  assert.equal(await n('select count(*)::int as n from signature_tickets where temp_deleted_at is null and status <> $1', ['waiting']), 0);
});

await t('G10 (T-68 database side) toggles are saved, audited and survive; Remove keeps every version; remove twice is refused', async () => {
  const cur = await settings();
  const t1 = (await owner('select set_signature_toggles(false, true) as r'))[0].r;
  assert.deepEqual([t1.show_signature, t1.show_stamp, t1.sha256], [false, true, cur.sha256]);
  const t2 = (await owner('select set_signature_toggles(false, false) as r'))[0].r;
  assert.deepEqual([t2.show_signature, t2.show_stamp], [false, false]);
  assert.deepEqual([(await settings()).show_signature, (await settings()).show_stamp], [false, false]);   // read back after the writes ("reload")
  const ta = await audits('SIGNATURE_TOGGLES');
  assert.equal(ta.length, 2);
  assert.deepEqual([ta[1].before.show_stamp, ta[1].after.show_stamp], [true, false]);
  await assert.rejects(() => owner('select set_signature_toggles(null, true)'), /FLAG_REQUIRED/);
  await assert.rejects(() => owner('select set_signature_toggles(true, null)'), /FLAG_REQUIRED/);
  assert.equal(await n("select count(*)::int as n from owner_alerts where kind = 'SIGNATURE_CHANGED'"), 3);     // toggles do not raise the fraud alert

  const versions = await n('select count(*)::int as n from signature_versions');
  const rm = (await owner('select remove_signature() as r'))[0].r;
  assert.deepEqual([rm.version_id, rm.sha256], [null, null]);
  assert.equal(await n('select count(*)::int as n from signature_versions'), versions);                         // never deleted
  await assert.rejects(() => owner('select remove_signature()'), /NO_SIGNATURE/);
  const ra = await audits('SIGNATURE_REMOVED');
  assert.equal(ra.length, 1);
  assert.equal(ra[0].before.sha256, cur.sha256);
  assert.equal(ra[0].after.sha256, null);
  assert.deepEqual((await q("select payload from owner_alerts where kind = 'SIGNATURE_CHANGED' order by id desc limit 1"))[0].payload,
    { action: 'removed', old_sha256: cur.sha256, new_sha256: null });
  // a new signature after Remove works and keeps the toggles the Owner chose
  const again = await change(SIG2, 640, 180);
  assert.deepEqual([again.sha256, again.show_signature, again.show_stamp], [SIG2, false, false]);
  await owner('select set_signature_toggles(true, true)');
});

await t('G11 the versions are insert-only and the tickets only move forward, even for the table owner', async () => {
  for (const sql of ["update signature_versions set width = 1", 'delete from signature_versions', 'truncate signature_versions']) {
    await assert.rejects(() => db.exec(sql), /INSERT_ONLY_TABLE|cannot truncate a table referenced/, sql);   // the foreign key from the settings row stops TRUNCATE first
  }
  for (const sql of ['delete from signature_settings', 'truncate signature_settings']) await assert.rejects(() => db.exec(sql), /INSERT_ONLY_TABLE/, sql);
  await assert.rejects(() => db.exec("insert into signature_settings(singleton) values (false)"), /violates check|duplicate/);
  await assert.rejects(() => db.exec('insert into signature_settings default values'), /duplicate key/);          // exactly one row
  const saved = (await q("select id from signature_tickets where status = 'saved' limit 1"))[0].id;
  const rejected = (await q("select id from signature_tickets where status = 'rejected' limit 1"))[0].id;
  const waitingId = (await prepare()).ticket_id;
  for (const sql of [
    `update signature_tickets set status = 'saved', saved_at = now(), result_sha256 = '${SIG1}', result_width = 5, result_height = 5 where id = '${waitingId}'`,   // waiting -> saved skips the clean step
    `update signature_tickets set status = 'waiting', saved_at = null where id = '${saved}'`,
    `update signature_tickets set result_sha256 = '${'f'.repeat(64)}' where id = '${saved}'`,
    `update signature_tickets set saved_at = now() where id = '${saved}'`,
    `update signature_tickets set status = 'cleaned', reject_code = null, result_sha256 = '${SIG1}', result_width = 1, result_height = 1 where id = '${rejected}'`,
    `update signature_tickets set expires_at = expires_at + interval '1 hour' where id = '${saved}'`,
    `update signature_tickets set requested_by = '${STAFF}' where id = '${saved}'`,
    `update signature_tickets set upload_path = 'x' where id = '${saved}'`,
    `update signature_tickets set temp_deleted_at = null where id = '${saved}'`,
    `delete from signature_tickets where id = '${saved}'`, 'truncate signature_tickets',
  ]) {
    await assert.rejects(() => db.exec(sql), /INSERT_ONLY_TABLE|violates check/, sql);
  }
  // table rules refuse impossible rows too
  await assert.rejects(() => db.exec(`insert into signature_versions(sha256, path, width, height, created_by) values ('${sha('x')}', 'signatures/other.png', 10, 10, '${OWNER}')`), /violates check/);
  await assert.rejects(() => db.exec(`insert into signature_versions(sha256, path, width, height, created_by) values ('${sha('y')}', 'signatures/${sha('y')}.png', 901, 10, '${OWNER}')`), /violates check/);
});

await t('G12 what an issued document will record: the current signature hash or none, both flags, and the Owner\'s name', async () => {
  const snap = async () => (await q('select authorisation_snapshot() as r'))[0].r;
  assert.deepEqual(await snap(), { signature_sha256: SIG2, show_signature: true, show_stamp: true, owner_name: 'Ngozi Eze' });
  await owner('select set_signature_toggles(false, true)');
  assert.deepEqual(await snap(), { signature_sha256: SIG2, show_signature: false, show_stamp: true, owner_name: 'Ngozi Eze' });
  await owner('select remove_signature()');
  assert.deepEqual(await snap(), { signature_sha256: null, show_signature: false, show_stamp: true, owner_name: 'Ngozi Eze' });
  await owner('select set_signature_toggles(true, true)');
});

await t('G13 the Owner\'s email for a signature change says what happened in plain words and never carries a hash', async () => {
  const baseline = await n('select count(*)::int as n from email_outbox');
  await ew('select queue_owner_alert_emails()');
  const rows = await q("select subject, body, recipient from email_outbox where source_alert_id in (select id from owner_alerts where kind = 'SIGNATURE_CHANGED') order by id");
  assert.equal(rows.length, await n("select count(*)::int as n from owner_alerts where kind = 'SIGNATURE_CHANGED'"));
  assert.ok(rows.length >= 5);
  assert.ok(rows.every((r) => r.recipient === 'owner'));
  const subjects = new Set(rows.map((r) => r.subject));
  assert.deepEqual([...subjects].sort(), [
    'Hestrum DocGen: a signature was added to your documents',
    'Hestrum DocGen: the signature on your documents was removed',
    'Hestrum DocGen: the signature on your documents was replaced',
  ]);
  for (const r of rows) {
    assert.ok(r.body.includes('Settings > Business details > Signature and Stamp') && r.body.includes('change your password'), r.body);
    assert.ok(!/[0-9a-f]{64}/.test(r.body), 'no hash in an email');
  }
  assert.ok(rows.find((r) => r.subject.includes('added')).body.startsWith('The signature that prints on your new documents was added.'));
  assert.ok((await n('select count(*)::int as n from email_outbox')) > baseline);
  // the older alert kinds still read as before
  const old = (await q("select alert_email_text('BANK_CHANGE_ACTIVATED', '{\"bank_name\":\"B\",\"account_name\":\"A\",\"account_number\":\"0123456789\"}'::jsonb) as r"))[0].r;
  assert.equal(old.subject, 'Hestrum DocGen: your bank details have changed');
  assert.equal((await q("select alert_email_text('CHAIN_MISMATCH', '{\"week_start\":\"2026-12-07\",\"problems\":[\"SNAPSHOT_CHAIN\"]}'::jsonb) as r"))[0].r.subject, 'Hestrum DocGen: the weekly records check found a problem');
  assert.equal((await q("select alert_email_text('NOT_A_KIND', '{}'::jsonb) as r"))[0].r, null);
});

await t('G14 the worker role has exactly its four signature functions and no Owner function; the Owner role has no worker function', async () => {
  const ownerOnly = ['get_signature_settings()', 'prepare_signature_upload()', 'remove_signature()', 'set_signature_toggles(false, true)'];
  for (const sql of ownerOnly) await assert.rejects(() => worker(`select ${sql}`), /permission denied/, sql);
  await assert.rejects(() => worker('select save_signature(gen_random_uuid())'), /permission denied/);
  for (const sql of ['select signature_worker_queue()', 'select signature_ticket_cleaned(gen_random_uuid(), $$a$$, 1, 1)', 'select signature_ticket_rejected(gen_random_uuid(), $$ABC$$)',
    'select signature_ticket_temp_deleted(gen_random_uuid())']) {
    await assert.rejects(() => owner(sql), /permission denied/, sql);
    await assert.rejects(() => staff(sql), /permission denied/, sql);
    await assert.rejects(() => anonQ(sql), /permission denied/, sql);
  }
});

console.log(`\n${passed} signature test groups passed`);
await db.close();
