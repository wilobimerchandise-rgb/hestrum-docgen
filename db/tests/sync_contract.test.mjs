// Sync server contract (Playbook 12.6): the order of checks, the result codes, dependencies and the bad-signature note. Expected values are written from the playbook table, not from the migration.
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



// ---- helpers ----
const approverRoleId = (await owner('select save_role(null, $1, $2::jsonb) as id', ['Approver', JSON.stringify([{ capability: 'draft.create_own' }, { capability: 'draft.view_all' }, { capability: 'documents.approve_issue', cap_kobo: 20000000 }])]))[0].id;
await owner('select assign_role($1, $2, $3)', [CLERK, 'Kemi Adebayo', approverRoleId]);
const APPROVER = CLERK; const approver = clerk;
const TOTAL = '5000000';
const invDoc = (over = {}) => JSON.stringify({ doc_type: 'invoice', customer_id: K, payment_terms_days: 14, lines: [{ description: 'Site survey', qty_milli: '1000', unit_kobo: over.unit ?? TOTAL }], ...(over.vat ? { vat_enabled: true } : {}) });
const ownerInvoice = async (over) => (await owner('select save_draft(null, $1::jsonb) as r', [invDoc(over)]))[0].r.id;
const staffInvoice = async (unit) => { const id = (await staff('select save_draft(null, $1::jsonb) as r', [invDoc({ unit })]))[0].r.id; await staff('select submit_document($1)', [id]); return id; };
const unlock = () => iso(Date.now() - 30e3);
const payloadFor = async (id, total = TOTAL) => { const d = await doc(id); return { document_id: id, base_revision: String(d.revision), vat_enabled: d.vat_enabled, vat_rate_bp: d.vat_enabled ? '750' : '0', approved_total_kobo: total, unlocked_at: unlock() }; };
const invCounts = async () => (await q(`select (select count(*) from documents where doc_type = 'invoice' and snapshot is not null)::int as issued,
  (select coalesce(sum(last_value), 0) from document_counters where doc_type = 'invoice')::int as c`))[0];
const noteRows = async () => (await q("select actor, subject, after from audit_log where action = 'SYNC_SIGNATURE_REJECTED' order by id"));

await t('S1 revision: starts at 1, moves on every draft or line change, and does not move on an untouched save or when the document is issued', async () => {
  const id = await ownerInvoice();
  const r0 = Number((await doc(id)).revision);
  assert.equal(r0 >= 1, true);
  await owner('select save_draft($1, $2::jsonb)', [id, invDoc({ unit: '6000000' })]);
  const r1 = Number((await doc(id)).revision); assert.ok(r1 > r0, 'a line change moves the revision');
  await db.exec(`update documents set updated_at = now() where id = '${id}'`);
  assert.equal(Number((await doc(id)).revision), r1, 'touching updated_at alone does not move it');
  await db.exec(`update document_lines set description = 'Renamed' where document_id = '${id}'`);
  const r2 = Number((await doc(id)).revision); assert.ok(r2 > r1, 'a line edit moves it');
  const dev = await register(OWNER, 'Owner revision phone');
  const r = await sync(dev, 'invoice.issue', await payloadFor(id, '6000000'));
  assert.equal(r.status, 'applied', JSON.stringify(r));
  assert.equal(Number((await doc(id)).revision), r2, 'issuing leaves the revision the approver saw');
});

