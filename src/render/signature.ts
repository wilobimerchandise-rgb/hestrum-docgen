// Signature cleaning (Playbook 11.11 "Signature cleaning pipeline", ADR-004: it runs in the worker container, never in the browser).
//
// Input: the bytes of one uploaded image. Output: a transparent PNG of the signature in pure black with soft edges, or a rejection code.
// It is a pure function of the bytes: no network, no files, no database. The caller (the worker loop, a later step) does the storage and the ticket.
//
// The steps follow the playbook's numbered list:
//   2 safety          type from the first bytes (PNG or JPEG only), 5 MB, 25 megapixels, corrupt and truncated files, files with another format
//                     hidden after the image; orientation applied; every piece of metadata (including GPS) dropped (the output is rebuilt from pixels)
//   3 darkness        darkest colour channel, then the lighting is flattened by dividing out a heavily blurred background estimate
//   4 opacity         a smooth curve between two thresholds found by Otsu's method (three classes); colour is pure black, only the opacity varies
//   5 specks          components smaller than a fraction of the stroke width are removed; full stops and dots over letters are kept
//   6 crop            tight to the ink with a small even margin; no stretching
//   7 scale           at most 900 px wide, never enlarged; light sharpening of the opacity only
//   8 output          PNG with transparency, no metadata, identified by its SHA-256
// A finger drawing (a PNG whose strokes are already black on a transparent canvas) skips steps 3 and 4 and passes the same checks.
//
// THRESHOLDS ARE NOT FROZEN (playbook 11.11, non-negotiable 6). Every number that decides accept or reject is in DEFAULT_THRESHOLDS below, was set
// against SYNTHETIC images made for the tests, and must be re-measured on real phone photos before anyone relies on it. A few safeguards that the
// playbook does not spell out (marked "safeguard" below) exist only so that paper noise or a shadow cannot become ink; they are the author's, not the playbook's.
import sharp from 'sharp';
import { createHash } from 'node:crypto';

/** The only text the playbook allows the page to show for a quality failure. */
export const QUALITY_MESSAGE = 'Signature not clear, please retake on plain white paper with black pen.';

export type SafetyCode = 'EMPTY_FILE' | 'FILE_TOO_LARGE' | 'UNSUPPORTED_TYPE' | 'TRAILING_DATA' | 'IMAGE_TOO_LARGE' | 'CORRUPT_IMAGE';
export type QualityCode = 'BLURRY' | 'TOO_FAINT' | 'BLANK' | 'MULTIPLE_MARKS' | 'TOO_SMALL';
export type RejectCode = SafetyCode | QualityCode;
export const QUALITY_CODES: readonly QualityCode[] = ['BLURRY', 'TOO_FAINT', 'BLANK', 'MULTIPLE_MARKS', 'TOO_SMALL'];

export type Thresholds = {
  maxBytes: number;            // playbook: 5 MB
  maxPixels: number;           // playbook: 25 megapixels
  maxOutputWidth: number;      // playbook: 900 px
  analysisLongSide: number;    // the working size: a larger photo is shrunk to this before it is analysed (never enlarged)
  blurSigmaFraction: number;   // background estimate blur, as a fraction of the long side
  blankInkMax: number;         // the strongest ink (99.9th percentile) is below this: nothing there
  faintInkMax: number;         // ... below this: the ink is too faint against the paper
  otsuLowFloor: number;        // safeguard: the lower threshold is never below this, so paper noise cannot become ink
  minRamp: number;             // safeguard: the opacity ramp is at least this wide
  hiOfPeak: number;            // safeguard: the upper threshold is at most this share of the strongest ink, so strokes can reach full opacity
  minSharpness: number;        // edge sharpness (1 / edge width in pixels at the working size) below this is blurry
  speckFraction: number;       // components smaller than this fraction of the stroke width are removed
  hazePeak: number;            // safeguard: a component whose strongest opacity is below this is haze or shadow, not ink
  minInkDensity: number;       // near-blank: solid ink as a share of the cropped area is below this (a page of dust spread over a wide crop)
  minInkPixels: number;        // fewer solid ink pixels than this: blank
  mergeGap: number;            // ink within this fraction of the long side belongs to one mark
  significantShare: number;    // a cluster smaller than this share of all ink does not count as a separate mark
  ruledRowFraction: number;    // a row with more than this share of ink is a ruled line
  minWidthPx: number;          // cleaned crop narrower than this is too small to print sharply
  minHeightPx: number;
  marginFraction: number;      // the crop margin, as a fraction of the longer ink side
};
export const DEFAULT_THRESHOLDS: Thresholds = {
  maxBytes: 5 * 1024 * 1024, maxPixels: 25_000_000, maxOutputWidth: 900, analysisLongSide: 1800, blurSigmaFraction: 0.04,
  blankInkMax: 0.08, faintInkMax: 0.30, otsuLowFloor: 0.12, minRamp: 0.1, hiOfPeak: 0.85, minSharpness: 0.2, speckFraction: 0.5, hazePeak: 0.35,
  minInkPixels: 40, minInkDensity: 0.005, mergeGap: 0.04, significantShare: 0.05, ruledRowFraction: 0.45, minWidthPx: 240, minHeightPx: 60, marginFraction: 0.03,
};

