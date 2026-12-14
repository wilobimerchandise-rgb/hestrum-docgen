// Tests for the customer CSV reader. Every expected value is a literal written here, never read back from the code under test.
// The reader is pure, so these run in Node with no browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCustomerCsv, unneutralise, MAX_CHARS, MAX_ROWS } from './customer-csv.js';

const ok = (text: unknown) => {
  const r = parseCustomerCsv(text);
  assert.equal(r.ok, true, JSON.stringify(r));
  return r as Extract<ReturnType<typeof parseCustomerCsv>, { ok: true }>;
};
const fail = (text: unknown, error: string, extra: Record<string, unknown> = {}) => {
  const r = parseCustomerCsv(text);
  assert.deepEqual(r, { ok: false, error, ...extra });
};
const blank = { name: null, billing_address: null, contact_person: null, phone: null, email: null, notes: null };

test('C1 reads a plain file: header names, one row per line, missing columns become null', () => {
  const r = ok('name,billing_address,phone\nAcme Ltd,1 Marina Road,08031110001\nBeta Ltd,2 Ada Street,\n');
  assert.deepEqual(r.rows, [
    { ...blank, name: 'Acme Ltd', billing_address: '1 Marina Road', phone: '08031110001' },
    { ...blank, name: 'Beta Ltd', billing_address: '2 Ada Street', phone: '' },
  ]);
  assert.deepEqual(r.lines, [2, 3]);
  assert.deepEqual(r.ignoredColumns, []);
});

test('C2 header names: aliases, case, spaces and dashes; created_at and unknown columns are ignored and reported; BOM is dropped', () => {
  const r = ok('\uFEFF Customer Name ,ADDRESS,Contact-Person,Phone,E-mail,notes,created_at,Balance\n' + 'A,B,C,D,e@x.co,F,2026-01-01T00:00:00Z,99\n');
  assert.deepEqual(r.rows[0], { name: 'A', billing_address: 'B', contact_person: 'C', phone: 'D', email: null, notes: 'F' });   // "E-mail" is not an accepted name, so the email column is ignored
  assert.deepEqual(r.ignoredColumns, ['E-mail', 'created_at', 'Balance']);
  const r2 = ok('Name,Billing Address,Contact,Phone,Email,Notes\nA,B,C,D,e@x.co,F\n');
  assert.deepEqual(r2.rows[0], { name: 'A', billing_address: 'B', contact_person: 'C', phone: 'D', email: 'e@x.co', notes: 'F' });
  assert.deepEqual(r2.ignoredColumns, []);
  const bomQuoted = ok('\uFEFF"name","billing_address"\r\n"Zed","1 Road"\r\n');                                                     // Excel's "CSV UTF-8" writes a BOM, then a quoted header
  assert.deepEqual(bomQuoted.rows[0], { ...blank, name: 'Zed', billing_address: '1 Road' });
  const r3 = ok('billing_address,name\n1 Road,Zed\n');                                                                            // order does not matter
  assert.deepEqual(r3.rows[0], { ...blank, name: 'Zed', billing_address: '1 Road' });
});

test('C3 RFC 4180: quotes, doubled quotes, commas and line breaks inside quotes, CRLF, LF and lone CR between records', () => {
  const r = ok('name,billing_address\r\n"Acme, ""The Best"" Ltd","1 Road\r\nLagos"\r\nPlain,"x""y"\n"A\nB",C\rLast,Row');
  assert.deepEqual(r.rows.map((x) => [x.name, x.billing_address]), [
    ['Acme, "The Best" Ltd', '1 Road\r\nLagos'], ['Plain', 'x"y'], ['A\nB', 'C'], ['Last', 'Row'],
  ]);
  assert.deepEqual(r.lines, [2, 4, 5, 7]);                                                                                        // the line each record STARTS on
  assert.deepEqual(ok('name,billing_address\n"",x\n').rows[0], { ...blank, name: '', billing_address: 'x' });                    // an empty quoted cell is an empty string
});

test('C4 blank lines are skipped, a file with no final newline works, spaces are kept for the server to trim', () => {
  const r = ok('\n\nname,billing_address\n\nA , B\n\n   \nC,D');
  assert.deepEqual(r.rows.map((x) => [x.name, x.billing_address]), [['A ', ' B'], ['C', 'D']]);
  assert.deepEqual(r.lines, [5, 8]);
});

test('C5 T-20 payloads are left as data: =, +, -, @, tab, quotes and Unicode names pass through untouched', () => {
  const names = ['=HYPERLINK("http://evil.example","click")', '+234 Traders', '-Dash Co', '@SUM(A1:A9) Stores', '\t=cmd|calc', "O'Brien & Sons", 'Ọbịọma Ventures ₦ Ltd', '日本語 Trading', "Safe = Name + Co"];
  const csv = 'name,billing_address\r\n' + names.map((n) => `"${n.replaceAll('"', '""')}",x`).join('\r\n') + '\r\n';
  assert.deepEqual(ok(csv).rows.map((x) => x.name), names);
});

