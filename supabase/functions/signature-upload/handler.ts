// The Signature and Stamp upload function (Playbook 11.11, settings rules and cleaning pipeline; delivery step 6, server side).
// A signed-in Owner asks for two things:
//   {action:"start"}                    -> a new upload ticket and the short-lived signed address to send the photo to (the browser uploads straight to storage).
//   {action:"status", ticket_id:"<id>"} -> what the worker did with the file: waiting, cleaned, rejected (with the reason), saved or expired, and, once it is
//                                          cleaned, a short-lived link to the cleaned picture for the preview.
//
//  * Who may do this is decided by the database, not here. The database is asked AS THE CALLER (the caller's own sign-in token), so Owner only, full access
//    and fresh multi-factor are enforced by prepare_signature_upload exactly as for any other call. Only after the database says yes does this function use
//    the service key, and then only to sign the one path the database named.
//  * The browser never names a path or a hash. The paths in the database's answer are checked against strict patterns, used here, and not passed on.
//  * Nothing here stores or logs a token, a path, a ticket id or an image.
//
// Web-standard APIs only, so it runs unchanged in Deno (Supabase Edge Functions) and Node. The database call and the signing calls are passed in.

export type UploadConfig = { allowedOrigin: string };
export type RpcName = 'prepare_signature_upload' | 'get_signature_ticket';
export type RpcResult = { ok: true; data: unknown } | { ok: false; status: number; code: string | null; message: string | null };

export interface UploadDeps {
  rpc(fn: RpcName, args: Record<string, unknown>, bearer: string): Promise<RpcResult>;
  signUpload(storagePath: string): Promise<string>;                       // the address the photo is sent to with PUT
  signRead(storagePath: string, ttlSeconds: number): Promise<string>;     // the address the cleaned picture is read from
  now(): number;
  logger: { info(event: string, data: Record<string, unknown>): void; error(event: string, data: Record<string, unknown>): void };
  config: UploadConfig;
}

export const MAX_BODY_BYTES = 256;
export const PREVIEW_TTL_SECONDS = 300;
export const MIN_TTL_SECONDS = 5;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const UUID_RE = new RegExp(`^${UUID}$`, 'i');
const TMP_PATH = new RegExp(`^signature-tmp/(${UUID})$`);
const SIG_PATH = /^signatures\/[0-9a-f]{64}\.png$/;
const JWT = /^[A-Za-z0-9_-]{1,2048}\.[A-Za-z0-9_-]{1,2048}\.[A-Za-z0-9_-]{0,2048}$/;
const REJECT_CODE = /^[A-Z][A-Z0-9_]{2,39}$/;
const STATES: ReadonlySet<string> = new Set(['waiting', 'cleaned', 'rejected', 'saved', 'expired']);

function headers(config: UploadConfig, req: Request): Headers {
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
const json = (config: UploadConfig, req: Request, status: number, body: unknown, extra: Record<string, string> = {}): Response => {
  const h = headers(config, req);
  for (const [k, v] of Object.entries(extra)) h.set(k, v);
  return new Response(JSON.stringify(body), { status, headers: h });
};
const safeError = (e: unknown): string => (e instanceof Error ? e.message : 'unknown').replace(/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, '[token]').replace(/[0-9a-fA-F-]{16,}/g, '[id]').slice(0, 200);

type Wanted = { action: 'start' } | { action: 'status'; ticketId: string };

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
  const keys = Object.keys(b).sort().join(',');
  if (b.action === 'start' && keys === 'action') return { action: 'start' };
  if (b.action === 'status' && keys === 'action,ticket_id' && typeof b.ticket_id === 'string' && UUID_RE.test(b.ticket_id)) return { action: 'status', ticketId: b.ticket_id.toLowerCase() };
  return null;
}

