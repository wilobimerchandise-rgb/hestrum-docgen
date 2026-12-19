// Tests for the auto-stamp (Playbook 11.11 step 3; T-70 to T-75, the drawing side). Run with: node --test src/render/stamp.test.ts
// The pure checks need nothing but Node. The drawing checks run in a REAL Chromium (the one the PDF worker uses) and in a real PDF made by it:
// widths and glyphs are measured by the browser, never read back from the code under test. Expected values are literals or are worked out here.
// The stamp itself is not yet spliced into the issue functions or the PDF template (step 4), so nothing here proves a whole document.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright';
import type { Browser, Page } from 'playwright';
import {
  buildStampSpec, dateText, fitName, measureMaxNameLength, normaliseName, parseStampSpec, referenceName, renderStampSvg, statusFor, stampFitRecord,
  NOT_SET_TEXT, PT_MM, TEXT_W_MM, STAMP_LAYOUT_VERSION, STATUS_TEXTS, pinnedFont, rowWidthMm,
} from './stamp.ts';
import { readFontWidths, STAMP_SUBSETS } from './stamp-font.ts';
import { interFontCss, readPdf, withFonts } from './engine.ts';

const SANDBOX = process.env.ENGINE_TEST_NO_SANDBOX === '1' ? false : true;
const GREEN = '#1f6b3a';
const NIGERIAN = ['Ọ', 'Ẹ', 'Ṣ', 'Ụ', 'Ị', 'Ń', '&', "'", '’'];
const EXAMPLE = 'Hestrum Projects & Services Limited';
const spec = (over: Partial<Parameters<typeof buildStampSpec>[0]> = {}) => buildStampSpec({ businessName: EXAMPLE, status: 'PAID', date: '2026-09-24', colour: GREEN, ...over });

// ------------------------------------------------------------------------------------------------ pure checks
test('P1 names are made capitals by the English rule, spaces collapse, and Nigerian letters are composed into one character', () => {
  assert.equal(normaliseName('  hestrum   projects &\tservices\nlimited '), 'HESTRUM PROJECTS & SERVICES LIMITED');
  assert.equal(normaliseName('ọlá ẹ ṣ ụ ị ń'), 'ỌLÁ Ẹ Ṣ Ụ Ị Ń');
  assert.equal(normaliseName('O\u0323'), '\u1ECC');                                     // O plus a combining dot below becomes the single letter Ọ
  assert.equal(normaliseName('Ọ'.normalize('NFD')).length, 1);
  assert.equal(normaliseName('i'), 'I');                                                  // English rule: no Turkish dotted capital
  assert.equal(normaliseName('   '), '');
});

test('P2 (T-70, the numbers) a 60 to 70 character name takes two rows, never below 7 pt, and the playbook example splits as the playbook shows it', () => {
  for (const n of [60, 65, 70]) {
    const r = fitName(referenceName(n));
    assert.ok(r.ok, `${n} characters`);
    if (r.ok) assert.ok(r.rows.length === 2 && r.sizePt >= 7 && r.sizePt <= 16, `${n}: ${r.rows.length} rows at ${r.sizePt} pt`);
  }
  const ex = fitName(EXAMPLE);
  assert.ok(ex.ok);
  if (ex.ok) assert.deepEqual(ex.rows, ['HESTRUM PROJECTS &', 'SERVICES LIMITED']);   // the example in section 11.11: HESTRUM PROJECTS & / SERVICES LIMITED
  if (ex.ok) assert.equal(ex.sizePt, 13.25);                                           // worked by hand: 'SERVICES LIMITED' is the wider row and stops fitting 54 mm above 13.25 pt
  const one = fitName('Acme');
  assert.ok(one.ok);
  if (one.ok) assert.deepEqual([one.rows, one.sizePt], [['ACME'], 16]);                 // a short name stays on one row at the full 16 pt
  const steps = fitName(EXAMPLE);
  if (steps.ok) assert.equal((steps.sizePt * 4) % 1, 0, 'sizes move in whole quarter points');
});

