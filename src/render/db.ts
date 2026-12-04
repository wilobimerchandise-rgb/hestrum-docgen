// The database side of the PDF worker: the eight functions the `render_worker` role may call (migrations 0012 and 0015), and nothing else.
// `client` is any object with a node-postgres style query(text, params) connected AS the render_worker role, never the service key.
// Every answer is checked before use: a malformed row throws, so a job is never drawn half-understood, and the preview sweep can only
// ever hand back preview files (a bug or a tampered answer can never make the worker delete an issued PDF).
import type { PreviewJob, RenderJob, Store } from './worker.ts';

export interface SqlClient {
  query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

// The database leases a render job for 5 minutes (migration 0012) and a preview for 5 minutes (0015). The lease is timed from the moment
// the claim arrives on THIS machine's clock, never from a database timestamp, so a skewed clock cannot make a lost lease look valid.
export const LEASE_MS = 5 * 60 * 1000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const PREVIEW_PATH = /^preview\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9]{1,18}\.pdf$/;
const DOC_TYPES = ['quotation', 'invoice', 'receipt', 'credit_note', 'waybill'];

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function parseRenderClaim(value: unknown, receivedAt: number): RenderJob | null {
  if (value === null || value === undefined) return null;
  if (!isObject(value)) throw new Error('RENDER_CLAIM_INVALID');
  const d = value.document;
  if (!isInt(value.job_id) || !isInt(value.attempt) || value.attempt > 5 || (value.reason !== 'issue' && value.reason !== 'rerender')
      || !isObject(d) || typeof d.id !== 'string' || !UUID.test(d.id) || typeof d.type !== 'string' || !DOC_TYPES.includes(d.type)
      || typeof d.status !== 'string' || !(d.number === null || (typeof d.number === 'string' && d.number !== ''))
      || typeof value.snapshot_hash !== 'string' || !HEX64.test(value.snapshot_hash) || !isObject(value.snapshot)) {
    throw new Error('RENDER_CLAIM_INVALID');
  }
  return { jobId: value.job_id, attempt: value.attempt, reason: value.reason, leaseUntil: receivedAt + LEASE_MS,
    document: { id: d.id, type: d.type, status: d.status, number: d.number as string | null }, snapshotHash: value.snapshot_hash, snapshot: value.snapshot };
}

export function parsePreviewClaim(value: unknown): PreviewJob | null {
  if (value === null || value === undefined) return null;
  if (!isObject(value) || !isInt(value.job_id) || !isInt(value.attempt) || value.attempt > 3 || typeof value.document_id !== 'string'
      || !UUID.test(value.document_id) || !isObject(value.payload)) {
    throw new Error('PREVIEW_CLAIM_INVALID');
  }
  return { jobId: value.job_id, attempt: value.attempt, documentId: value.document_id, payload: value.payload };
}

export function parseSweep(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error('SWEEP_RESULT_INVALID');
  for (const p of value) if (typeof p !== 'string' || !PREVIEW_PATH.test(p)) throw new Error('SWEEP_PATH_INVALID');
  return value as string[];
}

export function pgStore(client: SqlClient, now: () => number = Date.now): Store {
  const one = async (sql: string, params?: unknown[]) => (await client.query(sql, params)).rows[0]?.r;
  return {
    async claimRender() { const t = now(); return parseRenderClaim(await one('select render_claim_job() as r'), t); },
    async completeRender(a) {
      const r = await one('select render_complete($1::bigint, $2::int, $3::text, $4::text, $5::int, $6::text, $7::text) as r',
        [a.jobId, a.attempt, a.snapshotHash, a.storagePath, a.pageCount, a.pdfSha256, a.textSha256]);
      if (!isObject(r) || typeof r.first !== 'boolean' || typeof r.verified !== 'boolean') throw new Error('RENDER_COMPLETE_RESULT_INVALID');
      return { first: r.first, verified: r.verified };
    },
    async failRender(jobId, attempt, error) {
      const r = await one('select render_fail($1::bigint, $2::int, $3::text) as r', [jobId, attempt, error]);
      if (!isObject(r) || (r.status !== 'queued' && r.status !== 'failed')) throw new Error('RENDER_FAIL_RESULT_INVALID');
      return { status: r.status, retryAt: typeof r.retry_at === 'string' ? r.retry_at : null };
    },
    async checkStuck() {
      const r = await one('select render_check_stuck() as r');
      if (typeof r !== 'number' || !Number.isSafeInteger(r) || r < 0) throw new Error('STUCK_RESULT_INVALID');
      return r;
    },
    async claimPreview() { return parsePreviewClaim(await one('select preview_claim_job() as r')); },
    async completePreview(a) {
      await client.query('select preview_complete($1::bigint, $2::int, $3::text, $4::int)', [a.jobId, a.attempt, a.storagePath, a.pageCount]);
    },
    async failPreview(jobId, attempt, error) {
      const r = await one('select preview_fail($1::bigint, $2::int, $3::text) as r', [jobId, attempt, error]);
      if (r !== 'queued' && r !== 'failed') throw new Error('PREVIEW_FAIL_RESULT_INVALID');
      return r;
    },
    async sweepPreviews() { return parseSweep(await one('select preview_sweep() as r')); },
  };
}
