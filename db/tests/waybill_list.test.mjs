// Waybill list and search (Playbook 7.9).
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


const STAFF2 = '00000000-0000-0000-0000-0000000000b7';
await db.exec(`insert into auth.users(id) values ('${STAFF2}')`);
await owner('select assign_role($1, $2, $3)', [STAFF2, 'Ife Bello', await roleId('Staff')]);
const staff2 = who(STAFF2);
const K2 = (await owner('select create_customer($1, $2, null, $3) as id', ['Bola Tinubu Hardware', '9 Market Road, Aba', '0805 555 1212']))[0].id;
const save = async (who_, over = {}) => (await who_('select save_waybill_draft(null, $1::jsonb) as r', [JSON.stringify({ customer_id: over.customer ?? K, delivery_date: over.date ?? addDays(today, 3),
  deliver_to_name: over.to ?? 'Site Manager', delivery_address: over.addr ?? '45 Sample Street, Port Harcourt', driver_name: over.driver ?? null, vehicle_number: over.vehicle ?? null,
  deliver_to_phone: over.phone ?? null, lines: [{ description: 'Cement 50kg', qty_milli: '10000', unit: 'bags' }, { description: 'Sand', qty_milli: '2000', unit: 'trips' }] })]))[0].r.id;
const list = async (who_, args = {}, age) => (await who_('select list_waybills($1, $2, $3, $4, $5, $6, $7, $8) as r',
  [args.q ?? null, args.status ?? null, args.from ?? null, args.to ?? null, args.source ?? null, args.overdue ?? false, 'limit' in args ? args.limit : 20, 'offset' in args ? args.offset : 0], age))[0].r;
const ids = (r) => r.items.map((x) => x.id);

// Fixtures. A: Staff's draft. B: Staff's submitted. C: Owner issued (overdue). D: issued for customer 2 with driver and vehicle. E: delivered. F: cancelled.
const A = await save(staff);
const B = await save(staff, { to: 'Bridge Site' });
await staff('select submit_waybill($1)', [B]);
const C = await save(owner, { date: today });
await owner('select issue_waybill($1)', [C]);
await db.exec(`set session_replication_role = replica; update waybills set delivery_date = '${addDays(today, -2)}' where document_id = '${C}'; set session_replication_role = origin;`);
const D = await save(owner, { customer: K2, driver: 'Emeka Obi', vehicle: 'abc123xy', to: 'Aba Depot', phone: '0803 000 1111', date: addDays(today, 5) });
await owner('select issue_waybill($1)', [D]);
const E = await save(owner, { to: 'Delivered Gate' });
await owner('select issue_waybill($1)', [E]);
await owner('select mark_waybill_delivered($1, $2, null, now())', [E, 'Tunde Receiver']);
const F = await save(owner, { to: 'Cancelled Gate' });
await owner('select issue_waybill($1)', [F]);
await owner('select cancel_waybill($1, $2)', [F, 'Customer changed mind']);
const nums = Object.fromEntries(await Promise.all([C, D, E, F].map(async (x) => [x, (await doc(x)).number])));

await t('L1 visibility: each person sees exactly what the documents rule allows; hidden waybills are absent from the items and the total', async () => {
  const own = await list(owner);
  assert.equal(own.total, 6); assert.deepEqual(new Set(ids(own)), new Set([A, B, C, D, E, F]));
  const st = await list(staff);
  assert.deepEqual(new Set(ids(st)), new Set([A, B])); assert.equal(st.total, 2);                                   // only their own
  const st2 = await list(staff2);
  assert.deepEqual(ids(st2), []); assert.equal(st2.total, 0);                                                       // someone else's drafts are invisible, even by search
  assert.equal((await list(staff2, { q: 'Bridge' })).total, 0);
  const dp = await list(disp);                                                                                      // dispatcher: every non-draft
  assert.deepEqual(new Set(ids(dp)), new Set([B, C, D, E, F])); assert.equal(dp.total, 5);
  const ck = await list(clerk);
  assert.deepEqual(new Set(ids(ck)), new Set([B, C, D, E, F]));
  assert.equal((await list(disp, { status: 'draft' })).total, 0);
  // A person with view-all sees drafts too.
  const viewAll = await mkRole('Viewer', ['draft.view_all']);
  const VA = '00000000-0000-0000-0000-0000000000b8'; await db.exec(`insert into auth.users(id) values ('${VA}')`);
  await owner('select assign_role($1, $2, $3)', [VA, 'View All', viewAll]);
  assert.equal((await list(who(VA))).total, 6);
  // Deactivated, anonymous and unrelated callers.
  await owner('select deactivate_user($1)', [VA]);
  await assert.rejects(() => list(who(VA)), /CAPABILITY_DENIED/);
  await assert.rejects(() => list(anon), /permission denied/);
  await assert.rejects(() => svc('select list_waybills()'), /permission denied/);
  // Works when the subscription has lapsed: reading is never blocked.
  await setSub(new Date(Date.now() - 864e5).toISOString());
  assert.equal((await list(owner)).total, 6);
  await setSub('2099-01-01T00:00:00Z');
});

