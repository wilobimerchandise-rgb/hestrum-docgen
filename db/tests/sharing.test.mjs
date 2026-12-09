// Customer share links (Playbook 7.5, 7.8, 10.5). Expected values are literals or computed here in JavaScript.
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';

const OWNER = '00000000-0000-0000-0000-0000000000a1';
const STAFF = '00000000-0000-0000-0000-0000000000a2';      // default Staff role: cannot share
const SHARER = '00000000-0000-0000-0000-0000000000b1';
const SHARER2 = '00000000-0000-0000-0000-0000000000b2';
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
const sup = (sql, params) => as(OWNER, null, () => q(sql, params));
const anon = (sql, params) => as(NOBODY, 'anon', () => q(sql, params));
const svc = (sql, params) => as(NOBODY, 'service_role', () => q(sql, params));      // the share edge function
const owner = who(OWNER); const staff = who(STAFF); const sharer = who(SHARER); const sharer2 = who(SHARER2);
const setSub = (periodEnd) => db.exec(`delete from subscription; insert into subscription(plan, current_period_end) values ('annual', '${periodEnd}')`);
const sha = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(new Date());
const addDays = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);

await db.exec(`
  create schema auth;
  create table auth.users(id uuid primary key);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('app.uid', true), '')::uuid $$;
  create role anon nologin; create role authenticated nologin; create role service_role nologin;
  grant usage on schema auth to anon, authenticated;
  grant execute on function auth.uid() to anon, authenticated;
  insert into auth.users(id) values ('${OWNER}'), ('${STAFF}'), ('${SHARER}'), ('${SHARER2}');
`);
for (const f of fs.readdirSync(new URL('../migrations/', import.meta.url)).sort()) {
  await db.exec(fs.readFileSync(new URL(`../migrations/${f}`, import.meta.url), 'utf8'));
}
await db.exec(`
  insert into commercial_config(trial_days, grace_days, reminder_days, price_notice_days) values (14, 7, '{30,7,1}', 30);
  insert into plan_prices(effective_from, annual_fee_kobo) values ('2000-01-01', 100000000);
  insert into profiles(user_id, full_name, role, role_id) values ('${OWNER}', 'Ngozi Eze', 'owner', (select id from roles where is_owner));
  insert into business_settings(business_name, address, registration_number, tin, vat_enabled, vat_rate_bp, bank_name, account_name, account_number)
    values ('Hestrum Projects & Services Limited', '12 Example Road, Port Harcourt, Rivers State', 'RC 0000000', '00000000-0001', false, 750,
            'Example Bank Plc', 'Hestrum Projects & Services Limited', '0000000000');
`);
await setSub('2099-01-01T00:00:00Z');
const roleId = async (n) => (await q('select id from roles where name = $1', [n]))[0].id;
const sharerRole = (await owner('select save_role(null, $1, $2::jsonb) as id', ['Sharer', JSON.stringify(['draft.create_own', 'customers.manage', 'documents.share'].map((capability) => ({ capability })))]))[0].id;
for (const [uid, name, role] of [[STAFF, 'Chinedu Eze', await roleId('Staff')], [SHARER, 'Ada Obi', sharerRole], [SHARER2, 'Femi Lawal', sharerRole]]) {
  await owner('select assign_role($1, $2, $3)', [uid, name, role]);
}

