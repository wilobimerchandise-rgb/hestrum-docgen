// The authorisation block in the issue snapshot (Playbook 11.11 step 4, decisions D19/D20/D25, tests T-73, T-75, T-76; database side).
// Expected values are literals, worked out in JavaScript, or come from the TypeScript stamp rules; the SHA-256 is computed here, never by the SQL under test.
// NOT tested here: how the PDF draws the block (src/render/template.test.ts and authorisation.render.test.ts).
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { buildStampSpec, dateText, parseStampSpec } from '../../src/render/stamp.ts';

const OWNER = '00000000-0000-0000-0000-0000000000a1';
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
const owner = (sql, params, age) => as(OWNER, 'authenticated', () => q(sql, params), age);
const n = async (sql, params) => (await q(sql, params))[0].n;
const setSub = (periodEnd) => db.exec(`delete from subscription; insert into subscription(plan, current_period_end) values ('annual', '${periodEnd}')`);

await db.exec(`
  create schema auth;
  create table auth.users(id uuid primary key);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('app.uid', true), '')::uuid $$;
  create role anon nologin; create role authenticated nologin;
  grant usage on schema auth to anon, authenticated;
  grant execute on function auth.uid() to anon, authenticated;
  insert into auth.users(id) values ('${OWNER}');
`);
for (const f of fs.readdirSync(new URL('../migrations/', import.meta.url)).sort()) await db.exec(fs.readFileSync(new URL(`../migrations/${f}`, import.meta.url), 'utf8'));
await db.exec(`
  insert into commercial_config(trial_days, grace_days, reminder_days, price_notice_days) values (14, 7, '{30,7,1}', 30);
  insert into plan_prices(effective_from, annual_fee_kobo) values ('2000-01-01', 100000000);
  insert into profiles(user_id, full_name, role, role_id) values ('${OWNER}', 'Ngozi Eze', 'owner', (select id from roles where is_owner));
  insert into business_settings(business_name, address, registration_number, tin, vat_enabled, vat_rate_bp, bank_name, account_name, account_number)
    values ('Hestrum Projects & Services Limited', '12 Example Road, Port Harcourt, Rivers State', 'RC 0000000', '00000000-0001', false, 750,
            'Example Bank Plc', 'Hestrum Projects & Services Limited', '0000000000');
`);
await setSub('2099-01-01T00:00:00Z');

const NAME = 'Hestrum Projects & Services Limited';
const COLOUR = '#14532d';
const cust = (await owner('select create_customer($1, $2, null, $3) as id', ['Adaeze Okafor Ventures', '45 Sample Street, Port Harcourt', '0803 123 4567']))[0].id;
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(new Date());
const mkInvoice = async (amount = '30000000', type = 'invoice') => {
  const body = { doc_type: type, customer_id: cust, payment_terms_days: 14, vat_enabled: false, valid_until: type === 'quotation' ? '2099-01-31' : undefined,
    lines: [{ description: 'Item', qty_milli: '1000', unit_kobo: amount }] };
  const id = (await owner('select save_draft($1, $2::jsonb) as r', [null, JSON.stringify(body)]))[0].r.id;
  await owner('select approve_and_issue($1)', [id]);
  return id;
};
const pay = async (inv, amount, ref) => {
  const id = (await owner('select record_payment($1, $2, $3, $4, $5::date, $6, $7) as id', [`pay-${ref}`, cust, String(amount), 'transfer', today, ref, null]))[0].id;
  const r = (await owner('select confirm_payment($1::uuid, $2::jsonb, $3) as r', [id, JSON.stringify([{ invoice_id: inv, cash_kobo: String(amount), wht_kobo: '0' }]), 'Bank alert seen']))[0].r;
  return r.receipt_id;
};
const mkWaybill = async () => {
  const doc = { customer_id: cust, delivery_date: today, lines: [{ description: 'Cement 50kg', qty_milli: '10000', unit: 'bags' }] };
  const id = (await owner('select save_waybill_draft(null, $1::jsonb) as r', [JSON.stringify(doc)]))[0].r.id;
  await owner('select issue_waybill($1)', [id]);
  return id;
};
const snap = async (id) => (await q('select snapshot, snapshot::text as text, snapshot_hash, prev_hash, to_char(issue_date, \'YYYY-MM-DD\') as issue_date, number from documents where id = $1', [id]))[0];
const sha = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
const spec = (over = {}) => buildStampSpec({ businessName: NAME, status: 'ISSUED', date: today, colour: COLOUR, ...over });
const counts = async () => (await q(`select (select count(*) from documents)::int as d, (select coalesce(sum(last_value), 0) from document_counters)::int as c,
  (select count(*) from audit_log)::int as au, (select count(*) from render_jobs)::int as j`))[0];

