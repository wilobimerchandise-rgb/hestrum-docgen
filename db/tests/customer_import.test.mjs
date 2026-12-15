// Customer CSV import (Playbook 12.2 import batches, T-20, duplicate customers by normalised phone). Expected values are literals or are computed here in
// JavaScript; the SQL under test is never asked what the answer should be.
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { parseCustomerCsv } from '../../web/import/customer-csv.js';

const OWNER = '00000000-0000-0000-0000-0000000000a1';
const STAFF = '00000000-0000-0000-0000-0000000000a2';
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
const owner = who(OWNER); const staff = who(STAFF); const acct = who(ACCT);
const setSub = (periodEnd) => db.exec(`delete from subscription; insert into subscription(plan, current_period_end) values ('annual', '${periodEnd}')`);
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(new Date());

await db.exec(`
  create schema auth;
  create table auth.users(id uuid primary key);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('app.uid', true), '')::uuid $$;
  create role anon nologin; create role authenticated nologin;
  grant usage on schema auth to anon, authenticated;
  grant execute on function auth.uid() to anon, authenticated;
  insert into auth.users(id) values ('${OWNER}'), ('${STAFF}'), ('${ACCT}');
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
const roleId = async (n) => (await q('select id from roles where name = $1', [n]))[0].id;
for (const [uid, name, role] of [[STAFF, 'Chinedu Eze', await roleId('Staff')], [ACCT, 'Tunde Ojo', await roleId('Accountant')]]) {
  await owner('select assign_role($1, $2, $3)', [uid, name, role]);
}

// ---- helpers --------------------------------------------------------------------------------------------------------
const count = async (table) => (await q(`select count(*)::int as n from ${table}`))[0].n;
const preview = async (rows, fn = owner, age) => (await fn('select preview_customer_import($1::jsonb) as r', [JSON.stringify(rows)], age))[0].r;
const commit = async (rows, hash, src = 'customers.csv', fn = owner, age) => (await fn('select commit_customer_import($1::jsonb, $2, $3) as r', [JSON.stringify(rows), hash, src], age))[0].r;
const reverse = async (id, reason = 'Wrong file uploaded', fn = owner, age) => (await fn('select reverse_customer_import($1, $2) as r', [id, reason], age))[0].r;
const row = (name, phone, extra = {}) => ({ name, billing_address: `${name} Street, Port Harcourt`, phone, ...extra });
const verdicts = (r) => r.rows.map((x) => x.verdict);
// RFC 4180 parser (quoted fields, doubled quotes, CRLF inside quotes), written here and independent of the SQL under test.
const parseCsv = (text) => {
  const rows = []; let r = []; let f = ''; let inq = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inq) { if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else inq = false; } else f += c; }
    else if (c === '"') inq = true;
    else if (c === ',') { r.push(f); f = ''; }
    else if (c === '\r' && text[i + 1] === '\n') { r.push(f); rows.push(r); r = []; f = ''; i++; }
    else f += c;
  }
  assert.equal(inq, false, 'unterminated quote');
  assert.equal(f === '' && r.length === 0, true, 'CSV must end with CRLF');
  return rows;
};

await t('I1 access: Owner only; commit and reverse need fresh MFA; no table access; helper not callable; preview and list are read-only', async () => {
  const rows = [row('Access Test Ltd', '08031110001')];
  const p = await preview(rows);                                                              // Owner may preview
  for (const fn of [staff, acct, who(NOBODY)]) {
    await assert.rejects(() => preview(rows, fn), /CAPABILITY_DENIED/);
    await assert.rejects(() => commit(rows, p.hash, 'x.csv', fn), /CAPABILITY_DENIED/);
    await assert.rejects(() => reverse(crypto.randomUUID(), 'Wrong file uploaded', fn), /CAPABILITY_DENIED/);
    await assert.rejects(() => fn('select * from list_import_batches()'), /CAPABILITY_DENIED/);
  }
  await assert.rejects(() => commit(rows, p.hash, 'x.csv', owner, 4000), /MFA_REQUIRED/);
  await assert.rejects(() => reverse(crypto.randomUUID(), 'Wrong file uploaded', owner, 4000), /MFA_REQUIRED/);
  assert.equal((await preview(rows, owner, 4000)).ok, 1);                                    // read-only: an old MFA is enough
  for (const sql of ['select preview_customer_import($1::jsonb)', 'select list_import_batches()']) {
    await assert.rejects(() => as(OWNER, 'anon', () => q(sql, sql.includes('$1') ? ['[]'] : [])), /permission denied/);
  }
  for (const sql of ['select * from import_batches', 'insert into import_batches(kind) values ($$customers$$)', 'update import_batches set status = $$reversed$$', 'delete from import_batches']) {
    await assert.rejects(() => owner(sql), /permission denied/, sql);
  }
  await assert.rejects(() => owner('select customer_import_check($1::jsonb)', ['[]']), /permission denied/);
  assert.equal(await count('import_batches'), 0);
  assert.equal(await count('customers'), 0);
  assert.equal((await q("select count(*)::int as n from audit_log where action like 'IMPORT_%'"))[0].n, 0);   // refusals logged nothing
  // Subscription over: imports are writes, so they stop with everything else.
  await setSub(new Date(Date.now() - 60 * 864e5).toISOString());
  await assert.rejects(() => preview(rows), /ACCESS_/);
  await assert.rejects(() => commit(rows, p.hash), /ACCESS_/);
  await setSub('2099-01-01T00:00:00Z');
});

await t('I2 bad input is refused whole: null, not an array, empty, over 1000 rows, over 2 MB, bad hash, bad source name', async () => {
  const bad = async (payload, re) => assert.rejects(() => owner('select preview_customer_import($1::jsonb)', [payload]), re, payload?.slice?.(0, 40));
  await bad('null', /IMPORT_INVALID/);
  await bad('{"name":"x"}', /IMPORT_INVALID/);
  await bad('"text"', /IMPORT_INVALID/);
  await bad('[]', /IMPORT_EMPTY/);
  await assert.rejects(() => owner('select preview_customer_import(null)'), /IMPORT_INVALID/);
  await bad(JSON.stringify(Array.from({ length: 1001 }, (_, i) => row(`N${i}`, null))), /IMPORT_TOO_LARGE/);
  await bad(JSON.stringify([{ name: 'x', billing_address: 'y'.repeat(100), notes: 'z'.repeat(1000) }].concat(Array.from({ length: 999 }, () => ({ name: 'x', billing_address: 'y', notes: 'z'.repeat(2100) })))), /IMPORT_TOO_LARGE/);
  const ok = JSON.stringify([row('Hash Test', '08031110002')]);
  for (const h of [null, '', 'abc', 'G'.repeat(64), 'A'.repeat(64), '0'.repeat(63)]) {
    await assert.rejects(() => owner('select commit_customer_import($1::jsonb, $2, null)', [ok, h]), /IMPORT_HASH_INVALID/, String(h));
  }
  const good = (await preview([row('Hash Test', '08031110002')])).hash;
  for (const s of ['x'.repeat(201), 'bad\nname', 'tab\tname']) {
    await assert.rejects(() => commit([row('Hash Test', '08031110002')], good, s), /SOURCE_NAME_INVALID/);
  }
  assert.equal(await count('customers'), 0);
  assert.equal(await count('import_batches'), 0);
});

await t('I3 each row is judged on its own: the reasons, the normalised copy, and the hostile rows', async () => {
  const long = (n) => 'x'.repeat(n);
  const rows = [
    row('Good Co', '0803 111 0003', { email: ' Info@Good.CO ', contact_person: ' Ada ', notes: 'line1\r\nline2' }),            // 1 ok, everything tidied
    { name: '', billing_address: 'A', phone: '08031110004' },                                                                    // 2 no name
    { name: 'No Address', billing_address: '  ', phone: '08031110005' },                                                        // 3 no address
    { name: '   ', billing_address: '' },                                                                                         // 4 both missing
    row('Bad Phone', '12345'),                                                                                                    // 5
    row('Bad Email', '08031110006', { email: 'not-an-email' }),                                                                   // 6
    row('Long Name ' + long(200), '08031110007'),                                                                                 // 7 name 209 chars
    row('Tab\tName', '08031110008'),                                                                                              // 8 tab in a name
    row('Bell\u0007Name', '08031110009'),                                                                                         // 9 bell
    { ...row('Addr Break', '08031110010'), billing_address: '12 Road\nPort Harcourt' },                                           // 10 line break allowed in the address
    row('Addr Bell', '08031110011', { billing_address: 'Road\u0001x' }),                                                          // 11
    row('Extra', '08031110012', { colour: 'red' }),                                                                               // 12 unknown field
    row('Numeric', '08031110013', { notes: 5 }),                                                                                  // 13 wrong type
    'a string row', 42, null, ['array'],                                                                                          // 14-17 not objects
    row('Long Notes', '08031110014', { notes: long(2001) }),                                                                      // 18
    row('Nulls', null, { email: null, contact_person: null, notes: null }),                                                       // 19 ok, no phone
    row('Phone Tab', '0803\t1110015'),                                                                                            // 20 tab inside the phone
    row('Plus 234', '+234 803 111 0016'), row('Plain 234', '2348031110017'),                                                      // 21, 22 ok
  ];
  const r = await preview(rows);
  assert.equal(r.total, rows.length);
  assert.deepEqual(verdicts(r), ['ok', 'invalid', 'invalid', 'invalid', 'invalid', 'invalid', 'invalid', 'invalid', 'invalid', 'ok', 'invalid', 'invalid', 'invalid',
    'invalid', 'invalid', 'invalid', 'invalid', 'invalid', 'ok', 'invalid', 'ok', 'ok']);
  const codes = (i) => r.rows[i - 1].codes;
  assert.deepEqual(codes(2), ['NAME_REQUIRED']); assert.deepEqual(codes(3), ['ADDRESS_REQUIRED']); assert.deepEqual(codes(4), ['NAME_REQUIRED', 'ADDRESS_REQUIRED']);
  assert.deepEqual(codes(5), ['PHONE_INVALID']); assert.deepEqual(codes(6), ['EMAIL_INVALID']); assert.deepEqual(codes(7), ['TEXT_TOO_LONG']);
  assert.deepEqual(codes(8), ['CONTROL_CHARACTER']); assert.deepEqual(codes(9), ['CONTROL_CHARACTER']); assert.deepEqual(codes(11), ['CONTROL_CHARACTER']);
  assert.deepEqual(codes(12), ['UNKNOWN_FIELD']); assert.deepEqual(codes(13), ['FIELD_TYPE']);
  for (const i of [14, 15, 16, 17]) assert.deepEqual(codes(i), ['ROW_INVALID'], `row ${i}`);
  assert.deepEqual(codes(18), ['TEXT_TOO_LONG']); assert.deepEqual(codes(20), ['CONTROL_CHARACTER']);
  assert.deepEqual(r.rows[0].normalized, { name: 'Good Co', billing_address: 'Good Co Street, Port Harcourt', contact_person: 'Ada', phone: '+2348031110003', email: 'info@good.co', notes: 'line1\nline2' });
  assert.equal(r.rows[9].normalized.billing_address, '12 Road\nPort Harcourt');
  assert.deepEqual(r.rows[18].normalized, { name: 'Nulls', billing_address: 'Nulls Street, Port Harcourt', contact_person: null, phone: null, email: null, notes: null });
  assert.deepEqual(r.rows[18].warnings, ['NO_PHONE']); assert.deepEqual(r.rows[0].warnings, []);
  assert.equal(r.rows[20].normalized.phone, '+2348031110016'); assert.equal(r.rows[21].normalized.phone, '+2348031110017');
  for (const x of r.rows.filter((y) => y.verdict === 'invalid')) assert.equal(x.normalized, null);
  assert.deepEqual([r.ok, r.invalid, r.duplicate_existing, r.duplicate_in_file], [5, 17, 0, 0]);
  assert.deepEqual(r.rows.map((x) => x.row), rows.map((_, i) => i + 1));
});

await t('I4 duplicates are found by NORMALISED phone: against customers already saved, and inside the file; no phone cannot be a duplicate', async () => {
  await owner('select create_customer($1, $2, null, $3, null, null)', ['Existing Ltd', '1 Old Road', '+2348035550001']);
  const rows = [
    row('Same Phone A', '08035550001'),               // 1 existing (0 form)
    row('Same Phone B', '2348035550001'),             // 2 existing (234 form)
    row('Same Phone C', '+234 803 555 0001'),         // 3 existing (spaced)
    row('Fresh One', '08035550002'),                  // 4 ok
    row('Fresh Two', '+234-803-555-0002'),            // 5 same as row 4
    row('Fresh Three', '08035550002'),                // 6 same as row 4 again
    row('Existing Ltd', '08035550003'),               // 7 same NAME as an existing customer but a new phone: ok (the rule is phone)
    row('No Phone One', null), row('No Phone One', ''), // 8, 9 ok, flagged
  ];
  const r = await preview(rows);
  assert.deepEqual(verdicts(r), ['duplicate_existing', 'duplicate_existing', 'duplicate_existing', 'ok', 'duplicate_in_file', 'duplicate_in_file', 'ok', 'ok', 'ok']);
  assert.deepEqual(r.rows[4].codes, ['SAME_AS_ROW_4']); assert.deepEqual(r.rows[5].codes, ['SAME_AS_ROW_4']);
  assert.deepEqual([r.ok, r.duplicate_existing, r.duplicate_in_file, r.invalid], [4, 3, 2, 0]);
  assert.deepEqual(r.rows[7].warnings, ['NO_PHONE']);
  // An invalid first row does not claim the phone: the second row with that phone is the first VALID one.
  const r2 = await preview([row('', '08035550009'), row('Second Valid', '08035550009')]);
  assert.deepEqual(verdicts(r2), ['invalid', 'ok']);
});

await t('I5 preview writes nothing, and the same rows always give the same hash; any visible change changes it', async () => {
  const before = [await count('customers'), await count('import_batches'), await count('audit_log')];
  const rows = [row('Stable A', '08036660001'), row('Stable B', '08036660002'), row('Stable A again', '08036660001')];
  const a = await preview(rows); const b = await preview(rows);
  assert.equal(a.hash, b.hash);
  assert.match(a.hash, /^[0-9a-f]{64}$/);
  assert.deepEqual([await count('customers'), await count('import_batches'), await count('audit_log')], before);
  // The hash covers the verdict list: change anything the person would see and it changes.
  assert.notEqual((await preview([row('Stable A', '08036660001'), row('Stable B', '08036660002')])).hash, a.hash);
  assert.notEqual((await preview([row('Stable A', '08036660001'), row('Stable B', '08036660003'), row('Stable A again', '08036660001')])).hash, a.hash);
  assert.notEqual((await preview([row('Stable a', '08036660001'), row('Stable B', '08036660002'), row('Stable A again', '08036660001')])).hash, a.hash);
  assert.equal(a.rows.length, 3);
});

let B1;                                                                                          // the first committed batch, used by later groups
const T20 = [
  '=HYPERLINK("http://evil.example","click")', '+234 Traders', '-Dash Co', '@SUM(A1:A9) Stores', 'Quote "Inside" Ltd', "O'Brien & Sons", 'Ọbịọma Ventures ₦ Ltd', '日本語 Trading', 'Safe = Name + Co',
];
await t('I6 commit: only the ok rows are written, as one batch, with the preview shown; hostile names are stored as plain data; the audit and the batch say what happened', async () => {
  const rows = [
    ...T20.map((n, i) => row(n, `0803777000${i}`, { contact_person: i === 0 ? '=cmd|calc' : null, notes: i === 1 ? '@notes' : null })),
    row('Same As First', '08037770000'),                  // duplicate_in_file of row 1
    row('Existing Ltd II', '08035550001'),                // duplicate_existing
    { name: '', billing_address: 'x' },                   // invalid
    row('Needs No Phone', null),
  ];
  const p = await preview(rows);
  assert.deepEqual([p.ok, p.duplicate_in_file, p.duplicate_existing, p.invalid], [T20.length + 1, 1, 1, 1]);
  const customersBefore = await count('customers'); const auditBefore = (await q("select count(*)::int as n from audit_log where action = 'IMPORT_CUSTOMERS'"))[0].n;
  const r = await commit(rows, p.hash, 'Lagos customers.csv');
  B1 = r.batch_id;
  assert.deepEqual([r.imported, r.skipped], [T20.length + 1, 3]);
  assert.equal(await count('customers'), customersBefore + T20.length + 1);
  const mine = await q('select * from customers where import_batch_id = $1 order by created_at, name', [B1]);
  assert.equal(mine.length, T20.length + 1);
  for (const n of T20) assert.ok(mine.some((c) => c.name === n), `stored exactly as written: ${n}`);                  // not altered, not prefixed
  assert.ok(mine.every((c) => c.created_by === OWNER));
  assert.equal(mine.find((c) => c.name === T20[0]).contact_person, '=cmd|calc');
  assert.equal(mine.find((c) => c.name === T20[1]).phone, '+2348037770001');
  assert.equal(mine.find((c) => c.name === 'Needs No Phone').phone, null);
  assert.equal((await q("select count(*)::int as n from customers where name in ('Same As First', 'Existing Ltd II')"))[0].n, 0);
  const b = (await q('select * from import_batches where id = $1', [B1]))[0];
  assert.deepEqual([b.kind, b.status, b.row_count, b.imported_count, b.created_by, b.source_name, b.preview_hash], ['customers', 'committed', T20.length + 4, T20.length + 1, OWNER, 'Lagos customers.csv', p.hash]);
  assert.deepEqual(b.skipped, [
    { row: String(T20.length + 1), verdict: 'duplicate_in_file', codes: ['SAME_AS_ROW_1'] },
    { row: String(T20.length + 2), verdict: 'duplicate_existing', codes: [] },
    { row: String(T20.length + 3), verdict: 'invalid', codes: ['NAME_REQUIRED'] },
  ]);
  const aud = (await q("select * from audit_log where action = 'IMPORT_CUSTOMERS' order by created_at desc, id desc limit 1"))[0];
  assert.equal(aud.subject, B1); assert.equal(aud.actor, OWNER);
  assert.deepEqual(aud.after, { rows: T20.length + 4, imported: T20.length + 1, skipped: 3, source_name: 'Lagos customers.csv' });
  assert.equal((await q("select count(*)::int as n from audit_log where action = 'IMPORT_CUSTOMERS'"))[0].n, auditBefore + 1);
  // The same customers are findable and editable through the ordinary customer functions.
  assert.equal((await owner('select * from search_customers($1)', ['Dash']))[0].name, '-Dash Co');
  await owner('select update_customer($1, $2, $3, null, null, null, null)', [mine.find((c) => c.name === 'Needs No Phone').id, 'Renamed After Import', 'New address']);
  // list_import_batches reports it.
  const l = await owner('select * from list_import_batches()');
  assert.equal(l.length, 1);
  assert.deepEqual([l[0].id, l[0].status, l[0].imported_count, l[0].row_count, l[0].source_name], [B1, 'committed', T20.length + 1, T20.length + 4, 'Lagos customers.csv']);
});

await t('I7 T-20: the export neutralises what the import stored; the structure stays valid (header, one row per customer, 7 cells, CRLF)', async () => {
  const ex = (await owner('select export_csv($1) as r', ['customers']))[0].r;
  const rows = parseCsv(ex.csv);
  assert.deepEqual(rows[0], ['name', 'billing_address', 'contact_person', 'phone', 'email', 'notes', 'created_at']);
  assert.equal(rows.length - 1, ex.row_count); assert.equal(ex.row_count, await count('customers'));
  assert.ok(rows.every((r) => r.length === 7), 'one cell per column on every row');
  const neutral = (v) => (/^[=+@\t\r-]/.test(v) ? `'${v}` : v);                  // the rule, written out here
  const names = rows.slice(1).map((r) => r[0]);
  for (const n of T20) assert.ok(names.includes(neutral(n)), `exported as data: ${n}`);
  assert.ok(names.includes(`'=HYPERLINK("http://evil.example","click")`));
  assert.ok(names.includes('Ọbịọma Ventures ₦ Ltd') && names.includes('日本語 Trading'));
  for (const r of rows.slice(1)) for (const cell of r) assert.ok(!/^[=+@\t\r-]/.test(cell), `no cell may start a formula: ${cell}`);
  const imported = rows.slice(1).find((r) => r[0] === `'=HYPERLINK("http://evil.example","click")`);
  assert.equal(imported[2], "'=cmd|calc");                                          // contact_person too
  assert.equal(imported[3], "'+2348037770000");                                      // phones leave with the apostrophe; the browser parser strips ONE on the way back in
  assert.equal(await count('data_exports'), 1);
});