const cust = async (name) => (await owner('select create_customer($1, $2) as id', [name, '45 Sample Street, Port Harcourt']))[0].id;
const mkInvoice = async (customer, by = OWNER, unit = 500000) => {
  const body = { doc_type: 'invoice', customer_id: customer, payment_terms_days: 14, vat_enabled: false, lines: [{ description: 'Item', qty_milli: '2000', unit_kobo: String(unit) }] };
  const id = (await who(by)('select save_draft($1, $2::jsonb) as r', [null, JSON.stringify(body)]))[0].r.id;
  await owner('select approve_and_issue($1)', [id]);
  return (await q('select * from documents where id = $1', [id]))[0];
};
const ready = (id) => db.exec(`insert into document_pdfs(document_id, storage_path, page_count) values ('${id}', 'pdf/${id}.pdf', 1)`);
const KA = await cust('Adaeze Okafor Ventures'); const KB = await cust('Bayo Stores Nigeria');
const invA = await mkInvoice(KA); await ready(invA.id);
const invB = await mkInvoice(KB); await ready(invB.id);
const invS = await mkInvoice(KA, SHARER); await ready(invS.id);                  // created by SHARER
const link = (fn, id, exp) => fn('select create_share_link($1, $2::timestamptz) as r', [id, exp ?? null]).then((r) => r[0].r);
const resolve = (tok, key = 'client-1') => svc('select resolve_share_link($1, $2) as r', [tok, key]).then((r) => r[0].r);
const preview = (tok, key = 'client-1') => svc('select share_preview($1, $2) as r', [tok, key]).then((r) => r[0].r);
const view = (tok, key = 'client-1') => svc('select record_share_view($1, $2) as r', [tok, key]).then((r) => r[0].r);
const views = async () => (await q('select count(*)::int as n from share_views'))[0].n;
const GENERIC = { available: false };

await t('H1 create: capability, full access, readable and ready documents only; token shown once and stored only as a hash', async () => {
  const draft = (await owner('select save_draft($1, $2::jsonb) as r', [null, JSON.stringify({ doc_type: 'invoice', customer_id: KA, vat_enabled: false, lines: [{ description: 'D', qty_milli: '1000', unit_kobo: '100' }] })]))[0].r.id;
  const noPdf = await mkInvoice(KA);
  const voided = await mkInvoice(KA); await ready(voided.id); await owner('select void_document($1, $2)', [voided.id, 'Customer cancelled']);
  const ghost = '11111111-1111-1111-1111-111111111111';
  const c0 = (await q('select count(*)::int as n from share_links'))[0].n; const a0 = (await q('select count(*)::int as n from audit_log'))[0].n;
  for (const [fn, id, re] of [[staff, invA.id, /CAPABILITY_DENIED/], [who(NOBODY), invA.id, /CAPABILITY_DENIED/], [sharer, invA.id, /DOCUMENT_NOT_FOUND/],    // cannot read the Owner's invoice
    [sharer, ghost, /DOCUMENT_NOT_FOUND/], [owner, draft, /DOCUMENT_NOT_SHAREABLE/], [owner, voided.id, /DOCUMENT_NOT_SHAREABLE/], [owner, noPdf.id, /PDF_NOT_READY/]]) {
    await assert.rejects(() => link(fn, id), re, String(re));
  }
  await assert.rejects(() => link(owner, invA.id, new Date(Date.now() - 1000).toISOString()), /EXPIRY_INVALID/);
  await assert.rejects(() => anon('select create_share_link($1, null)', [invA.id]), /permission denied/);
  await setSub(new Date(Date.now() - 30 * 864e5).toISOString());
  await assert.rejects(() => link(owner, invA.id), /ACCESS_/);
  await setSub('2099-01-01T00:00:00Z');
  assert.equal((await q('select count(*)::int as n from share_links'))[0].n, c0);
  assert.equal((await q('select count(*)::int as n from audit_log'))[0].n, a0);

  const exp = new Date(Date.now() + 7 * 864e5).toISOString();
  const r = await link(owner, invA.id, exp);
  assert.match(r.token, /^[0-9a-f]{64}$/);
  const r2 = await link(owner, invA.id);
  assert.notEqual(r.token, r2.token);
  const row = (await q('select * from share_links where id = $1', [r.link_id]))[0];
  assert.equal(row.token_hash, sha(r.token));                                                         // only the hash is stored
  assert.deepEqual([row.document_id, row.created_by, row.revoked_at, row.expires_at.toISOString()], [invA.id, OWNER, null, exp]);
  // The plaintext token is nowhere in the database: not in any link row, view, failure, or audit entry.
  const dump = JSON.stringify([await q('select * from share_links'), await q('select * from audit_log')]);
  assert.equal(dump.includes(r.token), false);
  assert.equal(dump.includes(r2.token), false);
  const au = (await q("select * from audit_log where action = 'SHARE_LINK_CREATED' and subject = $1", [r.link_id]))[0];
  assert.deepEqual([au.actor, au.after.document_number], [OWNER, invA.number]);
  // A holder of documents.share links only what they can read.
  const own = await link(sharer, invS.id);
  assert.match(own.token, /^[0-9a-f]{64}$/);
  // Both halves of the token are random: 20 fresh tokens never repeat in either half, and hex digits are well spread.
  const toks = []; for (let i = 0; i < 20; i++) toks.push((await link(owner, invA.id)).token);
  assert.equal(new Set(toks.map((x) => x.slice(0, 32))).size, 20);
  assert.equal(new Set(toks.map((x) => x.slice(32))).size, 20);
  assert.ok(new Set(toks.join('')).size === 16);
  // The token hash column is not readable by the API roles.
  await assert.rejects(() => owner('select token_hash from share_links'), /permission denied/);
  await assert.rejects(() => owner('select * from share_links'), /permission denied/);
  assert.equal((await owner('select id, document_id from share_links')).length, 23);
  assert.equal((await sharer('select id from share_links')).length, 1);                                // only their own link
  assert.equal((await staff('select id from share_links')).length, 0);
});

