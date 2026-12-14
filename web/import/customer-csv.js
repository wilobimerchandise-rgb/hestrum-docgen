// @ts-check
// Customer CSV reader for the import screen (Playbook 12.2 import batches, T-20). Pure: text in, rows out. No DOM, no network, no clock.
// It only READS the file. The server judges every row again (preview_customer_import) and is the only place that decides what is saved.
//
// What it does:
//   - Reads RFC 4180 CSV: quoted fields, doubled quotes, line breaks inside quotes, CRLF, LF or a lone CR between records, a leading byte order mark.
//   - Maps the header to the six customer fields. Accepted header names (case, spaces and dashes ignored): name or customer name; billing_address or address;
//     contact_person or contact; phone; email; notes. `created_at` is accepted and ignored (the Export My Data file has it). Any other column is ignored
//     and reported, never guessed.
//   - Refuses the WHOLE file when its shape is wrong, because a shifted row would put a phone number into the address: no header, a missing name or address
//     column, the same field twice, a row with more cells than the header, an unterminated quote, a file over 2,000,000 characters or over 1000 rows.
//   - Undoes the export's neutralising apostrophe, ONCE per cell and only when the apostrophe is followed by one of = + @ - tab or carriage return,
//     so a file taken out with Export My Data can be read back in. Nothing else about a value is changed here (the server trims and checks it).
//   - Never evaluates, trims away or rewrites a leading = + - @ on its own: those are data.

export const MAX_CHARS = 2_000_000;
export const MAX_ROWS = 1000;

/** @typedef {'name' | 'billing_address' | 'contact_person' | 'phone' | 'email' | 'notes'} Field */
/** @typedef {Record<Field, string | null>} CustomerRow */
/** @typedef {{ ok: true, rows: CustomerRow[], lines: number[], ignoredColumns: string[] }} CsvOk */
/** @typedef {'EMPTY_FILE' | 'FILE_TOO_LARGE' | 'TOO_MANY_ROWS' | 'UNTERMINATED_QUOTE' | 'NO_DATA_ROWS' | 'HEADER_MISSING' | 'HEADER_DUPLICATE' | 'RAGGED_ROW' | 'NOT_TEXT'} CsvErrorCode */
/** @typedef {{ ok: false, error: CsvErrorCode, line?: number, columns?: string[] }} CsvFail */

/** @type {Record<string, Field | 'created_at'>} */
const ALIASES = {
  name: 'name', customer_name: 'name',
  billing_address: 'billing_address', address: 'billing_address',
  contact_person: 'contact_person', contact: 'contact_person',
  phone: 'phone', email: 'email', notes: 'notes',
  created_at: 'created_at',
};

/** Header text to a comparable key: BOM and edges trimmed, lower case, runs of space, dash or underscore become one underscore. @param {string} h */
const headerKey = (h) => h.replace(/^\uFEFF/, '').trim().toLowerCase().replace(/[\s_-]+/g, '_');

/** Takes back the single apostrophe the export put in front of a dangerous first character. @param {string} v */
export function unneutralise(v) {
  return v.length > 1 && v[0] === "'" && '=+@-\t\r'.includes(v[1] ?? '') ? v.slice(1) : v;
}

/**
 * Splits text into records of cells. Returns the records with the line each one STARTS on, or an unterminated-quote line.
 * @param {string} text
 * @returns {{ records: string[][], starts: number[] } | { unterminated: number }}
 */
function split(text) {
  /** @type {string[][]} */
  const records = [];
  /** @type {number[]} */
  const starts = [];
  /** @type {string[]} */ let rec = []; let cell = ''; let inQuote = false; let quoted = false;
  let line = 1; let recLine = 1; let quoteLine = 1;
  const endCell = () => { rec.push(cell); cell = ''; quoted = false; };
  const endRecord = () => { endCell(); records.push(rec); starts.push(recLine); rec = []; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuote) {
      if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else inQuote = false; }
      else { if (c === '\n') line++; else if (c === '\r' && text[i + 1] !== '\n') line++; cell += c; }
    } else if (c === '"' && cell === '' && !quoted) { inQuote = true; quoted = true; quoteLine = line; }
    else if (c === ',') endCell();
    else if (c === '\r' || c === '\n') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      endRecord(); line++; recLine = line;
    } else cell += c;
  }
  if (inQuote) return { unterminated: quoteLine };
  if (cell !== '' || rec.length > 0 || quoted) endRecord();
  return { records, starts };
}

/**
 * @param {unknown} input the file's text
 * @returns {CsvOk | CsvFail}
 */
export function parseCustomerCsv(input) {
  if (typeof input !== 'string') return { ok: false, error: 'NOT_TEXT' };
  if (input.length > MAX_CHARS) return { ok: false, error: 'FILE_TOO_LARGE' };
  const text = input.replace(/^\uFEFF/, '');
  if (text.trim() === '') return { ok: false, error: 'EMPTY_FILE' };
  const s = split(text);
  if ('unterminated' in s) return { ok: false, error: 'UNTERMINATED_QUOTE', line: s.unterminated };
  // Blank lines (one empty cell) are skipped everywhere, the header may follow some.
  const all = s.records.map((cells, i) => ({ cells, line: /** @type {number} */ (s.starts[i]) })).filter((r) => !(r.cells.length === 1 && r.cells[0]?.trim() === ''));
  const head = all[0];
  if (!head) return { ok: false, error: 'EMPTY_FILE' };

  /** @type {Map<number, Field>} */
  const col = new Map();
  /** @type {Set<Field>} */
  const seen = new Set();
  /** @type {string[]} */
  const ignored = [];
  /** @type {Field[]} */
  const dup = [];
  head.cells.forEach((h, i) => {
    const key = headerKey(h); const f = Object.hasOwn(ALIASES, key) ? ALIASES[key] : undefined;
    if (f === undefined) { if (key !== '') ignored.push(h.trim()); return; }
    if (f === 'created_at') { ignored.push(h.trim()); return; }
    if (seen.has(f)) { if (!dup.includes(f)) dup.push(f); return; }
    seen.add(f); col.set(i, f);
  });
  if (dup.length > 0) return { ok: false, error: 'HEADER_DUPLICATE', line: head.line, columns: dup };
  const missing = /** @type {Field[]} */ (['name', 'billing_address']).filter((f) => !seen.has(f));
  if (missing.length > 0) return { ok: false, error: 'HEADER_MISSING', line: head.line, columns: missing };

  const data = all.slice(1);
  if (data.length === 0) return { ok: false, error: 'NO_DATA_ROWS' };
  if (data.length > MAX_ROWS) return { ok: false, error: 'TOO_MANY_ROWS' };
  /** @type {CustomerRow[]} */
  const rows = [];
  /** @type {number[]} */
  const lines = [];
  for (const d of data) {
    for (let i = head.cells.length; i < d.cells.length; i++) if ((d.cells[i] ?? '') !== '') return { ok: false, error: 'RAGGED_ROW', line: d.line };
    /** @type {CustomerRow} */
    const r = { name: null, billing_address: null, contact_person: null, phone: null, email: null, notes: null };
    for (const [i, f] of col) { const v = d.cells[i]; r[f] = v === undefined ? null : unneutralise(v); }
    rows.push(r); lines.push(d.line);
  }
  return { ok: true, rows, lines, ignoredColumns: ignored };
}
