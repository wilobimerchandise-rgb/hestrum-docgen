// Tests for the signature cleaning (Playbook 11.11; T-54 to T-59 and T-66, the image side). Run with: node --test src/render/signature.test.ts
//
// EVERY IMAGE HERE IS SYNTHETIC. They are drawn by this file from vector strokes, then made to look like a phone photo (paper colour, a shadow,
// noise, blur, a tilt, a camera's EXIF data). The expected answer for each one is known from how it was made, never from the code under test:
// the "ground truth" is the same strokes rendered clean, and the result is compared with it. The playbook says the thresholds stay unfrozen until
// real photos are tested, so this proves the method works on synthetic input, not that the numbers are right for real phones. A table of the
// measurements that each fixture produced is printed at the end, so the thresholds can be judged against the numbers.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { randomBytes } from 'node:crypto';
import { checkBytes, cleanSignature, DEFAULT_THRESHOLDS, label, otsu3, percentile, QUALITY_CODES, QUALITY_MESSAGE } from './signature.ts';
import type { CleanFail, CleanOk, CleanResult, Measures } from './signature.ts';

// ------------------------------------------------------------------------------------------------ fixture tools
function rng(seed: number) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }
const gauss = (r: () => number) => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());

const STROKES = 'M60,250 C100,60 180,60 200,200 S260,330 320,180 S420,60 470,200 S560,330 640,150 L700,260 M80,300 C300,330 600,330 900,290';
const DOT = '<circle cx="520" cy="95" r="14"/>';
type Mark = { x: number; y: number; scale: number };   // where the 1000 x 400 drawing sits in the picture, and how big
const strokeSvg = (m: Mark, ink: string, sw: number, extra = '') =>
  `<g transform="translate(${m.x},${m.y}) scale(${m.scale})" fill="none" stroke="${ink}" stroke-width="${sw / m.scale}" stroke-linecap="round" stroke-linejoin="round"><path d="${STROKES}"/>${extra}<g fill="${ink}" stroke="none">${DOT}</g></g>`;

type Look = { w: number; h: number; marks: Mark[]; ink?: string; sw?: number; paper?: [number, number, number]; blur?: number; shadow?: number; noise?: number; texture?: number;
  rules?: boolean; ruleColor?: string; textBlocks?: boolean; specks?: number; seed?: number; extra?: string };

/** Raw RGB of a "photo" of strokes on paper. */
async function photoRaw(l: Look): Promise<Buffer> {
  const ink = l.ink ?? '#101010'; const sw = l.sw ?? 9; const paper = l.paper ?? [243, 240, 230];
  let body = `<rect width="${l.w}" height="${l.h}" fill="rgb(${paper.join(',')})"/>`;
  if (l.rules) for (let y = 60; y < l.h; y += Math.round(l.h / 16)) body += `<rect x="0" y="${y}" width="${l.w}" height="3" fill="${l.ruleColor ?? '#7a8fb8'}"/>`;
  if (l.textBlocks) for (let k = 0; k < 3; k++) for (let j = 0; j < 4; j++) body += `<rect x="${60 + j * 130}" y="${40 + k * 90}" width="100" height="12" rx="5" fill="#202020"/>`;
  for (const m of l.marks) body += strokeSvg(m, ink, sw, l.extra ?? '');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${l.w}" height="${l.h}">${body}</svg>`;
  let img = sharp(Buffer.from(svg));
  if (l.blur) img = sharp(await img.raw().toBuffer(), { raw: { width: l.w, height: l.h, channels: 3 } }).blur(l.blur);
  const { data } = await img.removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const out = Buffer.from(data);
  const r = rng(l.seed ?? 7);
  const shadow = l.shadow ?? 0; const noise = l.noise ?? 0; const texture = l.texture ?? 0;
  for (let y = 0; y < l.h; y++) {
    for (let x = 0; x < l.w; x++) {
      const k = 1 - shadow * ((x / l.w) * 0.8 + (y / l.h) * 0.4) + texture * Math.sin(x / 5) * Math.sin(y / 7);   // a gradient shadow and a paper grain
      for (let c = 0; c < 3; c++) {
        const i = (y * l.w + x) * 3 + c;
        out[i] = Math.max(0, Math.min(255, Math.round(out[i] * k + noise * gauss(r))));
      }
    }
  }
  if (l.specks) {
    for (let s = 0; s < l.specks; s++) {
      const px = Math.floor(r() * (l.w - 4)); const py = Math.floor(r() * (l.h - 4)); const size = 1 + (s % 2);
      for (let dy = 0; dy < size; dy++) for (let dx = 0; dx < size; dx++) for (let c = 0; c < 3; c++) out[((py + dy) * l.w + px + dx) * 3 + c] = 30;
    }
  }
  return out;
}
const jpeg = async (l: Look, q = 85) => sharp(await photoRaw(l), { raw: { width: l.w, height: l.h, channels: 3 } }).jpeg({ quality: q }).toBuffer();
const pngPhoto = async (l: Look) => sharp(await photoRaw(l), { raw: { width: l.w, height: l.h, channels: 3 } }).png().toBuffer();

