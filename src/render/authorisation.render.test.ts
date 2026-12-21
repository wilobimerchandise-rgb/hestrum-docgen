// Tests for the authorisation block (Playbook 11.11 step 4; T-69, T-72, T-74, T-76 to T-80, T-88), run against a real headless Chromium.
// If this file fails with a message about a missing browser, run once:  npx playwright install chromium
//
// How the layout is measured: every PDF is also turned into a picture with pdftoppm (poppler), and the signature (a solid blue test picture) and
// the stamp (a solid red test colour) are found by their colour in that picture. Text positions come from the PDF itself (pdf.js).
// Expected values are literals written here (75 mm, 28 mm, 6 mm, 200 dpi arithmetic done by hand), never read back from the template.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import sharp from 'sharp';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { createPdfEngine } from './engine.ts';
import { renderPage, signatureSizeMm, pngSize } from './template.ts';
import type { Theme } from './template.ts';
import { buildStampSpec } from './stamp.ts';

const THEME: Theme = { brand: '#1f6b3a', brandLight: '#e3f1e8', creditText: null };
const SANDBOX = process.env.ENGINE_TEST_NO_SANDBOX === '1' ? false : true;
const engine = createPdfEngine({ theme: THEME, chromiumSandbox: SANDBOX });
after(async () => { await engine.close(); });
const never = new AbortController().signal;
const flat = (s: string) => s.replace(/\s+/g, '');
const RED = '#b00020';                                                // a stamp colour that cannot be confused with the green table headers
const SIG_HASH = 'a'.repeat(64);                                     // the template only needs a well-formed hash; the worker checks the real one

// ------------------------------------------------------------------------------------------------------------- builders
async function solidPng(w: number, h: number, rgba: [number, number, number, number] = [0, 0, 255, 255]): Promise<Uint8Array> {
  const raw = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) raw.set(rgba, i * 4);
  return new Uint8Array(await sharp(raw, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer());
}

type Line = { sn: number; description: string; qty_milli: string; unit_kobo: string; line_total: string };
const mkLines = (n: number): Line[] => Array.from({ length: n }, (_, i) => ({ sn: i + 1, description: `Item number ${i + 1}`, qty_milli: '1000', unit_kobo: '10000', line_total: '10000' }));
const business = { name: 'Hestrum Projects & Services Limited', address: '12 Example Road, Port Harcourt', phone: '+2348030000000', email: 'accounts@example.com', registration_number: 'RC 0000000', tin: '00000000-0001' };
const customer = { name: 'Ade Sons Ltd', billing_address: '45 Sample Street, Port Harcourt', contact_person: null, phone: null, email: null };

type AuthOpts = { sig?: string | null; showSig?: boolean; showStamp?: boolean; owner?: string; stampName?: string; status?: 'PAID' | 'PART PAID' | 'ISSUED'; date?: string };
function auth(o: AuthOpts = {}): Record<string, unknown> {
  const showStamp = o.showStamp ?? true;
  return {
    signature_sha256: o.sig === undefined ? SIG_HASH : o.sig, show_signature: o.showSig ?? true, show_stamp: showStamp, owner_name: o.owner ?? 'Chinedu Okeke',
    stamp: showStamp ? buildStampSpec({ businessName: 'Hestrum Projects & Services Limited', stampName: o.stampName, status: o.status ?? 'ISSUED', date: o.date ?? '2026-11-12', colour: RED }) : null,
  };
}