await t('S2 check order (12.6): revision is checked before VAT/rate, VAT/rate before total, and authority codes beat all three', async () => {
  const dev = await register(OWNER, 'Owner order phone');
  const id = await ownerInvoice();
  const base = await payloadFor(id);
  // Everything wrong at once: the revision code wins.
  const all = await sync(dev, 'invoice.issue', { ...base, base_revision: '999', vat_enabled: true, vat_rate_bp: '1', approved_total_kobo: '1' });
  assert.deepEqual([all.status, all.code], ['attention', 'STALE_REVISION']);
  // Revision right, VAT and total wrong: the rate code wins.
  const vat = await sync(dev, 'invoice.issue', { ...base, vat_enabled: true, vat_rate_bp: '750', approved_total_kobo: '1' });
  assert.deepEqual([vat.status, vat.code], ['attention', 'RATE_CHANGED']);
  const rate = await sync(dev, 'invoice.issue', { ...base, vat_rate_bp: '500', approved_total_kobo: '1' });
  assert.deepEqual([rate.status, rate.code], ['attention', 'RATE_CHANGED']);
  // Only the total wrong.
  const tot = await sync(dev, 'invoice.issue', { ...base, approved_total_kobo: '4999999' });
  assert.deepEqual([tot.status, tot.code], ['attention', 'TOTAL_CHANGED']);
  // Nothing was issued by any of them, and no number was used.
  assert.equal((await doc(id)).status, 'draft'); assert.equal((await doc(id)).number, null);
  // A person without the capability gets the authority code even though the values are also wrong.
  const sdev = await register(STAFF, 'Staff order phone');
  const sid = await staffInvoice();
  const den = await sync(sdev, 'invoice.issue', { ...(await payloadFor(sid)), base_revision: '999', approved_total_kobo: '1' });
  assert.deepEqual([den.status, den.code], ['rejected', 'CAPABILITY_REVOKED']);
  // An over-cap invoice with a wrong total: OVER_CAP, not TOTAL_CHANGED.
  const adev = await register(APPROVER, 'Approver order phone');
  const big = await staffInvoice('30000000');
  const oc = await sync(adev, 'invoice.issue', { ...(await payloadFor(big, '1')) });
  assert.deepEqual([oc.status, oc.code], ['attention', 'OVER_CAP']);
  // And the right values, in the end, apply.
  assert.equal((await sync(dev, 'invoice.issue', base)).status, 'applied');
});

await t('S3 a failed check consumes no number and leaves nothing issued, even though the issue ran first', async () => {
  const dev = await register(OWNER, 'Owner rollback phone');
  const id = await ownerInvoice();
  const b = await invCounts();
  const jobs = (await q('select count(*)::int as n from render_jobs'))[0].n;
  const bad = await sync(dev, 'invoice.issue', { ...(await payloadFor(id)), approved_total_kobo: '1' });
  assert.equal(bad.code, 'TOTAL_CHANGED');
  assert.deepEqual(await invCounts(), b);
  assert.equal((await q('select count(*)::int as n from render_jobs'))[0].n, jobs);
  assert.equal((await q("select count(*)::int as n from audit_log where action = 'ISSUE_DOCUMENT' and subject = $1", [id]))[0].n, 0);
  assert.equal((await q('select verify_snapshot_chain() as ok'))[0].ok, true);
  const ok = await sync(dev, 'invoice.issue', await payloadFor(id));
  assert.equal(ok.status, 'applied');
  assert.equal((await invCounts()).c, b.c + 1, 'the first number is used only once, by the successful approval');
});

await t('S4 RATE_CHANGED: the VAT rate in settings changed after the approver looked, and a VAT invoice is held', async () => {
  const dev = await register(OWNER, 'Owner vat phone');
  await db.exec("update business_settings set vat_enabled = true");
  const id = await ownerInvoice({ vat: true });
  assert.equal((await doc(id)).vat_enabled, true);
  const total = String((await q('select (doc_compute($1) ->> \'total\') as t', [id]))[0].t);
  const seenP = await payloadFor(id, total);
  assert.equal(seenP.vat_rate_bp, '750');
  await db.exec('update business_settings set vat_rate_bp = 800');
  const r = await sync(dev, 'invoice.issue', seenP);
  assert.deepEqual([r.status, r.code], ['attention', 'RATE_CHANGED']);
  assert.equal((await doc(id)).status, 'draft');
  await db.exec('update business_settings set vat_rate_bp = 750');
  const ok = await sync(dev, 'invoice.issue', seenP);
  assert.equal(ok.status, 'applied', JSON.stringify(ok));
  await db.exec('update business_settings set vat_enabled = false');
});