test('P3 (T-71, the boundary) lengths 1, 20, 35, 60, the measured maximum and the maximum plus 1: only the last is blocked, with the exact reason', () => {
  const recorded = JSON.parse(fs.readFileSync(new URL('./stamp-fit.json', import.meta.url), 'utf8')) as ReturnType<typeof stampFitRecord>;
  const max = recorded.max_name_length;
  assert.equal(max, 72, 'the measured maximum for Inter Bold 5.2.8 and layout stamp-v1 (regenerate with npm run stamp-fit if the font or layout was changed on purpose)');
  assert.deepEqual(recorded, stampFitRecord(), 'stamp-fit.json no longer matches the font and the layout: run npm run stamp-fit');
  assert.equal(measureMaxNameLength(), max);
  for (const n of [1, 20, 35, 60, max]) assert.ok(fitName(referenceName(n)).ok, `${n} characters must fit`);
  const over = fitName(referenceName(max + 1));
  assert.deepEqual(over, { ok: false, code: 'DOES_NOT_FIT', reason: 'The name does not fit the stamp in two rows at the smallest size (7 pt). Shorten it, or give a short stamp name.' });
  for (let n = 1; n <= max; n++) assert.ok(fitName(referenceName(n)).ok, `every length up to the maximum fits (${n})`);
});

test('P4 names the font cannot print, empty names and absurd lengths are refused with a reason, and nothing throws', () => {
  for (const [name, chars] of [['ABC 日本', ['日', '本']], ['Shop 😀', ['😀']], ['A\u0007B', ['U+0007']]] as const) {
    const r = fitName(name);
    assert.deepEqual([r.ok, !r.ok && r.code, !r.ok && r.characters], [false, 'UNSUPPORTED_CHARACTERS', chars], name);
  }
  for (const [name, chars] of [['A\u200bB', ['U+200B']], ['ABC\u00adDEF', ['U+00AD']], ['A\u0001B', ['U+0001']]] as const) {   // invisible characters are refused, never measured as blank
    const r = fitName(name);
    assert.deepEqual([r.ok, !r.ok && r.characters], [false, chars], name);
  }
  assert.equal(fitName('😀'.repeat(150)).ok === false && (fitName('😀'.repeat(150)) as { code: string }).code, 'UNSUPPORTED_CHARACTERS');   // the 200 limit counts characters, not UTF-16 units
  assert.equal((fitName('日'.repeat(201)) as { code: string }).code, 'TOO_LONG_INPUT');
  assert.deepEqual(fitName('   ').ok, false);
  const empty = fitName('');
  assert.deepEqual([empty.ok, !empty.ok && empty.code], [false, 'EMPTY']);
  const tooLong = fitName('X'.repeat(201));
  assert.deepEqual([tooLong.ok, !tooLong.ok && tooLong.code], [false, 'TOO_LONG_INPUT']);
  const noSpaces = fitName('W'.repeat(30));                                               // one long word cannot be split, so it must shrink to nothing and be refused
  assert.equal(noSpaces.ok, false);
  const allWide = fitName(`${'WWWWWWW '.repeat(12)}WWWWWWW`);
  assert.equal(allWide.ok, false);
});

test('P5 (T-73) status words and the Lagos date', () => {
  assert.deepEqual(['receipt', 'invoice', 'quotation', 'credit_note', 'waybill'].map((t) => statusFor(t)), ['PART PAID', 'ISSUED', 'ISSUED', 'ISSUED', 'ISSUED']);
  assert.equal(statusFor('receipt', { receiptSettlesInvoice: true }), 'PAID');
  assert.equal(statusFor('receipt', { alwaysPaid: true }), 'PAID');                      // the Owner's switch (D20)
  assert.equal(statusFor('receipt', { receiptSettlesInvoice: false, alwaysPaid: false }), 'PART PAID');
  assert.throws(() => statusFor('statement'), /STAMP_DOCUMENT_TYPE_INVALID/);
  assert.equal(dateText('2026-09-24'), '24 SEP 2026');
  assert.equal(dateText('2027-01-05'), '05 JAN 2027');
  assert.equal(dateText('2026-09-24T22:59:59Z'), '24 SEP 2026');                         // 23:59:59 in Lagos
  assert.equal(dateText('2026-09-24T23:00:00Z'), '25 SEP 2026');                         // midnight in Lagos: already the next day
  assert.equal(dateText('2026-12-31T23:30:00+00:00'), '01 JAN 2027');
  assert.equal(dateText('2026-12-31T23:59:59+01:00'), '31 DEC 2026');
  assert.equal(dateText('2028-02-29'), '29 FEB 2028');
  const names = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
  names.forEach((m, i) => assert.equal(dateText(`2026-${String(i + 1).padStart(2, '0')}-15`), `15 ${m} 2026`));
  for (const bad of ['', '2027-02-29', '2026-13-01', '2026-00-10', '24 SEP 2026', '2026-09-24T10:00:00', 'tomorrow', '1999-12-31', '2026-9-4']) assert.throws(() => dateText(bad), /STAMP_DATE_INVALID/, bad);
});