await t('I8 the preview binds the commit: changed rows, a new customer in between, a replay, and an all-bad file all write nothing', async () => {
  const rows = [row('Bind One', '08038880001'), row('Bind Two', '08038880002')];
  const p = await preview(rows);
  const [c0, b0, a0] = [await count('customers'), await count('import_batches'), await count('audit_log')];
  // 1. a row edited after the preview
  await assert.rejects(() => commit([row('Bind One', '08038880001'), row('Bind Two EDITED', '08038880002')], p.hash), /IMPORT_CHANGED/);
  // 2. a row added after the preview
  await assert.rejects(() => commit([...rows, row('Bind Three', '08038880003')], p.hash), /IMPORT_CHANGED/);
  // 3. rows reordered
  await assert.rejects(() => commit([rows[1], rows[0]], p.hash), /IMPORT_CHANGED/);
  // 4. somebody saves a customer with one of those phones between preview and commit
  await owner('select create_customer($1, $2, null, $3, null, null)', ['Walk-in Same Phone', 'Shop 4', '08038880002']);
  await assert.rejects(() => commit(rows, p.hash), /IMPORT_CHANGED/);
  assert.deepEqual([await count('customers'), await count('import_batches'), await count('audit_log')], [c0 + 1, b0, a0]);   // only the walk-in was added; no import and no audit row
  // 5. a replay of a successful commit
  const rows2 = [row('Replay One', '08038880011'), row('Replay Two', '08038880012')];
  const p2 = await preview(rows2); const first = await commit(rows2, p2.hash);
  assert.equal(first.imported, 2);
  const n = await count('customers');
  await assert.rejects(() => commit(rows2, p2.hash), /IMPORT_CHANGED/);
  assert.equal(await count('customers'), n);
  assert.equal((await q("select count(*)::int as n from import_batches where preview_hash = $1", [p2.hash]))[0].n, 1);
  // 6. nothing importable
  const bad = [{ name: '', billing_address: '' }, row('Replay One', '08038880011')];                // one invalid row, one duplicate of a saved customer
  const pb = await preview(bad);
  assert.equal(pb.ok, 0);
  await assert.rejects(() => commit(bad, pb.hash), /NOTHING_TO_IMPORT/);
  // 7. the hash of a different file never works
  await assert.rejects(() => commit(rows2, p.hash), /IMPORT_CHANGED/);
});

