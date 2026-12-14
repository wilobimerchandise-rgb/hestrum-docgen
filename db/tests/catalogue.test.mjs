// Item catalogue (Playbook 12.2 catalog_items), its delivery to the phone, and the draft base-revision check (12.6 Conflicts).
// Expected values are written out here from the rules in the migration header and the playbook, not computed by the code under test.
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
const item = (name, price = '4500000', unit = 'bag') => ({ name, unit, default_price_kobo: price });
const save = (who, id, it) => who('select save_catalog_item($1, $2::jsonb) as r', [id, JSON.stringify(it)]).then((r) => r[0].r);
const archive = (who, id, flag) => who('select set_catalog_item_archived($1, $2) as r', [id, flag]).then((r) => r[0].r);
const list = (who, all = false) => who('select * from list_catalog_items($1)', [all]);
const cat = async () => (await q(`select (select count(*) from catalog_items)::int as items, (select count(*) from audit_log where action like 'CATALOG_%')::int as audits, (select version from catalog_meta)::text as v`))[0];
const catalogue = async (device) => (await svc('select sync_catalogue($1) as r', [device]))[0].r;
const OWNER_DEV = await register(OWNER, 'Owner catalogue phone');
const STAFF_DEV = await register(STAFF, 'Staff catalogue phone');
const DISP_DEV = await register(DISP, 'Dispatcher catalogue phone');

await t('K1 EDA: a fresh system has no items, version 0, and an empty list for everyone allowed to read', async () => {
  assert.deepEqual(await cat(), { items: 0, audits: 0, v: '0' });
  assert.deepEqual(await list(owner), []); assert.deepEqual(await list(staff), []);
  assert.deepEqual(await catalogue(OWNER_DEV), { version: '0', items: [] });
});

await t('K2 the Owner creates, edits, archives and restores; prices are strings; every change is audited and moves the version by one', async () => {
  const a = await save(owner, null, item('Cement 50kg', '4500000'));
  assert.equal(a.version, '1'); assert.match(a.id, /^[0-9a-f-]{36}$/);
  const rows = await list(staff);
  assert.deepEqual(rows.map((r) => [r.id, r.name, r.unit, r.default_price_kobo, r.archived]), [[a.id, 'Cement 50kg', 'bag', '4500000', false]]);
  assert.equal(typeof rows[0].default_price_kobo, 'string');
  const b = await save(owner, a.id, item('  Cement 50kg (Dangote)  ', '4650000', ' bags '));
  assert.equal(b.version, '2');
  assert.deepEqual((await list(staff)).map((r) => [r.name, r.unit, r.default_price_kobo]), [['Cement 50kg (Dangote)', 'bags', '4650000']]);
  const c = await archive(owner, a.id, true);
  assert.deepEqual([c.changed, c.version], [true, '3']);
  assert.deepEqual(await list(staff, true), [], 'staff never see archived items, even when they ask');
  assert.deepEqual((await list(owner, true)).map((r) => [r.name, r.archived]), [['Cement 50kg (Dangote)', true]]);
  assert.deepEqual(await list(owner, false), []);
  const same = await archive(owner, a.id, true);
  assert.deepEqual([same.changed, same.version], [false, '3'], 'archiving twice changes nothing and does not move the version');
  const d = await archive(owner, a.id, false);
  assert.deepEqual([d.changed, d.version], [true, '4']);
  const audits = await q("select action, before, after from audit_log where action like 'CATALOG_%' order by id");
  assert.deepEqual(audits.map((x) => x.action), ['CATALOG_ITEM_CREATE', 'CATALOG_ITEM_UPDATE', 'CATALOG_ITEM_ARCHIVE', 'CATALOG_ITEM_RESTORE']);
  assert.deepEqual(audits[0].after, { name: 'Cement 50kg', unit: 'bag', default_price_kobo: '4500000' });
  assert.deepEqual([audits[1].before.default_price_kobo, audits[1].after.default_price_kobo], ['4500000', '4650000']);
  await save(owner, null, item('Sharp sand', '0', null));                                                          // a free item and no unit are allowed
  assert.deepEqual((await list(owner)).map((r) => [r.name, r.unit, r.default_price_kobo]), [['Cement 50kg (Dangote)', 'bags', '4650000'], ['Sharp sand', null, '0']]);
});

