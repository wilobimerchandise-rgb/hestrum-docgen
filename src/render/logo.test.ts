// The logo on every document (Playbook 7.6): a mark in the letterhead and a light, staggered watermark behind the text on every page.
// The first group needs no browser. The second prints real PDFs in headless Chromium and measures the pixels with pdftoppm, so "visible but not bold"
// and "the text is not disturbed" are measured, not assumed. Expected values are literals written here, never taken from the code under test.
// If Chromium is missing run once:  npx playwright install chromium     pdftoppm comes with poppler-utils.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { renderPage, WATERMARK_OPACITY, WATERMARK_MARKS, checkLogo } from './template.ts';
import type { Theme } from './template.ts';
import { createPdfEngine } from './engine.ts';
import { loadLogo, DEFAULT_LOGO_FILE } from './logo.ts';

const LOGO = new Uint8Array(fs.readFileSync(DEFAULT_LOGO_FILE));
const BASE: Theme = { brand: '#1f6b3a', brandLight: '#e3f1e8', creditText: null };
const WITH: Theme = { ...BASE, logoPng: LOGO };
const SANDBOX = process.env.ENGINE_TEST_NO_SANDBOX === '1' ? false : true;
const engine = createPdfEngine({ theme: WITH, chromiumSandbox: SANDBOX });
const plain = createPdfEngine({ theme: BASE, chromiumSandbox: SANDBOX });
after(async () => { await engine.close(); await plain.close(); });
const never = new AbortController().signal;

type Line = { sn: number; description: string; qty_milli: string; unit_kobo: string; line_total: string };
const mkLines = (n: number): Line[] => Array.from({ length: n }, (_, i) => ({ sn: i + 1, description: `Item number ${i + 1}`, qty_milli: '1000', unit_kobo: String(10000 + i), line_total: String(10000 + i) }));
const business = { name: 'Hestrum Projects & Services Limited', address: '12 Example Road, Port Harcourt', phone: '+2348030000000', email: 'accounts@example.com', registration_number: 'RC 0000000', tin: '00000000-0001' };
function invoice(lines: Line[]): Record<string, unknown> {
  const total = lines.reduce((a, l) => a + BigInt(l.line_total), 0n).toString();
  return { business, vat: { enabled: false, rate_bp: 750 },
    document: { number: 'INV-2026-0013', issue_date: '2026-11-12', due_date: '2026-11-26', payment_terms_days: 14, notes: null, po_reference: null },
    customer: { name: 'Ade Sons Ltd', billing_address: '45 Sample Street, Port Harcourt', contact_person: null, phone: null, email: null }, lines,
    totals: { subtotal: total, discount: '0', base: total, vat: '0', total },
    bank: { bank_name: 'Example Bank Plc', account_name: 'Hestrum Projects & Services Limited', account_number: '0000000000' }, creator_name: 'Ngozi Eze' };
}
const base = invoice(mkLines(2));
const quote = { ...base, document: { ...(base.document as object), number: 'QUO-2026-0004', valid_until: '2026-12-31' } };
const credit = { ...base, document: { number: 'CN-2026-0002', issue_date: '2026-11-13', invoice_number: 'INV-2026-0013', reason: 'Returned goods' },
  effect_on_invoice: { invoice_total: '20001', earlier_credits: '0', this_credit: '10000', net_invoice: '10001', paid_to_date: '0', balance_due: '10001' } };
const receipt = { business, document: { number: 'RCT-2026-0009', issue_date: '2026-11-14' }, customer: base.customer, creator_name: 'Ngozi Eze',
  payment: { method: 'transfer', paid_on: '2026-11-14', reference: 'TRF-1' },
  applied: [{ sn: 1, invoice_number: 'INV-2026-0013', invoice_total: '20001', earlier_paid: '0', cash: '10000', wht: '0', balance_after: '10001' }],
  totals: { paid_on_this_receipt: '10000', wht: '0', settled: '10000' }, stamp: 'PART PAID' };
const waybill = { business, document: { number: 'WB-2026-0003', issue_date: '2026-11-15', source_type: null, source_number: null }, creator_name: 'Ngozi Eze',
  deliver_to: { name: 'Ade Sons Ltd', address: '45 Sample Street', phone: null }, delivery: { driver_name: 'Musa', vehicle_number: 'ABC123XY', date: '2026-11-16', receiver_name: null },
  lines: [{ sn: 1, description: 'Cement', qty_milli: '10000', unit: 'bags', remarks: null }], totals: { line_count: 1, quantities: [{ unit: 'bags', qty_milli: '10000' }] },
  dispatch: { exceeds_source: false, reason: null }, notes: null };
const TYPES: [string, Record<string, unknown>][] = [['invoice', base], ['quotation', quote], ['credit_note', credit], ['receipt', receipt], ['waybill', waybill]];

