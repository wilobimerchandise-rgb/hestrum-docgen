// The PDF worker's job loop (Playbook 7.3 issue then a derived PDF, 7.4 draft preview, 10.5 storage paths, stuck-job alerts).
// It takes jobs from the database, has the PDF engine draw them, stores the file, and records the result. It never decides what a
// document says: it draws the frozen snapshot the database hands it, and gives back the snapshot hash it drew.
//
// What it guarantees:
//  * A job's result is recorded only for the attempt that drew it. If another worker took the job over (the 5 minute lease ran out),
//    recording is refused by the database, nothing is retried, and the file this attempt stored is removed.
//  * The PDF is checked before it is stored: it must start with %PDF-, stay under the size limit, and have a page count in range.
//    An engine that returns rubbish fails the job; it is never stored.
//  * Every attempt writes its own file name (issued PDFs: pdf/<document>/<job>-<attempt>.pdf), and a stored file is never overwritten.
//  * A job never runs past a hard time limit, and a result that arrives after the lease ended is not recorded.
//  * The hash of the PDF and the hash of its extracted text are computed here from the real bytes and text, never taken from the engine.
//  * Logs carry ids and outcomes only, never snapshot content (names, addresses, amounts).
//
// The database, the PDF engine and the file storage are passed in. The engine is the part that touches hostile text (item descriptions
// and customer names reach the page), so it must run sandboxed with no network and a strict content security policy; that is its job,
// not this loop's. Which engine and which host is still open in the playbook (section 12, worker decision).
import { createHash } from 'node:crypto';

export type RenderJob = {
  jobId: number; attempt: number; reason: 'issue' | 'rerender';
  leaseUntil: number;                                   // epoch milliseconds
  document: { id: string; type: string; status: string; number: string | null };
  snapshotHash: string; snapshot: Record<string, unknown>;
};
export type PreviewJob = { jobId: number; attempt: number; documentId: string; payload: Record<string, unknown> };

export interface Store {
  claimRender(): Promise<RenderJob | null>;
  completeRender(a: { jobId: number; attempt: number; snapshotHash: string; storagePath: string; pageCount: number; pdfSha256: string; textSha256: string }): Promise<{ first: boolean; verified: boolean }>;
  failRender(jobId: number, attempt: number, error: string): Promise<{ status: 'queued' | 'failed'; retryAt: string | null }>;
  checkStuck(): Promise<number>;
  claimPreview(): Promise<PreviewJob | null>;
  completePreview(a: { jobId: number; attempt: number; storagePath: string; pageCount: number }): Promise<void>;
  failPreview(jobId: number, attempt: number, error: string): Promise<'queued' | 'failed'>;
  sweepPreviews(): Promise<string[]>;
}

export type Drawing = { pdf: Uint8Array; pageCount: number; text: string };

export interface Engine {
  // kind 'issued' draws the snapshot as the real document. kind 'preview' draws a draft payload with the DRAFT watermark and no number.
  // `assets.signaturePng` is the authorised signature the worker fetched and checked against the hash in the snapshot.
  draw(input: { kind: 'issued' | 'preview'; documentType: string; data: Record<string, unknown>; assets?: { signaturePng?: Uint8Array } }, signal: AbortSignal): Promise<Drawing>;
}

export interface Storage {
  // Must refuse to overwrite an existing file (reject if the path exists).
  put(path: string, bytes: Uint8Array, contentType: 'application/pdf'): Promise<void>;
  remove(paths: string[]): Promise<void>;
  // The cleaned signature picture `signatures/<sha256>.png`, or null if there is no such file. Refuses a file over maxBytes (SIGNATURE_ASSET_TOO_LARGE).
  getSignature(sha256: string, maxBytes: number): Promise<Uint8Array | null>;
}

export interface Logger {
  info(event: string, data: Record<string, unknown>): void;
  error(event: string, data: Record<string, unknown>): void;
}

