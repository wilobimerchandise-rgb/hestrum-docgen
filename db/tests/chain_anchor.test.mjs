// Weekly log integrity check and anchor (Playbook 10.3: prevent, detect, anchor; Appendix B hash chains). Expected values are literals or are computed here
// in JavaScript from rows read back from the database; the SQL under test is never asked what the answer should be.
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';

const OWNER = '00000000-0000-0000-0000-0000000000a1';
const STAFF = '00000000-0000-0000-0000-0000000000a2';
const ACCT = '00000000-0000-0000-0000-0000000000a7';
const DEV = '00000000-0000-0000-0000-0000000000a5';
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
  insert into auth.users(id) values ('${OWNER}'), ('${STAFF}'), ('${ACCT}'), ('${DEV}');
`);
for (const f of fs.readdirSync(new URL('../migrations/', import.meta.url)).sort()) {
  await db.exec(fs.readFileSync(new URL(`../migrations/${f}`, import.meta.url), 'utf8'));
}
await db.exec(`
  insert into commercial_config(trial_days, grace_days, reminder_days, price_notice_days) values (14, 7, '{30,7,1}', 30);
  insert into plan_prices(effective_from, annual_fee_kobo) values ('2000-01-01', 100000000);
  insert into platform_admins(user_id) values ('${DEV}');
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
const dev = who(DEV);
const worker = (role) => (sql, params) => as(NOBODY, role, () => q(sql, params));
const ew = worker('email_worker'); const shipper = worker('log_shipper'); const anonQ = worker('anon');
const sha = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
const ZERO = '0'.repeat(64);
const W0 = '2026-11-30T10:00:00Z'; const W1 = '2026-12-07T10:00:00Z'; const W2 = '2026-12-14T10:00:00Z'; const W3 = '2026-12-21T10:00:00Z';   // all Mondays in Lagos
const run = async (iso) => (await q('select run_weekly_chain_check_core($1::timestamptz) as r', [iso]))[0].r;
const n = async (sql, params) => (await q(sql, params))[0].n;
// Everything a tamper test does is undone afterwards. session_replication_role = replica switches off every trigger, foreign keys included: what a
// database superuser can do (the playbook's stated residual risk), and exactly what the weekly check has to notice.
const sandbox = async (fn) => { await db.exec('begin'); try { return await fn(); } finally { await db.exec('rollback'); } };
const bypass = () => db.exec('set local session_replication_role = replica');
const normal = () => db.exec('set local session_replication_role = origin');

// The two chains, recomputed here from rows read back, with the formulas of the playbook (Appendix B and 7).
const snapshotRows = () => q('select chain_seq::int as seq, id, prev_hash, snapshot_hash, snapshot::text as snap from documents where chain_seq is not null order by chain_seq');
const maintRows = () => q('select id::int as id, actor::text as actor, action, reason, ticket, before::text as b, after::text as a, prev_hash, row_hash, created_at::text as ts from maintenance_log order by id');
const maintHash = (prev, r) => sha(`${prev}|${r.actor}|${r.action}|${r.reason}|${r.ticket}|${r.b ?? ''}|${r.a ?? ''}|${r.ts}`);
const snapshotChainOk = async () => { let prev = ZERO; for (const r of await snapshotRows()) { if (r.prev_hash !== prev || r.snapshot_hash !== sha(`${prev}|${r.snap}`)) return false; prev = r.snapshot_hash; } return true; };
const maintChainOk = async () => { let prev = ZERO; for (const r of await maintRows()) { if (r.prev_hash !== prev || r.row_hash !== maintHash(prev, r)) return false; prev = r.row_hash; } return true; };
const issueInvoice = async (name, kobo) => {
  const cust = (await owner('select create_customer($1, $2, null, null) as id', [name, `${name} Road, Port Harcourt`]))[0].id;
  const doc = (await owner('select save_draft(null, $1::jsonb) as r', [JSON.stringify({ doc_type: 'invoice', customer_id: cust, payment_terms_days: 14, lines: [{ description: 'Job', qty_milli: '1000', unit_kobo: String(kobo) }] })]))[0].r.id;
  await owner('select approve_and_issue($1)', [doc]);
  return doc;
};
const maintain = async (tag) => { await dev('select pause_access($1, $2, $3)', ['ABUSE', `pause ${tag}`, `T-${tag}`]); await dev('select unpause_access($1, $2)', [`resume ${tag}`, `T-${tag}b`]); };
const anchors = (week) => q("select recipient, subject, body, kind, dedupe_key from email_outbox where kind = 'CHAIN_ANCHOR' and dedupe_key like $1 order by recipient", [`ANCHOR:${week}:%`]);