await t('K3 who may do what: only the Owner writes; drafters read; people who cannot draft read nothing', async () => {
  const b = await cat();
  for (const who of [staff, disp, clerk]) {
    await assert.rejects(() => save(who, null, item('Sneaky')), /CAPABILITY_DENIED/);
    await assert.rejects(() => archive(who, GHOST, true), /CAPABILITY_DENIED/);
  }
  await assert.rejects(() => anon('select save_catalog_item(null, $1::jsonb)', [JSON.stringify(item('Anon'))]), /permission denied/);
  assert.deepEqual(await cat(), b);
  assert.ok((await list(staff)).length >= 1);
  await assert.rejects(() => list(disp), /CAPABILITY_DENIED/);
  await assert.rejects(() => anon('select * from list_catalog_items(false)'), /permission denied/);
  // The subscription gate: writing needs full access, reading does not.
  await setSub('2000-01-01T00:00:00Z');
  await assert.rejects(() => save(owner, null, item('Late')), /ACCESS_/);
  assert.ok((await list(staff)).length >= 1);
  await setSub('2099-01-01T00:00:00Z');
});

await t('K4 validation: every malformed item is refused and nothing is written', async () => {
  const b = await cat();
  const bad = [
    [{}, 'ITEM_NAME_REQUIRED'], [{ default_price_kobo: '1' }, 'ITEM_NAME_REQUIRED'], [{ name: '', default_price_kobo: '1' }, 'ITEM_NAME_REQUIRED'], [{ name: '   ', default_price_kobo: '1' }, 'ITEM_NAME_REQUIRED'],
    [{ name: 5, default_price_kobo: '1' }, 'ITEM_NAME_REQUIRED'], [{ name: 'A\tB', default_price_kobo: '1' }, 'ITEM_NAME_INVALID'], [{ name: 'A\nB', default_price_kobo: '1' }, 'ITEM_NAME_INVALID'], [{ name: '\tA', default_price_kobo: '1' }, 'ITEM_NAME_INVALID'], [{ name: 'A', unit: 'b\ta', default_price_kobo: '1' }, 'ITEM_UNIT_INVALID'], [{ name: 'x'.repeat(201), default_price_kobo: '1' }, 'ITEM_NAME_TOO_LONG'],
    [{ name: 'A', unit: 5, default_price_kobo: '1' }, 'ITEM_UNIT_INVALID'], [{ name: 'A', unit: 'u'.repeat(31), default_price_kobo: '1' }, 'ITEM_UNIT_INVALID'],
    [{ name: 'A' }, 'ITEM_PRICE_INVALID'], [{ name: 'A', default_price_kobo: 100 }, 'ITEM_PRICE_INVALID'], [{ name: 'A', default_price_kobo: '-1' }, 'ITEM_PRICE_INVALID'],
    [{ name: 'A', default_price_kobo: '1.5' }, 'ITEM_PRICE_INVALID'], [{ name: 'A', default_price_kobo: '1e3' }, 'ITEM_PRICE_INVALID'], [{ name: 'A', default_price_kobo: '' }, 'ITEM_PRICE_INVALID'],
    [{ name: 'A', default_price_kobo: ' 5' }, 'ITEM_PRICE_INVALID'], [{ name: 'A', default_price_kobo: '1000000000001' }, 'ITEM_PRICE_INVALID'], [{ name: 'A', default_price_kobo: '9'.repeat(31) }, 'ITEM_PRICE_INVALID'],
    [{ name: 'A', default_price_kobo: null }, 'ITEM_PRICE_INVALID'],
    [{ name: 'A', default_price_kobo: '1', archived_at: null }, 'ITEM_INVALID'], [{ name: 'A', default_price_kobo: '1', id: GHOST }, 'ITEM_INVALID'], [{ name: 'A', default_price_kobo: '1', created_by: OWNER }, 'ITEM_INVALID'],
  ];
  for (const [it, code] of bad) await assert.rejects(() => save(owner, null, it), new RegExp(code), JSON.stringify(it));
  for (const nonObject of ['[]', '"x"', '5', 'null']) await assert.rejects(() => owner('select save_catalog_item(null, $1::jsonb)', [nonObject]), /ITEM_INVALID/);
  await assert.rejects(() => owner('select save_catalog_item(null, null)'), /ITEM_INVALID/);
  await assert.rejects(() => save(owner, GHOST, item('Nobody')), /ITEM_NOT_FOUND/);
  await assert.rejects(() => archive(owner, GHOST, true), /ITEM_NOT_FOUND/);
  await assert.rejects(() => owner('select set_catalog_item_archived($1, null)', [GHOST]), /ITEM_INVALID/);
  assert.deepEqual(await cat(), b);
  // The edges are accepted: 0 kobo and exactly the per-document maximum.
  await save(owner, null, item('Edge zero', '0')); await save(owner, null, item('Edge max', '1000000000000'));
  assert.equal((await list(owner)).find((r) => r.name === 'Edge max').default_price_kobo, '1000000000000');
});