test('P6 (T-75) the full specification: the playbook example, an empty name, a short stamp name, and refusals', () => {
  assert.deepEqual(spec(), { business_name: 'HESTRUM PROJECTS & SERVICES LIMITED', status_text: 'PAID', date_text: '24 SEP 2026', colour: GREEN, font: 'Inter Bold 5.2.8', layout_version: 'stamp-v1' });
  assert.equal(spec({ businessName: '' }).business_name, NOT_SET_TEXT);
  assert.equal(spec({ businessName: '   ' }).business_name, 'BUSINESS NAME NOT SET');
  assert.equal(spec({ businessName: '', stampName: null }).business_name, NOT_SET_TEXT);
  assert.equal(spec({ businessName: 'Acme Ltd', stampName: '   ' }).business_name, 'ACME LTD');   // a blank stamp name never replaces the Business Name
  const long = 'Hestrum Projects & Services Limited Trading As The Hestrum Group Of Companies Nigeria Plc';
  assert.equal(fitName(long).ok, false);
  assert.equal(spec({ businessName: long, stampName: 'Hestrum Group' }).business_name, 'HESTRUM GROUP');       // the short stamp name takes over
  assert.throws(() => spec({ businessName: long }), /STAMP_NAME_DOES_NOT_FIT DOES_NOT_FIT/);                   // a name that was never blocked at save is a fault, never cut
  assert.equal(spec({ colour: '#1F6B3A' }).colour, GREEN);
  assert.throws(() => spec({ colour: 'green' }), /STAMP_COLOUR_INVALID/);
  assert.throws(() => spec({ colour: '#1f6b3a" onload="x' }), /STAMP_COLOUR_INVALID/);
  assert.throws(() => spec({ status: 'VOID' as never }), /STAMP_STATUS_INVALID/);
  assert.throws(() => spec({ date: '31-12-2026' }), /STAMP_DATE_INVALID/);
  assert.deepEqual([...STATUS_TEXTS], ['PAID', 'PART PAID', 'ISSUED']);
});

test('P7 a specification that comes out of a snapshot is checked field by field before anything is drawn', () => {
  const good = spec();
  assert.deepEqual(parseStampSpec(good), good);
  const bad: Array<[string, unknown, RegExp]> = [
    ['not an object', 'x', /STAMP_SPEC_INVALID/], ['null', null, /STAMP_SPEC_INVALID/], ['an array', [], /STAMP_SPEC_INVALID/],
    ['extra key', { ...good, extra: 1 }, /STAMP_SPEC_INVALID/], ['missing key', { ...good, colour: undefined }, /STAMP_SPEC_INVALID/],
    ['other layout', { ...good, layout_version: 'stamp-v2' }, /STAMP_LAYOUT_UNKNOWN/], ['other font', { ...good, font: 'Inter Bold 9.9.9' }, /STAMP_FONT_CHANGED/],
    ['unknown status', { ...good, status_text: 'VOID' }, /STAMP_SPEC_INVALID/], ['bad date', { ...good, date_text: '24 SEPT 2026' }, /STAMP_SPEC_INVALID/],
    ['bad colour', { ...good, colour: 'url(#x)' }, /STAMP_SPEC_INVALID/], ['lower case name', { ...good, business_name: 'Hestrum' }, /STAMP_SPEC_INVALID/],
    ['name with spaces at the ends', { ...good, business_name: ' HESTRUM' }, /STAMP_SPEC_INVALID/], ['empty name', { ...good, business_name: '' }, /STAMP_SPEC_INVALID/],
    ['name that does not fit', { ...good, business_name: referenceName(73) }, /STAMP_SPEC_INVALID/], ['number name', { ...good, business_name: 5 }, /STAMP_SPEC_INVALID/],
  ];
  for (const [label, value, re] of bad) assert.throws(() => renderStampSvg(value), re, label);
});