export type Measures = {
  mode: 'photo' | 'drawn'; width: number; height: number; strongestInk: number; lowThreshold: number; highThreshold: number; sharpness: number;
  strokeWidth: number; inkPixels: number; inkDensity: number; clusters: number; ruledBands: number; cropWidth: number; cropHeight: number;
};
export type CleanOk = { ok: true; png: Buffer; sha256: string; width: number; height: number; measures: Measures };
export type CleanFail = { ok: false; code: RejectCode; measures: Partial<Measures> };
export type CleanResult = CleanOk | CleanFail;

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const FOREIGN: Array<[string, string]> = [['%pdf', 'latin1'], ['pk\x03\x04', 'latin1'], ['<html', 'latin1'], ['<!doctype', 'latin1'], ['<svg', 'latin1'], ['<?xml', 'latin1'],
  ['<script', 'latin1'], ['gif8', 'latin1'], ['\x89png', 'latin1'], ['riff', 'latin1'], ['\x7felf', 'latin1']];

function fail(code: RejectCode, measures: Partial<Measures> = {}): CleanFail { return { ok: false, code, measures }; }

/** Steps 2 (first half): what the bytes are, decided from the bytes alone. Returns a code, or null when the file may be decoded. */
export function checkBytes(bytes: Uint8Array, th: Thresholds = DEFAULT_THRESHOLDS): SafetyCode | null {
  if (bytes.length === 0) return 'EMPTY_FILE';
  if (bytes.length > th.maxBytes) return 'FILE_TOO_LARGE';
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (b.length >= 8 && b.subarray(0, 8).equals(PNG_MAGIC)) {
    let pos = 8;
    for (;;) {
      if (pos + 12 > b.length) return 'CORRUPT_IMAGE';                  // no IEND: cut short
      const len = b.readUInt32BE(pos);
      const type = b.toString('latin1', pos + 4, pos + 8);
      if (len > b.length - pos - 12) return 'CORRUPT_IMAGE';
      pos += 12 + len;
      if (type === 'IEND') break;
    }
    return pos === b.length ? null : 'TRAILING_DATA';                    // anything after IEND is not part of the image
  }
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    const eoi = b.lastIndexOf(Buffer.from([0xff, 0xd9]));
    if (eoi < 0) return 'CORRUPT_IMAGE';
    const tail = b.subarray(eoi + 2);
    if (tail.length > 0) {
      const text = tail.toString('latin1').toLowerCase();
      if (FOREIGN.some(([sig]) => text.includes(sig))) return 'TRAILING_DATA';   // another format hidden behind the image
    }
    return null;
  }
  return 'UNSUPPORTED_TYPE';
}

// ---------------------------------------------------------------------------------------------------------------- numeric helpers
const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);

