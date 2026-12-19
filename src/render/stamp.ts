// The auto-stamp (Playbook 11.11, delivery step 3): the rectangle with the business name that prints on every issued document.
//
// What the playbook fixes, and where it is built here:
//  * No stamp is ever uploaded. It is drawn from the saved Business Name as vector graphics at PDF time (renderStampSvg), so it is never pixelated.
//  * 62 mm by 32 mm, rotated minus 3 degrees, 85 percent opacity, inside a reserved 64 mm by 36 mm area (T-74).
//  * Double border and white fill in the dark-green brand colour, bold sans-serif embedded font (Inter Bold).
//  * The name is in capitals ("the English upper-case rule"), on one or two rows balanced at a word boundary, then one row "STATUS • DD MON YYYY"
//    with the Lagos date (T-73). The name starts at up to 16 pt and shrinks in 0.25 pt steps to a floor of 7 pt, measured against the embedded
//    font (T-70). If it still does not fit in two rows, saving the Business Name is blocked (D25, fitName says why, T-71).
//  * An empty name reads BUSINESS NAME NOT SET (T-75; blocking the issue itself is the database's job, step 4).
//  * The stamp is derived data: this file holds no state. At issue the snapshot keeps the full specification (StampSpec), and the PDF is rebuilt
//    only from that, with the pinned font and the versioned layout, so an old document reproduces itself.
//
// Measuring is exact, not estimated: the rendering turns kerning, ligatures and contextual alternates OFF (font-kerning, font-feature-settings), so
// the width of a row is the plain sum of the letters' advance widths, which stamp-font.ts reads from the same Inter Bold that the PDF embeds.
// stamp.test.ts checks that against a real Chromium.
import { FONT_NAME, UNPRINTED, readFontWidths } from './stamp-font.ts';

export const STAMP_LAYOUT_VERSION = 'stamp-v1';

export const PT_MM = 25.4 / 72;
export const STAMP_W_MM = 62;
export const STAMP_H_MM = 32;
export const RESERVED_W_MM = 64;
export const RESERVED_H_MM = 36;
export const ROTATION_DEG = -3;
export const OPACITY = 0.85;
/** The width the lettering may use: the stamp's width less the double border and an even margin on both sides. */
export const TEXT_W_MM = 54;

export const NAME_START_PT = 16;
export const NAME_FLOOR_PT = 7;
export const STATUS_START_PT = 9;
export const STEP_PT = 0.25;
export const SEPARATOR = ' • ';
export const NOT_SET_TEXT = 'BUSINESS NAME NOT SET';
export const MAX_INPUT_CHARS = 200;                                    // anything longer is refused before it is measured

export const STATUS_TEXTS = ['PAID', 'PART PAID', 'ISSUED'] as const;
export type StatusText = (typeof STATUS_TEXTS)[number];
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'] as const;

export type StampSpec = {
  business_name: string;          // the text on the name rows, already normalised and in capitals
  status_text: StatusText;
  date_text: string;              // DD MON YYYY, the Lagos date
  colour: string;                 // #rrggbb
  font: string;                   // the pinned font, for example "Inter Bold 5.2.8"
  layout_version: string;
};

export type FitResult =
  | { ok: true; name: string; sizePt: number; rows: string[] }
  | { ok: false; code: 'EMPTY' | 'TOO_LONG_INPUT' | 'UNSUPPORTED_CHARACTERS' | 'DOES_NOT_FIT'; reason: string; characters?: string[] };

// ---------------------------------------------------------------------------------------------------------------- text
/** Capitals by the English rule, one space between words, composed letters (Ọ as one character, not O plus a dot). */
export function normaliseName(raw: string): string {
  return raw.normalize('NFC').replace(/\s+/gu, ' ').trim().toLocaleUpperCase('en').normalize('NFC');
}

/** Width of a line in millimetres at a size in points, or the characters the font does not have. */
function measure(text: string, sizePt: number): { widthMm: number } | { missing: string[] } {
  const f = readFontWidths();
  let units = 0; const missing = new Set<string>();
  for (const ch of text) {
    const a = f.advance.get(ch.codePointAt(0)!);
    if (a === undefined) missing.add(ch); else units += a;
  }
  if (missing.size > 0) return { missing: [...missing] };
  return { widthMm: (units / f.unitsPerEm) * sizePt * PT_MM };
}