let TOK, TOKB;
await t('H2 page: the document and only that document; bank from the snapshot; PDF path with a 10-minute lifetime; no view counted; every miss looks the same', async () => {
  TOK = (await link(owner, invA.id)).token; TOKB = (await link(owner, invB.id)).token;
  const r = await resolve(TOK);
  assert.equal(r.available, true);
  assert.deepEqual([r.document_type, r.status, r.number], ['invoice', 'issued', invA.number]);
  assert.deepEqual(r.snapshot.bank, { bank_name: 'Example Bank Plc', account_name: 'Hestrum Projects & Services Limited', account_number: '0000000000' });
  assert.equal(r.snapshot.lines.length, 1);
  assert.equal('creator_name' in r.snapshot, false);
  assert.equal('issued_by_name' in r.snapshot, false);
  assert.deepEqual(r.pdf, { storage_path: `pdf/${invA.id}.pdf`, ttl_seconds: 600 });
  assert.equal(r.expires_at, null);
  // Never another customer's data.
  const text = JSON.stringify(r);
  assert.equal(text.includes('Bayo Stores'), false);
  assert.equal(text.includes(invB.number), false);
  assert.equal(JSON.stringify(await resolve(TOKB)).includes('Adaeze'), false);
  assert.equal(await views(), 0);                                                                     // opening the page counts nothing
  // Unknown, malformed and empty tokens: the same generic answer.
  for (const bad of [null, '', 'abc', TOK.toUpperCase(), TOK.slice(1), TOK + '0', `${TOK.slice(0, 63)}z`, '0'.repeat(64), `'; drop table share_links; --`]) {
    assert.deepEqual(await resolve(bad, 'client-miss-' + String(bad).length), GENERIC);
  }
  // Revoked and expired look exactly like unknown.
  const lk = await link(owner, invA.id);
  await owner('select revoke_share_link($1)', [lk.link_id]);
  assert.deepEqual(await resolve(lk.token, 'client-x'), GENERIC);
  const ex = await link(owner, invA.id, new Date(Date.now() + 3600e3).toISOString());
  const later = new Date(Date.now() + 2 * 3600e3).toISOString();
  assert.deepEqual((await sup('select resolve_share_link_core($1, $2, $3::timestamptz) as r', [ex.token, 'client-y', later]))[0].r, GENERIC);
  // A waybill carries no money on its page.
  const wb = (await owner('select save_waybill_draft($1, $2::jsonb) as r', [null, JSON.stringify({ customer_id: KA, delivery_date: addDays(today, 1), lines: [{ description: 'Cement', qty_milli: '10000', unit: 'bags' }] })]))[0].r.id;
  await owner('select issue_waybill($1)', [wb]); await ready(wb);
  const w = await resolve((await link(owner, wb)).token);
  assert.equal(w.document_type, 'waybill');
  assert.equal(/kobo|price|vat|amount|naira|currency|discount|subtotal|balance/i.test(JSON.stringify(w)), false);
});

