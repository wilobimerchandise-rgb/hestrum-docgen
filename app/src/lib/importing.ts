// The rules of the customer import screen that need no browser: what a file problem or a row problem means in plain words, the downloadable report of the
// rows that will not be imported, and the source name kept with the batch. The CSV reader (web/import/customer-csv.js) and the server (migration 0027)
// decide what is valid; this only explains it.
import type { CsvFail, CustomerRow } from '../../../web/import/customer-csv.js';
import type { ImportPreview, ImportVerdict } from './model.ts';
import { actionError } from './words.ts';

const COLUMN_WORDS: Record<string, string> = { name: 'name', billing_address: 'billing address', contact_person: 'contact person', phone: 'phone', email: 'email', notes: 'notes' };
const columnList = (c: readonly string[] | undefined): string => (c ?? []).map((x) => COLUMN_WORDS[x] ?? x).join(' and ');

/** What is wrong with the whole file, in words. These files are refused entirely, because a shifted row would put a phone number into an address. */
export function csvProblem(f: CsvFail): string {
  switch (f.error) {
    case 'EMPTY_FILE': return 'The file is empty.';
    case 'NOT_TEXT': return 'The file could not be read as text. Save it as a CSV file and choose it again.';
    case 'FILE_TOO_LARGE': return 'The file is too large. The limit is 2 million characters.';
    case 'TOO_MANY_ROWS': return 'The file has more than 1,000 customers. Split it into smaller files and import them one at a time.';
    case 'NO_DATA_ROWS': return 'The file has a header row but no customers under it.';
    case 'UNTERMINATED_QUOTE': return `A quotation mark that opens on line ${f.line ?? '?'} is never closed. Nothing was read, so nothing can be shifted into the wrong column.`;
    case 'HEADER_MISSING': return `The first row must name these columns: ${columnList(f.columns)}. Add them and choose the file again.`;
    case 'HEADER_DUPLICATE': return `The first row names the same column twice: ${columnList(f.columns)}. Keep one of them.`;
    case 'RAGGED_ROW': return `Line ${f.line ?? '?'} has more values than the first row has columns. Look for a comma inside a name or address that is not in quotation marks.`;
  }
}

const ROW_WORDS: Record<string, string> = {
  NAME_REQUIRED: 'The name is missing.',
  ADDRESS_REQUIRED: 'The billing address is missing.',
  TEXT_TOO_LONG: 'A value is too long.',
  CONTROL_CHARACTER: 'A value contains a hidden control character.',
  PHONE_INVALID: 'The phone number is not a Nigerian number.',
  EMAIL_INVALID: 'The email address does not look right.',
  UNKNOWN_FIELD: 'The row is not in the expected shape.',
  FIELD_TYPE: 'The row is not in the expected shape.',
  ROW_INVALID: 'The row is not in the expected shape.',
};

/** One server code in words. SAME_AS_ROW_n names the line of the file the first copy is on. */
export function rowReason(code: string, lineOfRow: (n: number) => number): string {
  const same = /^SAME_AS_ROW_([0-9]+)$/.exec(code);
  if (same) return `The same phone number as line ${lineOfRow(Number(same[1]))} of your file.`;
  return ROW_WORDS[code] ?? `Not accepted (${code}).`;
}

export const VERDICT_WORDS: Record<ImportVerdict, string> = {
  ok: 'Will be added',
  duplicate_existing: 'Already a customer with this phone number',
  duplicate_in_file: 'Repeated in this file',
  invalid: 'Has a problem',
};

export interface ProblemLine { line: number; name: string; phone: string; result: string; reason: string; }

/** Every row that will NOT be imported, with the line of the file it came from, what was written there and why. */
export function problemLines(preview: ImportPreview, rows: readonly CustomerRow[], lines: readonly number[]): ProblemLine[] {
  const lineOf = (n: number): number => lines[n - 1] ?? n;
  const out: ProblemLine[] = [];
  for (const r of preview.rows) {
    if (r.verdict === 'ok') continue;
    const raw = rows[r.row - 1];
    const reasons = r.verdict === 'duplicate_existing' ? ['A customer with this phone number is already saved.'] : r.codes.map((c) => rowReason(c, lineOf));
    out.push({ line: lineOf(r.row), name: raw?.name ?? '', phone: raw?.phone ?? '', result: VERDICT_WORDS[r.verdict], reason: reasons.join(' ') });
  }
  return out;
}

/** A cell that a spreadsheet would run as a formula (starts with = + - @ tab or carriage return) gets a leading apostrophe, so opening the report is harmless. */
export const neutraliseCell = (v: string): string => (/^[=+\-@\t\r]/.test(v) ? `'${v}` : v);
const quote = (v: string): string => `"${neutraliseCell(v).replaceAll('"', '""')}"`;

/** The downloadable report: one line per row that will not be imported. A byte order mark is added so Excel reads the letters of Nigerian names correctly. */
export function errorReportCsv(items: readonly ProblemLine[]): string {
  const head = ['Line in your file', 'Name', 'Phone', 'Result', 'Reason'].map(quote).join(',');
  const body = items.map((i) => [String(i.line), i.name, i.phone, i.result, i.reason].map(quote).join(','));
  return `\uFEFF${[head, ...body].join('\r\n')}\r\n`;
}

/** The file name kept with the import batch: control characters removed, at most 200 characters, null when nothing is left. */
export function sourceName(fileName: string): string | null {
  const s = fileName.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 200).trim();
  return s === '' ? null : s;
}

const IMPORT_ERRORS: Record<string, string> = {
  IMPORT_INVALID: 'The file could not be sent in the form the server expects.',
  IMPORT_EMPTY: 'The file has no customers.',
  IMPORT_TOO_LARGE: 'The file is too large for one import.',
  IMPORT_HASH_INVALID: 'The preview is out of date. Choose the file again.',
  SOURCE_NAME_INVALID: 'The file name cannot be used. Rename the file and choose it again.',
  IMPORT_CHANGED: 'The customers changed since the preview was made (someone added a customer, or the file is not the one previewed). Nothing was imported. Choose the file again to see a fresh preview.',
  NOTHING_TO_IMPORT: 'There is nothing to import: every row is a duplicate or has a problem.',
  REASON_REQUIRED: 'Write the reason, between 3 and 500 characters.',
  IMPORT_NOT_FOUND: 'That import could not be found. Reload the page.',
  IMPORT_ALREADY_REVERSED: 'That import was already undone. Reload the page.',
  REVERSAL_BLOCKED: 'Some of these customers already have an invoice or a payment, so this import cannot be undone. Nothing was changed.',
};

export function importError(kind: string, code: string | null): string {
  if (kind === 'mfa') return 'This needs a fresh sign-in with your code. Sign out, sign in again, choose the file again and import. The file is not kept when you sign out.';
  if ((kind === 'error' || kind === 'invalid') && code !== null && IMPORT_ERRORS[code] !== undefined) return IMPORT_ERRORS[code]!;
  return actionError(kind, code);
}