test('P8 the drawing is vector text and shapes only, exactly the reserved area, repeatable, and hostile text is escaped', () => {
  const svg = renderStampSvg(spec());
  assert.equal(svg, renderStampSvg(spec()));
  assert.ok(svg.startsWith('<svg ') && svg.endsWith('</svg>'));
  assert.ok(svg.includes('width="64mm" height="36mm" viewBox="0 0 64 36"'));
  assert.ok(svg.includes('transform="rotate(-3 32 18)"') && svg.includes('opacity="0.85"'));
  assert.ok(svg.includes('<rect class="fill" x="1" y="2" width="62" height="32" fill="#ffffff"/>'));
  assert.equal((svg.match(/<rect /g) ?? []).length, 3, 'a white fill and a double border');
  for (const forbidden of ['<image', '<foreignObject', '<script', 'href=', 'onload', 'url(']) assert.ok(!svg.includes(forbidden), forbidden);
  assert.ok(svg.includes('>HESTRUM PROJECTS &amp;</text>') && svg.includes('>SERVICES LIMITED</text>') && svg.includes('>PAID • 24 SEP 2026</text>'));
  const hostile = renderStampSvg(spec({ businessName: '<script>alert(1)</script> & "x"' }));
  assert.ok(!hostile.includes('<script') && !hostile.includes('alert(1)</script>') && hostile.includes('&lt;SCRIPT&gt;'));
  assert.ok(hostile.includes('&quot;X&quot;') && !/aria-label="[^"]*"[^>]*"x"/.test(hostile), 'a double quote cannot break out of the label');
});

test('P9 (T-72, the build check) every required letter is in the embedded font, and the PDF engine embeds every subset that the stamp measures', () => {
  const f = readFontWidths();
  for (const ch of NIGERIAN) assert.ok(f.advance.has(ch.codePointAt(0)!), `${ch} (U+${ch.codePointAt(0)!.toString(16)}) is missing from Inter Bold: the build must fail`);
  for (const ch of '0123456789 •ABCDEFGHIJKLMNOPQRSTUVWXYZ') assert.ok(f.advance.has(ch.codePointAt(0)!), ch);
  // the engine's page carries unicode-range for each face: every required letter must fall inside the range of an embedded bold face
  const css = interFontCss();
  const faces = [...css.matchAll(/font-weight:(\d+);src:url\(data:font\/woff2;base64,[A-Za-z0-9+/=]+\) format\('woff2'\);unicode-range:([^;]+);/g)].filter((m) => m[1] === '700');
  assert.equal(faces.length, STAMP_SUBSETS.length, 'one bold face for each subset the stamp measures');
  const covered = (cp: number): boolean => faces.some((m) => m[2].split(',').some((part) => {
    const [a, b] = part.trim().replace(/^U\+/, '').split('-');
    const lo = parseInt(a, 16); const hi = b === undefined ? lo : parseInt(b, 16);
    return cp >= lo && cp <= hi;
  }));
  for (const ch of NIGERIAN) assert.ok(covered(ch.codePointAt(0)!), `${ch} is not inside an embedded range`);
  assert.equal(pinnedFont(), `Inter Bold ${f.version}`);
  assert.equal(STAMP_LAYOUT_VERSION, 'stamp-v1');
});

// ------------------------------------------------------------------------------------------------ a real browser
let browser: Browser | null = null;
const getBrowser = async (): Promise<Browser> => (browser ??= await chromium.launch({ chromiumSandbox: SANDBOX }));
after(async () => { await browser?.close(); });

async function openPage(body: string): Promise<Page> {
  const page = await (await getBrowser()).newPage();
  await page.setContent(withFonts(`<html><head><title>t</title></head><body style="margin:0">${body}</body></html>`));
  await page.evaluate(async () => { await document.fonts.load('700 16px Inter', 'AỌẸṢỤỊŃ&\u2019'); await document.fonts.ready; });
  return page;
}
const NOKERN = "font-kerning:none;font-feature-settings:'kern' 0,'liga' 0,'calt' 0;font-variant-ligatures:none";

