// Text for money and dates in the staff app. Money is whole kobo held as a digit string and is never turned into a floating point number.
// These match the share page and the PDF: ₦1,234.50 and 24 Sep 2026.

const KOBO = /^-?[0-9]{1,18}$/;
const YMD = /^([0-9]{4})-([0-9]{2})-([0-9]{2})/;
const SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "123456789" -> "₦1,234,567.89". Anything that is not whole kobo gives "–" rather than a wrong amount. */
export function naira(kobo: unknown): string {
  if (typeof kobo !== 'string' || !KOBO.test(kobo)) return '\u2013';
  const negative = kobo.startsWith('-');
  const digits = (negative ? kobo.slice(1) : kobo).padStart(3, '0');
  const whole = digits.slice(0, -2).replace(/^0+(?=\d)/, '').replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${negative ? '-' : ''}\u20A6${whole}.${digits.slice(-2)}`;
}

/** "2026-09-24" or "2026-09-24T10:00:00Z" -> "24 Sep 2026". The date part is read as written, so no time zone can move it. */
export function shortDate(value: unknown): string {
  if (typeof value !== 'string') return '\u2013';
  const m = YMD.exec(value);
  if (!m) return '\u2013';
  const month = Number(m[2]);
  if (month < 1 || month > 12) return '\u2013';
  return `${m[3]} ${SHORT[month - 1]} ${m[1]}`;
}

/** Quantity held in thousandths: "2000" -> "2", "2500" -> "2.5", "1250" -> "1.25", "500" -> "0.5". Anything that is not a whole number of thousandths gives "–". */
export function qty(milli: unknown): string {
  if (typeof milli !== 'string' || !/^[0-9]{1,15}$/.test(milli)) return '\u2013';
  const digits = milli.padStart(4, '0');
  const whole = digits.slice(0, -3).replace(/^0+(?=\d)/, '');
  const frac = digits.slice(-3).replace(/0+$/, '');
  return frac === '' ? whole : `${whole}.${frac}`;
}

/** The Lagos calendar day of a moment, as YYYY-MM-DD. */
export function lagosDay(ms: number): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
  return parts;
}

/** A moment as "24 Sep 2026, 14:05", read in Lagos time. A value that is not a moment gives "–". */
export function shortDateTime(value: unknown): string {
  if (typeof value !== 'string') return '\u2013';
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return '\u2013';
  const time = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Lagos', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(ms));
  return `${shortDate(lagosDay(ms))}, ${time}`;
}

/** Whole days from one YYYY-MM-DD to another (later minus earlier). */
export function daysBetween(fromYmd: string, toYmd: string): number {
  const a = YMD.exec(fromYmd); const b = YMD.exec(toYmd);
  if (!a || !b) return 0;
  const day = (m: RegExpExecArray) => Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86_400_000;
  return Math.round(day(b) - day(a));
}

export function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}