await t('A1 an empty system passes: zero counts, zero heads, one anchor email to each of the Owner and the independent mailbox, no alert', async () => {
  assert.equal(await n('select count(*)::int as n from documents where chain_seq is not null'), 0);
  assert.equal(await n('select count(*)::int as n from maintenance_log'), 0);
  const auditNow = await n('select count(*)::int as n from audit_log');
  assert.ok(auditNow > 0, 'role assignments were audited');
  const r = await run(W0);
  assert.deepEqual([r.week_start, r.already_done, r.ok, r.problems], ['2026-11-30', false, true, []]);
  const c = (await q('select * from chain_checks'))[0];
  assert.deepEqual([Number(c.snapshot_count), c.snapshot_last_seq, c.snapshot_head], [0, null, ZERO]);
  assert.deepEqual([Number(c.maintenance_count), c.maintenance_last_id, c.maintenance_head, c.ok], [0, null, ZERO, true]);
  assert.equal(Number(c.audit_count), auditNow);
  assert.equal(c.audit_last_id === null, false);
  const mails = await anchors('2026-11-30');
  assert.deepEqual(mails.map((m) => m.recipient), ['anchor_mailbox', 'owner']);
  assert.equal(mails[0].subject, mails[1].subject); assert.equal(mails[0].body, mails[1].body);
  assert.equal(mails[0].subject, 'Hestrum DocGen weekly records anchor: all checks passed (week of 30 Nov 2026)');
  assert.match(mails[0].body, /Result: All checks passed\./);
  assert.match(mails[0].body, /Issued documents: 0\n {2}latest hash: 0{64}\n/);
  assert.match(mails[0].body, new RegExp(`Audit log: ${auditNow} entries \\(last entry ${c.audit_last_id}\\)`));
  assert.equal(await n("select count(*)::int as n from owner_alerts where kind = 'CHAIN_MISMATCH'"), 0);
});

await t('A2 once per Lagos week: a second run changes and sends nothing; Sunday 23:59 and Monday 00:00 in Lagos are different weeks', async () => {
  await sandbox(async () => {
    const again = await run('2026-12-03T08:00:00Z');                       // 3 Dec is in the same week as 30 Nov
    assert.deepEqual([again.week_start, again.already_done], ['2026-11-30', true]);
    assert.equal(await n('select count(*)::int as n from chain_checks'), 1);
    assert.equal(await n("select count(*)::int as n from email_outbox where kind = 'CHAIN_ANCHOR'"), 2);
    const sun = await run('2026-12-06T22:59:59Z');                          // Sunday 23:59:59 in Lagos (UTC+1): still the week of 30 Nov
    assert.deepEqual([sun.week_start, sun.already_done], ['2026-11-30', true]);
    const mon = await run('2026-12-06T23:00:00Z');                          // Monday 00:00:00 in Lagos
    assert.deepEqual([mon.week_start, mon.already_done], ['2026-12-07', false]);
    assert.equal(await n('select count(*)::int as n from chain_checks'), 2);
    assert.equal(await n("select count(*)::int as n from email_outbox where kind = 'CHAIN_ANCHOR'"), 4);
  });
  assert.equal(await n('select count(*)::int as n from chain_checks'), 1);   // the sandbox left no trace
});

