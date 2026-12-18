// The PDF engine (Playbook 7.3, 7.4): prints the page that template.ts builds, in a locked-down headless Chromium, and reads the result
// back so the worker can verify re-renders by page count and text.
//
// How the browser is locked down:
//  * JavaScript is switched off for the page. The page has no script anyway.
//  * Every network request is refused and reported: the page loads nothing, and if it ever tries, the job fails with NETWORK_BLOCKED.
//  * The Content-Security-Policy in the page itself (no scripts, no network, no frames) is a second, independent lock.
//  * Each document gets its own fresh browser context, closed afterwards, so nothing carries over from one document to the next.
//  * The Chromium sandbox is on by default. Switch it off only inside a container that cannot run it (chromiumSandbox: false).
//
// Inter (regular and bold; Latin, Latin Extended which holds the naira sign, and Vietnamese which holds the Yoruba and Igbo letters Ọ Ẹ Ụ Ị) is
// embedded from the @fontsource/inter package, so the PDF looks the same on every machine and never depends on a font the host happens to have.
// Without the Vietnamese subset those four letters would be drawn in whatever other font the browser found (Playbook 11.11, T-72).
//
// The page count and the text come from the finished PDF itself (pdf.js), not from the HTML, so they describe what was really printed.

import fs from 'node:fs';
import { createRequire } from 'node:module';
import { chromium } from 'playwright';
import type { Browser } from 'playwright';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { renderPage } from './template.ts';
import type { Page, Theme } from './template.ts';
import type { Drawing, Engine } from './worker.ts';

export type EngineOptions = {
  theme: Theme;
  chromiumSandbox?: boolean;                         // default true
  build?: (input: { kind: 'issued' | 'preview'; documentType: string; data: Record<string, unknown> }, theme: Theme) => Page;   // for tests
};

export interface PdfEngine extends Engine { close(): Promise<void> }

const require = createRequire(import.meta.url);

type FontFace = { weight: 400 | 700; file: string; range: string };

let fontCss: string | null = null;
export function interFontCss(): string {
  if (fontCss !== null) return fontCss;
  const dir = require.resolve('@fontsource/inter/package.json').replace(/package\.json$/, '');
  const ranges = JSON.parse(fs.readFileSync(`${dir}unicode.json`, 'utf8')) as Record<string, unknown>;
  const faces: FontFace[] = [];
  for (const subset of ['latin', 'latin-ext', 'vietnamese']) {
    const range = ranges[subset];
    if (typeof range !== 'string' || range === '') throw new Error('FONT_RANGE_MISSING');
    for (const weight of [400, 700] as const) faces.push({ weight, file: `${dir}files/inter-${subset}-${weight}-normal.woff2`, range });
  }
  fontCss = faces.map((f) => `@font-face{font-family:'Inter';font-style:normal;font-weight:${f.weight};`
    + `src:url(data:font/woff2;base64,${fs.readFileSync(f.file).toString('base64')}) format('woff2');unicode-range:${f.range};}`).join('\n');
  return fontCss;
}

export function withFonts(html: string): string {
  const i = html.indexOf('</head>');
  if (i < 0) throw new Error('TEMPLATE_HTML_INVALID');
  return `${html.slice(0, i)}<style>${interFontCss()}</style>${html.slice(i)}`;
}

// What was really printed: the number of pages and the text of each page, in reading order.
export async function readPdf(pdf: Uint8Array): Promise<{ pageCount: number; text: string }> {
  const task = pdfjs.getDocument({ data: new Uint8Array(pdf), useSystemFonts: false, enableXfa: false, verbosity: 0 });
  const doc = await task.promise;
  try {
    const pages: string[] = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const content = await page.getTextContent();
      pages.push(content.items.map((it) => ('str' in it ? it.str : '')).join(' '));
      page.cleanup();
    }
    return { pageCount: doc.numPages, text: pages.join('\n') };
  } finally {
    await task.destroy();
  }
}

export const launchOptions = (opts: Pick<EngineOptions, 'chromiumSandbox'>) => ({ chromiumSandbox: opts.chromiumSandbox ?? true });

export function createPdfEngine(opts: EngineOptions): PdfEngine {
  const build = opts.build ?? renderPage;
  let browser: Promise<Browser> | null = null;

  const launch = (): Promise<Browser> => {
    if (browser === null) {
      const started = chromium.launch(launchOptions(opts));
      browser = started;
      started.then((b) => { b.on('disconnected', () => { if (browser === started) browser = null; }); }, () => { if (browser === started) browser = null; });
    }
    return browser;
  };

  async function draw(input: { kind: 'issued' | 'preview'; documentType: string; data: Record<string, unknown> }, signal: AbortSignal): Promise<Drawing> {
    if (signal.aborted) throw new Error('DRAW_ABORTED');
    const page = build(input, opts.theme);                      // refuses bad data before a browser is ever started
    const b = await launch();
    const context = await b.newContext({ javaScriptEnabled: false, acceptDownloads: false, serviceWorkers: 'block' });
    let blocked: string | null = null;
    const onAbort = () => { void context.close().catch(() => undefined); };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      await context.route('**/*', async (route) => {
        if (blocked === null) blocked = route.request().url().slice(0, 60);
        await route.abort('blockedbyclient');
      });
      const tab = await context.newPage();
      await tab.setContent(withFonts(page.html), { waitUntil: 'load' });
      const bytes = await tab.pdf({
        printBackground: true, displayHeaderFooter: true, preferCSSPageSize: true,
        headerTemplate: '<div></div>', footerTemplate: page.footer,
      });
      if (signal.aborted) throw new Error('DRAW_ABORTED');
      if (blocked !== null) throw new Error(`NETWORK_BLOCKED ${blocked}`);
      const pdf = new Uint8Array(bytes);
      const read = await readPdf(pdf);
      return { pdf, pageCount: read.pageCount, text: read.text };
    } catch (e) {
      if (signal.aborted) throw new Error('DRAW_ABORTED');
      if (blocked !== null) throw new Error(`NETWORK_BLOCKED ${blocked}`);
      throw e;
    } finally {
      signal.removeEventListener('abort', onAbort);
      await context.close().catch(() => undefined);
    }
  }

  async function close(): Promise<void> {
    const current = browser;
    browser = null;
    if (current !== null) await (await current.catch(() => null))?.close().catch(() => undefined);
  }

  return { draw, close };
}