/** The width of a row in millimetres. Throws for a character the font lacks (callers check with fitName first). */
export function rowWidthMm(text: string, sizePt: number): number {
  const m = measure(text, sizePt);
  if ('missing' in m) throw new Error('STAMP_CHARACTER_MISSING');
  return m.widthMm;
}

const fits = (w: number): boolean => w <= TEXT_W_MM + 1e-9;

/**
 * The best two-row split at a word boundary: the one whose longer row is shortest. A row never starts with "&" (it stays at the end of the first
 * row, as in the playbook's example), unless that is the only split there is.
 */
function bestSplit(words: string[], sizePt: number): { rows: [string, string]; widest: number } | null {
  const pick = (allowAmpersandFirst: boolean): { rows: [string, string]; widest: number } | null => {
    let best: { rows: [string, string]; widest: number } | null = null;
    for (let k = 1; k < words.length; k++) {
      if (!allowAmpersandFirst && words[k] === '&') continue;
      const a = words.slice(0, k).join(' '); const b = words.slice(k).join(' ');
      const widest = Math.max(rowWidthMm(a, sizePt), rowWidthMm(b, sizePt));
      if (best === null || widest < best.widest - 1e-9) best = { rows: [a, b], widest };
    }
    return best;
  };
  return pick(false) ?? pick(true);
}

/** One row if the whole name fits at the size, otherwise the most balanced two rows. */
function layoutAt(name: string, sizePt: number): string[] | null {
  if (fits(rowWidthMm(name, sizePt))) return [name];
  const s = bestSplit(name.split(' '), sizePt);
  return s !== null && fits(s.widest) ? [...s.rows] : null;
}

/** Fits a business name (D25). Never throws: a name that cannot be stamped comes back with the exact reason. */
export function fitName(raw: string): FitResult {
  if (Array.from(raw).length > MAX_INPUT_CHARS) return { ok: false, code: 'TOO_LONG_INPUT', reason: `The name is longer than ${MAX_INPUT_CHARS} characters.` };
  const name = normaliseName(raw);
  if (name === '') return { ok: false, code: 'EMPTY', reason: 'The name is empty.' };
  const m = measure(name, NAME_START_PT);
  if ('missing' in m) {
    const shown = m.missing.map((c) => (UNPRINTED.test(c) ? `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}` : c));
    return { ok: false, code: 'UNSUPPORTED_CHARACTERS', characters: shown, reason: `The stamp font cannot print: ${shown.join(' ')}` };
  }
  for (let q = NAME_START_PT / STEP_PT; q >= NAME_FLOOR_PT / STEP_PT; q--) {          // whole quarter points, so no rounding drift
    const sizePt = q * STEP_PT;
    const rows = layoutAt(name, sizePt);
    if (rows !== null) return { ok: true, name, sizePt, rows };
  }
  return { ok: false, code: 'DOES_NOT_FIT', reason: `The name does not fit the stamp in two rows at the smallest size (${NAME_FLOOR_PT} pt). Shorten it, or give a short stamp name.` };
}

/** The status row's size: 9 pt, smaller only if the text and date would not fit the width. */
function statusSize(text: string): number {
  for (let q = STATUS_START_PT / STEP_PT; q >= NAME_FLOOR_PT / STEP_PT; q--) if (fits(rowWidthMm(text, q * STEP_PT))) return q * STEP_PT;
  throw new Error('STAMP_STATUS_DOES_NOT_FIT');
}

// ---------------------------------------------------------------------------------------------------------------- the specification
/** The Lagos date as DD MON YYYY. Takes a plain date (YYYY-MM-DD, already the Lagos date) or an instant with an offset (converted to Lagos, UTC+1). */
export function dateText(input: string): string {
  const plain = /^(\d{4})-(\d{2})-(\d{2})$/.exec(input);
  let y: number; let m: number; let d: number;
  if (plain) { y = Number(plain[1]); m = Number(plain[2]); d = Number(plain[3]); }
  else {
    if (!/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.test(input)) throw new Error('STAMP_DATE_INVALID');
    const t = Date.parse(input.replace(' ', 'T'));
    if (!Number.isFinite(t)) throw new Error('STAMP_DATE_INVALID');
    const lagos = new Date(t + 3_600_000);                     // Africa/Lagos is UTC+1 all year, with no daylight saving
    y = lagos.getUTCFullYear(); m = lagos.getUTCMonth() + 1; d = lagos.getUTCDate();
  }
  const check = new Date(Date.UTC(y, m - 1, d));
  if (m < 1 || m > 12 || d < 1 || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d || y < 2000 || y > 2999) throw new Error('STAMP_DATE_INVALID');
  return `${String(d).padStart(2, '0')} ${MONTHS[m - 1]} ${y}`;
}

