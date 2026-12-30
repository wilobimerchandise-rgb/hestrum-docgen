// Who can run, read or change what, under the permissions hosted Supabase gives by default (migration 0020).
// The database is set up the way Supabase sets it up: execute on every new function, and all rights on every new table and
// sequence, are granted to anon and authenticated BEFORE the migrations run. A migration that forgets a revoke then fails here.
// Expected lists are written out below; they are the intended surface, not read back from the code under test.
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import assert from 'node:assert/strict';

const OWNER = '00000000-0000-0000-0000-0000000000a1';
const STAFF = '00000000-0000-0000-0000-0000000000a2';
const NOBODY = '00000000-0000-0000-0000-000000000099';
const db = new PGlite();
let passed = 0;

const nowSec = () => Math.floor(Date.now() / 1000);
const as = async (uid, role, fn) => {
  const claims = { aal: 'aal2', amr: [{ method: 'totp', timestamp: nowSec() - 10 }] };
  await db.exec(`select set_config('app.uid', '${uid}', false)`);
  await db.exec(`select set_config('request.jwt.claims', '${JSON.stringify(claims)}', false)`);
  await db.exec(`set role ${role}`);
  try { return await fn(); } finally {
    await db.exec('reset role');
    await db.exec(`select set_config('app.uid', '', false)`);
    await db.exec(`select set_config('request.jwt.claims', '', false)`);
  }
};
const q = async (sql, params) => (await db.query(sql, params)).rows;
const t = async (name, fn) => { await fn(); passed++; console.log('ok  -', name); };
const owner = (sql, params) => as(OWNER, 'authenticated', () => q(sql, params));
const staff = (sql, params) => as(STAFF, 'authenticated', () => q(sql, params));
const anon = (sql, params) => as(NOBODY, 'anon', () => q(sql, params));

await db.exec(`
  create schema auth;
  create table auth.users(id uuid primary key);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('app.uid', true), '')::uuid $$;
  create role anon nologin; create role authenticated nologin; create role service_role nologin;
  grant usage on schema auth to anon, authenticated;
  grant execute on function auth.uid() to anon, authenticated;
  -- What hosted Supabase does for everything created in the public schema:
  alter default privileges in schema public grant execute on functions to anon, authenticated;
  alter default privileges in schema public grant all on tables to anon, authenticated;
  alter default privileges in schema public grant all on sequences to anon, authenticated;
  insert into auth.users(id) values ('${OWNER}'), ('${STAFF}');
`);
const migrations = fs.readdirSync(new URL('../migrations/', import.meta.url)).sort();
for (const f of migrations) await db.exec(fs.readFileSync(new URL(`../migrations/${f}`, import.meta.url), 'utf8'));
await db.exec(`
  insert into commercial_config(trial_days, grace_days, reminder_days, price_notice_days) values (14, 7, '{30,7,1}', 30);
  insert into plan_prices(effective_from, annual_fee_kobo) values ('2000-01-01', 100000000);
  insert into profiles(user_id, full_name, role, role_id) values ('${OWNER}', 'Ngozi Eze', 'owner', (select id from roles where is_owner));
  insert into subscription(plan, current_period_end) values ('annual', '2099-01-01T00:00:00Z');
`);
await owner('select assign_role($1, $2, $3)', [STAFF, 'Chinedu Eze', (await q("select id from roles where name = 'Staff'"))[0].id]);

// One row per function in the public schema, with who may run it. Trigger functions cannot be called directly and are set aside.
const fnRows = async () => q(`
  select p.oid::regprocedure::text as fn, p.proname as name, p.prosecdef as definer, p.proargnames as args,
         has_function_privilege('anon', p.oid, 'execute') as anon, has_function_privilege('authenticated', p.oid, 'execute') as auth,
         has_function_privilege('render_worker', p.oid, 'execute') as render_worker, has_function_privilege('sync_service', p.oid, 'execute') as sync_service, has_function_privilege('service_role', p.oid, 'execute') as service_role,
         has_function_privilege('email_worker', p.oid, 'execute') as email_worker, has_function_privilege('log_shipper', p.oid, 'execute') as log_shipper
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public' and p.prorettype <> 'trigger'::regtype and p.prokind = 'f'
  order by 1`);
const names = (rows, key) => rows.filter((r) => r[key]).map((r) => r.fn);