/** Ground truth: the same strokes, clean, black on transparent, as an opacity plane. */
async function truth(l: Look): Promise<{ a: Buffer; w: number; h: number }> {
  let body = '';
  for (const m of l.marks) body += strokeSvg(m, '#000', l.sw ?? 9, l.extra ?? '');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${l.w}" height="${l.h}">${body}</svg>`;
  const { data } = await sharp(Buffer.from(svg)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const a = Buffer.alloc(l.w * l.h); for (let i = 0; i < a.length; i++) a[i] = data[i * 4 + 3];
  return { a, w: l.w, h: l.h };
}
const bbox = (a: Uint8Array, w: number, h: number, min = 1) => {
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (a[y * w + x] >= min) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  return { x0, y0, x1, y1, w: x1 - x0 + 1, h: y1 - y0 + 1 };
};
async function alphaOf(png: Buffer) { const r = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true }); const a = Buffer.alloc(r.info.width * r.info.height); for (let i = 0; i < a.length; i++) a[i] = r.data[i * 4 + 3]; return { a, rgba: r.data, w: r.info.width, h: r.info.height }; }

/** Overlap of the cleaned signature with the ground truth: both cropped to their ink, the truth scaled to the same box, compared where either is solid. */
async function overlap(res: CleanOk, t: { a: Buffer; w: number; h: number }): Promise<number> {
  const out = await alphaOf(res.png); const ob = bbox(out.a, out.w, out.h, 1); const tb = bbox(t.a, t.w, t.h, 1);
  const tc = await sharp(t.a, { raw: { width: t.w, height: t.h, channels: 1 } }).extract({ left: tb.x0, top: tb.y0, width: tb.w, height: tb.h }).resize(ob.w, ob.h, { fit: 'fill' }).raw().toBuffer();
  const oc = await sharp(out.a, { raw: { width: out.w, height: out.h, channels: 1 } }).extract({ left: ob.x0, top: ob.y0, width: ob.w, height: ob.h }).raw().toBuffer();
  // Both shapes are softened by 1.5 px first, so a one-pixel shift of a thin stroke (an edge, an anti-alias) is not counted as a different signature.
  const soft = async (buf: Buffer, w: number, h: number) => { const r = await sharp(buf, { raw: { width: w, height: h, channels: 1 } }).blur(1.5).raw().toBuffer({ resolveWithObject: true }); const o = new Uint8Array(w * h); for (let i = 0; i < o.length; i++) o[i] = r.data[i * r.info.channels]; return o; };
  const ps = await soft(tc, ob.w, ob.h); const qs = await soft(oc, ob.w, ob.h);
  let inter = 0; let union = 0;
  for (let i = 0; i < ps.length; i++) { inter += Math.min(ps[i], qs[i]); union += Math.max(ps[i], qs[i]); }
  const score = inter / union;
  process.stdout.write(`# overlap with the clean strokes: ${score.toFixed(3)}\n`);
  return score;
}

const ok = (r: CleanResult): CleanOk => { assert.equal(r.ok, true, r.ok ? '' : `rejected as ${(r as CleanFail).code}: ${JSON.stringify((r as CleanFail).measures)}`); return r as CleanOk; };
const bad = (r: CleanResult, code: string): CleanFail => { assert.equal(r.ok, false, 'should have been rejected'); assert.equal((r as CleanFail).code, code, JSON.stringify((r as CleanFail).measures)); return r as CleanFail; };
const pngChunks = (b: Buffer) => { const names: string[] = []; let p = 8; while (p + 12 <= b.length) { const len = b.readUInt32BE(p); names.push(b.toString('latin1', p + 4, p + 8)); p += 12 + len; } return names; };

