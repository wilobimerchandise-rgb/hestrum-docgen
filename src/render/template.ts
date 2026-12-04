// The document template (Playbook 7.6, 7.9, 11.5, 11.5a): a pure function from an issued snapshot (or a draft preview payload) to the HTML
// that the PDF engine prints, plus the footer the engine prints on every page.
//
// Rules this file follows:
//  * Every piece of text from the snapshot goes through esc(): a customer called "<script>" prints as the text "<script>", never as markup.
//  * The page carries a Content-Security-Policy that allows no scripts, no network and no frames, so even a mistake in esc() cannot run code.
//  * Money arrives as whole-kobo digit strings and is only ever formatted as text. Quantities are thousandths. Rates are basis points.
//    Anything else throws TEMPLATE_DATA_INVALID: a job fails visibly and is retried or alerted, it is never drawn half-understood.
//  * Nothing depends on the clock. The same snapshot always gives the same text, which is what lets a re-render be verified by its text.
//  * Every item table and totals block is a fully bordered grid with collapsed borders, a repeating header and rows that never split.
//  * The waybill carries no money anywhere.
//
// Not drawn yet, because the playbook text for them (section 11.11) is not in this repository: the logo, the authorised signature box,
// the stamp box. The brand colours and the credit line text are passed in; the playbook gives neither a value.

import { nairaInWords } from './words.ts';

export type Theme = {
  brand: string;            // #RRGGBB: the table header fill
  brandLight: string;       // #RRGGBB: the Total row fill
  creditText: string | null; // for example "Prepared with Hestrum DocGen"; null while the credit is off
};

export type Page = { html: string; footer: string };

type Obj = Record<string, unknown>;

const fail = (): never => { throw new Error('TEMPLATE_DATA_INVALID'); };
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

