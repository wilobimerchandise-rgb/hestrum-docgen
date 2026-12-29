// Money rules for the payment screens. Every amount is a whole-kobo digit string and is added and compared as a BigInt, never as a JavaScript number.
// This only helps the person get it right before sending: confirm_payment checks every one of these rules again and is the one that decides.

export const MAX_PAYMENT_KOBO = 1_000_000_000_000n;          // the database's own limit for one payment (10 billion naira)

/** Naira typed by a person ("1,500", "1500.5", "0.50") -> whole kobo as a digit string. Anything else gives null. No sign, no exponent, at most 2 decimals. */
export function nairaToKobo(text: string): string | null {
  const t = text.trim().replace(/^\u20A6\s*/, '');
  // Commas are accepted only as thousands separators in the right places ("1,500", never "1,5,0"), so a typing slip is refused and never read as a different amount.
  const m = /^((?:[0-9]{1,13})|(?:[0-9]{1,3}(?:,[0-9]{3}){1,4}))(?:\.([0-9]{1,2}))?$/.exec(t);
  if (m === null) return null;
  const kobo = BigInt(m[1]!.replace(/,/g, '')) * 100n + BigInt((m[2] ?? '').padEnd(2, '0') || '0');
  return kobo > MAX_PAYMENT_KOBO ? null : kobo.toString();
}

/** Whole kobo -> the text shown in an input: "150050" -> "1500.50", "150000" -> "1500". */
export function koboToInput(kobo: string): string {
  if (!/^[0-9]{1,18}$/.test(kobo)) return '';
  const d = kobo.padStart(3, '0');
  const whole = d.slice(0, -2).replace(/^0+(?=\d)/, ''); const frac = d.slice(-2);
  return frac === '00' ? whole : `${whole}.${frac}`;
}

export interface OpenInvoice { invoiceId: string; balance: string; }
export interface Allocation { invoiceId: string; cash: string; wht: string; }

/** Spread an amount over the invoices in the order given (the server lists the oldest due date first), never more than each balance. Returns what is left over. */
export function spread(amount: string, invoices: readonly OpenInvoice[]): { rows: Allocation[]; left: string } {
  let left = BigInt(amount); const rows: Allocation[] = [];
  for (const inv of invoices) {
    if (left <= 0n) break;
    const bal = BigInt(inv.balance); if (bal <= 0n) continue;
    const take = left < bal ? left : bal;
    rows.push({ invoiceId: inv.invoiceId, cash: take.toString(), wht: '0' }); left -= take;
  }
  return { rows, left: left.toString() };
}

export type AllocationProblem = 'EMPTY' | 'DUPLICATE' | 'UNKNOWN_INVOICE' | 'ZERO_ROW' | 'OVER_BALANCE' | 'SUM_SHORT' | 'SUM_OVER';

/** Check allocations before sending: each row has money, is within its invoice's balance, no invoice twice, and the cash adds up to the payment exactly. */
export function checkAllocation(amount: string, rows: readonly Allocation[], invoices: readonly OpenInvoice[]): AllocationProblem | null {
  if (rows.length === 0) return 'EMPTY';
  const bal = new Map(invoices.map((i) => [i.invoiceId, BigInt(i.balance)] as const));
  const seen = new Set<string>(); let sum = 0n;
  for (const r of rows) {
    if (seen.has(r.invoiceId)) return 'DUPLICATE';
    seen.add(r.invoiceId);
    const b = bal.get(r.invoiceId); if (b === undefined) return 'UNKNOWN_INVOICE';
    const cash = BigInt(r.cash); const wht = BigInt(r.wht);
    if (cash + wht <= 0n) return 'ZERO_ROW';
    if (cash + wht > b) return 'OVER_BALANCE';
    sum += cash;
  }
  const total = BigInt(amount);
  return sum < total ? 'SUM_SHORT' : sum > total ? 'SUM_OVER' : null;
}

export const ALLOCATION_WORDS: Record<AllocationProblem, string> = {
  EMPTY: 'Choose at least one invoice and enter how much goes to it.',
  DUPLICATE: 'An invoice appears twice.',
  UNKNOWN_INVOICE: 'One of the invoices is not open any more. Reload the form.',
  ZERO_ROW: 'An invoice has no amount.',
  OVER_BALANCE: 'An invoice is given more than it still owes (cash plus tax withheld).',
  SUM_SHORT: 'The amounts given to invoices are less than the payment.',
  SUM_OVER: 'The amounts given to invoices are more than the payment.',
};

/** The cash left to place, as signed kobo text ("-500" when over-allocated). */
export function leftToPlace(amount: string, rows: readonly Allocation[]): string {
  return (BigInt(amount) - rows.reduce((s, r) => s + BigInt(r.cash), 0n)).toString();
}