let FIRST_DOCS = [];
await t('A3 with real records: counts, last numbers and the latest hashes in the anchor are exactly the database state, and recompute from the rows', async () => {
  FIRST_DOCS = [await issueInvoice('Anchor One Ltd', 5000000), await issueInvoice('Anchor Two Ltd', 7500000), await issueInvoice('Anchor Three Ltd', 125000)];
  await maintain('1'); await maintain('2');
  const snaps = await snapshotRows(); const maints = await maintRows();
  assert.equal(snaps.length, 3); assert.equal(maints.length, 4);
  assert.equal(await snapshotChainOk(), true); assert.equal(await maintChainOk(), true);          // chains verified here in JavaScript
  const r = await run(W1);
  assert.deepEqual([r.week_start, r.ok, r.problems, r.snapshot_count, r.maintenance_count], ['2026-12-07', true, [], 3, 4]);
  const c = (await q("select * from chain_checks where week_start = '2026-12-07'"))[0];
  const auditNow = await n('select count(*)::int as n from audit_log');
  assert.deepEqual([c.snapshot_head, Number(c.snapshot_last_seq), c.maintenance_head, Number(c.maintenance_last_id), Number(c.audit_count), Number(c.audit_last_id)],
    [snaps.at(-1).snapshot_hash, snaps.at(-1).seq, maints.at(-1).row_hash, maints.at(-1).id, auditNow, (await q('select max(id)::int as m from audit_log'))[0].m]);
  const mails = await anchors('2026-12-07');
  assert.deepEqual(mails.map((m) => m.recipient), ['anchor_mailbox', 'owner']);
  assert.equal(mails[0].body, mails[1].body);
  const body = mails[0].body;
  assert.ok(body.includes(`Issued documents: 3 (last chain number ${snaps.at(-1).seq})\n  latest hash: ${snaps.at(-1).snapshot_hash}\n`));
  assert.ok(body.includes(`Developer maintenance log: 4 entries (last entry ${maints.at(-1).id})\n  latest hash: ${maints.at(-1).row_hash}\n`));
  assert.ok(body.includes(`Audit log: ${auditNow} entries (last entry ${c.audit_last_id})`));
  assert.ok(body.includes('Checked on ') && body.includes('week starting Monday 07 Dec 2026'));
  assert.equal(mails[0].subject, 'Hestrum DocGen weekly records anchor: all checks passed (week of 07 Dec 2026)');
  assert.equal(await n("select count(*)::int as n from owner_alerts where kind = 'CHAIN_MISMATCH'"), 0);
  assert.ok(!/@/.test(body), 'no address in the message');
});

await t('A4 legitimate growth is not a problem: new invoices, maintenance entries and audit rows after the last anchor pass', async () => {
  await sandbox(async () => {
    await issueInvoice('Growth Ltd', 100000); await maintain('3');
    const r = await run(W2);
    assert.deepEqual([r.ok, r.problems, r.snapshot_count, r.maintenance_count], [true, [], 4, 6]);
  });
});