await t('G1 anonymous visitors can run no function at all: every public entry point goes through the server side', async () => {
  const rows = await fnRows();
  assert.ok(rows.length > 100, 'the audit should see every function');
  assert.deepEqual(names(rows, 'anon'), []);
});

await t('G2 signed-in people can run exactly these 110 functions: Owner and Staff actions, reads, Developer-only functions that check for a platform admin, and pure helpers', async () => {
  // Reviewed by hand. Anything not listed (write_audit, role_snapshot, require_fresh_mfa, every worker and _core function) must stay closed.
  // When a migration adds a function that people should be able to call, add it here on purpose; a surprise entry means a forgotten revoke.
  const allowed = [
    "adjust_short_pay(uuid,text)",
    "app_access(timestamp with time zone)",
    "approve_and_issue(uuid)",
    "assign_role(uuid,text,uuid)",
    "can_issue(bigint)",
    "cancel_at_period_end(text,text)",
    "cancel_bank_change(uuid)",
    "cancel_waybill(uuid,text)",
    "check_stamp_name(text)",
    "capability_cap_kobo(text)",
    "collections_summary(date,date)",
    "commit_customer_import(jsonb,text,text)",
    "compute_totals(jsonb,text,bigint,boolean,bigint)",
    "confirm_payment(uuid,jsonb,text)",
    "create_customer(text,text,text,text,text,text)",
    "create_share_link(uuid,timestamp with time zone)",
    "csv_join(text,text[])",
    "csv_text(text)",
    "csv_ts(timestamp with time zone)",
    "customer_overview(uuid)",
    "dashboard_summary()",
    "deactivate_user(uuid)",
    "document_pdf_path(uuid)",
    "document_pdf_status(uuid)",
    "duplicate_waybill(uuid)",
    "export_csv(text)",
    "fresh_mfa(integer)",
    "get_document_detail(uuid)",
    "get_settings()",
    "get_my_session()",
    "get_signature_settings()",
    "get_signature_ticket(uuid)",
    "get_stamp_settings()",
    "has_capability(text)",
    "invoice_payment_status(uuid)",
    "is_full_access()",
    "is_owner()",
    "issue_credit_note(text,uuid,jsonb,text)",
    "issue_waybill(uuid)",
    "list_catalog_items(boolean)",
    "list_chain_checks(integer)",
    "list_devices()",
    "list_customers(text,boolean,integer,integer)",
    "list_documents(text,text,text,uuid,date,date,text,boolean,integer,integer)",
    "list_exports(integer)",
    "list_import_batches(integer)",
    "list_open_invoices(uuid)",
    "list_owner_alerts(boolean,integer)",
    "list_pending_payments(integer,integer)",
    "list_share_links(uuid)",
    "list_sync_attention(integer)",
    "list_waybills(text,text,date,date,uuid,boolean,integer,integer)",
    "log_maintenance(text,text,text,jsonb,jsonb)",
    "mark_alert_read(bigint)",
    "mark_all_alerts_read()",
    "mark_waybill_delivered(uuid,text,text,timestamp with time zone)",
    "money_half_up(numeric,numeric)",
    "money_max_doc_kobo()",
    "money_max_lines()",
    "money_max_qty_milli()",
    "money_parse(text)",
    "pause_access(text,text,text)",
    "prepare_signature_upload()",
    "preview_customer_import(jsonb)",
    "preview_status(bigint)",
    "preview_storage_path(bigint)",
    "receivables_ageing(integer)",
    "record_payment(text,uuid,text,text,date,text,text)",
    "record_wht_credit_note(uuid,text,date)",
    "register_device(text,text)",
    "remove_signature()",
    "renew_subscription(text,bigint,text,text)",
    "request_bank_change(text,text,text)",
    "request_pdf_export()",
    "request_preview(uuid)",
    "request_rerender(uuid)",
    "require_capability(text,bigint,uuid)",
    "require_full_access()",
    "require_platform_admin(text,text)",
    "resolve_sync_intent(uuid,text)",
    "return_document(uuid,text)",
    "return_waybill(uuid,text)",
    "reverse_customer_import(uuid,text)",
    "reverse_payment(uuid,text)",
    "revoke_device(uuid)",
    "revoke_share_link(uuid)",
    "save_branding(jsonb)",
    "save_catalog_item(uuid,jsonb)",
    "save_draft(uuid,jsonb)",
    "save_prefixes(jsonb)",
    "save_role(uuid,text,jsonb)",
    "save_signature(uuid)",
    "save_waybill_draft(uuid,jsonb)",
    "search_customers(text,integer,integer)",
    "set_annual_price(timestamp with time zone,bigint,text,text)",
    "set_catalog_item_archived(uuid,boolean)",
    "set_receipt_stamp_always_paid(boolean)",
    "set_signature_toggles(boolean,boolean)",
    "set_stamp_name(text)",
    "set_short_pay_cap(bigint)",
    "set_vat(boolean,integer)",
    "start_subscription(integer,text,text)",
    "submit_document(uuid)",
    "submit_waybill(uuid)",
    "subscription_banner()",
    "unpause_access(text,text)",
    "update_customer(uuid,text,text,text,text,text,text)",
    "verify_maintenance_chain()",
    "void_document(uuid,text)",
    "waybill_dispatch_status(uuid,uuid)",
  ];
  const rows = await fnRows();
  const open = names(rows, 'auth');
  assert.deepEqual(open.filter((x) => !allowed.includes(x)), [], 'open to signed-in people but not on the list');
  assert.deepEqual(allowed.filter((x) => !open.includes(x)), [], 'on the list but not open');
  assert.equal(open.length, 110);
  for (const closed of ['write_audit', 'role_snapshot', 'require_fresh_mfa']) {
    assert.ok(rows.some((r) => r.name === closed), `${closed} should exist`);
    assert.ok(!rows.some((r) => r.name === closed && (r.auth || r.anon)), `${closed} is open`);
  }
});