await t('I9 reversal removes the whole batch and nothing else, once, and frees the phones', async () => {
  // A batch to reverse, next to customers that must survive.
  const rows = [row('Rev A', '08039990001'), row('Rev B', '08039990002'), row('Rev C', null)];
  const p = await preview(rows); const { batch_id: B } = await commit(rows, p.hash, 'rev.csv');
  const keep = (await q("select count(*)::int as n from customers where import_batch_id is distinct from $1", [B]))[0].n;
  await assert.rejects(() => reverse(B, ''), /REASON_REQUIRED/);
  await assert.rejects(() => reverse(B, 'ab'), /REASON_REQUIRED/);
  await assert.rejects(() => reverse(B, 'x'.repeat(501)), /REASON_REQUIRED/);
  await assert.rejects(() => reverse(B, 'bad\nreason'), /REASON_REQUIRED/);
  await assert.rejects(() => reverse(crypto.randomUUID()), /IMPORT_NOT_FOUND/);
  await assert.rejects(() => owner('select reverse_customer_import(null, $1)', ['Wrong file']), /IMPORT_NOT_FOUND/);
  assert.equal((await q('select count(*)::int as n from customers where import_batch_id = $1', [B]))[0].n, 3);           // refusals changed nothing
  const r = await reverse(B, ' Imported the wrong file ');
  assert.deepEqual([r.batch_id, r.deleted], [B, 3]);
  assert.equal((await q('select count(*)::int as n from customers where import_batch_id = $1', [B]))[0].n, 0);
  assert.equal((await q('select count(*)::int as n from customers where import_batch_id is distinct from $1', [B]))[0].n, keep);
  const b = (await q('select * from import_batches where id = $1', [B]))[0];
  assert.deepEqual([b.status, b.reversed_by, b.reverse_reason], ['reversed', OWNER, 'Imported the wrong file']);
  assert.ok(b.reversed_at);
  const aud = (await q("select * from audit_log where action = 'IMPORT_REVERSE' and subject = $1", [B]));
  assert.equal(aud.length, 1); assert.deepEqual(aud[0].after, { deleted: 3, reason: 'Imported the wrong file' });
  await assert.rejects(() => reverse(B), /IMPORT_ALREADY_REVERSED/);
  assert.equal((await q("select count(*)::int as n from audit_log where action = 'IMPORT_REVERSE' and subject = $1", [B]))[0].n, 1);
  // The phones are free again.
  assert.deepEqual(verdicts(await preview(rows)), ['ok', 'ok', 'ok']);
});