await t('A5 Appendix B last test: an edited record is detected, alerted in the app and by email, and the anchor says so (every week it stays wrong)', async () => {
  // (a) the first maintenance entry is edited after the fact
  await sandbox(async () => {
    await bypass();
    const first = (await maintRows())[0];
    await q('update maintenance_log set reason = $1 where id = $2', ['edited later', first.id]);
    await normal();
    assert.equal(await maintChainOk(), false);                                                 // JavaScript agrees with the database
    const r = await run(W2);
    assert.deepEqual([r.ok, r.problems], [false, ['MAINTENANCE_CHAIN']]);
    const alerts = await q("select payload from owner_alerts where kind = 'CHAIN_MISMATCH'");
    assert.deepEqual(alerts.map((a) => a.payload), [{ week_start: '2026-12-14', problems: ['MAINTENANCE_CHAIN'] }]);
    const mails = await anchors('2026-12-14');
    assert.equal(mails[0].subject, 'Hestrum DocGen weekly records anchor: PROBLEM FOUND (week of 14 Dec 2026)');
    assert.match(mails[0].body, /Result: PROBLEM FOUND: the Developer maintenance log does not add up\./);
    // the alert becomes the ordinary Owner alert email
    assert.equal((await ew('select queue_owner_alert_emails() as n'))[0].n, 1);
    const alertMail = (await q("select subject, body, recipient from email_outbox where kind = 'OWNER_ALERT' and subject like '%weekly records check%'"))[0];
    assert.equal(alertMail.recipient, 'owner');
    assert.match(alertMail.body, /week starting 2026-12-14/); assert.match(alertMail.body, /the Developer maintenance log does not add up/);
    assert.match(alertMail.body, /Do not let anyone repair the records before you have seen it\./);
    // still wrong the next week: another anchor, another alert
    const r3 = await run(W3);
    assert.deepEqual([r3.ok, r3.problems], [false, ['MAINTENANCE_CHAIN']]);
    assert.equal(await n("select count(*)::int as n from owner_alerts where kind = 'CHAIN_MISMATCH'"), 2);
    // and the Owner sees both in the app
    const seen = (await owner('select list_owner_alerts(false, 50) as r'))[0].r;
    assert.equal(JSON.stringify(seen).split('CHAIN_MISMATCH').length - 1 >= 2, true);
  });
  // (b) an issued snapshot is edited
  await sandbox(async () => {
    await bypass();
    const first = (await snapshotRows())[0];
    await q("update documents set snapshot = jsonb_set(snapshot, '{totals,total}', '\"1\"') where id = $1", [first.id]);
    await normal();
    assert.equal(await snapshotChainOk(), false);
    const r = await run(W2);
    assert.deepEqual([r.ok, r.problems], [false, ['SNAPSHOT_CHAIN']]);
    assert.match((await anchors('2026-12-14'))[0].body, /the chain of issued documents does not add up/);
  });
  // (c) a middle audit entry is removed
  await sandbox(async () => {
    await bypass();
    const ids = (await q('select id::int as id from audit_log order by id')).map((x) => x.id);
    await q('delete from audit_log where id = $1', [ids[Math.floor(ids.length / 2)]]);
    await normal();
    const r = await run(W2);
    assert.deepEqual([r.ok, r.problems], [false, ['AUDIT_CONTINUITY']]);
  });
});

await t('A6 a chain alone cannot show that the NEWEST row was deleted; last week\'s anchor does', async () => {
  const prev = (await q("select * from chain_checks where week_start = '2026-12-07'"))[0];
  // newest maintenance entry removed: the remaining chain is perfectly valid
  await sandbox(async () => {
    await bypass();
    await q('delete from maintenance_log where id = $1', [prev.maintenance_last_id]);
    await normal();
    assert.equal(await maintChainOk(), true);
    assert.equal((await q('select verify_maintenance_chain() as ok'))[0].ok, true);
    const r = await run(W2);
    assert.deepEqual([r.ok, r.problems], [false, ['MAINTENANCE_CONTINUITY']]);
  });
  // newest issued document removed
  await sandbox(async () => {
    await bypass();
    await q('delete from documents where chain_seq = $1', [prev.snapshot_last_seq]);
    await normal();
    assert.equal(await snapshotChainOk(), true);
    assert.equal((await q('select verify_snapshot_chain() as ok'))[0].ok, true);
    const r = await run(W2);
    assert.deepEqual([r.ok, r.problems], [false, ['SNAPSHOT_CONTINUITY']]);
  });
  // newest audit entry (as of the anchor) removed
  await sandbox(async () => {
    await bypass();
    await q('delete from audit_log where id = $1', [prev.audit_last_id]);
    await normal();
    const r = await run(W2);
    assert.deepEqual([r.ok, r.problems], [false, ['AUDIT_CONTINUITY']]);
  });
  // an entry that was only ADDED after the anchor is not part of it: removing it again is not a problem
  await sandbox(async () => {
    await maintain('9');
    await bypass();
    await q('delete from maintenance_log where id = (select max(id) from maintenance_log)');
    await normal();
    const r = await run(W2);
    assert.deepEqual([r.ok, r.problems], [true, []]);
  });
});

