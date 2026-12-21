// Tests for the PDF engine, run against a real headless Chromium and a real PDF reader. Nothing here is faked except the database and the file
// store in E9. If this file fails with a message about a missing browser, run once:  npx playwright install chromium
//
// The expected values are literals written here (a page count of 2 for 40 lines, the exact words that must be readable in the PDF),
// never taken from the engine's own output.
import { test, after } from 'node:test';
import http from 'node:http';
import assert from 'node:assert/strict';
import { createPdfEngine, readPdf, launchOptions, withFonts, interFontCss } from './engine.ts';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { renderPage } from './template.ts';
import type { Theme } from './template.ts';
import { run, sha256, normalizeText } from './worker.ts';
import type { Store, RenderJob } from './worker.ts';

const THEME: Theme = { brand: '#1f6b3a', brandLight: '#e3f1e8', creditText: 'Prepared with Hestrum DocGen' };
// Inside a container that runs as root Chromium cannot start its own sandbox; on a normal host leave it on.
const SANDBOX = process.env.ENGINE_TEST_NO_SANDBOX === '1' ? false : true;
const engine = createPdfEngine({ theme: THEME, chromiumSandbox: SANDBOX });
after(async () => { await engine.close(); });

const never = new AbortController().signal;
const flat = (s: string) => s.replace(/\s+/g, '');                                   // compare text without caring about spacing between pdf text pieces
const money = (n: number) => String(n);

type Line = { sn: number; description: string; qty_milli: string; unit_kobo: string; line_total: string };
const mkLines = (n: number, name = (i: number) => `Item number ${i}`): Line[] =>
  Array.from({ length: n }, (_, i) => ({ sn: i + 1, description: name(i + 1), qty_milli: '1000', unit_kobo: money(10000 + i), line_total: money(10000 + i) }));

function invoice(lines: Line[], over: Record<string, unknown> = {}, customerName = 'Ade Sons Ltd'): Record<string, unknown> {
  const total = lines.reduce((a, l) => a + BigInt(l.line_total), 0n).toString();
  return {
    business: { name: 'Hestrum Projects & Services Limited', address: '12 Example Road, Port Harcourt', phone: '+2348030000000', email: 'accounts@example.com', registration_number: 'RC 0000000', tin: '00000000-0001' },
    vat: { enabled: false, rate_bp: 750 },
    document: { number: 'INV-2026-0013', issue_date: '2026-11-12', due_date: '2026-11-26', payment_terms_days: 14, notes: null, po_reference: null },
    customer: { name: customerName, billing_address: '45 Sample Street, Port Harcourt', contact_person: null, phone: null, email: null },
    lines,
    totals: { subtotal: total, discount: '0', base: total, vat: '0', total },
    bank: { bank_name: 'Example Bank Plc', account_name: 'Hestrum Projects & Services Limited', account_number: '0000000000' },
    creator_name: 'Ngozi Eze',
    ...over,
  };
}
const issuedInput = (data: Record<string, unknown>) => ({ kind: 'issued' as const, documentType: 'invoice', data });

// The font names written into the PDF file itself (a subset prefix, then the font's own name).
const fontNames = (pdf: Uint8Array): string[] => [...new Set([...Buffer.from(pdf).toString('latin1').matchAll(/\/BaseFont\s*\/([A-Za-z0-9+_-]+)/g)].map((m) => m[1]))];

test('E1 one invoice becomes a real one-page PDF: header bytes, naira sign, amounts, number, footer, credit line', async () => {
  const d = await engine.draw(issuedInput(invoice(mkLines(2))), never);
  assert.equal(Buffer.from(d.pdf.subarray(0, 5)).toString('latin1'), '%PDF-');
  assert.equal(d.pageCount, 1);
  const t = flat(d.text);
  for (const want of ['INVOICE', 'INV-2026-0013', 'Itemnumber1', 'Itemnumber2', '₦', '100.00', '100.01', '200.01', 'Amountinwords:TwoHundredNairaandOneKoboOnly', 'Bank:ExampleBankPlc',
    'PreparedbyNgoziEze', 'Issued12November2026', 'PreparedwithHestrumDocGen', 'Page1of1']) assert.ok(t.includes(want), `missing ${want} in ${t}`);
  assert.ok(!t.includes('DRAFT'));
  // The text keeps its word breaks, so it reads as sentences and not as glued pieces.
  const n = normalizeText(d.text);
  assert.ok(n.includes('Invoice No: INV-2026-0013') && n.includes('Amount in words: Two Hundred Naira and One Kobo Only') && n.includes('Page 1 of 1'), n);
});

