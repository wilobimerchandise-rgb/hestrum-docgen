// What the server sends, checked before the app uses it. Every parser returns the typed value or null; the screens treat null as "could not read this".
// The app never trusts a shape it did not check, and money stays a digit string.

export type Mode = 'full' | 'read_only' | 'blocked';
export interface Session {
  userId: string; fullName: string; isOwner: boolean; roleName: string | null; mode: Mode; reason: string; caps: readonly string[];
}
export interface Banner { show: boolean; level: 'info' | 'warning' | 'danger'; mode: Mode; reason: string; endsOn: string | null; daysLeft: number | null; graceEndsOn: string | null; }
export interface Dashboard { asOf: string; owed: string; owedInvoices: number; overdue: string; overdueInvoices: number; awaitingApproval: number; }
export interface Page<T> { total: number; limit: number; offset: number; items: T[]; }
export interface DocRow { id: string; docType: string; number: string | null; status: string; customer: string; issueDate: string | null; dueDate: string | null; total: string; balance: string | null; paymentState: string | null; overdue: boolean; createdBy: string | null; }
export interface WaybillRow { id: string; number: string | null; status: string; overdue: boolean; customer: string; deliverTo: string | null; deliveryDate: string | null; sourceNumber: string | null; lines: number; receiver: string | null; deliveredAt: string | null; }
export interface Attention { id: string; userName: string; kind: string; status: string; code: string | null; documentId: string | null; receivedAt: string; }
export interface Alert { id: string; kind: string; createdAt: string; read: boolean; facts: Array<[string, string]>; }

export interface DetailLine { sn: number; description: string; qty: string; unit: string; total: string; }
export interface DetailTotals { subtotal: string | null; discount: string | null; base: string | null; vat: string | null; total: string; }
export interface DetailPosition { settled: string; balance: string; state: string; overdue: boolean; }
export interface DetailPayment { paymentId: string; method: string; paidOn: string | null; status: string; cash: string; wht: string; confirmedAt: string | null; }
export interface DetailApplied { invoiceId: string; invoiceNumber: string | null; cash: string; wht: string; }
export interface TimelineEvent { kind: string; at: string; by: string | null; detail: string | null; count: number | null; cash: string | null; wht: string | null; }
export interface DocDetail {
  id: string; docType: string; number: string | null; status: string; customer: string; customerId: string;
  issueDate: string | null; dueDate: string | null; validUntil: string | null; termsDays: number | null; po: string | null; notes: string | null;
  sourceId: string | null; sourceNumber: string | null; createdBy: string | null; issuedBy: string | null; voidReason: string | null; voidedAt: string | null;
  vatEnabled: boolean; vatRateBp: number | null;
  lines: DetailLine[]; totals: DetailTotals | null; position: DetailPosition | null;
  payments: DetailPayment[]; applied: DetailApplied[]; timeline: TimelineEvent[];
}

export interface ShareLink { linkId: string; createdAt: string; expiresAt: string | null; revokedAt: string | null; state: 'active' | 'expired' | 'revoked'; views: number; lastViewedAt: string | null; }
export interface ShareCreated { linkId: string; token: string; expiresAt: string | null; }

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec | null => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Rec) : null);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const optStr = (v: unknown): string | null | undefined => (v === null || v === undefined ? null : typeof v === 'string' ? v : undefined);
const count = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return v;
  if (typeof v === 'string' && /^[0-9]{1,15}$/.test(v)) return Number(v);
  return null;
};
const kobo = (v: unknown): string | null => (typeof v === 'string' && /^-?[0-9]{1,18}$/.test(v) ? v : null);
const mode = (v: unknown): Mode | null => (v === 'full' || v === 'read_only' || v === 'blocked' ? v : null);

