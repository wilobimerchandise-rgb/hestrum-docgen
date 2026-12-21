// The real services behind the signature upload function. The database is called with the CALLER'S sign-in token (so the database's own rules decide);
// files are signed with the service key, which only this server-side function holds.
//
// NOT VERIFIED against a hosted project: (1) the exact error body PostgREST returns for a raised exception (the code reads {"code","message"}, the
// documented shape, and treats anything else as a generic failure); (2) the exact answer of Storage's "create signed upload URL" call. The code follows
// Supabase's documented shape (POST /storage/v1/object/upload/sign/<bucket>/<path> answers {"url": "/object/upload/sign/<bucket>/<path>?token=..."}) and
// refuses any other answer; (3) that a function may import code from a sibling function folder when deployed (the same note as pdf-link/deps.ts).
// KNOWN LIMIT: Supabase signed upload addresses live 2 hours and cannot be shortened or revoked singly. Defence is the rest of the design: the address
// is for one path, uploads never overwrite (no upsert), the ticket lives 10 minutes, and the worker only ever reads a file for a ticket that is open.

import type { RpcName, RpcResult, UploadDeps } from './handler.ts';
import { createServiceDeps } from '../share/deps.ts';

export type UserRpcConfig = { supabaseUrl: string; anonKey: string; fetch?: typeof fetch; timeoutMs?: number };
export type SignConfig = { supabaseUrl: string; serviceRoleKey: string; bucket: string; fetch?: typeof fetch; timeoutMs?: number };

const RPC_NAMES: ReadonlySet<string> = new Set(['prepare_signature_upload', 'get_signature_ticket']);
const UPLOAD_PATH = /^signature-tmp\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function origin(url: string): string {
  const u = new URL(url);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost'))) throw new Error('SUPABASE_URL must be https');
  return u.origin;
}

export function createUserRpc(c: UserRpcConfig): UploadDeps['rpc'] {
  const base = origin(c.supabaseUrl);
  const f = c.fetch ?? fetch;
  const timeoutMs = c.timeoutMs ?? 8000;
  if (c.anonKey.length < 20) throw new Error('anon key missing');
  return async (fn: RpcName, args: Record<string, unknown>, bearer: string): Promise<RpcResult> => {
    if (!RPC_NAMES.has(fn)) throw new Error('unknown function');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await f(`${base}/rest/v1/rpc/${fn}`, {
        method: 'POST', redirect: 'error', signal: controller.signal, body: JSON.stringify(args),
        headers: { apikey: c.anonKey, Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
      });
      if (res.ok) return { ok: true, data: await res.json() };
      let code: string | null = null; let message: string | null = null;
      try {
        const body = await res.json() as unknown;
        if (typeof body === 'object' && body !== null) {
          const b = body as Record<string, unknown>;
          code = typeof b.code === 'string' ? b.code.slice(0, 20) : null;
          message = typeof b.message === 'string' ? b.message.slice(0, 200) : null;
        }
      } catch { /* an error body that is not JSON is treated as a generic failure */ }
      return { ok: false, status: res.status, code, message };
    } finally { clearTimeout(timer); }
  };
}

export function createSigners(c: SignConfig): Pick<UploadDeps, 'signUpload' | 'signRead'> {
  const root = origin(c.supabaseUrl);
  const f = c.fetch ?? fetch;
  const timeoutMs = c.timeoutMs ?? 8000;
  if (c.serviceRoleKey.length < 20) throw new Error('service role key missing');
  if (!/^[a-z0-9][a-z0-9_-]{1,62}$/.test(c.bucket)) throw new Error('bucket name invalid');
  const read = createServiceDeps({ supabaseUrl: c.supabaseUrl, serviceRoleKey: c.serviceRoleKey, bucket: c.bucket, fetch: c.fetch, timeoutMs: c.timeoutMs }).signPdf;
  return {
    signRead: read,
    async signUpload(storagePath: string): Promise<string> {
      if (!UPLOAD_PATH.test(storagePath)) throw new Error('upload path invalid');
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await f(`${root}/storage/v1/object/upload/sign/${c.bucket}/${storagePath.split('/').map(encodeURIComponent).join('/')}`, {
          method: 'POST', redirect: 'error', signal: controller.signal, body: '{}',
          headers: { apikey: c.serviceRoleKey, Authorization: `Bearer ${c.serviceRoleKey}`, 'Content-Type': 'application/json' },   // no x-upsert: a second upload to the same path is refused
        });
        if (!res.ok) { await res.text().catch(() => ''); throw new Error(`signing failed (${res.status})`); }
        const body = await res.json() as unknown;
        const raw = typeof body === 'object' && body !== null ? (body as Record<string, unknown>).url : undefined;
        if (typeof raw !== 'string' || !raw.startsWith('/object/upload/sign/') || !raw.includes('token=')) throw new Error('signing answer not recognised');
        return new URL(`${root}/storage/v1${raw}`).toString();                 // raw starts with /object/upload/sign/, so the address is always on the project's own origin
      } finally { clearTimeout(timer); }
    },
  };
}
