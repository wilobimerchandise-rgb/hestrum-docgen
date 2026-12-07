// The program that runs the render worker once and exits. Run it from any scheduler every minute or so:  node src/render/main.ts
//
// Settings come from environment variables only (never from files in the repository). A problem with a setting names the variable and never
// prints its value.
//
//   RENDER_DATABASE_URL        postgres:// address, logged in AS the render_worker role (never the service key or the postgres user)
//   SUPABASE_URL               the project address, https://<project>.supabase.co
//   STORAGE_TOKEN              the token used to write PDFs to the private bucket
//   STORAGE_BUCKET             the name of the private bucket
//   BRAND_COLOUR               #RRGGBB, the table header fill
//   BRAND_LIGHT_COLOUR         #RRGGBB, the Total row fill
//   CREDIT_TEXT                optional, for example "Prepared with Hestrum DocGen"; leave unset while the credit is off
//   RENDER_CHROMIUM_SANDBOX    optional, "1" (default) or "0" (only inside a container that cannot run the sandbox)
//   RENDER_DEADLINE_MS         optional, 10000 to 3600000, default 600000: the whole run is stopped after this long
//
// Exit codes: 0 all good; 1 the run finished but something could not be recorded or a stored file was left behind (see the logs); 2 wrong settings, cannot connect, or the
// connection is not the render_worker role; 3 the database failed during the run; 4 the run took longer than its deadline.

import { createPdfEngine } from './engine.ts';
import type { PdfEngine } from './engine.ts';
import { supabaseStorage } from './storage.ts';
import { pgStore } from './db.ts';
import type { SqlClient } from './db.ts';
import { run } from './worker.ts';
import type { Logger, RunResult, Storage } from './worker.ts';
import type { Theme } from './template.ts';

export type Config = {
  databaseUrl: string; supabaseUrl: string; storageToken: string; bucket: string;
  theme: Theme; chromiumSandbox: boolean; deadlineMs: number;
};

const HEX = /^#[0-9a-fA-F]{6}$/;
type Env = Record<string, string | undefined>;

export function parseConfig(env: Env): Config {
  const bad: string[] = [];
  const get = (name: string): string => { const v = (env[name] ?? '').trim(); if (v === '') bad.push(name); return v; };

  const databaseUrl = get('RENDER_DATABASE_URL');
  if (databaseUrl !== '') { try { const u = new URL(databaseUrl); if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') throw new Error('x'); } catch { bad.push('RENDER_DATABASE_URL'); } }
  const supabaseUrl = get('SUPABASE_URL');
  if (supabaseUrl !== '') { try { supabaseStorage({ url: supabaseUrl, token: 'x', bucket: 'bucket' }); } catch { bad.push('SUPABASE_URL'); } }
  const storageToken = get('STORAGE_TOKEN');
  if (/\s/.test(storageToken)) bad.push('STORAGE_TOKEN');
  const bucket = get('STORAGE_BUCKET');
  if (bucket !== '') { try { supabaseStorage({ url: 'https://x.example', token: 'x', bucket }); } catch { bad.push('STORAGE_BUCKET'); } }
  const brand = get('BRAND_COLOUR'); if (brand !== '' && !HEX.test(brand)) bad.push('BRAND_COLOUR');
  const brandLight = get('BRAND_LIGHT_COLOUR'); if (brandLight !== '' && !HEX.test(brandLight)) bad.push('BRAND_LIGHT_COLOUR');
  const credit = (env.CREDIT_TEXT ?? '').trim();
  if (credit.length > 120) bad.push('CREDIT_TEXT');
  const sandbox = (env.RENDER_CHROMIUM_SANDBOX ?? '1').trim();
  if (sandbox !== '1' && sandbox !== '0') bad.push('RENDER_CHROMIUM_SANDBOX');
  const deadlineRaw = (env.RENDER_DEADLINE_MS ?? '600000').trim();
  const deadlineMs = /^[0-9]{1,8}$/.test(deadlineRaw) ? Number(deadlineRaw) : NaN;
  if (!(deadlineMs >= 10_000 && deadlineMs <= 3_600_000)) bad.push('RENDER_DEADLINE_MS');

  if (bad.length > 0) throw new Error(`CONFIG_INVALID ${[...new Set(bad)].join(', ')}`);
  return { databaseUrl, supabaseUrl, storageToken, bucket, theme: { brand, brandLight, creditText: credit === '' ? null : credit }, chromiumSandbox: sandbox === '1', deadlineMs };
}

export function jsonLogger(write: (line: string) => void = (l) => { process.stdout.write(`${l}\n`); }, now: () => Date = () => new Date()): Logger {
  const line = (level: string, event: string, data: Record<string, unknown>) => write(JSON.stringify({ ts: now().toISOString(), level, event, ...data }));
  return { info: (event, data) => line('info', event, data), error: (event, data) => line('error', event, data) };
}

export function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('RUN_DEADLINE')), ms); });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