const SIG: Look = { w: 1800, h: 1200, marks: [{ x: 300, y: 350, scale: 1.2 }], sw: 9, noise: 3, shadow: 0.25, texture: 0.01, seed: 11 };
const table: Array<[string, string, Partial<Measures>]> = [];
const record = (name: string, r: CleanResult) => table.push([name, r.ok ? 'ACCEPT' : (r as CleanFail).code, r.measures]);

// ------------------------------------------------------------------------------------------------ the tests
test('C1 (T-55) a blue-pen photo with a shadow, paper grain and noise becomes a transparent PNG, every pixel black, and matches the clean strokes', async () => {
  const look: Look = { ...SIG, ink: '#1a3fa8' };
  const res = ok(await cleanSignature(await jpeg(look)));
  record('blue pen, shadow, grain, noise (JPEG)', res);
  assert.equal(res.measures.mode, 'photo');
  const out = await alphaOf(res.png);
  const meta = await sharp(res.png).metadata();
  assert.deepEqual([meta.format, meta.channels, meta.hasAlpha], ['png', 4, true]);
  let opaqueWhite = 0; let notBlack = 0; let solid = 0;
  for (let i = 0; i < out.w * out.h; i++) {
    if (out.rgba[i * 4] !== 0 || out.rgba[i * 4 + 1] !== 0 || out.rgba[i * 4 + 2] !== 0) notBlack++;
    if (out.a[i] === 255 && out.rgba[i * 4] === 255) opaqueWhite++;
    if (out.a[i] > 200) solid++;
  }
  assert.equal(notBlack, 0, 'every pixel must be (0, 0, 0)');
  assert.equal(opaqueWhite, 0, 'no opaque white anywhere');
  assert.ok(solid > 0.02 * out.w * out.h, 'the strokes must be solid');
  for (const [x, y] of [[0, 0], [out.w - 1, 0], [0, out.h - 1], [out.w - 1, out.h - 1]]) assert.equal(out.a[y * out.w + x], 0, 'the corners are paper');
  const t = await truth(look);
  const iou = await overlap(res, t);
  assert.ok(iou > 0.6, `overlap with the clean strokes was ${iou.toFixed(3)}`);
  // soft edges: not a hard cut, there are partly transparent pixels along the strokes
  let soft = 0; for (let i = 0; i < out.a.length; i++) if (out.a[i] > 20 && out.a[i] < 235) soft++;
  assert.ok(soft > 0.1 * solid, `soft edge pixels ${soft}, solid ${solid}`);
});

test('C2 black, blue, red and pencil-grey pens all work; a red pen reads as dark as a black one', async () => {
  for (const [name, ink, floor] of [['black', '#000000', 0.6], ['blue', '#0b2a9c', 0.6], ['red', '#b01010', 0.6], ['dark grey', '#555555', 0.55]] as const) {
    const look: Look = { ...SIG, ink, seed: 3 };
    const res = ok(await cleanSignature(await jpeg(look)));
    record(`${name} pen`, res);
    assert.ok((await overlap(res, await truth(look))) > floor, name);
  }
});