test('B1 the browser measures a row exactly as the font table says: kerning, ligatures and alternates are off, so widths are plain sums', async () => {
  const samples = ['HESTRUM PROJECTS &', 'AVATAR TOWER WAY', 'ỌLÁ ẸṢỤỊŃ & SONS’ LTD', 'FILE OFFICE FJORD', 'PAID • 24 SEP 2026', "O'NEIL & CO."];
  const sizes = [16, 12.25, 7];
  const body = `<svg xmlns="http://www.w3.org/2000/svg" width="400mm" height="20mm" viewBox="0 0 400 20" font-family="Inter" font-weight="700" style="${NOKERN}">`
    + samples.flatMap((s, i) => sizes.map((pt, j) => `<text id="t${i}_${j}" x="0" y="10" font-size="${pt * PT_MM}">${s.replace(/&/g, '&amp;')}</text>`)).join('') + '</svg>';
  const page = await openPage(body);
  try {
    for (let i = 0; i < samples.length; i++) for (let j = 0; j < sizes.length; j++) {
      const measured = await page.evaluate((id) => (document.getElementById(id) as unknown as SVGTextContentElement).getComputedTextLength(), `t${i}_${j}`);
      const expected = rowWidthMm(samples[i], sizes[j]);
      assert.ok(Math.abs(measured - expected) / expected < 0.001, `"${samples[i]}" at ${sizes[j]} pt: browser ${measured.toFixed(3)} mm, table ${expected.toFixed(3)} mm`);
    }
  } finally { await page.close(); }
});

test('B2 (T-72) every Nigerian letter, the ampersand and both apostrophes are drawn in Inter Bold itself, not a fallback; and the test would notice if one were not', async () => {
  const f = readFontWidths();
  const glyphs = [...NIGERIAN, 'W', 'I'];
  const body = (css: string) => `<style>${css}</style><svg xmlns="http://www.w3.org/2000/svg" width="400" height="40" viewBox="0 0 400 40" font-family="Inter" font-weight="700" style="${NOKERN}">`
    + glyphs.map((g, i) => `<text id="g${i}" x="0" y="30" font-size="100">${g === '&' ? '&amp;' : g}</text>`).join('') + '</svg>';
  const widths = async (page: Page) => page.evaluate((n) => Array.from({ length: n }, (_, i) => (document.getElementById(`g${i}`) as unknown as SVGTextContentElement).getComputedTextLength()), glyphs.length);
  const page = await openPage(body(''));
  try {
    const got = await widths(page);
    glyphs.forEach((g, i) => {
      const expected = (f.advance.get(g.codePointAt(0)!)! / f.unitsPerEm) * 100;
      assert.ok(Math.abs(got[i] - expected) < 0.05, `${g}: browser ${got[i].toFixed(2)} px, Inter table ${expected.toFixed(2)} px (a fallback font would differ)`);
    });
  } finally { await page.close(); }
  // Negative control: the same page with the Vietnamese subset taken out, which is how the engine was before this batch. Ọ Ẹ Ụ Ị must then be wrong.
  const noViet = interFontCss().split('\n').filter((_, i) => i < 4).join('\n');
  const ctl = await (await getBrowser()).newPage();
  try {
    await ctl.setContent(`<html><head><title>t</title><style>${noViet}</style></head><body style="margin:0">${body('')}</body></html>`);
    await ctl.evaluate(async () => { await document.fonts.load('700 16px Inter', 'AỌ'); await document.fonts.ready; });
    const wrong = await widths(ctl);
    const idx = (g: string) => glyphs.indexOf(g);
    const bad = ['Ọ', 'Ẹ', 'Ụ', 'Ị'].filter((g) => Math.abs(wrong[idx(g)] - (f.advance.get(g.codePointAt(0)!)! / f.unitsPerEm) * 100) > 0.05);
    assert.ok(bad.length >= 3, `without the Vietnamese subset the browser must draw Ọ Ẹ Ụ Ị in another font, but only ${bad.join(' ')} differed`);
    for (const g of ['Ṣ', 'Ń', '&', 'W']) assert.ok(Math.abs(wrong[idx(g)] - (f.advance.get(g.codePointAt(0)!)! / f.unitsPerEm) * 100) < 0.05, `${g} is in Latin or Latin Extended and must still be Inter`);
  } finally { await ctl.close(); }
});

