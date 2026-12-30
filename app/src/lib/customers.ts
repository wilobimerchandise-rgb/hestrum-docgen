// The rules of the Customers screen that need no browser: checking the form before it is sent, the WhatsApp reminder draft, and the phone link.
// The server checks every field again (create_customer, update_customer); this only saves a round trip and says what is wrong in plain words.
import { naira, shortDate } from './fmt.ts';
import type { OwedInvoice } from './model.ts';

export interface CustomerFields { name: string; address: string; contact: string; phone: string; email: string; notes: string; }
export const EMPTY_FIELDS: CustomerFields = { name: '', address: '', contact: '', phone: '', email: '', notes: '' };
export const LIMITS = { name: 200, address: 500, contact: 200, phone: 30, email: 200, notes: 1000 } as const;

const dropSeparators = (p: string): string => p.replace(/[ \t\-.()]/g, '');

/** A Nigerian number in the +234 form the server stores, or null when it is not one. Accepts +234XXXXXXXXXX, 234XXXXXXXXXX and 0XXXXXXXXXX. */
export function ngPhone(text: string): string | null {
  const s = dropSeparators(text.trim());
  if (/^\+234[0-9]{10}$/.test(s)) return s;
  if (/^234[0-9]{10}$/.test(s)) return `+${s}`;
  if (/^0[0-9]{10}$/.test(s)) return `+234${s.slice(1)}`;
  return null;
}

/** The first thing wrong with the form, in words, or null when it can be sent. A blank phone or email is allowed (they are optional). */
export function fieldsProblem(f: CustomerFields): string | null {
  if (f.name.trim() === '') return 'Write the customer\u2019s name.';
  if (f.name.trim().length > LIMITS.name) return 'The name is too long.';
  if (f.address.trim() === '') return 'Write the billing address. It is printed on every invoice.';
  if (f.address.trim().length > LIMITS.address) return 'The address is too long.';
  if (f.phone.trim() !== '' && ngPhone(f.phone) === null) return 'The phone number is not valid. Use a form like 0803 123 4567 or +234 803 123 4567.';
  if (f.email.trim() !== '' && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(f.email.trim())) return 'The email address does not look right.';
  return null;
}

/** The arguments of create_customer and update_customer. Blank optional fields are sent as null. */
export function fieldsToArgs(f: CustomerFields): Record<string, string | null> {
  const opt = (s: string): string | null => (s.trim() === '' ? null : s.trim());
  return { p_name: f.name.trim(), p_billing_address: f.address.trim(), p_contact_person: opt(f.contact), p_phone: opt(f.phone), p_email: opt(f.email), p_notes: opt(f.notes) };
}

/** Two customers are probably the same when the name matches ignoring case and spacing, or the phone numbers are the same number. */
export function sameCustomer(a: { name: string; phone: string | null }, b: { name: string; phone: string | null }): boolean {
  const norm = (s: string): string => s.trim().replace(/\s+/g, ' ').toLowerCase();
  if (norm(a.name) === norm(b.name)) return true;
  const pa = a.phone === null ? null : ngPhone(a.phone); const pb = b.phone === null ? null : ngPhone(b.phone);
  return pa !== null && pa === pb;
}

/** A tap-to-call address, only for a number in the stored +234 form. */
export const telHref = (phone: string | null): string | null => (phone !== null && /^\+234[0-9]{10}$/.test(phone) ? `tel:${phone}` : null);

/** The WhatsApp address that opens a chat with this customer, with the text filled in. Null when the number is not a stored +234 number. */
export function whatsappTo(phone: string | null, text: string): string | null {
  if (phone === null || !/^\+234[0-9]{10}$/.test(phone)) return null;
  return `https://wa.me/${phone.slice(1)}?text=${encodeURIComponent(text)}`;
}

const MOST = 10;

/**
 * A polite payment reminder, drawn only from what the server reports as overdue. Null when nothing is overdue: a customer who is not late is never nagged.
 * The total is the server's figure, not a sum made here. The person reads it, may change it, and sends it themselves.
 */
export function reminderText(o: { name: string; contact: string | null; overdueTotal: string; invoices: readonly OwedInvoice[] }): string | null {
  const late = o.invoices.filter((i) => i.overdue);
  if (late.length === 0 || !/^[1-9][0-9]*$/.test(o.overdueTotal)) return null;
  const shown = late.slice(0, MOST).map((i) => `- ${i.number ?? 'Invoice'}: ${naira(i.balance)}, due ${shortDate(i.dueDate)}`);
  const more = late.length > MOST ? [`- and ${late.length - MOST} more`] : [];
  const who = (o.contact ?? '').trim() === '' ? o.name : (o.contact as string).trim();
  return [
    `Hello ${who},`,
    '',
    `This is a friendly reminder that ${late.length === 1 ? 'this invoice is' : 'these invoices are'} overdue:`,
    ...shown, ...more,
    '',
    `Total overdue: ${naira(o.overdueTotal)}.`,
    'Please let us know when we can expect payment. If you have already paid, please send us the transfer details so we can match it. Thank you.',
  ].join('\n');
}