test('C3 (T-56) output properties: at most 900 px wide, never enlarged, a small even margin, the shape of the source crop, no metadata', async () => {
  const big: Look = { ...SIG, w: 2400, h: 1600, marks: [{ x: 300, y: 450, scale: 1.8 }], sw: 14 };
  const res = ok(await cleanSignature(await jpeg(big)));
  record('large photo 2400 x 1600', res);
  assert.equal(res.width, 900);
  const o = await alphaOf(res.png);
  const b = bbox(o.a, o.w, o.h, 1);
  const margins = [b.x0, b.y0, o.w - 1 - b.x1, o.h - 1 - b.y1];
  const m0 = Math.max(...margins);
  assert.ok(Math.min(...margins) >= 1 && m0 <= 0.06 * Math.max(o.w, o.h), `margins ${margins}`);
  assert.ok(Math.max(...margins) - Math.min(...margins) <= 3, `uneven margins ${margins}`);
  const t = await truth(big); const tb = bbox(t.a, t.w, t.h, 128);
  const hb = bbox(o.a, o.w, o.h, 128);
  const expectedH = (hb.w * tb.h) / tb.w;
  assert.ok(Math.abs(hb.h - expectedH) <= 2.5, `ink height ${hb.h}, expected ${expectedH.toFixed(1)}`);       // no stretching: the aspect ratio is the source's
  // never enlarged: a signature that is small in the photo stays at its own size
  const small: Look = { ...SIG, marks: [{ x: 500, y: 450, scale: 0.55 }], sw: 5 };
  const rs = ok(await cleanSignature(await jpeg(small), { minWidthPx: 100, minHeightPx: 30 }));
  const sb = bbox((await alphaOf(rs.png)).a, rs.width, rs.height, 1);
  const st = bbox((await truth(small)).a, small.w, small.h, 1);
  assert.ok(rs.width < 900 && Math.abs(sb.w - st.w) <= 4, `small signature came out ${sb.w} px wide, drawn ${st.w}`);
  // no metadata of any kind in the file, and the file is only the three required PNG chunks
  assert.deepEqual([...new Set(pngChunks(res.png))].sort(), ['IDAT', 'IEND', 'IHDR']);
  const m = await sharp(res.png).metadata();
  assert.deepEqual([m.exif, m.icc, m.xmp, m.iptc, m.tifftagPhotoshop].map((x) => x === undefined), [true, true, true, true, true]);
});

test('C4 (T-59) a photo with orientation and GPS data is turned upright and the stored PNG carries none of it', async () => {
  const look: Look = { ...SIG, seed: 5 };
  const upright = await sharp(await photoRaw(look), { raw: { width: look.w, height: look.h, channels: 3 } }).jpeg({ quality: 88 }).toBuffer();
  // what a phone held sideways writes: pixels turned a quarter, plus a tag that says "turn it back", plus where the photo was taken
  const sideways = await sharp(await sharp(upright).rotate(270).toBuffer())
    .withExif({ IFD0: { Copyright: 'someone', Make: 'PhoneCo' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '6/1 27/1 0/1', GPSLongitudeRef: 'E', GPSLongitude: '3/1 23/1 0/1' } })
    .withMetadata({ orientation: 6 }).jpeg({ quality: 88 }).toBuffer();
  const inMeta = await sharp(sideways).metadata();
  assert.equal(inMeta.orientation, 6, 'the fixture must carry the orientation tag');
  assert.ok(inMeta.exif && (inMeta.exif.includes(Buffer.from([0x25, 0x88])) || inMeta.exif.includes(Buffer.from([0x88, 0x25]))), 'the fixture must carry a GPS block (tag 0x8825)');
  assert.ok(inMeta.height! > inMeta.width!, 'stored sideways');
  const res = ok(await cleanSignature(sideways));
  record('sideways with orientation + GPS', res);
  assert.ok(res.width > res.height, 'turned upright (landscape)');
  const iou4 = await overlap(res, await truth(look));
  assert.ok(iou4 > 0.6, `overlap ${iou4.toFixed(3)}`);
  assert.ok(!res.png.includes(Buffer.from('GPS')) && !res.png.includes(Buffer.from('Exif')) && !res.png.includes(Buffer.from('PhoneCo')) && !res.png.includes(Buffer.from('someone')));
  assert.deepEqual([...new Set(pngChunks(res.png))].sort(), ['IDAT', 'IEND', 'IHDR']);
});