export function parseSession(v: unknown): Session | null {
  const o = rec(v); if (!o) return null;
  const userId = str(o.user_id); const fullName = str(o.full_name); const m = mode(o.mode); const reason = str(o.reason);
  if (userId === null || fullName === null || m === null || reason === null || typeof o.is_owner !== 'boolean' || !Array.isArray(o.capabilities)) return null;
  const caps: string[] = [];
  for (const c of o.capabilities) { const code = str(rec(c)?.code); if (code === null) return null; caps.push(code); }
  const role = optStr(o.role_name); if (role === undefined) return null;
  return { userId, fullName, isOwner: o.is_owner, roleName: role, mode: m, reason, caps };
}

export function parseBanner(v: unknown): Banner | null {
  const o = rec(v); if (!o) return null;
  const m = mode(o.mode); const reason = str(o.reason);
  const level = o.level === 'info' || o.level === 'warning' || o.level === 'danger' ? o.level : null;
  if (m === null || reason === null || level === null || typeof o.show !== 'boolean') return null;
  const endsOn = optStr(o.ends_on); const graceEndsOn = optStr(o.grace_ends_on);
  if (endsOn === undefined || graceEndsOn === undefined) return null;
  const daysLeft = o.days_left === null || o.days_left === undefined ? null : typeof o.days_left === 'number' && Number.isSafeInteger(o.days_left) ? o.days_left : undefined;
  if (daysLeft === undefined) return null;
  return { show: o.show, level, mode: m, reason, endsOn, daysLeft, graceEndsOn };
}

export function parseDashboard(v: unknown): Dashboard | null {
  const o = rec(v); if (!o) return null;
  const asOf = str(o.as_of); const owed = kobo(o.owed); const overdue = kobo(o.overdue);
  const a = count(o.owed_invoices); const b = count(o.overdue_invoices); const c = count(o.awaiting_approval);
  if (asOf === null || owed === null || overdue === null || a === null || b === null || c === null) return null;
  return { asOf, owed, owedInvoices: a, overdue, overdueInvoices: b, awaitingApproval: c };
}

function page<T>(v: unknown, row: (r: Rec) => T | null): Page<T> | null {
  const o = rec(v); if (!o || !Array.isArray(o.items)) return null;
  const total = count(o.total); const limit = count(o.limit); const offset = count(o.offset);
  if (total === null || limit === null || offset === null) return null;
  const items: T[] = [];
  for (const it of o.items) { const r = rec(it); const x = r ? row(r) : null; if (x === null) return null; items.push(x); }
  return { total, limit, offset, items };
}

export const parseDocPage = (v: unknown): Page<DocRow> | null => page(v, (r) => {
  const id = str(r.id); const docType = str(r.doc_type); const status = str(r.status); const customer = str(rec(r.customer)?.name); const total = kobo(r.total);
  const number = optStr(r.number); const issue = optStr(r.issue_date); const due = optStr(r.due_date); const bal = r.balance === null || r.balance === undefined ? null : kobo(r.balance);
  const pay = optStr(r.payment_state); const by = optStr(r.created_by_name);
  if (id === null || docType === null || status === null || customer === null || total === null || number === undefined || issue === undefined || due === undefined || pay === undefined || by === undefined) return null;
  if (r.balance !== null && r.balance !== undefined && bal === null) return null;
  return { id, docType, number, status, customer, issueDate: issue, dueDate: due, total, balance: bal, paymentState: pay, overdue: r.overdue === true, createdBy: by };
});

export const parseWaybillPage = (v: unknown): Page<WaybillRow> | null => page(v, (r) => {
  const id = str(r.id); const status = str(r.status); const customer = str(rec(r.customer)?.name); const lines = count(r.lines_count);
  const number = optStr(r.number); const to = optStr(r.deliver_to_name); const date = optStr(r.delivery_date); const src = optStr(r.source_number);
  if (id === null || status === null || customer === null || lines === null || number === undefined || to === undefined || date === undefined || src === undefined) return null;
  const d = r.delivered === null || r.delivered === undefined ? null : rec(r.delivered);
  if (r.delivered !== null && r.delivered !== undefined && d === null) return null;
  return { id, number, status, overdue: r.overdue === true, customer, deliverTo: to, deliveryDate: date, sourceNumber: src, lines, receiver: d ? str(d.receiver_name) : null, deliveredAt: d ? str(d.delivered_at) : null };
});