test('E2 Inter is embedded for regular and bold, and the naira sign is drawn in it, not in a fallback font', async () => {
  const d = await engine.draw(issuedInput(invoice(mkLines(1))), never);
  const names = fontNames(d.pdf);
  assert.ok(names.length >= 2, `fonts: ${names}`);
  assert.ok(names.every((n) => /^[A-Z]{6}\+Inter-(Regular|Bold)$/.test(n)), `a font other than Inter was used: ${names}`);
  assert.ok(names.some((n) => n.endsWith('Inter-Regular')) && names.some((n) => n.endsWith('Inter-Bold')), `fonts: ${names}`);
  assert.ok(flat(d.text).includes('₦'));
});

test('E3 a 40 line invoice runs over several pages: every row once and in order, the header on every page, page numbers right', async () => {
  const lines = mkLines(40);
  const d = await engine.draw(issuedInput(invoice(lines)), never);
  assert.ok(d.pageCount >= 2 && d.pageCount <= 4, `pages ${d.pageCount}`);
  const pages = d.text.split('\n');
  assert.equal(pages.length, d.pageCount);
  const seen: number[] = [];
  for (const p of pages) for (const m of p.matchAll(/Item number (\d+)/g)) seen.push(Number(m[1]));
  assert.deepEqual(seen, Array.from({ length: 40 }, (_, i) => i + 1));
  pages.forEach((p, i) => {
    assert.ok(flat(p).includes('Description'), `table header missing on page ${i + 1}`);
    assert.ok(flat(p).includes(`Page${i + 1}of${d.pageCount}`), `page number on page ${i + 1}`);
  });
  const last = flat(pages[pages.length - 1]);
  assert.ok(last.includes('Amountinwords') && last.includes('Bank:ExampleBankPlc'));
  assert.ok(pages.slice(0, -1).every((p) => !flat(p).includes('Amountinwords')), 'totals must not appear before the last page');
});

test('E4 a draft preview carries the DRAFT watermark and no number; an issued page never does', async () => {
  const data = invoice(mkLines(1), { preview: true, document: { number: null, issue_date: null, due_date: null, payment_terms_days: 7, notes: null, po_reference: null } });
  const d = await engine.draw({ kind: 'preview', documentType: 'invoice', data }, never);
  const t = flat(d.text);
  assert.ok(t.includes('DRAFT') && t.includes('Draftpreview.Notanissueddocument.') && !t.includes('InvoiceNo'));
  const i = await engine.draw(issuedInput(invoice(mkLines(1))), never);
  assert.ok(!flat(i.text).includes('DRAFT'));
});

test('E5 hostile text prints as text and nothing runs or loads', async () => {
  const name = '<script>document.body.innerHTML=""</script><img src="http://example.invalid/x.png">';
  const d = await engine.draw(issuedInput(invoice(mkLines(1), {}, name)), never);
  const t = flat(d.text);
  assert.ok(t.includes(flat(name)), 'the hostile name must be printed as plain text');
  assert.ok(t.includes('INVOICE') && t.includes('Itemnumber1'), 'the page must be intact');
});

test('E6 the browser refuses every request: a page that tries to load something fails the job with NETWORK_BLOCKED', async () => {
  const leaky = createPdfEngine({ theme: THEME, chromiumSandbox: SANDBOX, build: () => ({
    html: '<!doctype html><html><head><meta charset="utf-8"></head><body>hello<img src="http://example.invalid/x.png"></body></html>', footer: '<div></div>' }) });
  try {
    await assert.rejects(() => leaky.draw(issuedInput(invoice(mkLines(1))), never), /NETWORK_BLOCKED http:\/\/example\.invalid/);
  } finally { await leaky.close(); }
});

