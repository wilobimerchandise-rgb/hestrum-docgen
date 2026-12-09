// The customer share function (Playbook 7.5 and 10.5). It sits between the customer's phone and the database.
//
// What it does, and why it exists:
//  * It works out the client key from the request itself (a keyed hash of the caller's address), so a caller can no longer pick their own key
//    to get round the rate limit or the "count a view once per 30 minutes" rule. The three database functions it calls are closed to everyone
//    else (migration 0021).
//  * It hands out the PDF only as a signed link that lives 10 minutes or less, and only after the database has accepted the token.
//  * A revoked, expired, unknown or badly formed link all get the same answer, so nothing can be learned by trying links.
//  * A view is counted only when a person's page sends the beacon. Link-preview fetchers, crawlers and scanners get a bare preview (business
//    name and document type only) and are never counted.
//  * The token is never written to a log. Logs carry a short hash prefix of it, and no address.
//  * Every answer says: no store, no referrer, no indexing, no framing, no sniffing.
//
// This file uses only web-standard APIs (Request, Response, URL, crypto.subtle) so it runs unchanged in Deno (Supabase Edge Functions) and Node.
// The database call and the file-signing call are passed in (see deps.ts), so every rule here is tested with fakes.

export type ShareConfig = {
  allowedOrigin: string;        // the one web address of the customer page, for example https://app.example.com
  clientIpHeader: string;       // the header the platform puts the caller's address in, lower case
  trustedProxyHops: number;     // how many proxies you trust to have appended to that header (1: take the last entry)
  pepper: string;               // secret that keys the client hash, at least 32 characters
};

export type RpcName = 'share_preview' | 'resolve_share_link' | 'record_share_view';

export interface ShareDeps {
  rpc(fn: RpcName, args: { p_token: string; p_client_key: string }): Promise<unknown>;
  signPdf(storagePath: string, ttlSeconds: number): Promise<string>;
  logger: { info(event: string, data: Record<string, unknown>): void; error(event: string, data: Record<string, unknown>): void };
  config: ShareConfig;
}

export const MAX_SIGNED_URL_SECONDS = 600;
export const MAX_BODY_BYTES = 2048;
const TOKEN = /^[0-9a-f]{64}$/;
const PDF_PATH = /^pdf\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[A-Za-z0-9._-]{1,100}\.pdf$/;
const DOC_LABEL: Record<string, string> = { quotation: 'Quotation', invoice: 'Invoice', receipt: 'Receipt', credit_note: 'Credit note', waybill: 'Waybill' };

// Programs that fetch links on their own: chat and social previews, search crawlers, link checkers, command line tools. A request with no
// User-Agent at all is treated the same way. The beacon is the real protection; this list only stops the obvious ones from being counted.
const BOT = /bot|crawl|spider|slurp|facebookexternalhit|facebot|whatsapp|slack|telegram|discord|skype|linkedin|pinterest|embedly|preview|fetch|scan|checker|monitor|curl|wget|python|java\/|okhttp|go-http|node-fetch|axios|headless|phantom|lighthouse|google-inspectiontool|apis-google|mediapartners|feedfetcher|applebot|yahoo|baidu|yandex|duckduck/i;
export const looksLikeBot = (userAgent: string | null): boolean => userAgent === null || userAgent.trim() === '' || BOT.test(userAgent);

export function safePdfPath(path: string): boolean {
  return PDF_PATH.test(path) && !path.split('/').some((part) => part === '.' || part === '..' || part.startsWith('.'));
}

const esc = (v: string): string => v.replace(/[&<>"']/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;'));
// Error text from a service can contain anything, including the token. Long hex runs are removed before anything is logged.
const safeError = (e: unknown): string => (e instanceof Error ? e.message : 'unknown').replace(/[0-9a-fA-F]{16,}/g, '[hex]').slice(0, 120);
const hex = (bytes: ArrayBuffer): string => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');

export async function sha256Hex(text: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

async function clientKey(address: string, pepper: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pepper), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(address))).slice(0, 32);
}

// The caller's address: the entry that your own trusted proxy added. With 1 hop that is the last entry; a client that adds its own
// entries to the header in front cannot change it.
export function callerAddress(headers: Headers, config: ShareConfig): string | null {
  const raw = headers.get(config.clientIpHeader);
  if (raw === null) return null;
  const parts = raw.split(',').map((p) => p.trim()).filter((p) => p !== '');
  const entry = parts[parts.length - config.trustedProxyHops];
  if (entry === undefined || entry.length > 64 || !/^[0-9a-fA-F:.]+$/.test(entry)) return null;
  return entry.toLowerCase();
}

