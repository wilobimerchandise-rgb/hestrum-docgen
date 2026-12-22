// @ts-check
// The finger drawing pad (Playbook 11.11): black strokes on a transparent canvas, smoothed, with Undo and Clear. It uses pointer events and the canvas has
// touch-action none (set in the stylesheet), so drawing never scrolls the page. It is never the only way to give a signature: Upload is always offered.
// NOT IN MWG - I DON'T KNOW: no Modern Web Guidance guide was verified for signature pads; this follows MDN (Pointer events, Canvas).

export const PAD_WIDTH = 900;           // the backing size; the cleaning worker caps its output at 900 px wide as well
export const PAD_HEIGHT = 300;
const STROKE_PX = 4;

/** @typedef {{ x: number, y: number }} Point */

/** @param {HTMLCanvasElement} canvas */
export function createPad(canvas) {
  canvas.width = PAD_WIDTH; canvas.height = PAD_HEIGHT;
  const ctx = canvas.getContext('2d');
  if (ctx === null) throw new Error('canvas unavailable');
  ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.lineWidth = STROKE_PX; ctx.strokeStyle = '#000000';
  /** @type {Point[][]} */
  let strokes = [];
  /** @type {Point[] | null} */
  let live = null;
  /** @type {number | null} */
  let activePointer = null;
  const stop = new AbortController();
  /** @type {(() => void) | null} */
  let onChange = null;

  /** @param {PointerEvent} e @returns {Point} */
  function at(e) {
    const r = canvas.getBoundingClientRect();
    const w = r.width || 1; const h = r.height || 1;
    return { x: Math.min(PAD_WIDTH, Math.max(0, ((e.clientX - r.left) / w) * PAD_WIDTH)), y: Math.min(PAD_HEIGHT, Math.max(0, ((e.clientY - r.top) / h) * PAD_HEIGHT)) };
  }

  /** @param {Point[]} pts */
  function drawStroke(pts) {
    if (!ctx) return;
    if (pts.length === 1) { ctx.beginPath(); ctx.arc(pts[0].x, pts[0].y, STROKE_PX / 2, 0, Math.PI * 2); ctx.fillStyle = '#000000'; ctx.fill(); return; }
    ctx.beginPath(); ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length - 1; i++) {                                    // smoothing: curve through the midpoints, the points are the control points
      ctx.quadraticCurveTo(pts[i].x, pts[i].y, (pts[i].x + pts[i + 1].x) / 2, (pts[i].y + pts[i + 1].y) / 2);
    }
    const last = pts[pts.length - 1];
    ctx.lineTo(last.x, last.y); ctx.stroke();
  }
  function redraw() {
    if (!ctx) return;
    ctx.clearRect(0, 0, PAD_WIDTH, PAD_HEIGHT);
    for (const s of strokes) drawStroke(s);
    if (live) drawStroke(live);
  }
  function changed() { if (onChange) onChange(); }

  canvas.addEventListener('pointerdown', (e) => {
    if (activePointer !== null || (e.pointerType === 'mouse' && e.button !== 0)) return;
    activePointer = e.pointerId; canvas.setPointerCapture(e.pointerId);
    live = [at(e)]; redraw(); e.preventDefault();
  }, { signal: stop.signal });
  canvas.addEventListener('pointermove', (e) => {
    if (e.pointerId !== activePointer || live === null) return;
    const p = at(e); const last = live[live.length - 1];
    if (Math.abs(p.x - last.x) + Math.abs(p.y - last.y) < 1) return;
    live.push(p); redraw();
  }, { signal: stop.signal });
  /** @param {PointerEvent} e */
  const finish = (e) => {
    if (e.pointerId !== activePointer) return;
    activePointer = null;
    if (live !== null) { strokes.push(live); live = null; }
    redraw(); changed();
  };
  canvas.addEventListener('pointerup', finish, { signal: stop.signal });
  canvas.addEventListener('pointercancel', finish, { signal: stop.signal });

  return {
    /** @param {() => void} fn */
    onChange(fn) { onChange = fn; },
    undo() { if (live === null && strokes.length > 0) { strokes.pop(); redraw(); changed(); } },
    clear() { strokes = []; live = null; activePointer = null; redraw(); changed(); },
    isEmpty: () => strokes.length === 0,
    strokeCount: () => strokes.length,
    /** The drawing as a PNG with a transparent background. @returns {Promise<Blob | null>} */
    toBlob: () => new Promise((resolve) => canvas.toBlob((b) => resolve(b), 'image/png')),
    destroy() { stop.abort(); },
  };
}