/** The value below which `p` (0..1) of the samples lie, for samples in 0..1. */
export function percentile(values: Float32Array, p: number, mask?: Uint8Array): number {
  const BINS = 4096;
  const hist = new Uint32Array(BINS);
  let total = 0;
  for (let i = 0; i < values.length; i++) {
    if (mask && !mask[i]) continue;
    hist[Math.min(BINS - 1, Math.floor(clamp01(values[i]) * BINS))]++; total++;
  }
  if (total === 0) return 0;
  let acc = 0; const target = p * total;
  for (let i = 0; i < BINS; i++) { acc += hist[i]; if (acc >= target) return (i + 1) / BINS; }
  return 1;
}

/** Otsu's method with three classes: the two thresholds (as bin numbers 0..255) that best separate paper, edge and ink. */
export function otsu3(hist: ArrayLike<number>): [number, number] {
  const n = 256;
  const P = new Float64Array(n + 1); const S = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) { P[i + 1] = P[i] + hist[i]; S[i + 1] = S[i] + i * hist[i]; }
  let best = -1; let b1 = 0; let b2 = 1;
  const cls = (a: number, b: number) => { const w = P[b + 1] - P[a]; if (w <= 0) return 0; const m = (S[b + 1] - S[a]) / w; return w * m * m; };
  for (let t1 = 0; t1 < n - 2; t1++) {
    for (let t2 = t1 + 1; t2 < n - 1; t2++) {
      const v = cls(0, t1) + cls(t1 + 1, t2) + cls(t2 + 1, n - 1);
      if (v > best) { best = v; b1 = t1; b2 = t2; }
    }
  }
  return [b1, b2];
}

type Labels = { labels: Int32Array; count: number; area: number[]; minX: number[]; minY: number[]; maxX: number[]; maxY: number[]; peak: number[] };
/** Connected components (8 neighbours) of a 0/1 mask. Label 0 is the background; labels start at 1. `weight` is optional, to find each component's peak. */
export function label(mask: Uint8Array, w: number, h: number, weight?: Float32Array): Labels {
  const labels = new Int32Array(w * h);
  const area = [0]; const minX = [0]; const minY = [0]; const maxX = [0]; const maxY = [0]; const peak = [0];
  const stack = new Int32Array(w * h);
  let count = 0;
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || labels[start]) continue;
    count++;
    let sp = 0; stack[sp++] = start; labels[start] = count;
    let a = 0; let x0 = w; let y0 = h; let x1 = 0; let y1 = 0; let pk = 0;
    while (sp > 0) {
      const p = stack[--sp];
      const x = p % w; const y = (p - x) / w;
      a++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (weight && weight[p] > pk) pk = weight[p];
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy; if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx; if (xx < 0 || xx >= w) continue;
          const q = yy * w + xx;
          if (mask[q] && !labels[q]) { labels[q] = count; stack[sp++] = q; }
        }
      }
    }
    area.push(a); minX.push(x0); minY.push(y0); maxX.push(x1); maxY.push(y1); peak.push(pk);
  }
  return { labels, count, area, minX, minY, maxX, maxY, peak };
}

/** Grow every set cell of a 0/1 grid by r cells in each direction (a square window). */
function dilate(grid: Uint8Array, gw: number, gh: number, r: number): Uint8Array {
  const tmp = new Uint8Array(gw * gh); const out = new Uint8Array(gw * gh);
  for (let y = 0; y < gh; y++) {
    const pre = new Int32Array(gw + 1);
    for (let x = 0; x < gw; x++) pre[x + 1] = pre[x] + grid[y * gw + x];
    for (let x = 0; x < gw; x++) tmp[y * gw + x] = pre[Math.min(gw, x + r + 1)] - pre[Math.max(0, x - r)] > 0 ? 1 : 0;
  }
  for (let x = 0; x < gw; x++) {
    const pre = new Int32Array(gh + 1);
    for (let y = 0; y < gh; y++) pre[y + 1] = pre[y] + tmp[y * gw + x];
    for (let y = 0; y < gh; y++) out[y * gw + x] = pre[Math.min(gh, y + r + 1)] - pre[Math.max(0, y - r)] > 0 ? 1 : 0;
  }
  return out;
}