export type RunDeps = { client: SqlClient; engine: PdfEngine; storage: Storage; logger: Logger; deadlineMs: number; maxJobs?: number };

// The program minus its connections: checks the connection is the render_worker role, runs once, and turns the outcome into an exit code.
export async function runOnce(deps: RunDeps): Promise<{ code: 0 | 1 | 2 | 3 | 4; result?: RunResult }> {
  const { client, engine, storage } = deps;
  // A file left behind in storage (stored, but the database refused it and it could not be removed) is not a failed run for the worker, but the
  // scheduler must see it: the exit code becomes 1 and the log line ORPHAN_FILES names the files.
  let orphans = 0;
  const logger: Logger = { info: (e, d) => deps.logger.info(e, d), error: (e, d) => { if (e === 'ORPHAN_FILES') orphans++; deps.logger.error(e, d); } };
  try {
    const who = (await client.query('select current_user as u')).rows[0]?.u;
    if (who !== 'render_worker') { logger.error('wrong_role', { role: typeof who === 'string' ? who : null }); return { code: 2 }; }
  } catch {
    logger.error('connect_check_failed', {});
    return { code: 2 };
  }
  try {
    const result = await withDeadline(run({ store: pgStore(client), engine, storage, logger }, deps.maxJobs === undefined ? {} : { maxJobs: deps.maxJobs }), deps.deadlineMs);
    return { code: result.ok && orphans === 0 ? 0 : 1, result };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (message === 'RUN_DEADLINE') { logger.error('run_deadline', { deadlineMs: deps.deadlineMs }); return { code: 4 }; }
    logger.error('run_failed', { error: message.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').slice(0, 300) });
    return { code: 3 };
  }
}

export async function main(env: Env = process.env): Promise<number> {
  const logger = jsonLogger();
  let config: Config;
  try { config = parseConfig(env); } catch (e) { logger.error('config_invalid', { error: e instanceof Error ? e.message : 'CONFIG_INVALID' }); return 2; }

  const { Client } = await import('pg');
  const client = new Client({ connectionString: config.databaseUrl, application_name: 'docgen-render-worker', connectionTimeoutMillis: 15_000, query_timeout: 30_000 });
  const engine = createPdfEngine({ theme: config.theme, chromiumSandbox: config.chromiumSandbox });
  try {
    client.on('error', () => { logger.error('database_connection_error', {}); });
    try { await client.connect(); } catch { logger.error('connect_failed', {}); return 2; }
    const storage = supabaseStorage({ url: config.supabaseUrl, token: config.storageToken, bucket: config.bucket });
    const out = await runOnce({ client, engine, storage, logger, deadlineMs: config.deadlineMs });
    if (out.result) logger.info('run_summary', { ...out.result, errors: out.result.errors });
    return out.code;
  } finally {
    await engine.close().catch(() => undefined);
    await client.end().catch(() => undefined);
  }
}

if (import.meta.main) {
  // If anything still holds the program open after the work is done (a browser that would not close), end it 10 seconds later.
  const finish = (code: number): void => { process.exitCode = code; setTimeout(() => process.exit(), 10_000).unref(); };
  main().then(finish, () => { finish(3); });
}// The program that runs the render worker once and exits. Run it from any scheduler every minute or so:  node src/render/main.ts
//
// Settings come from environment variables only (never from files in the repository). A problem with a setting names the variable and never
// prints its value.
//
//   RENDER_DATABASE_URL        postgres:// address, logged in AS the render_worker role (never the service key or the postgres user)
//   SUPABASE_URL               the project address, https://<project>.supabase.co
//   STORAGE_TOKEN              the token used to write PDFs to the private bucket
//   STORAGE_BUCKET             the name of the private bucket
//   BRAND_COLOUR               #RRGGBB, the table header fill
//   BRAND_LIGHT_COLOUR         #RRGGBB, the Total row fill
//   CREDIT_TEXT                optional, for example "Prepared with Hestrum DocGen"; leave unset while the credit is off
//   RENDER_CHROMIUM_SANDBOX    optional, "1" (default) or "0" (only inside a container that cannot run the sandbox)
//   RENDER_DEADLINE_MS         optional, 10000 to 3600000, default 600000: the whole run is stopped after this long
//
// Exit codes: 0 all good; 1 the run finished but something could not be recorded or a stored file was left behind (see the logs); 2 wrong settings, cannot connect, or the
// connection is not the render_worker role; 3 the database failed during the run; 4 the run took longer than its deadline.

import { createPdfEngine } from './engine.ts';
import type { PdfEngine } from './engine.ts';
import { supabaseStorage } from './storage.ts';
import { pgStore } from './db.ts';
import type { SqlClient } from './db.ts';
import { run } from './worker.ts';
import type { Logger, RunResult, Storage } from './worker.ts';
import type { Theme } from './template.ts';

export type Config = {
  databaseUrl: string; supabaseUrl: string; storageToken: string; bucket: string;
  theme: Theme; chromiumSandbox: boolean; deadlineMs: number;
};

const HEX = /^#[0-9a-fA-F]{6}$/;
type Env = Record<string, string | undefined>;

export function parseConfig(env: Env): Config {
  const bad: string[] = [];
  const get = (name: string): string => { const v = (env[name] ?? '').trim(); if (v === '') bad.push(name); return v; };

  const databaseUrl = get('RENDER_DATABASE_URL');
  if (databaseUrl !== '') { try { const u = new URL(databaseUrl); if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') throw new Error('x'); } catch { bad.push('RENDER_DATABASE_URL'); } }
  const supabaseUrl = get('SUPABASE_URL');
  if (supabaseUrl !== '') { try { supabaseStorage({ url: supabaseUrl, token: 'x', bucket: 'bucket' }); } catch { bad.push('SUPABASE_URL'); } }
  const storageToken = get('STORAGE_TOKEN');
  if (/\s/.test(storageToken)) bad.push('STORAGE_TOKEN');
  const bucket = get('STORAGE_BUCKET');
  if (bucket !== '') { try { supabaseStorage({ url: 'https://x.example', token: 'x', bucket }); } catch { bad.push('STORAGE_BUCKET'); } }
  const brand = get('BRAND_COLOUR'); if (brand !== '' && !HEX.test(brand)) bad.push('BRAND_COLOUR');
  const brandLight = get('BRAND_LIGHT_COLOUR'); if (brandLight !== '' && !HEX.test(brandLight)) bad.push('BRAND_LIGHT_COLOUR');
  const credit = (env.CREDIT_TEXT ?? '').trim();
  if (credit.length > 120) bad.push('CREDIT_TEXT');
  const sandbox = (env.RENDER_CHROMIUM_SANDBOX ?? '1').trim();
  if (sandbox !== '1' && sandbox !== '0') bad.push('RENDER_CHROMIUM_SANDBOX');
  const deadlineRaw = (env.RENDER_DEADLINE_MS ?? '600000').trim();
  const deadlineMs = /^[0-9]{1,8}$/.test(deadlineRaw) ? Number(deadlineRaw) : NaN;
  if (!(deadlineMs >= 10_000 && deadlineMs <= 3_600_000)) bad.push('RENDER_DEADLINE_MS');

  if (bad.length > 0) throw new Error(`CONFIG_INVALID ${[...new Set(bad)].join(', ')}`);
  return { databaseUrl, supabaseUrl, storageToken, bucket, theme: { brand, brandLight, creditText: credit === '' ? null : credit }, chromiumSandbox: sandbox === '1', deadlineMs };
}

export function jsonLogger(write: (line: string) => void = (l) => { process.stdout.write(`${l}\n`); }, now: () => Date = () => new Date()): Logger {
  const line = (level: string, event: string, data: Record<string, unknown>) => write(JSON.stringify({ ts: now().toISOString(), level, event, ...data }));
  return { info: (event, data) => line('info', event, data), error: (event, data) => line('error', event, data) };
}

export function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('RUN_DEADLINE')), ms); });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

