// Evidence map for Playbook 13.2a (T-54 to T-88). Every playbook test is tied to the real tests that prove it. This file checks that each cited
// test still exists by its title, so a renamed or deleted test breaks the build instead of silently leaving a gap. A test is "partial" when part of its
// pass condition cannot be proved with what exists today; the part that is missing is written next to it. Nothing here runs the cited tests: the normal
// test run does that. Nothing here is a claim that a partial test passed.
import fs from 'node:fs';
import assert from 'node:assert/strict';

const F = {
  sig: 'src/render/signature.test.ts', sigW: 'src/render/signature-worker.test.ts', stamp: 'src/render/stamp.test.ts', auth: 'src/render/authorisation.render.test.ts',
  dbSig: 'db/tests/signature.test.mjs', dbStamp: 'db/tests/stamp_name.test.mjs', dbAuth: 'db/tests/authorisation.test.mjs', dbWb: 'db/tests/waybills.test.mjs',
  dbOff: 'db/tests/waybill_offline.test.mjs', dbExp: 'db/tests/export.test.mjs', webSig: 'web/signature/smoke.test.ts',
};
/** @type {Array<{ id: number, tests: Array<[string, string]>, missing?: string }>} */
const MAP = [
  { id: 54, tests: [[F.sig, 'C5 (T-54, T-57)'], [F.dbSig, 'G7 (T-54, T-57, T-58 database side)'], [F.webSig, 'W2 a rejected file shows exactly the playbook sentence']] },
  { id: 55, tests: [[F.sig, 'C1 (T-55)']], missing: 'The preview is an approximation made from the cleaned image, not a worker-rendered image of the PDF, so "preview matches the PDF" is not proved.' },
  { id: 56, tests: [[F.sig, 'C3 (T-56)']] },
  { id: 57, tests: [[F.sig, 'C5 (T-54, T-57)'], [F.sig, 'C5b light blue ruled lines'], [F.dbSig, 'G7 (T-54, T-57, T-58 database side)']], missing: 'Thresholds are not frozen: the 30 real signature photos you owe have not been tested.' },
  { id: 58, tests: [[F.sig, 'C7 (T-58)'], [F.sig, 'C8 (T-58)'], [F.sigW, 'W2 photos that are refused']] },
  { id: 59, tests: [[F.sig, 'C4 (T-59)']] },
  { id: 60, tests: [[F.dbSig, 'G2 (T-60)']] },
  { id: 61, tests: [[F.dbSig, 'G3 (T-61)'], [F.webSig, 'W4 an old authenticator proof asks for the code again']] },
  { id: 62, tests: [[F.webSig, 'W6 OFFLINE']] },
  { id: 63, tests: [[F.dbSig, 'G4 (T-63)']] },
  { id: 64, tests: [[F.dbSig, 'G5 the first save wrote one version row']], missing: 'Device and request ID are not recorded in the audit row: your decision on the audit-log device and request-id fields is still open.' },
  { id: 65, tests: [[F.dbSig, 'G9 expiry on the database clock'], [F.sigW, 'W8 the sweep removes originals'], [F.sigW, 'E3 end to end']], missing: 'Not checked on a hosted Supabase project: that the bucket is private, that a guessed or expired link returns nothing, and the 2-hour life of a signed upload address.' },
  { id: 66, tests: [[F.sig, 'C10 (T-66)'], [F.webSig, 'W7 finger drawing']] },
  { id: 67, tests: [[F.auth, 'R5 no signature, or the switch OFF']] },
  { id: 68, tests: [[F.dbSig, 'G10 (T-68 database side)'], [F.dbAuth, 'A4 toggles and signature'], [F.auth, 'R5 no signature, or the switch OFF'], [F.webSig, 'W8 remove asks first; toggles are sent together']] },
  { id: 69, tests: [[F.auth, 'R1 signature size'], [F.auth, 'R3 (T-69, T-74)'], [F.auth, 'R4 the picture is never enlarged']] },
  { id: 70, tests: [[F.stamp, 'P2 (T-70, the numbers)'], [F.stamp, 'B3 (T-70, T-71)']] },
  { id: 71, tests: [[F.dbStamp, 'D3 (T-71)'], [F.dbStamp, 'D5 (T-71)'], [F.stamp, 'P3 (T-71, the boundary)']] },
  { id: 72, tests: [[F.stamp, 'P9 (T-72, the build check)'], [F.stamp, 'B2 (T-72)'], [F.auth, 'R8 (T-72)']] },
  { id: 73, tests: [[F.dbAuth, 'A1 (T-73)'], [F.dbAuth, 'A2 (T-73, D20)'], [F.stamp, 'P5 (T-73)']] },
  { id: 74, tests: [[F.stamp, 'B4 (T-74)'], [F.auth, 'R3 (T-69, T-74)']] },
  { id: 75, tests: [[F.dbAuth, 'A6 (T-75)'], [F.stamp, 'P6 (T-75)']] },
  { id: 76, tests: [[F.dbAuth, 'A5 (T-76)'], [F.auth, 'R9 (T-76)']] },
  { id: 77, tests: [[F.auth, 'R6 (T-77)']] },
  { id: 78, tests: [[F.auth, 'R7 (T-78)']], missing: 'The in-app PDF view and print are part of the staff app, which is not built. The PDF itself is proved for all five document types.' },
  { id: 79, tests: [[F.auth, 'R10 (T-79, T-88)'], [F.auth, 'R12 (T-79, T-80)']] },
  { id: 80, tests: [[F.auth, 'R11 (T-80)']] },
  { id: 81, tests: [[F.dbWb, 'W2 drafts: validation of every field, nothing consumed']] },
  { id: 82, tests: [[F.dbWb, 'W1 phone rule (7.9)'], [F.dbWb, 'W5 delivery date against the issue date']] },
  { id: 83, tests: [[F.dbWb, 'W6 mark delivered']] },
  { id: 84, tests: [[F.dbWb, 'W5 delivery date against the issue date'], [F.dbWb, 'W11 property: 30 random waybills'], [F.dbOff, 'O1 (T-84, T-87)'], [F.dbOff, 'O2 (T-84, T-87)']],
    missing: 'Twenty issues at the same instant are not tested: the in-memory database has one connection, so the twenty run one after another. A real Postgres run is needed for true parallelism.' },
  { id: 85, tests: [[F.dbWb, 'W3 issue: WB number at issue only'], [F.dbWb, 'W8 dispatch cap against the source'], [F.dbWb, 'W10 privileges and the no-money rule'], [F.dbExp, 'X4 documents CSV'], [F.auth, 'R7 (T-78)']] },
  { id: 86, tests: [[F.dbWb, 'W8 dispatch cap against the source (D24)']] },
  { id: 87, tests: [[F.dbOff, 'O1 (T-84, T-87)'], [F.dbOff, 'O3 (T-87)'], [F.dbOff, 'O4 (T-87)'], [F.dbOff, 'O5 (T-87)']],
    missing: 'A draft working offline and the one-tap fix button are on the phone side and need the staff app. The server side of both (the held item, the exact code, the fix and the resolved item) is proved. The playbook text for delivered-before-issue is ambiguous: the code DELIVERY_DATE_BEFORE_ISSUE is for the planned delivery date at issue, and an offline delivery time before the issue is held as DELIVERED_BEFORE_ISSUE.' },
  { id: 88, tests: [[F.auth, 'R10 (T-79, T-88)'], [F.auth, 'R7 (T-78)']], missing: 'Print, download and the WhatsApp send are staff-app flows and are not built. The PDF layout (no blank pages, whole tables, naira sign, signature and stamp on the last page) is proved.' },
];

let ok = 0;
for (let id = 54; id <= 88; id++) assert.equal(MAP.filter((m) => m.id === id).length, 1, `T-${id} appears exactly once`);
assert.equal(MAP.length, 35);
const cache = new Map();
const text = (f) => { if (!cache.has(f)) cache.set(f, fs.readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8')); return cache.get(f); };
for (const m of MAP) {
  assert.ok(m.tests.length > 0, `T-${m.id} has evidence`);
  for (const [file, title] of m.tests) {
    assert.ok(fs.existsSync(new URL(`../../${file}`, import.meta.url)), `T-${m.id}: ${file} exists`);
    assert.ok(text(file).includes(title), `T-${m.id}: "${title}" is still a test in ${file}`);
  }
  if (m.missing !== undefined) assert.ok(m.missing.length > 20, `T-${m.id}: say what is missing`);
  ok++;
}
const partial = MAP.filter((m) => m.missing !== undefined);
console.log(`ok  - ${ok} of 35 playbook tests have named evidence; ${35 - partial.length} are fully evidenced, ${partial.length} are partial: ${partial.map((m) => `T-${m.id}`).join(', ')}`);
for (const m of partial) console.log(`      T-${m.id} missing: ${m.missing}`);