await t('A7 an attacker who recomputes a whole chain so that it verifies is still caught by the anchor', async () => {
  await sandbox(async () => {
    await bypass();
    const rows = await maintRows();
    await q('update maintenance_log set reason = $1 where id = $2', ['rewritten history', rows[0].id]);
    let prev = ZERO;                                                                          // recompute every hash from the first row on
    for (const r of await maintRows()) {
      const h = maintHash(prev, r);
      await q('update maintenance_log set prev_hash = $1, row_hash = $2 where id = $3', [prev, h, r.id]);
      prev = h;
    }
    await normal();
    assert.equal(await maintChainOk(), true);
    assert.equal((await q('select verify_maintenance_chain() as ok'))[0].ok, true);           // the chain alone is fooled
    const r = await run(W2);
    assert.deepEqual([r.ok, r.problems], [false, ['MAINTENANCE_CONTINUITY']]);                // the anchor is not
  });
  await sandbox(async () => {
    await bypass();
    const rows = await snapshotRows();
    const forged = rows[0].snap.replace(/"total": "\d+"/, '"total": "1"');
    assert.notEqual(forged, rows[0].snap, 'the snapshot text has a total to change');
    await q('update documents set snapshot = $1::jsonb where id = $2', [forged, rows[0].id]);
    let prev = ZERO;
    for (const r of await snapshotRows()) {
      const h = sha(`${prev}|${r.snap}`);
      await q('update documents set prev_hash = $1, snapshot_hash = $2 where id = $3', [prev, h, r.id]);
      prev = h;
    }
    await normal();
    assert.equal(await snapshotChainOk(), true);
    assert.equal((await q('select verify_snapshot_chain() as ok'))[0].ok, true);
    const r = await run(W2);
    assert.deepEqual([r.ok, r.problems], [false, ['SNAPSHOT_CONTINUITY']]);
  });
});

await t('A8 two problems at once are both reported, in a fixed order', async () => {
  await sandbox(async () => {
    await bypass();
    await q('update maintenance_log set reason = $1 where id = (select min(id) from maintenance_log)', ['x']);
    await q("update documents set snapshot = jsonb_set(snapshot, '{totals,total}', '\"2\"') where chain_seq = (select min(chain_seq) from documents)");
    await q('delete from audit_log where id = (select audit_last_id from chain_checks where week_start = $1)', ['2026-12-07']);
    await normal();
    const r = await run(W2);
    assert.deepEqual(r.problems, ['SNAPSHOT_CHAIN', 'MAINTENANCE_CHAIN', 'AUDIT_CONTINUITY']);
    assert.equal(r.ok, false);
    const alert = (await q("select payload from owner_alerts where kind = 'CHAIN_MISMATCH'"))[0].payload;
    assert.deepEqual(alert.problems, ['SNAPSHOT_CHAIN', 'MAINTENANCE_CHAIN', 'AUDIT_CONTINUITY']);
  });
});