test('B3 (T-70, T-71) the drawn stamp: every name row lies inside the inner border, at most two name rows, never under 7 pt; the boundary is real (the maximum fits, the next length would overflow)', async () => {
  const names = [EXAMPLE, 'Ọlá Ẹ Ṣ Ụ Ị Ń & Sons’ Ltd', "O'Neil & Co", referenceName(60), referenceName(65), referenceName(70), referenceName(72), 'A'];
  for (const n of names) {
    const sv = renderStampSvg(spec({ businessName: n }));
    const page = await openPage(sv);
    try {
      const info = await page.evaluate(() => {
        const texts = Array.from(document.querySelectorAll('svg text')) as unknown as SVGTextContentElement[];
        const inner = document.querySelector('rect.inner') as unknown as SVGRectElement;
        const ib = inner.getBBox();
        return { rows: texts.map((t) => ({ len: t.getComputedTextLength(), size: parseFloat(t.getAttribute('font-size') ?? '0'), box: (() => { const b = (t as unknown as SVGGraphicsElement).getBBox(); return [b.x, b.y, b.width, b.height]; })() })),
          inner: [ib.x, ib.y, ib.width, ib.height] };
      });
      assert.ok(info.rows.length >= 2 && info.rows.length <= 3, `${n}: ${info.rows.length} text rows (one or two name rows and the status row)`);
      const [ix, iy, iw, ih] = info.inner;
      for (const r of info.rows) {
        const [x, y, w, h] = r.box;
        assert.ok(x >= ix && x + w <= ix + iw && y >= iy && y + h <= iy + ih, `${n}: a row lies outside the inner border`);
        assert.ok(r.len <= TEXT_W_MM + 0.01, `${n}: row ${r.len.toFixed(2)} mm is wider than ${TEXT_W_MM} mm`);
      }
      const nameSizes = info.rows.slice(0, -1).map((r) => r.size / PT_MM);
      assert.ok(nameSizes.every((s) => s >= 7 - 0.01 && s <= 16 + 0.01), `${n}: name size ${nameSizes}`);
    } finally { await page.close(); }
  }
  // The boundary by the browser's own measurement: the best split of the 73-character name at the 7 pt floor is wider than the text width.
  const over = referenceName(73).split(' ');
  const splits = over.slice(1).map((_, k) => [over.slice(0, k + 1).join(' '), over.slice(k + 1).join(' ')]);
  const page = await openPage(`<svg xmlns="http://www.w3.org/2000/svg" width="900mm" height="20mm" viewBox="0 0 900 20" font-family="Inter" font-weight="700" style="${NOKERN}">`
    + splits.flatMap((pair, k) => pair.map((s, j) => `<text id="s${k}_${j}" x="0" y="10" font-size="${7 * PT_MM}">${s.replace(/&/g, '&amp;')}</text>`)).join('') + '</svg>');
  try {
    let narrowest = Infinity;
    for (let k = 0; k < splits.length; k++) {
      const w = await page.evaluate((id) => [0, 1].map((j) => (document.getElementById(`${id}_${j}`) as unknown as SVGTextContentElement).getComputedTextLength()), `s${k}`);
      narrowest = Math.min(narrowest, Math.max(...w));
    }
    assert.ok(narrowest > TEXT_W_MM, `73 characters would fit at 7 pt (${narrowest.toFixed(2)} mm) but the code blocks it`);
  } finally { await page.close(); }
});

test('B3b the stamp as really drawn (kerning-prone letters, real page) is exactly as wide as the table says, and the rows keep their order and gaps', async () => {
  const sv = renderStampSvg(spec({ businessName: 'Avatar Tower Way Ltd', status: 'ISSUED' }));
  const page = await openPage(sv);
  try {
    const rows = await page.evaluate(() => (Array.from(document.querySelectorAll('svg text')) as unknown as SVGTextContentElement[])
      .map((t) => ({ text: t.textContent ?? '', len: t.getComputedTextLength(), size: parseFloat(t.getAttribute('font-size') ?? '0') / (25.4 / 72), y: parseFloat(t.getAttribute('y') ?? '0') })));
    assert.ok(rows.length >= 2);
    for (const r of rows) {
      const expected = rowWidthMm(r.text, Math.round(r.size * 4) / 4);
      assert.ok(Math.abs(r.len - expected) / expected < 0.002, `"${r.text}": drawn ${r.len.toFixed(3)} mm, table ${expected.toFixed(3)} mm (kerning must be off)`);
    }
  } finally { await page.close(); }
  const ex = renderStampSvg(spec());
  const ys = [...ex.matchAll(/<text[^>]* y="([\d.]+)"/g)].map((m) => Number(m[1]));
  const sep = Number(/<line[^>]* y1="([\d.]+)"/.exec(ex)?.[1]);
  assert.equal(ys.length, 3);
  assert.ok(ys[0] < ys[1] && ys[1] < sep && sep < ys[2], 'rows run top to bottom with the separator before the status row');
  const statusCapTop = ys[2] - (1490 / 2048) * 9 * PT_MM;                                  // Inter capital height is 1490 of 2048 units
  assert.ok(sep - ys[1] > 1 && statusCapTop - sep > 1, 'at least 1 mm clear on both sides of the separator');
  assert.ok(ys[2] - ys[1] < 7.5, `the status row sits close under the name (${(ys[2] - ys[1]).toFixed(2)} mm)`);
});