await t('L2 search: number, customer, deliver-to, driver, vehicle, receiver and phone digits; wildcards are literal; case does not matter', async () => {
  const one = async (q, expect) => assert.deepEqual(ids(await list(owner, { q })), expect, q);
  await one(nums[C], [C]); await one(nums[C].toLowerCase(), [C]);
  await one('Bola Tinubu', [D]); await one('hardware', [D]);
  await one('Aba Depot', [D]); await one('Emeka', [D]); await one('ABC123', [D]); await one('abc123xy', [D]);
  await one('Tunde', [E]);                                                                                          // receiver
  await one('0803 000 1111', [D]); await one('000-1111', [D]);                                                      // phone digits, any formatting
  await one('+234 803 000 1111', [D]); await one('(0803) 000.1111', [D]);                                        // any way of typing the same number finds it
  await one('nothing-matches-this', []);
  await one('%', []); await one('_', []); await one('\\', []);                                                       // wildcards are plain characters
  await one('Cem', []);                                                                                              // line descriptions are not searched
  assert.equal((await list(owner, { q: '   ' })).total, 6);                                                          // blank query = no filter
  assert.equal((await list(owner, { q: '67' })).total, 0);                                                           // fewer than 3 digits never acts as a phone search (the stored phone ends in 67)
  assert.equal((await list(owner, { q: '567' })).total, 5);                                                          // three digits do: every waybill with the customer's default phone
  await assert.rejects(() => list(owner, { q: 'x'.repeat(101) }), /QUERY_TOO_LONG/);
  assert.equal((await list(owner, { q: 'x'.repeat(100) })).total, 0);
  // A hidden waybill is not found by searching its words.
  assert.deepEqual(ids(await list(staff2, { q: nums[C] })), []);
});

await t('L3 filters: status, delivery date range, source, overdue; combinations narrow; invalid inputs are refused', async () => {
  assert.deepEqual(new Set(ids(await list(owner, { status: 'issued' }))), new Set([C, D]));
  assert.deepEqual(ids(await list(owner, { status: 'delivered' })), [E]);
  assert.deepEqual(ids(await list(owner, { status: 'cancelled' })), [F]);
  assert.deepEqual(new Set(ids(await list(owner, { status: 'draft' }))), new Set([A]));
  assert.deepEqual(ids(await list(owner, { status: 'pending_approval' })), [B]);
  await assert.rejects(() => list(owner, { status: 'void' }), /STATUS_INVALID/);
  await assert.rejects(() => list(owner, { status: 'ISSUED' }), /STATUS_INVALID/);
  const d5 = addDays(today, 5);
  assert.deepEqual(ids(await list(owner, { from: d5, to: d5 })), [D]);                                              // both ends inclusive
  assert.deepEqual(ids(await list(owner, { to: addDays(today, -1) })), [C]);
  assert.deepEqual(ids(await list(owner, { from: addDays(today, 6) })), []);
  assert.deepEqual(ids(await list(owner, { from: d5, to: d5, status: 'delivered' })), []);
  await assert.rejects(() => list(owner, { from: addDays(today, 2), to: addDays(today, 1) }), /RANGE_INVALID/);
  assert.deepEqual(ids(await list(owner, { overdue: true })), [C]);                                                 // issued and past its delivery date; delivered ones are never overdue
  // A delivered or cancelled waybill whose date has passed is never overdue.
  await db.exec(`set session_replication_role = replica; update waybills set delivery_date = '${addDays(today, -3)}' where document_id in ('${E}', '${F}'); set session_replication_role = origin;`);
  assert.deepEqual(ids(await list(owner, { overdue: true })), [C]);
  assert.deepEqual(ids(await list(owner, { overdue: true, status: 'delivered' })), []);
  assert.equal((await list(owner, { q: nums[E] })).items[0].overdue, false);
  assert.equal((await list(owner, { q: nums[F] })).items[0].overdue, false);
  const c = (await list(owner, { q: nums[C] })).items[0];
  assert.equal(c.overdue, true); assert.equal((await list(owner, { q: nums[D] })).items[0].overdue, false);
  // Source filter.
  const src = (await owner('select save_draft(null, $1::jsonb) as r', [JSON.stringify({ doc_type: 'invoice', customer_id: K, payment_terms_days: 14, lines: [{ description: 'Cement', qty_milli: '10000', unit_kobo: '100000' }] })]))[0].r.id;
  await owner('select approve_and_issue($1)', [src]);
  const G = (await owner('select save_waybill_draft(null, $1::jsonb) as r', [JSON.stringify({ customer_id: K, source_document_id: src, delivery_date: addDays(today, 4), lines: [{ description: 'Cement', qty_milli: '4000', unit: 'bags', source_position: 1 }] })]))[0].r.id;
  const bySource = await list(owner, { source: src });
  assert.deepEqual(ids(bySource), [G]);
  assert.equal(bySource.items[0].source_number, (await doc(src)).number);
  assert.deepEqual(ids(await list(owner, { source: GHOST })), []);
});

