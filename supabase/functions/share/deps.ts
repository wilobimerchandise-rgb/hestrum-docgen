// The real services behind the staff PDF link function. The database is called with the CALLER'S sign-in token (so the database's own rules decide),
// and the file is signed with the service key, which only this server-side function holds. Signing is the same code the share function uses.
//
// NOT VERIFIED against a hosted project: (1) the exact error body PostgREST returns for a raised exception (the code reads {"code","message"}, which is
// the documented shape, and treats anything else as a generic failure); (2) that a function may import code from a sibling function folder when deployed
// (the Supabase documentation recommends a _shared folder). If the deploy refuses the import, copy ../share/deps.ts into a _shared folder.

import type { RpcName, RpcResult, PdfLinkDeps } from './handler.ts';
import { createServiceDeps } from '../share/deps.ts';

export type UserRpcConfig = { supabaseUrl: string; anonKey: string; fetch?: typeof fetch; timeoutMs?: number };
export type SignConfig = { supabaseUrl: string; serviceRoleKey: string; bucket: string; fetch?: typeof fetch; timeoutMs?: number };

const RPC_NAMES: ReadonlySet<string> = new Set(['document_pdf_path', 'preview_storage_path']);

function origin(url: string): string {
  const u = new URL(url);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost'))) throw new Error('SUPABASE_URL must be https');
  return u.origin;
}

export function createUserRpc(c: UserRpcConfig): PdfLinkDeps['rpc'] {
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

export function createSigner(c: SignConfig): PdfLinkDeps['signPdf'] {
  return createServiceDeps({ supabaseUrl: c.supabaseUrl, serviceRoleKey: c.serviceRoleKey, bucket: c.bucket, fetch: c.fetch, timeoutMs: c.timeoutMs }).signPdf;
}