export function esc(v: unknown): string {
  return String(v ?? '').replace(/[&<>"']/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;'));
}

function obj(v: unknown): Obj { return isObj(v) ? v : fail(); }
function arr(v: unknown): unknown[] { return Array.isArray(v) ? v : fail(); }
function str(v: unknown): string { return typeof v === 'string' ? v : fail(); }
function int(v: unknown): string { return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? String(v) : fail(); }
function optStr(v: unknown): string { return v === null || v === undefined ? '' : str(v); }

const KOBO = /^[0-9]{1,18}$/;
function kobo(v: unknown): string { const s = str(v); return KOBO.test(s) ? s : fail(); }

// 123456789 kobo -> "1,234,567.89"
export function formatKobo(k: string): string {
  if (!KOBO.test(k)) return fail();
  const n = BigInt(k);
  const naira = (n / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${naira}.${(n % 100n).toString().padStart(2, '0')}`;
}

// 2500 thousandths -> "2.5"; 1000 -> "1"; 125 -> "0.125"
export function formatQty(milli: string): string {
  if (!/^[0-9]{1,15}$/.test(milli)) return fail();
  const n = BigInt(milli);
  const whole = (n / 1000n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const frac = (n % 1000n).toString().padStart(3, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole;
}

// 750 basis points -> "7.5%"
export function formatRate(bp: unknown): string {
  if (typeof bp !== 'number' || !Number.isInteger(bp) || bp < 0 || bp > 10000) return fail();
  const whole = Math.floor(bp / 100);
  const frac = String(bp % 100).padStart(2, '0').replace(/0+$/, '');
  return `${whole}${frac ? `.${frac}` : ''}%`;
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
// "2026-11-12" -> "12 November 2026"
export function formatDate(v: unknown): string {
  const s = str(v).slice(0, 10);
  const m = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(s);
  if (!m) return fail();
  const month = Number(m[2]); const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return fail();
  return `${day} ${MONTHS[month - 1]} ${m[1]}`;
}

const HEX = /^#[0-9a-fA-F]{6}$/;

const CSS = (t: Theme) => `
@page { size: A4 portrait; margin: 14mm 14mm 18mm 14mm; }
* { box-sizing: border-box; }
html { font-family: Inter, 'Segoe UI', Arial, sans-serif; font-size: 10pt; color: #111; }
body { margin: 0; font-variant-numeric: tabular-nums; line-height: 1.35; }
h1 { font-size: 18pt; margin: 0; letter-spacing: 0.04em; }
h2 { font-size: 10pt; margin: 0 0 2mm; text-transform: uppercase; letter-spacing: 0.06em; }
.band { border-bottom: 3px solid ${t.brand}; padding-bottom: 3mm; margin-bottom: 4mm; display: flex; justify-content: space-between; gap: 8mm; }
.biz-name { font-size: 14pt; font-weight: 700; }
.small { font-size: 9pt; }
.cols { display: flex; gap: 8mm; margin-bottom: 4mm; }
.cols > div { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.keep { break-inside: avoid; page-break-inside: avoid; }
table { border-collapse: collapse; width: 100%; table-layout: fixed; margin: 0 0 4mm; font-size: 9pt; }
thead { display: table-header-group; }
tr { break-inside: avoid; page-break-inside: avoid; }
th, td { border: 1px solid #111; padding: 1.5mm 2mm; vertical-align: top; overflow-wrap: anywhere; }
th { background: ${t.brand}; color: #fff; font-weight: 700; text-align: left; }
.c { text-align: center; } .r { text-align: right; }
table.grid { width: 85mm; margin-left: auto; border: 3px solid #111; }
table.grid th, table.grid td { border: 2px solid #111; background: #fff; color: #111; text-align: left; }
table.grid td.r { text-align: right; }
table.grid tr.total td { font-weight: 700; background: ${t.brandLight}; }
table.wide { width: 100%; }
.words { margin: 0 0 4mm; font-weight: 600; }
.stamp { display: inline-block; border: 3px solid ${t.brand}; color: ${t.brand}; font-weight: 700; font-size: 16pt; padding: 1mm 4mm; letter-spacing: 0.1em; }
.note { white-space: pre-wrap; overflow-wrap: anywhere; }
.watermark { position: fixed; top: 0; left: 0; width: 100%; height: 100%; z-index: -1; display: flex; align-items: center; justify-content: center; pointer-events: none; }
.watermark span { font-size: 110pt; font-weight: 700; color: #000; opacity: 0.07; transform: rotate(-35deg); letter-spacing: 0.1em; }
`;

function lines(...rows: string[]): string { return rows.filter((r) => r !== '').join('<br>'); }

function letterhead(data: Obj, showTin: boolean): string {
  const b = obj(data.business);
  const reg = optStr(b.registration_number);
  const tin = showTin ? optStr(b.tin) : '';
  return `<div class="band"><div><div class="biz-name">${esc(str(b.name))}</div>
<div class="small">${lines(esc(optStr(b.address)), esc([optStr(b.phone), optStr(b.email)].filter(Boolean).join(' | ')),
    reg ? `RC/Reg. No: ${esc(reg)}` : '', tin ? `TIN: ${esc(tin)}` : '')}</div></div></div>`;
}

function title(label: string, refs: string[]): string {
  return `<div class="keep"><h1>${esc(label)}</h1><div class="small">${refs.filter(Boolean).join('<br>')}</div></div>`;
}

function billTo(c: Obj, heading = 'Bill to'): string {
  const rows = [esc(optStr(c.billing_address ?? c.address)), c.contact_person ? `Attn: ${esc(optStr(c.contact_person))}` : '',
    esc([optStr(c.phone), optStr(c.email)].filter(Boolean).join(' | '))];
  return `<div class="keep"><h2>${esc(heading)}</h2><strong>${esc(str(c.name))}</strong><br><span class="small">${lines(...rows)}</span></div>`;
}

function table(head: { label: string; cls?: string; width: string }[], rows: string[][], cls = ''): string {
  const cols = head.map((h) => `<col style="width:${h.width}">`).join('');
  const th = head.map((h) => `<th scope="col" class="${h.cls ?? ''}">${esc(h.label)}</th>`).join('');
  const body = rows.map((r) => `<tr>${r.map((cell, i) => `<td class="${head[i].cls ?? ''}">${cell}</td>`).join('')}</tr>`).join('');
  return `<table class="${cls}"><colgroup>${cols}</colgroup><thead><tr>${th}</tr></thead><tbody>${body}</tbody></table>`;
}

function grid(rows: { label: string; value: string; total?: boolean }[]): string {
  const body = rows.map((r) => `<tr${r.total ? ' class="total"' : ''}><td>${esc(r.label)}</td><td class="r">${esc(r.value)}</td></tr>`).join('');
  return `<table class="grid keep"><tbody>${body}</tbody></table>`;
}

const NAIRA = '₦';
const money = (k: string) => `${NAIRA}${formatKobo(k)}`;

function itemTable(data: Obj): string {
  const rows = arr(data.lines).map((l) => {
    const o = obj(l);
    return [esc(int(o.sn)), esc(str(o.description)), esc(formatQty(str(o.qty_milli))), esc(formatKobo(kobo(o.unit_kobo))), esc(formatKobo(kobo(o.line_total)))];
  });
  if (rows.length === 0) fail();
  return table([{ label: 'SN', cls: 'c', width: '10mm' }, { label: 'Description', width: 'auto' }, { label: 'Qty', cls: 'r', width: '20mm' },
    { label: `Unit price (${NAIRA})`, cls: 'r', width: '30mm' }, { label: `Amount (${NAIRA})`, cls: 'r', width: '32mm' }], rows);
}

function vatLabel(vat: Obj): string { return `VAT (${formatRate(vat.rate_bp)})`; }

function totalsGrid(data: Obj, includeDiscount: boolean): string {
  const t = obj(data.totals); const vat = obj(data.vat);
  const rows: { label: string; value: string; total?: boolean }[] = [{ label: 'Subtotal', value: money(kobo(t.subtotal)) }];
  if (includeDiscount && BigInt(kobo(t.discount)) > 0n) {
    rows.push({ label: 'Discount', value: `-${money(kobo(t.discount))}` });
    rows.push({ label: 'Amount before VAT', value: money(kobo(t.base)) });
  }
  if (vat.enabled === true) rows.push({ label: vatLabel(vat), value: money(kobo(t.vat)) });
  rows.push({ label: 'Total', value: money(kobo(t.total)), total: true });
  return grid(rows);
}

function notes(data: Obj): string {
  const d = obj(data.document); const n = optStr(d.notes);
  return n ? `<div class="keep"><h2>Notes</h2><div class="note">${esc(n)}</div></div>` : '';
}

function bankBlock(data: Obj): string {
  const b = obj(data.bank);
  return `<div class="keep"><h2>Payment details</h2><div class="small">${lines(`Bank: ${esc(str(b.bank_name))}`, `Account name: ${esc(str(b.account_name))}`,
    `Account number: ${esc(str(b.account_number))}`)}</div></div>`;
}

function termsLine(d: Obj, type: string): string {
  if (type === 'invoice') {
    const terms = d.payment_terms_days;
    const t = typeof terms === 'number' && Number.isInteger(terms) && terms >= 0 ? `Payment terms: ${terms} day${terms === 1 ? '' : 's'}` : '';
    return lines(d.due_date ? `Due date: ${esc(formatDate(d.due_date))}` : '', t);
  }
  if (type === 'quotation') return d.valid_until ? `Valid until: ${esc(formatDate(d.valid_until))}` : '';
  return '';
}

function wordsBlock(total: string): string { return `<p class="words keep">Amount in words: ${esc(nairaInWords(total))}</p>`; }

function saleDocument(type: 'invoice' | 'quotation', data: Obj, preview: boolean): string {
  const d = obj(data.document); const t = obj(data.totals);
  const label = type === 'invoice' ? 'INVOICE' : 'QUOTATION';
  const number = preview ? '' : esc(str(d.number));
  const refs = [number ? `${label === 'INVOICE' ? 'Invoice' : 'Quotation'} No: <strong>${number}</strong>` : '', preview ? '' : `Issue date: ${esc(formatDate(d.issue_date))}`,
    termsLine(d, type), d.po_reference ? `Reference: ${esc(str(d.po_reference))}` : ''];
  return `${letterhead(data, obj(data.vat).enabled === true)}
<div class="cols"><div>${title(label, refs)}</div><div>${billTo(obj(data.customer))}</div></div>
${itemTable(data)}
${totalsGrid(data, true)}
${wordsBlock(kobo(t.total))}
<div class="cols">${bankBlock(data)}${notes(data) ? `<div>${notes(data)}</div>` : ''}</div>`;
}

function receipt(data: Obj, preview: boolean): string {
  if (preview) fail();                                    // receipts are never drafts
  const d = obj(data.document); const p = obj(data.payment); const t = obj(data.totals);
  const applied = arr(data.applied).map((a) => {
    const o = obj(a);
    return [esc(int(o.sn)), esc(str(o.invoice_number)), esc(formatKobo(kobo(o.invoice_total))), esc(formatKobo(kobo(o.earlier_paid))),
      esc(formatKobo(kobo(o.cash))), esc(formatKobo(kobo(o.wht))), esc(formatKobo(kobo(o.balance_after)))];
  });
  if (applied.length === 0) fail();
  const stamp = str(data.stamp);
  if (stamp !== 'PAID' && stamp !== 'PART PAID') fail();
  const method = esc(str(p.method).replace(/_/g, ' '));
  return `${letterhead(data, false)}
<div class="cols"><div>${title('RECEIPT', [`Receipt No: <strong>${esc(str(d.number))}</strong>`, `Date: ${esc(formatDate(d.issue_date))}`,
    `Payment received: ${esc(formatDate(p.paid_on))}`, `Method: ${method}`, p.reference ? `Reference: ${esc(str(p.reference))}` : ''])}</div>
<div>${billTo(obj(data.customer), 'Received from')}</div></div>
<div class="keep"><h2>Applied to</h2>${table([{ label: 'SN', cls: 'c', width: '10mm' }, { label: 'Invoice', width: 'auto' }, { label: `Invoice total (${NAIRA})`, cls: 'r', width: '28mm' },
    { label: `Earlier (${NAIRA})`, cls: 'r', width: '24mm' }, { label: `Paid now (${NAIRA})`, cls: 'r', width: '24mm' }, { label: `WHT (${NAIRA})`, cls: 'r', width: '20mm' },
    { label: `Balance (${NAIRA})`, cls: 'r', width: '24mm' }], applied)}</div>
${grid([{ label: 'Paid on this receipt', value: money(kobo(t.paid_on_this_receipt)) }, { label: 'Withholding tax credited', value: money(kobo(t.wht)) },
    { label: 'Total settled', value: money(kobo(t.settled)), total: true }])}
${wordsBlock(kobo(t.paid_on_this_receipt))}
<div class="keep"><span class="stamp">${esc(stamp)}</span></div>`;
}

function creditNote(data: Obj, preview: boolean): string {
  if (preview) fail();
  const d = obj(data.document); const t = obj(data.totals); const e = obj(data.effect_on_invoice); const vat = obj(data.vat);
  const credit: { label: string; value: string; total?: boolean }[] = [{ label: 'Credit before VAT', value: money(kobo(t.subtotal)) }];
  if (vat.enabled === true) credit.push({ label: vatLabel(vat), value: money(kobo(t.vat)) });
  credit.push({ label: 'Total credit', value: money(kobo(t.total)), total: true });
  return `${letterhead(data, vat.enabled === true)}
<div class="cols"><div>${title('CREDIT NOTE', [`Credit Note No: <strong>${esc(str(d.number))}</strong>`, `Date: ${esc(formatDate(d.issue_date))}`,
    `Against invoice: ${esc(str(d.invoice_number))}`])}</div><div>${billTo(obj(data.customer), 'Credited to')}</div></div>
${d.reason ? `<div class="keep"><h2>Reason</h2><div class="note">${esc(str(d.reason))}</div></div>` : ''}
${itemTable(data)}
${grid(credit)}
${wordsBlock(kobo(t.total))}
<div class="keep"><h2>Effect on invoice ${esc(str(d.invoice_number))}</h2>${grid([{ label: 'Invoice total', value: money(kobo(e.invoice_total)) },
    { label: 'Earlier credits', value: money(kobo(e.earlier_credits)) }, { label: 'This credit', value: money(kobo(e.this_credit)) },
    { label: 'Net invoice', value: money(kobo(e.net_invoice)) }, { label: 'Paid to date', value: money(kobo(e.paid_to_date)) },
    { label: 'Balance due', value: money(kobo(e.balance_due)), total: true }])}</div>`;
}

function waybill(data: Obj, preview: boolean): string {
  if (preview) fail();
  const d = obj(data.document); const to = obj(data.deliver_to); const dv = obj(data.delivery); const t = obj(data.totals);
  const rows = arr(data.lines).map((l) => {
    const o = obj(l);
    return [esc(int(o.sn)), esc(str(o.description)), esc(formatQty(str(o.qty_milli))), esc(str(o.unit)), esc(optStr(o.remarks))];
  });
  if (rows.length === 0) fail();
  const perUnit = arr(t.quantities).map((q) => { const o = obj(q); return `${formatQty(str(o.qty_milli))} ${str(o.unit)}`; });
  const source = d.source_number ? `${esc(str(d.source_type).replace(/_/g, ' '))} ${esc(str(d.source_number))}` : '';
  const dispatch = obj(data.dispatch);
  return `${letterhead(data, false)}
<div class="cols"><div>${title('WAYBILL', [`Waybill No: <strong>${esc(str(d.number))}</strong>`, `Issue date: ${esc(formatDate(d.issue_date))}`,
    source ? `Linked to: ${source}` : ''])}</div></div>
<div class="cols"><div class="keep"><h2>Deliver to</h2><strong>${esc(str(to.name))}</strong><br><span class="small">${lines(esc(optStr(to.address)), esc(optStr(to.phone)))}</span></div>
<div class="keep"><h2>From</h2><strong>${esc(str(obj(data.business).name))}</strong><br><span class="small">${esc(optStr(obj(data.business).address))}</span></div></div>
<div class="keep"><h2>Delivery information</h2><table class="wide"><tbody>
<tr><th scope="row" style="width:35mm">Driver</th><td>${esc(optStr(dv.driver_name))}</td><th scope="row" style="width:35mm">Vehicle number</th><td>${esc(optStr(dv.vehicle_number))}</td></tr>
<tr><th scope="row">Delivery date</th><td>${dv.date ? esc(formatDate(dv.date)) : ''}</td><th scope="row">Received by</th><td>${esc(optStr(dv.receiver_name))}</td></tr>
</tbody></table></div>
${table([{ label: 'SN', cls: 'c', width: '10mm' }, { label: 'Description', width: 'auto' }, { label: 'Qty', cls: 'r', width: '22mm' }, { label: 'Unit', width: '24mm' },
    { label: 'Remarks', width: '45mm' }], rows)}
${grid([{ label: 'Total lines', value: int(t.line_count) }, { label: 'Total quantity', value: perUnit.join(', ') }])}
${dispatch.exceeds_source === true ? `<div class="keep"><h2>Dispatch above ordered quantity</h2><div class="note">${esc(optStr(dispatch.reason))}</div></div>` : ''}
${notes(data)}
<div class="keep"><p>Goods received in good condition.</p><p>Name: ______________________ &nbsp; Signature: ______________________ &nbsp; Date: ______________</p></div>`;
}

function footer(type: string, data: Obj, preview: boolean, theme: Theme): string {
  const d = obj(data.document);
  const by = optStr(data.creator_name);
  const left = preview
    ? ['Draft preview. Not an issued document.', by ? `Prepared by ${by}` : ''].filter(Boolean)
    : [by ? `Prepared by ${by}` : '', `Issued ${formatDate(d.issue_date)}`, type === 'waybill' ? '' : 'Thank you for your business.', theme.creditText ?? ''].filter(Boolean);
  return `<div style="font-family:Inter,'Segoe UI',Arial,sans-serif;font-size:8pt;color:#111;width:100%;padding:0 14mm;display:flex;justify-content:space-between;gap:6mm">`
    + `<span>${esc(left.join(' | '))}</span><span style="white-space:nowrap">Page <span class="pageNumber"></span> of <span class="totalPages"></span></span></div>`;
}

export function renderPage(input: { kind: 'issued' | 'preview'; documentType: string; data: Record<string, unknown> }, theme: Theme): Page {
  if (!HEX.test(theme.brand) || !HEX.test(theme.brandLight)) fail();
  if (theme.creditText !== null && (typeof theme.creditText !== 'string' || theme.creditText.trim() === '')) fail();
  const preview = input.kind === 'preview';
  const data = obj(input.data);
  if (preview !== (data.preview === true)) fail();      // a preview is drawn only from a preview payload, an issued PDF never from one
  const type = input.documentType;
  const body = type === 'invoice' || type === 'quotation' ? saleDocument(type, data, preview)
    : type === 'receipt' ? receipt(data, preview)
    : type === 'credit_note' ? creditNote(data, preview)
    : type === 'waybill' ? waybill(data, preview)
    : fail();
  const watermark = preview ? '<div class="watermark" aria-hidden="true"><span>DRAFT</span></div>' : '';
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">`
    + `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:">`
    + `<title>${esc(type)}</title><style>${CSS(theme)}</style></head><body>${watermark}${body}</body></html>`;
  return { html, footer: footer(type, data, preview, theme) };
}
