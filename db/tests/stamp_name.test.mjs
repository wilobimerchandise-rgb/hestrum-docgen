// The stamp name fit rule in the database (Playbook 11.11 decision D25; test T-71 on the database side).
// The rule is written twice, in TypeScript (src/render/stamp.ts, proven against a real Chromium in stamp.test.ts) and in SQL (migration 0030).
// The expected values here come from the TypeScript rule and from literals worked out by hand, never from the SQL under test.
// NOT tested here: drawing the stamp (stamp.test.ts), the issue snapshot and the PDF block (step 4).
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { fitName, normaliseName, referenceName, measureMaxNameLength } from '../../src/render/stamp.ts';
import { readFontWidths } from '../../src/render/stamp-font.ts';
import { pinnedFont } from '../../src/render/stamp.ts';
import { MIGRATION, generatedBlock, withBlock } from '../../scripts/stamp-sql.mjs';

const OWNER = '00000000-0000-0000-0000-0000000000a1';
const STAFF = '00000000-0000-0000-0000-0000000000a2';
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
const owner = who(OWNER); const staff = who(STAFF);
const anonQ = (sql, params) => as(NOBODY, 'anon', () => q(sql, params));
const worker = (sql, params) => as(NOBODY, 'render_worker', () => q(sql, params));
const setSub = (periodEnd) => db.exec(`delete from subscription; insert into subscription(plan, current_period_end) values ('annual', '${periodEnd}')`);
const n = async (sql, params) => (await q(sql, params))[0].n;

