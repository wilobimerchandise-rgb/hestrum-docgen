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
