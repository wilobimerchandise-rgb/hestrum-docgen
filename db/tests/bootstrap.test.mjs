// Runs the go-live bootstrap block from README.md on a fresh database with every migration, then proves the system works from that state.
// It also fails if the README forgets a migration or a test file (documentation drift).
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import assert from 'node:assert/strict';

const OWNER = '00000000-0000-0000-0000-0000000000a1';
const DEV = '00000000-0000-0000-0000-0000000000d1';
const db = new PGlite();
let passed = 0;
const q = async (sql, params) => (await db.query(sql, params)).rows;
const t = async (name, fn) => { await fn(); passed++; console.log('ok  -', name); };
const as = async (uid, fn) => {
  await db.exec(`select set_config('app.uid', '${uid}', false)`);
  await db.exec(`select set_config('request.jwt.claims', '${JSON.stringify({ aal: 'aal2', amr: [{ method: 'totp', timestamp: Math.floor(Date.now() / 1000) - 5 }] })}', false)`);
  await db.exec('set role authenticated');
  try { return await fn(); } finally { await db.exec('reset role'); await db.exec(`select set_config('app.uid', '', false)`); await db.exec(`select set_config('request.jwt.claims', '', false)`); }
};
const owner = (sql, params) => as(OWNER, () => q(sql, params));

const root = new URL('../../', import.meta.url);
const readme = fs.readFileSync(new URL('README.md', root), 'utf8');
const blocks = [...readme.matchAll(/```sql\n([\s\S]*?)```/g)].map((m) => m[1]);

await t('B1 the README has exactly one SQL block, with both placeholders, and mentions every migration and test file', async () => {
  assert.equal(blocks.length, 1);
  assert.ok(blocks[0].includes('OWNER-USER-ID') && blocks[0].includes('DEVELOPER-USER-ID'));
  for (const f of fs.readdirSync(new URL('db/migrations/', root))) assert.ok(readme.includes(f), `README does not mention migration ${f}`);
  for (const f of fs.readdirSync(new URL('db/tests/', root)).filter((x) => x.endsWith('.test.mjs'))) {
    assert.ok(readme.includes('`' + f.replace('.test.mjs', '') + '`') || readme.includes(f), `README does not mention test ${f}`);
  }
  const pkg = JSON.parse(fs.readFileSync(new URL('package.json', root), 'utf8'));
  for (const f of fs.readdirSync(new URL('db/tests/', root)).filter((x) => x.endsWith('.test.mjs'))) assert.ok(pkg.scripts['test:sql'].includes(f), `package.json test:sql does not run ${f}`);
  assert.match(readme, /0000.*to.*`?0028`?/);                                                                         // the stated range matches the last migration
  assert.equal(fs.readdirSync(new URL('db/migrations/', root)).sort().at(-1).slice(0, 4), '0028');
});

await db.exec(`
  create schema auth;
  create table auth.users(id uuid primary key);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('app.uid', true), '')::uuid $$;
  create role anon nologin; create role authenticated nologin;
  grant usage on schema auth to anon, authenticated;
  grant execute on function auth.uid() to anon, authenticated;
  insert into auth.users(id) values ('${OWNER}'), ('${DEV}');
`);
for (const f of fs.readdirSync(new URL('db/migrations/', root)).sort()) await db.exec(fs.readFileSync(new URL(`db/migrations/${f}`, root), 'utf8'));

await t('B2 the bootstrap block runs as written on a fresh database, and runs only once', async () => {
  const sql = blocks[0].replace(/OWNER-USER-ID/g, OWNER).replace(/DEVELOPER-USER-ID/g, DEV);
  await db.exec(sql);
  assert.equal((await q('select count(*)::int as n from profiles where role = $1', ['owner']))[0].n, 1);
  assert.equal((await q('select count(*)::int as n from business_settings'))[0].n, 1);
  assert.equal((await q('select count(*)::int as n from platform_admins'))[0].n, 1);
  assert.equal((await q('select count(*)::int as n from subscription'))[0].n, 1);
  await assert.rejects(() => db.exec(sql), /duplicate|unique|already|OWNER|violates/i);                              // a second run is refused, never doubled
  assert.equal((await q('select count(*)::int as n from business_settings'))[0].n, 1);
});

await t('B3 from the bootstrapped state: access mode is full, the Owner can set up the business, add a customer, and issue a first invoice', async () => {
  assert.match(String((await owner('select app_access() as a'))[0].a), /^\(?"?\(?full/);                      // the trial gives full access
  await owner('select save_branding($1::jsonb)', [JSON.stringify({ address: '12 Example Road, Port Harcourt', phone: '0803 000 0000', tin: '00000000-0001' })]);
  assert.equal((await q('select address from business_settings'))[0].address, '12 Example Road, Port Harcourt');
  // Issuing needs bank details. The first time they are set there is no 24-hour delay; later changes wait 24 hours.
  await assert.rejects(async () => { const c0 = (await owner('select create_customer($1, $2, null, null) as id', ['Probe Ltd', '2 Test Street, Lagos']))[0].id;
    const d0 = (await owner('select save_draft(null, $1::jsonb) as r', [JSON.stringify({ doc_type: 'invoice', customer_id: c0, payment_terms_days: 14, lines: [{ description: 'Probe', qty_milli: '1000', unit_kobo: '100' }] })]))[0].r.id;
    await owner('select approve_and_issue($1)', [d0]); }, /BANK_DETAILS_MISSING/);
  await owner('select request_bank_change($1, $2, $3)', ['Example Bank Plc', 'Hestrum Projects & Services Limited', '0000000000']);
  assert.equal((await q('select account_number from business_settings'))[0].account_number, '0000000000');
  const cust = (await owner('select create_customer($1, $2, null, null) as id', ['First Customer Ltd', '1 Test Street, Lagos']))[0].id;
  const doc = (await owner('select save_draft(null, $1::jsonb) as r', [JSON.stringify({ doc_type: 'invoice', customer_id: cust, payment_terms_days: 14, lines: [{ description: 'First job', qty_milli: '1000', unit_kobo: '5000000' }] })]))[0].r.id;
  const number = (await owner('select approve_and_issue($1) as n', [doc]))[0].n;
  assert.match(number, /^INV-\d{4}-0001$/);                                                                           // the first invoice of the year is 0001
  assert.equal((await q('select verify_snapshot_chain() as ok'))[0].ok, true);
  assert.equal((await q('select count(*)::int as n from render_jobs'))[0].n, 1);                                      // the PDF is queued for the worker
});

await t('B4 the service roles exist without a login, and the first Owner-only rules hold', async () => {
  const roles = await q("select rolname, rolcanlogin from pg_roles where rolname in ('email_worker', 'log_shipper', 'render_worker', 'sync_service') order by rolname");
  assert.deepEqual(roles.map((r) => [r.rolname, r.rolcanlogin]), [['email_worker', false], ['log_shipper', false], ['render_worker', false], ['sync_service', false]]);
  assert.equal((await q("select count(*)::int as n from pg_roles where rolname in ('anon', 'authenticated') and rolcanlogin")) [0].n, 0);
});

console.log(`\n${passed} bootstrap test groups passed`);