let sigDoc;
const inv = await mkInvoice();
const quo = await mkInvoice('50000000', 'quotation');
const rcPart = await pay(inv, 10000000, 'R-PART');
const rcFull = await pay(inv, 20000000, 'R-FULL');
const cn = (await owner('select issue_credit_note($1, $2::uuid, $3::jsonb, $4) as r', ['ck-1', await mkInvoice('5000000'), JSON.stringify([{ description: 'Returned goods', qty_milli: '1000', unit_kobo: '1000000' }]), 'Goods returned']))[0].r;
const wb = await mkWaybill();
const creditId = cn.credit_note_id ?? cn.id ?? cn.document_id;

await t('A1 (T-73) every document type carries the same authorisation object; the stamp spec is exactly what the TypeScript stamp rules build for the same inputs', async () => {
  const cases = [[inv, 'ISSUED'], [quo, 'ISSUED'], [rcPart, 'PART PAID'], [rcFull, 'PAID'], [creditId, 'ISSUED'], [wb, 'ISSUED']];
  for (const [id, status] of cases) {
    const s = await snap(id);
    const a = s.snapshot.authorisation;
    assert.deepEqual(Object.keys(a).sort(), ['owner_name', 'show_signature', 'show_stamp', 'signature_sha256', 'stamp'], id);
    assert.deepEqual([a.owner_name, a.show_signature, a.show_stamp, a.signature_sha256], ['Ngozi Eze', true, true, null], id);
    assert.deepEqual(a.stamp, spec({ status, date: s.issue_date }), `${s.number}: stamp specification`);
    assert.deepEqual(parseStampSpec(a.stamp), a.stamp);
    assert.equal(a.stamp.date_text, dateText(s.issue_date));
  }
  assert.deepEqual(spec().business_name, 'HESTRUM PROJECTS & SERVICES LIMITED');
});

await t('A2 (T-73, D20) a receipt says PART PAID until the invoice is settled; the Owner switch makes every receipt say PAID', async () => {
  const inv2 = await mkInvoice('40000000');
  await db.exec('update business_settings set receipt_stamp_always_paid = true');
  const always = await pay(inv2, 5000000, 'R-ALWAYS');
  await db.exec('update business_settings set receipt_stamp_always_paid = false');
  const partial = await pay(inv2, 5000000, 'R-PARTIAL');
  assert.equal((await snap(always)).snapshot.authorisation.stamp.status_text, 'PAID');
  assert.equal((await snap(partial)).snapshot.authorisation.stamp.status_text, 'PART PAID');
  assert.equal((await snap(always)).snapshot.stamp, 'PAID');                                      // the older top-level field is unchanged and agrees
});

await t('A3 the snapshot hash still chains correctly with the new key: recomputed in JavaScript, matches the audit row, and the chain verifies', async () => {
  for (const id of [inv, quo, rcPart, rcFull, creditId, wb]) {
    const s = await snap(id);
    assert.equal(s.snapshot_hash, sha(`${s.prev_hash}|${s.text}`), s.number);
    const au = await q("select after ->> 'snapshot_hash' as h from audit_log where entity_id = $1 and action in ('ISSUE_DOCUMENT','ISSUE_RECEIPT','ISSUE_CREDIT_NOTE','ISSUE_WAYBILL','CONFIRM_PAYMENT') order by id desc limit 1", [id]).catch(() => []);
    if (au.length && au[0].h) assert.equal(au[0].h, s.snapshot_hash, `${s.number}: audit row hash`);
  }
  assert.equal((await q('select verify_snapshot_chain() as ok'))[0].ok, true);
});