test('E7 bad data is refused before any browser starts; an aborted draw stops and the engine still works afterwards', async () => {
  const fresh = createPdfEngine({ theme: THEME, chromiumSandbox: SANDBOX });
  try {
    await assert.rejects(() => fresh.draw(issuedInput({}), never), /TEMPLATE_DATA_INVALID/);
    const already = new AbortController(); already.abort();
    await assert.rejects(() => fresh.draw(issuedInput(invoice(mkLines(1))), already.signal), /DRAW_ABORTED/);
    const c = new AbortController();
    const pending = fresh.draw(issuedInput(invoice(mkLines(40))), c.signal);
    setTimeout(() => c.abort(), 50);
    await assert.rejects(() => pending, /DRAW_ABORTED/);
    const ok = await fresh.draw(issuedInput(invoice(mkLines(1))), never);
    assert.equal(ok.pageCount, 1);
    await fresh.close();                                                              // closing and drawing again starts a new browser
    const again = await fresh.draw(issuedInput(invoice(mkLines(1))), never);
    assert.equal(again.pageCount, 1);
  } finally { await fresh.close(); }
});

test('E8 the same snapshot printed twice reads back as the same pages and the same text (what the database checks on a re-render)', async () => {
  const a = await engine.draw(issuedInput(invoice(mkLines(12))), never);
  const b = await engine.draw(issuedInput(invoice(mkLines(12))), never);
  assert.equal(a.pageCount, b.pageCount);
  assert.equal(sha256(normalizeText(a.text)), sha256(normalizeText(b.text)));
  const r = await readPdf(a.pdf);
  assert.deepEqual(r, { pageCount: a.pageCount, text: a.text });
  await assert.rejects(() => readPdf(new Uint8Array([1, 2, 3])));
});

test('E9 with the real worker: the stored file is the PDF that was drawn, and the hashes sent to the database are the hashes of that file and its text', async () => {
  const snapshot = invoice(mkLines(3));
  const job: RenderJob = { jobId: 7, attempt: 1, reason: 'issue', leaseUntil: Date.now() + 300_000, document: { id: '11111111-1111-4111-8111-111111111111', type: 'invoice', status: 'issued', number: 'INV-2026-0013' },
    snapshotHash: 'a'.repeat(64), snapshot };
  let claimed = false;
  const completed: Parameters<Store['completeRender']>[0][] = [];
  const stored = new Map<string, Uint8Array>();
  const store: Store = {
    claimRender: async () => { if (claimed) return null; claimed = true; return job; },
    completeRender: async (a) => { completed.push(a); return { first: true, verified: true }; },
    failRender: async () => { throw new Error('must not fail'); },
    checkStuck: async () => 0, claimPreview: async () => null, completePreview: async () => undefined, failPreview: async () => 'failed', sweepPreviews: async () => [],
  };
  const log: string[] = [];
  const res = await run({ store, engine, logger: { info: (e) => { log.push(e); }, error: (e) => { log.push(`ERR ${e}`); } },
    storage: { put: async (p, b) => { if (stored.has(p)) throw new Error('EXISTS'); stored.set(p, b); }, remove: async () => undefined, getSignature: async () => null } });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.rendered, 1);
  assert.equal(completed.length, 1);
  const [path, bytes] = [...stored.entries()][0];
  assert.equal(path, `pdf/${job.document.id}/7-1.pdf`);
  const c = completed[0];
  assert.equal(c.storagePath, path);
  assert.equal(c.pdfSha256, sha256(bytes));
  const back = await readPdf(bytes);
  assert.equal(c.pageCount, back.pageCount);
  assert.equal(c.textSha256, sha256(normalizeText(back.text)));
  assert.equal(c.snapshotHash, job.snapshotHash);
});