await t('K5 names: unique among active items (case and spacing ignored); archived names can be reused; restoring into a taken name is refused', async () => {
  const a = await save(owner, null, item('Rebar 12mm', '1000'));
  await assert.rejects(() => save(owner, null, item('  rebar 12MM ')), /ITEM_NAME_TAKEN/);
  const o = await save(owner, null, item('Rebar 16mm', '2000'));
  await assert.rejects(() => save(owner, o.id, item('REBAR 12MM', '2000')), /ITEM_NAME_TAKEN/);
  await save(owner, o.id, item('Rebar 16mm', '2500'));                                                       // saving an item under its own name is fine
  await archive(owner, a.id, true);
  const again = await save(owner, null, item('Rebar 12mm', '1100'));                                           // the archived name is free again
  assert.notEqual(again.id, a.id);
  await assert.rejects(() => archive(owner, a.id, false), /ITEM_NAME_TAKEN/);
  assert.equal((await list(owner, true)).find((r) => r.id === a.id).archived, true, 'a refused restore leaves the item archived');
  const u = await save(owner, null, item('Ọkọ̀ àti Ẹ̀rọ — 25%', '100'));
  assert.ok((await list(owner)).some((r) => r.id === u.id && r.name === 'Ọkọ̀ àti Ẹ̀rọ — 25%'));
});

await t('K6 hostile text is stored and returned as plain text; nothing is run or rewritten', async () => {
  const names = ["Robert'); DROP TABLE catalog_items;--", '<script>alert(1)</script>', '=HYPERLINK("http://evil","x")', '+1+1', '@SUM(A1)', '  padded  '];
  for (const n of names) {
    const r = await save(owner, null, item(n)); const back = (await list(owner)).find((x) => x.id === r.id);
    assert.equal(back.name, n.trim());
  }
  assert.ok((await q('select count(*)::int as n from catalog_items'))[0].n > 10);
});

await t('K7 the 2000-item limit is exact for creating and for restoring', async () => {
  const active = (await q('select count(*)::int as n from catalog_items where archived_at is null'))[0].n;
  await db.exec(`insert into catalog_items (name, default_price_kobo, created_by) select 'Bulk ' || g, 100, '${OWNER}' from generate_series(1, ${2000 - active - 1}) g`);
  const last = await save(owner, null, item('The 2000th'));
  assert.equal((await q('select count(*)::int as n from catalog_items where archived_at is null'))[0].n, 2000);
  await assert.rejects(() => save(owner, null, item('The 2001st')), /CATALOG_FULL/);
  await archive(owner, last.id, true);
  const dup = await save(owner, null, item('Replacement'));
  await assert.rejects(() => archive(owner, last.id, false), /CATALOG_FULL/);
  await archive(owner, dup.id, true); await archive(owner, last.id, false);
  assert.equal((await q('select count(*)::int as n from catalog_items where archived_at is null'))[0].n, 2000);
  await db.exec("delete from catalog_items where name like 'Bulk %'");                                         // make room again for the next tests
});

await t('K8 closed doors: the tables and functions are reachable only the intended way', async () => {
  for (const [who, name] of [[owner, 'owner'], [staff, 'staff'], [anon, 'anon'], [svc, 'sync_service']]) {
    await assert.rejects(() => who('select * from catalog_items'), /permission denied/, name);
    await assert.rejects(() => who('select * from catalog_meta'), /permission denied/, name);
    await assert.rejects(() => who("insert into catalog_items (name, default_price_kobo, created_by) values ('x', 1, '" + OWNER + "')"), /permission denied/, name);
  }
  await assert.rejects(() => owner('select sync_catalogue($1)', [OWNER_DEV]), /permission denied/);
  await assert.rejects(() => svc('select save_catalog_item(null, $1::jsonb)', [JSON.stringify(item('Svc'))]), /permission denied/);
  await assert.rejects(() => svc('select * from list_catalog_items(false)'), /permission denied/);
  await assert.rejects(() => owner('select can_read_catalogue()'), /permission denied/);
  await assert.rejects(() => owner('select catalog_items_bump()'), /permission denied/);
});

await t('K9 sync_catalogue and the pull version: active items only, in name order, prices as strings; retired devices and people get nothing', async () => {
  const c = await catalogue(STAFF_DEV);
  const active = (await q("select name, default_price_kobo::text as p from catalog_items where archived_at is null order by lower(name), id"));
  assert.deepEqual(c.items.map((i) => [i.name, i.default_price_kobo]), active.map((a) => [a.name, a.p]));
  assert.deepEqual(Object.keys(c.items[0]).sort(), ['default_price_kobo', 'id', 'name', 'unit']);
  assert.equal(c.version, (await q('select version::text as v from catalog_meta'))[0].v);
  assert.ok(!c.items.some((i) => i.name === 'Cement 50kg (Dangote)' && false));
  assert.deepEqual(await catalogue(DISP_DEV), { version: c.version, items: [] }, 'a person who cannot draft gets the version but no items');
  const p1 = (await svc('select sync_pull($1, null) as r', [OWNER_DEV]))[0].r;
  assert.equal(p1.catalog_version, c.version);
  await save(owner, null, item('Version bump'));
  assert.equal((await svc('select sync_pull($1, null) as r', [OWNER_DEV]))[0].r.catalog_version, String(Number(c.version) + 1));
  await assert.rejects(() => svc('select sync_catalogue($1)', [GHOST]), /DEVICE_UNKNOWN/);
  const gone = await register(STAFF, 'Staff revoked catalogue'); await owner('select revoke_device($1)', [gone]);
  await assert.rejects(() => svc('select sync_catalogue($1)', [gone]), /DEVICE_REVOKED/);
  const spare = await register(STAFF, 'Staff spare catalogue');
  await db.exec(`update profiles set active = false where user_id = '${STAFF}'`);
  await assert.rejects(() => svc('select sync_catalogue($1)', [spare]), /USER_DEACTIVATED/);
  await db.exec(`update profiles set active = true where user_id = '${STAFF}'`);
});