function baseHeaders(config: ShareConfig, req: Request, kind: 'json' | 'html'): Headers {
  const h = new Headers({
    'Cache-Control': 'no-store, max-age=0',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex, nofollow',
    'Content-Security-Policy': kind === 'html'
      ? "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
      : "default-src 'none'; frame-ancestors 'none'",
    'Content-Type': kind === 'html' ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8',
    Vary: 'Origin',
  });
  if (req.headers.get('origin') === config.allowedOrigin) h.set('Access-Control-Allow-Origin', config.allowedOrigin);
  return h;
}

const json = (config: ShareConfig, req: Request, status: number, body: unknown, extra: Record<string, string> = {}): Response => {
  const h = baseHeaders(config, req, 'json');
  for (const [k, v] of Object.entries(extra)) h.set(k, v);
  return new Response(JSON.stringify(body), { status, headers: h });
};

const NOT_AVAILABLE = { available: false };

function previewHtml(business: string, type: string): string {
  const title = `${business} - ${DOC_LABEL[type] ?? 'Document'}`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">`
    + `<meta name="robots" content="noindex, nofollow"><meta name="referrer" content="no-referrer"><title>${esc(title)}</title>`
    + `<meta property="og:title" content="${esc(title)}"><meta property="og:description" content="Open this link to view your document.">`
    + `<style>body{font-family:system-ui,sans-serif;margin:2rem;font-size:1rem;line-height:1.5}</style></head><body><h1>${esc(business)}</h1>`
    + `<p>${esc(DOC_LABEL[type] ?? 'Document')}</p><p>Open this link in your browser to view it.</p></body></html>`;
}

function unavailableHtml(config: ShareConfig, req: Request, status: number): Response {
  return new Response('<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex, nofollow"><title>Not available</title></head>'
    + '<body><p>This link is not available.</p></body></html>', { status, headers: baseHeaders(config, req, 'html') });
}

type Outcome = { kind: 'ok'; data: Record<string, unknown> } | { kind: 'unavailable' } | { kind: 'limited' } | { kind: 'bad' };

function classify(answer: unknown): Outcome {
  if (typeof answer !== 'object' || answer === null || Array.isArray(answer)) return { kind: 'bad' };
  const a = answer as Record<string, unknown>;
  if (a.available === true) return { kind: 'ok', data: a };
  if (a.available === false) return a.rate_limited === true ? { kind: 'limited' } : { kind: 'unavailable' };
  return { kind: 'bad' };
}

async function readToken(req: Request): Promise<string | null> {
  const type = req.headers.get('content-type') ?? '';
  if (!/^application\/json\b/i.test(type)) return null;
  const length = Number(req.headers.get('content-length') ?? '0');
  if (Number.isFinite(length) && length > MAX_BODY_BYTES) return null;
  let text: string;
  try { text = await req.text(); } catch { return null; }
  if (text.length > MAX_BODY_BYTES) return null;
  let body: unknown;
  try { body = JSON.parse(text); } catch { return null; }
  const t = typeof body === 'object' && body !== null ? (body as Record<string, unknown>).token : undefined;
  return typeof t === 'string' && TOKEN.test(t) ? t : null;
}