await t('S5 payload: base revision, VAT rate and total must be digit strings, VAT state a boolean; JSON numbers are refused', async () => {
  const dev = await register(OWNER, 'Owner shape phone');
  const id = await ownerInvoice();
  const base = await payloadFor(id);
  const bads = [['base_revision', 1], ['base_revision', ''], ['base_revision', '-1'], ['base_revision', '1.5'], ['base_revision', '1'.repeat(10)], ['vat_rate_bp', 750], ['vat_rate_bp', '7.5'], ['vat_rate_bp', '123456'],
    ['vat_enabled', 'false'], ['vat_enabled', 0], ['vat_enabled', null], ['approved_total_kobo', 5000000]];
  for (const [k, v] of bads) {
    const r = await sync(dev, 'invoice.issue', { ...base, [k]: v });
    assert.deepEqual([r.status, r.code], ['attention', 'PAYLOAD_INVALID'], `${k}=${JSON.stringify(v)}`);
  }
  for (const k of ['base_revision', 'vat_enabled', 'vat_rate_bp', 'approved_total_kobo']) {
    const p = { ...base }; delete p[k];
    const r = await sync(dev, 'invoice.issue', p);
    assert.deepEqual([r.status, r.code], ['attention', 'PAYLOAD_INVALID'], `missing ${k}`);
  }
  assert.equal((await doc(id)).status, 'draft');
});

await t('S6 depends_on: an action that arrives before the one it needs is not recorded and not run (DEPENDENCY_PENDING); it works after the first arrives', async () => {
  const dev = await register(DISP, 'Dispatcher dependency phone');
  const wid = await mkDraft();
  const k1 = tok(); const k2 = tok();
  const issuePayload = { document_id: wid };
  const deliverPayload = () => ({ document_id: wid, receiver_name: 'Kunle Bello', receiver_phone: '0803 555 0101', delivered_at: iso(Date.now()), depends_on: k1 });   // taken after the issue, never before it
  const b = await counts();
  await assert.rejects(() => sync(dev, 'waybill.deliver', deliverPayload(), { k: k2 }), /DEPENDENCY_PENDING/);
  assert.deepEqual(await counts(), b, 'nothing recorded');
  assert.equal((await q('select count(*)::int as n from sync_intents where idempotency_key = $1', [k2]))[0].n, 0);
  const first = await sync(dev, 'waybill.issue', issuePayload, { k: k1 });
  assert.equal(first.status, 'applied', JSON.stringify(first));
  const second = await sync(dev, 'waybill.deliver', deliverPayload(), { k: k2 });
  assert.equal(second.status, 'applied', JSON.stringify(second));
  assert.equal((await doc(wid)).status, 'delivered');
});

await t('S7 depends_on: if the earlier action was held or refused, this one is rejected as DEPENDENCY_REJECTED and does nothing', async () => {
  const dev = await register(DISP, 'Dispatcher dependency phone 2');
  const ghost = await sync(dev, 'waybill.issue', { document_id: GHOST }, { k: 'dep-held-0001' });
  assert.equal(ghost.status, 'attention');
  const wid = await mkDraft();
  const b = await counts();
  const r = await sync(dev, 'waybill.issue', { document_id: wid, depends_on: 'dep-held-0001' });
  assert.deepEqual([r.status, r.code], ['rejected', 'DEPENDENCY_REJECTED']);
  assert.equal((await doc(wid)).status, 'pending_approval');
  assert.equal((await counts()).c, b.c);
  // A dependency that was applied lets it through; a retry of the rejected one is a duplicate, not a second run.
  const okDep = await sync(dev, 'waybill.issue', { document_id: wid }, { k: 'dep-done-0001' });
  assert.equal(okDep.status, 'applied');
  await new Promise((r) => setTimeout(r, 60));
  const after = await sync(dev, 'waybill.deliver', { document_id: wid, receiver_name: 'Kunle Bello', delivered_at: iso(Date.now()), depends_on: 'dep-done-0001' });
  assert.equal(after.status, 'applied', JSON.stringify(after));
});

await t('S8 depends_on shape: it must be a key-shaped string and cannot name the action itself', async () => {
  const dev = await register(DISP, 'Dispatcher dependency phone 3');
  const wid = await mkDraft();
  for (const bad of [5, '', 'short', 'has space in it', null, ['abcdefgh'], 'x'.repeat(101)]) {
    await assert.rejects(() => sync(dev, 'waybill.issue', { document_id: wid, depends_on: bad }), /PAYLOAD_INVALID/, JSON.stringify(bad));
  }
  await assert.rejects(() => sync(dev, 'waybill.issue', { document_id: wid, depends_on: 'selfdep-0001' }, { k: 'selfdep-0001' }), /PAYLOAD_INVALID/);
  assert.equal((await doc(wid)).status, 'pending_approval');
});