await t('A9 who may run what: only the email worker runs the job; the Owner reads the history; nobody edits it; the check writes nothing else', async () => {
  // the job
  for (const [name, fn] of [['anon', anonQ], ['log_shipper', shipper]]) await assert.rejects(() => fn('select run_weekly_chain_check()'), /permission denied/, name);
  await assert.rejects(() => owner('select run_weekly_chain_check()'), /permission denied/);
  await assert.rejects(() => staff('select run_weekly_chain_check()'), /permission denied/);
  await assert.rejects(() => ew('select run_weekly_chain_check_core(now())'), /permission denied/);
  await assert.rejects(() => ew('select anchor_email_text(c) from chain_checks c'), /permission denied/);
  await sandbox(async () => {
    const before = [await n('select count(*)::int as n from audit_log'), await n('select count(*)::int as n from documents'), await n('select count(*)::int as n from maintenance_log')];
    const r = (await ew('select run_weekly_chain_check() as r'))[0].r;                    // as the worker, with the real clock
    assert.equal(r.ok, true); assert.equal(r.already_done, false);
    assert.deepEqual([await n('select count(*)::int as n from audit_log'), await n('select count(*)::int as n from documents'), await n('select count(*)::int as n from maintenance_log')], before);
    assert.equal((await ew('select run_weekly_chain_check() as r'))[0].r.already_done, true);
  });
  // the table
  for (const [name, fn] of [['owner', owner], ['staff', staff], ['email_worker', ew], ['log_shipper', shipper], ['anon', anonQ]]) {
    await assert.rejects(() => fn('select * from chain_checks'), /permission denied/, name);
  }
  await assert.rejects(() => q("update chain_checks set ok = true"), /INSERT_ONLY_TABLE/);
  await assert.rejects(() => q('delete from chain_checks'), /INSERT_ONLY_TABLE/);
  await assert.rejects(() => q('truncate chain_checks'), /INSERT_ONLY_TABLE/);
  // the Owner's history
  const hist = await owner('select * from list_chain_checks(20)');
  assert.deepEqual(hist.map((h) => [h.week_start.toISOString?.().slice(0, 10) ?? String(h.week_start).slice(0, 10), h.ok, Number(h.snapshot_count), Number(h.maintenance_count)]),
    [['2026-12-07', true, 3, 4], ['2026-11-30', true, 0, 0]]);
  assert.equal(hist[0].snapshot_head.length, 64);
  assert.equal((await owner('select * from list_chain_checks(1)')).length, 1);
  assert.equal((await owner('select * from list_chain_checks(0)')).length, 1);               // clamped, not an error
  assert.equal((await owner('select * from list_chain_checks(null)')).length, 2);
  await assert.rejects(() => staff('select * from list_chain_checks()'), /CAPABILITY_DENIED/);
  await assert.rejects(() => anonQ('select * from list_chain_checks()'), /permission denied/);
  // a subscription that has run out never hides the history
  await setSub(new Date(Date.now() - 60 * 864e5).toISOString());
  assert.equal((await owner('select * from list_chain_checks()')).length, 2);
  await setSub('2099-01-01T00:00:00Z');
});

await t('A10 the independent mailbox gets anchors only; the sender receives both recipients; no address lives in the database', async () => {
  await assert.rejects(() => q("insert into email_outbox (kind, recipient, subject, body, dedupe_key) values ('OWNER_ALERT', 'anchor_mailbox', 's', 'b', 'X1')"), /violates check constraint/);
  await assert.rejects(() => q("insert into email_outbox (kind, recipient, subject, body, dedupe_key) values ('SUBSCRIPTION_REMINDER', 'anchor_mailbox', 's', 'b', 'X2')"), /violates check constraint/);
  await assert.rejects(() => q("insert into email_outbox (kind, recipient, subject, body, dedupe_key) values ('CHAIN_ANCHOR', 'dev@example.com', 's', 'b', 'X3')"), /violates check constraint/);
  await assert.rejects(() => q("insert into email_outbox (kind, recipient, subject, body, dedupe_key) values ('CHAIN_ANCHOR', 'owner', 's', 'b', 'ANCHOR:2026-12-07:owner')"), /duplicate key/);
  const claimed = (await ew('select email_claim_batch(50) as r'))[0].r;
  const anchorMails = claimed.filter((m) => /weekly records anchor/.test(m.subject));
  assert.deepEqual(anchorMails.map((m) => m.recipient).sort(), ['anchor_mailbox', 'anchor_mailbox', 'owner', 'owner']);        // weeks 30 Nov and 7 Dec
  for (const m of claimed) assert.ok(['owner', 'anchor_mailbox'].includes(m.recipient));
  const all = await q("select body from email_outbox where kind = 'CHAIN_ANCHOR'");
  for (const m of all) assert.ok(!/[\w.]+@[\w.]+/.test(m.body), 'no mail address in an anchor');
  // the sender can say it was sent, as for any other mail
  const one = claimed.find((m) => m.recipient === 'anchor_mailbox');
  await ew('select email_mark_sent($1, $2, $3)', [one.id, one.attempt, 'prov-1']);
  assert.equal(await n("select count(*)::int as n from email_outbox where id = $1 and status = 'sent'", [one.id]), 1);
});