await db.exec(`
  create schema auth;
  create table auth.users(id uuid primary key);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('app.uid', true), '')::uuid $$;
  create role anon nologin; create role authenticated nologin;
  grant usage on schema auth to anon, authenticated;
  grant execute on function auth.uid() to anon, authenticated;
  insert into auth.users(id) values ('${OWNER}'), ('${STAFF}');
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
const roleId = async (name) => (await q('select id from roles where name = $1', [name]))[0].id;
await owner('select assign_role($1, $2, $3)', [STAFF, 'Chinedu Eze', await roleId('Staff')]);

const EXAMPLE = 'Hestrum Projects & Services Limited';
const fitSql = async (names) => (await q('select stamp_fit(x) as r from unnest($1::text[]) with ordinality as u(x, o) order by o', [names])).map((r) => r.r);
const branding = (doc, fn = owner, age) => fn('select save_branding($1::jsonb) as r', [JSON.stringify(doc)], age).then((r) => r[0].r);
const biz = async () => (await q('select business_name from business_settings'))[0].business_name;
const stampName = async () => (await q('select stamp_name from signature_settings'))[0].stamp_name;
const audits = (action) => q('select * from audit_log where action = $1 order by id', [action]);
const auditCount = () => n('select count(*)::int as n from audit_log');
const refused = (fn, re, detailRe) => assert.rejects(fn, (e) => {
  assert.match(String(e.message), re);
  if (detailRe) assert.match(String(e.detail ?? ''), detailRe);
  return true;
});
const same = (name, ts, sql) => {
  assert.equal(sql.ok, ts.ok, `${JSON.stringify(name)}: ok (TypeScript ${ts.ok}, SQL ${sql.ok}) ${JSON.stringify(sql)}`);
  if (ts.ok) {
    assert.equal(sql.name, ts.name, name);
    assert.equal(Number(sql.size_pt), ts.sizePt, `${JSON.stringify(name)}: size`);
    assert.deepEqual(sql.rows, ts.rows, `${JSON.stringify(name)}: rows`);
  } else {
    assert.equal(sql.code, ts.code, `${JSON.stringify(name)}: code`);
    assert.equal(sql.reason, ts.reason, `${JSON.stringify(name)}: reason`);
    assert.deepEqual(sql.characters, ts.characters, `${JSON.stringify(name)}: characters`);
  }
};
const compareAll = async (names) => {
  for (let i = 0; i < names.length; i += 400) {
    const batch = names.slice(i, i + 400);
    const sql = await fitSql(batch);
    batch.forEach((nm, j) => same(nm, fitName(nm), sql[j]));
  }
};

// ---- tests -----------------------------------------------------------------------------------------------------------------
await t('D1 the generated data in the migration is exactly what the font file and the stamp constants give today (so SQL cannot drift from the font)', async () => {
  const text = fs.readFileSync(MIGRATION, 'utf8');
  assert.equal(withBlock(text, generatedBlock()), text, 'run: node scripts/stamp-sql.mjs --write (only before the migration has been applied anywhere)');
  const f = readFontWidths();
  assert.equal(await n('select count(*)::int as n from stamp_glyphs'), f.advance.size);
  assert.deepEqual(await q('select font, layout_version, units_per_em, text_width_mm, name_start_q, name_floor_q, max_input_chars from stamp_font'),
    [{ font: pinnedFont(), layout_version: 'stamp-v1', units_per_em: 2048, text_width_mm: 54, name_start_q: 64, name_floor_q: 28, max_input_chars: 200 }]);
  // spot-check widths against figures read from the font file by hand earlier: W 2125, I 575, space 485, & 1376, Ọ 1578
  const w = Object.fromEntries((await q('select cp, advance from stamp_glyphs where cp in (87, 73, 32, 38, 7884)')).map((r) => [r.cp, r.advance]));
  assert.deepEqual(w, { 32: 485, 38: 1376, 73: 575, 87: 2125, 7884: 1578 });
});

await t('D2 whitespace and upper-casing: SQL normalises every name exactly as JavaScript does, for every character in the Basic Multilingual Plane', async () => {
  const bad = [];
  for (let from = 1; from <= 0xffff; from += 8192) {
    const rows = await q(`select cp, stamp_normalise('a' || chr(cp) || 'b') as s from generate_series($1::int, $2::int) as cp where cp not between 55296 and 57343`, [from, Math.min(from + 8191, 0xffff)]);
    for (const r of rows) if (r.s !== normaliseName(`a${String.fromCodePoint(r.cp)}b`)) bad.push(r.cp.toString(16));
  }
  assert.deepEqual(bad, [], `characters where SQL and JavaScript differ: ${bad.slice(0, 20).join(' ')}`);
  for (const raw of ['  hestrum   projects &\tservices\nlimited ', 'ọlá ẹ ṣ ụ ị ń', 'O\u0323', 'straße', 'ŉ', 'a\u00a0\u3000b', '', '   ', null]) {
    const sql = (await q('select stamp_normalise($1) as s', [raw]))[0].s;
    assert.equal(sql, normaliseName(raw ?? ''), JSON.stringify(raw));
  }
  assert.equal((await q("select stamp_normalise('straße') as s"))[0].s, 'STRASSE');          // worked by hand: ß upper-cases to two letters
});

await t('D3 (T-71) every length from 1 to 90 characters, the playbook example, Nigerian letters and edge cases: SQL gives the same answer as the TypeScript rule', async () => {
  const names = [EXAMPLE, 'Acme', 'A', "O'Neil & Co", 'Ọlá Ẹ Ṣ Ụ Ị Ń & Sons’ Ltd', 'A & B', '& A', 'A &', '& &', '&', 'A & & B', 'ABC & DEF GHI', 'straße GmbH', 'ŉ ŉ',
    'ABC 日本', 'ABC 本日', 'Shop 😀', 'ABC 本 日 本', 'A\u0001B', 'A\u200bB', 'ABC\u00adDEF', '   ', '', 'W'.repeat(30), 'WWWWWWW '.repeat(12) + 'WWWWWWW', 'X'.repeat(200), 'X'.repeat(201),
    'A'.repeat(100) + ' ' + 'B'.repeat(100), '😀'.repeat(150), '日'.repeat(201)];
  for (let len = 1; len <= 90; len++) names.push(referenceName(len), referenceName(len).toLowerCase());
  await compareAll(names);
});

await t('D4 (T-71) 6000 random names: the same answer every time, with rows, size, refusal code and the exact reason', async () => {
  let seed = 20261218;
  const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let x = Math.imul(seed ^ (seed >>> 15), 1 | seed); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; };
  const pick = (s) => s[Math.floor(rnd() * s.length)];
  const letters = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789ọẹṣụịńỌẸṢỤỊŃáéíóúÁÉ&&&\'’-.,';
  const seps = [' ', ' ', ' ', ' ', '  ', '\t', '\u00a0'];
  const names = [];
  for (let i = 0; i < 6000; i++) {
    const words = 1 + Math.floor(rnd() * 12); let s = '';
    for (let w = 0; w < words; w++) {
      const len = 1 + Math.floor(rnd() * (rnd() < 0.15 ? 18 : 9));
      let word = ''; for (let c = 0; c < len; c++) word += pick(letters);
      s += (w ? pick(seps) : '') + word;
    }
    if (rnd() < 0.03) s += pick(['日', '😀', '\u0007', 'ß', 'ŉ', '\u2060']);
    names.push(s);
  }
  await compareAll(names);
  const fitting = names.filter((s) => fitName(s).ok).length;
  assert.ok(fitting > 1500 && fitting < 5500, `the sample must hold both fitting and non-fitting names (${fitting} of 6000 fit)`);
});

await t('D5 (T-71) the boundary recorded by the build (72 characters for the reference wording): 72 fits, 73 is blocked with the exact reason', async () => {
  const recorded = JSON.parse(fs.readFileSync(new URL('../../src/render/stamp-fit.json', import.meta.url), 'utf8')).max_name_length;
  assert.equal(recorded, 72);
  assert.equal(measureMaxNameLength(), 72);
  const [ok, over] = await fitSql([referenceName(72), referenceName(73)]);
  assert.equal(ok.ok, true);
  assert.deepEqual(over, { ok: false, code: 'DOES_NOT_FIT',
    reason: 'The name does not fit the stamp in two rows at the smallest size (7 pt). Shorten it, or give a short stamp name.' });
  // the playbook example, worked by hand: two balanced rows at 13.25 pt
  const [ex] = await fitSql([EXAMPLE]);
  assert.deepEqual(ex, { ok: true, name: 'HESTRUM PROJECTS & SERVICES LIMITED', size_pt: 13.25, rows: ['HESTRUM PROJECTS &', 'SERVICES LIMITED'] });
  const [short] = await fitSql(['Acme']);
  assert.deepEqual(short, { ok: true, name: 'ACME', size_pt: 16, rows: ['ACME'] });
  assert.deepEqual((await fitSql([null, '  ']))[0], { ok: false, code: 'EMPTY', reason: 'The name is empty.' });
});

await t('D6 (T-71) saving the Business Name: a name that fits is saved; one that does not is refused with the exact reason and nothing changes', async () => {
  const before = await auditCount();
  const longName = referenceName(73);
  await refused(() => branding({ business_name: longName }), /STAMP_NAME_DOES_NOT_FIT/, /does not fit the stamp in two rows at the smallest size \(7 pt\)\. Shorten it, or give a short stamp name\./);
  await refused(() => branding({ business_name: 'ABC 日本' }), /STAMP_NAME_DOES_NOT_FIT/, /The stamp font cannot print: 日 本/);
  assert.equal(await biz(), EXAMPLE);                                                               // unchanged
  assert.equal(await auditCount(), before);                                                          // and no audit row
  const e = await owner('select save_branding($1::jsonb)', [JSON.stringify({ business_name: longName })]).catch((x) => x);
  assert.equal(e.hint, 'DOES_NOT_FIT');
  const saved = await branding({ business_name: referenceName(72) });                                // the measured maximum is accepted
  assert.equal(saved.business_name, referenceName(72));
  assert.equal(saved.address, '12 Example Road, Port Harcourt, Rivers State');                      // other fields untouched
  assert.equal((await audits('SETTINGS_BRANDING')).length >= 1, true);
  await branding({ business_name: EXAMPLE });
  // other fields can still be saved by themselves
  assert.equal((await branding({ phone: '+2348031234567' })).phone, '+2348031234567');
  // the old checks still come first or as before
  await refused(() => branding({ business_name: '   ' }), /NAME_REQUIRED/);
  await refused(() => branding({ business_name: 'X'.repeat(201) }), /NAME_TOO_LONG/);
});

await t('D7 a short stamp name: Owner only, must fit itself, lets a long Business Name be saved, and clearing it is blocked while the Business Name does not fit', async () => {
  const longName = 'Hestrum Projects & Services Limited Trading As The Hestrum Group Of Companies Nigeria Plc';
  assert.equal(fitName(longName).ok, false);
  await refused(() => branding({ business_name: longName }), /STAMP_NAME_DOES_NOT_FIT/);
  const a0 = await auditCount();
  await refused(() => owner('select set_stamp_name($1)', [referenceName(73)]), /STAMP_NAME_DOES_NOT_FIT/, /does not fit/);
  await refused(() => owner('select set_stamp_name($1)', ['ABC 日本']), /STAMP_NAME_DOES_NOT_FIT/, /cannot print/);
  await refused(() => owner('select set_stamp_name($1)', ['X'.repeat(201)]), /STAMP_NAME_TOO_LONG/);
  assert.equal(await stampName(), null);
  assert.equal(await auditCount(), a0);
  const st = (await owner("select set_stamp_name('Hestrum Group') as r"))[0].r;
  assert.deepEqual([st.stamp_name, st.printed_name, st.business_name, st.fit.ok, st.fit.name], ['Hestrum Group', 'Hestrum Group', EXAMPLE, true, 'HESTRUM GROUP']);
  const au = (await audits('STAMP_NAME_CHANGED')).at(-1);
  assert.deepEqual([au.before, au.after], [{ stamp_name: null }, { stamp_name: 'Hestrum Group' }]);
  assert.equal((await branding({ business_name: longName })).business_name, longName);              // now allowed: the stamp prints the short name
  assert.equal((await owner('select get_stamp_settings() as r'))[0].r.printed_name, 'Hestrum Group');
  await refused(() => owner("select set_stamp_name('')"), /STAMP_NAME_DOES_NOT_FIT/, /does not fit/);   // clearing would leave a name that cannot print
  await refused(() => owner("select set_stamp_name('   ')"), /STAMP_NAME_DOES_NOT_FIT/);
  assert.equal(await stampName(), 'Hestrum Group');
  await branding({ business_name: EXAMPLE });                                                       // a fitting Business Name again
  const cleared = (await owner('select set_stamp_name(null) as r'))[0].r;
  assert.deepEqual([cleared.stamp_name, cleared.printed_name], [null, EXAMPLE]);
  assert.equal(await stampName(), null);
  await owner("select set_stamp_name('Acme Co')");                                                  // a blank name clears the stamp name, whatever blank characters it holds
  assert.equal(await stampName(), 'Acme Co');
  await owner('select set_stamp_name($1)', ['  \t\u00a0 ']);
  assert.equal(await stampName(), null);
  // a stamp name that does not fit can never be in place while the Business Name is saved: the stamp name wins, so it must fit on its own (checked above)
  assert.equal((await audits('STAMP_NAME_CHANGED')).length, 4);
});

await t('D8 access: Owner only with fresh MFA and full access; Staff and signed-out callers refused; internals and tables closed; read-only subscription refuses writes', async () => {
  const calls = [['select get_stamp_settings()'], ["select check_stamp_name('Acme')"], ["select set_stamp_name('Acme Co')"]];
  for (const [sql, params] of calls) {
    await assert.rejects(() => staff(sql, params), /CAPABILITY_DENIED/, sql);
    await assert.rejects(() => anonQ(sql, params), /permission denied/, sql);
    await assert.rejects(() => worker(sql, params), /permission denied/, sql);
  }
  assert.deepEqual((await owner("select check_stamp_name('Acme') as r"))[0].r, { ok: true, name: 'ACME', size_pt: 16, rows: ['ACME'] });
  const a0 = await auditCount();
  await assert.rejects(() => owner("select set_stamp_name('Acme Co')", [], 4000), /MFA_REQUIRED/);
  await assert.rejects(() => staff('select save_branding($1::jsonb)', [JSON.stringify({ business_name: 'Acme' })]), /CAPABILITY_DENIED/);
  assert.equal(await stampName(), null);
  assert.equal(await auditCount(), a0);
  for (const fn of ['stamp_normalise($1)', 'stamp_units($1)', 'stamp_fit($1)']) {
    for (const run of [owner, staff, anonQ, worker]) await assert.rejects(() => run(`select ${fn}`, ['x']), /permission denied/, fn);
  }
  await assert.rejects(() => owner('select stamp_state()'), /permission denied/);
  for (const tb of ['stamp_font', 'stamp_glyphs', 'stamp_case']) {
    for (const run of [owner, staff, anonQ, worker]) await assert.rejects(() => run(`select * from ${tb}`), /permission denied/, tb);
    for (const sql of [`delete from ${tb}`, `update ${tb} set cp = cp`, `insert into ${tb} default values`]) await assert.rejects(() => owner(sql), /permission denied|column|does not exist/, sql);
    await assert.rejects(() => db.exec(`delete from ${tb}`), /INSERT_ONLY_TABLE|forbid|not allowed/i, tb);                  // even a superuser cannot change them
    await assert.rejects(() => db.exec(`truncate ${tb}`), /INSERT_ONLY_TABLE|forbid|not allowed/i, tb);
  }
  await setSub(new Date(Date.now() - 30 * 864e5).toISOString());
  try {
    await assert.rejects(() => owner("select set_stamp_name('Acme Co')"), /ACCESS_EXPIRED/);
    await assert.rejects(() => branding({ business_name: 'Acme' }), /ACCESS_EXPIRED/);
    assert.equal((await owner("select check_stamp_name('Acme') as r"))[0].r.ok, true);              // reading still works
  } finally { await setSub('2099-01-01T00:00:00Z'); }
});

await t('D9 get_stamp_settings with an unfit Business Name left from before this migration shows the exact reason, and printing the stamp name is the only way out', async () => {
  // A Business Name saved before 0030 existed could be too long. Simulate it as the database owner (triggers are not involved; business_settings has no fit rule of its own).
  await db.exec(`update business_settings set business_name = '${referenceName(80)}'`);
  const st = (await owner('select get_stamp_settings() as r'))[0].r;
  assert.equal(st.fit.ok, false);
  assert.equal(st.fit.code, 'DOES_NOT_FIT');
  assert.equal(st.printed_name, referenceName(80));
  // saving anything else about the branding keeps the name unchanged but is refused until a name that fits is given: no unprintable stamp can be re-saved quietly
  await refused(() => branding({ phone: '+2348030000000' }), /STAMP_NAME_DOES_NOT_FIT/);
  const ok = (await owner("select set_stamp_name('Hestrum') as r"))[0].r;
  assert.equal(ok.fit.ok, true);
  assert.equal((await branding({ phone: '+2348030000000' })).phone, '+2348030000000');
  await refused(() => owner('select set_stamp_name(null)'), /STAMP_NAME_DOES_NOT_FIT/);            // the Business Name still does not fit, so the stamp name must stay
  assert.equal(await stampName(), 'Hestrum');
  await branding({ business_name: EXAMPLE });                                                       // with a stamp name in place, a fitting Business Name can be restored
  assert.equal(await biz(), EXAMPLE);
  assert.equal((await owner('select set_stamp_name(null) as r'))[0].r.stamp_name, null);
});

console.log(`${passed} stamp name test groups passed`);