// How the database's refusals become answers. A refusal always says why in one stable word; none of them carries any data.
function refusal(config: UploadConfig, req: Request, logger: UploadDeps['logger'], action: string, answer: Extract<RpcResult, { ok: false }>): Response {
  const text = `${answer.code ?? ''} ${answer.message ?? ''}`;
  const why = (w: string) => logger.info('signature_upload_refused', { action, why: w });
  if (answer.status === 401 || /^PGRST30[0-9]$/.test(answer.code ?? '')) { why('sign_in'); return json(config, req, 401, { error: 'sign_in_required' }); }
  if (/MFA_REQUIRED/.test(text)) { why('mfa'); return json(config, req, 403, { error: 'fresh_sign_in_required' }); }
  if (/ACCESS_[A-Z]+/.test(text)) { why('access'); return json(config, req, 403, { error: 'changes_not_allowed_now' }); }
  if (answer.code === '42501' || /CAPABILITY_DENIED|permission denied/i.test(text)) { why('not_allowed'); return json(config, req, 403, { error: 'not_allowed' }); }
  if (/TICKET_NOT_FOUND/.test(text)) { why('not_found'); return json(config, req, 404, { error: 'not_found' }); }
  logger.error('signature_upload_rpc_status', { action, status: answer.status, code: answer.code });
  return json(config, req, 502, { error: 'try_again' });
}

export async function handle(req: Request, deps: UploadDeps): Promise<Response> {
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

  const fn: RpcName = wanted.action === 'start' ? 'prepare_signature_upload' : 'get_signature_ticket';
  const args = wanted.action === 'start' ? {} : { p_ticket: wanted.ticketId };
  let answer: RpcResult;
  try { answer = await deps.rpc(fn, args, bearer); } catch (e) {
    logger.error('signature_upload_rpc_failed', { action: wanted.action, error: safeError(e) });
    return json(config, req, 502, { error: 'try_again' });
  }
  if (!answer.ok) return refusal(config, req, logger, wanted.action, answer);
  const d = answer.data;
  if (typeof d !== 'object' || d === null || Array.isArray(d)) { logger.error('signature_upload_answer_invalid', { action: wanted.action }); return json(config, req, 502, { error: 'try_again' }); }
  const row = d as Record<string, unknown>;
  const ends = typeof row.expires_at === 'string' ? Date.parse(row.expires_at) : NaN;
  if (!Number.isFinite(ends)) { logger.error('signature_upload_answer_invalid', { action: wanted.action }); return json(config, req, 502, { error: 'try_again' }); }
  const expiresAt = new Date(ends).toISOString();

  if (wanted.action === 'start') {
    const id = row.ticket_id; const path = row.upload_path;
    const m = typeof path === 'string' ? TMP_PATH.exec(path) : null;
    if (typeof id !== 'string' || !UUID_RE.test(id) || m === null || m[1] !== id.toLowerCase()) {
      logger.error('signature_upload_path_invalid', { action: 'start' }); return json(config, req, 502, { error: 'try_again' });
    }
    let uploadUrl: string;
    try { uploadUrl = await deps.signUpload(path as string); } catch (e) {
      logger.error('signature_upload_sign_failed', { action: 'start', error: safeError(e) });
      return json(config, req, 502, { error: 'try_again' });
    }
    logger.info('signature_upload_started', {});
    return json(config, req, 200, { ticket_id: id.toLowerCase(), upload_url: uploadUrl, expires_at: expiresAt });
  }

  // status
  const state = row.state;
  if (typeof state !== 'string' || !STATES.has(state)) { logger.error('signature_upload_answer_invalid', { action: 'status' }); return json(config, req, 502, { error: 'try_again' }); }
  const rejectCode = row.reject_code === null || row.reject_code === undefined ? null : row.reject_code;
  if (rejectCode !== null && !(typeof rejectCode === 'string' && REJECT_CODE.test(rejectCode))) { logger.error('signature_upload_answer_invalid', { action: 'status' }); return json(config, req, 502, { error: 'try_again' }); }
  const dim = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 1 && v <= 5000 ? v : null);
  let previewUrl: string | null = null;
  if (row.preview_path !== null && row.preview_path !== undefined) {
    const p = row.preview_path;
    if (typeof p !== 'string' || !SIG_PATH.test(p)) { logger.error('signature_upload_path_invalid', { action: 'status' }); return json(config, req, 502, { error: 'try_again' }); }
    // The link must not outlive the ticket.
    const ttl = Math.min(PREVIEW_TTL_SECONDS, Math.floor((ends - deps.now()) / 1000));
    if (ttl >= MIN_TTL_SECONDS) {
      try { previewUrl = await deps.signRead(p, ttl); } catch (e) {
        logger.error('signature_upload_sign_failed', { action: 'status', error: safeError(e) });
        return json(config, req, 502, { error: 'try_again' });
      }
    }
  }
  return json(config, req, 200, { state, reject_code: rejectCode, width: dim(row.width), height: dim(row.height), expires_at: expiresAt, preview_url: previewUrl });
}
