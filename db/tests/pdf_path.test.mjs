// The staff PDF path function (migration 0022): who may learn the file behind an issued document's PDF.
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
const invBody = JSON.stringify({ doc_type: 'invoice', customer_id: K, payment_terms_days: 14, vat_enabled: false, lines: [{ description: 'Site survey', qty_milli: '1000', unit_kobo: '5000000' }] });
const draftBy = async (who_) => (await who_('select save_draft(null, $1::jsonb) as r', [invBody]))[0].r.id;
const issued = async (who_ = owner) => { const id = await draftBy(who_); await owner('select approve_and_issue($1)', [id]); return (await q('select * from documents where id = $1', [id]))[0]; };
const withPdf = (d) => db.exec(`insert into document_pdfs(document_id, storage_path, page_count) values ('${d.id}', 'pdf/${d.id}/${d.number}.pdf', 1)`);
const path = async (who_, id) => (await who_('select document_pdf_path($1) as r', [id]))[0].r;
const side = async () => (await q(`select (select count(*) from audit_log)::int as au, (select count(*) from documents)::int as docs, (select count(*) from document_pdfs)::int as pdf,
  (select coalesce(sum(last_value), 0) from document_counters)::int as c, (select count(*) from share_links)::int as sl`))[0];

const A = await issued(owner); await withPdf(A);          // issued by the owner, PDF ready
const B = await issued(owner);                            // issued, PDF not drawn yet
const S = await issued(staff);                            // created by Staff, PDF ready
await withPdf(S);

await t('Q1 privileges: signed-in people can call it, visitors cannot', async () => {
  await assert.rejects(() => anon('select document_pdf_path($1)', [A.id]), /permission denied/);
  await assert.rejects(() => as('', 'authenticated', () => q('select document_pdf_path($1)', [A.id])), /CAPABILITY_DENIED/);   // no signed-in person at all
  await assert.rejects(() => as(NOBODY, 'authenticated', () => q('select document_pdf_path($1)', [A.id])), /DOCUMENT_NOT_FOUND/);   // signed in, but no account here
  assert.equal((await path(owner, A.id)).number, A.number);
});

await t('Q2 the Owner gets the path, number and status of an issued document', async () => {
  assert.deepEqual(await path(owner, A.id), { storage_path: `pdf/${A.id}/${A.number}.pdf`, number: A.number, status: 'issued' });
});

await t('Q3 the creator reads their own document; another Staff member without view-all and an unknown id get the same answer', async () => {
  assert.equal((await path(staff, S.id)).storage_path, `pdf/${S.id}/${S.number}.pdf`);
  await assert.rejects(() => staff('select document_pdf_path($1)', [A.id]), (e) => /DOCUMENT_NOT_FOUND/.test(e.message));
  await assert.rejects(() => disp('select document_pdf_path($1)', [S.id]), /DOCUMENT_NOT_FOUND/);
  await assert.rejects(() => owner('select document_pdf_path($1)', [GHOST]), /DOCUMENT_NOT_FOUND/);
  await assert.rejects(() => staff('select document_pdf_path($1)', [GHOST]), /DOCUMENT_NOT_FOUND/);
});

await t('Q4 an issued document whose PDF is not drawn yet, and a draft, answer PDF_NOT_READY', async () => {
  await assert.rejects(() => owner('select document_pdf_path($1)', [B.id]), /PDF_NOT_READY/);
  const draft = await draftBy(owner);
  await assert.rejects(() => owner('select document_pdf_path($1)', [draft]), /PDF_NOT_READY/);
});

await t('Q5 a deactivated person cannot get a path even for a document they created', async () => {
  assert.ok((await path(staff, S.id)).storage_path);
  await owner('select deactivate_user($1)', [STAFF]);
  await assert.rejects(() => staff('select document_pdf_path($1)', [S.id]), /DOCUMENT_NOT_FOUND/);
  await assert.rejects(() => owner('select document_pdf_path($1)', [GHOST]), /DOCUMENT_NOT_FOUND/);
});

await t('Q6 it works in every subscription state: an expired plan still lets the Owner download', async () => {
  await setSub('2000-01-01T00:00:00Z');
  assert.equal((await path(owner, A.id)).number, A.number);
  await setSub('2099-01-01T00:00:00Z');
});

await t('Q7 it changes nothing: no audit row, no counter, no share link, no document or PDF row', async () => {
  const before = await side();
  await path(owner, A.id);
  await assert.rejects(() => owner('select document_pdf_path($1)', [B.id]));
  await assert.rejects(() => owner('select document_pdf_path($1)', [GHOST]));
  assert.deepEqual(await side(), before);
});

console.log(`\n${passed} pdf path test groups passed`);
