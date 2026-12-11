// The staff PDF link function (Playbook 7.4 draft preview, 7.x "Download PDF", 9.x "view and download PDFs work in every mode", 10.5).
// A signed-in staff member asks for a link to one PDF; this function hands back a signed link that lives 10 minutes at most.
//
//  * Who may have which file is decided by the database, not here. The database is asked AS THE CALLER (with the caller's own sign-in token),
//    so the same rules the app uses apply: active account, own documents or view-all, own previews or Owner. Only after the database says yes does
//    this function use the service key, and then only to sign that one path.
//  * A person without rights and a document that does not exist get the same answer.
//  * A preview link never outlives the preview: its life is cut to the time the preview has left.
//  * The sign-in token, the file path and the document id are never written to a log.
//
// Web-standard APIs only, so it runs unchanged in Deno (Supabase Edge Functions) and Node. The database call and the signing call are passed in.

export type PdfLinkConfig = { allowedOrigin: string };
export type RpcName = 'document_pdf_path' | 'preview_storage_path';
export type RpcResult = { ok: true; data: unknown } | { ok: false; status: number; code: string | null; message: string | null };

export interface PdfLinkDeps {
  rpc(fn: RpcName, args: Record<string, unknown>, bearer: string): Promise<RpcResult>;
  signPdf(storagePath: string, ttlSeconds: number): Promise<string>;
  now(): number;
  logger: { info(event: string, data: Record<string, unknown>): void; error(event: string, data: Record<string, unknown>): void };
  config: PdfLinkConfig;
}

export const MAX_SIGNED_URL_SECONDS = 600;
export const MIN_SIGNED_URL_SECONDS = 5;
export const MAX_BODY_BYTES = 512;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const DOC_PATH = new RegExp(`^pdf/(${UUID})/[A-Za-z0-9._-]{1,100}\\.pdf$`);
const PREVIEW_PATH = new RegExp(`^preview/${UUID}/[A-Za-z0-9._-]{1,100}\\.pdf$`);
const UUID_RE = new RegExp(`^${UUID}$`, 'i');
const JWT = /^[A-Za-z0-9_-]{1,2048}\.[A-Za-z0-9_-]{1,2048}\.[A-Za-z0-9_-]{0,2048}$/;
const FILENAME = /^[A-Za-z0-9._-]{1,60}$/;

const noDots = (path: string): boolean => !path.split('/').some((part) => part === '.' || part === '..' || part.startsWith('.'));
export const safeDocumentPath = (path: string, documentId: string): boolean => { const m = DOC_PATH.exec(path); return m !== null && m[1] === documentId && noDots(path); };
export const safePreviewPath = (path: string): boolean => PREVIEW_PATH.test(path) && noDots(path);

function headers(config: PdfLinkConfig, req: Request): Headers {
  const h = new Headers({
    'Cache-Control': 'no-store, max-age=0',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex, nofollow',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    'Content-Type': 'application/json; charset=utf-8',
    Vary: 'Origin',
  });
  if (req.headers.get('origin') === config.allowedOrigin) h.set('Access-Control-Allow-Origin', config.allowedOrigin);
  return h;
}
const json = (config: PdfLinkConfig, req: Request, status: number, body: unknown, extra: Record<string, string> = {}): Response => {
  const h = headers(config, req);
  for (const [k, v] of Object.entries(extra)) h.set(k, v);
  return new Response(JSON.stringify(body), { status, headers: h });
};

// Error text from a service can contain anything, including the caller's sign-in token or an id. Both shapes are removed before anything is logged.
const safeError = (e: unknown): string => (e instanceof Error ? e.message : 'unknown').replace(/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, '[token]').replace(/[0-9a-fA-F-]{16,}/g, '[id]').slice(0, 120);

type Wanted = { kind: 'document'; documentId: string } | { kind: 'preview'; jobId: number };

async function readWanted(req: Request): Promise<Wanted | null> {
  if (!/^application\/json\b/i.test(req.headers.get('content-type') ?? '')) return null;
  const length = Number(req.headers.get('content-length') ?? '0');
  if (Number.isFinite(length) && length > MAX_BODY_BYTES) return null;
  let text: string;
  try { text = await req.text(); } catch { return null; }
  if (text.length > MAX_BODY_BYTES) return null;
  let body: unknown;
  try { body = JSON.parse(text); } catch { return null; }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  if (b.kind === 'document' && typeof b.document_id === 'string' && UUID_RE.test(b.document_id)) return { kind: 'document', documentId: b.document_id.toLowerCase() };
  if (b.kind === 'preview' && typeof b.job_id === 'number' && Number.isSafeInteger(b.job_id) && b.job_id >= 1) return { kind: 'preview', jobId: b.job_id };
  return null;
}