/** What the stamp says about the document: receipts say PAID only when they settle the invoice (D20) unless the Owner chose always PAID. */
export function statusFor(docType: string, opts: { receiptSettlesInvoice?: boolean; alwaysPaid?: boolean } = {}): StatusText {
  if (docType === 'receipt') return opts.alwaysPaid === true || opts.receiptSettlesInvoice === true ? 'PAID' : 'PART PAID';
  if (docType === 'invoice' || docType === 'quotation' || docType === 'credit_note' || docType === 'waybill') return 'ISSUED';
  throw new Error('STAMP_DOCUMENT_TYPE_INVALID');
}

const COLOUR = /^#[0-9a-fA-F]{6}$/;

export function pinnedFont(): string { return `${FONT_NAME} ${readFontWidths().version}`; }

/**
 * The full specification stored in the snapshot at issue. The displayed name is the short stamp name when there is one, otherwise the Business Name.
 * An empty name gives BUSINESS NAME NOT SET (the stamp still draws; the database blocks the issue). A name that does not fit throws: saving it should
 * have been blocked by D25, so reaching this point is a fault to stop on, not something to shrink or cut.
 */
export function buildStampSpec(input: { businessName: string; stampName?: string | null; status: StatusText; date: string; colour: string }): StampSpec {
  if (!COLOUR.test(input.colour)) throw new Error('STAMP_COLOUR_INVALID');
  if (!STATUS_TEXTS.includes(input.status)) throw new Error('STAMP_STATUS_INVALID');
  const chosen = input.stampName !== undefined && input.stampName !== null && input.stampName.trim() !== '' ? input.stampName : input.businessName;
  const empty = normaliseName(chosen) === '';
  const fit = fitName(empty ? NOT_SET_TEXT : chosen);
  if (!fit.ok) throw new Error(`STAMP_NAME_DOES_NOT_FIT ${fit.code}`);
  return { business_name: fit.name, status_text: input.status, date_text: dateText(input.date), colour: input.colour.toLowerCase(), font: pinnedFont(), layout_version: STAMP_LAYOUT_VERSION };
}

// ---------------------------------------------------------------------------------------------------------------- drawing
const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const num = (n: number): string => String(Math.round(n * 1000) / 1000);
const CAP_HEIGHT = 1490 / 2048;                                 // Inter's capital height as a share of the em

/** Checks a specification that came out of a snapshot. Anything unexpected throws: a stamp is never drawn from data that was not checked. */
export function parseStampSpec(value: unknown): StampSpec {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('STAMP_SPEC_INVALID');
  const v = value as Record<string, unknown>;
  const keys = Object.keys(v).sort().join(',');
  if (keys !== 'business_name,colour,date_text,font,layout_version,status_text') throw new Error('STAMP_SPEC_INVALID');
  const { business_name, status_text, date_text, colour, font, layout_version } = v;
  if (typeof business_name !== 'string' || typeof status_text !== 'string' || typeof date_text !== 'string' || typeof colour !== 'string' || typeof font !== 'string' || typeof layout_version !== 'string') throw new Error('STAMP_SPEC_INVALID');
  if (layout_version !== STAMP_LAYOUT_VERSION) throw new Error('STAMP_LAYOUT_UNKNOWN');
  if (font !== pinnedFont()) throw new Error('STAMP_FONT_CHANGED');
  if (!(STATUS_TEXTS as readonly string[]).includes(status_text)) throw new Error('STAMP_SPEC_INVALID');
  if (!COLOUR.test(colour) || !/^\d{2} (JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC) \d{4}$/.test(date_text)) throw new Error('STAMP_SPEC_INVALID');
  const fit = fitName(business_name);
  if (!fit.ok || fit.name !== business_name) throw new Error('STAMP_SPEC_INVALID');
  return { business_name, status_text: status_text as StatusText, date_text, colour, font, layout_version };
}

