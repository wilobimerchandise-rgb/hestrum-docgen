// Deno entry point for the Supabase Edge Function "share". Wiring only: every rule lives in handler.ts and deps.ts, which are tested in Node.
// This file itself is NOT run by the test suite (Deno is not part of the test setup); it is deliberately tiny.
//
// Environment (set with `supabase secrets set`):
//   SUPABASE_URL                  provided by the platform
//   SUPABASE_SERVICE_ROLE_KEY     provided by the platform
//   SHARE_ALLOWED_ORIGIN          the customer page address, e.g. https://app.example.com
//   SHARE_CLIENT_PEPPER           a random secret of at least 32 characters
//   SHARE_BUCKET                  the storage bucket that holds the PDFs
//   SHARE_CLIENT_IP_HEADER        optional, default cf-connecting-ip
//   SHARE_TRUSTED_PROXY_HOPS      optional, default 1
//
// Deploy with JWT checking off, because customers have no account: supabase functions deploy share --no-verify-jwt

import { handle, type ShareConfig } from './handler.ts';
import { createServiceDeps } from './deps.ts';

declare const Deno: { env: { get(name: string): string | undefined }; serve(handler: (req: Request) => Promise<Response> | Response): unknown };

function need(name: string): string {
  const v = Deno.env.get(name);
  if (v === undefined || v === '') throw new Error(`missing setting ${name}`);
  return v;
}

const hops = Number(Deno.env.get('SHARE_TRUSTED_PROXY_HOPS') ?? '1');
if (!Number.isInteger(hops) || hops < 1 || hops > 5) throw new Error('SHARE_TRUSTED_PROXY_HOPS must be 1 to 5');
const pepper = need('SHARE_CLIENT_PEPPER');
if (pepper.length < 32) throw new Error('SHARE_CLIENT_PEPPER must be at least 32 characters');

const config: ShareConfig = {
  allowedOrigin: need('SHARE_ALLOWED_ORIGIN'),
  clientIpHeader: (Deno.env.get('SHARE_CLIENT_IP_HEADER') ?? 'cf-connecting-ip').toLowerCase(),
  trustedProxyHops: hops,
  pepper,
};
const service = createServiceDeps({ supabaseUrl: need('SUPABASE_URL'), serviceRoleKey: need('SUPABASE_SERVICE_ROLE_KEY'), bucket: need('SHARE_BUCKET') });
const logger = {
  info: (event: string, data: Record<string, unknown>) => console.log(JSON.stringify({ level: 'info', event, ...data })),
  error: (event: string, data: Record<string, unknown>) => console.error(JSON.stringify({ level: 'error', event, ...data })),
};

Deno.serve((req) => handle(req, { ...service, logger, config }));