await t('A11 shipping logs to the sink: every audit and maintenance row exactly once, in id order, in pages; bad cursors and limits refused; nobody else may', async () => {
  const wantAudit = (await q('select id::int as id from audit_log order by id')).map((x) => x.id);
  const wantMaint = (await q('select id::int as id from maintenance_log order by id')).map((x) => x.id);
  assert.ok(wantAudit.length > 3 && wantMaint.length === 4);
  let a = 0; let m = 0; const gotA = []; const gotM = []; let pages = 0; let more = true;
  while (more) {
    const r = (await shipper('select log_ship_batch($1, $2, 3) as r', [a, m]))[0].r;
    pages++;
    assert.ok(r.audit.length <= 3 && r.maintenance.length <= 3);
    gotA.push(...r.audit.map((x) => x.id)); gotM.push(...r.maintenance.map((x) => x.id));
    assert.equal(r.audit_next, r.audit.length ? r.audit.at(-1).id : a); assert.equal(r.maintenance_next, r.maintenance.length ? r.maintenance.at(-1).id : m);
    a = r.audit_next; m = r.maintenance_next; more = r.more;
    assert.ok(pages < 100);
  }
  assert.deepEqual(gotA, wantAudit); assert.deepEqual(gotM, wantMaint);
  assert.equal(pages, Math.ceil(wantAudit.length / 3) + (wantAudit.length % 3 === 0 ? 1 : 0));         // the last page of a multiple of 3 says more, and the next is empty
  const empty = (await shipper('select log_ship_batch($1, $2, 3) as r', [a, m]))[0].r;
  assert.deepEqual([empty.audit, empty.maintenance, empty.audit_next, empty.maintenance_next, empty.more], [[], [], a, m, false]);
  // a page that is exactly full says "more", and the next page is empty
  const exact = (await shipper('select log_ship_batch(0, 0, $1) as r', [wantAudit.length]))[0].r;
  assert.deepEqual([exact.audit.length, exact.more], [wantAudit.length, true]);
  const after = (await shipper('select log_ship_batch($1, $2, $3) as r', [exact.audit_next, exact.maintenance_next, wantAudit.length]))[0].r;
  assert.deepEqual([after.audit.length, after.maintenance.length, after.more], [0, 0, false]);
  // content: a maintenance row carries its hashes, an audit row its before/after
  const big = (await shipper('select log_ship_batch(0, 0, 1000) as r'))[0].r;
  const dbm = await maintRows();
  assert.deepEqual(big.maintenance.map((x) => [x.id, x.prev_hash, x.row_hash, x.action, x.reason, x.ticket]), dbm.map((x) => [x.id, x.prev_hash, x.row_hash, x.action, x.reason, x.ticket]));
  assert.deepEqual(Object.keys(big.audit[0]).sort(), ['action', 'actor', 'after', 'before', 'created_at', 'id', 'subject']);
  assert.equal(big.more, false);
  // bad input
  for (const [x, y] of [[-1, 0], [0, -1], [null, 0], [0, null]]) await assert.rejects(() => shipper('select log_ship_batch($1, $2, 10)', [x, y]), /CURSOR_INVALID/);
  for (const l of [0, -5, 1001, null]) await assert.rejects(() => shipper('select log_ship_batch(0, 0, $1)', [l]), /LIMIT_INVALID/);
  // who
  for (const [name, fn] of [['owner', owner], ['staff', staff], ['email_worker', ew], ['anon', anonQ]]) await assert.rejects(() => fn('select log_ship_batch(0, 0, 10)'), /permission denied/, name);
  for (const tbl of ['audit_log', 'maintenance_log', 'documents', 'customers']) await assert.rejects(() => shipper(`select * from ${tbl}`), /permission denied/, tbl);
});

await db.close();
console.log(`\n${passed} groups passed`);