await t('H3 link previews: business name and document type only, never counted', async () => {
  const p = await preview(TOK);
  assert.deepEqual(p, { available: true, business_name: 'Hestrum Projects & Services Limited', document_type: 'invoice' });
  const text = JSON.stringify(p);
  for (const leak of ['Adaeze', invA.number, 'kobo', 'Example Bank', '0000000000', '1000000']) assert.equal(text.includes(leak), false, leak);
  assert.deepEqual(await preview('f'.repeat(64), 'client-p'), GENERIC);
  assert.equal(await views(), 0);
});

await t('H4 views: only the beacon counts; once per link and client in 30 minutes; the 30-minute boundary; revoked links count nothing', async () => {
  const lk = await link(owner, invA.id);
  const core = (tok, key, iso) => sup('select record_share_view_core($1, $2, $3::timestamptz) as r', [tok, key, iso]).then((r) => r[0].r);
  const t0 = new Date(Date.now()); const at = (sec) => new Date(t0.getTime() + sec * 1000).toISOString();
  assert.deepEqual(await core(lk.token, 'phone-1', at(0)), { available: true, counted: true });
  assert.deepEqual(await core(lk.token, 'phone-1', at(1)), { available: true, counted: false });
  assert.deepEqual(await core(lk.token, 'phone-1', at(29 * 60 + 59)), { available: true, counted: false });
  assert.deepEqual(await core(lk.token, 'phone-1', at(30 * 60)), { available: true, counted: true });             // exactly 30 minutes: counts again
  assert.deepEqual(await core(lk.token, 'phone-2', at(5)), { available: true, counted: true });                   // another person counts
  assert.deepEqual(await core(lk.token, 'phone-1', at(30 * 60 + 10)), { available: true, counted: false });
  const row = (await owner('select list_share_links($1) as r', [invA.id]))[0].r.find((x) => x.link_id === lk.link_id);
  assert.equal(row.view_count, 3);
  assert.equal(new Date(row.last_viewed_at).getTime(), t0.getTime() + 30 * 60 * 1000);
  // A page open, a preview and an unknown beacon add nothing.
  const n = await views();
  await resolve(lk.token, 'phone-3'); await preview(lk.token, 'phone-3'); await view('e'.repeat(64), 'phone-3');
  assert.equal(await views(), n);
  // The public wrapper counts through the real clock.
  assert.deepEqual(await view(lk.token, 'phone-9'), { available: true, counted: true });
  assert.deepEqual(await view(lk.token, 'phone-9'), { available: true, counted: false });
  await owner('select revoke_share_link($1)', [lk.link_id]);
  assert.deepEqual(await view(lk.token, 'phone-8'), GENERIC);
  assert.equal(await views(), n + 1);
  await assert.rejects(() => db.exec('update share_views set viewed_at = now()'), /INSERT_ONLY_TABLE/);
  await assert.rejects(() => db.exec('delete from share_views'), /INSERT_ONLY_TABLE/);
  await assert.rejects(() => svc('select record_share_view($1, null)', [lk.token]), /CLIENT_KEY_REQUIRED/);
  await assert.rejects(() => svc('select record_share_view($1, $2)', [lk.token, 'x'.repeat(101)]), /CLIENT_KEY_REQUIRED/);
});