export function parseAttention(v: unknown): Attention[] | null {
  if (!Array.isArray(v)) return null;
  const out: Attention[] = [];
  for (const it of v) {
    const r = rec(it); if (!r) return null;
    const id = str(r.id); const userName = str(r.user_name); const kind = str(r.kind); const status = str(r.status); const receivedAt = str(r.received_at);
    const code = optStr(r.code); const doc = optStr(r.document_id);
    if (id === null || userName === null || kind === null || status === null || receivedAt === null || code === undefined || doc === undefined) return null;
    out.push({ id, userName, kind, status, code, documentId: doc, receivedAt });
  }
  return out;
}

export function parseAlerts(v: unknown): { unread: number; items: Alert[] } | null {
  const o = rec(v); if (!o || !Array.isArray(o.items)) return null;
  const unread = count(o.unread); if (unread === null) return null;
  const items: Alert[] = [];
  for (const it of o.items) {
    const r = rec(it); if (!r) return null;
    const id = typeof r.id === 'number' || typeof r.id === 'string' ? String(r.id) : null; const kind = str(r.kind); const createdAt = str(r.created_at);
    if (id === null || kind === null || createdAt === null) return null;
    const facts: Array<[string, string]> = [];
    const p = rec(r.payload);
    if (p) for (const [k, val] of Object.entries(p)) if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') facts.push([k, String(val)]);
    items.push({ id, kind, createdAt, read: r.read_at !== null && r.read_at !== undefined, facts: facts.slice(0, 8) });
  }
  return { unread, items };
}

const optKobo = (v: unknown): string | null | undefined => (v === null || v === undefined ? null : kobo(v) ?? undefined);