test('E10 every document type prints: quotation, receipt, credit note and waybill from snapshots, with the words that identify each', async () => {
  const base = invoice(mkLines(2));
  const quote = { ...base, document: { ...(base.document as object), number: 'QUO-2026-0004', valid_until: '2026-12-31' } };
  const credit = { ...base, document: { number: 'CN-2026-0002', issue_date: '2026-11-13', invoice_number: 'INV-2026-0013', reason: 'Returned goods' },
    effect_on_invoice: { invoice_total: '20001', earlier_credits: '0', this_credit: '10000', net_invoice: '10001', paid_to_date: '0', balance_due: '10001' } };
  const receipt = { business: base.business, document: { number: 'RCT-2026-0009', issue_date: '2026-11-14' }, customer: base.customer, creator_name: 'Ngozi Eze',
    payment: { method: 'transfer', paid_on: '2026-11-14', reference: 'TRF-1' },
    applied: [{ sn: 1, invoice_number: 'INV-2026-0013', invoice_total: '20001', earlier_paid: '0', cash: '10000', wht: '0', balance_after: '10001' }],
    totals: { paid_on_this_receipt: '10000', wht: '0', settled: '10000' }, stamp: 'PART PAID' };
  const waybill = { business: base.business, document: { number: 'WB-2026-0003', issue_date: '2026-11-15', source_type: null, source_number: null }, creator_name: 'Ngozi Eze',
    deliver_to: { name: 'Ade Sons Ltd', address: '45 Sample Street', phone: null }, delivery: { driver_name: 'Musa', vehicle_number: 'ABC123XY', date: '2026-11-16', receiver_name: null },
    lines: [{ sn: 1, description: 'Cement', qty_milli: '10000', unit: 'bags', remarks: null }], totals: { line_count: 1, quantities: [{ unit: 'bags', qty_milli: '10000' }] },
    dispatch: { exceeds_source: false, reason: null }, notes: null };
  const cases: [string, Record<string, unknown>, string[]][] = [
    ['quotation', quote, ['QUOTATION', 'QUO-2026-0004', 'Validuntil:31December2026']],
    ['credit_note', credit, ['CREDITNOTE', 'CN-2026-0002', 'Returnedgoods', 'Balancedue']],
    ['receipt', receipt, ['RECEIPT', 'RCT-2026-0009', 'PARTPAID', 'Paidonthisreceipt']],
    ['waybill', waybill, ['WAYBILL', 'WB-2026-0003', 'Cement', 'Goodsreceivedingoodcondition.']],
  ];
  for (const [type, data, wants] of cases) {
    const d = await engine.draw({ kind: 'issued', documentType: type, data }, never);
    assert.equal(d.pageCount, 1, type);
    for (const w of wants) assert.ok(flat(d.text).includes(w), `${type}: missing ${w}`);
  }
  // The template alone is the same function the engine calls: a page it refuses is refused here too.
  assert.throws(() => renderPage({ kind: 'issued', documentType: 'waybill', data: base }, THEME), /TEMPLATE_DATA_INVALID/);
});

test('E11 JavaScript is off inside the page even if a script were present, and the Chromium sandbox is on unless it is switched off on purpose', async () => {
  const scripted = createPdfEngine({ theme: THEME, chromiumSandbox: SANDBOX, build: () => ({
    html: '<!doctype html><html><head><meta charset="utf-8"></head><body>VISIBLE<script>document.body.innerHTML = "HACKED"</script></body></html>', footer: '<div></div>' }) });
  try {
    const d = await scripted.draw(issuedInput(invoice(mkLines(1))), never);
    assert.ok(flat(d.text).includes('VISIBLE') && !flat(d.text).includes('HACKED'));
  } finally { await scripted.close(); }
  assert.deepEqual(launchOptions({}), { chromiumSandbox: true });
  assert.deepEqual(launchOptions({ chromiumSandbox: false }), { chromiumSandbox: false });
  assert.deepEqual(launchOptions({ chromiumSandbox: true }), { chromiumSandbox: true });
});

