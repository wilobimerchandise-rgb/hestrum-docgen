// Reads the letter widths of the embedded Inter Bold font, so the stamp (Playbook 11.11) can be fitted against the real font and not a guess.
//
// The PDF engine embeds Inter as woff2 (engine.ts). The same package ships the same faces as woff (zlib), which is simple enough to read here with
// Node's own zlib: this reads only what is needed, the table directory, head (units per em), hhea and hmtx (advance widths) and cmap (which
// character is which glyph). Nothing is installed and nothing is guessed: a character the font does not have is reported as missing.
//
// The three subsets that are embedded for the stamp are read together: latin, latin-ext and vietnamese (the last holds Ọ Ẹ Ụ Ị, which the
// first two do not). If engine.ts embeds a different set from the one listed here, the test in stamp.test.ts fails.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import zlib from 'node:zlib';

const require = createRequire(import.meta.url);

export const STAMP_SUBSETS = ['latin', 'latin-ext', 'vietnamese'] as const;
export const STAMP_WEIGHT = 700;
export const FONT_NAME = 'Inter Bold';

export type FontWidths = {
  unitsPerEm: number;
  /** advance width in font units for every character the embedded faces contain */
  advance: Map<number, number>;
  /** the font package version the widths were read from */
  version: string;
};

type Table = { offset: number; length: number };

function tables(woff: Buffer): Map<string, Buffer> {
  if (woff.toString('latin1', 0, 4) !== 'wOFF') throw new Error('FONT_NOT_WOFF');
  const n = woff.readUInt16BE(12);
  const out = new Map<string, Buffer>();
  for (let i = 0; i < n; i++) {
    const at = 44 + i * 20;
    const tag = woff.toString('latin1', at, at + 4);
    const t: Table = { offset: woff.readUInt32BE(at + 4), length: woff.readUInt32BE(at + 8) };
    const orig = woff.readUInt32BE(at + 12);
    const raw = woff.subarray(t.offset, t.offset + t.length);
    const data = t.length === orig ? raw : zlib.inflateSync(raw);
    if (data.length !== orig) throw new Error('FONT_TABLE_CORRUPT');
    out.set(tag, data);
  }
  return out;
}

/** character code to glyph number, from the best cmap subtable (a full Unicode table if there is one). */
function readCmap(cmap: Buffer): Map<number, number> {
  const count = cmap.readUInt16BE(2);
  let best: { offset: number; score: number } | null = null;
  for (let i = 0; i < count; i++) {
    const platform = cmap.readUInt16BE(4 + i * 8); const encoding = cmap.readUInt16BE(6 + i * 8); const offset = cmap.readUInt32BE(8 + i * 8);
    const format = cmap.readUInt16BE(offset);
    const unicode = (platform === 3 && (encoding === 1 || encoding === 10)) || platform === 0;
    if (!unicode || (format !== 4 && format !== 12)) continue;
    const score = (format === 12 ? 2 : 1);
    if (best === null || score > best.score) best = { offset, score };
  }
  if (best === null) throw new Error('FONT_CMAP_MISSING');
  const map = new Map<number, number>();
  const o = best.offset;
  if (cmap.readUInt16BE(o) === 12) {
    const groups = cmap.readUInt32BE(o + 12);
    for (let g = 0; g < groups; g++) {
      const at = o + 16 + g * 12;
      const start = cmap.readUInt32BE(at); const end = cmap.readUInt32BE(at + 4); const first = cmap.readUInt32BE(at + 8);
      for (let c = start; c <= end; c++) map.set(c, first + (c - start));
    }
  } else {
    const segX2 = cmap.readUInt16BE(o + 6);
    const seg = segX2 / 2;
    const endBase = o + 14; const startBase = endBase + segX2 + 2; const deltaBase = startBase + segX2; const rangeBase = deltaBase + segX2;
    for (let s = 0; s < seg; s++) {
      const end = cmap.readUInt16BE(endBase + s * 2); const start = cmap.readUInt16BE(startBase + s * 2);
      const delta = cmap.readInt16BE(deltaBase + s * 2); const range = cmap.readUInt16BE(rangeBase + s * 2);
      for (let c = start; c <= end && c !== 0xffff; c++) {
        let glyph: number;
        if (range === 0) glyph = (c + delta) & 0xffff;
        else {
          const at = rangeBase + s * 2 + range + (c - start) * 2;
          if (at + 2 > cmap.length) continue;
          glyph = cmap.readUInt16BE(at);
          if (glyph !== 0) glyph = (glyph + delta) & 0xffff;
        }
        map.set(c, glyph);
      }
    }
  }
  map.delete(0xffff);
  return map;
}

let cached: FontWidths | null = null;

// Characters that have no visible shape: refused on a stamp, and shown as U+XXXX in a refusal. The database uses exactly the same set.
export const UNPRINTED = /[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/u;

export function readFontWidths(): FontWidths {
  if (cached !== null) return cached;
  const pkgJson = require.resolve('@fontsource/inter/package.json');
  const dir = pkgJson.replace(/package\.json$/, '');
  const version = (JSON.parse(fs.readFileSync(pkgJson, 'utf8')) as { version?: unknown }).version;
  if (typeof version !== 'string') throw new Error('FONT_VERSION_MISSING');
  const advance = new Map<number, number>();
  let unitsPerEm = 0;
  for (const subset of STAMP_SUBSETS) {
    const t = tables(fs.readFileSync(`${dir}files/inter-${subset}-${STAMP_WEIGHT}-normal.woff`));
    const head = t.get('head'); const hhea = t.get('hhea'); const hmtx = t.get('hmtx'); const cmapTable = t.get('cmap');
    if (!head || !hhea || !hmtx || !cmapTable) throw new Error('FONT_TABLE_MISSING');
    const upm = head.readUInt16BE(18);
    if (unitsPerEm !== 0 && unitsPerEm !== upm) throw new Error('FONT_UNITS_DIFFER');
    unitsPerEm = upm;
    const metrics = hhea.readUInt16BE(34);
    const glyphAdvance = (g: number): number => hmtx.readUInt16BE(Math.min(g, metrics - 1) * 4);
    for (const [c, g] of readCmap(cmapTable)) {
      if (g === 0) continue;                                   // glyph 0 is the "missing" box: the character is NOT in the font
      if (UNPRINTED.test(String.fromCodePoint(c))) continue;   // controls and invisible format characters are never printed on a stamp, even if the font has a blank glyph for them
      if (!advance.has(c)) advance.set(c, glyphAdvance(g));
    }
  }
  cached = { unitsPerEm, advance, version };
  return cached;
}