await t('S9 DUPLICATE and APPLIED: the same signed action sent twice runs once and answers the same both times', async () => {
  const dev = await register(OWNER, 'Owner duplicate phone');
  const id = await ownerInvoice();
  const p = await payloadFor(id); const k = tok(); const n = tok();
  const a = await sync(dev, 'invoice.issue', p, { k, n });
  assert.deepEqual([a.status, a.duplicate], ['applied', false]);
  const c = await invCounts();
  const b = await sync(dev, 'invoice.issue', p, { k, n });
  assert.deepEqual([b.status, b.duplicate, b.number], ['applied', true, a.number]);
  const c2 = await sync(dev, 'invoice.issue', p, { k, n: tok() });
  assert.deepEqual([c2.status, c2.duplicate], ['applied', true]);
  assert.deepEqual(await invCounts(), c);
});

await t('S10 device and access codes: DEVICE_REVOKED, ACCESS_GRACE and ACCESS_EXPIRED reach the phone as 12.6 names them', async () => {
  const dev = await register(OWNER, 'Owner access phone');
  const id = await ownerInvoice();
  const p = await payloadFor(id);
  await setSub(new Date(Date.now() - 2 * 864e5).toISOString());                                                    // 2 days past the period end: inside the 7-day grace
  const g = await sync(dev, 'invoice.issue', p);
  assert.deepEqual([g.status, g.code], ['attention', 'ACCESS_GRACE']);
  await setSub(new Date(Date.now() - 30 * 864e5).toISOString());                                                   // far past grace
  const e = await sync(dev, 'invoice.issue', { ...p, unlocked_at: unlock() }, { k: tok() });
  assert.deepEqual([e.status, e.code], ['attention', 'ACCESS_EXPIRED']);
  await setSub('2099-01-01T00:00:00Z');
  const rev = await register(OWNER, 'Owner revoked access phone');
  await owner('select revoke_device($1)', [rev]);
  const r = await sync(rev, 'invoice.issue', p);
  assert.deepEqual([r.status, r.code], ['rejected', 'DEVICE_REVOKED']);
  assert.equal((await doc(id)).status, 'draft');
});

await t('S11 INVALID_SIGNATURE: a bad signature from a known device is noted once an hour for the Owner; unknown devices and bad shapes write nothing', async () => {
  const dev = await register(DISP, 'Dispatcher tamper phone');
  const before = (await noteRows()).length;
  await svc('select sync_note_bad_signature($1, $2)', [dev, 'waybill.issue']);
  let rows = await noteRows();
  assert.equal(rows.length, before + 1);
  assert.deepEqual([rows.at(-1).actor, rows.at(-1).subject, rows.at(-1).after.kind, rows.at(-1).after.device_name], [DISP, dev, 'waybill.issue', 'Dispatcher tamper phone']);
  await svc('select sync_note_bad_signature($1, $2)', [dev, 'waybill.issue']);                                      // flooding does nothing more
  assert.equal((await noteRows()).length, before + 1);
  await svc('select sync_note_bad_signature($1, $2)', [GHOST, 'waybill.issue']);                                    // unknown device: nothing
  assert.equal((await noteRows()).length, before + 1);
  const dev2 = await register(DISP, 'Dispatcher tamper phone 2');
  await svc('select sync_note_bad_signature($1, $2)', [dev2, 'x; drop table documents; --']);                        // free text is never stored
  rows = await noteRows();
  assert.equal(rows.length, before + 2); assert.equal(rows.at(-1).after.kind, null);
});

await t('S12 sync_note_bad_signature is closed to everyone but sync_service', async () => {
  const dev = await register(DISP, 'Dispatcher closed phone');
  await assert.rejects(() => anon('select sync_note_bad_signature($1, $2)', [dev, null]), /permission denied/);
  await assert.rejects(() => owner('select sync_note_bad_signature($1, $2)', [dev, null]), /permission denied/);
  await assert.rejects(() => owner('select document_lines_bump_revision()'), /permission denied/);
});

console.log(`\n${passed} sync contract test groups passed`);