await t('I10 a customer already used by an invoice or a payment blocks the reversal of the whole batch (all or nothing)', async () => {
  const rows = [row('Used By Invoice', '08031230001'), row('Used By Payment', '08031230002'), row('Unused', '08031230003')];
  const p = await preview(rows); const { batch_id: B } = await commit(rows, p.hash, 'used.csv');
  const id = async (name) => (await q('select id from customers where name = $1', [name]))[0].id;
  const iid = await id('Used By Invoice'); const pid = await id('Used By Payment');
  // 1. an invoice (even a draft) on the first customer
  const draft = (await owner('select save_draft($1, $2::jsonb) as r', [null, JSON.stringify({ doc_type: 'invoice', customer_id: iid, vat_enabled: false,
    lines: [{ description: 'Item', qty_milli: '1000', unit_kobo: '100000' }] })]))[0].r.id;
  await assert.rejects(() => reverse(B), /REVERSAL_BLOCKED 1 customers already used/);
  // 2. also a payment on the second
  await owner('select record_payment($1, $2, $3, $4, $5::date, $6, $7)', ['imp-p1', pid, '50000', 'transfer', today, 'NIP-IMP-1', null]);
  await assert.rejects(() => reverse(B), /REVERSAL_BLOCKED 2 customers already used/);
  assert.equal((await q('select count(*)::int as n from customers where import_batch_id = $1', [B]))[0].n, 3);          // all three still there
  assert.equal((await q('select status from import_batches where id = $1', [B]))[0].status, 'committed');
  assert.equal((await q("select count(*)::int as n from audit_log where action = 'IMPORT_REVERSE' and subject = $1", [B]))[0].n, 0);
  assert.ok(draft);
});