test('C6 an exported file reads back: ONE apostrophe is taken off, only before = + @ - tab or CR', () => {
  assert.equal(unneutralise("'=HYPERLINK(1)"), '=HYPERLINK(1)');
  assert.equal(unneutralise("'+2348031110001"), '+2348031110001');
  assert.equal(unneutralise("'@SUM"), '@SUM');
  assert.equal(unneutralise("'-Dash Co"), '-Dash Co');
  assert.equal(unneutralise("'\tx"), '\tx');
  assert.equal(unneutralise("'\rx"), '\rx');
  assert.equal(unneutralise("''=twice"), "''=twice");                                                                            // the apostrophe must be directly before the dangerous character
  assert.equal(unneutralise("'=a" + "'=b"), "=a'=b");                                                                              // and only the first one is removed
  assert.equal(unneutralise("'Quarter"), "'Quarter");                                                                              // not a neutralised value
  assert.equal(unneutralise("O'Brien"), "O'Brien");
  assert.equal(unneutralise("'"), "'");
  assert.equal(unneutralise(''), '');
  const exported = 'name,billing_address,contact_person,phone,email,notes,created_at\r\n' +
    `"'=HYPERLINK(""x"")","'-1 Road","'@Ada","'+2348031110001",,,2026-12-14T07:36:07Z\r\n`;
  assert.deepEqual(ok(exported).rows[0], { name: '=HYPERLINK("x")', billing_address: '-1 Road', contact_person: '@Ada', phone: '+2348031110001', email: '', notes: '' });       // empty cells that are present stay empty strings
});

test('C7 refuses the whole file when its shape is wrong, saying where', () => {
  fail('', 'EMPTY_FILE'); fail('  \r\n \n', 'EMPTY_FILE'); fail('\uFEFF', 'EMPTY_FILE');
  fail('name,billing_address\n', 'NO_DATA_ROWS'); fail('name,billing_address\n\n  \n', 'NO_DATA_ROWS');
  fail('name,phone\nA,1\n', 'HEADER_MISSING', { line: 1, columns: ['billing_address'] });
  fail('phone,email\nA,1\n', 'HEADER_MISSING', { line: 1, columns: ['name', 'billing_address'] });
  fail('\n\nname,address,Address\nA,B,C\n', 'HEADER_DUPLICATE', { line: 3, columns: ['billing_address'] });
  fail('name,billing_address\nA,B\nC,D,E\n', 'RAGGED_ROW', { line: 3 });
});

test('C8 extra cells that are empty are tolerated; fewer cells than the header are filled with null; the line of a bad row is exact', () => {
  assert.deepEqual(ok('name,billing_address\nA,B,,\n').rows[0], { ...blank, name: 'A', billing_address: 'B' });
  assert.deepEqual(ok('name,billing_address,phone\nA,B\n').rows[0], { ...blank, name: 'A', billing_address: 'B' });
  fail('name,billing_address\n"a\nb",c\nd,e,f\n', 'RAGGED_ROW', { line: 4 });                                                      // a quoted line break moves the count
  fail('name,billing_address\nA,B,C\n', 'RAGGED_ROW', { line: 2 });
});

test('C9 unterminated quote: refused, with the line where the quote opened', () => {
  fail('name,billing_address\nA,"never closed\nB,C\n', 'UNTERMINATED_QUOTE', { line: 2 });
  fail('"name,billing_address\nA,B\n', 'UNTERMINATED_QUOTE', { line: 1 });
  assert.equal(ok('name,billing_address\nA,"x"\n').rows.length, 1);
  assert.deepEqual(ok('name,billing_address\nA,x"y\n').rows[0], { ...blank, name: 'A', billing_address: 'x"y' });                    // a quote in the middle of a plain cell is just a character
});

test('C10 limits: 1000 rows allowed, 1001 refused, text over 2,000,000 characters refused, not text refused', () => {
  const many = (n: number) => 'name,billing_address\n' + Array.from({ length: n }, (_, i) => `N${i},A`).join('\n');
  assert.equal(MAX_ROWS, 1000); assert.equal(MAX_CHARS, 2000000);
  assert.equal(ok(many(1000)).rows.length, 1000);
  fail(many(1001), 'TOO_MANY_ROWS');
  fail('name,billing_address\nA,' + 'x'.repeat(MAX_CHARS), 'FILE_TOO_LARGE');
  assert.equal(ok('name,billing_address\nA,' + 'x'.repeat(MAX_CHARS - 40)).rows.length, 1);
  for (const v of [null, undefined, 5, {}, [], new Uint8Array(3)]) fail(v, 'NOT_TEXT');
});

test('C11 hostile headers cannot reach object internals', () => {
  const r = ok('name,billing_address,__proto__,constructor,toString\nA,B,1,2,3\n');
  assert.deepEqual(r.rows[0], { ...blank, name: 'A', billing_address: 'B' });
  assert.deepEqual(r.ignoredColumns, ['__proto__', 'constructor', 'toString']);
  assert.equal(Object.getPrototypeOf(r.rows[0]), Object.prototype);
});