await t('G3 each service role can run exactly its own functions, and none of them is open to signed-in people or visitors', async () => {
  const rows = await fnRows();
  const expected = {
    render_worker: ['preview_claim_job()', 'preview_complete(bigint,integer,text,integer)', 'preview_fail(bigint,integer,text)', 'preview_sweep()',
      'render_check_stuck()', 'render_claim_job()', 'render_complete(bigint,integer,text,text,integer,text,text)', 'render_fail(bigint,integer,text)',
      'signature_ticket_cleaned(uuid,text,integer,integer)', 'signature_ticket_rejected(uuid,text)', 'signature_ticket_temp_deleted(uuid)', 'signature_worker_queue()'],
    sync_service: ['sync_apply_intent(uuid,text,text,text,jsonb,timestamp with time zone)', 'sync_device_key(uuid)', 'sync_lease_claims(uuid)', 'sync_note_bad_signature(uuid,text)', 'sync_pull(uuid,text)', 'sync_catalogue(uuid)'],
    service_role: ['record_share_view(text,text)', 'resolve_share_link(text,text)', 'share_preview(text,text)'],      // the share edge function
    email_worker: ['email_claim_batch(integer)', 'email_mark_failed(bigint,integer,text)', 'email_mark_sent(bigint,integer,text)',
      'queue_owner_alert_emails()', 'queue_subscription_reminders()', 'run_weekly_chain_check()'],
    log_shipper: ['log_ship_batch(bigint,bigint,integer)'],
  };
  for (const [role, list] of Object.entries(expected)) {
    assert.deepEqual(names(rows, role).sort(), [...list].sort(), `${role} surface`);
    for (const r of rows.filter((x) => x[role])) {
      assert.equal(r.anon, false, `${r.fn} (${role}) is open to anon`);
      assert.equal(r.auth, false, `${r.fn} (${role}) is open to signed-in people`);
    }
  }
});

await t('G4 internal functions (named _core, or taking a caller-supplied clock p_now) are closed to visitors and signed-in people', async () => {
  const rows = await fnRows();
  const internal = rows.filter((r) => /_core$/.test(r.name) || (r.args ?? []).includes('p_now'));
  assert.ok(internal.length >= 10, 'expected many internal functions');
  // app_access(p_now) is the one deliberate exception: the app reads the access mode to show its banner.
  const open = internal.filter((r) => (r.anon || r.auth) && r.name !== 'app_access').map((r) => r.fn);
  assert.deepEqual(open, []);
  assert.equal(rows.find((r) => r.name === 'app_access').anon, false);
  assert.equal(rows.find((r) => r.name === 'app_access').auth, true);
});