export type RunDeps = { client: SqlClient; engine: PdfEngine; storage: Storage; logger: Logger; deadlineMs: number; maxJobs?: number };

// The program minus its connections: checks the connection is the render_worker role, runs once, and turns the outcome into an exit code.
export async function runOnce(deps: RunDeps): Promise<{ code: 0 | 1 | 2 | 3 | 4; result?: RunResult }> {
  const { client, engine, storage } = deps;
  // A file left behind in storage (stored, but the database refused it and it could not be removed) is not a failed run for the worker, but the
  // scheduler must see it: the exit code becomes 1 and the log line ORPHAN_FILES names the files.
  let orphans = 0;
  const logger: Logger = { info: (e, d) => deps.logger.info(e, d), error: (e, d) => { if (e === 'ORPHAN_FILES') orphans++; deps.logger.error(e, d); } };
  try {
    const who = (await client.query('select current_user as u')).rows[0]?.u;
    if (who !== 'render_worker') { logger.error('wrong_role', { role: typeof who === 'string' ? who : null }); return { code: 2 }; }
  } catch {
    logger.error('connect_check_failed', {});
    return { code: 2 };
  }
  try {
    const result = await withDeadline(run({ store: pgStore(client), engine, storage, logger }, deps.maxJobs === undefined ? {} : { maxJobs: deps.maxJobs }), deps.deadlineMs);
    return { code: result.ok && orphans === 0 ? 0 : 1, result };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (message === 'RUN_DEADLINE') { logger.error('run_deadline', { deadlineMs: deps.deadlineMs }); return { code: 4 }; }
    logger.error('run_failed', { error: message.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').slice(0, 300) });
    return { code: 3 };
  }
}

export async function main(env: Env = process.env): Promise<number> {
  const logger = jsonLogger();
  let config: Config;
  try { config = parseConfig(env); } catch (e) { logger.error('config_invalid', { error: e instanceof Error ? e.message : 'CONFIG_INVALID' }); return 2; }

  const { Client } = await import('pg');
  const client = new Client({ connectionString: config.databaseUrl, application_name: 'docgen-render-worker', connectionTimeoutMillis: 15_000, query_timeout: 30_000 });
  const engine = createPdfEngine({ theme: config.theme, chromiumSandbox: config.chromiumSandbox });
  try {
    client.on('error', () => { logger.error('database_connection_error', {}); });
    try { await client.connect(); } catch { logger.error('connect_failed', {}); return 2; }
    const storage = supabaseStorage({ url: config.supabaseUrl, token: config.storageToken, bucket: config.bucket });
    const out = await runOnce({ client, engine, storage, logger, deadlineMs: config.deadlineMs });
    if (out.result) logger.info('run_summary', { ...out.result, errors: out.result.errors });
    return out.code;
  } finally {
    await engine.close().catch(() => undefined);
    await client.end().catch(() => undefined);
  }
}

if (import.meta.main) {
  // If anything still holds the program open after the work is done (a browser that would not close), end it 10 seconds later.
  const finish = (code: number): void => { process.exitCode = code; setTimeout(() => process.exit(), 10_000).unref(); };
  main().then(finish, () => { finish(3); });
}
