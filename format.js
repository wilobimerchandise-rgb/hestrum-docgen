// @ts-check
// Pure functions for the customer share page: money and date text, the WhatsApp link, the token from the address, and the "view model" built from
// the issued snapshot. No DOM, no network, no clock, so every rule here is tested in Node.
// Money is whole kobo as a digit string (never a floating point number); quantities are thousandths; rates are basis points.
// These formats match src/render/template.ts, so the page and the PDF show the same text.

/** @typedef {{ label: string, value: string, strong?: boolean }} Row */
/** @typedef {{ label: string, align: 'start' | 'end' | 'center' }} Column */
/** @typedef {{ heading: string, columns: Column[], rows: string[][] }} Grid */
/** @typedef {{ heading: string, name: string, lines: string[] }} Party */
/** @typedef {{ heading: string, rows: Row[], strong?: boolean }} Block */
/** @typedef {{ number: string, issuer: { name: string, address: string, phone: string, email: string, registration: string, tin: string },
 *   heading: string, refs: Row[], parties: Party[], grids: Grid[], totals: Row[], blocks: Block[], bank: { bank_name: string, account_name: string, account_number: string } | null,
 *   notes: string, stamp: string, whatsapp: string | null }} View */

const KOBO = /^[0-9]{1,18}$/;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const LABELS = /** @type {Record<string, string>} */ ({ invoice: 'Invoice', quotation: 'Quotation', receipt: 'Receipt', credit_note: 'Credit note', waybill: 'Waybill' });
const TOKEN = /^[0-9a-f]{64}$/;

/** @returns {never} */
function fail() { throw new Error('snapshot not displayable'); }

/** @param {unknown} v @returns {Record<string, unknown>} */
function obj(v) { return typeof v === 'object' && v !== null && !Array.isArray(v) ? /** @type {Record<string, unknown>} */ (v) : fail(); }
/** @param {unknown} v @returns {unknown[]} */
function arr(v) { return Array.isArray(v) ? v : fail(); }
/** @param {unknown} v @returns {string} */
function str(v) { return typeof v === 'string' ? v : fail(); }
/** @param {unknown} v @returns {string} */
function opt(v) { return v === null || v === undefined ? '' : str(v); }
/** @param {unknown} v @returns {string} */
function int(v) { return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? String(v) : fail(); }
/** @param {unknown} v @returns {string} */
function kobo(v) { const s = str(v); return KOBO.test(s) ? s : fail(); }

export const documentLabel = (/** @type {string} */ type) => LABELS[type] ?? 'Document';

/** "123456789" kobo -> "1,234,567.89" @param {string} k */
export function formatKobo(k) {
  if (!KOBO.test(k)) return fail();
  const n = BigInt(k);
  return `${(n / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${(n % 100n).toString().padStart(2, '0')}`;
}

/** @param {string} k */
export const naira = (k) => `₦${formatKobo(k)}`;

