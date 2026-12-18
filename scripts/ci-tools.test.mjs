// Tests for the three CI gates: lint, secret scan and migration check. Each gate is proven twice: it FAILS on a planted violation and it PASSES
// on clean code, and each gate is then run on this repository itself. Bad inputs are assembled at run time from pieces, so this file never
// contains a working secret or a forbidden word in one piece (the secret scan reads this file too, and so does GitHub's push protection).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { lintText, lintTree, looksLikeCode, scan, ALLOW } from './lint.mjs';
import { scanText, scanTree, envFileProblem } from './secret-scan.mjs';
import { checkMigrations, checkChanges } from './migration-check.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const j = (...p) => p.join('');
const b64url = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (payload) => `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url(payload)}.${'s'.repeat(43)}`;
const rules = (file, text) => lintText(file, text).map((v) => `${v.rule}@${v.line}`);

// ------------------------------------------------------------------------------------------------ lint
test('L1 each rule in the playbook list fails on a planted line, with the right rule and line number', () => {
  assert.deepEqual(rules('a.js', j('v', 'ar x = 1;\n')), ['VAR@1']);
  assert.deepEqual(rules('a.js', j('let ok = 1;\nel.inner', 'HTML = v;\n')), ['INNER_HTML@2']);
  assert.deepEqual(rules('a.ts', j('\n\nconsole', '.log(1);\n')), ['CONSOLE_LOG@3']);
  assert.deepEqual(rules('a.ts', j('console', ' . ', 'log(1);\n')), ['CONSOLE_LOG@1']);
  assert.deepEqual(rules('a.js', j('// ', 'TO', 'DO: later\nconst a = 1;\n')), [j('TO', 'DO') + '@1']);
  assert.deepEqual(rules('a.js', j('const s = "FIX', 'ME";\n')), [j('FIX', 'ME') + '@1']);
  assert.deepEqual(rules('a.html', j('<p>', 'TO', 'DO</p>\n')), [j('TO', 'DO') + '@1']);
  assert.deepEqual(rules('a.html', j('<script>el.inner', 'HTML = 1</script>\n')), ['INNER_HTML@1']);
});

test('L2 commented-out code is caught; ordinary prose comments are not', () => {
  const code = [
    '// const total = a + b;', '// if (x > 1) {', '// return value;', '// import fs from "node:fs";', '// doThing(a, b);',
    '/* const y = 2; */', '// export const z = 3;', '// x = y + 1;', '/*\n * await run();\n */',
  ];
  for (const c of code) assert.ok(lintText('a.js', `${c}\nconst ok = 1;\n`).some((v) => v.rule === 'COMMENTED_CODE'), c);
  const prose = [
    '// Returns the total, in kobo.', '// If the token is missing the request is refused.', '// For example: a retry after 5 seconds.',
    '// The window is +-300 s (see section 5).', '// let the caller decide', '// npx playwright install chromium',
    '/** @param {string} s the text */', '// SUPABASE_URL, SUPABASE_ANON_KEY', '// 1. the lease, 2. the signature',
  ];
  for (const p of prose) assert.deepEqual(lintText('a.js', `${p}\nconst ok = 1;\n`), [], p);
  assert.equal(looksLikeCode(''), false);
  assert.deepEqual(rules('a.html', '<!-- <div class="old">x</div> -->\n<p>hi</p>\n'), ['COMMENTED_CODE@1']);
  assert.deepEqual(rules('a.html', '<!-- Set content to the address of the share function. -->\n'), []);
});

test('L3 words inside strings, regular expressions and comments do not trigger the code rules; URLs are not comments', () => {
  const clean = [
    j('const a = "console', '.log and v', 'ar x";'),
    j('const re = /inner', 'HTML/;'),
    j("const t = `v", "ar y ${f(`nested console", ".log`)}`;"),
    "const u = 'https://example.org/a//b'; const k = 2;",
    j('// the word inner', 'HTML in prose is fine'),
    'const r = a / b / c;',
    "const q = /['\"]/.test(s); const v2 = 1;",
  ].join('\n');
  assert.deepEqual(lintText('a.js', `${clean}\n`), []);
  // and the code after a URL string on the same line is still checked
  assert.deepEqual(rules('a.js', j("const u = 'https://x.y'; v", 'ar z = 1;\n')), ['VAR@1']);
  // a violation after a regex literal that contains quotes is still seen
  assert.deepEqual(rules('a.js', j("const q = /['\"]/; console", '.log(1);\n')), ['CONSOLE_LOG@1']);
  // a division after ) ] or a name is not a regular expression, so a violation between two divisions is still seen
  assert.deepEqual(rules('a.js', j('const r = (a) / 2; console', '.log(1); const q = b / 3;\n')), ['CONSOLE_LOG@1']);
  assert.deepEqual(rules('a.js', j('const r = xs[0] / 2; v', 'ar q = b / 3;\n')), ['VAR@1']);
  const s = scan('a // b\n/* c\nd */ e');
  assert.equal(s.code.split('\n').length, 3);
  assert.equal(s.comments.length, 3);
});