export async function handle(req: Request, deps: PdfLinkDeps): Promise<Response> {
  const { config, logger } = deps;
  if (req.method === 'OPTIONS') {
    const h = headers(config, req);
    h.delete('Content-Type');
    if (req.headers.get('origin') === config.allowedOrigin) {
      h.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
      h.set('Access-Control-Allow-Headers', 'Content-Type, Authorization, apikey');
      h.set('Access-Control-Max-Age', '600');
    }
    return new Response(null, { status: 204, headers: h });
  }
  if (req.method !== 'POST') return json(config, req, 405, { error: 'method_not_allowed' }, { Allow: 'POST, OPTIONS' });

  const auth = /^Bearer (\S+)$/.exec(req.headers.get('authorization') ?? '');
  if (auth === null || !JWT.test(auth[1]!)) return json(config, req, 401, { error: 'sign_in_required' });
  const bearer = auth[1]!;
  const wanted = await readWanted(req);
  if (wanted === null) return json(config, req, 400, { error: 'bad_request' });

  const fn: RpcName = wanted.kind === 'document' ? 'document_pdf_path' : 'preview_storage_path';
  const args = wanted.kind === 'document' ? { p_document_id: wanted.documentId } : { p_job_id: wanted.jobId };
  let answer: RpcResult;
  try { answer = await deps.rpc(fn, args, bearer); } catch (e) {
    logger.error('pdf_link_rpc_failed', { kind: wanted.kind, error: safeError(e) });
    return json(config, req, 502, { error: 'try_again' });
  }

  if (!answer.ok) {
    const text = `${answer.code ?? ''} ${answer.message ?? ''}`;
    if (answer.status === 401 || /^PGRST30[0-9]$/.test(answer.code ?? '')) { logger.info('pdf_link_refused', { kind: wanted.kind, why: 'sign_in' }); return json(config, req, 401, { error: 'sign_in_required' }); }
    if (answer.code === '42501' || /CAPABILITY_DENIED|permission denied/i.test(text)) { logger.info('pdf_link_refused', { kind: wanted.kind, why: 'not_allowed' }); return json(config, req, 403, { error: 'not_allowed' }); }
    if (/DOCUMENT_NOT_FOUND|PREVIEW_NOT_FOUND/.test(text)) { logger.info('pdf_link_refused', { kind: wanted.kind, why: 'not_found' }); return json(config, req, 404, { error: 'not_found' }); }
    if (/PDF_NOT_READY|PREVIEW_NOT_READY/.test(text)) { logger.info('pdf_link_refused', { kind: wanted.kind, why: 'not_ready' }); return json(config, req, 409, { error: 'not_ready' }); }
    logger.error('pdf_link_rpc_status', { kind: wanted.kind, status: answer.status, code: answer.code });
    return json(config, req, 502, { error: 'try_again' });
  }

  const d = answer.data;
  if (typeof d !== 'object' || d === null || Array.isArray(d)) { logger.error('pdf_link_answer_invalid', { kind: wanted.kind }); return json(config, req, 502, { error: 'try_again' }); }
  const row = d as Record<string, unknown>;
  const path = row.storage_path;
  let ttl = MAX_SIGNED_URL_SECONDS;
  let filename = 'draft-preview.pdf';
  if (wanted.kind === 'document') {
    if (typeof path !== 'string' || !safeDocumentPath(path, wanted.documentId)) { logger.error('pdf_link_path_invalid', { kind: wanted.kind }); return json(config, req, 502, { error: 'try_again' }); }
    filename = typeof row.number === 'string' && FILENAME.test(row.number) ? `${row.number}.pdf` : 'document.pdf';
  } else {
    const ends = typeof row.expires_at === 'string' ? Date.parse(row.expires_at) : NaN;
    if (typeof path !== 'string' || !safePreviewPath(path) || !Number.isFinite(ends)) { logger.error('pdf_link_path_invalid', { kind: wanted.kind }); return json(config, req, 502, { error: 'try_again' }); }
    // The link must not outlive the preview itself.
    ttl = Math.min(MAX_SIGNED_URL_SECONDS, Math.floor((ends - deps.now()) / 1000));
    if (ttl < MIN_SIGNED_URL_SECONDS) { logger.info('pdf_link_refused', { kind: wanted.kind, why: 'expiring' }); return json(config, req, 409, { error: 'not_ready' }); }
  }

  let url: string;
  try { url = await deps.signPdf(path, ttl); } catch (e) {
    logger.error('pdf_link_sign_failed', { kind: wanted.kind, error: safeError(e) });
    return json(config, req, 502, { error: 'try_again' });
  }
  logger.info('pdf_link_issued', { kind: wanted.kind, ttl });
  return json(config, req, 200, { kind: wanted.kind, url, expires_in: ttl, filename });
}