/** The stamp as an SVG fragment of exactly the reserved area (64 mm by 36 mm), ready to place in the page. All text is real vector text. */
export function renderStampSvg(specValue: unknown): string {
  const spec = parseStampSpec(specValue);
  const fit = fitName(spec.business_name);
  if (!fit.ok) throw new Error('STAMP_SPEC_INVALID');
  const status = `${spec.status_text}${SEPARATOR}${spec.date_text}`;
  const statusPt = statusSize(status);
  const nameMm = fit.sizePt * PT_MM; const statusMm = statusPt * PT_MM;
  const nameLine = 1.2 * nameMm; const statusLine = 1.2 * statusMm; const gap = 2.2;
  const total = fit.rows.length * nameLine + gap + statusLine;
  const cx = RESERVED_W_MM / 2; const cy = RESERVED_H_MM / 2;
  const top = cy - total / 2;
  const base = (lineTop: number, line: number, em: number): number => lineTop + (line - CAP_HEIGHT * em) / 2 + CAP_HEIGHT * em;
  const text = (s: string, y: number, mm: number): string => `<text x="${num(cx)}" y="${num(y)}" font-size="${num(mm)}">${esc(s)}</text>`;
  const rows = fit.rows.map((r, i) => text(r, base(top + i * nameLine, nameLine, nameMm), nameMm)).join('');
  const sepY = top + fit.rows.length * nameLine + gap / 2;
  const statusTop = top + fit.rows.length * nameLine + gap;
  const x0 = (RESERVED_W_MM - STAMP_W_MM) / 2; const y0 = (RESERVED_H_MM - STAMP_H_MM) / 2;
  const c = spec.colour;
  return `<svg xmlns="http://www.w3.org/2000/svg" class="stamp-box" width="${RESERVED_W_MM}mm" height="${RESERVED_H_MM}mm" viewBox="0 0 ${RESERVED_W_MM} ${RESERVED_H_MM}" role="img" aria-label="${esc(`Stamp: ${spec.business_name}, ${status}`)}">`
    + `<g class="stamp" opacity="${OPACITY}" transform="rotate(${ROTATION_DEG} ${num(cx)} ${num(cy)})" fill="${c}" text-anchor="middle" font-family="Inter" font-weight="700" style="font-kerning:none;font-feature-settings:'kern' 0,'liga' 0,'calt' 0;font-variant-ligatures:none">`
    + `<rect class="fill" x="${x0}" y="${y0}" width="${STAMP_W_MM}" height="${STAMP_H_MM}" fill="#ffffff"/>`
    + `<rect class="outer" x="${x0 + 0.35}" y="${y0 + 0.35}" width="${STAMP_W_MM - 0.7}" height="${STAMP_H_MM - 0.7}" fill="none" stroke="${c}" stroke-width="0.7"/>`
    + `<rect class="inner" x="${x0 + 1.85}" y="${y0 + 1.85}" width="${STAMP_W_MM - 3.7}" height="${STAMP_H_MM - 3.7}" fill="none" stroke="${c}" stroke-width="0.35"/>`
    + rows
    + `<line x1="${num(cx - 22)}" y1="${num(sepY)}" x2="${num(cx + 22)}" y2="${num(sepY)}" stroke="${c}" stroke-width="0.25"/>`
    + text(status, base(statusTop, statusLine, statusMm), statusMm)
    + `</g></svg>`;
}

// ---------------------------------------------------------------------------------------------------------------- the measured maximum
const REFERENCE = 'HESTRUM PROJECTS & SERVICES LIMITED ';

/** A name of exactly n characters made from a fixed, ordinary business wording (a trailing space becomes a letter). */
export function referenceName(n: number): string {
  let s = REFERENCE.repeat(Math.ceil(n / REFERENCE.length) + 1).slice(0, n);
  if (s.endsWith(' ')) s = `${s.slice(0, -1)}E`;
  return s;
}

/**
 * The measured maximum name length for the reference wording (T-71): every length up to it fits and the next one does not. The build records it
 * (npm run stamp-fit writes stamp-fit.json) and a test fails if the file no longer matches the font and the layout.
 */
export function measureMaxNameLength(): number {
  for (let n = 1; n <= 200; n++) if (!fitName(referenceName(n)).ok) return n - 1;
  throw new Error('STAMP_MAX_NOT_FOUND');
}

export function stampFitRecord(): { font: string; layout_version: string; reference: string; max_name_length: number; name_start_pt: number; name_floor_pt: number; text_width_mm: number } {
  return { font: pinnedFont(), layout_version: STAMP_LAYOUT_VERSION, reference: REFERENCE.trim(), max_name_length: measureMaxNameLength(), name_start_pt: NAME_START_PT, name_floor_pt: NAME_FLOOR_PT, text_width_mm: TEXT_W_MM };
}