/** 2500 thousandths -> "2.5" @param {string} milli */
export function formatQty(milli) {
  if (!/^[0-9]{1,15}$/.test(milli)) return fail();
  const n = BigInt(milli);
  const whole = (n / 1000n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const frac = (n % 1000n).toString().padStart(3, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole;
}

/** 750 basis points -> "7.5%" @param {unknown} bp */
export function formatRate(bp) {
  if (typeof bp !== 'number' || !Number.isInteger(bp) || bp < 0 || bp > 10000) return fail();
  const frac = String(bp % 100).padStart(2, '0').replace(/0+$/, '');
  return `${Math.floor(bp / 100)}${frac ? `.${frac}` : ''}%`;
}

/** "2026-11-12" -> "12 November 2026" @param {unknown} v */
export function formatDate(v) {
  const m = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(str(v).slice(0, 10));
  if (!m) return fail();
  const month = Number(m[2]); const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return fail();
  return `${day} ${MONTHS[month - 1]} ${m[1]}`;
}

/** "partly_paid" -> "Partly paid" @param {string} s */
export const statusText = (s) => { const t = s.replace(/_/g, ' ').trim(); return t === '' ? '' : t[0].toUpperCase() + t.slice(1); };

/** @param {string} status */
export const isCancelled = (status) => status === 'void' || status === 'cancelled';

/** The token is read from the part of the address after "#": it is never sent to any server and never put in a referrer.
 *  @param {string} hash @returns {string | null} */
export function tokenFromHash(hash) {
  const t = hash.startsWith('#') ? hash.slice(1) : '';
  return TOKEN.test(t) ? t : null;
}

/** Nigerian numbers only: 0XXXXXXXXXX (11 digits) or 234XXXXXXXXXX (13 digits), with spaces, dashes, brackets or a leading + ignored.
 *  Anything else gives null, and the page shows no WhatsApp button rather than a wrong one. @param {string} phone */
export function whatsappDigits(phone) {
  const digits = phone.replace(/[\s\-().]/g, '').replace(/^\+/, '');
  if (!/^[0-9]+$/.test(digits)) return null;
  if (/^0[0-9]{10}$/.test(digits)) return `234${digits.slice(1)}`;
  if (/^234[0-9]{10}$/.test(digits)) return digits;
  return null;
}

/** @param {string} phone @param {string} type @param {string} number @returns {string | null} */
export function whatsappLink(phone, type, number) {
  const d = whatsappDigits(phone);
  if (d === null) return null;
  const text = `Hello, I am writing about ${documentLabel(type)} ${number}.`;
  return `https://wa.me/${d}?text=${encodeURIComponent(text)}`;
}

/** Only an https link (or a local one, for testing) is ever used as the download address. @param {unknown} u @returns {string | null} */
export function safeDownloadUrl(u) {
  if (typeof u !== 'string') return null;
  try {
    const url = new URL(u);
    const local = url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost');
    return url.protocol === 'https:' || local ? url.toString() : null;
  } catch { return null; }
}

/** @param {...string} v */ const joined = (...v) => v.filter((x) => x !== '').join(' | ');

/** @param {Record<string, unknown>} c @param {string} heading @returns {Party} */
function party(c, heading) {
  return { heading, name: str(c.name), lines: [opt(c.billing_address ?? c.address), c.contact_person ? `Attn: ${opt(c.contact_person)}` : '', joined(opt(c.phone), opt(c.email))].filter((x) => x !== '') };
}

/** @param {Record<string, unknown>} data @returns {Grid} */
function itemGrid(data) {
  const rows = arr(data.lines).map((l) => { const o = obj(l); return [int(o.sn), str(o.description), formatQty(str(o.qty_milli)), formatKobo(kobo(o.unit_kobo)), formatKobo(kobo(o.line_total))]; });
  if (rows.length === 0) fail();
  return { heading: 'Items', columns: [{ label: 'SN', align: 'center' }, { label: 'Description', align: 'start' }, { label: 'Qty', align: 'end' }, { label: 'Unit price (₦)', align: 'end' }, { label: 'Amount (₦)', align: 'end' }], rows };
}

/** @param {Record<string, unknown>} data @param {boolean} withDiscount @returns {Row[]} */
function saleTotals(data, withDiscount) {
  const t = obj(data.totals); const vat = obj(data.vat);
  /** @type {Row[]} */ const rows = [{ label: 'Subtotal', value: naira(kobo(t.subtotal)) }];
  if (withDiscount && BigInt(kobo(t.discount)) > 0n) {
    rows.push({ label: 'Discount', value: `-${naira(kobo(t.discount))}` }, { label: 'Amount before VAT', value: naira(kobo(t.base)) });
  }
  if (vat.enabled === true) rows.push({ label: `VAT (${formatRate(vat.rate_bp)})`, value: naira(kobo(t.vat)) });
  rows.push({ label: 'Total', value: naira(kobo(t.total)), strong: true });
  return rows;
}

/** Builds everything the page shows from one issued snapshot. Throws if the snapshot is not shaped as issued snapshots are.
 *  Bank details are shown only on invoices and quotations (receipts, credit notes and waybills never ask the customer to pay).
 *  @param {string} type @param {unknown} snapshot @returns {View} */
export function buildView(type, snapshot) {
  const data = obj(snapshot);
  const b = obj(data.business); const d = obj(data.document); const vat = data.vat === undefined ? {} : obj(data.vat);
  const number = str(d.number);
  const showTin = vat.enabled === true && (type === 'invoice' || type === 'quotation' || type === 'credit_note');
  /** @type {View} */
  const view = {
    number,
    issuer: { name: str(b.name), address: opt(b.address), phone: opt(b.phone), email: opt(b.email), registration: opt(b.registration_number), tin: showTin ? opt(b.tin) : '' },
    heading: `${documentLabel(type)} ${number}`, refs: [], parties: [], grids: [], totals: [], blocks: [], bank: null,
    notes: opt(d.notes), stamp: '', whatsapp: null,
  };
  /** @param {string} label @param {string} value */
  const ref = (label, value) => { if (value !== '') view.refs.push({ label, value }); };
  ref('Issue date', formatDate(d.issue_date));

  if (type === 'invoice' || type === 'quotation') {
    if (type === 'invoice') {
      if (d.due_date) ref('Due date', formatDate(d.due_date));
      const terms = d.payment_terms_days;
      if (typeof terms === 'number' && Number.isInteger(terms) && terms >= 0) ref('Payment terms', `${terms} day${terms === 1 ? '' : 's'}`);
    } else if (d.valid_until) ref('Valid until', formatDate(d.valid_until));
    if (d.po_reference) ref('Reference', str(d.po_reference));
    view.parties.push(party(obj(data.customer), 'Bill to'));
    view.grids.push(itemGrid(data));
    view.totals = saleTotals(data, true);
    const bank = obj(data.bank);
    view.bank = { bank_name: str(bank.bank_name), account_name: str(bank.account_name), account_number: str(bank.account_number) };
  } else if (type === 'receipt') {
    const p = obj(data.payment); const t = obj(data.totals);
    ref('Payment received', formatDate(p.paid_on)); ref('Method', str(p.method).replace(/_/g, ' ')); ref('Reference', opt(p.reference));
    view.parties.push(party(obj(data.customer), 'Received from'));
    const rows = arr(data.applied).map((a) => { const o = obj(a); return [int(o.sn), str(o.invoice_number), formatKobo(kobo(o.invoice_total)), formatKobo(kobo(o.earlier_paid)), formatKobo(kobo(o.cash)), formatKobo(kobo(o.wht)), formatKobo(kobo(o.balance_after))]; });
    if (rows.length === 0) fail();
    view.grids.push({ heading: 'Applied to', columns: [{ label: 'SN', align: 'center' }, { label: 'Invoice', align: 'start' }, { label: 'Invoice total (₦)', align: 'end' }, { label: 'Earlier (₦)', align: 'end' }, { label: 'Paid now (₦)', align: 'end' }, { label: 'WHT (₦)', align: 'end' }, { label: 'Balance (₦)', align: 'end' }], rows });
    view.totals = [{ label: 'Paid on this receipt', value: naira(kobo(t.paid_on_this_receipt)) }, { label: 'Withholding tax credited', value: naira(kobo(t.wht)) }, { label: 'Total settled', value: naira(kobo(t.settled)), strong: true }];
    const stamp = str(data.stamp);
    if (stamp !== 'PAID' && stamp !== 'PART PAID') fail();
    view.stamp = stamp;
  } else if (type === 'credit_note') {
    const t = obj(data.totals); const e = obj(data.effect_on_invoice);
    ref('Against invoice', str(d.invoice_number));
    view.parties.push(party(obj(data.customer), 'Credited to'));
    if (d.reason) view.blocks.push({ heading: 'Reason', rows: [{ label: '', value: str(d.reason) }] });
    view.grids.push(itemGrid(data));
    view.totals = [{ label: 'Credit before VAT', value: naira(kobo(t.subtotal)) }];
    if (vat.enabled === true) view.totals.push({ label: `VAT (${formatRate(vat.rate_bp)})`, value: naira(kobo(t.vat)) });
    view.totals.push({ label: 'Total credit', value: naira(kobo(t.total)), strong: true });
    view.blocks.push({ heading: `Effect on invoice ${str(d.invoice_number)}`, strong: true, rows: [
      { label: 'Invoice total', value: naira(kobo(e.invoice_total)) }, { label: 'Earlier credits', value: naira(kobo(e.earlier_credits)) }, { label: 'This credit', value: naira(kobo(e.this_credit)) },
      { label: 'Net invoice', value: naira(kobo(e.net_invoice)) }, { label: 'Paid to date', value: naira(kobo(e.paid_to_date)) }, { label: 'Balance due', value: naira(kobo(e.balance_due)) }] });
  } else if (type === 'waybill') {
    // A waybill carries no money anywhere (playbook 7.9): nothing monetary is read from the snapshot.
    const to = obj(data.deliver_to); const dv = obj(data.delivery); const t = obj(data.totals); const dispatch = data.dispatch === undefined ? {} : obj(data.dispatch);
    if (d.source_number) ref('Linked to', `${str(d.source_type).replace(/_/g, ' ')} ${str(d.source_number)}`);
    view.parties.push({ heading: 'Deliver to', name: str(to.name), lines: [opt(to.address), opt(to.phone)].filter((x) => x !== '') });
    const rows = arr(data.lines).map((l) => { const o = obj(l); return [int(o.sn), str(o.description), formatQty(str(o.qty_milli)), str(o.unit), opt(o.remarks)]; });
    if (rows.length === 0) fail();
    view.grids.push({ heading: 'Goods', columns: [{ label: 'SN', align: 'center' }, { label: 'Description', align: 'start' }, { label: 'Qty', align: 'end' }, { label: 'Unit', align: 'start' }, { label: 'Remarks', align: 'start' }], rows });
    view.totals = [{ label: 'Total lines', value: int(t.line_count) }, { label: 'Total quantity', value: arr(t.quantities).map((q) => { const o = obj(q); return `${formatQty(str(o.qty_milli))} ${str(o.unit)}`; }).join(', ') }];
    /** @type {Row[]} */ const delivery = [];
    if (opt(dv.driver_name)) delivery.push({ label: 'Driver', value: opt(dv.driver_name) });
    if (opt(dv.vehicle_number)) delivery.push({ label: 'Vehicle number', value: opt(dv.vehicle_number) });
    if (dv.date) delivery.push({ label: 'Delivery date', value: formatDate(dv.date) });
    if (opt(dv.receiver_name)) delivery.push({ label: 'Received by', value: opt(dv.receiver_name) });
    if (delivery.length > 0) view.blocks.push({ heading: 'Delivery information', rows: delivery });
    if (dispatch.exceeds_source === true && opt(dispatch.reason)) view.blocks.push({ heading: 'Dispatch above ordered quantity', rows: [{ label: '', value: opt(dispatch.reason) }] });
  } else fail();

  view.whatsapp = whatsappLink(view.issuer.phone, type, number);
  return view;
}