function invoice(n: number, a?: Record<string, unknown> | null): Record<string, unknown> {
  const lines = mkLines(n); const total = String(10000 * n);
  return { business, vat: { enabled: false, rate_bp: 750 }, document: { number: 'INV-2026-0013', issue_date: '2026-11-12', due_date: '2026-11-26', payment_terms_days: 14, notes: null, po_reference: null },
    customer, lines, totals: { subtotal: total, discount: '0', base: total, vat: '0', total }, bank: { bank_name: 'Example Bank Plc', account_name: 'Hestrum', account_number: '0000000000' },
    creator_name: 'Ngozi Eze', ...(a === null ? {} : { authorisation: a ?? auth() }) };
}
function waybill(n: number, a?: Record<string, unknown> | null): Record<string, unknown> {
  const lines = Array.from({ length: n }, (_, i) => ({ sn: i + 1, description: `Cement grade ${i + 1}`, qty_milli: '10000', unit: 'bags', remarks: null }));
  return { business, document: { number: 'WB-2026-0003', issue_date: '2026-11-12', source_type: null, source_number: null }, creator_name: 'Ngozi Eze',
    deliver_to: { name: 'Ade Sons Ltd', address: '45 Sample Street', phone: null }, delivery: { driver_name: 'Musa', vehicle_number: 'ABC123XY', date: '2026-11-16', receiver_name: null },
    lines, totals: { line_count: n, quantities: [{ unit: 'bags', qty_milli: String(10000 * n) }] }, dispatch: { exceeds_source: false, reason: null }, notes: null,
    ...(a === null ? {} : { authorisation: a ?? auth() }) };
}
function receipt(a?: Record<string, unknown> | null, status: 'PAID' | 'PART PAID' = 'PART PAID'): Record<string, unknown> {
  return { business, document: { number: 'RCT-2026-0009', issue_date: '2026-11-12' }, customer, creator_name: 'Ngozi Eze', payment: { method: 'transfer', paid_on: '2026-11-12', reference: 'TRF-1' },
    applied: [{ sn: 1, invoice_number: 'INV-2026-0013', invoice_total: '20001', earlier_paid: '0', cash: '10000', wht: '0', balance_after: '10001' }],
    totals: { paid_on_this_receipt: '10000', wht: '0', settled: '10000' }, stamp: status, ...(a === null ? {} : { authorisation: a ?? auth({ status }) }) };
}
function creditNote(a?: Record<string, unknown> | null): Record<string, unknown> {
  const base = invoice(2, null);
  return { ...base, document: { number: 'CN-2026-0002', issue_date: '2026-11-12', invoice_number: 'INV-2026-0013', reason: 'Returned goods' },
    effect_on_invoice: { invoice_total: '20000', earlier_credits: '0', this_credit: '10000', net_invoice: '10000', paid_to_date: '0', balance_due: '10000' },
    ...(a === null ? {} : { authorisation: a ?? auth() }) };
}
const draw = (type: string, data: Record<string, unknown>, png?: Uint8Array, kind: 'issued' | 'preview' = 'issued') =>
  engine.draw({ kind, documentType: type, data, ...(png ? { assets: { signaturePng: png } } : {}) }, never);

// ------------------------------------------------------------------------------------------------------------ measuring
const MM = 25.4;
type Box = { x0: number; y0: number; x1: number; y1: number };                    // millimetres from the top left of the page
type Raster = { w: number; h: number; dpi: number; rgb: Buffer };