await t('I11 batches are a record: never deleted, never rewritten, a reversed batch is frozen; the list is newest first and limited', async () => {
  const id = (await q("select id from import_batches where status = 'committed' limit 1"))[0].id;
  await assert.rejects(() => q('delete from import_batches where id = $1', [id]), /INSERT_ONLY_TABLE/);
  for (const sql of ["update import_batches set imported_count = 1 where id = $1", "update import_batches set source_name = 'x' where id = $1", "update import_batches set preview_hash = repeat('a', 64) where id = $1",
    "update import_batches set skipped = '[]' where id = $1", "update import_batches set created_by = created_by, row_count = row_count + 1 where id = $1"]) {
    await assert.rejects(() => q(sql, [id]), /INSERT_ONLY_TABLE|violates check/, sql);
  }
  await assert.rejects(() => q("update import_batches set status = 'reversed' where id = $1", [id]), /violates check/);          // reversal fields must all be set
  const rev = (await q("select id from import_batches where status = 'reversed' limit 1"))[0].id;
  await assert.rejects(() => q("update import_batches set reverse_reason = 'Edited later' where id = $1", [rev]), /INSERT_ONLY_TABLE/);
  await assert.rejects(() => q("update import_batches set status = 'committed', reversed_at = null, reversed_by = null, reverse_reason = null where id = $1", [rev]), /INSERT_ONLY_TABLE/);
  await assert.rejects(() => q('delete from import_batches where id = $1', [rev]), /INSERT_ONLY_TABLE/);
  const all = await owner('select * from list_import_batches(200)');
  assert.equal(all.length, await count('import_batches'));
  for (let i = 1; i < all.length; i++) assert.ok(all[i - 1].created_at >= all[i].created_at, 'newest first');
  assert.equal((await owner('select * from list_import_batches(1)')).length, 1);
  assert.equal((await owner('select * from list_import_batches(0)')).length, 1);          // clamped, never an error
  assert.equal((await owner('select * from list_import_batches(null)')).length, all.length);
  assert.equal((await owner('select * from list_import_batches(100000)')).length, all.length);
  assert.ok(all.every((b) => b.skipped !== null));
  // A deleted customer is blocked only while a batch row still points at it: the batch id is a real foreign key.
  await assert.rejects(() => q("update customers set import_batch_id = gen_random_uuid() where id = (select id from customers limit 1)"), /violates foreign key/);
});

