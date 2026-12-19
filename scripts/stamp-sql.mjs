// Keeps the generated part of db/migrations/0030_stamp_name_fit.sql in step with the stamp font and the stamp rules (Playbook 11.11, D25).
//   node scripts/stamp-sql.mjs           checks that the generated block in the migration is current (exit 1 if not)
//   node scripts/stamp-sql.mjs --write   rewrites the block (use only BEFORE the migration has been applied anywhere; afterwards a font or rule change needs a NEW migration)
// The database cannot measure a font, so the glyph widths of the embedded Inter Bold, the upper-case mapping (so the result never depends on the
// database's locale) and the fixed numbers of the layout are written out as data. The rules that use them are plain SQL in the same migration.
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readFontWidths } from '../src/render/stamp-font.ts';
import { MAX_INPUT_CHARS, NAME_FLOOR_PT, NAME_START_PT, PT_MM, STAMP_LAYOUT_VERSION, STEP_PT, TEXT_W_MM, pinnedFont } from '../src/render/stamp.ts';

export const MIGRATION = new URL('../db/migrations/0030_stamp_name_fit.sql', import.meta.url);
export const BEGIN = '-- BEGIN GENERATED stamp data (scripts/stamp-sql.mjs). Do not edit by hand.';
export const END = '-- END GENERATED stamp data';

const lit = (s) => `'${s.replace(/'/g, "''")}'`;

/** The generated block, as text. Throws if the layout numbers are not the ones the SQL rules are written for. */
export function generatedBlock() {
  // The SQL rules compare whole numbers: units * q * 254 <= text_width_mm * units_per_em * 2880, with q in quarter points. That is exact only for these constants.
  if (STEP_PT !== 0.25 || PT_MM !== 25.4 / 72) throw new Error('stamp-sql: the SQL rules assume 0.25 pt steps and 25.4 / 72 mm per point');
  if (!Number.isInteger(TEXT_W_MM) || !Number.isInteger(NAME_START_PT) || !Number.isInteger(NAME_FLOOR_PT)) throw new Error('stamp-sql: whole numbers expected');
  const f = readFontWidths();
  const glyphs = [...f.advance.entries()].sort((a, b) => a[0] - b[0]);
  const cases = [];
  for (let cp = 1; cp <= 0x10ffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    const ch = String.fromCodePoint(cp);
    const up = ch.toLocaleUpperCase('en');
    if (up !== ch) cases.push([cp, up]);
  }
  const rows = (items, fmt) => items.map(fmt).join(',\n');
  return [
    BEGIN,
    `insert into stamp_font (font, layout_version, units_per_em, text_width_mm, name_start_q, name_floor_q, max_input_chars)`,
    `  values (${lit(pinnedFont())}, ${lit(STAMP_LAYOUT_VERSION)}, ${f.unitsPerEm}, ${TEXT_W_MM}, ${NAME_START_PT / STEP_PT}, ${NAME_FLOOR_PT / STEP_PT}, ${MAX_INPUT_CHARS});`,
    `insert into stamp_glyphs (cp, advance) values`,
    `${rows(glyphs, ([cp, a]) => `  (${cp}, ${a})`)};`,
    `insert into stamp_case (cp, upper) values`,
    `${rows(cases, ([cp, up]) => `  (${cp}, ${lit(up)})`)};`,
    END,
  ].join('\n');
}

/** The migration text with its generated block replaced by `block`. */
export function withBlock(text, block) {
  const a = text.indexOf(BEGIN); const b = text.indexOf(END);
  if (a < 0 || b < a || text.indexOf(BEGIN, a + 1) >= 0) throw new Error('stamp-sql: the migration must hold exactly one generated block');
  return text.slice(0, a) + block + text.slice(b + END.length);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = fileURLToPath(MIGRATION);
  const text = fs.readFileSync(file, 'utf8');
  const next = withBlock(text, generatedBlock());
  if (process.argv.includes('--write')) {
    fs.writeFileSync(file, next);
    process.stdout.write('stamp-sql: block written\n');
  } else if (next !== text) {
    process.stderr.write('stamp-sql: the generated block is out of date. Run: node scripts/stamp-sql.mjs --write (before the migration is applied) or write a new migration\n');
    process.exit(1);
  } else {
    process.stdout.write('stamp-sql: block is current\n');
  }
}