test('C5 (T-54, T-57) a blurry photo, faint ink, a blank page, two signatures, ruled paper, text lines and a tiny signature are each refused with their own code; none is saved', async () => {
  const cases: Array<[string, Look, string]> = [
    ['blurry', { ...SIG, blur: 3.5 }, 'BLURRY'],
    ['faint pencil', { ...SIG, ink: '#d9d6cc' }, 'TOO_FAINT'],
    ['blank page with a shadow', { ...SIG, marks: [] }, 'BLANK'],
    ['two signatures', { ...SIG, marks: [{ x: 120, y: 120, scale: 0.9 }, { x: 800, y: 700, scale: 0.9 }] }, 'MULTIPLE_MARKS'],
    ['dark ruled paper', { ...SIG, rules: true, ruleColor: '#2a2a2a' }, 'MULTIPLE_MARKS'],
    ['signature under printed text', { ...SIG, textBlocks: true, marks: [{ x: 300, y: 700, scale: 1.0 }] }, 'MULTIPLE_MARKS'],
    ['tiny signature', { ...SIG, marks: [{ x: 700, y: 600, scale: 0.2 }], sw: 3 }, 'TOO_SMALL'],
  ];
  for (const [name, look, code] of cases) {
    const r = await cleanSignature(await jpeg(look));
    record(name, r);
    bad(r, code);
    assert.ok(QUALITY_CODES.includes((r as CleanFail).code as never));
  }
  // a very heavy blur flattens the ink so far that it reads as faint: either way it is refused with the same message
  const heavy = await cleanSignature(await jpeg({ ...SIG, blur: 8 }));
  record('very blurry', heavy);
  assert.equal(heavy.ok, false);
  assert.ok(['BLURRY', 'TOO_FAINT'].includes((heavy as CleanFail).code));
  assert.equal(QUALITY_MESSAGE, 'Signature not clear, please retake on plain white paper with black pen.');
  // controls: the same signature, sharp and clear, is accepted, so the refusals above are about the defect and not the fixture
  record('control: sharp, clear', ok(await cleanSignature(await jpeg(SIG))));
});

test('C5b light blue ruled lines (a school exercise book) are lighter than the pen and are cleaned away; the signature alone is kept', async () => {
  const control = ok(await cleanSignature(await jpeg(SIG)));
  const ruled = ok(await cleanSignature(await jpeg({ ...SIG, rules: true })));
  record('light blue ruled paper', ruled);
  assert.ok(Math.abs(ruled.width - control.width) <= 4 && Math.abs(ruled.height - control.height) <= 4, `${ruled.width}x${ruled.height} against ${control.width}x${control.height}`);
});

test('C6 a signature with a dot, a long underline and a flourish is ONE mark and is not refused as several', async () => {
  const look: Look = { ...SIG, marks: [{ x: 200, y: 300, scale: 1.45 }], extra: '<path d="M700,260 C760,330 820,300 860,240"/>', seed: 9 };
  const r = await cleanSignature(await jpeg(look));
  record('one signature with dot, underline, flourish', r);
  const res = ok(r);
  assert.equal(res.measures.clusters, 1);
  assert.equal(res.measures.ruledBands, 0);
});

test('C7 (T-58) hostile and broken files are all refused with a code, none throws, and the big ones are refused before they are decoded', async () => {
  const good = await jpeg(SIG);
  const goodPng = await pngPhoto(SIG);
  const sample = async (fmt: 'gif' | 'webp') => sharp(await photoRaw({ ...SIG, w: 600, h: 400, marks: [{ x: 50, y: 60, scale: 0.5 }] }), { raw: { width: 600, height: 400, channels: 3 } })[fmt]().toBuffer();
  const pdf = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
  const heic = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic'), Buffer.alloc(40)]);
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100"/></svg>');
  const cases: Array<[string, Buffer, string]> = [
    ['0 bytes', Buffer.alloc(0), 'EMPTY_FILE'],
    ['SVG', svg, 'UNSUPPORTED_TYPE'], ['GIF', await sample('gif'), 'UNSUPPORTED_TYPE'], ['WebP', await sample('webp'), 'UNSUPPORTED_TYPE'],
    ['HEIC', heic, 'UNSUPPORTED_TYPE'], ['PDF', pdf, 'UNSUPPORTED_TYPE'],
    ['PDF with a .png name (the name is never read)', pdf, 'UNSUPPORTED_TYPE'],
    ['plain text', Buffer.from('hello'), 'UNSUPPORTED_TYPE'],
    ['PNG polyglot (a PDF after IEND)', Buffer.concat([goodPng, pdf]), 'TRAILING_DATA'],
    ['PNG with trailing zeros', Buffer.concat([goodPng, Buffer.alloc(16)]), 'TRAILING_DATA'],
    ['JPEG polyglot (a PDF after the end)', Buffer.concat([good, pdf]), 'TRAILING_DATA'],
    ['JPEG polyglot (a zip after the end)', Buffer.concat([good, Buffer.from('PK\x03\x04'), Buffer.alloc(30)]), 'TRAILING_DATA'],
    ['JPEG polyglot (a web page after the end)', Buffer.concat([good, Buffer.from('<html><script>alert(1)</script></html>')]), 'TRAILING_DATA'],
    ['truncated PNG', goodPng.subarray(0, Math.floor(goodPng.length * 0.6)), 'CORRUPT_IMAGE'],
    ['truncated JPEG', good.subarray(0, Math.floor(good.length * 0.6)), 'CORRUPT_IMAGE'],
    ['PNG magic and nothing else', PNGMAGIC(), 'CORRUPT_IMAGE'],
    ['JPEG magic and nothing else', Buffer.from([0xff, 0xd8, 0xff]), 'CORRUPT_IMAGE'],
    ['PNG header with garbage inside', Buffer.concat([PNGMAGIC(), randomBytes(200)]), 'CORRUPT_IMAGE'],
  ];
  for (const [name, bytes, code] of cases) {
    let r: CleanResult;
    try { r = await cleanSignature(bytes); } catch (e) { assert.fail(`${name} threw ${(e as Error).message}`); }
    assert.equal(r.ok, false, name);
    assert.equal((r as CleanFail).code, code, name);
  }
  // an image that is valid but cut inside its pixel data (the chunk list is intact, the pixels are not)
  const trunc = Buffer.from(goodPng); trunc.fill(0, Math.floor(trunc.length / 2), trunc.length - 20);
  const rt = await cleanSignature(trunc);
  assert.equal(rt.ok, false);
  assert.equal((rt as CleanFail).code, 'CORRUPT_IMAGE', 'pixel data that cannot be read must not be cleaned from half a picture');
});
function PNGMAGIC() { return Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]); }