await t('H5 expiry and revoke: exact expiry second, Owner or creator revokes, frozen afterwards, audited', async () => {
  const exp = new Date(Date.now() + 3600e3);
  const lk = await link(owner, invA.id, exp.toISOString());
  const core = (iso) => sup('select resolve_share_link_core($1, $2, $3::timestamptz) as r', [lk.token, 'client-e', iso]).then((r) => r[0].r);
  assert.equal((await core(new Date(exp.getTime() - 1000).toISOString())).available, true);
  assert.equal((await core(new Date(exp.getTime() - 1).toISOString())).available, true);
  assert.deepEqual(await core(exp.toISOString()), GENERIC);                                                  // at the expiry second it is gone
  const mine = await link(sharer, invS.id);
  await assert.rejects(() => sharer2('select revoke_share_link($1)', [mine.link_id]), /LINK_NOT_FOUND/);
  await assert.rejects(() => staff('select revoke_share_link($1)', [mine.link_id]), /LINK_NOT_FOUND/);
  await assert.rejects(() => owner('select revoke_share_link($1)', ['11111111-1111-1111-1111-111111111111']), /LINK_NOT_FOUND/);
  await assert.rejects(() => anon('select revoke_share_link($1)', [mine.link_id]), /permission denied/);
  await sharer('select revoke_share_link($1)', [mine.link_id]);
  const row = (await q('select * from share_links where id = $1', [mine.link_id]))[0];
  assert.deepEqual([row.revoked_by, row.revoked_at !== null], [SHARER, true]);
  await assert.rejects(() => owner('select revoke_share_link($1)', [mine.link_id]), /LINK_ALREADY_REVOKED/);
  assert.deepEqual(await resolve(mine.token, 'client-r'), GENERIC);
  assert.equal((await q("select count(*)::int as n from audit_log where action = 'SHARE_LINK_REVOKED' and subject = $1", [mine.link_id]))[0].n, 1);
  const own = await link(owner, invA.id); await owner('select revoke_share_link($1)', [own.link_id]);          // the Owner can revoke anyone's
  const theirs = await link(sharer, invS.id); await owner('select revoke_share_link($1)', [theirs.link_id]);
  assert.deepEqual(await resolve(theirs.token, 'client-r'), GENERIC);
  await setSub(new Date(Date.now() - 30 * 864e5).toISOString());
  const live = await q("select id from share_links where revoked_at is null limit 1");
  await assert.rejects(() => owner('select revoke_share_link($1)', [live[0].id]), /ACCESS_/);
  await setSub('2099-01-01T00:00:00Z');
  // Links never change except the one-time revoke.
  await assert.rejects(() => db.exec(`update share_links set expires_at = now() + interval '1 year' where id = '${live[0].id}'`), /INSERT_ONLY_TABLE/);
  await assert.rejects(() => db.exec(`update share_links set document_id = '${invB.id}' where id = '${live[0].id}'`), /INSERT_ONLY_TABLE/);
  await assert.rejects(() => db.exec(`update share_links set revoked_at = null, revoked_by = null where id = '${mine.link_id}'`), /INSERT_ONLY_TABLE/);
  await assert.rejects(() => db.exec(`delete from share_links where id = '${live[0].id}'`), /INSERT_ONLY_TABLE/);
  await assert.rejects(() => db.exec('truncate share_links'), /INSERT_ONLY_TABLE|cannot truncate/);
});

await t('H6 guessing is throttled per client: 10 misses a minute, then nothing is answered (even a valid token); others unaffected; log holds an 8-character prefix only', async () => {
  const key = 'attacker-1';
  const f0 = (await q('select count(*)::int as n from share_link_failures'))[0].n;
  for (let i = 0; i < 10; i++) assert.deepEqual(await resolve(String(i).repeat(64).slice(0, 64), key), GENERIC);
  assert.equal((await q('select count(*)::int as n from share_link_failures'))[0].n, f0 + 10);
  assert.deepEqual(await resolve(TOK, key), { available: false, rate_limited: true });                       // even the right token
  assert.deepEqual(await preview(TOK, key), { available: false, rate_limited: true });
  assert.deepEqual(await view(TOK, key), { available: false, rate_limited: true });
  assert.equal((await q('select count(*)::int as n from share_link_failures'))[0].n, f0 + 10);              // throttled calls add no more rows
  assert.equal((await resolve(TOK, 'honest-customer')).available, true);                                      // other clients are fine
  const last = (await q('select * from share_link_failures order by id desc limit 1'))[0];
  assert.equal(last.token_prefix, sha('9'.repeat(64)).slice(0, 8));
  assert.equal(last.token_prefix.length, 8);
  assert.equal((await q('select * from share_link_failures')).some((x) => Object.values(x).some((v) => String(v).includes('9'.repeat(64)))), false);
  // The window is one minute.
  const core = (iso) => sup('select resolve_share_link_core($1, $2, $3::timestamptz) as r', [TOK, key, iso]).then((r) => r[0].r);
  const now = Date.now();
  assert.deepEqual(await core(new Date(now + 59 * 1000).toISOString()), { available: false, rate_limited: true });
  assert.equal((await core(new Date(now + 61 * 1000).toISOString())).available, true);
  // Housekeeping removes old failures only.
  const keep = (await q('select count(*)::int as n from share_link_failures'))[0].n;
  assert.equal((await sup("select prune_share_failures(interval '1 hour') as n"))[0].n, 0);                        // nothing is that old
  assert.equal((await q('select count(*)::int as n from share_link_failures'))[0].n, keep);
  assert.equal((await sup("select prune_share_failures(interval '-3 hours') as n"))[0].n, keep);                  // a window reaching past the test's future-dated rows
  assert.equal((await q('select count(*)::int as n from share_link_failures'))[0].n, 0);
});