export type Deps = { store: Store; engine: Engine; storage: Storage; logger: Logger; now?: () => number; jobTimeoutMs?: number; sleep?: (ms: number) => Promise<void> };

export const JOB_TIMEOUT_MS = 90_000;
export const MAX_PDF_BYTES = 15 * 1024 * 1024;
export const MAX_PAGES = 200;
export const MAX_SIGNATURE_BYTES = 2 * 1024 * 1024;   // the cleaner makes PNGs of at most 900 px; this is far above any real one
export const LEASE_MARGIN_MS = 5_000;
export const MAX_JOBS_PER_RUN = 20;
const MAX_ERROR_LENGTH = 300;
const REMOVE_TRIES = 3;

export const sha256 = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');

// The extracted text is compared between renders, so it is reduced to its words: Unicode-normalised, all spacing collapsed.
export const normalizeText = (t: string): string => t.normalize('NFC').replace(/[\p{Cc}\p{Zs}\p{Zl}\p{Zp}]+/gu, ' ').trim();

export function cleanError(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  const one = raw.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  return (one || 'RENDER_FAILED').slice(0, MAX_ERROR_LENGTH);
}

export function checkDrawing(d: Drawing): void {
  if (!(d.pdf instanceof Uint8Array) || d.pdf.length < 8) throw new Error('PDF_INVALID');
  if (d.pdf.length > MAX_PDF_BYTES) throw new Error('PDF_TOO_LARGE');
  const head = String.fromCharCode(...d.pdf.subarray(0, 5));
  if (head !== '%PDF-') throw new Error('PDF_INVALID');
  if (!Number.isInteger(d.pageCount) || d.pageCount < 1 || d.pageCount > MAX_PAGES) throw new Error('PAGE_COUNT_INVALID');
  if (typeof d.text !== 'string') throw new Error('PDF_TEXT_INVALID');
}

export const issuedPath = (documentId: string, jobId: number, attempt: number) => `pdf/${documentId}/${jobId}-${attempt}.pdf`;
export const previewPath = (documentId: string, jobId: number) => `preview/${documentId}/${jobId}.pdf`;

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function drawWithTimeout(engine: Engine, input: Parameters<Engine['draw']>[0], ms: number): Promise<Drawing> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const drawing = engine.draw(input, controller.signal);
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('RENDER_TIMEOUT')); }, ms); });
  try { return await Promise.race([drawing, timeout]); } finally { clearTimeout(timer); }
}

const isLost = (e: unknown) => /JOB_SUPERSEDED|PREVIEW_LEASE_LOST/.test(cleanError(e));

async function removeQuietly(deps: Deps, paths: string[], event: string, ctx: Record<string, unknown>): Promise<boolean> {
  const sleep = deps.sleep ?? realSleep;
  for (let attempt = 1; attempt <= REMOVE_TRIES; attempt++) {
    try { await deps.storage.remove(paths); return true; } catch (e) {
      deps.logger.error(event, { ...ctx, try: attempt, error: cleanError(e) });
      if (attempt < REMOVE_TRIES) await sleep(attempt * 250);
    }
  }
  deps.logger.error('ORPHAN_FILES', { ...ctx, paths });       // paths are ids only; operations can remove them by hand
  return false;
}

// The signature picture is needed only when the snapshot says it is shown. The bytes must hash to exactly the value frozen at issue: a file that
// is missing, too large or different fails the job (retried by the database's ladder, then alerted); it is never drawn from anything else.
export async function signatureFor(storage: Storage, snapshot: Record<string, unknown>): Promise<Uint8Array | undefined> {
  const a = snapshot.authorisation;
  if (typeof a !== 'object' || a === null || Array.isArray(a)) return undefined;
  const { show_signature: show, signature_sha256: hash } = a as Record<string, unknown>;
  if (show !== true || hash === null) return undefined;          // switched off, or none uploaded: the dotted line prints with no picture
  if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) throw new Error('SIGNATURE_ASSET_INVALID');
  const bytes = await storage.getSignature(hash, MAX_SIGNATURE_BYTES);
  if (bytes === null) throw new Error('SIGNATURE_ASSET_MISSING');
  if (sha256(bytes) !== hash) throw new Error('SIGNATURE_ASSET_INVALID');
  return bytes;
}

