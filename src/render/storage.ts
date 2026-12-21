// File storage for the render worker, on Supabase Storage (private bucket), through its HTTP API.
//
// What it guarantees:
//  * A file is never overwritten: every upload says `x-upsert: false`, and any answer other than a clean success fails the upload.
//    (The worker also puts the job number and attempt in every file name, so a retry never even asks for an existing name.)
//  * Only the file names the worker itself makes are accepted: `pdf/<document id>/<name>.pdf` and `preview/<document id>/<name>.pdf`.
//    Anything else (a dot-dot, a different folder, an odd character) is refused before a request is made.
//  * The token and the address never appear in an error message.
//  * Every request has a time limit.
//
// The bucket must exist and must be private. Which token to use is the Developer's decision: the service key works, and a token that can only
// write to this one bucket is better where the hosted project allows it. That has not been tested here (see the README).

import type { Storage } from './worker.ts';

export type StorageOptions = {
  url: string;                       // the project address, for example https://abcd.supabase.co
  token: string;                     // sent as the bearer token and the api key
  bucket: string;
  fetch?: typeof fetch;              // for tests
  uploadTimeoutMs?: number;
  removeTimeoutMs?: number;
  readTimeoutMs?: number;
};

const PATH = /^(pdf|preview)\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[A-Za-z0-9._-]{1,100}\.pdf$/;
const BUCKET = /^[a-z0-9][a-z0-9._-]{1,62}$/;
const REMOVE_CHUNK = 100;
const SIGNATURE_HASH = /^[0-9a-f]{64}$/;

export function safePath(path: string): boolean {
  return PATH.test(path) && !path.split('/').some((part) => part === '.' || part === '..' || part.startsWith('.'));
}

export function baseUrl(raw: string): string {
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error('STORAGE_URL_INVALID'); }
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
  if (!(u.protocol === 'https:' || (u.protocol === 'http:' && local)) || u.username !== '' || u.password !== '' || u.search !== '' || u.hash !== '') throw new Error('STORAGE_URL_INVALID');
  return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`;
}

export function supabaseStorage(opts: StorageOptions): Storage {
  const base = baseUrl(opts.url);
  if (opts.token.trim() === '' || /[\s]/.test(opts.token)) throw new Error('STORAGE_TOKEN_INVALID');
  if (!BUCKET.test(opts.bucket)) throw new Error('STORAGE_BUCKET_INVALID');
  const doFetch = opts.fetch ?? fetch;
  const uploadMs = opts.uploadTimeoutMs ?? 60_000;
  const removeMs = opts.removeTimeoutMs ?? 30_000;
  const readMs = opts.readTimeoutMs ?? 30_000;
  const headers = { Authorization: `Bearer ${opts.token}`, apikey: opts.token };

  return {
    async getSignature(sha256, maxBytes) {
      if (!SIGNATURE_HASH.test(sha256) || !Number.isInteger(maxBytes) || maxBytes < 1) throw new Error('STORAGE_PATH_INVALID');
      let res: Response;
      try { res = await doFetch(`${base}/storage/v1/object/${opts.bucket}/signatures/${sha256}.png`, { method: 'GET', headers, signal: AbortSignal.timeout(readMs) }); }
      catch (e) { throw new Error(`STORAGE_READ_FAILED ${e instanceof Error && e.name === 'TimeoutError' ? 'timeout' : 'network'}`); }
      if (!res.ok) {
        // Supabase answers a missing object with 404, or with 400 and a body that says 404.
        const missing = res.status === 404 || (res.status === 400 && String(((await res.json().catch(() => null)) as { statusCode?: unknown } | null)?.statusCode ?? '') === '404');
        if (res.status !== 400) await res.arrayBuffer().catch(() => undefined);
        if (missing) return null;
        throw new Error(`STORAGE_READ_FAILED status ${res.status}`);
      }
      const declared = Number(res.headers.get('content-length') ?? '');
      if (Number.isFinite(declared) && declared > maxBytes) { await res.body?.cancel().catch(() => undefined); throw new Error('SIGNATURE_ASSET_TOO_LARGE'); }
      if (!res.body) return new Uint8Array(0);
      const parts: Uint8Array[] = []; let total = 0;
      try {
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.length;
          if (total > maxBytes) { await reader.cancel().catch(() => undefined); throw new Error('SIGNATURE_ASSET_TOO_LARGE'); }
          parts.push(value);
        }
      } catch (e) {
        if (e instanceof Error && e.message === 'SIGNATURE_ASSET_TOO_LARGE') throw e;
        throw new Error('STORAGE_READ_FAILED network');
      }
      const bytes = new Uint8Array(total); let at = 0;
      for (const p of parts) { bytes.set(p, at); at += p.length; }
      return bytes;
    },

    async put(path, bytes, contentType) {
      if (!safePath(path)) throw new Error('STORAGE_PATH_INVALID');
      if (contentType !== 'application/pdf' || bytes.length === 0) throw new Error('STORAGE_UPLOAD_INVALID');
      let res: Response;
      try {
        res = await doFetch(`${base}/storage/v1/object/${opts.bucket}/${path}`, {
          method: 'POST',
          headers: { ...headers, 'Content-Type': contentType, 'x-upsert': 'false', 'Cache-Control': 'private, max-age=0' },
          body: bytes as unknown as BodyInit,
          signal: AbortSignal.timeout(uploadMs),
        });
      } catch (e) {
        throw new Error(`STORAGE_UPLOAD_FAILED ${e instanceof Error && e.name === 'TimeoutError' ? 'timeout' : 'network'}`);
      }
      if (!res.ok) { await res.arrayBuffer().catch(() => undefined); throw new Error(`STORAGE_UPLOAD_FAILED status ${res.status}`); }
      let body: unknown;
      try { body = await res.json(); } catch { throw new Error('STORAGE_UPLOAD_FAILED answer'); }
      const key = (body as { Key?: unknown } | null)?.Key;
      if (typeof key !== 'string' || key !== `${opts.bucket}/${path}`) throw new Error('STORAGE_UPLOAD_FAILED answer');
    },

    async remove(paths) {
      if (!paths.every(safePath)) throw new Error('STORAGE_PATH_INVALID');           // nothing is removed unless every path is one of ours
      for (let i = 0; i < paths.length; i += REMOVE_CHUNK) {
        let res: Response;
        try {
          res = await doFetch(`${base}/storage/v1/object/${opts.bucket}`, {
            method: 'DELETE',
            headers: { ...headers, 'Content-Type': 'application/json' },
            body: JSON.stringify({ prefixes: paths.slice(i, i + REMOVE_CHUNK) }),
            signal: AbortSignal.timeout(removeMs),
          });
        } catch (e) {
          throw new Error(`STORAGE_REMOVE_FAILED ${e instanceof Error && e.name === 'TimeoutError' ? 'timeout' : 'network'}`);
        }
        await res.arrayBuffer().catch(() => undefined);
        if (!res.ok) throw new Error(`STORAGE_REMOVE_FAILED status ${res.status}`);
      }
    },
  };
}
