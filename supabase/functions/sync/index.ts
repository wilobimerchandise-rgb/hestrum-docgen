// Deno entry point for the Supabase Edge Function "sync". Wiring only: every rule lives in handler.ts, crypto.ts and deps.ts, which are tested in Node.
// This file itself is NOT run by the test suite (Deno is not part of the test setup); it is deliberately tiny.
//
// Environment (set with `supabase secrets set`):
//   SYNC_DB_URL            connection string for the `sync_service` database role (see README: that role is created without login; the Owner of the
//                          project gives it a password). It is NOT the service key. Use the pooled connection string.
//   LEASE_SIGNING_KEY      the lease private key, base64 PKCS#8 (make it with `node scripts/make-lease-key.mjs`)
//   LEASE_KEY_ID           the key's id, put in every lease so a new key can be rolled out
//   SYNC_ALLOWED_ORIGIN    the address the staff app is served from, e.g. https://app.example.com
//
// Deploy with the platform's sign-in check OFF, because an offline phone has no live session; the device signature is the proof of identity:
//   supabase functions deploy sync --no-verify-jwt

import pg from 'npm:pg@8.16.3';
import { handle } from './handler.ts';
import { createSyncDb } from './deps.ts';
import { createLeaseSigner } from './crypto.ts';

declare const Deno: { env: { get(name: string): string | undefined }; serve(handler: (req: Request) => Promise<Response> | Response): unknown };

function need(name: string): string {
  const v = Deno.env.get(name);
  if (v === undefined || v === '') throw new Error(`missing setting ${name}`);
  return v;
}

const pool = new pg.Pool({ connectionString: need('SYNC_DB_URL'), max: 3, idleTimeoutMillis: 10000, connectionTimeoutMillis: 8000, statement_timeout: 10000 });
const lease = await createLeaseSigner(need('LEASE_SIGNING_KEY'), need('LEASE_KEY_ID'));
const config = { allowedOrigin: need('SYNC_ALLOWED_ORIGIN'), windowSeconds: 300 };
const logger = {
  info: (event: string, data: Record<string, unknown>) => console.log(JSON.stringify({ level: 'info', event, ...data })),
  error: (event: string, data: Record<string, unknown>) => console.error(JSON.stringify({ level: 'error', event, ...data })),
};

Deno.serve((req) => handle(req, { db: createSyncDb(pool), lease, now: () => Date.now(), logger, config }));
