// The two adapters the signature worker (signature-worker.ts) runs on: the database functions the `render_worker` role may call for signatures
// (migration 0029), and the private file storage on Supabase Storage through its HTTP API.
//
// What they guarantee:
//  * Every database answer is checked before use. A malformed queue throws, so the worker never works from half-understood rows.
//  * Only the file names the worker itself makes are accepted: signature-tmp/<ticket id> to read or remove, signatures/<sha-256>.png to store.
//    Anything else is refused before a request is made.
//  * A temporary upload is read with a size limit. A file declared too large is never downloaded, and a stream that grows past the limit is cut.
//  * A stored signature is never overwritten (x-upsert: false). The name is the hash of the content, so "already exists" means "already stored" and
//    is accepted.
//  * The token and the address never appear in an error message. Every request has a time limit.
import { baseUrl } from './storage.ts';
import type { SqlClient } from './db.ts';
import type { Queue, SignatureStorage, SignatureStore, Ticket } from './signature-worker.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TMP_PATH = /^signature-tmp\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SIG_PATH = /^signatures\/[0-9a-f]{64}\.png$/;
const BUCKET = /^[a-z0-9][a-z0-9._-]{1,62}$/;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

// ---------------------------------------------------------------------------------------------------------------- database
function parseTickets(value: unknown): Ticket[] {
  if (!Array.isArray(value) || value.length > 200) throw new Error('SIGNATURE_QUEUE_INVALID');
  return value.map((row) => {
    if (!isObject(row) || typeof row.ticket_id !== 'string' || !UUID.test(row.ticket_id) || typeof row.upload_path !== 'string') throw new Error('SIGNATURE_QUEUE_INVALID');
    return { ticketId: row.ticket_id, uploadPath: row.upload_path };
  });
}

export function parseQueue(value: unknown): Queue {
  if (!isObject(value)) throw new Error('SIGNATURE_QUEUE_INVALID');
  return { toClean: parseTickets(value.to_clean), toDelete: parseTickets(value.to_delete) };
}

export function pgSignatureStore(client: SqlClient): SignatureStore {
  return {
    async queue() { return parseQueue((await client.query('select signature_worker_queue() as r')).rows[0]?.r); },
    async cleaned(ticketId, sha256, width, height) {
      await client.query('select signature_ticket_cleaned($1::uuid, $2::text, $3::int, $4::int)', [ticketId, sha256, width, height]);
    },
    async rejected(ticketId, code) { await client.query('select signature_ticket_rejected($1::uuid, $2::text)', [ticketId, code]); },
    async tempDeleted(ticketId) { await client.query('select signature_ticket_temp_deleted($1::uuid)', [ticketId]); },
  };
}

// ---------------------------------------------------------------------------------------------------------------- storage
export type SignatureStorageOptions = {
  url: string; token: string; bucket: string; fetch?: typeof fetch;
  readTimeoutMs?: number; writeTimeoutMs?: number;
};

export function supabaseSignatureStorage(opts: SignatureStorageOptions): SignatureStorage {
  const base = baseUrl(opts.url);
  if (opts.token.trim() === '' || /\s/.test(opts.token)) throw new Error('STORAGE_TOKEN_INVALID');
  if (!BUCKET.test(opts.bucket)) throw new Error('STORAGE_BUCKET_INVALID');
  const doFetch = opts.fetch ?? fetch;
  const readMs = opts.readTimeoutMs ?? 30_000;
  const writeMs = opts.writeTimeoutMs ?? 30_000;
  const headers = { Authorization: `Bearer ${opts.token}`, apikey: opts.token };
  const failure = (what: string, e: unknown): Error => new Error(`${what} ${e instanceof Error && e.name === 'TimeoutError' ? 'timeout' : 'network'}`);
  // Supabase answers a missing object with 404, or with 400 and a body that says 404.
  const isNotFound = async (res: Response): Promise<boolean> => {
    if (res.status === 404) { await res.arrayBuffer().catch(() => undefined); return true; }
    if (res.status !== 400) return false;
    const body = await res.json().catch(() => null) as { statusCode?: unknown } | null;
    return String(body?.statusCode ?? '') === '404';
  };

  return {
    async readTemp(path, maxBytes) {
      if (!TMP_PATH.test(path)) throw new Error('STORAGE_PATH_INVALID');
      let res: Response;
      try { res = await doFetch(`${base}/storage/v1/object/${opts.bucket}/${path}`, { method: 'GET', headers, signal: AbortSignal.timeout(readMs) }); }
      catch (e) { throw failure('STORAGE_READ_FAILED', e); }
      if (!res.ok) {
        if (await isNotFound(res)) return { kind: 'missing' };
        await res.arrayBuffer().catch(() => undefined);
        throw new Error(`STORAGE_READ_FAILED status ${res.status}`);
      }
      const declared = Number(res.headers.get('content-length') ?? '');
      if (Number.isFinite(declared) && declared > maxBytes) { await res.body?.cancel().catch(() => undefined); return { kind: 'too_large' }; }
      if (!res.body) return { kind: 'ok', bytes: new Uint8Array(0) };
      const parts: Uint8Array[] = []; let total = 0;
      try {
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.length;
          if (total > maxBytes) { await reader.cancel().catch(() => undefined); return { kind: 'too_large' }; }   // a stream that lies about its length is cut
          parts.push(value);
        }
      } catch (e) { throw failure('STORAGE_READ_FAILED', e); }
      const bytes = new Uint8Array(total); let at = 0;
      for (const p of parts) { bytes.set(p, at); at += p.length; }
      return { kind: 'ok', bytes };
    },

    async putSignature(path, png) {
      if (!SIG_PATH.test(path)) throw new Error('STORAGE_PATH_INVALID');
      if (png.length === 0) throw new Error('STORAGE_UPLOAD_INVALID');
      let res: Response;
      try {
        res = await doFetch(`${base}/storage/v1/object/${opts.bucket}/${path}`, {
          method: 'POST', headers: { ...headers, 'Content-Type': 'image/png', 'x-upsert': 'false', 'Cache-Control': 'private, max-age=0' },
          body: png as unknown as BodyInit, signal: AbortSignal.timeout(writeMs),
        });
      } catch (e) { throw failure('STORAGE_UPLOAD_FAILED', e); }
      if (!res.ok) {
        const body = await res.json().catch(() => null) as { statusCode?: unknown } | null;
        if (res.status === 409 || String(body?.statusCode ?? '') === '409') return;      // the same content is already stored under its hash
        throw new Error(`STORAGE_UPLOAD_FAILED status ${res.status}`);
      }
      let body: unknown;
      try { body = await res.json(); } catch { throw new Error('STORAGE_UPLOAD_FAILED answer'); }
      if ((body as { Key?: unknown } | null)?.Key !== `${opts.bucket}/${path}`) throw new Error('STORAGE_UPLOAD_FAILED answer');
    },

    async removeTemp(path) {
      if (!TMP_PATH.test(path)) throw new Error('STORAGE_PATH_INVALID');
      let res: Response;
      try {
        res = await doFetch(`${base}/storage/v1/object/${opts.bucket}`, {
          method: 'DELETE', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ prefixes: [path] }), signal: AbortSignal.timeout(writeMs),
        });
      } catch (e) { throw failure('STORAGE_REMOVE_FAILED', e); }
      await res.arrayBuffer().catch(() => undefined);
      if (!res.ok) throw new Error(`STORAGE_REMOVE_FAILED status ${res.status}`);
    },
  };
}
