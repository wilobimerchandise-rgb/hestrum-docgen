// sync_pull (Playbook 12.3, 12.6): what the phone downloads, the cursor, the settling delay and who may see what.
// The oracle for 'who sees what' is the real row-level security of `documents` (a person querying the table), never the pull function itself.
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
const TOTAL = '5000000';
const invDoc = (unit = TOTAL, extra = {}) => JSON.stringify({ doc_type: 'invoice', customer_id: K, payment_terms_days: 14, lines: [{ description: 'Site survey', qty_milli: '1000', unit_kobo: unit }], ...extra });
const ownerInvoice = async (unit) => (await owner('select save_draft(null, $1::jsonb) as r', [invDoc(unit)]))[0].r.id;
const staffInvoice = async () => (await staff('select save_draft(null, $1::jsonb) as r', [invDoc()]))[0].r.id;
// Everything written so far counts as settled (older than the 5 second delay), the way it would be a few seconds later in real life.
const settle = () => db.exec("update doc_changes set changed_at = changed_at - interval '1 minute'");
const pull = async (device, cursor = null) => (await svc('select sync_pull($1, $2) as r', [device, cursor]))[0].r;
const pullAll = async (device, cursor = null) => {
  const items = []; let c = cursor; let pages = 0;
  for (;;) { const r = await pull(device, c); items.push(...r.items); c = r.cursor; pages++; if (!r.has_more) return { items, cursor: c, pages }; }
};
const visibleIds = async (uid) => (await who(uid)('select id from documents order by id')).map((r) => r.id);
const OWNER_DEV = await register(OWNER, 'Owner pull phone');
const STAFF_DEV = await register(STAFF, 'Staff pull phone');
const DISP_DEV = await register(DISP, 'Dispatcher pull phone');
const CLERK_DEV = await register(CLERK, 'Clerk pull phone');
const wb = await mkDraft();                                                              // a submitted waybill made by Staff
const inv1 = await ownerInvoice();
const staffDraft = await staffInvoice();                                                 // a Staff member's own draft invoice
const staffWbDraft = (await staff('select save_waybill_draft(null, $1::jsonb) as r', [JSON.stringify({ customer_id: K, delivery_date: addDays(today, 3), lines: [{ description: 'Sand', qty_milli: '1000', unit: 'trips' }] })]))[0].r.id;   // stays a draft
const issuedWb = await mkIssued();
await settle();