/** One document for the detail screen. Anything unexpected makes the whole answer null (the screen then says it could not read it), never a half-drawn page. */
export function parseDocDetail(v: unknown): DocDetail | null {
  const o = rec(v); if (!o) return null;
  const id = str(o.id); const docType = str(o.doc_type); const status = str(o.status);
  const cust = rec(o.customer); const customer = str(cust?.name); const customerId = str(cust?.id);
  const number = optStr(o.number); const issueDate = optStr(o.issue_date); const dueDate = optStr(o.due_date); const validUntil = optStr(o.valid_until);
  const po = optStr(o.po_reference); const notes = optStr(o.notes); const sourceId = optStr(o.source_document_id); const sourceNumber = optStr(o.source_number);
  const createdBy = optStr(o.created_by_name); const issuedBy = optStr(o.issued_by_name); const voidReason = optStr(o.void_reason); const voidedAt = optStr(o.voided_at);
  const terms = o.payment_terms_days === null || o.payment_terms_days === undefined ? null : count(o.payment_terms_days);
  const vat = rec(o.vat);
  if (id === null || docType === null || status === null || customer === null || customerId === null || vat === null || typeof vat.enabled !== 'boolean') return null;
  if ([number, issueDate, dueDate, validUntil, po, notes, sourceId, sourceNumber, createdBy, issuedBy, voidReason, voidedAt].some((x) => x === undefined)) return null;
  if (o.payment_terms_days !== null && o.payment_terms_days !== undefined && terms === null) return null;
  const rate = vat.rate_bp === null || vat.rate_bp === undefined ? null : count(vat.rate_bp);
  if (vat.rate_bp !== null && vat.rate_bp !== undefined && rate === null) return null;

  if (!Array.isArray(o.lines) || !Array.isArray(o.payments) || !Array.isArray(o.applied) || !Array.isArray(o.timeline)) return null;
  const lines: DetailLine[] = [];
  for (const it of o.lines) {
    const r = rec(it); if (!r) return null;
    const sn = count(r.sn); const description = str(r.description); const q = typeof r.qty_milli === 'string' && /^[0-9]{1,15}$/.test(r.qty_milli) ? r.qty_milli : null;
    const unit = kobo(r.unit_kobo); const total = kobo(r.line_total);
    if (sn === null || description === null || q === null || unit === null || total === null) return null;
    lines.push({ sn, description, qty: q, unit, total });
  }
  let totals: DetailTotals | null = null;
  if (o.totals !== null && o.totals !== undefined) {
    const t = rec(o.totals); if (!t) return null;
    const subtotal = optKobo(t.subtotal); const discount = optKobo(t.discount); const base = optKobo(t.base); const vatKobo = optKobo(t.vat); const total = kobo(t.total);
    if (subtotal === undefined || discount === undefined || base === undefined || vatKobo === undefined || total === null) return null;
    totals = { subtotal, discount, base, vat: vatKobo, total };
  }
  let position: DetailPosition | null = null;
  if (o.position !== null && o.position !== undefined) {
    const p = rec(o.position); if (!p) return null;
    const settled = kobo(p.settled); const balance = kobo(p.balance); const state = str(p.state);
    if (settled === null || balance === null || state === null || typeof p.overdue !== 'boolean') return null;
    position = { settled, balance, state, overdue: p.overdue };
  }
  const payments: DetailPayment[] = [];
  for (const it of o.payments) {
    const r = rec(it); if (!r) return null;
    const paymentId = str(r.payment_id); const method = str(r.method); const status2 = str(r.status); const cash = kobo(r.cash); const wht = kobo(r.wht);
    const paidOn = optStr(r.paid_on); const confirmedAt = optStr(r.confirmed_at);
    if (paymentId === null || method === null || status2 === null || cash === null || wht === null || paidOn === undefined || confirmedAt === undefined) return null;
    payments.push({ paymentId, method, paidOn, status: status2, cash, wht, confirmedAt });
  }
  const applied: DetailApplied[] = [];
  for (const it of o.applied) {
    const r = rec(it); if (!r) return null;
    const invoiceId = str(r.invoice_id); const invoiceNumber = optStr(r.invoice_number); const cash = kobo(r.cash); const wht = kobo(r.wht);
    if (invoiceId === null || invoiceNumber === undefined || cash === null || wht === null) return null;
    applied.push({ invoiceId, invoiceNumber, cash, wht });
  }
  const timeline: TimelineEvent[] = [];
  for (const it of o.timeline) {
    const r = rec(it); if (!r) return null;
    const kind = str(r.kind); const at = str(r.at); const by = optStr(r.by_name); const detail = optStr(r.detail);
    const n = r.count === null || r.count === undefined ? null : count(r.count); const cash = optKobo(r.cash); const wht = optKobo(r.wht);
    if (kind === null || at === null || by === undefined || detail === undefined || cash === undefined || wht === undefined) return null;
    if (r.count !== null && r.count !== undefined && n === null) return null;
    timeline.push({ kind, at, by, detail, count: n, cash, wht });
  }
  return {
    id, docType, number: number ?? null, status, customer, customerId, issueDate: issueDate ?? null, dueDate: dueDate ?? null, validUntil: validUntil ?? null, termsDays: terms,
    po: po ?? null, notes: notes ?? null, sourceId: sourceId ?? null, sourceNumber: sourceNumber ?? null, createdBy: createdBy ?? null, issuedBy: issuedBy ?? null,
    voidReason: voidReason ?? null, voidedAt: voidedAt ?? null, vatEnabled: vat.enabled, vatRateBp: rate, lines, totals, position, payments, applied, timeline,
  };
}

/** The answer to create_share_link. The token is shown once and must be 64 lower-case hex characters, as the server makes it. */
export function parseShareCreated(v: unknown): ShareCreated | null {
  const o = rec(v); if (!o) return null;
  const linkId = str(o.link_id); const token = str(o.token); const expiresAt = optStr(o.expires_at);
  if (linkId === null || token === null || !/^[0-9a-f]{64}$/.test(token) || expiresAt === undefined) return null;
  return { linkId, token, expiresAt };
}

