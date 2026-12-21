// get_signature_ticket (migration 0032): what the Signature and Stamp screen reads about an upload ticket (Playbook 11.11 step 6).
// Expected values are literals or are computed here in JavaScript; the SQL under test is never asked what the answer should be.
// What is NOT tested here: the signed preview link (supabase/functions/signature-upload) and the screen itself.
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
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ticketOf = async (id) => (await owner('select get_signature_ticket($1) as r', [id]))[0].r;

await t('K1 every state reads back as written: waiting, cleaned (with the preview path), rejected (with the reason), saved, and expired', async () => {
  const w = await prepare();
  assert.match(w.ticket_id, UUID);
  assert.deepEqual({ ...(await ticketOf(w.ticket_id)), expires_at: undefined }, { state: 'waiting', reject_code: null, width: null, height: null, expires_at: undefined, preview_path: null });
  assert.equal((await ticketOf(w.ticket_id)).expires_at.slice(0, 4) >= '2026', true);

  await clean(w.ticket_id, SIG1, 600, 200);
  const c = await ticketOf(w.ticket_id);
  assert.deepEqual([c.state, c.reject_code, c.width, c.height, c.preview_path], ['cleaned', null, 600, 200, `signatures/${SIG1}.png`]);
  await save(w.ticket_id);
  const s = await ticketOf(w.ticket_id);
  assert.deepEqual([s.state, s.preview_path], ['saved', `signatures/${SIG1}.png`]);

  const r = await prepare();
  await worker('select signature_ticket_rejected($1, $2)', [r.ticket_id, 'IMAGE_TOO_FAINT']);
  const rj = await ticketOf(r.ticket_id);
  assert.deepEqual([rj.state, rj.reject_code, rj.width, rj.height, rj.preview_path], ['rejected', 'IMAGE_TOO_FAINT', null, null, null]);

  const e = await prepare(); await age(e.ticket_id);
  const ex = await ticketOf(e.ticket_id);
  assert.deepEqual([ex.state, ex.preview_path], ['expired', null]);

  // A cleaned ticket whose ten minutes have passed no longer offers a preview.
  const old = await prepare(); await clean(old.ticket_id, SIG2, 500, 150); await age(old.ticket_id);
  const oc = await ticketOf(old.ticket_id);
  assert.deepEqual([oc.state, oc.preview_path], ['cleaned', null]);
});

await t('K2 only the Owner who asked may read a ticket: Staff, Deputy approver, Accountant and signed-out callers are refused; someone else\'s ticket and a made-up id get the same answer', async () => {
  const tk = await prepare();
  for (const run of [staff, deputy, acct]) await assert.rejects(() => run('select get_signature_ticket($1)', [tk.ticket_id]), /CAPABILITY_DENIED/);
  await assert.rejects(() => anonQ('select get_signature_ticket($1)', [tk.ticket_id]), /permission denied/);
  await assert.rejects(() => worker('select get_signature_ticket($1)', [tk.ticket_id]), /permission denied/);
  const other = crypto.randomUUID();
  await db.exec(`insert into signature_tickets (id, requested_by, requested_at, expires_at, upload_path)
    values ('${other}', '${STAFF}', now(), now() + interval '10 minutes', 'signature-tmp/${other}')`);
  const a = await owner('select get_signature_ticket($1)', [other]).catch((x) => x.message);
  const b = await owner('select get_signature_ticket($1)', [crypto.randomUUID()]).catch((x) => x.message);
  assert.match(String(a), /TICKET_NOT_FOUND/); assert.equal(String(a), String(b));
  await assert.rejects(() => owner('select get_signature_ticket(null)'), /TICKET_NOT_FOUND/);
});

await t('K3 reading is free of side effects and needs no fresh sign-in: no audit row, no change to the ticket or the settings, and it works with an old multi-factor session', async () => {
  const tk = await prepare(); await clean(tk.ticket_id, SIG1, 600, 200);
  const before = [await n('select count(*)::int as n from audit_log'), JSON.stringify(await q('select * from signature_tickets where id = $1', [tk.ticket_id])), JSON.stringify(await settings())];
  for (let i = 0; i < 3; i++) assert.equal((await owner('select get_signature_ticket($1) as r', [tk.ticket_id], 4000))[0].r.state, 'cleaned');
  assert.deepEqual([await n('select count(*)::int as n from audit_log'), JSON.stringify(await q('select * from signature_tickets where id = $1', [tk.ticket_id])), JSON.stringify(await settings())], before);
});

console.log(`${passed} signature ticket test groups passed`);