await t('P1 first pull: every item has the documented shape, money and revision are strings, the feed order follows the seq', async () => {
  const r = await pull(OWNER_DEV);
  assert.deepEqual(Object.keys(r).sort(), ['catalog_version', 'cursor', 'has_more', 'items', 'server_time', 'settings']);
  assert.equal(typeof r.cursor, 'string'); assert.match(r.cursor, /^[0-9]{1,18}$/);
  assert.deepEqual(r.settings, { vat_enabled: false, vat_rate_bp: '750' });
  const it = r.items.find((x) => x.id === inv1);
  assert.deepEqual([it.doc_type, it.status, it.revision, it.number, it.customer_name, it.total_kobo, it.discount_kind, it.vat_enabled], ['invoice', 'draft', String((await doc(inv1)).revision), null, 'Adaeze Okafor Ventures', null, 'none', false]);
  assert.deepEqual(it.lines, [{ position: 1, description: 'Site survey', qty_milli: '1000', unit_kobo: TOTAL }]);
  const seqs = r.items.map((x) => BigInt(x.seq)); assert.deepEqual(seqs, [...seqs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  assert.equal(new Set(seqs).size, seqs.length, 'one entry per document, no duplicates');
  for (const x of r.items) for (const k of ['revision', 'seq']) assert.equal(typeof x[k], 'string');
});

await t('P2 who sees what equals the real row-level security: owner, staff, dispatcher and clerk each get exactly the documents the table shows them', async () => {
  for (const [uid, dev] of [[OWNER, OWNER_DEV], [STAFF, STAFF_DEV], [DISP, DISP_DEV], [CLERK, CLERK_DEV]]) {
    const pulled = (await pullAll(dev)).items.map((x) => x.id).sort();
    assert.deepEqual(pulled, await visibleIds(uid), `user ${uid.slice(-2)}`);
  }
  assert.ok((await visibleIds(OWNER)).length >= 4);
  const staffIds = (await pullAll(STAFF_DEV)).items.map((x) => x.id);
  assert.ok(staffIds.includes(staffDraft) && !staffIds.includes(inv1), 'staff sees their own draft and not the owner\'s');
  const clerkIds = (await pullAll(CLERK_DEV)).items.map((x) => x.id);
  assert.ok(clerkIds.includes(wb) && !clerkIds.includes(staffDraft), 'a delivery clerk sees submitted waybills, never other people\'s drafts');
  assert.ok(!clerkIds.includes(staffWbDraft) && !(await pullAll(DISP_DEV)).items.some((x) => x.id === staffWbDraft), 'nor another person\'s waybill draft');
  assert.ok((await pullAll(STAFF_DEV)).items.some((x) => x.id === staffWbDraft), 'but its maker does');
});

await t('P3 lines: drafts carry their lines, issued documents carry none; waybills carry their waybill row and lines', async () => {
  const items = (await pullAll(OWNER_DEV)).items;
  const w = items.find((x) => x.id === issuedWb);
  assert.equal(w.lines, null); assert.equal(typeof w.waybill.deliver_to_name, 'string'); assert.ok(w.waybill.deliver_to_name.length > 0);
  assert.ok(w.waybill && !('document_id' in w.waybill)); assert.equal(w.waybill_lines.length, 1);
  assert.deepEqual([w.waybill_lines[0].description, w.waybill_lines[0].qty_milli], ['Cement 50kg', '10000']);
  const inv = items.find((x) => x.id === inv1); assert.equal(inv.waybill, null); assert.equal(inv.waybill_lines, null);
  const dev = OWNER_DEV;
  const curBeforeIssue = (await pullAll(OWNER_DEV)).cursor;
  const r = await sync(dev, 'invoice.issue', { document_id: inv1, base_revision: inv.revision, vat_enabled: inv.vat_enabled, vat_rate_bp: '0', approved_total_kobo: String(BigInt(inv.lines[0].qty_milli) * BigInt(inv.lines[0].unit_kobo) / 1000n), unlocked_at: iso(Date.now() - 30e3) });
  assert.equal(r.status, 'applied', 'what the phone pulled is enough to approve: revision and total taken from the pulled item');
  await settle();
  const fromCursor = await pull(OWNER_DEV, curBeforeIssue);
  assert.deepEqual(fromCursor.items.map((x) => [x.id, x.status]), [[inv1, 'issued']], 'the issue itself puts the document back in the feed');
  const after = (await pullAll(OWNER_DEV)).items.find((x) => x.id === inv1);
  assert.deepEqual([after.status, after.lines, after.total_kobo, after.revision], ['issued', null, TOTAL, inv.revision]);
  assert.match(after.number, /^INV-/);
});

await t('P4 the cursor: pulling again from the returned cursor gives nothing; a change brings the document back once, with a new revision', async () => {
  const first = await pullAll(OWNER_DEV);
  const again = await pull(OWNER_DEV, first.cursor);
  assert.deepEqual([again.items.length, again.has_more, again.cursor], [0, false, first.cursor]);
  const id = await ownerInvoice('100000'); await settle();
  const a = await pull(OWNER_DEV, first.cursor);
  assert.deepEqual(a.items.map((x) => x.id), [id]);
  const rev0 = a.items[0].revision;
  await owner('select save_draft($1, $2::jsonb)', [id, invDoc('200000')]); await settle();
  const b = await pull(OWNER_DEV, a.cursor);
  assert.deepEqual(b.items.map((x) => x.id), [id]);
  assert.ok(BigInt(b.items[0].revision) > BigInt(rev0));
  assert.equal(b.items[0].lines[0].unit_kobo, '200000');
  await db.exec(`update document_lines set description = 'Edited by hand' where document_id = '${id}'`); await settle();          // a line-only change still reaches the phone
  const c = await pull(OWNER_DEV, b.cursor);
  assert.equal(c.items[0].lines[0].description, 'Edited by hand');
  assert.ok(BigInt(c.cursor) > BigInt(b.cursor));
  const stale = await pull(OWNER_DEV, '0');
  assert.equal(stale.items.filter((x) => x.id === id).length, 1, 'a document appears once however often it changed');
});

await t('P5 settling delay: a change made a moment ago is not served, and nothing behind it is served either; it arrives, in order, once settled', async () => {
  const start = (await pullAll(OWNER_DEV)).cursor;
  const a = await ownerInvoice('300000');                                          // seq n, "just now"
  await db.exec("update doc_changes set changed_at = clock_timestamp()");        // every change counts as made just now
  const b = await ownerInvoice('400000'); await db.exec(`update doc_changes set changed_at = clock_timestamp() - interval '1 minute' where document_id = '${b}'`);   // seq n+1 already settled
  const r = await pull(OWNER_DEV, start);
  assert.deepEqual([r.items.length, r.cursor, r.has_more], [0, start, false], 'b is settled but sits behind the unsettled a: it must wait, or the cursor would skip a');
  await db.exec(`update doc_changes set changed_at = clock_timestamp() - interval '1 minute' where document_id = '${a}'`);
  const r2 = await pull(OWNER_DEV, start);
  assert.deepEqual(r2.items.map((x) => x.id), [a, b]);
  await db.exec("update doc_changes set changed_at = clock_timestamp() - interval '1 minute'");        // put everything back to settled for the next test
});

await t('P6 paging: more than 200 changes arrive in pages, every document exactly once, and the pages end', async () => {
  const start = (await pullAll(OWNER_DEV)).cursor;
  const ids = [];
  for (let i = 0; i < 205; i++) ids.push(await ownerInvoice(String(1000 + i)));
  await settle();
  const r1 = await pull(OWNER_DEV, start);
  assert.deepEqual([r1.items.length, r1.has_more], [200, true]);
  const rest = await pullAll(OWNER_DEV, start);
  assert.equal(rest.pages, 2);
  assert.equal(rest.items.length, 205, 'count ' + rest.items.length);
  assert.deepEqual(rest.items.map((x) => x.id), ids, 'in the order they were written, none missed, none repeated');
  const end = await pull(OWNER_DEV, rest.cursor); assert.equal(end.items.length, 0);
});

await t('P7 hidden changes: the cursor moves over a change the person may not see, and the item is absent', async () => {
  const before = await pull(CLERK_DEV, (await pullAll(CLERK_DEV)).cursor);
  const hidden = await ownerInvoice('555000'); await settle();
  const r = await pull(CLERK_DEV, before.cursor);
  assert.equal(r.items.length, 0); assert.ok(BigInt(r.cursor) > BigInt(before.cursor));
  assert.ok(!JSON.stringify(r).includes(hidden));
});

await t('P8 refusals: unknown, revoked and deactivated devices, and malformed cursors, get nothing', async () => {
  await assert.rejects(() => pull(GHOST), /DEVICE_UNKNOWN/);
  const gone = await register(DISP, 'Dispatcher revoked pull'); await owner('select revoke_device($1)', [gone]);
  await assert.rejects(() => pull(gone), /DEVICE_REVOKED/);
  for (const bad of ['abc', '-1', '1.5', '1e5', '', ' 1', '1'.repeat(19), '9223372036854775808x', "1'; drop table documents; --"]) {
    await assert.rejects(() => pull(OWNER_DEV, bad), /CURSOR_INVALID/, JSON.stringify(bad));
  }
  const spare = await register(STAFF, 'Staff spare pull');
  await db.exec(`update profiles set active = false where user_id = '${STAFF}'`);
  await assert.rejects(() => pull(spare), /USER_DEACTIVATED/);
  await db.exec(`update profiles set active = true where user_id = '${STAFF}'`);
  assert.ok((await pull(spare)).items.length >= 0);
});

await t('P9 reading needs no live subscription, and pulling changes nothing but the device\'s last-seen time', async () => {
  await setSub('2000-01-01T00:00:00Z');
  const snap = async () => (await q(`select (select count(*) from documents)::int as d, (select count(*) from audit_log)::int as a, (select count(*) from sync_intents)::int as i, (select max(seq) from doc_changes)::text as s`))[0];
  const b = await snap();
  const r = await pull(OWNER_DEV);
  assert.ok(r.items.length > 0);
  assert.deepEqual(await snap(), b);
  await setSub('2099-01-01T00:00:00Z');
});

await t('P10 closed to everyone but sync_service: the function, the feed table and its sequence', async () => {
  const dev = OWNER_DEV;
  await assert.rejects(() => anon('select sync_pull($1, null)', [dev]), /permission denied/);
  await assert.rejects(() => owner('select sync_pull($1, null)', [dev]), /permission denied/);
  await assert.rejects(() => owner('select * from doc_changes'), /permission denied/);
  await assert.rejects(() => anon('select * from doc_changes'), /permission denied/);
  await assert.rejects(() => owner("select nextval('doc_change_seq')"), /permission denied/);
  await assert.rejects(() => owner('select doc_changes_touch($1)', [GHOST]), /permission denied/);
  await assert.rejects(() => svc('select * from doc_changes'), /permission denied/);
});

await t('P11 every document is in the feed exactly once, and the feed holds nothing else', async () => {
  const r = (await q(`select (select count(*) from documents)::int as docs, (select count(*) from doc_changes)::int as feed,
    (select count(*) from documents d where not exists (select 1 from doc_changes c where c.document_id = d.id))::int as missing`))[0];
  assert.deepEqual([r.docs, r.missing], [r.feed, 0]);
});

await t('P12 waybill changes reach the phone: a change to the waybill row or to a waybill line (the document row itself untouched) puts the waybill back in the feed', async () => {
  const id = await mkDraft(); await settle();
  const cur = (await pullAll(OWNER_DEV)).cursor;
  await db.exec(`update waybills set driver_name = 'Changed Driver' where document_id = '${id}'`); await settle();
  const a = await pull(OWNER_DEV, cur);
  assert.deepEqual(a.items.map((x) => [x.id, x.waybill.driver_name]), [[id, 'Changed Driver']]);
  await db.exec(`update waybill_lines set description = 'Changed line' where document_id = '${id}'`); await settle();
  const b = await pull(OWNER_DEV, a.cursor);
  assert.deepEqual(b.items.map((x) => [x.id, x.waybill_lines[0].description]), [[id, 'Changed line']]);
  await db.exec(`insert into waybill_lines (document_id, position, description, qty_milli, unit) values ('${id}', 2, 'Second line', 2500, 'bags')`); await settle();
  const c = await pull(OWNER_DEV, b.cursor);
  assert.deepEqual(c.items[0].waybill_lines.map((l) => [l.position, l.qty_milli]), [[1, '10000'], [2, '2500']]);
  await db.exec(`delete from waybill_lines where document_id = '${id}' and position = 2`); await settle();
  const d = await pull(OWNER_DEV, c.cursor);
  assert.equal(d.items[0].waybill_lines.length, 1);
});

console.log(`\n${passed} sync pull test groups passed`);