export function parseShareLinks(v: unknown): ShareLink[] | null {
  if (!Array.isArray(v)) return null;
  const out: ShareLink[] = [];
  for (const it of v) {
    const r = rec(it); if (!r) return null;
    const linkId = str(r.link_id); const createdAt = str(r.created_at); const expiresAt = optStr(r.expires_at); const revokedAt = optStr(r.revoked_at);
    const views = count(r.view_count); const last = optStr(r.last_viewed_at);
    const state = r.state === 'active' || r.state === 'expired' || r.state === 'revoked' ? r.state : null;
    if (linkId === null || createdAt === null || expiresAt === undefined || revokedAt === undefined || views === null || last === undefined || state === null) return null;
    out.push({ linkId, createdAt, expiresAt, revokedAt, state, views, lastViewedAt: last });
  }
  return out;
}

export interface PendingPayment { paymentId: string; customerId: string; customer: string; amount: string; method: string; paidOn: string; reference: string | null; recordedBy: string | null; recordedAt: string; mine: boolean; }
export interface OpenInvoiceRow { invoiceId: string; number: string | null; issueDate: string | null; dueDate: string | null; total: string; balance: string; overdue: boolean; }
export interface Confirmed { paymentId: string; receiptId: string; receiptNumber: string; already: boolean; }

export const parsePendingPayments = (v: unknown): Page<PendingPayment> | null => page(v, (r) => {
  const paymentId = str(r.payment_id); const c = rec(r.customer); const amount = kobo(r.amount); const method = str(r.method); const paidOn = str(r.paid_on);
  const reference = optStr(r.reference); const by = optStr(r.recorded_by_name); const at = str(r.recorded_at);
  const customerId = c ? str(c.id) : null; const customer = c ? str(c.name) : null;
  if (paymentId === null || customerId === null || customer === null || amount === null || amount.startsWith('-') || method === null || paidOn === null
    || reference === undefined || by === undefined || at === null || typeof r.mine !== 'boolean') return null;
  return { paymentId, customerId, customer, amount, method, paidOn, reference, recordedBy: by, recordedAt: at, mine: r.mine };
});

export function parseOpenInvoices(v: unknown): OpenInvoiceRow[] | null {
  if (!Array.isArray(v)) return null;
  const out: OpenInvoiceRow[] = [];
  for (const it of v) {
    const r = rec(it); if (!r) return null;
    const invoiceId = str(r.invoice_id); const number = optStr(r.number); const issueDate = optStr(r.issue_date); const dueDate = optStr(r.due_date);
    const total = kobo(r.total); const balance = kobo(r.balance);
    if (invoiceId === null || number === undefined || issueDate === undefined || dueDate === undefined || total === null || balance === null || balance.startsWith('-') || typeof r.overdue !== 'boolean') return null;
    out.push({ invoiceId, number, issueDate, dueDate, total, balance, overdue: r.overdue });
  }
  return out;
}

/** record_payment answers with the new payment's id. */
export const parsePaymentId = (v: unknown): string | null => (typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v) ? v : null);

export function parseConfirmed(v: unknown): Confirmed | null {
  const o = rec(v); if (!o) return null;
  const paymentId = str(o.payment_id); const receiptId = str(o.receipt_id); const receiptNumber = str(o.receipt_number);
  if (paymentId === null || receiptId === null || receiptNumber === null || typeof o.already_confirmed !== 'boolean') return null;
  return { paymentId, receiptId, receiptNumber, already: o.already_confirmed };
}

export interface CustomerHit { id: string; name: string; phone: string | null; }