/** Reads back one grey plane whatever number of channels the library returns (it may widen a grey plane to three, which would shift every row). */
async function onePlane(img: import('sharp').Sharp): Promise<Buffer> {
  const r = await img.raw().toBuffer({ resolveWithObject: true });
  const ch = r.info.channels; const o = Buffer.alloc(r.info.width * r.info.height);
  for (let i = 0; i < o.length; i++) o[i] = r.data[i * ch];
  return o;
}

/** Keeps only the three required PNG chunks (IHDR, IDAT, IEND): no physical size, gamma, colour profile, text or time can survive. */
export function stripPng(png: Buffer): Buffer {
  const keep = new Set(['IHDR', 'IDAT', 'IEND']);
  const parts: Buffer[] = [png.subarray(0, 8)];
  let p = 8;
  while (p + 12 <= png.length) {
    const len = png.readUInt32BE(p); const name = png.toString('latin1', p + 4, p + 8);
    if (keep.has(name)) parts.push(png.subarray(p, p + 12 + len));
    p += 12 + len;
  }
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------------------------------------------------------- the pipeline
export async function cleanSignature(bytes: Uint8Array, overrides: Partial<Thresholds> = {}): Promise<CleanResult> {
  const th: Thresholds = { ...DEFAULT_THRESHOLDS, ...overrides };
  const unsafe = checkBytes(bytes, th);
  if (unsafe) return fail(unsafe);
  const input = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // Decode. The header is read first so that a decompression bomb is refused before any pixel is allocated.
  let format: string | undefined; let hasAlpha = false;
  try {
    const meta = await sharp(input, { limitInputPixels: false, failOn: 'error' }).metadata();
    if (!meta.width || !meta.height) return fail('CORRUPT_IMAGE');
    if (meta.width * meta.height > th.maxPixels) return fail('IMAGE_TOO_LARGE');
    format = meta.format; hasAlpha = meta.hasAlpha === true;
  } catch { return fail('CORRUPT_IMAGE'); }

  let rgba: Buffer; let w: number; let h: number;
  try {
    const r = await sharp(input, { limitInputPixels: th.maxPixels, failOn: 'truncated' })
      .rotate()                                                               // applies the orientation data (and nothing of it is kept)
      .resize({ width: th.analysisLongSide, height: th.analysisLongSide, fit: 'inside', withoutEnlargement: true, kernel: 'lanczos3' })
      .ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    rgba = r.data; w = r.info.width; h = r.info.height;
  } catch (e) {
    return fail(/pixel limit/i.test(String((e as Error).message)) ? 'IMAGE_TOO_LARGE' : 'CORRUPT_IMAGE');
  }
  const N = w * h;
  const m: Partial<Measures> = { width: w, height: h };

  // A finger drawing: a PNG with real transparency whose visible pixels are already black.
  let drawn = false;
  if (format === 'png' && hasAlpha) {
    let transparent = 0; let visible = 0; let dark = 0;
    for (let i = 0; i < N; i++) {
      const a = rgba[i * 4 + 3];
      if (a < 250) transparent++;
      if (a > 16) { visible++; if (Math.max(rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2]) <= 40) dark++; }
    }
    drawn = transparent > 0.01 * N && visible > 0 && dark >= 0.99 * visible;
  }
  m.mode = drawn ? 'drawn' : 'photo';

  // Steps 3 and 4: ink strength (0 = paper, 1 = darkest ink) and then opacity.
  const ink = new Float32Array(N);
  let opacity = new Float32Array(N);
  let lo = 0; let hi = 1;
  if (drawn) {
    for (let i = 0; i < N; i++) { ink[i] = rgba[i * 4 + 3] / 255; opacity[i] = ink[i]; }
  } else {
    const g = Buffer.alloc(N);
    for (let i = 0; i < N; i++) {
      const a = rgba[i * 4 + 3] / 255;                                        // a transparent photo is laid on white paper
      const mn = Math.min(rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2]);    // darkness from the darkest channel: black, blue and red pens all count
      g[i] = Math.round(mn * a + 255 * (1 - a));
    }
    const sigma = Math.min(1000, Math.max(20, th.blurSigmaFraction * Math.max(w, h)));
    const bg = await onePlane(sharp(g, { raw: { width: w, height: h, channels: 1 } }).blur(sigma));
    for (let i = 0; i < N; i++) ink[i] = clamp01(1 - Math.min(1, g[i] / Math.max(1, bg[i])));   // dividing out the background removes shadow and paper texture
  }
  // The strongest ink is read from the strongest few pixels, not a fixed share of the picture, so a small signature on a big photo is still seen.
  const strongest = percentile(ink, 1 - Math.min(0.001, th.minInkPixels / N));
  m.strongestInk = strongest;
  if (strongest < th.blankInkMax) return fail('BLANK', m);
  if (strongest < th.faintInkMax) return fail('TOO_FAINT', m);

  if (!drawn) {
    // Otsu is run only on the pixels that are clearly not paper, otherwise the paper (99% of a photo) decides where the cuts fall.
    const floor = th.otsuLowFloor; const hist = new Float64Array(256); let counted = 0;
    for (let i = 0; i < N; i++) if (ink[i] >= floor) { hist[Math.min(255, Math.floor(((ink[i] - floor) / (1 - floor)) * 256))]++; counted++; }
    const [t1, t2] = otsu3(hist);
    const back = (b: number) => floor + ((b + 1) / 256) * (1 - floor);
    lo = counted >= th.minInkPixels ? Math.max(floor, back(t1)) : floor;
    hi = Math.min(th.hiOfPeak * strongest, Math.max(lo + th.minRamp, counted >= th.minInkPixels ? back(t2) : lo + th.minRamp));
    if (hi < lo + 0.02) hi = lo + 0.02;
    const span = hi - lo;
    for (let i = 0; i < N; i++) { const t = clamp01((ink[i] - lo) / span); opacity[i] = t * t * (3 - 2 * t); }   // a smooth curve, not a hard cut
  }
  m.lowThreshold = lo; m.highThreshold = hi;

  // Step 5: specks. The stroke width is estimated from area and perimeter of the solid ink (a long thin shape has width = 2 x area / perimeter).
  const solid = new Uint8Array(N);
  let area = 0; let perimeter = 0;
  for (let i = 0; i < N; i++) solid[i] = opacity[i] > 0.5 ? 1 : 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!solid[i]) continue;
      area++;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1 || !solid[i - 1] || !solid[i + 1] || !solid[i - w] || !solid[i + w]) perimeter++;
    }
  }
  m.inkPixels = area;
  if (area < th.minInkPixels) return fail('BLANK', m);
  const strokeWidth = Math.max(1, (2 * area) / Math.max(1, perimeter));
  m.strokeWidth = strokeWidth;

  const any = new Uint8Array(N);
  for (let i = 0; i < N; i++) any[i] = opacity[i] > 0 ? 1 : 0;
  const comp = label(any, w, h, opacity);
  const keep = new Uint8Array(comp.count + 1);
  for (let c = 1; c <= comp.count; c++) {
    const size = Math.max(comp.maxX[c] - comp.minX[c] + 1, comp.maxY[c] - comp.minY[c] + 1);
    keep[c] = size >= th.speckFraction * strokeWidth && comp.peak[c] >= th.hazePeak ? 1 : 0;
  }
  const mask = new Uint8Array(N);
  for (let i = 0; i < N; i++) { if (comp.labels[i] && keep[comp.labels[i]]) mask[i] = 1; else opacity[i] = 0; }

  // Quality gate: sharpness of the strokes' edges (1 / edge width in pixels).
  {
    const grad = new Float32Array(N);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        const gx = (ink[i + 1] - ink[i - 1]) / 2; const gy = (ink[i + w] - ink[i - w]) / 2;
        grad[i] = Math.sqrt(gx * gx + gy * gy);
      }
    }
    m.sharpness = percentile(grad, 0.95, mask) / Math.max(strongest, 1e-6);
    if (m.sharpness < th.minSharpness) return fail('BLURRY', m);
  }

  // Quality gate: one mark only. Ruled lines first (two or more long rows of ink), then separate clusters of ink.
  let bands = 0;
  {
    let inBand = false;
    for (let y = 0; y < h; y++) {
      let c = 0; for (let x = 0; x < w; x++) c += mask[y * w + x];
      const line = c > th.ruledRowFraction * w;
      if (line && !inBand) bands++;
      inBand = line;
    }
  }
  m.ruledBands = bands;
  if (bands >= 2) return fail('MULTIPLE_MARKS', m);
  {
    const cell = Math.max(1, Math.ceil(Math.max(w, h) / 400));
    const gw = Math.ceil(w / cell); const gh = Math.ceil(h / cell);
    const count = new Float64Array(gw * gh); const grid = new Uint8Array(gw * gh);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (mask[y * w + x]) { const k = Math.floor(y / cell) * gw + Math.floor(x / cell); count[k]++; grid[k] = 1; }
    const joined = dilate(grid, gw, gh, Math.max(1, Math.round((th.mergeGap * Math.max(w, h)) / cell)));
    const cl = label(joined, gw, gh);
    const share = new Float64Array(cl.count + 1); let total = 0;
    for (let k = 0; k < gw * gh; k++) { if (cl.labels[k]) { share[cl.labels[k]] += count[k]; total += count[k]; } }
    let significant = 0;
    for (let c = 1; c <= cl.count; c++) if (share[c] >= th.significantShare * total) significant++;
    m.clusters = significant;
    if (significant >= 2) return fail('MULTIPLE_MARKS', m);
  }

  // Step 6: crop tight to the ink. Too small is a quality failure: the playbook never enlarges a signature.
  let x0 = w; let y0 = h; let x1 = -1; let y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (opacity[y * w + x] > 0) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  if (x1 < 0) return fail('BLANK', m);
  const cw = x1 - x0 + 1; const ch = y1 - y0 + 1;
  m.cropWidth = cw; m.cropHeight = ch;
  if (cw < th.minWidthPx || ch < th.minHeightPx) return fail('TOO_SMALL', m);
  let kept = 0; for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) if (opacity[y * w + x] > 0.5) kept++;
  m.inkDensity = kept / (cw * ch);
  if (m.inkDensity < th.minInkDensity) return fail('BLANK', m);                 // near-blank: a few specks scattered over a wide area
  const margin = Math.max(2, Math.round(th.marginFraction * Math.max(cw, ch)));
  const ow = cw + 2 * margin; const oh = ch + 2 * margin;
  const alpha = Buffer.alloc(ow * oh);                                         // transparent outside the photo
  for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) alpha[(y + margin) * ow + x + margin] = Math.round(clamp01(opacity[(y0 + y) * w + x0 + x]) * 255);

  // Steps 7 and 8: scale down only, sharpen the opacity only, rebuild the PNG from pixels (so no metadata can survive).
  let fw = ow; let fh = oh; let plane: Buffer = alpha;
  if (ow > th.maxOutputWidth) {
    fw = th.maxOutputWidth; fh = Math.max(1, Math.round((oh * th.maxOutputWidth) / ow));
    plane = await onePlane(sharp(alpha, { raw: { width: ow, height: oh, channels: 1 } }).resize({ width: fw, height: fh, fit: 'fill', kernel: 'lanczos3' }));
  }
  plane = await onePlane(sharp(plane, { raw: { width: fw, height: fh, channels: 1 } }).sharpen({ sigma: 0.6 }));
  const out = Buffer.alloc(fw * fh * 4);                                       // every pixel (0, 0, 0, opacity)
  for (let i = 0; i < fw * fh; i++) out[i * 4 + 3] = plane[i];
  const png = stripPng(await sharp(out, { raw: { width: fw, height: fh, channels: 4 } }).png({ compressionLevel: 9 }).toBuffer());
  return { ok: true, png, sha256: createHash('sha256').update(png).digest('hex'), width: fw, height: fh, measures: m as Measures };
}