export async function handle(req: Request, deps: ShareDeps): Promise<Response> {
  const { config, logger } = deps;
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, '');

  if (req.method === 'OPTIONS') {
    const h = baseHeaders(config, req, 'json');
    h.delete('Content-Type');
    if (req.headers.get('origin') === config.allowedOrigin) {
      h.set('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
      h.set('Access-Control-Allow-Headers', 'Content-Type');
      h.set('Access-Control-Max-Age', '600');
    }
    return new Response(null, { status: 204, headers: h });
  }

  const route = /\/(resolve|view)$/.exec(path)?.[1] ?? (/\/preview\/[^/]+$/.test(path) ? 'preview' : null);
  if (route === null) return json(config, req, 404, NOT_AVAILABLE);
  if ((route === 'preview' && req.method !== 'GET') || (route !== 'preview' && req.method !== 'POST')) {
    return json(config, req, 405, { error: 'method_not_allowed' }, { Allow: route === 'preview' ? 'GET, OPTIONS' : 'POST, OPTIONS' });
  }

  const token = route === 'preview' ? (/\/preview\/([^/]+)$/.exec(path)?.[1] ?? '') : await readToken(req);
  // A malformed token costs nothing: no database call, the same answer as an unknown link.
  const wellFormed = token !== null && TOKEN.test(token);
  const prefix = wellFormed ? (await sha256Hex(token)).slice(0, 8) : 'malformed';
  const unavailable = () => (route === 'preview' ? unavailableHtml(config, req, 404) : json(config, req, 404, NOT_AVAILABLE));
  if (!wellFormed) { logger.info('share_unavailable', { route, token: prefix }); return unavailable(); }

  const address = callerAddress(req.headers, config);
  if (address === null) { logger.error('share_client_unknown', { route }); return json(config, req, 400, { error: 'bad_request' }); }
  const key = await clientKey(address, config.pepper);
  const bot = looksLikeBot(req.headers.get('user-agent'));

  // Bots and scanners only ever get the bare preview or nothing: no page data, no signed link, never a counted view.
  if (route === 'view' && bot) { logger.info('share_view_ignored', { token: prefix, reason: 'bot' }); return json(config, req, 200, { counted: false }); }
  if (route === 'resolve' && bot) { logger.info('share_resolve_refused', { token: prefix, reason: 'bot' }); return json(config, req, 403, { error: 'not_for_bots' }); }

  let outcome: Outcome;
  try {
    const fn: RpcName = route === 'preview' ? 'share_preview' : route === 'resolve' ? 'resolve_share_link' : 'record_share_view';
    outcome = classify(await deps.rpc(fn, { p_token: token, p_client_key: key }));
  } catch (e) {
    logger.error('share_rpc_failed', { route, token: prefix, error: safeError(e) });
    return json(config, req, 502, { error: 'try_again' });
  }
  if (outcome.kind === 'bad') { logger.error('share_answer_invalid', { route, token: prefix }); return json(config, req, 502, { error: 'try_again' }); }
  if (outcome.kind === 'limited') { logger.info('share_rate_limited', { route, token: prefix }); return json(config, req, 429, { error: 'too_many_requests' }, { 'Retry-After': '60' }); }
  if (outcome.kind === 'unavailable') { logger.info('share_unavailable', { route, token: prefix }); return unavailable(); }
  const d = outcome.data;

  if (route === 'preview') {
    if (typeof d.business_name !== 'string' || typeof d.document_type !== 'string') { logger.error('share_answer_invalid', { route, token: prefix }); return json(config, req, 502, { error: 'try_again' }); }
    logger.info('share_preview', { token: prefix });
    // Business name and document type only. Nothing else from the database answer is ever copied into the page.
    return new Response(previewHtml(d.business_name, d.document_type), { status: 200, headers: baseHeaders(config, req, 'html') });
  }

  if (route === 'view') {
    logger.info('share_view', { token: prefix, counted: d.counted === true });
    return json(config, req, 200, { counted: d.counted === true });
  }

  // resolve: the page data, and the signed PDF link when the document is live and its PDF is ready.
  if (typeof d.document_type !== 'string' || typeof d.status !== 'string' || typeof d.snapshot !== 'object' || d.snapshot === null) {
    logger.error('share_answer_invalid', { route, token: prefix });
    return json(config, req, 502, { error: 'try_again' });
  }
  let pdf: { url: string; expires_in: number } | null = null;
  const dbPdf = d.pdf;
  if (typeof dbPdf === 'object' && dbPdf !== null) {
    const p = dbPdf as Record<string, unknown>;
    const ttl = typeof p.ttl_seconds === 'number' && Number.isInteger(p.ttl_seconds) ? Math.min(p.ttl_seconds, MAX_SIGNED_URL_SECONDS) : MAX_SIGNED_URL_SECONDS;
    if (typeof p.storage_path !== 'string' || !safePdfPath(p.storage_path) || ttl < 1) {
      logger.error('share_pdf_path_invalid', { token: prefix });
      return json(config, req, 502, { error: 'try_again' });
    }
    try {
      pdf = { url: await deps.signPdf(p.storage_path, ttl), expires_in: ttl };
    } catch (e) {
      logger.error('share_sign_failed', { token: prefix, error: safeError(e) });
      return json(config, req, 502, { error: 'try_again' });
    }
  }
  logger.info('share_resolved', { token: prefix, pdf: pdf !== null });
  return json(config, req, 200, {
    available: true, document_type: d.document_type, status: d.status, number: typeof d.number === 'string' ? d.number : null,
    snapshot: d.snapshot, pdf, expires_at: typeof d.expires_at === 'string' ? d.expires_at : null,
  });
}