export type JobOutcome = 'done' | 'retry' | 'failed' | 'lease_lost' | 'unrecorded';

export async function processRender(deps: Deps, job: RenderJob): Promise<JobOutcome> {
  const { store, engine, storage, logger } = deps;
  const now = deps.now ?? Date.now;
  const timeoutMs = Math.min(deps.jobTimeoutMs ?? JOB_TIMEOUT_MS, Math.max(1, job.leaseUntil - now() - LEASE_MARGIN_MS));
  const ctx = { job: job.jobId, attempt: job.attempt, reason: job.reason };
  const fail = async (error: string): Promise<JobOutcome> => {
    try {
      const r = await store.failRender(job.jobId, job.attempt, error);
      logger.info('render_failed', { ...ctx, outcome: r.status, error });
      return r.status === 'failed' ? 'failed' : 'retry';
    } catch (e) {
      if (isLost(e)) { logger.error('render_fail_lease_lost', ctx); return 'lease_lost'; }
      logger.error('render_fail_unrecorded', { ...ctx, error: cleanError(e) });
      return 'unrecorded';
    }
  };
  let drawing: Drawing;
  let signaturePng: Uint8Array | undefined;
  try { signaturePng = await signatureFor(storage, job.snapshot); } catch (e) { return fail(cleanError(e)); }
  try {
    drawing = await drawWithTimeout(engine, { kind: 'issued', documentType: job.document.type, data: job.snapshot, ...(signaturePng ? { assets: { signaturePng } } : {}) }, timeoutMs);
    checkDrawing(drawing);
  } catch (e) { return fail(cleanError(e)); }

  if (now() > job.leaseUntil - LEASE_MARGIN_MS) {              // too late: someone else may own the job now
    logger.error('render_lease_expired_before_store', ctx);
    return fail('LEASE_EXPIRED');
  }
  const path = issuedPath(job.document.id, job.jobId, job.attempt);
  try { await storage.put(path, drawing.pdf, 'application/pdf'); } catch (e) { return fail(`STORAGE_FAILED ${cleanError(e)}`); }
  try {
    const r = await store.completeRender({
      jobId: job.jobId, attempt: job.attempt, snapshotHash: job.snapshotHash, storagePath: path, pageCount: drawing.pageCount,
      pdfSha256: sha256(drawing.pdf), textSha256: sha256(normalizeText(drawing.text)),
    });
    logger.info('render_done', { ...ctx, first: r.first, verified: r.verified });
    return 'done';
  } catch (e) {
    const lost = isLost(e);
    // Not recorded: the stored file belongs to no render row, so it is removed.
    await removeQuietly(deps, [path], 'remove_unrecorded_failed', ctx);
    if (lost) { logger.error('render_complete_lease_lost', ctx); return 'lease_lost'; }
    logger.error('render_complete_error', { ...ctx, error: cleanError(e) });
    return fail(`RECORD_FAILED ${cleanError(e)}`);
  }
}