function rasterise(pdf: Uint8Array, dpi: number): Raster[] {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'authz-'));
  try {
    fs.writeFileSync(path.join(dir, 'in.pdf'), pdf);
    execFileSync('pdftoppm', ['-r', String(dpi), path.join(dir, 'in.pdf'), path.join(dir, 'pg')], { stdio: 'pipe' });
    return fs.readdirSync(dir).filter((f) => f.startsWith('pg-') && f.endsWith('.ppm')).sort((a, b) => Number(/(\d+)\.ppm$/.exec(a)![1]) - Number(/(\d+)\.ppm$/.exec(b)![1])).map((f) => {
      const b = fs.readFileSync(path.join(dir, f));
      const m = /^P6\s+(\d+)\s+(\d+)\s+255\s/.exec(b.subarray(0, 40).toString('latin1'));
      if (!m) throw new Error('PPM_UNREADABLE');
      return { w: Number(m[1]), h: Number(m[2]), dpi, rgb: b.subarray(m[0].length) };
    });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const isBlue = (r: number, g: number, b: number) => b > 200 && r < 80 && g < 80;
const isRed = (r: number, g: number, b: number) => r > 120 && g < 70 && b < 90;
function colourBox(pg: Raster, pred: (r: number, g: number, b: number) => boolean): Box | null {
  let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1;
  for (let y = 0; y < pg.h; y++) for (let x = 0; x < pg.w; x++) {
    const i = (y * pg.w + x) * 3;
    if (pred(pg.rgb[i], pg.rgb[i + 1], pg.rgb[i + 2])) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  if (x1 < 0) return null;
  const k = MM / pg.dpi;
  return { x0: x0 * k, y0: y0 * k, x1: (x1 + 1) * k, y1: (y1 + 1) * k };
}

type Item = { str: string; x: number; base: number };                            // x and baseline in millimetres from the top left
async function textItems(pdf: Uint8Array): Promise<Item[][]> {
  const task = pdfjs.getDocument({ data: new Uint8Array(pdf), useSystemFonts: false, enableXfa: false, verbosity: 0 });
  const doc = await task.promise;
  try {
    const out: Item[][] = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n); const height = page.view[3];
      const c = await page.getTextContent();
      out.push(c.items.flatMap((it) => ('str' in it && it.str.trim() !== '' ? [{ str: it.str, x: (it.transform[4] * MM) / 72, base: ((height - it.transform[5]) * MM) / 72 }] : [])));
      page.cleanup();
    }
    return out;
  } finally { await task.destroy(); }
}
const pageText = (items: Item[]) => flat(items.map((i) => i.str).join(' '));
const near = (a: number, b: number, tol: number, msg: string) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a.toFixed(2)} vs ${b} (±${tol})`);
// The stamp is rotated, so pdf.js may read its rows interleaved. Its text is therefore checked as a set of letters: every letter of the wanted
// text must appear on the page at least as often as it is wanted. (That the stamp really is drawn, and where, is checked by its colour.)
function hasLetters(pageText: string, wanted: string): boolean {
  const have = new Map<string, number>(); for (const ch of pageText) have.set(ch, (have.get(ch) ?? 0) + 1);
  const need = new Map<string, number>(); for (const ch of flat(wanted)) need.set(ch, (need.get(ch) ?? 0) + 1);
  return [...need].every(([ch, n]) => (have.get(ch) ?? 0) >= n);
}
const FOOTER_FROM_MM = 275;                                                      // the printed footer sits below this line

// ----------------------------------------------------------------------------------------------------------- pure rules
test('R1 signature size: at most 28 mm tall, at most the 75 mm box wide, aspect kept, never above 200 dpi', () => {
  // 600x200 px: 200 dpi allows 25.4 mm tall and 76.2 mm wide, which is wider than the box, so it is scaled to 75 mm wide and 25 mm tall.
  assert.deepEqual(signatureSizeMm(600, 200), { w: 75, h: 25 });
  // 300x300 px: 200 dpi would allow 38.1 mm, the cap is 28 mm.
  assert.deepEqual(signatureSizeMm(300, 300), { w: 28, h: 28 });
  // 100x40 px: 200 dpi allows only 5.08 mm tall, so it is NOT enlarged to fill the box.
  assert.deepEqual(signatureSizeMm(100, 40), { w: 12.7, h: 5.08 });
  // A very wide picture is limited by the box width, with the aspect ratio kept.
  const wide = signatureSizeMm(900, 100);
  assert.equal(wide.w, 75); near(wide.h, 8.333, 0.002, 'height of a 9:1 picture');
  assert.throws(() => pngSize(new Uint8Array(40)), /SIGNATURE_ASSET_INVALID/);
  assert.throws(() => pngSize(new Uint8Array([1, 2, 3])), /SIGNATURE_ASSET_INVALID/);
});

test('R2 the page asks for colours to print exactly as drawn (forced colour adjustment off) and keeps the block whole', () => {
  const html = renderPage({ kind: 'issued', documentType: 'invoice', data: invoice(2, auth({ showSig: false })) }, THEME).html;
  assert.ok(/print-color-adjust:\s*exact/.test(html) && /forced-color-adjust:\s*none/.test(html));
  assert.ok(/class="closing keep"/.test(html) && /class="auth keep"/.test(html));
});

// ---------------------------------------------------------------------------------------------------------------- PDFs
test('R3 (T-69, T-74) invoice: the signature picture is centred above a dotted line at the bottom left, sized by the rules; the stamp is at the bottom right; at least 6 mm clear of the text above', async () => {
  const png = await solidPng(600, 200);
  const d = await draw('invoice', invoice(2), png);
  assert.equal(d.pageCount, 1);
  const [pg] = rasterise(d.pdf, 100);
  const sig = colourBox(pg, isBlue); const stamp = colourBox(pg, isRed);
  assert.ok(sig && stamp, 'signature and stamp must both print');
  near(sig.x1 - sig.x0, 75, 0.8, 'signature width'); near(sig.y1 - sig.y0, 25, 0.8, 'signature height');
  near(sig.x0, 14, 1, 'signature starts at the left margin');
  assert.ok(stamp.x0 > sig.x1, 'the stamp is to the right of the signature, not over it');
  assert.ok(stamp.x1 <= 210 - 14 + 1, 'the stamp stays inside the right margin');
  assert.ok(stamp.x1 - stamp.x0 <= 64.5 && stamp.y1 - stamp.y0 <= 36.5, 'the stamp stays inside its 64 mm by 36 mm area');
  // The text above the block ends at least 6 mm above the picture.
  const [items] = await textItems(d.pdf);
  const above = items.filter((i) => i.base < sig.y0 && i.base < FOOTER_FROM_MM);
  const lowest = Math.max(...above.map((i) => i.base));
  assert.ok(sig.y0 - lowest >= 6, `clearance ${(sig.y0 - lowest).toFixed(2)} mm`);
  // Nothing from the document body sits inside the block's rows, except the block's own name and date lines.
  const t = pageText(items);
  for (const want of ['Name:ChineduOkeke', 'Date:12November2026']) assert.ok(t.includes(want), `missing ${want}`);
  assert.ok(hasLetters(t, 'HESTRUMPROJECTS&SERVICESLIMITEDISSUED•12NOV2026'), 'stamp text');
  const bodyBelow = items.filter((i) => i.base > sig.y0 && i.base < FOOTER_FROM_MM && !/^(Name:|Date:)/.test(i.str) && i.x < 100);
  assert.ok(bodyBelow.every((i) => /^(Name:|Date:|Chinedu|Okeke|12|November|2026)/.test(i.str) || i.x > 100), `unexpected text inside the block: ${bodyBelow.map((i) => i.str).join('|')}`);
});

test('R4 the picture is never enlarged beyond 200 dpi and never taller than 28 mm (in the printed PDF)', async () => {
  for (const [w, h, wantW, wantH] of [[300, 300, 28, 28], [100, 40, 12.7, 5.08]] as const) {
    const d = await draw('invoice', invoice(2), await solidPng(w, h));
    const sig = colourBox(rasterise(d.pdf, 200)[0], isBlue);
    assert.ok(sig, `${w}x${h}`);
    near(sig.x1 - sig.x0, wantW, 0.5, `${w}x${h} width`); near(sig.y1 - sig.y0, wantH, 0.5, `${w}x${h} height`);
  }
});

test('R5 no signature, or the switch OFF: only the dotted line and the Name and Date lines print, with no picture; stamp OFF removes the stamp box', async () => {
  const cases: [string, Record<string, unknown>, Uint8Array | undefined][] = [
    ['sig hash none', auth({ sig: null }), undefined],
    ['switch off with a picture on file', auth({ showSig: false }), undefined],
  ];
  for (const [name, a, png] of cases) {
    const d = await draw('invoice', invoice(2, a), png);
    const [pg] = rasterise(d.pdf, 100);
    assert.equal(colourBox(pg, isBlue), null, `${name}: no picture`);
    assert.ok(colourBox(pg, isRed), `${name}: the stamp still prints`);
    assert.ok(pageText((await textItems(d.pdf))[0]).includes('Name:ChineduOkeke'), name);
  }
  const off = await draw('invoice', invoice(2, auth({ showStamp: false })), await solidPng(600, 200));
  assert.equal(colourBox(rasterise(off.pdf, 100)[0], isRed), null, 'stamp OFF: no stamp box');
  assert.ok(colourBox(rasterise(off.pdf, 100)[0], isBlue), 'signature stays');
  assert.ok(!pageText((await textItems(off.pdf))[0]).includes('•12NOV2026'), 'no stamp text when the stamp is off');
  // A picture the snapshot says to show but that was not supplied is a failure, never a silent blank.
  await assert.rejects(() => draw('invoice', invoice(2), undefined), /SIGNATURE_ASSET_MISSING/);
  await assert.rejects(() => draw('invoice', invoice(2), new Uint8Array(50)), /SIGNATURE_ASSET_INVALID/);
});

test('R6 (T-77) a draft preview shows two empty outlined boxes with "Added when issued", and no signature, stamp, name or date', async () => {
  const lines = mkLines(2); const total = '20000';
  const preview = { preview: true, business, vat: { enabled: false, rate_bp: 750 }, document: { number: null, notes: null, po_reference: null, payment_terms_days: 14, due_date: null }, customer, lines,
    totals: { subtotal: total, discount: '0', base: total, vat: '0', total }, bank: { bank_name: 'Example Bank Plc', account_name: 'Hestrum', account_number: '0000000000' }, creator_name: 'Ngozi Eze' };
  const d = await draw('invoice', preview, undefined, 'preview');
  const t = flat(d.text);
  assert.equal(t.split('Addedwhenissued').length - 1, 2);
  assert.ok(t.includes('DRAFT') && !t.includes('Name:') && !t.includes('•12NOV'));
  const [pg] = rasterise(d.pdf, 100);
  assert.equal(colourBox(pg, isBlue), null); assert.equal(colourBox(pg, isRed), null);
});

test('R7 (T-78) every document type prints the signature and the stamp: invoice, quotation, receipt, credit note, waybill; the waybill adds the receiver line and has no money', async () => {
  const png = await solidPng(600, 200);
  const quote = { ...invoice(2), document: { number: 'QUO-2026-0004', issue_date: '2026-11-12', valid_until: '2026-12-31', notes: null } };
  const cases: [string, Record<string, unknown>, string][] = [
    ['invoice', invoice(2), 'ISSUED•12NOV2026'], ['quotation', quote, 'ISSUED•12NOV2026'], ['receipt', receipt(), 'PARTPAID•12NOV2026'],
    ['credit_note', creditNote(), 'ISSUED•12NOV2026'], ['waybill', waybill(3), 'ISSUED•12NOV2026'],
  ];
  for (const [type, data, stamp] of cases) {
    const d = await draw(type, data, png);
    const [pg] = rasterise(d.pdf, 100);
    assert.ok(colourBox(pg, isBlue), `${type}: signature`); assert.ok(colourBox(pg, isRed), `${type}: stamp`);
    const t = flat(d.text);
    for (const want of ['Name:ChineduOkeke', 'Date:12November2026']) assert.ok(t.includes(want), `${type}: missing ${want}`);
    assert.ok(hasLetters(t, `HESTRUMPROJECTS&SERVICESLIMITED${stamp}`), `${type}: stamp text ${stamp}`);
    assert.equal(t.includes('Goodsreceivedingoodcondition.'), type === 'waybill', `${type}: receiver line`);
    if (type === 'waybill') { assert.ok(!t.includes('₦'), 'the waybill has no money'); assert.equal(t.split('Goodsreceivedingoodcondition.').length - 1, 1); }
  }
  const paid = await draw('receipt', receipt(auth({ status: 'PAID' }), 'PAID'), png);
  assert.ok(hasLetters(flat(paid.text), 'PAID•12NOV2026') && !flat(paid.text).includes('PARTPAID'));
});

test('R8 (T-72) Nigerian letters in the owner name and the stamp print in Inter with no fallback font and no missing-glyph boxes', async () => {
  const a = auth({ owner: 'Ọbụ Ẹzẹ Ịkpọ', stampName: 'Ọgụ Ẹzị Enterprises' });
  const d = await draw('invoice', invoice(2, a), await solidPng(600, 200));
  const t = flat(d.text);
  assert.ok(t.includes('Name:ỌbụẸzẹỊkpọ'), 'owner name letters');
  assert.ok(hasLetters(t, 'ỌGỤẸZỊENTERPRISES'), 'stamp letters (Ọ, Ụ, Ẹ, Ị)');
  const names = [...new Set([...Buffer.from(d.pdf).toString('latin1').matchAll(/\/BaseFont\s*\/([A-Za-z0-9+_-]+)/g)].map((m) => m[1]))];
  assert.ok(names.length >= 2 && names.every((n) => /^[A-Z]{6}\+Inter-(Regular|Bold)$/.test(n)), `fonts: ${names}`);
  assert.ok(!/\uFFFD/.test(d.text));
});

test('R9 (T-76) an old snapshot with no authorisation key prints exactly as before: no block, the old receiver line, the old receipt stamp; the same snapshot prints the same text twice', async () => {
  const wb = await draw('waybill', waybill(3, null));
  const t = flat(wb.text);
  assert.ok(t.includes('Goodsreceivedingoodcondition.') && !t.includes('Name:Chinedu') && !t.includes('Addedwhenissued'));
  assert.equal(colourBox(rasterise(wb.pdf, 100)[0], isRed), null);
  const rc = await draw('receipt', receipt(null));
  assert.ok(flat(rc.text).includes('PARTPAID') && !flat(rc.text).includes('Name:Chinedu'));
  const inv1 = await draw('invoice', invoice(2, null)); const inv2 = await draw('invoice', invoice(2, null));
  assert.equal(inv1.text, inv2.text);
  assert.ok(!flat(inv1.text).includes('Name:Chinedu') && !flat(inv1.text).includes('Addedwhenissued'));
});

test('R10 (T-79, T-88) a waybill of 1, 50, 100 and 500 items: no blank pages, the block is whole, on the last page only, never alone, with the last rows and the totals', async () => {
  const png = await solidPng(600, 200);
  for (const n of [1, 50, 100, 500]) {
    const d = await draw('waybill', waybill(n), png);
    const pages = await textItems(d.pdf);
    const rasters = rasterise(d.pdf, 50);
    assert.equal(rasters.length, d.pageCount);
    const withSig = rasters.map((r, i) => (colourBox(r, isBlue) ? i : -1)).filter((i) => i >= 0);
    const withStamp = rasters.map((r, i) => (colourBox(r, isRed) ? i : -1)).filter((i) => i >= 0);
    assert.deepEqual(withSig, [d.pageCount - 1], `${n}: signature on the last page only`);
    assert.deepEqual(withStamp, [d.pageCount - 1], `${n}: stamp on the last page only`);
    for (let p = 0; p < pages.length; p++) assert.ok(pages[p].length >= 8, `${n}: page ${p + 1} is not blank`);
    const last = pageText(pages[pages.length - 1]);
    for (const want of [`Cementgrade${n}`, 'Totallines', 'Totalquantity', 'Goodsreceivedingoodcondition.', 'Name:ChineduOkeke']) assert.ok(last.includes(want), `${n}: last page lacks ${want}`);
    const sig = colourBox(rasters[rasters.length - 1], isBlue)!; const stamp = colourBox(rasters[rasters.length - 1], isRed)!;
    assert.ok(stamp.y1 <= FOOTER_FROM_MM && sig.y1 <= FOOTER_FROM_MM, `${n}: the block ends above the footer`);
    const receiver = pages[pages.length - 1].find((i) => /^Goods received/.test(i.str));
    assert.ok(receiver && receiver.base > Math.max(sig.y1, stamp.y1) - 1, `${n}: the receiver line is below the boxes`);
    // Each item description once, in order.
    const all = pages.map(pageText).join('');
    let at = 0;
    for (let i = 1; i <= n; i += Math.max(1, Math.floor(n / 25))) { const k = all.indexOf(`Cementgrade${i}1`, at); assert.ok(k >= 0, `${n}: item ${i} missing or out of order`); at = k; }
    assert.ok(!flat(d.text).includes('₦'));
  }
});

test('R11 (T-80) invoices of 10 to 40 lines: wherever the block does not fit under the totals it moves whole, with the totals and the last row, never alone', async () => {
  const png = await solidPng(600, 200);
  let firstTwoPage = -1;
  for (let n = 10; n <= 40; n++) {
    const d = await draw('invoice', invoice(n), png);
    const pages = await textItems(d.pdf); const rasters = rasterise(d.pdf, 50);
    const sigPages = rasters.map((r, i) => (colourBox(r, isBlue) ? i : -1)).filter((i) => i >= 0);
    assert.deepEqual(sigPages, [d.pageCount - 1], `${n} lines: signature on the last page only`);
    const lastPage = pageText(pages[pages.length - 1]);
    assert.ok(lastPage.includes('Amountinwords:') && lastPage.includes(`Itemnumber${n}`), `${n} lines: the last page holds the totals and the last row, so the block is never alone`);
    assert.ok(lastPage.includes('Name:ChineduOkeke'), `${n} lines`);
    const sig = colourBox(rasters[rasters.length - 1], isBlue)!;
    const above = pages[pages.length - 1].filter((i) => i.base < sig.y0 && i.base < FOOTER_FROM_MM);
    assert.ok(sig.y0 - Math.max(...above.map((i) => i.base)) >= 6, `${n} lines: at least 6 mm below the text above`);
    if (d.pageCount === 2 && firstTwoPage < 0) firstTwoPage = n;
  }
  assert.ok(firstTwoPage > 10 && firstTwoPage < 40, `the one page to two page change must happen inside the range (it happened at ${firstTwoPage})`);
});

test('R12 (T-79, T-80) waybills of 40 to 60 items (where the first draft of this layout failed): the block, the receiver line, the totals and the last row always share the last page, with no extra page', async () => {
  const png = await solidPng(600, 200);
  for (let n = 40; n <= 60; n++) {
    const d = await draw('waybill', waybill(n), png);
    const pages = await textItems(d.pdf);
    const rasters = rasterise(d.pdf, 50);
    const last = pageText(pages[pages.length - 1]);
    for (const want of [`Cementgrade${n}`, 'Totallines', 'Name:ChineduOkeke', 'Goodsreceivedingoodcondition.']) assert.ok(last.includes(want), `${n} items: the last page lacks ${want}`);
    assert.deepEqual(rasters.map((r, i) => (colourBox(r, isBlue) ? i : -1)).filter((i) => i >= 0), [d.pageCount - 1], `${n} items: signature on the last page only`);
    for (const p of pages.slice(0, -1)) assert.ok(!pageText(p).includes('Goodsreceivedingoodcondition.') && !pageText(p).includes('Totallines'), `${n} items: nothing of the closing part on an earlier page`);
    assert.ok(pages[pages.length - 1].filter((i) => /^Cement grade/.test(i.str)).length >= 1, `${n} items: the last page is not made only of the closing part`);
  }
});

test('R13 a malformed authorisation object is refused, never half drawn: wrong keys, bad hash, stamp present when off or missing when on, a stamp from another layout', () => {
  const good = auth();
  const bad: [string, Record<string, unknown>][] = [
    ['extra key', { ...good, extra: 1 }], ['missing key', Object.fromEntries(Object.entries(good).filter(([k]) => k !== 'owner_name'))],
    ['short hash', { ...good, signature_sha256: 'abc' }], ['upper-case hash', { ...good, signature_sha256: 'A'.repeat(64) }],
    ['switch not boolean', { ...good, show_signature: 'yes' }], ['stamp on but missing', { ...good, stamp: null }],
    ['stamp off but present', { ...auth({ showStamp: false }), stamp: good.stamp }],
  ];
  for (const [name, a] of bad) { try { renderPage({ kind: 'issued', documentType: 'invoice', data: invoice(2, a), assets: { signaturePng: new Uint8Array(1) } }, THEME); assert.fail(name + ' did not throw'); } catch (e) { assert.match(String((e as Error).message), /TEMPLATE_DATA_INVALID/, name); } }
  const tampered = { ...auth({ showSig: false }), stamp: { ...(good.stamp as object), layout_version: 'stamp-v0' } };
  assert.throws(() => renderPage({ kind: 'issued', documentType: 'invoice', data: invoice(2, tampered) }, THEME), /STAMP_LAYOUT_UNKNOWN/);
  const injected = { ...auth({ showSig: false }), stamp: { ...(good.stamp as object), colour: '#fff;} body{display:none' } };
  assert.throws(() => renderPage({ kind: 'issued', documentType: 'invoice', data: invoice(2, injected) }, THEME), /STAMP_SPEC_INVALID/);
  const hostile = renderPage({ kind: 'issued', documentType: 'invoice', data: invoice(2, auth({ showSig: false, owner: '<img src=x onerror=alert(1)>' })) }, THEME).html;
  assert.ok(!hostile.includes('<img src=x') && hostile.includes('&lt;img src=x onerror=alert(1)&gt;'), 'the owner name is text, never markup');
});