await t('H7 privileges: three entry points for the server side only, no caller-supplied clock, no direct reads for anyone', async () => {
  for (const sql of ['select * from share_links', 'select * from share_views', 'select * from share_link_failures', 'select * from document_pdfs',
    'insert into share_links(document_id, token_hash, created_by) values (gen_random_uuid(), repeat($$a$$, 64), gen_random_uuid())',
    'insert into document_pdfs(document_id, storage_path, page_count) values (gen_random_uuid(), $$x$$, 1)', 'insert into share_views(link_id, client_key) values (gen_random_uuid(), $$x$$)']) {
    await assert.rejects(() => anon(sql), /permission denied/, sql);
    await assert.rejects(() => owner(sql), /permission denied/, sql);
  }
  for (const [sql, p] of [['select resolve_share_link_core($1, $2, now())', [TOK, 'k']], ['select record_share_view_core($1, $2, now())', [TOK, 'k']],
    ['select share_preview_core($1, $2, now())', [TOK, 'k']], ['select share_lookup($1, now())', [TOK]], ['select share_throttled($1, now())', ['k']],
    ['select share_note_failure($1, $2, now())', ['k', 'h']], ["select prune_share_failures(interval '1 day')", []]]) {
    await assert.rejects(() => anon(sql, p), /permission denied/, sql);
    await assert.rejects(() => owner(sql, p), /permission denied/, sql);
  }
  // The public functions take no time argument: a third argument does not resolve.
  for (const sql of ['select resolve_share_link($1, $2, now())', 'select record_share_view($1, $2, now())', 'select share_preview($1, $2, now())']) {
    await assert.rejects(() => svc(sql, [TOK, 'k']), /does not exist|function .* unique/i, sql);
  }
  assert.equal((await svc('select resolve_share_link($1, $2) as r', [TOK, 'k-ok']))[0].r.available, true);
  // Visitors and signed-in people cannot call the three entry points at all: the client key is worked out by the server, never supplied by a caller.
  for (const fn of [anon, owner, staff]) {
    for (const sql of ['select resolve_share_link($1, $2)', 'select record_share_view($1, $2)', 'select share_preview($1, $2)']) await assert.rejects(() => fn(sql, [TOK, 'k-new']), /permission denied/, sql);
  }
  // The server side cannot reach the staff functions or the tables either.
  for (const sql of ['select list_share_links($1)', 'select revoke_share_link($1)', 'select create_share_link($1, null)']) await assert.rejects(() => svc(sql, [invA.id]), /permission denied/, sql);
  for (const sql of ['select * from share_links', 'select * from share_views', 'select * from documents']) await assert.rejects(() => svc(sql), /permission denied/, sql);
  // The staff side is closed to anonymous callers.
  for (const sql of ['select list_share_links($1)', 'select revoke_share_link($1)', 'select create_share_link($1, null)']) await assert.rejects(() => anon(sql, [invA.id]), /permission denied/, sql);
  // PDFs and readiness are immutable.
  await assert.rejects(() => db.exec(`update document_pdfs set storage_path = 'x' where document_id = '${invA.id}'`), /INSERT_ONLY_TABLE/);
  await assert.rejects(() => db.exec(`delete from document_pdfs where document_id = '${invA.id}'`), /INSERT_ONLY_TABLE/);
});