/** The rows of search_customers, kept to what a person needs to pick the right one: the name and a phone number to tell two of the same name apart. */
export function parseCustomerHits(v: unknown): CustomerHit[] | null {
  if (!Array.isArray(v)) return null;
  const out: CustomerHit[] = [];
  for (const it of v) {
    const r = rec(it); if (!r) return null;
    const id = str(r.id); const name = str(r.name); const phone = optStr(r.phone);
    if (id === null || name === null || phone === undefined) return null;
    out.push({ id, name, phone });
  }
  return out;
}

// --- Customers (migration 0036) ------------------------------------------------------------------------------------------------------------------------
export interface CustomerRow { id: string; name: string; phone: string | null; email: string | null; contactPerson: string | null; openInvoices: number; owed: string; overdue: string; }
export interface CustomerFull { id: string; name: string; billingAddress: string; contactPerson: string | null; phone: string | null; email: string | null; notes: string | null; }
export interface OwedInvoice { invoiceId: string; number: string | null; dueDate: string | null; balance: string; daysOver: number; overdue: boolean; }
/** What a customer owes. Null (not zero) for a person who is not allowed to see money: "not shown" must never read as "owes nothing". */
export interface CustomerBalance { owed: string; overdue: string; openInvoices: number; invoices: OwedInvoice[]; }
export interface CustomerOverview { customer: CustomerFull; balance: CustomerBalance | null; }

const nonNegKobo = (v: unknown): string | null => { const k = kobo(v); return k === null || k.startsWith('-') ? null : k; };

export const parseCustomerPage = (v: unknown): Page<CustomerRow> | null => page(v, (r) => {
  const id = str(r.id); const name = str(r.name); const phone = optStr(r.phone); const email = optStr(r.email); const contact = optStr(r.contact_person);
  const n = count(r.open_invoices); const owed = nonNegKobo(r.owed); const overdue = nonNegKobo(r.overdue);
  if (id === null || name === null || phone === undefined || email === undefined || contact === undefined || n === null || owed === null || overdue === null) return null;
  return { id, name, phone, email, contactPerson: contact, openInvoices: n, owed, overdue };
});

export function parseCustomerOverview(v: unknown): CustomerOverview | null {
  const o = rec(v); const c = o ? rec(o.customer) : null; if (!o || !c) return null;
  const id = str(c.id); const name = str(c.name); const address = str(c.billing_address);
  const contact = optStr(c.contact_person); const phone = optStr(c.phone); const email = optStr(c.email); const notes = optStr(c.notes);
  if (id === null || name === null || address === null || contact === undefined || phone === undefined || email === undefined || notes === undefined) return null;
  const customer: CustomerFull = { id, name, billingAddress: address, contactPerson: contact, phone, email, notes };
  if (o.balance === null) return { customer, balance: null };
  const b = rec(o.balance); if (!b || !Array.isArray(b.invoices)) return null;
  const owed = nonNegKobo(b.owed); const overdue = nonNegKobo(b.overdue); const n = count(b.open_invoices);
  if (owed === null || overdue === null || n === null) return null;
  const invoices: OwedInvoice[] = [];
  for (const it of b.invoices) {
    const r = rec(it); if (!r) return null;
    const invoiceId = str(r.invoice_id); const number = optStr(r.number); const due = optStr(r.due_date); const balance = nonNegKobo(r.balance); const days = count(r.days_over);
    if (invoiceId === null || number === undefined || due === undefined || balance === null || days === null || typeof r.overdue !== 'boolean') return null;
    invoices.push({ invoiceId, number, dueDate: due, balance, daysOver: days, overdue: r.overdue });
  }
  return { customer, balance: { owed, overdue, openInvoices: n, invoices } };
}

/** The id answer of create_customer: a server id, nothing else. */
export const parseCustomerId = (v: unknown): string | null => parsePaymentId(v);