await t('L4 each row: customer, delivery details, creator, line count, delivery record (with the offline label), money-free', async () => {
  const r = (await list(owner, { q: nums[E] })).items[0];
  assert.equal(r.number, nums[E]); assert.equal(r.status, 'delivered'); assert.equal(r.customer.name, 'Adaeze Okafor Ventures');
  assert.equal(r.deliver_to_name, 'Delivered Gate'); assert.equal(r.lines_count, 2); assert.equal(r.created_by_name, 'Ngozi Eze');
  assert.equal(r.delivered.receiver_name, 'Tunde Receiver'); assert.equal(r.delivered.recorded_offline, false); assert.ok(r.delivered.delivered_at);
  const d = (await list(owner, { q: nums[D] })).items[0];
  assert.deepEqual([d.driver_name, d.vehicle_number, d.delivery_date, d.delivered], ['Emeka Obi', 'ABC123XY', addDays(today, 5), null]);   // vehicle normalised to upper case at save
  const draft = (await list(owner, { q: 'Site Manager' })).items.find((x) => x.id === A);
  assert.deepEqual([draft.number, draft.issued_at, draft.status, draft.created_by_name], [null, null, 'draft', 'Chinedu Eze']);
  // A delivery made through offline sync carries the label.
  const dev = await register(DISP, 'List phone');
  const H = await save(owner, { to: 'Offline Gate' }); await owner('select issue_waybill($1)', [H]);
  const sr = await sync(dev, 'waybill.deliver', { document_id: H, receiver_name: 'Late Receiver', delivered_at: iso(Date.now()) });
  assert.equal(sr.status, 'applied');
  assert.equal((await list(owner, { q: 'Late Receiver' })).items[0].delivered.recorded_offline, true);
  assert.ok(!JSON.stringify((await list(owner)).items).match(/total|kobo|price|amount|unit_kobo/i));                        // a waybill list never carries money
});

await t('L5 order and paging: newest first, stable, no overlap between pages; limit and offset are bounded; the total ignores paging', async () => {
  const all = await list(owner, { limit: 100 });
  const keys = all.items.map((x) => x.issued_at ?? x.updated_at);
  assert.deepEqual(keys, [...keys].sort().reverse());
  const p1 = await list(owner, { limit: 3, offset: 0 }); const p2 = await list(owner, { limit: 3, offset: 3 }); const p3 = await list(owner, { limit: 3, offset: 6 });
  assert.equal(p1.total, all.total); assert.equal(p2.total, all.total);
  assert.deepEqual([...ids(p1), ...ids(p2), ...ids(p3)], ids(all));
  assert.equal(new Set([...ids(p1), ...ids(p2), ...ids(p3)]).size, all.total);
  assert.deepEqual((await list(owner, { limit: 3, offset: 1000 })).items, []);
  for (const l of [0, -1, 101, null]) await assert.rejects(() => list(owner, { limit: l }), /LIMIT_INVALID/, String(l));
  for (const o of [-1, 100001, null]) await assert.rejects(() => list(owner, { offset: o }), /OFFSET_INVALID/, String(o));
  assert.equal((await list(owner, { limit: 1 })).items.length, 1);
  assert.equal((await list(owner, { limit: 100 })).limit, 100);
});

console.log(`\n${passed} waybill list test groups passed`);