test('E12 a page that reaches for a real server never reaches it: the request is refused in the browser and the server sees nothing', async () => {
  let hits = 0;
  const server = http.createServer((_req, res) => { hits++; res.statusCode = 200; res.end('x'); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const leaky = createPdfEngine({ theme: THEME, chromiumSandbox: SANDBOX, build: () => ({
    html: `<!doctype html><html><head><meta charset="utf-8"></head><body>hello<img src="http://127.0.0.1:${port}/x.png"></body></html>`, footer: '<div></div>' }) });
  try {
    await assert.rejects(() => leaky.draw(issuedInput(invoice(mkLines(1))), never), /NETWORK_BLOCKED http:\/\/127\.0\.0\.1/);
    assert.equal(hits, 0);
  } finally { await leaky.close(); await new Promise((resolve) => server.close(resolve)); }
});

test('E13 an abort stops a long print quickly instead of letting it run to the end', async () => {
  const rows = Array.from({ length: 30000 }, (_, i) => `<tr><td>row ${i}</td><td>text text text text</td></tr>`).join('');
  const slow = createPdfEngine({ theme: THEME, chromiumSandbox: SANDBOX, build: () => ({
    html: `<!doctype html><html><head><meta charset="utf-8"></head><body><table>${rows}</table></body></html>`, footer: '<div></div>' }) });
  try {
    const c = new AbortController();
    const started = Date.now();
    const pending = slow.draw(issuedInput(invoice(mkLines(1))), c.signal);
    setTimeout(() => c.abort(), 300);
    await assert.rejects(() => pending, /DRAW_ABORTED/);
    const took = Date.now() - started;
    assert.ok(took < 4000, `the abort took ${took} ms to take effect`);
  } finally { await slow.close(); }
});

test('E14 the page size is A4, and Inter travels inside the page as data: six faces (Latin, Latin Extended and Vietnamese, regular and bold) that are real woff2 files', async () => {
  const d = await engine.draw(issuedInput(invoice(mkLines(1))), never);
  const task = pdfjs.getDocument({ data: new Uint8Array(d.pdf), useSystemFonts: false, verbosity: 0 });
  try {
    const page = await (await task.promise).getPage(1);
    const [x0, y0, x1, y1] = page.view;
    assert.deepEqual([x0, y0], [0, 0]);
    assert.ok(Math.abs(x1 - 595.28) < 0.5 && Math.abs(y1 - 841.89) < 0.5, `page size ${x1} x ${y1} points (A4 is 595.28 x 841.89)`);   // Chromium rounds to whole pixels
  } finally { await task.destroy(); }
  // The machine running this test may have Inter installed, so the PDF alone cannot prove the font was embedded: check the page that is sent to the browser.
  const css = interFontCss();
  const faces = [...css.matchAll(/@font-face\{font-family:'Inter';font-style:normal;font-weight:(\d+);src:url\(data:font\/woff2;base64,([A-Za-z0-9+/=]+)\) format\('woff2'\);unicode-range:([^;]+);\}/g)];
  assert.equal(faces.length, 6);
  assert.deepEqual(faces.map((f) => f[1]).sort(), ['400', '400', '400', '700', '700', '700']);
  for (const f of faces) assert.equal(Buffer.from(f[2], 'base64').subarray(0, 4).toString('latin1'), 'wOF2');
  const ranges = faces.map((f) => f[3]);
  assert.ok(ranges.some((r) => r.includes('U+0000-00FF')) && ranges.some((r) => r.includes('U+20A0-20AB')), 'the naira sign (U+20A6) must fall inside an embedded range');
  assert.ok(ranges.some((r) => r.includes('U+1EA0-1EF9')), 'Ọ Ẹ Ụ Ị (U+1ECC, U+1EB8, U+1EE4, U+1ECA) must fall inside an embedded range');
  const out = withFonts('<html><head><title>x</title></head><body>y</body></html>');
  assert.ok(out.includes('<style>@font-face') && out.indexOf('</style></head>') > out.indexOf('<title>'));
  assert.throws(() => withFonts('no head here'), /TEMPLATE_HTML_INVALID/);
});