test('L4 test files and node_modules are skipped; a waiver must match something and carry a reason; an unwaived finding fails', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-'));
  try {
    fs.mkdirSync(path.join(dir, 'src'));
    fs.mkdirSync(path.join(dir, 'src', 'node_modules'));
    fs.writeFileSync(path.join(dir, 'src', 'clean.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(dir, 'src', 'x.test.ts'), j('console', '.log(1);\n'));
    fs.writeFileSync(path.join(dir, 'src', 'node_modules', 'dep.js'), j('v', 'ar a = 1;\n'));
    assert.deepEqual(lintTree(dir, { allow: [] }).violations, []);
    assert.equal(lintTree(dir, { allow: [] }).filesChecked, 1);

    fs.writeFileSync(path.join(dir, 'src', 'bad.ts'), j('console', '.log(1);\n'));
    const r = lintTree(dir, { allow: [] });
    assert.deepEqual(r.violations.map((v) => `${v.file}:${v.rule}`), ['src/bad.ts:CONSOLE_LOG']);

    const waived = lintTree(dir, { allow: [{ file: 'src/bad.ts', rule: 'CONSOLE_LOG', reason: 'a proper reason for this waiver' }] });
    assert.deepEqual([waived.violations.length, waived.problems.length], [0, 0]);
    const stale = lintTree(dir, { allow: [{ file: 'src/clean.ts', rule: 'CONSOLE_LOG', reason: 'nothing here uses it any more' }] });
    assert.match(stale.problems.join('|'), /matches nothing/);
    const lazy = lintTree(dir, { allow: [{ file: 'src/bad.ts', rule: 'CONSOLE_LOG', reason: 'ok' }] });
    assert.match(lazy.problems.join('|'), /no real reason/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('L5 this repository passes its own lint, and every written waiver is still needed and explained', () => {
  const r = lintTree(ROOT);
  assert.deepEqual(r.violations, []);
  assert.deepEqual(r.problems, []);
  assert.ok(r.filesChecked >= 30, `only ${r.filesChecked} files were checked`);
  assert.equal(ALLOW.length, 4);
});

// ------------------------------------------------------------------------------------------------ secret scan
test('S1 each secret rule fails on a planted value, and the report never contains the secret itself', () => {
  const cases = [
    ['PRIVATE_KEY_BLOCK', j('-----BEGIN ', 'PRIVATE KEY-----'), 'src/a.ts'],
    ['PRIVATE_KEY_BLOCK', j('-----BEGIN EC ', 'PRIVATE KEY-----'), 'src/a.ts'],
    ['SERVICE_KEY_JWT', `const k = "${jwt({ role: 'service_role', iss: 'supabase' })}";`, 'src/a.ts'],
    ['SUPABASE_SECRET_KEY', j('const k = "sb_', 'secret_', 'A1b2C3d4E5f6G7h8I9j0K1l2";'), 'src/a.ts'],
    ['PAYMENT_KEY', j('const k = "sk_', 'live_', 'abcdefghijklmnop1234";'), 'src/a.ts'],
    ['CLOUD_KEY', j('const k = "AK', 'IA', 'ABCDEFGHIJKLMNOP";'), 'src/a.ts'],
    ['SOURCE_HOST_TOKEN', j('const k = "gh', 'p_', 'a'.repeat(36), '";'), 'src/a.ts'],
    ['CHAT_TOKEN', j('const k = "xo', 'xb-', '1234567890-abcdefghijkl";'), 'src/a.ts'],
    ['SECRET_ASSIGNED', j('SUPABASE_SERVICE', '_ROLE_KEY=', 'q'.repeat(30)), 'deploy.sh'],
    ['SECRET_ASSIGNED', j('LEASE_SIGNING', '_KEY: "', 'Zm9vYmFyYmF6cXV4MTIzNDU2', '"'), 'config.yml'],
    ['DB_URL_PASSWORD', j('postgres', '://app:s3cretPassw0rd@db.prod-host.io:5432/app'), 'src/a.ts'],
  ];
  for (const [rule, line, file] of cases) {
    const f = scanText(file, `ok\n${line}\n`);
    assert.deepEqual(f.map((x) => `${x.rule}@${x.line}`), [`${rule}@2`], `${rule}: ${line.slice(0, 30)}`);
    const printed = JSON.stringify(f);
    for (const piece of line.match(/[A-Za-z0-9_+/=.-]{20,}/g) ?? []) assert.ok(!printed.includes(piece), `${rule} leaked ${piece.slice(0, 6)}`);
  }
});

test('S2 values that are meant to be public or are clearly placeholders do not fail', () => {
  const ok = [
    `const anon = "${jwt({ role: 'anon', iss: 'supabase' })}";`,
    `const jwtWithoutRole = "${jwt({ sub: '1' })}";`,
    j('SUPABASE_SERVICE', '_ROLE_KEY=YOUR_SERVICE_KEY_GOES_HERE'),
    j('LEASE_SIGNING', '_KEY=', '${LEASE_KEY_VALUE}'),
    j('LEASE_SIGNING', '_KEY=', '$', '{b64(await crypto.subtle.exportKey())}'),
    j("const k = need('SUPABASE_SERVICE", "_ROLE_KEY');"),
    j('postgres', '://user:pw@db.example:5432/x'),
    j('postgres', '://postgres:postgres@localhost:5432/x'),
    j('postgres', '://user:', '${DB_PASSWORD}@host/db'),
    'const short = "sb_publishable_abc";',
    j('SHORT_TOK', 'EN=abc'),
  ];
  for (const line of ok) assert.deepEqual(scanText('src/a.ts', `${line}\n`), [], line);
});

test('S3 the name of the service key is refused in client code only; the same text is fine on the server side', () => {
  const line = j('const x = "service', '_role";\n');
  assert.deepEqual(scanText('web/share/share.js', line).map((x) => x.rule), ['SERVICE_KEY_IN_CLIENT']);
  assert.deepEqual(scanText('dist/assets/app.js', j('a.headers.set("x", SERVICE', '_ROLE)')).map((x) => x.rule), ['SERVICE_KEY_IN_CLIENT']);
  assert.deepEqual(scanText('public/index.html', j('<!-- Service', '-Role -->')).map((x) => x.rule), ['SERVICE_KEY_IN_CLIENT']);
  assert.deepEqual(scanText('db/migrations/0021.sql', line), []);
  assert.deepEqual(scanText('supabase/functions/share/index.ts', line), []);
  assert.deepEqual(scanText('web/share/share.js', 'const x = "anon";\n'), []);
});

test('S4 a committed .env file fails, .env.example does not; binary files are skipped; node_modules and the lockfile are skipped', () => {
  assert.equal(envFileProblem('.env'), true);
  assert.equal(envFileProblem('.env.production'), true);
  assert.equal(envFileProblem('web/.env.local'), true);
  assert.equal(envFileProblem('.env.example'), false);
  assert.equal(envFileProblem('src/environment.ts'), false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-'));
  try {
    fs.mkdirSync(path.join(dir, 'node_modules'));
    fs.mkdirSync(path.join(dir, 'web'));
    const secret = j('const k = "AK', 'IA', 'ABCDEFGHIJKLMNOP";\n');
    fs.writeFileSync(path.join(dir, 'node_modules', 'dep.js'), secret);
    fs.writeFileSync(path.join(dir, 'package-lock.json'), secret);
    fs.writeFileSync(path.join(dir, 'logo.bin'), Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(secret)]));
    fs.writeFileSync(path.join(dir, 'web', 'ok.js'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(dir, '.env.example'), 'SUPABASE_URL=\n');
    const clean = scanTree(dir);
    assert.deepEqual(clean.findings, []);
    assert.equal(clean.scanned, 2);

    fs.writeFileSync(path.join(dir, '.env'), 'X=1\n');
    fs.writeFileSync(path.join(dir, 'web', 'leak.js'), secret);
    const bad = scanTree(dir);
    assert.deepEqual(bad.findings.map((f) => `${f.file}:${f.rule}`).sort(), ['.env:ENV_FILE_COMMITTED', 'web/leak.js:CLOUD_KEY']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('S5 this repository, including this test file, has no finding', () => {
  const r = scanTree(ROOT);
  assert.deepEqual(r.findings, []);
  assert.ok(r.scanned >= 100, `only ${r.scanned} files were scanned`);
});

// ------------------------------------------------------------------------------------------------ migration check
const read = () => 'select 1;';
const names = (...n) => n;

test('M1 a clean, continuous list passes', () => {
  assert.deepEqual(checkMigrations(names('0000_profiles.sql', '0001_subscription.sql', '0002_roles_audit.sql'), read), []);
  assert.deepEqual(checkMigrations([], read), []);
});

test('M2 a gap, a repeated number, a wrong first number, a bad name, a stray file and an empty file each fail with a clear message', () => {
  assert.match(checkMigrations(names('0000_a.sql', '0002_b.sql'), read).join('|'), /expected 0001 but found 0002/);
  assert.match(checkMigrations(names('0000_a.sql', '0001_b.sql', '0001_c.sql'), read).join('|'), /number 0001 is used by more than one file/);
  assert.match(checkMigrations(names('0001_a.sql'), read).join('|'), /expected 0000 but found 0001/);
  assert.match(checkMigrations(names('0000_a.sql', '1_b.sql'), read).join('|'), /1_b\.sql: not a migration/);
  assert.match(checkMigrations(names('0000_a.sql', '0001_Bad Name.sql'), read).join('|'), /not a migration/);
  // the real mistake: a test file pasted into the migrations folder
  assert.match(checkMigrations(names('0000_a.sql', '0001_customer_import.test.mjs'), read).join('|'), /customer_import\.test\.mjs: not a migration.*run as SQL/);
  assert.match(checkMigrations(names('0000_a.sql', 'README.md'), read).join('|'), /README\.md: not a migration/);
  assert.match(checkMigrations(names('0000_a.sql'), () => '  \n').join('|'), /the file is empty/);
  // one gap reports once, not once per later file
  assert.equal(checkMigrations(names('0000_a.sql', '0003_b.sql', '0004_c.sql', '0005_d.sql'), read).length, 1);
});

test('M3 against the base branch only new migration files pass; an edit or a deletion of an existing one fails', () => {
  assert.deepEqual(checkChanges(''), []);
  assert.deepEqual(checkChanges('A\tdb/migrations/0029_new.sql\nA\tdb/migrations/0030_new.sql\n'), []);
  assert.deepEqual(checkChanges('M\tsrc/money.ts\nM\tREADME.md\nD\tweb/x.js\n'), []);
  const edited = checkChanges('A\tdb/migrations/0029_new.sql\nM\tdb/migrations/0004_documents_issue.sql\n');
  assert.equal(edited.length, 1);
  assert.match(edited[0], /0004_documents_issue\.sql: edited.*write a new, later migration/);
  assert.match(checkChanges('D\tdb/migrations/0001_subscription.sql\n')[0], /deleted/);
  assert.match(checkChanges('T\tdb/migrations/0001_subscription.sql\n')[0], /edited/);
});

test('M4 the real command line: this repository passes; a failing base is loud; an empty-commit base is skipped with a notice', () => {
  const run = (...args) => {
    try { return { code: 0, out: execFileSync('node', [path.join(ROOT, 'scripts', 'migration-check.mjs'), ...args], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) }; }
    catch (e) { return { code: e.status, out: String(e.stdout) + String(e.stderr) }; }
  };
  const plain = run();
  assert.equal(plain.code, 0);
  assert.match(plain.out, /migration-check: \d+ files, 0 problems/);
  const zero = run('--base', '0'.repeat(40));
  assert.equal(zero.code, 0);
  assert.match(zero.out, /history check skipped/);
  const missing = run('--base');
  assert.equal(missing.code, 2);
  const unreadable = run('--base', 'no-such-ref-anywhere');
  assert.equal(unreadable.code, 2);
  assert.match(unreadable.out, /could not compare/);
});

test('M5 in a real git history an edited migration fails the command and an added one passes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-'));
  const git = (...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const cli = (...args) => {
    try { return { code: 0, out: execFileSync('node', [path.join(dir, 'scripts', 'migration-check.mjs'), ...args], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) }; }
    catch (e) { return { code: e.status, out: String(e.stdout) + String(e.stderr) }; }
  };
  try {
    fs.mkdirSync(path.join(dir, 'scripts'));
    fs.copyFileSync(path.join(ROOT, 'scripts', 'migration-check.mjs'), path.join(dir, 'scripts', 'migration-check.mjs'));
    fs.mkdirSync(path.join(dir, 'db', 'migrations'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'db', 'migrations', '0000_a.sql'), 'select 1;\n');
    git('init', '-q', '-b', 'main'); git('add', '-A'); git('commit', '-q', '-m', 'base');
    git('checkout', '-q', '-b', 'feature');
    fs.writeFileSync(path.join(dir, 'db', 'migrations', '0001_b.sql'), 'select 2;\n');
    git('add', '-A'); git('commit', '-q', '-m', 'add');
    const added = cli('--base', 'main');
    assert.equal(added.code, 0, added.out);
    fs.writeFileSync(path.join(dir, 'db', 'migrations', '0000_a.sql'), 'select 99;\n');
    git('add', '-A'); git('commit', '-q', '-m', 'edit');
    const edited = cli('--base', 'main');
    assert.equal(edited.code, 1, edited.out);
    assert.match(edited.out, /0000_a\.sql: edited/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