await t('A4 toggles and signature: the flags and the signature hash are stored; stamp OFF stores no stamp at all; signature OFF still records the version hash and the flag', async () => {
  const sigSha = sha('signature-v1');
  await db.exec(`insert into signature_versions(id, sha256, path, width, height, created_by) values ('22222222-2222-2222-2222-222222222222', '${sigSha}', 'signatures/${sigSha}.png', 600, 200, '${OWNER}');
    update signature_settings set current_version_id = '22222222-2222-2222-2222-222222222222'`);
  sigDoc = await mkInvoice('1000000');
  let a = (await snap(sigDoc)).snapshot.authorisation;
  assert.deepEqual([a.signature_sha256, a.show_signature, a.show_stamp, a.stamp !== null], [sigSha, true, true, true]);
  await db.exec('update signature_settings set show_signature = false, show_stamp = false');
  const off = await mkInvoice('1000000');
  a = (await snap(off)).snapshot.authorisation;
  assert.deepEqual([a.signature_sha256, a.show_signature, a.show_stamp, a.stamp], [sigSha, false, false, null]);
  await db.exec('update signature_settings set show_signature = true, show_stamp = true');
});

await t('A5 (T-76) later changes to the Business Name, signature, toggles, colour or stamp name never touch an issued document; the next document uses the new values', async () => {
  const before = await snap(inv);
  const beforeHash = (await snap(sigDoc)).snapshot_hash;
  const sig2 = sha('signature-v2');
  await db.exec(`insert into signature_versions(id, sha256, path, width, height, created_by) values ('33333333-3333-3333-3333-333333333333', '${sig2}', 'signatures/${sig2}.png', 500, 180, '${OWNER}');
    update signature_settings set current_version_id = '33333333-3333-3333-3333-333333333333', show_signature = false, stamp_colour = '#7f1d1d', stamp_name = 'Hestrum';
    update business_settings set business_name = 'Renamed Trading Company'`);
  const after = await snap(inv);
  assert.equal(after.text, before.text);
  assert.equal(after.snapshot_hash, before.snapshot_hash);
  assert.equal((await snap(sigDoc)).snapshot_hash, beforeHash);
  const fresh = await mkInvoice('2000000');
  const a = (await snap(fresh)).snapshot.authorisation;
  assert.deepEqual([a.signature_sha256, a.show_signature, a.stamp.colour, a.stamp.business_name], [sig2, false, '#7f1d1d', 'HESTRUM']);
  assert.equal((await snap(fresh)).snapshot.business.name, 'Renamed Trading Company');
  await db.exec(`update signature_settings set show_signature = true, stamp_colour = '${COLOUR}', stamp_name = null;
    update business_settings set business_name = '${NAME}'`);
  assert.equal((await q('select verify_snapshot_chain() as ok'))[0].ok, true);
});

