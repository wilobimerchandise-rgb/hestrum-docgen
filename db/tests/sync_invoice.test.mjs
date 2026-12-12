// Offline invoice approval intent (Playbook 10.6, 12.6, threat T-44). The edge function is simulated by calling the two sync functions as the `sync_service` role.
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


// ---- invoice helpers ----
const approverRoleId = (await owner('select save_role(null, $1, $2::jsonb) as id', ['Approver', JSON.stringify([{ capability: 'draft.create_own' }, { capability: 'draft.view_all' }, { capability: 'documents.approve_issue', cap_kobo: 20000000 }])]))[0].id;
await owner('select assign_role($1, $2, $3)', [CLERK, 'Kemi Adebayo', approverRoleId]);                              // Kemi becomes the approver in this file
const APPROVER = CLERK; const approver = clerk;
const TOTAL = '5000000';                                                                                          // 1 x N50,000.00, VAT off
const invDoc = (over = {}) => JSON.stringify({ doc_type: 'invoice', customer_id: K, payment_terms_days: 14, lines: [{ description: 'Site survey', qty_milli: '1000', unit_kobo: over.unit ?? TOTAL }] });
const ownerInvoice = async (unit) => (await owner('select save_draft(null, $1::jsonb) as r', [invDoc({ unit })]))[0].r.id;
const staffInvoice = async (unit) => { const id = (await staff('select save_draft(null, $1::jsonb) as r', [invDoc({ unit })]))[0].r.id; await staff('select submit_document($1)', [id]); return id; };
const unlock = (secAgo = 30) => iso(Date.now() - secAgo * 1000);
// What the phone saw when the approver tapped Approve: the revision, the VAT state and rate (strings for numbers) and the total. Read here, as the phone would have downloaded them.
const seen = async (id) => { const d = await doc(id); return { base_revision: String(d.revision), vat_enabled: d.vat_enabled, vat_rate_bp: '0' }; };
const inv = async (id, total = TOTAL, unlocked = unlock()) => ({ document_id: id, ...(await seen(id).catch(() => ({ base_revision: '1', vat_enabled: false, vat_rate_bp: '0' }))), approved_total_kobo: total, unlocked_at: unlocked });
const invCounts = async () => (await q(`select (select count(*) from documents where doc_type = 'invoice' and snapshot is not null)::int as issued,
  (select coalesce(sum(last_value), 0) from document_counters where doc_type = 'invoice')::int as c, (select count(*) from render_jobs)::int as jobs`))[0];

await t('V1 the Owner approves on a phone: the server recomputes, issues under the real identity, queues the PDF, and a retry is a no-op', async () => {
  const dev = await register(OWNER, 'Owner invoice phone');
  const id = await ownerInvoice();
  const b = await invCounts();
  const k = tok(); const n = tok();
  const body = await inv(id);                                                                                            // a retry resends the identical signed body
  const r = await sync(dev, 'invoice.issue', body, { k, n });
  assert.equal(r.status, 'applied', JSON.stringify(r)); assert.equal(r.code, null);
  assert.match(r.number, /^[A-Z]+-\d{4}-\d{4}$/);
  const d = await doc(id);
  assert.deepEqual([d.status, d.number, d.issued_by, String(d.total_kobo)], ['issued', r.number, OWNER, TOTAL]);
  const a = await invCounts();
  assert.deepEqual([a.issued, a.c, a.jobs], [b.issued + 1, b.c + 1, b.jobs + 1]);
  const again = await sync(dev, 'invoice.issue', body, { k, n });
  assert.equal(again.duplicate, true); assert.equal(again.number, r.number);
  assert.deepEqual(await invCounts(), a);
  assert.equal((await q("select actor from audit_log where action = 'ISSUE_DOCUMENT' and subject = $1", [id]))[0].actor, OWNER);
  assert.equal((await q('select verify_snapshot_chain() as ok'))[0].ok, true);
  assert.equal((await q("select coalesce(current_setting('request.jwt.claims', true), '') as c"))[0].c, '');
});