// A PNG made by hand: a real header, one empty data chunk and the closing IEND chunk. Enough to be a well-formed container of a chosen size.
function fakePng(w: number, h: number, trailer = true): Uint8Array {
  const b = Buffer.alloc(8 + 25 + (trailer ? 12 : 0));
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8); b.write('IHDR', 12, 'latin1'); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); b[24] = 8; b[25] = 6;
  if (trailer) Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]).copy(b, b.length - 12);
  return new Uint8Array(b);
}

// ---- no browser needed ------------------------------------------------------------------------------------------------------------------------

test('L1 every document type, issued: the letterhead mark and the watermark layer are both there, once each, and nothing is loaded from outside', () => {
  for (const [type, data] of TYPES) {
    const { html } = renderPage({ kind: 'issued', documentType: type, data }, WITH);
    assert.equal(html.split('class="logo"').length - 1, 1, `${type}: one letterhead mark`);
    assert.equal(html.split('class="wm-logo"').length - 1, 1, `${type}: one watermark layer`);
    assert.ok(html.includes('alt="Hestrum Projects &amp; Services Limited logo"'), `${type}: the mark has a text alternative`);
    assert.ok(html.includes(`content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:"`), `${type}: the page still allows no network`);
    assert.ok(!/(src|href)=["']https?:/i.test(html), `${type}: no outside address`);
  }
});

test('L2 a draft preview carries the logo watermark and the DRAFT mark together', () => {
  const draft = { ...base, preview: true, document: { ...(base.document as object), number: null } };
  const { html } = renderPage({ kind: 'preview', documentType: 'invoice', data: draft }, WITH);
  assert.ok(html.includes('class="wm-logo"') && html.includes('<span>DRAFT</span>') && html.includes('class="logo"'));
});

test('L3 with no logo the page is exactly what it was before: absent and null give the same page, with no mark and no layer', () => {
  for (const [type, data] of TYPES) {
    const a = renderPage({ kind: 'issued', documentType: type, data }, BASE).html;
    const b = renderPage({ kind: 'issued', documentType: type, data }, { ...BASE, logoPng: null }).html;
    assert.equal(a, b, type);
    assert.ok(!a.includes('wm-logo"') && !a.includes('class="logo"') && !a.includes('brandrow"'), `${type}: no logo markup`);
  }
});

test('L4 the watermark is light and sits behind the text: opacity 0.1 (never above 0.15, never below 0.05), fixed layer, z-index -1, no clicks, prints backgrounds', () => {
  assert.equal(WATERMARK_OPACITY, 0.1);
  const html = renderPage({ kind: 'issued', documentType: 'invoice', data: base }, WITH).html;
  const rule = /\.wm-logo \{([^}]*)\}/.exec(html)?.[1] ?? '';
  for (const want of ['position: fixed', 'z-index: -1', 'pointer-events: none', 'opacity: 0.1', 'overflow: hidden', 'print-color-adjust: exact']) assert.ok(rule.includes(want), want);
  const opacity = Number(/opacity: ([0-9.]+)/.exec(rule)?.[1]);
  assert.ok(opacity >= 0.05 && opacity <= 0.15, `opacity ${opacity}`);
});

test('L5 the marks are laid out by hand: 24 of them in staggered rows, each wholly inside the 182 by 265 mm printable area, none touching, and the picture is stored only twice in the page (letterhead and watermark)', () => {
  const html = renderPage({ kind: 'issued', documentType: 'invoice', data: base }, WITH).html;
  const placed = [...html.matchAll(/<i style="left:([0-9.]+)mm;top:([0-9.]+)mm"><\/i>/g)].map((m) => ({ x: Number(m[1]), y: Number(m[2]) }));
  assert.equal(placed.length, 24);
  assert.deepEqual(placed, [...WATERMARK_MARKS]);
  assert.equal(html.split('data:image/png;base64,').length - 1, 2, 'one copy in the style rule, one in the letterhead');
  assert.ok(placed.every(({ x, y }) => x >= 0 && y >= 0 && x + 26 <= 182 && y + 26 <= 265), 'inside the printable area');
  for (let i = 0; i < placed.length; i++) for (let j = i + 1; j < placed.length; j++) {
    const d = Math.hypot(placed[i].x - placed[j].x, placed[i].y - placed[j].y);
    assert.ok(d >= 30, `marks ${i} and ${j} are only ${d.toFixed(1)} mm apart`);
  }
  const rows = [...new Set(placed.map((p) => p.y))].sort((p, q) => p - q);
  assert.deepEqual(rows, [3, 36, 69, 102, 135, 168, 201, 234]);
  const firstX = (y: number) => Math.min(...placed.filter((p) => p.y === y).map((p) => p.x));
  assert.deepEqual(rows.map(firstX), [4, 34, 4, 34, 4, 34, 4, 34], 'every second row is moved sideways');
});

test('L6 a bad logo fails the job instead of printing a document without it: not a PNG, truncated, too small, too large, too heavy, wrong type', () => {
  const heavy = new Uint8Array(1_000_001); heavy.set(fakePng(256, 256).subarray(0, 33));
  const bad: [string, unknown][] = [['text', new TextEncoder().encode('not a picture')], ['empty', new Uint8Array(0)], ['no trailer', fakePng(256, 256, false)], ['32 px', fakePng(32, 32)],
    ['5000 px', fakePng(5000, 5000)], ['heavy', heavy], ['string', 'logo.png'], ['array', [1, 2, 3]]];
  for (const [name, png] of bad) {
    assert.throws(() => renderPage({ kind: 'issued', documentType: 'invoice', data: base }, { ...BASE, logoPng: png as Uint8Array }), /TEMPLATE_DATA_INVALID/, name);
    assert.throws(() => checkLogo(png as Uint8Array), /TEMPLATE_DATA_INVALID/, name);
  }
  assert.doesNotThrow(() => checkLogo(fakePng(64, 64)));
  assert.doesNotThrow(() => checkLogo(fakePng(4096, 4096)));
});

test('L7 the shipped logo is a sound square PNG with a clear background, small enough to print fast', () => {
  checkLogo(LOGO);
  assert.ok(LOGO.length < 300_000, `${LOGO.length} bytes`);
  const dv = new DataView(LOGO.buffer, LOGO.byteOffset);
  assert.deepEqual([dv.getUint32(16), dv.getUint32(20)], [256, 256]);
  assert.equal(LOGO[25], 6, 'colour type 6: RGBA, so the corners can be see-through');
});

test('L8 the worker loads the logo from the shipped file by default, from RENDER_LOGO_FILE when set, none on purpose, and refuses a missing or damaged file', () => {
  assert.deepEqual(loadLogo(undefined), LOGO);
  assert.deepEqual(loadLogo('   '), LOGO);
  assert.equal(loadLogo('none'), null);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logo-'));
  try {
    const good = path.join(dir, 'a.png'); fs.writeFileSync(good, fakePng(128, 128));
    assert.equal(loadLogo(good)?.length, fakePng(128, 128).length);
    const junk = path.join(dir, 'b.png'); fs.writeFileSync(junk, 'hello');
    assert.throws(() => loadLogo(junk), /LOGO_INVALID/);
    assert.throws(() => loadLogo(path.join(dir, 'missing.png')), /LOGO_UNREADABLE/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---- real Chromium and real pixels ------------------------------------------------------------------------------------------------------------

/** Renders every page of a PDF to a grey picture (0 black, 255 white) at 72 dpi with pdftoppm and reads it back. */
function pages(pdf: Uint8Array): { w: number; h: number; px: Uint8Array }[] {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wm-'));
  try {
    fs.writeFileSync(path.join(dir, 'in.pdf'), pdf);
    execFileSync('pdftoppm', ['-r', '72', '-gray', path.join(dir, 'in.pdf'), path.join(dir, 'p')]);
    return fs.readdirSync(dir).filter((f) => f.endsWith('.pgm')).sort().map((f) => {
      const buf = fs.readFileSync(path.join(dir, f));
      const m = /^P5\s+(\d+)\s+(\d+)\s+255\s/.exec(buf.subarray(0, 40).toString('latin1'));
      assert.ok(m, 'a binary grey picture');
      const w = Number(m[1]); const h = Number(m[2]);
      return { w, h, px: new Uint8Array(buf.subarray(buf.length - w * h)) };
    });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const region = (p: { w: number; h: number; px: Uint8Array }, x0: number, y0: number, x1: number, y1: number): number[] => {
  const out: number[] = [];
  for (let y = Math.floor(p.h * y0); y < Math.floor(p.h * y1); y++) for (let x = Math.floor(p.w * x0); x < Math.floor(p.w * x1); x++) out.push(p.px[y * p.w + x]);
  return out;
};

test('L9 on paper the watermark is visible but light: in the empty lower half of the page every pixel is lighter than 200 of 255, and at least 5 percent of them are tinted; without the logo that area is pure white', async () => {
  const withLogo = await engine.draw({ kind: 'issued', documentType: 'invoice', data: base }, never);
  const without = await plain.draw({ kind: 'issued', documentType: 'invoice', data: base }, never);
  assert.equal(withLogo.pageCount, 1);
  const a = pages(withLogo.pdf)[0]; const b = pages(without.pdf)[0];
  assert.deepEqual([a.w, a.h], [595, 842], 'A4 at 72 dpi');
  const empty = [0.08, 0.62, 0.92, 0.9] as const;                         // below the totals, above the footer: nothing is printed here
  const control = region(b, ...empty);
  assert.equal(Math.min(...control), 255, 'the control area is blank');
  const px = region(a, ...empty);
  const tinted = px.filter((v) => v < 252).length / px.length;
  assert.ok(Math.min(...px) >= 200, `too bold: darkest pixel ${Math.min(...px)}`);
  assert.ok(Math.min(...px) <= 245, `too faint: darkest pixel ${Math.min(...px)}`);
  assert.ok(tinted >= 0.05, `too faint: only ${(tinted * 100).toFixed(1)} percent of the area is tinted`);
});

test('L10 the text is untouched: same words, same page count with and without the logo, and text stays black on top of the pattern', async () => {
  const lines = mkLines(8);
  for (const [type, data] of [['invoice', invoice(lines)], ...TYPES.slice(1)] as [string, Record<string, unknown>][]) {
    const a = await engine.draw({ kind: 'issued', documentType: type, data }, never);
    const b = await plain.draw({ kind: 'issued', documentType: type, data }, never);
    assert.equal(a.text.replace(/\s+/g, ' '), b.text.replace(/\s+/g, ' '), type);
    assert.equal(a.pageCount, b.pageCount, type);
  }
  const d = await engine.draw({ kind: 'issued', documentType: 'invoice', data: invoice(lines) }, never);
  const table = region(pages(d.pdf)[0], 0.07, 0.3, 0.93, 0.5);
  assert.ok(Math.min(...table) <= 40, `text must stay near black, darkest ${Math.min(...table)}`);
});

test('L11 every page of a long document carries the watermark, the dark text is the same with and without it, and the file is not bloated by repeating the picture', async () => {
  const data = invoice(mkLines(70));
  const withLogo = await engine.draw({ kind: 'issued', documentType: 'invoice', data }, never);
  const without = await plain.draw({ kind: 'issued', documentType: 'invoice', data }, never);
  assert.ok(withLogo.pageCount >= 2, `pages ${withLogo.pageCount}`);
  assert.equal(withLogo.pageCount, without.pageCount);
  const a = pages(withLogo.pdf); const b = pages(without.pdf);
  assert.equal(a.length, withLogo.pageCount);
  for (let i = 0; i < a.length; i++) {
    // The letterhead mark makes the first band a little taller, so the text below may sit up to a millimetre lower. To judge only the watermark, ignore
    // everything within 4 pixels of dark text or lines in either picture, and the letterhead band.
    const { w, h } = a[i];
    const dark = new Uint8Array(w * h);
    for (let k = 0; k < w * h; k++) if (a[i].px[k] < 150 || b[i].px[k] < 150) dark[k] = 1;
    const near = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (dark[y * w + x]) {
      for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) { const yy = y + dy; const xx = x + dx; if (yy >= 0 && yy < h && xx >= 0 && xx < w) near[yy * w + xx] = 1; }
    }
    let tinted = 0; let darkest = 255; let free = 0;
    for (let k = 0; k < w * h; k++) {
      if (near[k] || (i === 0 && Math.floor(k / w) < h * 0.14)) continue;
      free++; const v = a[i].px[k];
      if (v < 252) tinted++;
      if (v < darkest) darkest = v;
    }
    assert.ok(free > 100_000, `page ${i + 1}: only ${free} pixels of open paper to judge`);
    assert.ok(tinted / free > 0.04, `page ${i + 1}: only ${(100 * tinted / free).toFixed(1)} percent of open paper is tinted`);
    assert.ok(darkest >= 200, `page ${i + 1}: too bold, darkest pixel on open paper ${darkest}`);
  }
  assert.ok(withLogo.pdf.length - without.pdf.length < 250_000, `the logo adds ${withLogo.pdf.length - without.pdf.length} bytes`);
});

test('L12 a draft preview shows both the DRAFT mark and the logo pattern; all five document types print with the logo and keep their own words', async () => {
  const draft = { ...base, preview: true, document: { ...(base.document as object), number: null } };
  const d = await engine.draw({ kind: 'preview', documentType: 'invoice', data: draft }, never);
  assert.ok(d.text.replace(/\s+/g, '').includes('DRAFT'));
  const wants: Record<string, string> = { invoice: 'INVOICE', quotation: 'QUOTATION', credit_note: 'CREDITNOTE', receipt: 'RECEIPT', waybill: 'WAYBILL' };
  for (const [type, data] of TYPES) {
    const r = await engine.draw({ kind: 'issued', documentType: type, data }, never);
    assert.equal(r.pageCount, 1, type);
    assert.ok(r.text.replace(/\s+/g, '').includes(wants[type]), type);
    assert.ok(Buffer.from(r.pdf).toString('latin1').includes('/Subtype /Image') || Buffer.from(r.pdf).toString('latin1').includes('/Subtype/Image'), `${type}: the PDF holds the picture`);
  }
});