// --- Customer import (migration 0027) --------------------------------------------------------------------------------------------------------------
export type ImportVerdict = 'ok' | 'duplicate_existing' | 'duplicate_in_file' | 'invalid';
export interface ImportRowResult { row: number; verdict: ImportVerdict; codes: string[]; warnings: string[]; }
export interface ImportPreview { total: number; ok: number; duplicateExisting: number; duplicateInFile: number; invalid: number; noPhone: number; hash: string; rows: ImportRowResult[]; }
export interface ImportCommitted { batchId: string; imported: number; skipped: number; }
export interface ImportBatch { id: string; sourceName: string | null; createdAt: string; rowCount: number; importedCount: number; skippedCount: number; status: 'committed' | 'reversed'; reversedAt: string | null; reverseReason: string | null; }

const VERDICTS: readonly string[] = ['ok', 'duplicate_existing', 'duplicate_in_file', 'invalid'];
const strings = (v: unknown): string[] | null => (Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : null);

/** The server's verdict on every row. Refused unless the counts add up to the total and every row is there once, in order: a short or shuffled answer must never be shown as a preview. */
export function parseImportPreview(v: unknown): ImportPreview | null {
  const o = rec(v); if (!o || !Array.isArray(o.rows)) return null;
  const total = count(o.total); const ok = count(o.ok); const dx = count(o.duplicate_existing); const df = count(o.duplicate_in_file); const inv = count(o.invalid); const hash = str(o.hash);
  if (total === null || ok === null || dx === null || df === null || inv === null || hash === null || !/^[0-9a-f]{64}$/.test(hash)) return null;
  if (total < 1 || ok + dx + df + inv !== total || o.rows.length !== total) return null;
  const rows: ImportRowResult[] = []; let noPhone = 0;
  const seen = { ok: 0, duplicate_existing: 0, duplicate_in_file: 0, invalid: 0 };
  for (let i = 0; i < o.rows.length; i++) {
    const r = rec(o.rows[i]); if (!r) return null;
    const row = count(r.row); const verdict = str(r.verdict); const codes = strings(r.codes); const warnings = strings(r.warnings);
    if (row !== i + 1 || verdict === null || !VERDICTS.includes(verdict) || codes === null || warnings === null) return null;
    seen[verdict as ImportVerdict] += 1;
    if (warnings.includes('NO_PHONE')) noPhone += 1;
    rows.push({ row, verdict: verdict as ImportVerdict, codes, warnings });
  }
  if (seen.ok !== ok || seen.duplicate_existing !== dx || seen.duplicate_in_file !== df || seen.invalid !== inv) return null;
  return { total, ok, duplicateExisting: dx, duplicateInFile: df, invalid: inv, noPhone, hash, rows };
}

export function parseImportCommitted(v: unknown): ImportCommitted | null {
  const o = rec(v); if (!o) return null;
  const batchId = str(o.batch_id); const imported = count(o.imported); const skipped = count(o.skipped);
  return batchId === null || imported === null || skipped === null || imported < 1 ? null : { batchId, imported, skipped };
}

export function parseImportBatches(v: unknown): ImportBatch[] | null {
  if (!Array.isArray(v)) return null;
  const out: ImportBatch[] = [];
  for (const it of v) {
    const r = rec(it); if (!r) return null;
    const id = str(r.id); const source = optStr(r.source_name); const at = str(r.created_at); const rows = count(r.row_count); const imp = count(r.imported_count);
    const status = str(r.status); const revAt = optStr(r.reversed_at); const why = optStr(r.reverse_reason);
    if (id === null || source === undefined || at === null || rows === null || imp === null || !Array.isArray(r.skipped) || (status !== 'committed' && status !== 'reversed') || revAt === undefined || why === undefined) return null;
    out.push({ id, sourceName: source, createdAt: at, rowCount: rows, importedCount: imp, skippedCount: r.skipped.length, status, reversedAt: revAt, reverseReason: why });
  }
  return out;
}

export function parseImportReversed(v: unknown): { batchId: string; deleted: number } | null {
  const o = rec(v); if (!o) return null;
  const batchId = str(o.batch_id); const deleted = count(o.deleted);
  return batchId === null || deleted === null ? null : { batchId, deleted };
}