test('C8 (T-58) over 5 MB and over 25 megapixels are refused; exactly 25 megapixels is not refused for its size', async () => {
  const noise = randomBytes(1700 * 1700 * 3);
  const heavy = await sharp(noise, { raw: { width: 1700, height: 1700, channels: 3 } }).png({ compressionLevel: 1 }).toBuffer();
  assert.ok(heavy.length > 5 * 1024 * 1024, `fixture is ${heavy.length} bytes`);
  bad(await cleanSignature(heavy), 'FILE_TOO_LARGE');
  assert.equal(checkBytes(Buffer.alloc(5 * 1024 * 1024 + 1)), 'FILE_TOO_LARGE');
  assert.notEqual(checkBytes(Buffer.alloc(5 * 1024 * 1024)), 'FILE_TOO_LARGE');                    // exactly 5 MB passes the size rule (and then fails as "not an image")
  const white = (w: number, h: number) => sharp({ create: { width: w, height: h, channels: 3, background: '#ffffff' } }).png({ compressionLevel: 9 }).toBuffer();
  const over = await white(5001, 5000);
  assert.ok(over.length < 5 * 1024 * 1024, `fixture is ${over.length} bytes`);
  bad(await cleanSignature(over), 'IMAGE_TOO_LARGE');
  const exact = await cleanSignature(await white(5000, 5000));
  assert.equal(exact.ok, false);
  assert.notEqual((exact as CleanFail).code, 'IMAGE_TOO_LARGE');                                   // 25,000,000 is allowed; this blank page is refused as BLANK
  assert.equal((exact as CleanFail).code, 'BLANK');
});

test('C9 random damage to a good PNG and a good JPEG never throws and never returns an unclean file', async () => {
  const sources = [await pngPhoto({ ...SIG, w: 900, h: 600, marks: [{ x: 150, y: 180, scale: 0.6 }], sw: 5, seed: 2 }), await jpeg({ ...SIG, w: 900, h: 600, marks: [{ x: 150, y: 180, scale: 0.6 }], sw: 5, seed: 2 })];
  const r = rng(99);
  let accepted = 0; let refused = 0;
  for (const src of sources) {
    for (let k = 0; k < 40; k++) {
      const b = Buffer.from(src);
      const flips = 1 + Math.floor(r() * 6);
      for (let f = 0; f < flips; f++) b[Math.floor(r() * b.length)] = Math.floor(r() * 256);
      let res: CleanResult;
      try { res = await cleanSignature(b, { minWidthPx: 60, minHeightPx: 20 }); } catch (e) { assert.fail(`threw on damaged input: ${(e as Error).message}`); }
      if (res.ok) {
        accepted++;
        assert.deepEqual([...new Set(pngChunks(res.png))].sort(), ['IDAT', 'IEND', 'IHDR']);
        assert.ok(res.width <= 900 && res.width > 0 && res.height > 0);
      } else refused++;
    }
  }
  assert.equal(accepted + refused, 80);
});

