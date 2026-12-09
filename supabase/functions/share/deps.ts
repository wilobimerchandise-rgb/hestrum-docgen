// The real services behind the share function: the database call (PostgREST) and the file signing (Storage), both with plain fetch.
// They use the service-role key, which only this server-side function ever holds. Neither function logs or returns the key.
//
// NOT VERIFIED against a hosted project: the exact response shape of the Storage "sign" call. The code below accepts only the shape
// documented in the Supabase Storage API ({"signedURL": "/object/sign/<bucket>/<path>?token=..."}) and refuses anything else, so a
// different shape fails loudly (the customer sees "try again") instead of handing out a wrong link. Check it once against your project.

import type { RpcName, ShareDeps } from './handler.ts';

export type ServiceConfig = {
  supabaseUrl: string;          // https://<project>.supabase.co
  serviceRoleKey: string;
  bucket: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
};

const RPC_NAMES: ReadonlySet<string> = new Set(['share_preview', 'resolve_share_link', 'record_share_view']);

function base(url: string): string {
  const u = new URL(url);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost'))) throw new Error('SUPABASE_URL must be https');
  return u.origin;
}

async function call(f: typeof fetch, url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try { return await f(url, { ...init, signal: controller.signal, redirect: 'error' }); } finally { clearTimeout(timer); }
}

export function createServiceDeps(c: ServiceConfig): Pick<ShareDeps, 'rpc' | 'signPdf'> {
  const origin = base(c.supabaseUrl);
  const f = c.fetch ?? fetch;
  const timeoutMs = c.timeoutMs ?? 8000;
  if (c.serviceRoleKey.length < 20) throw new Error('service role key missing');
  if (!/^[a-z0-9][a-z0-9_-]{1,62}$/.test(c.bucket)) throw new Error('bucket name invalid');
  const auth = { apikey: c.serviceRoleKey, Authorization: `Bearer ${c.serviceRoleKey}`, 'Content-Type': 'application/json' };

  return {
    async rpc(fn: RpcName, args: { p_token: string; p_client_key: string }): Promise<unknown> {
      if (!RPC_NAMES.has(fn)) throw new Error('unknown function');
      const res = await call(f, `${origin}/rest/v1/rpc/${fn}`, { method: 'POST', headers: auth, body: JSON.stringify(args) }, timeoutMs);
      if (!res.ok) { await res.text().catch(() => ''); throw new Error(`database call failed (${res.status})`); }
      return await res.json();
    },

    async signPdf(storagePath: string, ttlSeconds: number): Promise<string> {
      const encoded = storagePath.split('/').map(encodeURIComponent).join('/');
      const res = await call(f, `${origin}/storage/v1/object/sign/${c.bucket}/${encoded}`, { method: 'POST', headers: auth, body: JSON.stringify({ expiresIn: ttlSeconds }) }, timeoutMs);
      if (!res.ok) { await res.text().catch(() => ''); throw new Error(`signing failed (${res.status})`); }
      const body = await res.json() as unknown;
      const raw = typeof body === 'object' && body !== null ? (body as Record<string, unknown>).signedURL : undefined;
      if (typeof raw !== 'string' || !raw.startsWith('/object/sign/') || !raw.includes('token=')) throw new Error('signing answer not recognised');
      // raw starts with /object/sign/, so the link is always on the project's own origin.
      return new URL(`${origin}/storage/v1${raw}`).toString();
    },
  };
}