await t('H8 a voided or cancelled document: the old link shows the status and offers no PDF; a delivered waybill is still shareable', async () => {
  const inv = await mkInvoice(KA); await ready(inv.id);
  const lk = await link(owner, inv.id);
  assert.notEqual((await resolve(lk.token, 'c-8')).pdf, null);
  await owner('select void_document($1, $2)', [inv.id, 'Issued in error']);
  const r = await resolve(lk.token, 'c-8');
  assert.deepEqual([r.available, r.status, r.pdf], [true, 'void', null]);                                    // the customer is told it is void; no PDF to pay from
  await assert.rejects(() => link(owner, inv.id), /DOCUMENT_NOT_SHAREABLE/);
  const wb = (await owner('select save_waybill_draft($1, $2::jsonb) as r', [null, JSON.stringify({ customer_id: KA, delivery_date: addDays(today, 1), lines: [{ description: 'Sand', qty_milli: '1000', unit: 'trips' }] })]))[0].r.id;
  await owner('select issue_waybill($1)', [wb]); await ready(wb);
  const wl = await link(owner, wb);
  await owner('select mark_waybill_delivered($1, $2, null, now())', [wb, 'Receiver']);
  const d = await resolve(wl.token, 'c-8');
  assert.deepEqual([d.status, d.pdf !== null], ['delivered', true]);
  assert.deepEqual((await link(owner, wb)).expires_at, null);                                                // delivered waybills can still get links
  const wb2 = (await owner('select save_waybill_draft($1, $2::jsonb) as r', [null, JSON.stringify({ customer_id: KA, delivery_date: addDays(today, 1), lines: [{ description: 'Sand', qty_milli: '1000', unit: 'trips' }] })]))[0].r.id;
  await owner('select issue_waybill($1)', [wb2]); await ready(wb2);
  const l2 = await link(owner, wb2);
  await owner('select cancel_waybill($1, $2)', [wb2, 'Customer cancelled']);
  const c = await resolve(l2.token, 'c-8');
  assert.deepEqual([c.status, c.pdf], ['cancelled', null]);
  await assert.rejects(() => link(owner, wb2), /DOCUMENT_NOT_SHAREABLE/);
});

await t('H9 listing: Owner sees all links, a creator sees their own; no token anywhere; states and counts', async () => {
  await link(owner, invA.id, new Date(Date.now() + 1500).toISOString());                                    // lets this one lapse in real time
  await new Promise((r) => setTimeout(r, 1800));
  const all = (await owner('select list_share_links($1) as r', [invA.id]))[0].r;
  assert.ok(all.length >= 5);
  assert.deepEqual([...new Set(all.map((x) => x.state))].sort(), ['active', 'expired', 'revoked']);
  assert.equal(JSON.stringify(all).includes(TOK), false);
  assert.equal(all.every((x) => !('token' in x) && !('token_hash' in x)), true);
  const mine = (await sharer('select list_share_links($1) as r', [invS.id]))[0].r;
  assert.equal(mine.length, 3);
  assert.equal((await sharer2('select list_share_links($1) as r', [invS.id]).catch((e) => String(e.message).includes('DOCUMENT_NOT_FOUND') ? 'denied' : e.message)), 'denied');
  await assert.rejects(() => staff('select list_share_links($1)', [invA.id]), /CAPABILITY_DENIED/);
  await assert.rejects(() => owner('select list_share_links($1)', ['11111111-1111-1111-1111-111111111111']), /DOCUMENT_NOT_FOUND/);
  assert.equal((await q('select verify_snapshot_chain() as ok'))[0].ok, true);                                  // sharing never touches an issued document
});

console.log(`\n${passed} sharing test groups passed`);
assert.equal(passed, 9);
await db.close();