test('C10 (T-66) a finger drawing (black strokes on a transparent canvas) passes the same checks; an empty canvas and a tiny scribble do not', async () => {
  const strokesOnly = async (w: number, h: number, m: Mark, sw: number) => sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">${strokeSvg(m, '#000', sw)}</svg>`)).png().toBuffer();
  const look: Look = { w: 900, h: 400, marks: [{ x: 20, y: 20, scale: 0.85 }], sw: 5 };
  const input = await strokesOnly(900, 400, look.marks[0], 5);
  const res = ok(await cleanSignature(input));
  record('finger drawing 900 x 400', res);
  assert.equal(res.measures.mode, 'drawn');
  const out = await alphaOf(res.png);
  let notBlack = 0; for (let i = 0; i < out.w * out.h; i++) if (out.rgba[i * 4] + out.rgba[i * 4 + 1] + out.rgba[i * 4 + 2] !== 0) notBlack++;
  assert.equal(notBlack, 0);
  assert.ok((await overlap(res, await truth(look))) > 0.7);
  // the same drawing as a photo-style PNG on white is treated as a photo, not as a drawing
  const flat = await sharp(input).flatten({ background: '#ffffff' }).png().toBuffer();
  assert.equal(ok(await cleanSignature(flat)).measures.mode, 'photo');
  // empty canvas
  const empty = await sharp({ create: { width: 900, height: 400, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer();
  record('empty drawing canvas', await cleanSignature(empty));
  bad(await cleanSignature(empty), 'BLANK');
  // a tiny scribble
  const tiny = await strokesOnly(900, 400, { x: 400, y: 150, scale: 0.15 }, 2);
  record('tiny scribble', await cleanSignature(tiny));
  bad(await cleanSignature(tiny), 'TOO_SMALL');
  // a drawing is still checked for being one mark
  const two = await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1400" height="800">${strokeSvg({ x: 20, y: 20, scale: 0.7 }, '#000', 5)}${strokeSvg({ x: 600, y: 450, scale: 0.7 }, '#000', 5)}</svg>`)).png().toBuffer();
  bad(await cleanSignature(two), 'MULTIPLE_MARKS');
});

test('C11 dust specks are removed and do not stretch the crop; the dot of the signature (a full stop) is kept', async () => {
  const clean = ok(await cleanSignature(await jpeg({ ...SIG, seed: 21 })));
  const dusty = ok(await cleanSignature(await jpeg({ ...SIG, seed: 21, specks: 60 })));
  record('60 dust specks', dusty);
  assert.ok(Math.abs(clean.width - dusty.width) <= 4 && Math.abs(clean.height - dusty.height) <= 4, `${clean.width}x${clean.height} against ${dusty.width}x${dusty.height}`);
  // components of solid ink in the result, counted here with a separate small flood fill
  const o = await alphaOf(dusty.png);
  const solid = new Uint8Array(o.w * o.h); for (let i = 0; i < solid.length; i++) solid[i] = o.a[i] > 128 ? 1 : 0;
  const parts = label(solid, o.w, o.h);
  const t = await truth({ ...SIG });
  const ts = new Uint8Array(t.w * t.h); for (let i = 0; i < ts.length; i++) ts[i] = t.a[i] > 128 ? 1 : 0;
  const truthParts = label(ts, t.w, t.h).count;
  assert.equal(truthParts, 3, 'the drawing is the main stroke, the separate underline and the dot');
  assert.equal(parts.count, truthParts, 'the dot must survive and no speck may remain');
});

test('C11b a page with only dust (no signature) is refused, however many specks there are', async () => {
  for (const specks of [3, 30, 300]) {
    const r = await cleanSignature(await jpeg({ ...SIG, marks: [], specks, seed: 61 }));
    record(`dust only, ${specks} specks`, r);
    assert.equal(r.ok, false, `${specks} specks`);
    assert.ok(['BLANK', 'TOO_SMALL', 'MULTIPLE_MARKS'].includes((r as CleanFail).code), (r as CleanFail).code);     // dust is refused; which code depends on how much of it there is
  }
});

test('C12 the work is repeatable and bounded: the same bytes give the same file; a 12-megapixel photo is cleaned in a few seconds', async () => {
  const input = await jpeg({ ...SIG, seed: 31 });
  const a = ok(await cleanSignature(input)); const b = ok(await cleanSignature(input));
  assert.equal(a.sha256, b.sha256);
  assert.ok(a.png.equals(b.png));
  const big: Look = { w: 4000, h: 3000, marks: [{ x: 700, y: 900, scale: 2.6 }], sw: 20, noise: 3, shadow: 0.2, seed: 41 };
  const t0 = Date.now();
  const r = await cleanSignature(await jpeg(big));
  const ms = Date.now() - t0;
  record('12 MP photo 4000 x 3000', r);
  ok(r);
  assert.ok(ms < 8000, `took ${ms} ms`);
  assert.ok((await sharp(r.ok ? r.png : Buffer.alloc(0)).metadata()).width! <= 900);
});

test('C13 the thresholds can be changed without touching the code, and the defaults are the ones in the file header', async () => {
  const tinyLook: Look = { ...SIG, marks: [{ x: 700, y: 600, scale: 0.2 }], sw: 3, seed: 51 };
  const bytes = await jpeg(tinyLook);
  bad(await cleanSignature(bytes), 'TOO_SMALL');
  ok(await cleanSignature(bytes, { minWidthPx: 50, minHeightPx: 15 }));
  assert.deepEqual([DEFAULT_THRESHOLDS.maxBytes, DEFAULT_THRESHOLDS.maxPixels, DEFAULT_THRESHOLDS.maxOutputWidth], [5242880, 25000000, 900]);
});

test('C14 the small numeric helpers are right on cases worked out by hand', () => {
  // three clear piles at 20, 128 and 230: the two cuts fall in the valleys
  const hist = new Float64Array(256); hist[20] = 1000; hist[128] = 300; hist[230] = 200;
  const [t1, t2] = otsu3(hist);
  assert.ok(t1 >= 20 && t1 < 128, String(t1));
  assert.ok(t2 >= 128 && t2 < 230, String(t2));
  const v = new Float32Array([0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9]);
  assert.ok(Math.abs(percentile(v, 0.5) - 0.4) < 0.01);        // the 5th of 10 values
  assert.ok(Math.abs(percentile(v, 1) - 0.9) < 0.01);
  assert.equal(percentile(new Float32Array(0), 0.5), 0);
  // components: two blobs and a diagonal pair that joins (8 neighbours)
  const m = new Uint8Array([1, 1, 0, 0, 0, 0,
                            1, 0, 0, 1, 0, 0,
                            0, 0, 0, 0, 1, 0,
                            0, 0, 0, 0, 0, 0,
                            1, 0, 0, 0, 0, 1]);
  const l = label(m, 6, 5);
  assert.equal(l.count, 4);
  assert.deepEqual(l.area.slice(1).sort(), [1, 1, 3, 2].sort());
  assert.deepEqual([l.minX[1], l.minY[1], l.maxX[1], l.maxY[1]], [0, 0, 1, 1]);
  assert.equal(checkBytes(Buffer.from('GIF89a')), 'UNSUPPORTED_TYPE');
});

after(() => {
  const w = (s: string) => process.stdout.write(s);
  w('\n# Measurements per synthetic fixture (thresholds are NOT frozen; see the file header of signature.ts)\n');
  w('# defaults: faint<' + DEFAULT_THRESHOLDS.faintInkMax + ' blank<' + DEFAULT_THRESHOLDS.blankInkMax + ' sharpness>=' + DEFAULT_THRESHOLDS.minSharpness + '\n');
  const f = (x: number | undefined, d = 3) => (x === undefined ? '-' : x.toFixed(d));
  for (const [name, verdict, m] of table) {
    w(`# ${name.padEnd(46)} ${verdict.padEnd(15)} ink ${f(m.strongestInk)}  sharp ${f(m.sharpness)}  stroke ${f(m.strokeWidth, 1)}  clusters ${m.clusters ?? '-'}  bands ${m.ruledBands ?? '-'}  crop ${m.cropWidth ?? '-'}x${m.cropHeight ?? '-'}\n`);
  }
});
