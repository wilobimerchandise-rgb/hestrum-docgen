// The program that runs the signature cleaning worker once and exits. Run it from any scheduler every minute:  node src/render/signature-main.ts
// (a signature upload is waiting for it, so the Owner sees the result within about a minute; a tighter schedule makes it faster.)
//
// Settings come from environment variables only. A problem with a setting names the variable and never prints its value.
//   RENDER_DATABASE_URL      postgres:// address, logged in AS the render_worker role (never the service key or the postgres user)
//   SUPABASE_URL             the project address, https://<project>.supabase.co
//   STORAGE_TOKEN            the token used to read and write the private bucket
//   STORAGE_BUCKET           the name of the private bucket (signature uploads and cleaned signatures are never public)
//   SIGNATURE_DEADLINE_MS    optional, 10000 to 600000, default 120000: the whole run is stopped after this long
//
// Exit codes: 0 all good; 1 the run finished but a ticket could not be handled (see the logs); 2 wrong settings, cannot connect, or the connection is
// not the render_worker role; 3 the database failed during the run; 4 the run took longer than its deadline.
import { jsonLogger, withDeadline } from './main.ts';
import { pgSignatureStore, supabaseSignatureStorage } from './signature-io.ts';
import { runSignatures } from './signature-worker.ts';
import type { SignatureRunResult, SignatureStorage } from './signature-worker.ts';
import type { SqlClient } from './db.ts';
import type { Logger } from './worker.ts';

export type SignatureConfig = { databaseUrl: string; supabaseUrl: string; storageToken: string; bucket: string; deadlineMs: number };
type Env = Record<string, string | undefined>;

export function parseSignatureConfig(env: Env): SignatureConfig {
  const bad: string[] = [];
  const get = (name: string): string => { const v = (env[name] ?? '').trim(); if (v === '') bad.push(name); return v; };
  const databaseUrl = get('RENDER_DATABASE_URL');
  if (databaseUrl !== '') { try { const u = new URL(databaseUrl); if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') throw new Error('x'); } catch { bad.push('RENDER_DATABASE_URL'); } }
  const supabaseUrl = get('SUPABASE_URL');
  if (supabaseUrl !== '') { try { supabaseSignatureStorage({ url: supabaseUrl, token: 'x', bucket: 'bucket' }); } catch { bad.push('SUPABASE_URL'); } }
  const storageToken = get('STORAGE_TOKEN');
  if (/\s/.test(storageToken)) bad.push('STORAGE_TOKEN');
  const bucket = get('STORAGE_BUCKET');
  if (bucket !== '') { try { supabaseSignatureStorage({ url: 'https://x.example', token: 'x', bucket }); } catch { bad.push('STORAGE_BUCKET'); } }
  const raw = (env.SIGNATURE_DEADLINE_MS ?? '120000').trim();
  const deadlineMs = /^[0-9]{1,8}$/.test(raw) ? Number(raw) : NaN;
  if (!(deadlineMs >= 10_000 && deadlineMs <= 600_000)) bad.push('SIGNATURE_DEADLINE_MS');
  if (bad.length > 0) throw new Error(`CONFIG_INVALID ${[...new Set(bad)].join(', ')}`);
  return { databaseUrl, supabaseUrl, storageToken, bucket, deadlineMs };
}

export type SignatureRunDeps = { client: SqlClient; storage: SignatureStorage; logger: Logger; deadlineMs: number };

export async function runOnce(deps: SignatureRunDeps): Promise<{ code: 0 | 1 | 2 | 3 | 4; result?: SignatureRunResult }> {
  const { client, storage, logger } = deps;
  try {
    const who = (await client.query('select current_user as u')).rows[0]?.u;
    if (who !== 'render_worker') { logger.error('wrong_role', { role: typeof who === 'string' ? who : null }); return { code: 2 }; }
  } catch {
    logger.error('connect_check_failed', {});
    return { code: 2 };
  }
  const abort = new AbortController();
  try {
    const result = await withDeadline(runSignatures({ store: pgSignatureStore(client), storage, logger, signal: abort.signal }), deps.deadlineMs);
    return { code: result.ok ? 0 : 1, result };
  } catch (e) {
    abort.abort();
    const message = e instanceof Error ? e.message : String(e);
    if (message === 'RUN_DEADLINE') { logger.error('run_deadline', { deadlineMs: deps.deadlineMs }); return { code: 4 }; }
    logger.error('run_failed', { error: message.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').slice(0, 300) });
    return { code: 3 };
  }
}

export async function main(env: Env = process.env): Promise<number> {
  const logger = jsonLogger();
  let config: SignatureConfig;
  try { config = parseSignatureConfig(env); } catch (e) { logger.error('config_invalid', { error: e instanceof Error ? e.message : 'CONFIG_INVALID' }); return 2; }
  const { Client } = await import('pg');
  const client = new Client({ connectionString: config.databaseUrl, application_name: 'docgen-signature-worker', connectionTimeoutMillis: 15_000, query_timeout: 30_000 });
  try {
    client.on('error', () => { logger.error('database_connection_error', {}); });
    try { await client.connect(); } catch { logger.error('connect_failed', {}); return 2; }
    const storage = supabaseSignatureStorage({ url: config.supabaseUrl, token: config.storageToken, bucket: config.bucket });
    const out = await runOnce({ client, storage, logger, deadlineMs: config.deadlineMs });
    if (out.result) logger.info('run_summary', { ...out.result });
    return out.code;
  } finally {
    await client.end().catch(() => undefined);
  }
}

if (import.meta.main) {
  const finish = (code: number): void => { process.exitCode = code; setTimeout(() => process.exit(), 10_000).unref(); };
  main().then(finish, () => { finish(3); });
}