await t('I12 scale: 1000 rows commit in one batch and reverse as a unit', async () => {
  const rows = Array.from({ length: 1000 }, (_, i) => row(`Bulk ${i}`, `0802${String(10000000 + i).slice(1)}`));
  const started = Date.now();
  const p = await preview(rows);
  assert.deepEqual([p.total, p.ok], [1000, 1000]);
  const r = await commit(rows, p.hash, 'bulk.csv');
  assert.equal(r.imported, 1000);
  assert.ok(Date.now() - started < 60000, `1000 rows took ${Date.now() - started} ms`);
  assert.equal((await q("select count(*)::int as n from customers where import_batch_id = $1", [r.batch_id]))[0].n, 1000);
  assert.equal((await reverse(r.batch_id, 'Bulk test cleanup')).deleted, 1000);
  assert.equal((await q("select count(*)::int as n from customers where name like 'Bulk %'"))[0].n, 0);
});

await t('I13 round trip: a file taken out with Export My Data, read by the real browser parser, previews with no invalid row', async () => {
  const ex = (await owner('select export_csv($1) as r', ['customers']))[0].r;
  const parsed = parseCustomerCsv(ex.csv);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.rows.length, ex.row_count);
  assert.deepEqual(parsed.ignoredColumns, ['created_at']);
  const p = await preview(parsed.rows);
  assert.equal(p.invalid, 0, JSON.stringify(p.rows.filter((x) => x.verdict === 'invalid')));                       // apostrophes undone, so phones and names are valid again
  const saved = await q('select name, billing_address, contact_person, phone, email, notes from customers order by name');
  for (const [i, r] of parsed.rows.entries()) {
    const mine = saved.find((c) => c.name === r.name);
    assert.ok(mine, `name read back exactly: ${r.name}`);
    assert.equal(p.rows[i].verdict, mine.phone ? 'duplicate_existing' : 'ok', `${r.name} (every customer with a phone is already saved)`);
    if (mine.phone) assert.equal(p.rows[i].normalized.phone, mine.phone);
    assert.equal(p.rows[i].normalized.billing_address, mine.billing_address);
  }
  assert.ok(parsed.rows.some((r) => r.name === '=HYPERLINK("http://evil.example","click")'));
  assert.ok(parsed.rows.some((r) => r.name === '-Dash Co' && r.phone === '+2348037770002'));
});

await db.close();
console.log(`\n${passed} groups passed`);