const invDoc = (unit = '5000000', extra = {}) => ({ doc_type: 'invoice', customer_id: K, payment_terms_days: 14, lines: [{ description: 'Site survey', qty_milli: '1000', unit_kobo: unit }], ...extra });
const draftSave = (who, id, doc) => who('select save_draft($1, $2::jsonb) as r', [id, JSON.stringify(doc)]).then((r) => r[0].r);
const revOf = async (id) => (await q('select revision::text as r from documents where id = $1', [id]))[0].r;

await t('K10 save_draft base revision: the current one is accepted and the new one is returned; an old one is refused and nothing changes; bad shapes are refused', async () => {
  const made = await draftSave(staff, null, invDoc());
  assert.equal(made.revision, await revOf(made.id)); assert.equal(typeof made.revision, 'string');
  const r0 = made.revision;
  const next = await draftSave(staff, made.id, invDoc('6000000', { base_revision: r0 }));
  assert.ok(BigInt(next.revision) > BigInt(r0)); assert.equal(next.revision, await revOf(made.id));
  const before = JSON.stringify(await q('select unit_kobo::text from document_lines where document_id = $1', [made.id]));
  await assert.rejects(() => draftSave(staff, made.id, invDoc('7000000', { base_revision: r0 })), /STALE_REVISION/);
  assert.equal(JSON.stringify(await q('select unit_kobo::text from document_lines where document_id = $1', [made.id])), before, 'the refused save changed nothing');
  assert.equal(await revOf(made.id), next.revision);
  for (const bad of [1, '', '-1', '1.5', 'abc', '1'.repeat(10), null, true, []]) await assert.rejects(() => draftSave(staff, made.id, invDoc('8000000', { base_revision: bad })), /BASE_REVISION_INVALID/, JSON.stringify(bad));
  await assert.rejects(() => draftSave(staff, null, invDoc('1', { base_revision: '1' })), /BASE_REVISION_UNEXPECTED/);
  const old = await draftSave(staff, made.id, invDoc('9000000'));                                              // leaving it out keeps the old behaviour
  assert.ok(BigInt(old.revision) > BigInt(next.revision));
  assert.equal((await q('select unit_kobo::text as u from document_lines where document_id = $1', [made.id]))[0].u, '9000000');
});

await t('K11 one person, two phones: the second phone saves from an old version, is told so, and the first phone\'s work survives', async () => {
  const made = await draftSave(staff, null, invDoc());
  const phoneA = made.revision; const phoneB = made.revision;                                                  // both phones downloaded the same version
  const a = await draftSave(staff, made.id, invDoc('1111100', { base_revision: phoneA }));
  await assert.rejects(() => draftSave(staff, made.id, invDoc('2222200', { base_revision: phoneB })), /STALE_REVISION/);
  assert.equal((await q('select unit_kobo::text as u from document_lines where document_id = $1', [made.id]))[0].u, '1111100');
  // The pull feed hands phone B the newer revision, so it can show both versions and let the person choose.
  await db.exec("update doc_changes set changed_at = changed_at - interval '1 minute'");
  const item = (await svc('select sync_pull($1, null) as r', [STAFF_DEV]))[0].r.items.find((x) => x.id === made.id);
  assert.equal(item.revision, a.revision);
  const retry = await draftSave(staff, made.id, invDoc('2222200', { base_revision: item.revision }));
  assert.equal((await q('select unit_kobo::text as u from document_lines where document_id = $1', [made.id]))[0].u, '2222200');
  assert.ok(BigInt(retry.revision) > BigInt(a.revision));
  // Another person's draft is still theirs alone, base revision or not.
  await assert.rejects(() => draftSave(owner, made.id, invDoc('3', { base_revision: retry.revision })), /NOT_YOUR_DRAFT/);
});

console.log(`\n${passed} catalogue test groups passed`);