await t('G5 tables and views: visitors have no rights; signed-in people may only select; every table has row-level security', async () => {
  const privs = ['select', 'insert', 'update', 'delete', 'truncate', 'references', 'trigger'];
  const rows = await q(`select c.oid, c.relname, c.relkind, c.relrowsecurity as rls from pg_class c join pg_namespace n on n.oid = c.relnamespace
                        where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm', 'f') order by 1`);
  assert.ok(rows.length >= 35);
  for (const r of rows) {
    for (const p of privs) {
      assert.equal((await q('select has_table_privilege($1, $2::oid, $3) as ok', ['anon', r.oid, p]))[0].ok, false, `anon has ${p} on ${r.relname}`);
      if (p !== 'select') assert.equal((await q('select has_table_privilege($1, $2::oid, $3) as ok', ['authenticated', r.oid, p]))[0].ok, false, `authenticated has ${p} on ${r.relname}`);
    }
    if (r.relkind === 'r' || r.relkind === 'p') assert.equal(r.rls, true, `${r.relname} has no row-level security`);
  }
});

await t('G6 sequences: neither visitors nor signed-in people have any right on them', async () => {
  const rows = await q(`select c.oid, c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'S'`);
  assert.ok(rows.length >= 8);
  for (const r of rows) for (const role of ['anon', 'authenticated']) for (const p of ['usage', 'select', 'update']) {
    assert.equal((await q('select has_sequence_privilege($1, $2::oid, $3) as ok', [role, r.oid, p]))[0].ok, false, `${role} has ${p} on ${r.relname}`);
  }
});

await t('G7 canary: a function, table and sequence added after the last migration start with no access for anon or authenticated', async () => {
  await db.exec(`create function zz_canary_fn() returns int language sql as $$ select 1 $$;
                 create table zz_canary_tbl(id int);
                 create sequence zz_canary_seq;`);
  for (const role of ['anon', 'authenticated']) {
    assert.equal((await q('select has_function_privilege($1, $2::regprocedure, $3) as ok', [role, 'zz_canary_fn()', 'execute']))[0].ok, false);
    for (const p of ['select', 'insert', 'update', 'delete']) assert.equal((await q('select has_table_privilege($1, $2, $3) as ok', [role, 'zz_canary_tbl', p]))[0].ok, false);
    assert.equal((await q('select has_sequence_privilege($1, $2, $3) as ok', [role, 'zz_canary_seq', 'usage']))[0].ok, false);
  }
  await db.exec('drop function zz_canary_fn(); drop table zz_canary_tbl; drop sequence zz_canary_seq;');
});

await t('G8 in practice: the subscription helpers, the fee and the maintenance view behave as intended for each kind of caller', async () => {
  await assert.rejects(() => anon('select * from app_access()'), /permission denied/);
  await assert.rejects(() => anon('select is_full_access()'), /permission denied/);
  await assert.rejects(() => anon('select require_full_access()'), /permission denied/);
  await assert.rejects(() => anon('select current_annual_fee_kobo()'), /permission denied/);
  await assert.rejects(() => staff('select current_annual_fee_kobo()'), /permission denied/);
  await assert.rejects(() => owner('select current_annual_fee_kobo()'), /permission denied/);
  assert.equal((await staff('select mode from app_access()'))[0].mode, 'full');                 // the banner still works for signed-in people
  assert.equal((await owner('select is_full_access() as ok'))[0].ok, true);
  // The maintenance view: the Owner may read it and nothing else; nobody may write to it; visitors cannot even read it.
  assert.ok(Array.isArray(await owner('select * from maintenance_summary')));
  await assert.rejects(() => owner("update maintenance_summary set reason = 'edited'"), /permission denied/);
  await assert.rejects(() => owner('delete from maintenance_summary'), /permission denied/);
  await assert.rejects(() => owner("insert into maintenance_summary(action, reason, ticket) values ('a', 'b', 'c')"), /permission denied/);
  await assert.rejects(() => staff('delete from maintenance_summary'), /permission denied/);
  await assert.rejects(() => anon('select * from maintenance_summary'), /permission denied/);
  // The share-link entry points are closed to visitors: the client key is worked out by the server, never supplied by a caller.
  await assert.rejects(() => anon("select share_preview('not-a-real-token', 'client-1')"), /permission denied/);
  await assert.rejects(() => owner("select resolve_share_link('not-a-real-token', 'client-1')"), /permission denied/);
});

console.log(`\n${passed} grants tests passed`);