export async function processPreview(deps: Deps, job: PreviewJob): Promise<JobOutcome> {
  const { store, engine, storage, logger } = deps;
  const timeoutMs = deps.jobTimeoutMs ?? JOB_TIMEOUT_MS;
  const ctx = { preview: job.jobId, attempt: job.attempt };
  const fail = async (error: string): Promise<JobOutcome> => {
    try {
      const r = await store.failPreview(job.jobId, job.attempt, error);
      logger.info('preview_failed', { ...ctx, outcome: r, error });
      return r === 'failed' ? 'failed' : 'retry';
    } catch (e) {
      if (isLost(e)) { logger.error('preview_fail_lease_lost', ctx); return 'lease_lost'; }
      logger.error('preview_fail_unrecorded', { ...ctx, error: cleanError(e) });
      return 'unrecorded';
    }
  };
  let drawing: Drawing;
  try {
    drawing = await drawWithTimeout(engine, { kind: 'preview', documentType: String(job.payload.type ?? ''), data: job.payload }, timeoutMs);
    checkDrawing(drawing);
  } catch (e) { return fail(cleanError(e)); }
  const path = previewPath(job.documentId, job.jobId);
  try { await storage.put(path, drawing.pdf, 'application/pdf'); } catch (e) { return fail(`STORAGE_FAILED ${cleanError(e)}`); }
  try {
    await store.completePreview({ jobId: job.jobId, attempt: job.attempt, storagePath: path, pageCount: drawing.pageCount });
    logger.info('preview_done', ctx);
    return 'done';
  } catch (e) {
    const lost = isLost(e);
    await removeQuietly(deps, [path], 'remove_unrecorded_failed', ctx);
    if (lost) { logger.error('preview_complete_lease_lost', ctx); return 'lease_lost'; }
    logger.error('preview_complete_error', { ...ctx, error: cleanError(e) });
    return fail(`RECORD_FAILED ${cleanError(e)}`);
  }
}

export type RunResult = {
  ok: boolean; rendered: number; previews: number; retried: number; failed: number; leaseLost: number; unrecorded: number;
  stuckAlerts: number; swept: number; sweepFailed: number; errors: string[];
};

// One run of the whole worker. Safe to run as often as you like (every 15 seconds is the intended rhythm while it idles): claiming is
// leased in the database, so two runs never draw the same job. Issued documents go first: a person is waiting on "Preparing PDF".
export async function run(deps: Deps, opts: { maxJobs?: number } = {}): Promise<RunResult> {
  const { store, logger } = deps;
  const maxJobs = opts.maxJobs ?? MAX_JOBS_PER_RUN;
  const out: RunResult = { ok: true, rendered: 0, previews: 0, retried: 0, failed: 0, leaseLost: 0, unrecorded: 0, stuckAlerts: 0, swept: 0, sweepFailed: 0, errors: [] };
  const tally = (o: JobOutcome) => {
    if (o === 'retry') out.retried++; else if (o === 'failed') out.failed++; else if (o === 'lease_lost') out.leaseLost++;
    else if (o === 'unrecorded') { out.unrecorded++; out.ok = false; }
  };
  let jobs = 0;
  while (jobs < maxJobs) {
    const job = await store.claimRender();                    // a database failure while claiming is thrown: the host must see the run fail
    if (job === null) break;
    jobs++;
    const o = await processRender(deps, job);
    if (o === 'done') out.rendered++;
    tally(o);
  }
  while (jobs < maxJobs) {
    const job = await store.claimPreview();
    if (job === null) break;
    jobs++;
    const o = await processPreview(deps, job);
    if (o === 'done') out.previews++;
    tally(o);
  }
  try { out.stuckAlerts = await store.checkStuck(); } catch (e) { out.ok = false; out.errors.push('STUCK_CHECK_FAILED'); logger.error('stuck_check_failed', { error: cleanError(e) }); }
  try {
    const paths = await store.sweepPreviews();                // the database lists each expired preview file exactly once, so a failed delete is retried here
    if (paths.length > 0) {
      if (await removeQuietly(deps, paths, 'sweep_remove_failed', { count: paths.length })) out.swept = paths.length;
      else { out.sweepFailed = paths.length; out.ok = false; out.errors.push('SWEEP_REMOVE_FAILED'); }
    }
  } catch (e) { out.ok = false; out.errors.push('SWEEP_FAILED'); logger.error('sweep_failed', { error: cleanError(e) }); }
  if (jobs >= maxJobs) logger.info('run_limit_reached', { jobs });
  logger.info('run_done', { ok: out.ok, rendered: out.rendered, previews: out.previews, retried: out.retried, failed: out.failed, leaseLost: out.leaseLost, stuckAlerts: out.stuckAlerts, swept: out.swept });
  return out;
}