await t('V2 STALE_REVISION (record changed) and TOTAL_CHANGED (claimed total differs): a draft edited after approval is held, nothing is issued and no number is used; re-approving the new total works', async () => {
  const dev = await register(OWNER, 'Owner stale phone');
  const id = await ownerInvoice();
  const stale = await inv(id);                                                                                      // what the phone saw: revision r, N50,000.00
  await owner('select save_draft($1, $2::jsonb)', [id, invDoc({ unit: '7500000' })]);                               // edited to N75,000.00 after the phone approved N50,000.00
  assert.ok(Number((await doc(id)).revision) > Number(stale.base_revision));
  const b = await invCounts();
  const r = await sync(dev, 'invoice.issue', stale);
  assert.deepEqual([r.status, r.code, r.number], ['attention', 'STALE_REVISION', null]);
  assert.equal((await doc(id)).status, 'draft');
  assert.deepEqual(await invCounts(), b);
  const r2 = await sync(dev, 'invoice.issue', await inv(id, '7500000'));
  assert.equal(r2.status, 'applied');
  assert.equal(String((await doc(id)).total_kobo), '7500000');
  // An already issued invoice: the same total returns the number, a different total is stale.
  const c = (await invCounts()).c;
  const same = await sync(dev, 'invoice.issue', await inv(id, '7500000'));
  assert.deepEqual([same.status, same.number], ['applied', r2.number]);
  assert.equal((await invCounts()).c, c);
  const diff = await sync(dev, 'invoice.issue', await inv(id, TOTAL));
  assert.deepEqual([diff.status, diff.code], ['attention', 'TOTAL_CHANGED']);
  // Totals the phone claims for itself never matter: a lower claimed total than the draft is refused, never trusted.
  const id3 = await ownerInvoice('9000000');
  const low = await sync(dev, 'invoice.issue', await inv(id3, '100'));
  assert.deepEqual([low.status, low.code], ['attention', 'TOTAL_CHANGED']);
  assert.equal((await doc(id3)).status, 'draft');
});

await t('V3 the unlock rule: no unlock, a future unlock, or an unlock more than 5 minutes before the action is held as UNLOCK_REQUIRED', async () => {
  const dev = await register(OWNER, 'Owner unlock phone');
  const id = await ownerInvoice();
  const at = Date.now() - 3600e3;                                                                                  // the action was signed an hour ago, offline
  const cases = [
    [{ document_id: id, approved_total_kobo: TOTAL }, 'missing'],
    [{ document_id: id, approved_total_kobo: TOTAL, unlocked_at: 'yesterday' }, 'not a time'],
    [{ document_id: id, approved_total_kobo: TOTAL, unlocked_at: iso(at + 60e3) }, 'after the action'],
    [{ document_id: id, approved_total_kobo: TOTAL, unlocked_at: iso(at - 301e3) }, 'over 5 minutes before'],
  ];
  for (const [p, label] of cases) {
    const r = await sync(dev, 'invoice.issue', p, { at: iso(at) });
    assert.deepEqual([r.status, r.code], ['attention', 'UNLOCK_REQUIRED'], label);
  }
  assert.equal((await doc(id)).status, 'draft');
  const ok = await sync(dev, 'invoice.issue', await inv(id, TOTAL, iso(at - 299e3)), { at: iso(at) });
  assert.equal(ok.status, 'applied');                                                                              // an hour later at sync, the unlock still counts: it was fresh when the action was signed
  // The unlock is only a stand-in for step-up on this intent: the online path still needs real MFA.
  const id2 = await ownerInvoice();
  await assert.rejects(() => owner('select approve_and_issue($1)', [id2], 600), /MFA_REQUIRED/);
  assert.equal((await q("select fresh_mfa() as f"))[0].f, false);
});

await t('V4 payload checks: approved total must be whole kobo digits; only invoices; unknown document; wrong document type', async () => {
  const dev = await register(OWNER, 'Owner payload phone');
  const id = await ownerInvoice();
  for (const bad of [undefined, '', '-5', '50.00', '5e6', ' 5000000', '1'.repeat(16), 5000000]) {
    const p = { ...(await inv(id)) }; delete p.approved_total_kobo; if (bad !== undefined) p.approved_total_kobo = bad;
    const r = await sync(dev, 'invoice.issue', p);
    assert.deepEqual([r.status, r.code], ['attention', 'PAYLOAD_INVALID'], String(bad));
  }
  const ghost = await sync(dev, 'invoice.issue', await inv(GHOST));
  assert.deepEqual([ghost.status, ghost.code, ghost.document_id], ['attention', 'DOCUMENT_NOT_FOUND', null]);
  const wb = await mkDraft();
  const w = await sync(dev, 'invoice.issue', await inv(wb));
  assert.deepEqual([w.status, w.code], ['attention', 'KIND_MISMATCH']);
  assert.equal((await doc(wb)).status, 'pending_approval');
  const quote = (await owner('select save_draft(null, $1::jsonb) as r', [JSON.stringify({ doc_type: 'quotation', customer_id: K, valid_until: addDays(today, 10), lines: [{ description: 'Quote item', qty_milli: '1000', unit_kobo: TOTAL }] })]))[0].r.id;
  const qr = await sync(dev, 'invoice.issue', await inv(quote));
  assert.deepEqual([qr.status, qr.code], ['attention', 'KIND_MISMATCH']);
  assert.equal((await doc(quote)).status, 'draft');
  assert.equal((await q('select count(*)::int as n from documents where id = $1 and number is not null', [id]))[0].n, 0);
});

