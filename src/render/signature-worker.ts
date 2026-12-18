// The signature cleaning worker's job loop (Playbook 11.11 step 2, with ADR-004: cleaning runs in the worker container, never in the browser).
// It asks the database which upload tickets are waiting, reads each temporary upload, has the cleaning code (signature.ts) make the transparent
// black-ink PNG, stores it under its own hash, and records the result. It never decides whether a signature is good: signature.ts does, and the
// database decides which ticket may become the current signature (the Owner's save).
//
// What it guarantees:
//  * The cleaned file is stored BEFORE the database is told about it, so a recorded hash always has a file behind it.
//  * The stored file name is made here from the real bytes (signatures/<sha-256 of the PNG>.png), never taken from the cleaning code or the database.
//  * A ticket's temporary upload is only ever read from signature-tmp/<that ticket's id>. A queue row that names any other path is skipped and logged.
//  * The original upload is deleted as soon as the ticket is finished (cleaned or refused); anything left behind is swept on the next run.
//    The original is never stored anywhere else (decision D23).
//  * One ticket failing (storage down, a crash in the image code) never stops the others, and never turns into a refusal of the Owner's signature:
//    the ticket stays waiting and is tried again on the next run until its 10 minutes end.
//  * Logs carry ticket ids, reject codes and counts only. Never the image, the path of a stored signature or a token.
import { createHash } from 'node:crypto';
import { cleanSignature } from './signature.ts';
import type { CleanResult } from './signature.ts';
import type { Logger } from './worker.ts';

export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CODE = /^[A-Z][A-Z0-9_]{2,39}$/;

export type Ticket = { ticketId: string; uploadPath: string };
export type Queue = { toClean: Ticket[]; toDelete: Ticket[] };

export interface SignatureStore {
  queue(): Promise<Queue>;
  cleaned(ticketId: string, sha256: string, width: number, height: number): Promise<void>;
  rejected(ticketId: string, code: string): Promise<void>;
  tempDeleted(ticketId: string): Promise<void>;
}

export type TempRead = { kind: 'ok'; bytes: Uint8Array } | { kind: 'missing' } | { kind: 'too_large' };

export interface SignatureStorage {
  readTemp(path: string, maxBytes: number): Promise<TempRead>;
  /** Must not fail when the same file is already there: the name is the hash of the content, so it is the same file. */
  putSignature(path: string, png: Uint8Array): Promise<void>;
  /** Must succeed when the file is already gone. */
  removeTemp(path: string): Promise<void>;
}

export type SignatureDeps = {
  store: SignatureStore; storage: SignatureStorage; logger: Logger;
  clean?: (bytes: Uint8Array) => Promise<CleanResult>;
  signal?: AbortSignal; sha256?: (bytes: Uint8Array) => string;
};

export type SignatureRunResult = {
  ok: boolean; cleaned: number; rejected: number; waiting: number; stale: number; swept: number; skipped: number; errors: string[];
};

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e)).replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').slice(0, 200);
// What the database says when the ticket moved on while this worker was busy (the 10 minutes ended, or another run already finished it).
const isStale = (m: string): boolean => /TICKET_EXPIRED|TICKET_NOT_WAITING|TICKET_NOT_FOUND/.test(m);

export async function runSignatures(deps: SignatureDeps): Promise<SignatureRunResult> {
  const { store, storage, logger } = deps;
  const clean = deps.clean ?? ((b: Uint8Array) => cleanSignature(b));
  const hash = deps.sha256 ?? defaultSha;
  const r: SignatureRunResult = { ok: true, cleaned: 0, rejected: 0, waiting: 0, stale: 0, swept: 0, skipped: 0, errors: [] };
  const fail = (event: string, id: string, e: unknown): void => { r.ok = false; r.errors.push(`${event} ${id.slice(0, 8)}`); logger.error(event, { ticket: id, error: message(e) }); };
  const aborted = (): boolean => deps.signal?.aborted === true;

  const queue = await store.queue();
  const pathOk = (t: Ticket): boolean => UUID.test(t.ticketId) && t.uploadPath === `signature-tmp/${t.ticketId}`;

  // Deletes the original and tells the database it is gone. Errors are the caller's to count; a failure here is retried by the next run's sweep.
  const deleteTemp = async (t: Ticket): Promise<void> => { await storage.removeTemp(t.uploadPath); await store.tempDeleted(t.ticketId); };

  for (const t of queue.toClean) {
    if (aborted()) break;
    if (!pathOk(t)) { r.skipped++; r.ok = false; r.errors.push('ticket_path_mismatch'); logger.error('ticket_path_mismatch', { ticket: String(t.ticketId).slice(0, 36) }); continue; }
    try {
      const read = await storage.readTemp(t.uploadPath, MAX_UPLOAD_BYTES);
      if (read.kind === 'missing') { r.waiting++; continue; }                          // the phone has not finished uploading yet
      let verdict: { kind: 'cleaned'; png: Uint8Array; width: number; height: number } | { kind: 'rejected'; code: string };
      if (read.kind === 'too_large') verdict = { kind: 'rejected', code: 'FILE_TOO_LARGE' };
      else {
        let res: CleanResult;
        try { res = await clean(read.bytes); } catch (e) { fail('clean_crashed', t.ticketId, e); continue; }   // stays waiting, tried again next run
        verdict = res.ok ? { kind: 'cleaned', png: res.png, width: res.width, height: res.height } : { kind: 'rejected', code: res.code };
      }
      if (verdict.kind === 'cleaned') {
        const sha = hash(verdict.png);
        await storage.putSignature(`signatures/${sha}.png`, verdict.png);               // the file first, then the record
        try { await store.cleaned(t.ticketId, sha, verdict.width, verdict.height); }
        catch (e) { if (isStale(message(e))) { r.stale++; logger.info('ticket_stale', { ticket: t.ticketId }); } else { fail('record_failed', t.ticketId, e); } continue; }
        r.cleaned++; logger.info('signature_cleaned', { ticket: t.ticketId, width: verdict.width, height: verdict.height });
      } else {
        if (!CODE.test(verdict.code)) { fail('reject_code_invalid', t.ticketId, verdict.code); continue; }
        try { await store.rejected(t.ticketId, verdict.code); }
        catch (e) { if (isStale(message(e))) { r.stale++; logger.info('ticket_stale', { ticket: t.ticketId }); } else { fail('record_failed', t.ticketId, e); } continue; }
        r.rejected++; logger.info('signature_rejected', { ticket: t.ticketId, code: verdict.code });
      }
      try { await deleteTemp(t); } catch (e) { logger.info('temp_delete_deferred', { ticket: t.ticketId, error: message(e) }); }   // the sweep below or the next run finishes it
    } catch (e) {
      fail('ticket_failed', t.ticketId, e);
    }
  }

  // The sweep: originals of finished or expired tickets that are still there.
  for (const t of queue.toDelete) {
    if (aborted()) break;
    if (!pathOk(t)) { r.skipped++; r.ok = false; r.errors.push('ticket_path_mismatch'); logger.error('ticket_path_mismatch', { ticket: String(t.ticketId).slice(0, 36) }); continue; }
    try { await deleteTemp(t); r.swept++; }
    catch (e) {
      if (/TICKET_STILL_OPEN/.test(message(e))) { logger.info('temp_delete_not_yet', { ticket: t.ticketId }); continue; }
      fail('sweep_failed', t.ticketId, e);
    }
  }
  return r;
}

function defaultSha(bytes: Uint8Array): string { return createHash('sha256').update(bytes).digest('hex'); }