test('B4 (T-74) geometry: 62 mm by 32 mm, turned minus 3 degrees (about 63.6 by 35.2 mm), 85 percent, inside the reserved 64 mm by 36 mm', async () => {
  const page = await openPage(renderStampSvg(spec()));
  try {
    const g = await page.evaluate(() => {
      const mm = 96 / 25.4;
      const fill = document.querySelector('rect.fill') as unknown as SVGRectElement;
      const svg = document.querySelector('svg') as unknown as SVGSVGElement;
      const r = fill.getBoundingClientRect(); const s = svg.getBoundingClientRect();
      const lb = fill.getBBox();
      return { w: lb.width, h: lb.height, rotW: r.width / mm, rotH: r.height / mm, boxW: s.width / mm, boxH: s.height / mm,
        left: (r.left - s.left) / mm, top: (r.top - s.top) / mm, right: (s.right - r.right) / mm, bottom: (s.bottom - r.bottom) / mm,
        opacity: getComputedStyle(document.querySelector('g.stamp') as Element).opacity, transform: (document.querySelector('g.stamp') as Element).getAttribute('transform') };
    });
    assert.deepEqual([g.w, g.h], [62, 32]);
    assert.ok(Math.abs(g.boxW - 64) < 0.01 && Math.abs(g.boxH - 36) < 0.01, `reserved area ${g.boxW} x ${g.boxH} mm`);
    assert.ok(Math.abs(g.rotW - (62 * Math.cos(3 * Math.PI / 180) + 32 * Math.sin(3 * Math.PI / 180))) < 0.05, `turned width ${g.rotW}`);       // 63.59 mm
    assert.ok(Math.abs(g.rotH - (62 * Math.sin(3 * Math.PI / 180) + 32 * Math.cos(3 * Math.PI / 180))) < 0.05, `turned height ${g.rotH}`);       // 35.20 mm
    assert.ok(g.left >= -0.01 && g.top >= -0.01 && g.right >= -0.01 && g.bottom >= -0.01, `the turned stamp leaves its reserved area: ${[g.left, g.top, g.right, g.bottom]}`);
    assert.equal(g.opacity, '0.85');
    assert.equal(g.transform, 'rotate(-3 32 18)');
  } finally { await page.close(); }
});

test('B5 a real PDF made by Chromium: the stamp text is real text, in Inter Bold only, with every Nigerian letter drawn from the embedded font', async () => {
  const name = 'Ọlá Ẹ Ṣ Ụ Ị Ń & Sons’ Ltd';
  const page = await openPage(renderStampSvg(spec({ businessName: name, status: 'PART PAID', date: '2026-09-24' })));
  try {
    const pdf = new Uint8Array(await page.pdf({ width: '100mm', height: '60mm', printBackground: true, preferCSSPageSize: false }));
    const { pageCount, text } = await readPdf(pdf);
    assert.equal(pageCount, 1);
    // the PDF text extractor may add spaces between letters and show the apostrophe as a modifier letter: compare with spaces removed and both apostrophes treated as one
    const flat = text.replace(/\s+/g, '').replace(/[\u02BC\u2019']/g, '’');
    for (const want of ['ỌLÁẸṢỤỊŃ&', 'SONS’LTD', 'PARTPAID•24SEP2026']) assert.ok(flat.includes(want), `${want} not found in extracted text: ${flat}`);
    const fonts = [...new Set([...Buffer.from(pdf).toString('latin1').matchAll(/\/BaseFont\s*\/([A-Za-z0-9+_-]+)/g)].map((m) => m[1]))];
    assert.ok(fonts.length >= 1 && fonts.every((n) => /^[A-Z]{6}\+Inter-Bold$/.test(n)), `fonts in the PDF: ${fonts}`);
    assert.ok(!Buffer.from(pdf).toString('latin1').includes('/Subtype/Image') && !Buffer.from(pdf).toString('latin1').includes('/Subtype /Image'), 'the stamp must not be an image');
  } finally { await page.close(); }
});