await t('V5 a delegated approver: capability, four-eyes and the kobo cap still apply at sync; the unlock stands in for MFA', async () => {
  const dev = await register(APPROVER, 'Approver phone');
  const small = await staffInvoice();                                                                              // N50,000.00, by Staff, under the N200,000.00 cap
  const ok = await sync(dev, 'invoice.issue', await inv(small));
  assert.equal(ok.status, 'applied', JSON.stringify(ok));
  assert.equal((await doc(small)).issued_by, APPROVER);
  const big = await staffInvoice('30000000');                                                                      // N300,000.00, over the cap
  const over = await sync(dev, 'invoice.issue', await inv(big, '30000000'));
  assert.deepEqual([over.status, over.code], ['attention', 'OVER_CAP']);
  assert.equal((await doc(big)).status, 'pending_approval');
  const own = (await approver('select save_draft(null, $1::jsonb) as r', [invDoc()]))[0].r.id.toString();
  const four = await sync(dev, 'invoice.issue', await inv(own));
  assert.deepEqual([four.status, four.code], ['attention', 'FOUR_EYES']);
  assert.equal((await doc(own)).status, 'draft');
  // A person without the capability is rejected, not held.
  const sdev = await register(STAFF, 'Staff phone for invoices');
  const s2 = await staffInvoice();
  const den = await sync(sdev, 'invoice.issue', await inv(s2));
  assert.deepEqual([den.status, den.code], ['rejected', 'CAPABILITY_REVOKED']);
  assert.equal((await doc(s2)).status, 'pending_approval');
  // Revoke the approver's role at the desk: the old lease no longer helps.
  await owner('select assign_role($1, $2, $3)', [APPROVER, 'Kemi Adebayo', await roleId('Staff')]);
  const s3 = await staffInvoice();
  const gone = await sync(dev, 'invoice.issue', await inv(s3));
  assert.deepEqual([gone.status, gone.code], ['rejected', 'CAPABILITY_REVOKED']);
  await owner('select assign_role($1, $2, $3)', [APPROVER, 'Kemi Adebayo', approverRoleId]);
});

await t('V6 revoked device, lapsed subscription and the clock rules apply to invoices too', async () => {
  const dev = await register(OWNER, 'Owner lapse phone');
  const id = await ownerInvoice();
  await setSub(new Date(Date.now() - 864e5).toISOString());
  const b = await invCounts();
  const r = await sync(dev, 'invoice.issue', await inv(id));
  assert.equal(r.status, 'attention'); assert.match(r.code, /^ACCESS_/);
  assert.deepEqual(await invCounts(), b);
  await setSub('2099-01-01T00:00:00Z');
  const ahead = await sync(dev, 'invoice.issue', await inv(id), { at: iso(Date.now() + 10 * 60e3) });
  assert.deepEqual([ahead.status, ahead.code], ['attention', 'CLOCK_AHEAD']);
  const old = await sync(dev, 'invoice.issue', await inv(id, TOTAL, iso(Date.now() - 20 * 864e5)), { at: iso(Date.now() - 20 * 864e5 + 30e3) });
  assert.deepEqual([old.status, old.code], ['rejected', 'LEASE_EXPIRED']);
  const rev = await register(OWNER, 'Owner revoked phone');
  await owner('select revoke_device($1)', [rev]);
  const rr = await sync(rev, 'invoice.issue', await inv(id));
  assert.deepEqual([rr.status, rr.code], ['rejected', 'DEVICE_REVOKED']);
  assert.equal((await doc(id)).status, 'draft');
  assert.equal((await sync(dev, 'invoice.issue', await inv(id))).status, 'applied');
});

await t('V7 the ledger accepts invoice.issue and still refuses unknown kinds; an Owner-run list shows held invoices', async () => {
  const dev = await register(OWNER, 'Owner ledger phone');
  const id = await ownerInvoice();
  const held = await sync(dev, 'invoice.issue', await inv(id, '1'));
  assert.equal(held.code, 'TOTAL_CHANGED');
  const rows = (await owner('select list_sync_attention(100) as l'))[0].l;
  assert.ok(rows.some((x) => x.id === held.intent_id && x.kind === 'invoice.issue' && x.document_id === id));
  await assert.rejects(() => sync(dev, 'quote.issue', { document_id: id }), /KIND_INVALID/);
  await assert.rejects(() => db.exec(`insert into sync_intents(device_id, user_id, idempotency_key, nonce, kind, payload, client_time, status) values ('${dev}', '${OWNER}', 'zzzzzzzz1', 'zzzzzzzz2', 'invoice.void', '{}', now(), 'applied')`), /sync_intents_kind_check/);
});

console.log(`\n${passed} invoice sync test groups passed`);