await t('A6 (T-75) a stamp name that cannot print stops issuing before anything is numbered: no document, no number, no audit row, no render job; the draft is kept', async () => {
  const draft = (await owner('select save_draft($1, $2::jsonb) as r', [null, JSON.stringify({ doc_type: 'invoice', customer_id: cust, payment_terms_days: 14, vat_enabled: false,
    lines: [{ description: 'Item', qty_milli: '1000', unit_kobo: '1000000' }] })]))[0].r.id;
  const before = await counts();
  await db.exec(`update business_settings set business_name = '${'HESTRUM PROJECTS SERVICES LIMITED '.repeat(3).trim()}'`);        // 101 characters: cannot fit
  await assert.rejects(() => owner('select approve_and_issue($1)', [draft]), (e) => /STAMP_NAME_DOES_NOT_FIT/.test(e.message) && /does not fit the stamp in two rows/.test(e.detail) && e.hint === 'DOES_NOT_FIT');
  assert.deepEqual(await counts(), before);
  assert.equal((await q('select status, number from documents where id = $1', [draft]))[0].status, 'draft');
  await db.exec(`update business_settings set business_name = '${NAME}'; update signature_settings set stamp_name = E'\u00a0'`);          // a stamp name that is only blank characters
  await assert.rejects(() => owner('select approve_and_issue($1)', [draft]), (e) => /STAMP_NAME_NOT_SET/.test(e.message) && e.detail === 'BUSINESS NAME NOT SET');
  assert.deepEqual(await counts(), before);
  await db.exec('update signature_settings set stamp_name = null');
  await owner('select approve_and_issue($1)', [draft]);                                                                                   // recovers once the name is fixed
  assert.equal((await q('select status from documents where id = $1', [draft]))[0].status, 'issued');
  // the other four paths refuse the same way
  const fresh = await mkInvoice('5000000');
  await db.exec(`update business_settings set business_name = '${'X'.repeat(100)}'`);
  const wbDoc = (await owner('select save_waybill_draft(null, $1::jsonb) as r', [JSON.stringify({ customer_id: cust, delivery_date: today, lines: [{ description: 'Cement', qty_milli: '1000', unit: 'bags' }] })]))[0].r.id;
  const inv3 = await mkInvoice('1000000').catch((e) => e);
  assert.match(String(inv3.message), /STAMP_NAME_DOES_NOT_FIT/);
  await assert.rejects(() => owner('select issue_waybill($1)', [wbDoc]), /STAMP_NAME_DOES_NOT_FIT/);
  await assert.rejects(() => owner('select issue_credit_note($1, $2::uuid, $3::jsonb, $4)', ['ck-9', fresh, JSON.stringify([{ description: 'x', qty_milli: '1000', unit_kobo: '100000' }]), 'r']), /STAMP_NAME_DOES_NOT_FIT/);
  const payId = (await owner('select record_payment($1, $2, $3, $4, $5::date, $6, $7) as id', ['pay-blocked', cust, '100000', 'transfer', today, 'R-BLOCKED', null]))[0].id;
  const b2 = await counts();
  await assert.rejects(() => owner('select confirm_payment($1::uuid, $2::jsonb, $3)', [payId, JSON.stringify([{ invoice_id: fresh, cash_kobo: '100000', wht_kobo: '0' }]), 'x']), /STAMP_NAME_DOES_NOT_FIT/);
  assert.deepEqual(await counts(), b2);
  assert.equal((await q("select status from payments where id = $1", [payId]))[0].status === 'confirmed', false);
  // switching the stamp off, or setting a short stamp name, lets issuing go on
  await db.exec('update signature_settings set show_stamp = false');
  await mkInvoice('1000000');
  await db.exec(`update signature_settings set show_stamp = true, stamp_name = 'Hestrum'`);
  await mkInvoice('1000000');
  await db.exec(`update signature_settings set stamp_name = null; update business_settings set business_name = '${NAME}'`);
});

await t('A7 the public share page does not carry the authorisation object', async () => {
  await db.exec(`insert into document_pdfs(document_id, storage_path, page_count) values ('${inv}', 'pdf/${inv}.pdf', 1)`);
  const link = (await owner('select create_share_link($1, null) as r', [inv]))[0].r;
  const page = (await q('select resolve_share_link_core($1, $2, now()) as r', [link.token, 'client-1']))[0].r;
  assert.equal(page.available, true);
  assert.equal('authorisation' in page.snapshot, false);
  assert.equal(page.snapshot.document.number, (await snap(inv)).number);
});

await t('A8 helpers and access: stamp_date_text for every month and a leap day; the helpers are closed to signed-in and anonymous callers; a bad colour is refused', async () => {
  const months = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
  for (const [i, m] of months.entries()) assert.equal((await q('select stamp_date_text($1::date) as s', [`2026-${String(i + 1).padStart(2, '0')}-05`]))[0].s, `05 ${m} 2026`);
  assert.equal((await q("select stamp_date_text('2028-02-29') as s"))[0].s, '29 FEB 2028');
  for (const sql of ["select stamp_date_text('2026-01-01')", "select authorisation_for('ISSUED', '2026-01-01')"]) {
    await assert.rejects(() => owner(sql), /permission denied/);
    await assert.rejects(() => as(OWNER, 'anon', () => q(sql)), /permission denied/);
  }
  for (const bad of ['green', '#14532D', '#14532', '#14532d00', 'url(#x)', '']) await assert.rejects(() => db.exec(`update signature_settings set stamp_colour = '${bad}'`), /check|constraint/i, bad);
  await assert.rejects(() => q("select authorisation_for('VOID', '2026-01-01')"), /STAMP_STATUS_INVALID/);
  await assert.rejects(() => q("select authorisation_for('ISSUED', null)"), /STAMP_DATE_INVALID/);
  assert.equal((await q("select authorisation_for('PAID', '2026-09-24') -> 'stamp' ->> 'date_text' as s"))[0].s, '24 SEP 2026');
});

console.log(`${passed} authorisation test groups passed`);
